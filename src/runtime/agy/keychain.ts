// macOS isolated-keychain provisioning / repair and interactive terminals.
//
// MOVED VERBATIM from src/host/runner.ts (Phase 5h). Platform branches, the
// `security` command lines and the terminal-emulator candidate order are
// unchanged.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { macFileAuthOnly } from '../../common/config.ts'
import { GO_KEYRING_PREFIX, unwrapGoKeyringPayload } from '../../common/go-keyring.ts'

// Re-exported for the existing macOS/Linux keyring readers and boot-time
// recovery. The implementation lives in `common/` so `domain/` can use it
// without importing `runtime/` (issue #203).
export { GO_KEYRING_PREFIX, unwrapGoKeyringPayload }

/**
 * Best-effort update of the system keyring (`service=gemini`, `account=antigravity`)
 * on macOS / Linux after an explicit primary login or primary token import, so a
 * stale revoked Keychain entry cannot shadow the newly written credential file.
 * Never runs under `node:test`.
 */
export function writeSystemKeyringRaw(rawJson: string, userHome: string = homedir()): boolean {
  if (macFileAuthOnly() || process.env.NODE_TEST_CONTEXT !== undefined) return false
  const encoded = GO_KEYRING_PREFIX + Buffer.from(rawJson, 'utf8').toString('base64')
  if (process.platform === 'darwin') {
    try {
      const candidates = [
        join(userHome, 'Library', 'Keychains', 'login.keychain-db'),
        join(userHome, 'Library', 'Keychains', 'login.keychain'),
      ]
      const targetKc = candidates.find((p) => existsSync(p))
      const args = ['add-generic-password', '-U', '-s', 'gemini', '-a', 'antigravity', '-w', encoded]
      if (targetKc) args.push(targetKc)
      execFileSync('security', args, { stdio: 'ignore', timeout: 5_000 })
      return true
    } catch {
      return false
    }
  }
  if (process.platform === 'linux') {
    try {
      const res = spawnSync(
        'secret-tool',
        ['store', '--label=gemini', 'service', 'gemini', 'username', 'antigravity'],
        { input: encoded, encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'], timeout: 5_000 },
      )
      return res.status === 0
    } catch {
      return false
    }
  }
  return false
}

/**
 * macOS: an isolated HOME has no login keychain, so the first keyring write
 * makes the Security framework pop the "create login keychain" password
 * dialog (right system.keychain.create.loginkc) on every token refresh.
 * Provisioning a throwaway per-account keychain under that HOME keeps keyring
 * writes silent. Never modifies the user's global default-keychain.
 * No-op on other platforms or when already provisioned. Never throws.
 * Exported for tests.
 */
export function ensureIsolatedKeychain(
  dir: string,
  platform: string = process.platform,
  run: (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => unknown = (file, args, env) =>
    execFileSync(file, args, { stdio: 'ignore', env, timeout: 10_000 }),
): boolean {
  if (platform !== 'darwin' || macFileAuthOnly()) return false
  if (dir === '') return false
  const kc = join(dir, 'Library', 'Keychains', 'login.keychain-db')
  if (existsSync(kc)) return false
  try {
    const env = { ...process.env, HOME: dir }
    mkdirSync(join(dir, 'Library', 'Keychains'), { recursive: true })
    run('security', ['create-keychain', '-p', '', kc], env)
    run('security', ['set-keychain-settings', kc], env)
    return true
  } catch {
    return false
  }
}

/**
 * Purge any stale locked keychain from an isolated account HOME directory.
 * Keychains from older versions (v0.4.41-v0.4.44) were provisioned with
 * ephemeral random passwords that cannot be unlocked with an empty password,
 * causing repeated modal password dialogs from macOS SecurityAgent.
 * We test whether the keychain settings can be updated silently without prompt.
 * If setting settings fails, the file is un-unlockable or corrupted, so it is
 * unregistered and purged so ensureIsolatedKeychain can cleanly re-provision it.
 */
export function purgeStaleIsolatedKeychain(
  dir: string,
  platform: string = process.platform,
  run: (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => unknown = (file, args, env) =>
    execFileSync(file, args, { stdio: 'ignore', env, timeout: 5000 }),
): boolean {
  if (platform !== 'darwin' || macFileAuthOnly()) return false
  if (dir === '') return false
  const kc = join(dir, 'Library', 'Keychains', 'login.keychain-db')
  if (!existsSync(kc)) return false
  const env = { ...process.env, HOME: dir }
  try {
    // Non-interactive empty-password unlock first so locked/wrong-passphrase
    // keychains fail fast instead of popping SecurityAgent on set-keychain-settings.
    run('security', ['unlock-keychain', '-p', '', kc], env)
    // Attempt silent settings update without prompt
    run('security', ['set-keychain-settings', kc], env)
    return false // healthy and accessible, not stale
  } catch (err) {
    // Never delete a healthy keychain when `security` merely timed out under CPU/IO load.
    const e = err as { code?: string; killed?: boolean; signal?: string } | null
    if (e?.code === 'ETIMEDOUT' || e?.killed === true || e?.signal === 'SIGTERM' || /timed?\s*out/i.test(String(err))) {
      return false
    }
    // Failed to unlock or update settings — locked with unknown passphrase or corrupted.
    let deleted = false
    try {
      run('security', ['delete-keychain', kc], env)
      deleted = true
    } catch {
      deleted = false
    }
    try {
      rmSync(kc, { force: true })
      deleted = true
    } catch (err) {
      return deleted || (err as NodeJS.ErrnoException)?.code === 'ENOENT'
    }
    return deleted || !existsSync(kc)
  }
}

const QUARANTINE_PREFIX = 'login.keychain-db.quarantine-'
const QUARANTINE_RE = /^login\.keychain-db\.quarantine-\d+(?:-\d+)?$/
const QUARANTINE_KEEP_MAX = 2

function lstatSafe(path: string) {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/**
 * Quarantine a legacy isolated `login.keychain-db` after switching to `macFileAuthOnly`
 * (issue #333) so macOS SecurityAgent never prompts for an unknown keychain password.
 *
 * Safeguards:
 *   - runs ONLY when `macFileAuthOnly()` is active on darwin;
 *   - excludes empty paths and the system HOME;
 *   - refuses symlinks at any segment (`dir`, `Library`, `Keychains`, `login.keychain-db`)
 *     and verifies realpath containment inside `<dir>/Library/Keychains`;
 *   - renames rather than deleting immediately (bounded retention = 2 newest);
 *   - never invokes the `security` CLI and never touches `antigravity-oauth-token`.
 */
export function quarantineIsolatedKeychain(
  dir: string,
  platform: string = process.platform,
  now: () => number = Date.now,
): boolean {
  if (platform !== 'darwin' || !macFileAuthOnly() || dir === '') return false
  if (resolve(dir) === resolve(homedir())) return false

  const libDir = join(dir, 'Library')
  const kcDir = join(libDir, 'Keychains')
  const kc = join(kcDir, 'login.keychain-db')

  const dirStat = lstatSafe(dir)
  const libStat = lstatSafe(libDir)
  const kcDirStat = lstatSafe(kcDir)
  const kcStat = lstatSafe(kc)
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false
  if (!libStat || libStat.isSymbolicLink() || !libStat.isDirectory()) return false
  if (!kcDirStat || kcDirStat.isSymbolicLink() || !kcDirStat.isDirectory()) return false
  if (!kcStat || kcStat.isSymbolicLink() || !kcStat.isFile()) return false

  try {
    const expectedKcDir = join(realpathSync(dir), 'Library', 'Keychains')
    if (realpathSync(kcDir) !== expectedKcDir) return false

    const ts = now()
    let dest = join(kcDir, `${QUARANTINE_PREFIX}${ts}`)
    for (let i = 1; existsSync(dest); i++) {
      dest = join(kcDir, `${QUARANTINE_PREFIX}${ts}-${i}`)
    }
    renameSync(kc, dest)

    const retained: Array<{ path: string; mtimeMs: number; name: string }> = []
    for (const name of readdirSync(kcDir)) {
      if (!QUARANTINE_RE.test(name)) continue
      const p = join(kcDir, name)
      const st = lstatSafe(p)
      if (!st || st.isSymbolicLink() || !st.isFile()) continue
      retained.push({ path: p, mtimeMs: st.mtimeMs, name })
    }
    retained.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name))
    for (const old of retained.slice(QUARANTINE_KEEP_MAX)) {
      rmSync(old.path, { force: true })
    }
    return true
  } catch {
    return false
  }
}

/**
 * macOS: Repair hijacked user-level keychain configuration.
 *
 * Versions prior to v0.4.49 set `security default-keychain -s <isolated-kc>`,
 * redirecting the user's desktop session default and login keychain into an
 * account-specific folder under ~/.dsh/agy-accounts/.
 *
 * This function detects if default-keychain, login-keychain, or the search list
 * (`list-keychains -d user`) point to any path containing `agy-accounts` or `.dsh`,
 * and restores them to the user's real login keychain (`~/Library/Keychains/login.keychain-db`).
 */
function readSecurityOutput(
  run: (file: string, args: readonly string[], env?: NodeJS.ProcessEnv) => string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): string | null {
  try {
    return run('security', args, env)
  } catch {
    return null
  }
}

export function repairMacSystemKeychain(
  userHome: string = homedir(),
  platform: string = process.platform,
  run: (file: string, args: readonly string[], env?: NodeJS.ProcessEnv) => string = (file, args, env) =>
    execFileSync(file, args, { encoding: 'utf8', env: env ?? process.env, timeout: 5000 }),
): boolean {
  if (platform !== 'darwin' || macFileAuthOnly()) return false
  if (!userHome) return false

  let repaired = false
  const realCandidates = [
    join(userHome, 'Library', 'Keychains', 'login.keychain-db'),
    join(userHome, 'Library', 'Keychains', 'login.keychain'),
  ]
  const realKc = realCandidates.find((p) => existsSync(p))
  if (!realKc) return false

  const isIsolatedPath = (p: string) => /[\\/]\.dsh[\\/]agy-accounts[\\/]/i.test(p)
  const env = { ...process.env, HOME: userHome }

  const rawDef = readSecurityOutput(run, ['default-keychain'], env)
  if (rawDef !== null && isIsolatedPath(rawDef.trim().replace(/^"|"$/g, ''))) {
    if (readSecurityOutput(run, ['default-keychain', '-s', realKc], env) !== null) repaired = true
  }

  const rawLogin = readSecurityOutput(run, ['login-keychain'], env)
  if (rawLogin !== null && isIsolatedPath(rawLogin.trim().replace(/^"|"$/g, ''))) {
    if (readSecurityOutput(run, ['login-keychain', '-s', realKc], env) !== null) repaired = true
  }

  const rawList = readSecurityOutput(run, ['list-keychains', '-d', 'user'], env)
  if (rawList !== null) {
    const entries = rawList
      .split('\n')
      .map((l) => l.trim().replace(/^"|"$/g, ''))
      .filter(Boolean)
    const hasTainted = entries.some(isIsolatedPath)
    const hasReal = entries.includes(realKc)
    if (hasTainted || !hasReal) {
      const cleaned = entries.filter((p) => !isIsolatedPath(p))
      if (!cleaned.includes(realKc)) cleaned.unshift(realKc)
      const sysKc = '/Library/Keychains/System.keychain'
      if (!cleaned.includes(sysKc) && existsSync(sysKc)) {
        cleaned.push(sysKc)
      }
      if (readSecurityOutput(run, ['list-keychains', '-d', 'user', '-s', ...cleaned], env) !== null) {
        repaired = true
      }
    }
  }

  return repaired
}
