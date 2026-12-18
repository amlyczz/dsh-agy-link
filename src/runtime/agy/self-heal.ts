// Self-heal for an interrupted agy self-update on Windows.
//
// Observed 2026-12-17 (session-9a931ef9): agy's own updater renamed the running
// `agy.exe` to `agy.exe.<FILETIME ticks>.old`, wrote the new build as
// `<binDir>/.new`, then never swapped it into place — and that `.new` was
// itself broken (it crashed in the Go runtime before `main`). The resident
// `agy acp` kept serving from memory, so the session looked healthy until the
// next spawn (model switch); from then on every call failed with
// AGY_NOT_INSTALLED although the CLI was installed.
//
// The plugin never downloads or installs agy. It only restores what the
// updater left behind: a backup that proves itself runnable (`--version`
// exits 0) is copied back to the canonical executable name, and a stale
// staged `.new` (never used as an install source) is moved aside so a later
// updater retry cannot promote it blindly.
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { PluginConfig } from '../../common/types.ts'
import { agyBinCandidates, isCmdShim, parseVersion, resolveAgyBin } from './bin.ts'

const IS_WIN = process.platform === 'win32'

/** Executable name the healer restores the verified build under. */
export const AGY_EXE_NAME = IS_WIN ? 'agy.exe' : 'agy'

/** A staged `.new` younger than this may still be downloading: leave it alone. */
export const STAGED_UPDATE_SETTLE_MS = 60_000

/** Upper bound for the `--version` proof run (agy answers in well under a second). */
export const VERIFY_TIMEOUT_MS = 10_000

export interface AgyHealOptions {
  /** Test seam: returns the version printed by a runnable build, null otherwise. */
  verify?: (path: string) => string | null
  /** Test seam: clock in ms (quarantine settle window). */
  now?: () => number
  /** Test seam: directories to inspect instead of the config's install dirs. */
  dirs?: readonly string[]
}

export interface AgyHealResult {
  /** Absolute path of the restored executable, null when nothing was restored. */
  bin: string | null
  /** Backup the executable was restored from. */
  from: string | null
  /** Version reported by the verified build. */
  version: string | null
  /** Backups that failed verification and were left untouched. */
  rejected: string[]
  /** Staged `.new` that was moved aside, null when none was touched. */
  quarantined: string | null
}

/**
 * Directories that would host the canonical executable according to the same
 * candidate list `resolveAgyBin()` walks (`agyBin`, PATH, platform defaults).
 */
export function agyInstallDirsFor(cfg: PluginConfig): string[] {
  const wanted = AGY_EXE_NAME.toLowerCase()
  const seen = new Set<string>()
  const dirs: string[] = []
  for (const candidate of agyBinCandidates(cfg)) {
    if (basename(candidate).toLowerCase() !== wanted) continue
    const dir = dirname(candidate)
    const key = IS_WIN ? dir.toLowerCase() : dir
    if (seen.has(key)) continue
    seen.add(key)
    dirs.push(dir)
  }
  return dirs
}

/**
 * `agy` renames its running executable to `<exe>.<ticks>.old` before swapping
 * the staged download in. Return those backups, newest rename first.
 */
export function listAgySelfUpdateBackups(dir: string): string[] {
  const escaped = AGY_EXE_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp('^' + escaped + '\\.(\\d+)\\.old$', 'i')
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const rows: { path: string; ticks: bigint }[] = []
  for (const name of names) {
    const m = re.exec(name)
    if (m === null) continue
    rows.push({ path: join(dir, name), ticks: BigInt(m[1] ?? '0') })
  }
  rows.sort((a, b) => (a.ticks === b.ticks ? 0 : a.ticks < b.ticks ? 1 : -1))
  return rows.map((row) => row.path)
}

/** Run `<path> --version` and return the parsed version; null when it is not a runnable agy. */
export function verifyAgyExecutable(path: string): string | null {
  try {
    const res = spawnSync(path, ['--version'], {
      timeout: VERIFY_TIMEOUT_MS,
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (res.error !== undefined || res.status !== 0) return null
    return parseVersion((res.stdout ?? '') + '\n' + (res.stderr ?? ''))
  } catch {
    return null
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    return
  }
}

/** POSIX needs the executable bit on the scratch copy; Windows ignores it. */
function makeExecutable(path: string): void {
  if (IS_WIN) return
  try {
    chmodSync(path, 0o755)
  } catch {
    return
  }
}

/**
 * Move a stale staged update out of the way after a restore. A `.new` that is
 * fresh is left alone: the updater may still be writing it.
 */
function quarantineStagedUpdate(dir: string, nowMs: number): string | null {
  const staged = join(dir, '.new')
  try {
    const st = statSync(staged)
    if (!st.isFile()) return null
    if (nowMs - st.mtimeMs < STAGED_UPDATE_SETTLE_MS) return null
    const stamp = new Date(nowMs).toISOString().replace(/[^0-9]/g, '').slice(0, 14)
    const dest = join(dir, '.new.corrupt-' + stamp + '-' + String(process.pid))
    renameSync(staged, dest)
    return dest
  } catch {
    return null
  }
}

let healSeq = 0

/**
 * Restore a missing canonical executable from a verified self-update backup.
 *
 * Never trusts the staged `.new`: each candidate is copied to a scratch name,
 * proven with `--version`, and only then renamed into place. Backups that
 * fail the proof stay on disk for inspection.
 */
export function healAgyBinAfterFailedUpdate(cfg: PluginConfig, opts: AgyHealOptions = {}): AgyHealResult {
  const verify = opts.verify ?? verifyAgyExecutable
  const now = opts.now ?? Date.now
  const dirs = opts.dirs ?? agyInstallDirsFor(cfg)
  const result: AgyHealResult = { bin: null, from: null, version: null, rejected: [], quarantined: null }
  for (const dir of dirs) {
    const target = join(dir, AGY_EXE_NAME)
    if (existsSync(target)) continue
    for (const backup of listAgySelfUpdateBackups(dir)) {
      healSeq += 1
      const scratch = join(dir, '.agy-heal-' + String(process.pid) + '-' + String(healSeq) + (IS_WIN ? '.exe' : ''))
      try {
        copyFileSync(backup, scratch)
        makeExecutable(scratch)
        const version = verify(scratch)
        if (version === null) {
          result.rejected.push(backup)
          removeQuietly(scratch)
          continue
        }
        renameSync(scratch, target)
        result.bin = target
        result.from = backup
        result.version = version
        result.quarantined = quarantineStagedUpdate(dir, now())
        return result
      } catch {
        removeQuietly(scratch)
      }
    }
  }
  return result
}

/**
 * Resolve the agy executable, healing a missing install from a verified
 * self-update backup when the normal probes come up empty.
 */
export function resolveAgyBinOrHeal(cfg: PluginConfig, opts: AgyHealOptions = {}): string | null {
  const hit = resolveAgyBin(cfg)
  if (hit !== null && !isCmdShim(hit)) return hit
  return healAgyBinAfterFailedUpdate(cfg, opts).bin ?? hit
}
