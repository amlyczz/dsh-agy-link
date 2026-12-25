// Async, non-blocking macOS keychain hygiene with an mtime/size verification
// cache so healthy isolated keychains skip spawning `security` on every boot.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../../common/atomic-write.ts'
import { macFileAuthOnly } from '../../common/config.ts'

export type AsyncCommandRunner = (
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => Promise<string>

function execFileAsync(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, [...args], { encoding: 'utf8', env, timeout: timeoutMs }, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout ?? '')
    })
    child.unref?.()
  })
}

export async function ensureIsolatedKeychainAsync(
  dir: string,
  platform: string = process.platform,
  run: AsyncCommandRunner = execFileAsync,
): Promise<boolean> {
  if (platform !== 'darwin' || macFileAuthOnly() || dir === '') return false
  const kc = join(dir, 'Library', 'Keychains', 'login.keychain-db')
  if (existsSync(kc)) return false
  try {
    const env = { ...process.env, HOME: dir }
    mkdirSync(join(dir, 'Library', 'Keychains'), { recursive: true })
    await run('security', ['create-keychain', '-p', '', kc], env, 10_000)
    await run('security', ['set-keychain-settings', kc], env, 10_000)
    return true
  } catch {
    return false
  }
}

export async function purgeStaleIsolatedKeychainAsync(
  dir: string,
  platform: string = process.platform,
  run: AsyncCommandRunner = execFileAsync,
): Promise<boolean> {
  if (platform !== 'darwin' || macFileAuthOnly() || dir === '') return false
  const kc = join(dir, 'Library', 'Keychains', 'login.keychain-db')
  if (!existsSync(kc)) return false
  const env = { ...process.env, HOME: dir }
  try {
    await run('security', ['unlock-keychain', '-p', '', kc], env, 5_000)
    await run('security', ['set-keychain-settings', kc], env, 5_000)
    return false
  } catch (err) {
    const e = err as { code?: string; killed?: boolean; signal?: string } | null
    if (e?.code === 'ETIMEDOUT' || e?.killed === true || e?.signal === 'SIGTERM' || /timed?\s*out/i.test(String(err))) {
      return false
    }
    try {
      await run('security', ['delete-keychain', kc], env, 5_000)
    } catch (delErr) {
      if ((delErr as NodeJS.ErrnoException)?.code === 'ENOENT') return true
    }
    try {
      rmSync(kc, { force: true })
    } catch (rmErr) {
      return (rmErr as NodeJS.ErrnoException)?.code === 'ENOENT'
    }
    return true
  }
}

function isIsolatedAccountPath(p: string): boolean {
  return /[\\/]\.dsh[\\/]agy-accounts[\\/]/i.test(p)
}

export async function repairMacSystemKeychainAsync(
  userHome: string = homedir(),
  platform: string = process.platform,
  run: AsyncCommandRunner = execFileAsync,
): Promise<boolean> {
  if (platform !== 'darwin' || macFileAuthOnly() || !userHome) return false
  const realCandidates = [
    join(userHome, 'Library', 'Keychains', 'login.keychain-db'),
    join(userHome, 'Library', 'Keychains', 'login.keychain'),
  ]
  const realKc = realCandidates.find((p) => existsSync(p))
  if (!realKc) return false
  const env = { ...process.env, HOME: userHome }
  let repaired = false

  try {
    const def = (await run('security', ['default-keychain'], env, 5_000)).trim().replace(/^"|"$/g, '')
    if (isIsolatedAccountPath(def)) {
      await run('security', ['default-keychain', '-s', realKc], env, 5_000)
      repaired = true
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false
  }
  try {
    const loginkc = (await run('security', ['login-keychain'], env, 5_000)).trim().replace(/^"|"$/g, '')
    if (isIsolatedAccountPath(loginkc)) {
      await run('security', ['login-keychain', '-s', realKc], env, 5_000)
      repaired = true
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return repaired
  }
  try {
    const rawList = await run('security', ['list-keychains', '-d', 'user'], env, 5_000)
    const entries = rawList.split('\n').map((l) => l.trim().replace(/^"|"$/g, '')).filter(Boolean)
    if (entries.some(isIsolatedAccountPath) || !entries.includes(realKc)) {
      const cleaned = entries.filter((p) => !isIsolatedAccountPath(p))
      if (!cleaned.includes(realKc)) cleaned.unshift(realKc)
      const sysKc = '/Library/Keychains/System.keychain'
      if (!cleaned.includes(sysKc) && existsSync(sysKc)) cleaned.push(sysKc)
      await run('security', ['list-keychains', '-d', 'user', '-s', ...cleaned], env, 5_000)
      repaired = true
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return repaired
  }
  return repaired
}

interface KeychainCacheDoc {
  version: 1
  bootId?: string
  systemCheckedAt?: number
  plistMtimeMs?: number
  accounts: Record<string, { mtimeMs: number; size: number }>
}

const SYSTEM_CHECK_TTL_MS = 24 * 60 * 60_000
const MAC_BOOT_MARKER_PATHS = [
  '/private/var/run/com.apple.WindowServer.didRunThisBoot',
  '/private/var/run/syslog',
  '/var/run/utmpx',
] as const

/**
 * Immutable per-boot session identifier on macOS (zero subprocesses).
 * macOS re-locks isolated `login.keychain-db` files across reboots even when
 * their on-disk `mtimeMs`/`size` are unchanged, so the hygiene cache must
 * invalidate per-account entries whenever the boot session changes.
 */
export function readMacBootId(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'darwin') return undefined
  for (const p of MAC_BOOT_MARKER_PATHS) {
    try {
      const st = statSync(p)
      return `${st.ino}:${Math.trunc(st.birthtimeMs)}`
    } catch {
      continue
    }
  }
  return undefined
}

function readKeychainCache(cacheFile: string): KeychainCacheDoc {
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as Partial<KeychainCacheDoc>
    if (parsed && parsed.version === 1 && parsed.accounts && typeof parsed.accounts === 'object') {
      return {
        version: 1,
        ...(typeof parsed.bootId === 'string' && parsed.bootId !== '' ? { bootId: parsed.bootId } : {}),
        ...(typeof parsed.systemCheckedAt === 'number' ? { systemCheckedAt: parsed.systemCheckedAt } : {}),
        ...(typeof parsed.plistMtimeMs === 'number' ? { plistMtimeMs: parsed.plistMtimeMs } : {}),
        accounts: { ...parsed.accounts },
      }
    }
  } catch {
    return { version: 1, accounts: {} }
  }
  return { version: 1, accounts: {} }
}

function statSignature(path: string): { mtimeMs: number; size: number } | null {
  try {
    const st = statSync(path)
    return { mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return null
  }
}

export interface MacKeychainHygieneOpts {
  accounts: readonly { id: string; dir?: string; systemHome?: boolean }[]
  cacheFile: string
  userHome?: string
  platform?: NodeJS.Platform
  now?: () => number
  bootId?: () => string | undefined
  log?: (msg: string) => void
  runRepair?: (userHome: string, platform: string) => Promise<boolean>
  runPurge?: (dir: string, platform: string) => Promise<boolean>
  runEnsure?: (dir: string, platform: string) => Promise<boolean>
}

export async function runMacKeychainHygieneAsync(opts: MacKeychainHygieneOpts): Promise<{
  repairedSystem: boolean
  purged: number
  provisioned: number
  skipped: number
}> {
  const platform = opts.platform ?? process.platform
  if (platform !== 'darwin' || macFileAuthOnly()) {
    return { repairedSystem: false, purged: 0, provisioned: 0, skipped: 0 }
  }
  const userHome = opts.userHome ?? homedir()
  const now = (opts.now ?? Date.now)()
  const currentBootId = (opts.bootId ?? (() => readMacBootId(platform)))()
  const cache = readKeychainCache(opts.cacheFile)
  const bootChanged = currentBootId !== undefined && cache.bootId !== currentBootId
  const repairFn = opts.runRepair ?? ((h, p) => repairMacSystemKeychainAsync(h, p))
  const purgeFn = opts.runPurge ?? ((d, p) => purgeStaleIsolatedKeychainAsync(d, p))
  const ensureFn = opts.runEnsure ?? ((d, p) => ensureIsolatedKeychainAsync(d, p))

  let dirty = false
  if (bootChanged) {
    cache.bootId = currentBootId
    cache.accounts = {}
    dirty = true
  }
  let repairedSystem = false
  const plistSig = statSignature(join(userHome, 'Library', 'Preferences', 'com.apple.security.plist'))
  const plistMtime = plistSig?.mtimeMs ?? 0
  const sysFresh =
    typeof cache.systemCheckedAt === 'number'
    && now - cache.systemCheckedAt < SYSTEM_CHECK_TTL_MS
    && cache.plistMtimeMs === plistMtime
  if (!sysFresh) {
    try {
      repairedSystem = await repairFn(userHome, platform)
      if (repairedSystem) opts.log?.('repaired macOS system keychain settings (restored real login keychain)')
    } catch (err) {
      opts.log?.('macOS system keychain check skipped: ' + String(err))
    }
    cache.systemCheckedAt = now
    cache.plistMtimeMs = statSignature(join(userHome, 'Library', 'Preferences', 'com.apple.security.plist'))?.mtimeMs ?? plistMtime
    dirty = true
  }

  let purged = 0
  let provisioned = 0
  let skipped = 0
  for (const acc of opts.accounts) {
    if (!acc.dir || acc.systemHome) continue
    const kcPath = join(acc.dir, 'Library', 'Keychains', 'login.keychain-db')
    const sig = statSignature(kcPath)
    const prev = cache.accounts[acc.id]
    if (!bootChanged && sig && prev && prev.mtimeMs === sig.mtimeMs && prev.size === sig.size) {
      skipped++
      continue
    }
    try {
      if (sig) {
        const wasPurged = await purgeFn(acc.dir, platform)
        if (wasPurged) purged++
        if (wasPurged && await ensureFn(acc.dir, platform)) provisioned++
      } else if (await ensureFn(acc.dir, platform)) {
        provisioned++
      }
      const nextSig = statSignature(kcPath)
      if (nextSig) {
        cache.accounts[acc.id] = nextSig
        dirty = true
      }
    } catch (err) {
      opts.log?.('isolated keychain check skipped for ' + acc.id + ': ' + String(err))
    }
  }
  if (provisioned > 0) opts.log?.('provisioned isolated keychains for ' + provisioned + ' pool account(s)')
  if (dirty) {
    try {
      writeFileAtomicSync(opts.cacheFile, JSON.stringify(cache, null, 2) + '\n', 0o600)
    } catch (err) {
      opts.log?.('keychain hygiene cache write skipped: ' + String(err))
    }
  }
  return { repairedSystem, purged, provisioned, skipped }
}
