// Zero-MCP probe home for probe-only `agy` spawns (`usage`, `credits`,
// `models`, `acp` tier probe, and warmup `-p hi`).
//
// `agy` loads MCP servers and hooks from `$HOME/.gemini/config/mcp_config.json`
// (overriding only `GEMINI_CLI_HOME` is ignored for MCP spawning), so every
// probe otherwise forks every user MCP server wrapped in Electron shims.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { stateDir } from '../../common/config.ts'

const EMPTY_MCP_CONFIG = '{"mcpServers":{}}\n'
const EMPTY_HOOKS_CONFIG = '{}\n'

/** Source home holding the account's real `.gemini/antigravity-cli` credentials. */
export function resolveProbeSourceHome(env: NodeJS.ProcessEnv): string {
  const raw = env.HOME || env.USERPROFILE || homedir()
  return typeof raw === 'string' ? raw.trim() : ''
}

function fileHasNonEmptyEntries(file: string, nestedKey?: string): boolean {
  try {
    if (!existsSync(file)) return false
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const obj = parsed as Record<string, unknown>
    const target = nestedKey ? obj[nestedKey] : obj
    if (!target || typeof target !== 'object' || Array.isArray(target)) return false
    return Object.keys(target as Record<string, unknown>).length > 0
  } catch {
    return false
  }
}

/** True when `sourceHome` configures at least one MCP server or hook that probes should skip. */
export function hasConfiguredMcpOrHooks(sourceHome: string): boolean {
  const cfgDir = join(sourceHome, '.gemini', 'config')
  return fileHasNonEmptyEntries(join(cfgDir, 'mcp_config.json'), 'mcpServers')
    || fileHasNonEmptyEntries(join(cfgDir, 'hooks.json'))
}

function writeIfDifferent(file: string, content: string): void {
  let existing = ''
  try {
    if (existsSync(file)) existing = readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') existing = ''
  }
  if (existing === content) return
  writeFileSync(file, content, 'utf8')
}

function syncOptionalFile(src: string, dst: string, opts?: { mode?: number; removeWhenMissing?: boolean }): void {
  if (!existsSync(src)) {
    if (opts?.removeWhenMissing && existsSync(dst)) rmSync(dst, { force: true })
    return
  }
  const st = lstatSync(src)
  if (!st.isFile()) return
  const data = readFileSync(src)
  if (existsSync(dst)) {
    const existing = readFileSync(dst)
    if (existing.equals(data)) return
  }
  mkdirSync(dirname(dst), { recursive: true })
  writeFileSync(dst, data, opts?.mode !== undefined ? { mode: opts.mode } : undefined)
}

function removeLinkOnly(linkPath: string): void {
  // On Windows, NTFS directory junctions are removed via rmdirSync; POSIX
  // symlinks use unlinkSync. Neither ever traverses into the target directory.
  try {
    unlinkSync(linkPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'EPERM' || code === 'EISDIR') rmdirSync(linkPath)
    else throw err
  }
}

function ensureLink(linkPath: string, targetPath: string, platform: NodeJS.Platform): boolean {
  const desired = resolve(targetPath)
  try {
    const st = lstatSync(linkPath)
    if (st.isSymbolicLink()) {
      const current = resolve(readlinkSync(linkPath))
      if (current === desired) return true
      removeLinkOnly(linkPath)
    } else {
      // Never replace a real directory/file with a symlink.
      return false
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false
  }
  symlinkSync(desired, linkPath, platform === 'win32' ? 'junction' : 'dir')
  return true
}

/**
 * Windows: Go's `os.MkdirAll` fails with `ERROR_ALREADY_EXISTS` ("Cannot create
 * a file when that file already exists") when traversing an NTFS junction at
 * `probe-home/.gemini/antigravity-cli` to create `log`/`crashes` (issue #421).
 * Use a real directory there (self-healing any legacy junction from v0.6.194+)
 * and mirror only the small files probes read.
 */
function ensureWindowsProbeCliDir(probeCliDir: string, cliDataSrc: string): boolean {
  try {
    const st = lstatSync(probeCliDir)
    if (st.isSymbolicLink()) {
      removeLinkOnly(probeCliDir)
    } else if (!st.isDirectory()) {
      return false
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false
  }
  mkdirSync(probeCliDir, { recursive: true })
  syncOptionalFile(join(cliDataSrc, 'antigravity-oauth-token'), join(probeCliDir, 'antigravity-oauth-token'), { mode: 0o600, removeWhenMissing: true })
  syncOptionalFile(join(cliDataSrc, 'settings.json'), join(probeCliDir, 'settings.json'), { removeWhenMissing: true })
  syncOptionalFile(join(cliDataSrc, 'last_check.timestamp'), join(probeCliDir, 'last_check.timestamp'))
  syncOptionalFile(join(cliDataSrc, 'cache', 'default_project_id.txt'), join(probeCliDir, 'cache', 'default_project_id.txt'))
  return true
}

function winProfileVars(dir: string): Record<string, string> {
  const out: Record<string, string> = { USERPROFILE: dir }
  const m = dir.match(/^([A-Za-z]:)(.*)$/)
  if (m && m[1] && m[2] !== undefined) {
    out.HOMEDRIVE = m[1]
    out.HOMEPATH = m[2]
  }
  return out
}

/**
 * Return an env pointing `HOME` (and `USERPROFILE`/`GEMINI_CLI_HOME`/
 * `ANTIGRAVITY_GEMINI_DIR`) at a reusable zero-MCP probe home while keeping
 * OAuth credentials and `antigravity-unified-session` live (POSIX symlinks
 * `.gemini/antigravity-cli` + macOS `Library`; Windows uses a real directory to
 * avoid Go `os.MkdirAll` NTFS junction failures, issue #421). Falls back to
 * `env` unchanged when nothing is configured or setup fails.
 */
export function prepareZeroMcpProbeEnv(
  env: NodeJS.ProcessEnv,
  opts?: { probeDir?: string; platform?: NodeJS.Platform },
): NodeJS.ProcessEnv {
  const platform = opts?.platform ?? process.platform
  const sourceHome = resolveProbeSourceHome(env)
  if (!sourceHome || !existsSync(sourceHome) || !hasConfiguredMcpOrHooks(sourceHome)) return env
  const cliDataSrc = join(sourceHome, '.gemini', 'antigravity-cli')
  if (!existsSync(cliDataSrc)) return env

  const probeDir = opts?.probeDir
    ?? (resolve(sourceHome) === resolve(homedir())
      ? join(stateDir(), 'probe-home-primary')
      : join(sourceHome, '.probe-home'))

  try {
    const probeGemini = join(probeDir, '.gemini')
    const probeCfg = join(probeGemini, 'config')
    const probeCliDir = join(probeGemini, 'antigravity-cli')
    mkdirSync(probeCfg, { recursive: true })
    writeIfDifferent(join(probeCfg, 'mcp_config.json'), EMPTY_MCP_CONFIG)
    writeIfDifferent(join(probeCfg, 'hooks.json'), EMPTY_HOOKS_CONFIG)
    syncOptionalFile(
      join(sourceHome, '.gemini', 'antigravity-unified-session'),
      join(probeGemini, 'antigravity-unified-session'),
      { removeWhenMissing: true },
    )
    const appDataDir = platform === 'win32'
      ? (ensureWindowsProbeCliDir(probeCliDir, cliDataSrc) ? probeCliDir : null)
      : (ensureLink(probeCliDir, cliDataSrc, platform) ? cliDataSrc : null)
    if (appDataDir === null) return env
    if (platform === 'darwin') {
      const libSrc = join(sourceHome, 'Library')
      if (existsSync(libSrc)) {
        if (!ensureLink(join(probeDir, 'Library'), libSrc, platform)) return env
      }
    }
    return {
      ...env,
      HOME: probeDir,
      GEMINI_CLI_HOME: probeGemini,
      ANTIGRAVITY_GEMINI_DIR: probeGemini,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ...(platform === 'win32' ? winProfileVars(probeDir) : {}),
    }
  } catch {
    return env
  }
}
