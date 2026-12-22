// agy executable discovery, shim handling and version parsing.
//
// MOVED VERBATIM from src/host/runner.ts (Phase 5h). Candidate order and the
// "prefer a real executable over a cmd shim" ranking are unchanged.
import { accessSync, constants, existsSync, readdirSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { homedir } from 'node:os'
import type { PluginConfig } from '../../common/types.ts'

const IS_WIN = process.platform === 'win32'

/** Executable candidates for one PATH entry, per-platform. Exported for tests. */
export function binCandidates(dir: string, platform: string = process.platform): string[] {
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']
  return exts.map((e) => join(dir, 'agy' + e))
}

/** True when the resolved bin is a Windows cmd shim (needs shell wrapping). */
export function isCmdShim(bin: string): boolean {
  return /\.(cmd|bat)$/i.test(bin)
}

/** cmd.exe argument quoting (cross-spawn rules). Exported for tests. */
export function windowsQuote(arg: string): string {
  if (/[ \t\n\v"]/.test(arg) === false) return arg
  let escaped = arg.replace(/(\\+)\"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  escaped = '"' + escaped.replace(/"/g, '\\"') + '"'
  return escaped
}

export const MIN_AGY_VERSION = '1.1.8'

/**
 * Every location the plugin probes for the agy executable.
 *
 * Kept separate from `resolveAgyBin` so a failed lookup can report WHERE it
 * looked: a missing binary is otherwise indistinguishable from a broken PATH,
 * and the user is left guessing which install layout they should match.
 */
function staticAgyBinCandidates(cfg: PluginConfig): { primary: string[]; fnm: string[] } {
  const candidates: string[] = []
  if (cfg.agyBin !== '') candidates.push(cfg.agyBin)
  const pathEnv = process.env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    if (dir !== '') candidates.push(...binCandidates(dir))
  }
  // Per-platform default install locations (GUI apps lack user shell PATH).
  const home = homedir()
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA ?? ''
    const appData = process.env.APPDATA ?? ''
    if (local !== '') {
      // Official Google installer default (irm .../install.ps1 | iex) — GH #7
      candidates.push(join(local, 'agy', 'bin', 'agy.exe'))
      candidates.push(join(local, 'agy', 'bin', 'agy.cmd'))
      candidates.push(join(local, 'agy', 'bin', 'agy.bat'))
      candidates.push(join(local, 'agy', 'agy.exe'))
      candidates.push(join(local, 'Programs', 'agy', 'agy.exe'))
      candidates.push(join(local, 'Programs', 'agy', 'bin', 'agy.exe'))
      candidates.push(join(local, 'Microsoft', 'WinGet', 'Links', 'agy.exe'))
      candidates.push(join(local, 'pnpm', 'agy.cmd'))
      candidates.push(join(local, 'pnpm', 'agy.exe'))
    }
    if (appData !== '') {
      candidates.push(join(appData, 'npm', 'agy.cmd'))
      candidates.push(join(appData, 'Roaming', 'npm', 'agy.cmd'))
    }
    candidates.push(join(home, '.local', 'bin', 'agy.exe'))
    candidates.push(join(home, '.local', 'bin', 'agy.cmd'))
    candidates.push(join(home, '.bun', 'bin', 'agy.exe'))
    candidates.push(join(home, '.cargo', 'bin', 'agy.exe'))
    candidates.push(join(home, 'scoop', 'shims', 'agy.exe'))
    return { primary: candidates, fnm: [] }
  }
  // macOS / Linux standard system and package manager paths
  candidates.push(join(home, '.local', 'bin', 'agy'))
  candidates.push('/usr/local/bin/agy')
  candidates.push('/opt/homebrew/bin/agy')
  candidates.push('/opt/homebrew/sbin/agy')
  candidates.push('/home/linuxbrew/.linuxbrew/bin/agy')
  candidates.push(join(home, '.bun', 'bin', 'agy'))
  candidates.push(join(home, '.cargo', 'bin', 'agy'))
  candidates.push(join(home, '.local', 'share', 'pnpm', 'agy'))
  candidates.push(join(home, 'Library', 'pnpm', 'agy'))
  candidates.push(join(home, '.yarn', 'bin', 'agy'))
  candidates.push(join(home, '.npm-global', 'bin', 'agy'))
  candidates.push(join(home, '.volta', 'bin', 'agy'))
  candidates.push(join(home, '.asdf', 'shims', 'agy'))
  candidates.push(join(home, '.nix-profile', 'bin', 'agy'))
  candidates.push('/run/current-system/sw/bin/agy')
  // FNM version directories (checked after NVM in full candidate order).
  const fnm = [
    join(home, '.local', 'share', 'fnm', 'current', 'bin', 'agy'),
    join(home, '.fnm', 'current', 'bin', 'agy'),
    join(home, 'Library', 'Application Support', 'fnm', 'current', 'bin', 'agy'),
  ]
  return { primary: candidates, fnm }
}

function nvmAgyBinCandidates(): string[] {
  if (IS_WIN) return []
  const out: string[] = []
  try {
    const nvmNodeDir = join(homedir(), '.nvm', 'versions', 'node')
    if (existsSync(nvmNodeDir)) {
      for (const v of readdirSync(nvmNodeDir)) {
        out.push(join(nvmNodeDir, v, 'bin', 'agy'))
      }
    }
  } catch {
    // ignore missing or unreadable NVM directory
  }
  return out
}

export function agyBinCandidates(cfg: PluginConfig): string[] {
  const { primary, fnm } = staticAgyBinCandidates(cfg)
  if (IS_WIN) return primary
  return [...primary, ...nvmAgyBinCandidates(), ...fnm]
}

/**
 * The paths a failed lookup probed, plus how to point the plugin at a binary
 * the user installed somewhere the probes do not cover.
 *
 * `agyBin` (plugin config) and `DSH_AGY_BIN` (environment) are the two
 * documented overrides; the probe order is env > runtime override > config.
 */
export interface AgyBinDiagnostics {
  /** Absolute paths probed, in probe order. */
  probed: string[]
  /** The configured `agyBin` value, when the user set one. */
  configured: string
  /** Per-platform hint listing where the official installer drops the binary. */
  installHint: string
}

export function agyBinDiagnostics(cfg: PluginConfig): AgyBinDiagnostics {
  return {
    probed: agyBinCandidates(cfg),
    configured: cfg.agyBin,
    installHint: IS_WIN
      ? 'the official installer defaults to ' + join(process.env.LOCALAPPDATA ?? '%LOCALAPPDATA%', 'agy', 'bin', 'agy.exe')
      : 'the official installer defaults to ' + join(homedir(), '.local', 'bin', 'agy'),
  }
}

export function resolveAgyBin(cfg: PluginConfig): string | null {
  // Prefer a real executable over a cmd shim and short-circuit immediately on
  // the first non-shim hit so we skip remaining stats and NVM directory scans.
  let shimHit: string | null = null
  const scan = (list: readonly string[]): string | null => {
    for (const c of list) {
      try {
        accessSync(c, constants.F_OK)
        if (!isCmdShim(c)) return c
        shimHit ??= c
      } catch {
        continue
      }
    }
    return null
  }
  const { primary, fnm } = staticAgyBinCandidates(cfg)
  const hit = scan(primary) ?? (IS_WIN ? null : scan(nvmAgyBinCandidates()) ?? scan(fnm))
  return hit ?? shimHit
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/\./).map(Number)
  const pb = b.split(/\./).map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0
    const y = pb[i] ?? 0
    if (x !== y) return x - y
  }
  return 0
}

export function parseVersion(out: string): string | null {
  const m = out.match(/(\d+\.\d+\.\d+)/)
  return m?.[1] ?? null
}