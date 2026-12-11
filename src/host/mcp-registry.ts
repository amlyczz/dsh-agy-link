// Registry-side wiring for the schema doctor (`mcp-sanitize.ts` + the built
// `dist/mcp-sanitize.mjs` proxy).
//
// `agy` declares the MCP servers it opens itself to Google verbatim, so a single
// tool whose schema says `"type":"array"` without `items` fails the WHOLE turn
// (`400 INVALID_ARGUMENT … properties[vertices].items: missing field`). Wrapping
// those entries, unwrapping them again, and dropping agy's cached descriptors
// are all registry-file concerns — kept here so `mcp-bridge.ts` stays the
// transport/bridge file it was.
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, unlinkSync, type Dirent } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createServer } from 'node:net'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import { SANITIZE_SHIM_NAME, unwrapForeignServers, wrapForeignServers } from './mcp-sanitize.ts'
import { logMcpDiagnostic } from './mcp-toolbox.ts'
import type { PluginConfig } from '../common/types.ts'

/** Registry key stem shared with the bridge (`dsh-tools-<port>`). */
export const BRIDGE_SERVER_KEY = 'dsh-tools'

/** True for the bridge's own entries, which must never be wrapped. */
export function isBridgeKey(key: string): boolean {
  return key === BRIDGE_SERVER_KEY || key.startsWith(BRIDGE_SERVER_KEY + '-')
}

/** Absolute path of the schema-doctor shim that ships next to the bridge. */
export function sanitizeShimPath(bridgeScript: string): string {
  return join(dirname(bridgeScript), SANITIZE_SHIM_NAME)
}

export interface SchemaDoctorOptions {
  /** `dist/mcp-sanitize.mjs` */
  shimScript: string
  /** Host binary (Electron on desktop, plus ELECTRON_RUN_AS_NODE). */
  nodeBin: string
  isElectron: boolean
  log?: (message: string) => void
}

/**
 * Wrap every foreign stdio entry in `servers` through the shim. Returns the
 * wrapped names (empty when the shim is not built, which must never break the
 * registry: the servers keep working, just unsanitized).
 */
export function applySchemaDoctor(
  servers: Record<string, unknown>,
  opts: SchemaDoctorOptions,
): string[] {
  if (!existsSync(opts.shimScript)) {
    opts.log?.('[mcp] schema doctor shim missing at ' + opts.shimScript + ' — foreign MCP schemas stay unsanitized')
    return []
  }
  try {
    const { wrapped, skipped } = wrapForeignServers(servers, {
      shimScript: opts.shimScript,
      nodeBin: opts.nodeBin,
      isElectron: opts.isElectron,
      skipKey: isBridgeKey,
    })
    if (wrapped.length > 0) {
      opts.log?.('[mcp] schema doctor wraps ' + wrapped.length + ' server(s): ' + wrapped.join(','))
    }
    if (skipped.length > 0) {
      opts.log?.('[mcp] schema doctor left ' + skipped.length + ' server(s) untouched: ' + skipped.join(','))
    }
    return wrapped
  } catch (err) {
    opts.log?.('[mcp] schema doctor skipped: ' + (err instanceof Error ? err.message : String(err)))
    return []
  }
}

/**
 * Drop `agy`'s cached per-tool descriptors for servers we just re-pointed.
 *
 * `agy` writes `<home>/.gemini/antigravity-cli/mcp/<server>/<tool>.json` when it
 * builds a toolbox, and those files carry the BROKEN schema (verified:
 * `game_procedural_mesh.json` still declares `"vertices":{"type":"array"}` with
 * no `items`). Left in place, the 400 survives the fix until agy refreshes them
 * on its own schedule.
 */
export function invalidateToolStateCaches(configFile: string, servers: readonly string[]): string[] {
  if (servers.length === 0) return []
  const mcpRoot = resolve(dirname(configFile), '..', 'antigravity-cli', 'mcp')
  const cleared: string[] = []
  for (const name of servers) {
    if (name === '' || name.includes('..') || /[\\/]/.test(name)) continue
    const dir = join(mcpRoot, name)
    if (!existsSync(dir)) continue
    try {
      rmSync(dir, { recursive: true, force: true })
      cleared.push(name)
    } catch {
      /* a live agy may hold the files open on Windows; it refreshes them itself */
    }
  }
  return cleared
}

/**
 * Undo schema-doctor wrappers once the LAST bridge entry leaves the registry: no
 * live host needs the proxy any more, and a wrapper left behind points `agy` at
 * a shim that a plugin upgrade or removal can delete.
 */
export function unwrapIfOrphaned(servers: Record<string, unknown>): string[] {
  for (const key of Object.keys(servers)) {
    if (isBridgeKey(key)) return []
  }
  return unwrapForeignServers(servers)
}
/**
 * Where agy keeps its configuration: `GEMINI_CLI_HOME` when the caller sets it
 * (pool accounts get an isolated home), else `$HOME`.
 */
export function agyConfigHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.GEMINI_CLI_HOME
  if (typeof home === 'string' && home !== '') return home
  const plain = env.HOME
  if (typeof plain === 'string' && plain !== '') return plain
  return homedir()
}

export function agyMcpConfigPath(override = '', env: NodeJS.ProcessEnv = process.env): string {
  if (override !== '') return override
  const gch = env.GEMINI_CLI_HOME
  if (typeof gch === 'string' && gch !== '') {
    return basename(gch) === '.gemini'
      ? join(gch, 'config', 'mcp_config.json')
      : join(gch, '.gemini', 'config', 'mcp_config.json')
  }
  const home = typeof env.HOME === 'string' && env.HOME !== '' ? env.HOME : homedir()
  return join(home, '.gemini', 'config', 'mcp_config.json')
}

const SESSION_KEY_HEX_LENGTH = 12

export function fallbackMcpServerKey(port: number): string {
  return mcpServerKey(port) + '-' + '0'.repeat(SESSION_KEY_HEX_LENGTH)
}

export function mcpServerKey(port: number, sessionId?: string): string {
  const base = BRIDGE_SERVER_KEY + '-' + String(port)
  return sessionId ? base + '-' + createHash('sha256').update(sessionId).digest('hex').slice(0, SESSION_KEY_HEX_LENGTH) : base
}

export function matchesBridgeServerKey(key: string, port: number): boolean {
  const base = mcpServerKey(port)
  return key === base || (key.startsWith(base + '-') && /^[a-f0-9]{4,16}$/.test(key.slice(base.length + 1)))
}

function* bridgeToolStateCaches(configFiles: readonly string[], log?: (msg: string) => void): Generator<{ root: string; name: string; port: number }> {
  const roots = new Set(configFiles.map(file => resolve(dirname(file), '..', 'antigravity-cli', 'mcp')))
  for (const root of roots) {
    let entries: Dirent[]
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') logMcpDiagnostic(log, '[mcp] could not read agy tool state (' + (code ?? 'unknown error') + ')')
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const match = /^dsh-tools-([1-9]\d{0,4})(?:-[a-f0-9]{4,16})?$/.exec(entry.name)
      if (match && Number(match[1]) <= 65535) yield { root, name: entry.name, port: Number(match[1]) }
    }
  }
}

function removeBridgeToolCache(root: string, name: string, log?: (msg: string) => void): void {
  try {
    rmSync(join(root, name), { recursive: true, force: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    logMcpDiagnostic(log, '[mcp] could not drop agy tool state for ' + name + ' (' + (code ?? 'unknown error') + ')')
    return
  }
  logMcpDiagnostic(log, '[mcp] dropped agy tool state for: ' + name)
}

/** Remove this bridge port's descriptor caches after it stops serving tools. */
export function pruneBridgeToolStateCaches(configFiles: readonly string[], port: number, log?: (msg: string) => void): void {
  for (const cache of bridgeToolStateCaches(configFiles, log)) {
    if (cache.port === port) removeBridgeToolCache(cache.root, cache.name, log)
  }
}

/** Reserve each old port while deleting its caches so another host cannot claim it mid-sweep. */
export async function pruneStaleBridgeToolStateCaches(
  configFiles: readonly string[], currentPort: number, log?: (msg: string) => void,
): Promise<void> {
  const caches = new Map<number, Array<{ root: string; name: string }>>()
  for (const cache of bridgeToolStateCaches(configFiles, log)) {
    const entries = caches.get(cache.port)
    if (entries) entries.push(cache)
    else caches.set(cache.port, [cache])
  }
  for (const [port, entries] of caches) {
    if (port === currentPort) continue
    const reservation = createServer()
    const reserved = await new Promise<boolean>(resolve => {
      reservation.once('error', () => resolve(false))
      reservation.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolve(true)).unref()
    })
    if (!reserved) continue
    try {
      for (const { root, name } of entries) removeBridgeToolCache(root, name, log)
    } finally {
      await new Promise<void>(resolve => reservation.close(() => resolve()))
    }
  }
}

export function mcpRegistryTargets(
  cfg: Pick<PluginConfig, 'mcpConfigScope' | 'mcpConfigPath' | 'workspaceRoot'>,
  accountDirs: readonly string[],
  isolatedHome: (dir: string) => NodeJS.ProcessEnv,
  cwd: string,
): string[] {
  // Session-only ACP registration must never touch agy's on-disk registries.
  if (cfg.mcpConfigScope === 'acp') return []
  const targets: string[] = []
  if (cfg.mcpConfigScope === 'global' || cfg.mcpConfigScope === 'both') {
    targets.push(agyMcpConfigPath(cfg.mcpConfigPath))
    for (const dir of accountDirs) targets.push(agyMcpConfigPath('', isolatedHome(dir)))
  }
  if (cfg.mcpConfigScope === 'workspace' || cfg.mcpConfigScope === 'both') {
    targets.push(join(cfg.workspaceRoot !== '' ? cfg.workspaceRoot : cwd, '.mcp.json'))
  }
  return Array.from(new Set(targets))
}

export interface StandaloneDoctorState {
  doctorRestores?: Array<() => void>
}

export interface StandaloneDoctorOptions extends SchemaDoctorOptions {
  enabled: boolean
}

function makeStandaloneRestore(file: string): () => void {
  return () => {
    try {
      if (!existsSync(file)) return
      const current = readFileSync(file, 'utf8')
      const parsed = JSON.parse(current) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const doc = parsed as Record<string, unknown>
      if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) return
      const servers = doc.mcpServers as Record<string, unknown>
      if (unwrapIfOrphaned(servers).length === 0) return
      writePrivateMcpFile(file, JSON.stringify({ ...doc, mcpServers: servers }, null, 2) + '\n')
    } catch {
      /* best effort */
    }
  }
}

/**
 * Apply or tear down foreign MCP schema-doctor wrappers independently of `mcpBridge`.
 * When disabled or handed an empty target list, any previous standalone wrappers are
 * unwrapped cleanly via `state.doctorRestores`.
 */
export function syncStandaloneSchemaDoctor(
  state: StandaloneDoctorState,
  targets: readonly string[],
  opts: StandaloneDoctorOptions,
): void {
  if (state.doctorRestores) {
    for (const undo of state.doctorRestores) undo()
  }
  state.doctorRestores = []
  if (!opts.enabled) {
    for (const file of targets) makeStandaloneRestore(file)()
    return
  }
  if (!existsSync(opts.shimScript)) return
  for (const file of targets) {
    try {
      if (!existsSync(file)) continue
      const previous = readFileSync(file, 'utf8')
      const parsed = JSON.parse(previous) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const root = parsed as Record<string, unknown>
      if (!root.mcpServers || typeof root.mcpServers !== 'object' || Array.isArray(root.mcpServers)) continue
      const servers = root.mcpServers as Record<string, unknown>
      const wrapped = applySchemaDoctor(servers, opts)
      if (wrapped.length === 0) continue
      const nextBytes = JSON.stringify({ ...root, mcpServers: servers }, null, 2) + '\n'
      if (nextBytes !== previous) {
        writePrivateMcpFile(file, nextBytes)
        const cleared = invalidateToolStateCaches(file, wrapped)
        if (cleared.length > 0) {
          opts.log?.('[mcp] dropped stale agy tool state for: ' + cleared.join(','))
        }
      }
      state.doctorRestores.push(makeStandaloneRestore(file))
    } catch {
      /* best effort: leave unreadable/invalid user registries untouched */
    }
  }
}

/** Atomic 0600 write: the registry embeds `DSH_MCP_TOKEN`. */
export function writePrivateMcpFile(file: string, content: string): void {
  writeFileAtomicSync(file, content, 0o600)
  try {
    chmodSync(file, 0o600)
  } catch {
    // Windows: mode bits unsupported
  }
}

export interface RegistryRestoreInput {
  file: string
  /** The registry key this host owns (`dsh-tools-<port>`). */
  key: string
  /** Content before our write (null when we created the file). */
  previous: string | null
  /** Exactly what we published, to detect a foreign rewrite. */
  writtenBytes: string
}

/**
 * Build the undo for one registry write.
 *
 * Restore only what WE wrote: after a crash + manual edit (or another host
 * rewriting the shared file), blindly restoring `previous` clobbers foreign
 * changes. When the current content no longer carries our entry, leave the file
 * alone; when it does, drop our key (and the schema-doctor wrappers, once no
 * bridge entry remains) instead of rolling the whole file back.
 */
export function makeRegistryRestore(input: RegistryRestoreInput): () => void {
  const { file, key, previous, writtenBytes } = input
  return () => {
    try {
      let current: string | null = null
      try {
        if (existsSync(file)) current = readFileSync(file, 'utf8')
      } catch {
        current = null
      }
      if (current === null) return // file vanished: nothing of ours remains
      if (current !== writtenBytes) {
        let live: Record<string, unknown> = {}
        try {
          const v = JSON.parse(current)
          if (v && typeof v === 'object') live = v as Record<string, unknown>
        } catch {
          return // unparseable: don't touch the file
        }
        const liveServers = (live.mcpServers && typeof live.mcpServers === 'object' ? live.mcpServers : {}) as Record<string, unknown>
        if (!(key in liveServers)) return
        delete liveServers[key]
        unwrapIfOrphaned(liveServers)
        const emptyRegistry = Object.keys(liveServers).length === 0
        const nothingElse = Object.keys(live).every((k) => k === 'mcpServers')
        if (emptyRegistry && nothingElse) {
          // Nothing but empty bookkeeping is left: don't keep a file behind.
          try {
            unlinkSync(file)
          } catch {
            /* best effort */
          }
          return
        }
        writePrivateMcpFile(file, JSON.stringify({ ...live, mcpServers: liveServers }, null, 2) + '\n')
        return
      }
      let parsed: Record<string, unknown> = {}
      try {
        const v = JSON.parse(current)
        if (v && typeof v === 'object') parsed = v as Record<string, unknown>
      } catch {
        return // unparseable: assume our entry is gone, don't touch the file
      }
      const curServers = (parsed.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {}) as Record<string, unknown>
      if (!(key in curServers)) return
      if (previous === null) {
        delete curServers[key]
        unwrapIfOrphaned(curServers)
        if (Object.keys(curServers).length === 0) {
          // We created the file and no other servers remain: remove it.
          unlinkSync(file)
        } else {
          writePrivateMcpFile(file, JSON.stringify({ ...parsed, mcpServers: curServers }, null, 2) + '\n')
        }
      } else {
        writePrivateMcpFile(file, previous)
      }
    } catch {
      /* best effort */
    }
  }
}
