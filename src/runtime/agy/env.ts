// agy spawn environment helpers: account isolation, proxy env and quiet env.
//
// MOVED VERBATIM from src/host/runner.ts (Phase 5h). Keys and precedence are
// unchanged — the Windows USERPROFILE / HOMEDRIVE+HOMEPATH handling and the
// Linux D-Bus block are load-bearing for account isolation.
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

const IS_WIN = process.platform === 'win32'

/**
 * Environment that relocates the agy home directory for account isolation.
 * On Unix, HOME suffices. On Windows, libuv (Node) and Go both resolve the
 * home directory from USERPROFILE / HOMEDRIVE+HOMEPATH and IGNORE $HOME, so
 * omitting them silently breaks account isolation (every account would share
 * the real user profile). GEMINI_CLI_HOME is honored by the agy CLI on all
 * platforms for its .gemini dir.
 */
/**
 * Linux/Unix: env that points D-Bus at a nonexistent, per-account PRIVATE path
 * so agy cannot fall through to the desktop Secret Service (gnome-keyring) and
 * read the primary account's token. The path lives INSIDE the isolated home:
 * a shared world-writable path (e.g. /tmp/…) could be hijacked by another local
 * user binding a fake bus socket there and MITM-ing the Secret Service lookup.
 */
export function linuxDbusDisabledEnv(dir: string): { DBUS_SESSION_BUS_ADDRESS: string } {
  return { DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + join(dir, '.no-dbus-session') }
}

export const AGY_SSH_ISOLATION_VALUE = '127.0.0.1 0 127.0.0.1 0'

/**
 * `agy >= 1.5.0` treats an active `SSH_CONNECTION` env var as a headless remote
 * session and reads/writes `<HOME>/.gemini/antigravity-cli/antigravity-oauth-token`
 * directly instead of the shared OS keyring / Windows Credential Manager.
 */
export function supportsSshIsolation(agyVersion?: string | null): boolean {
  if (!agyVersion || agyVersion.trim() === '') return false
  const m = agyVersion.trim().match(/^v?(\d+)\.(\d+)/)
  if (!m) return false
  const major = Number(m[1])
  const minor = Number(m[2])
  return major > 1 || (major === 1 && minor >= 5)
}

function resolveSharedCacheHome(dir: string, dshStateDir: string): string {
  const candidate = process.env.HOME || homedir()
  if (candidate && candidate !== dir && !/[\\/]agy-accounts[\\/]/.test(candidate)) return candidate
  const parent = dirname(dshStateDir)
  if (parent && parent !== dir && parent !== dshStateDir) return parent
  return ''
}

function sharedCacheEnv(dir: string, realHome: string, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!realHome || realHome === dir) return {}
  const out: Record<string, string> = {}
  const setIfUnset = (key: string, value: string): void => {
    if (!baseEnv[key]) out[key] = value
  }
  const cacheRoot = join(realHome, '.cache')
  setIfUnset('XDG_CACHE_HOME', cacheRoot)
  setIfUnset('UV_CACHE_DIR', join(cacheRoot, 'uv'))
  setIfUnset('PIP_CACHE_DIR', process.platform === 'darwin' ? join(realHome, 'Library', 'Caches', 'pip') : join(cacheRoot, 'pip'))
  setIfUnset('NPM_CONFIG_CACHE', join(realHome, '.npm'))
  setIfUnset('npm_config_cache', join(realHome, '.npm'))
  setIfUnset('PLAYWRIGHT_BROWSERS_PATH', process.platform === 'darwin' ? join(realHome, 'Library', 'Caches', 'ms-playwright') : join(cacheRoot, 'ms-playwright'))
  setIfUnset('PUPPETEER_CACHE_DIR', join(cacheRoot, 'puppeteer'))
  setIfUnset('HF_HOME', join(cacheRoot, 'huggingface'))
  return out
}

export function isolatedHomeEnv(dir: string): Record<string, string> {
  const geminiDir = join(dir, '.gemini')
  const dshStateDir = process.env.DSH_STATE_DIR || join(homedir(), '.dsh')
  const env: Record<string, string> = {
    HOME: dir,
    GEMINI_CLI_HOME: geminiDir,
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: join(geminiDir, 'antigravity-cli'),
    DSH_STATE_DIR: dshStateDir,
    // Instruct agy >= 1.5 to bypass the shared OS keyring / Windows Credential
    // Manager and use this isolated HOME's own antigravity-oauth-token file.
    SSH_CONNECTION: AGY_SSH_ISOLATION_VALUE,
    // Share non-credential package/browser/ML caches with the real user home
    // so multi-account pools do not duplicate tens of GB of uv/playwright/npm
    // caches inside every isolated account slot.
    ...sharedCacheEnv(dir, resolveSharedCacheHome(dir, dshStateDir)),
  }
  if (IS_WIN) {
    env.USERPROFILE = dir
    const m = dir.match(/^([A-Za-z]:)(.*)$/)
    if (m) {
      env.HOMEDRIVE = m[1] as string
      env.HOMEPATH = m[2] as string
    }
  } else if (process.platform === 'linux') {
    // Linux/Unix: block the user-wide D-Bus Secret Service session bus so agy
    // is forced to read the isolated per-account token file instead of falling
    // through to the desktop's gnome-keyring / secret-tool (which holds the primary).
    Object.assign(env, linuxDbusDisabledEnv(dir))
  }
  return env
}

/**
 * Loopback hosts a proxy must never be asked to reach: the MCP bridge, the
 * media/embed routes, the OAuth callback server and every `127.0.0.1:<port>`
 * probe live there. Without this, a machine-wide proxy turns our own local
 * calls into "proxy refused 127.0.0.1:9" noise and stalls boot.
 */
export const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'] as const

const NO_PROXY_KEYS = ['NO_PROXY', 'no_proxy'] as const

/** Append the loopback entries to whatever NO_PROXY the operator already set. */
export function ensureLoopbackNoProxy(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const current = (env.NO_PROXY ?? env.no_proxy ?? '').trim()
  const entries = current === '' ? [] : current.split(',').map((s) => s.trim()).filter(Boolean)
  const lower = new Set(entries.map((e) => e.toLowerCase()))
  let changed = current === ''
  for (const host of LOOPBACK_NO_PROXY) {
    if (!lower.has(host)) {
      entries.push(host)
      changed = true
    }
  }
  if (!changed) return env
  const merged = entries.join(',')
  env.NO_PROXY = merged
  env.no_proxy = merged
  return env
}

/**
 * Collapse the case-paired proxy variables on Windows.
 *
 * Windows environment blocks are case-INSENSITIVE and PowerShell's `env:`
 * provider refuses to enumerate a block that contains two names differing only
 * in case ("An item with the same key has already been added"), and
 * `Start-Process` fails outright. Writing `HTTPS_PROXY` next to an inherited
 * `https_proxy` reproduced exactly that in every child we spawn (agv/MCP/node).
 *
 * A single uppercase entry is fully sufficient there: Node's `process.env`
 * inside the child is itself a case-insensitive proxy, so a lowercase reader
 * still resolves it. POSIX is left untouched — those are distinct variables and
 * several tools read only the lowercase spelling.
 */
export function foldProxyEnvCase(env: NodeJS.ProcessEnv, platform: string = process.platform): NodeJS.ProcessEnv {
  if (platform !== 'win32') return env
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['HTTP_PROXY', 'http_proxy'],
    ['HTTPS_PROXY', 'https_proxy'],
    ['ALL_PROXY', 'all_proxy'],
    ['NO_PROXY', 'no_proxy'],
  ]
  for (const [upper, lower] of pairs) {
    const upperValue = typeof env[upper] === 'string' ? env[upper] : undefined
    const lowerValue = typeof env[lower] === 'string' ? env[lower] : undefined
    const value = (upperValue ?? lowerValue ?? '').trim()
    delete env[upper]
    delete env[lower]
    if (value !== '') env[upper] = value
  }
  return env
}

/**
 * Standard proxy env block for one proxy URL. agy is a Go binary and only
 * honors HTTP(S)_PROXY / ALL_PROXY; GUI hosts don't inherit shell proxy
 * env, so the plugin injects this explicitly (global config or per-account).
 * Exported for tests.
 *
 * Call {@link foldProxyEnvCase} afterwards for the Windows spawn path.
 */
export function proxyEnvFor(proxyUrl: string | undefined | null): Record<string, string> {
  const url = proxyUrl?.trim()
  if (!url) return {}
  return {
    ALL_PROXY: url,
    HTTPS_PROXY: url,
    HTTP_PROXY: url,
    all_proxy: url,
    https_proxy: url,
    http_proxy: url,
  }
}

/**
 * Quiet env for every agy spawn (issue #23).
 *
 * agy.exe itself creates a visible conhost on Windows — especially via its
 * `--bg-updater` auto-update child chain — even when the parent spawn used
 * `windowsHide: true`. Both switches are present in the official binary.
 * Existing values win so operators can opt out (`=0`).
 */
export function withAgyQuietEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...env,
    AGY_CLI_DISABLE_AUTO_UPDATE: env.AGY_CLI_DISABLE_AUTO_UPDATE ?? '1',
    AGY_CLI_INTERACTIVE_HEADLESS: env.AGY_CLI_INTERACTIVE_HEADLESS ?? '1',
    AGY_CLI_NONINTERACTIVE_HEADLESS: env.AGY_CLI_NONINTERACTIVE_HEADLESS ?? '1',
    BROWSER: env.BROWSER ?? 'none',
    CI: env.CI ?? '1',
  }
}

/**
 * Environment for spawning a script through `process.execPath`.
 *
 * In the packaged desktop host `process.execPath` is the **Electron binary**,
 * not node: without this flag the child would boot a second GUI instance
 * instead of executing the script. Plain node ignores the variable, so the
 * POSIX/test paths are unaffected.
 */
export function nodeScriptEnv<T extends object>(env: T): T & { ELECTRON_RUN_AS_NODE: string } {
  return { ...env, ELECTRON_RUN_AS_NODE: '1' }
}

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'] as const
let warnedSystemProxyDetection = false

/**
 * GUI-launched hosts (especially Windows) often do not inherit the shell's
 * proxy variables. When the child env has no proxy configured at all, fall
 * back to the host's detected system proxy so `agy acp` can reach Google
 * APIs (issue #409). An explicit proxy in the env always wins and is never
 * overwritten. Loopback hosts are appended to NO_PROXY so the local MCP bridge
 * / media routes stay direct; Windows case-folding happens afterwards.
 */
export function applySystemProxyFallback(
  env: NodeJS.ProcessEnv,
  detectProxy: () => string | undefined,
  log?: (msg: string) => void,
  platform: string = process.platform,
): NodeJS.ProcessEnv {
  if (PROXY_ENV_KEYS.some((key) => (env[key] ?? '').trim() !== '')) return env
  let proxy: string | undefined
  try {
    proxy = detectProxy()
  } catch (err) {
    if (!warnedSystemProxyDetection) {
      warnedSystemProxyDetection = true
      log?.(`system proxy detection failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    return env
  }
  const trimmed = proxy?.trim() ?? ''
  if (trimmed === '') return env
  Object.assign(env, proxyEnvFor(trimmed))
  ensureLoopbackNoProxy(env)
  foldProxyEnvCase(env, platform)
  return env
}
