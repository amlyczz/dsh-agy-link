// Registry-side wiring for the schema doctor (`mcp-sanitize.ts` + the built
// `dist/mcp-sanitize.mjs` proxy).
//
// `agy` declares the MCP servers it opens itself to Google verbatim, so a single
// tool whose schema says `"type":"array"` without `items` fails the WHOLE turn
// (`400 INVALID_ARGUMENT … properties[vertices].items: missing field`). Wrapping
// those entries, unwrapping them again, and dropping agy's cached descriptors
// are all registry-file concerns — kept here so `mcp-bridge.ts` stays the
// transport/bridge file it was.
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, unlinkSync, type Dirent } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createServer } from 'node:net'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import { isInvalidObjectField, readJsonConfigFileSync } from '../common/json-config-file.ts'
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

/**
 * Undo for one registry write (issue #379).
 *
 * Calling it returns `true` once settled (restored, or nothing of ours
 * remains) and `false` while pending: the file exists but is unreadable /
 * unparseable, or the restoring write failed. A pending restore is retained
 * by its owner (one per file) and retried on the next sync/teardown instead
 * of being dropped — and a settled restore is an idempotent no-op, so a
 * retry never writes twice.
 */
export interface ConfigRestore {
  (): boolean
  readonly file: string
  /** Registry key this restore removes, when it owns one (bridge restores). */
  readonly key?: string
  /** False when nothing was written because an existing config was preserved. */
  readonly written: boolean
  /** True after a failed attempt, until a retry settles it. */
  pending: boolean
}

type RestoreLike = () => boolean | void

function makeRestore(file: string, written: boolean, attempt: () => boolean, key?: string): ConfigRestore {
  let settled = false
  const restore = (() => {
    if (settled) return true
    const ok = attempt()
    restore.pending = !ok
    if (ok) settled = true
    return ok
  }) as ConfigRestore
  return Object.assign(restore, { file, written, pending: false, ...(key === undefined ? {} : { key }) })
}

/** A restore for a write that never happened (existing config preserved). */
function unwrittenRestore(file: string): ConfigRestore {
  return makeRestore(file, false, () => true)
}

export function restoreFileOf(restore: RestoreLike): string | undefined {
  return (restore as Partial<ConfigRestore>).file
}

/** True when `restores` already tracks `file` (active or pending). */
export function hasRestoreFor(restores: readonly RestoreLike[], file: string): boolean {
  return restores.some((restore) => restoreFileOf(restore) === file)
}

/** True when `file` already has a pending (failed, awaiting retry) restore. */
export function hasPendingRestoreFor(restores: readonly RestoreLike[], file: string): boolean {
  return restores.some(
    (restore) => (restore as Partial<ConfigRestore>).pending === true && restoreFileOf(restore) === file,
  )
}

/**
 * Collapse duplicate pending records for the same `(file, key)`: toggling
 * `schemaDoctor` re-registers a file under the same bridge key, so a failed
 * teardown would otherwise keep two pending records whose retries do the
 * identical removal. Records for different keys in one file are distinct
 * removals and are all kept.
 */
export function dedupePendingRestores(restores: RestoreLike[]): RestoreLike[] {
  const seen = new Set<string>()
  return restores.filter((restore) => {
    const { file, key, pending } = restore as Partial<ConfigRestore>
    if (pending !== true || file === undefined) return true
    const id = file + '\0' + (key ?? '')
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/** Attempt every restore; return only the ones still pending. */
export function attemptRestores(restores: readonly RestoreLike[]): RestoreLike[] {
  return dedupePendingRestores(restores.filter((restore) => {
    try {
      return restore() === false
    } catch {
      return true
    }
  }))
}

/**
 * Retry pending restores AND optionally undo active restores whose target file
 * left `targets`. Returns the records to keep.
 */
export function reconcileBridgeRestores(
  restores: readonly RestoreLike[],
  targets?: readonly string[],
  onSettledOutOfScope?: (file: string) => void,
): RestoreLike[] {
  const inScope = targets ? new Set(targets) : null
  return dedupePendingRestores(restores.filter((restore) => {
    const file = restoreFileOf(restore)
    const isPending = (restore as Partial<ConfigRestore>).pending === true
    const outOfScope = inScope !== null && file !== undefined && !inScope.has(file)
    if (!isPending && !outOfScope) return true
    try {
      const stillPending = restore() === false
      if (!stillPending && outOfScope) onSettledOutOfScope?.(file)
      return stillPending
    } catch {
      return true
    }
  }))
}

/** Retry only restores a previous attempt left pending; active ones stay untouched. */
export function retryPendingRestores(restores: readonly RestoreLike[]): RestoreLike[] {
  return reconcileBridgeRestores(restores)
}

export interface StandaloneDoctorState {
  doctorRestores?: RestoreLike[]
}

export interface StandaloneDoctorOptions extends SchemaDoctorOptions {
  enabled: boolean
}

function makeStandaloneRestore(file: string, log?: (message: string) => void): ConfigRestore {
  return makeRestore(file, true, () => {
    try {
      const read = readJsonConfigFileSync(file)
      if (read.status === 'missing') return true
      if (read.status === 'unreadable') {
        log?.(`[mcp] could not restore MCP config ${file} (${read.reason}); preserving it and keeping a pending restore for retry`)
        return false
      }
      const doc = read.doc
      if (doc.mcpServers === undefined || isInvalidObjectField(doc.mcpServers)) return true
      const servers = doc.mcpServers as Record<string, unknown>
      if (unwrapIfOrphaned(servers).length === 0) return true
      writePrivateMcpFile(file, JSON.stringify({ ...doc, mcpServers: servers }, null, 2) + '\n')
      return true
    } catch (err) {
      log?.(`[mcp] could not restore MCP config ${file} (${err instanceof Error ? err.message : String(err)}); keeping a pending restore for retry`)
      return false
    }
  })
}

/**
 * Apply or tear down foreign MCP schema-doctor wrappers independently of `mcpBridge`.
 * When disabled or handed an empty target list, previous standalone wrappers are
 * unwrapped via `state.doctorRestores`. The same undo applies while still
 * enabled when a wrapped target leaves the configured scope (e.g.
 * `mcpConfigScope` global|both -> workspace/acp) or the shim disappears: an
 * active wrapper must never be left pointing third-party servers at a stale
 * or missing shim (PR #384 review). An existing-but-unreadable registry is
 * preserved with a warning (issue #379), a failed unwrap stays pending (one
 * record per file), and the next sync retries it.
 */
export function syncStandaloneSchemaDoctor(
  state: StandaloneDoctorState,
  targets: readonly string[],
  opts: StandaloneDoctorOptions,
): void {
  if (!opts.enabled) {
    state.doctorRestores = attemptRestores(state.doctorRestores ?? [])
    for (const file of targets) {
      if (hasRestoreFor(state.doctorRestores, file)) continue
      const restore = makeStandaloneRestore(file, opts.log)
      if (!restore()) state.doctorRestores.push(restore)
    }
    return
  }
  const shimPresent = existsSync(opts.shimScript)
  const inScope = new Set(targets)
  state.doctorRestores = dedupePendingRestores((state.doctorRestores ?? []).filter((restore) => {
    const { file, pending } = restore as Partial<ConfigRestore>
    // Active + in scope + shim present: the wrapper is still wanted, keep it
    // untouched. Everything else — pending retries, targets that left the
    // scope, a missing shim — is attempted now and kept only while pending.
    if (pending !== true && shimPresent && file !== undefined && inScope.has(file)) return true
    try {
      return restore() === false
    } catch {
      return true
    }
  }))
  if (!shimPresent) return
  for (const file of targets) {
    const read = readJsonConfigFileSync(file)
    if (read.status === 'missing') continue
    if (read.status === 'unreadable' || isInvalidObjectField(read.doc.mcpServers)) {
      const reason = read.status === 'unreadable' ? read.reason : 'mcpServers is not an object'
      opts.log?.(`[mcp] preserving existing MCP config ${file} (${reason}); schema doctor not applied, will retry on next sync`)
      continue
    }
    const root = read.doc
    if (root.mcpServers === undefined) continue
    const servers = root.mcpServers as Record<string, unknown>
    const wrapped = applySchemaDoctor(servers, opts)
    if (wrapped.length === 0) continue
    const nextBytes = JSON.stringify({ ...root, mcpServers: servers }, null, 2) + '\n'
    if (nextBytes !== read.text) {
      try {
        writePrivateMcpFile(file, nextBytes)
      } catch (err) {
        opts.log?.(`[mcp] could not write MCP config ${file} (${err instanceof Error ? err.message : String(err)}); will retry on next sync`)
        continue
      }
      const cleared = invalidateToolStateCaches(file, wrapped)
      if (cleared.length > 0) {
        opts.log?.('[mcp] dropped stale agy tool state for: ' + cleared.join(','))
      }
    }
    if (!hasRestoreFor(state.doctorRestores, file)) {
      state.doctorRestores.push(makeStandaloneRestore(file, opts.log))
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
  log?: (message: string) => void
}

/**
 * Build the undo for one registry write.
 *
 * Restore only what WE wrote: after a crash + manual edit (or another host
 * rewriting the shared file), blindly restoring `previous` clobbers foreign
 * changes. When the current content no longer carries our entry, leave the file
 * alone; when it does, drop our key (and the schema-doctor wrappers, once no
 * bridge entry remains) instead of rolling the whole file back. A file that
 * exists but cannot be read/parsed is preserved and the restore stays pending
 * for the next sync/teardown (issue #379) — only a confirmed-missing file
 * settles as "nothing of ours remains".
 */
export function makeRegistryRestore(input: RegistryRestoreInput): ConfigRestore {
  const { file, key, previous, writtenBytes, log } = input
  return makeRestore(file, true, () => {
    try {
      const read = readJsonConfigFileSync(file)
      if (read.status === 'missing') return true
      if (read.status === 'unreadable') {
        log?.(`[mcp] could not restore MCP config ${file} (${read.reason}); preserving it and keeping a pending restore for retry`)
        return false
      }
      const live = read.doc
      const liveServers = (isInvalidObjectField(live.mcpServers) || live.mcpServers === undefined
        ? {}
        : live.mcpServers) as Record<string, unknown>
      if (!(key in liveServers)) return true
      if (read.text === writtenBytes && previous !== null) {
        writePrivateMcpFile(file, previous)
        return true
      }
      delete liveServers[key]
      unwrapIfOrphaned(liveServers)
      const nothingElse = Object.keys(live).every((k) => k === 'mcpServers')
      if (Object.keys(liveServers).length === 0 && nothingElse) {
        // Nothing but empty bookkeeping is left: don't keep a file behind.
        unlinkSync(file)
      } else {
        writePrivateMcpFile(file, JSON.stringify({ ...live, mcpServers: liveServers }, null, 2) + '\n')
      }
      return true
    } catch (err) {
      log?.(`[mcp] could not restore MCP config ${file} (${err instanceof Error ? err.message : String(err)}); keeping a pending restore for retry`)
      return false
    }
  }, key)
}

export interface BridgeRegistryWriteInput {
  file: string
  /** The registry key this host owns (`dsh-tools-<port>`). */
  key: string
  /** The bridge server entry to publish under `key`. */
  entry: unknown
  /** Schema-doctor options, or null to unwrap foreign servers instead. */
  doctor: SchemaDoctorOptions | null
  /** Drop dead bridge entries from `servers` before publishing ours. */
  prune: (servers: Record<string, unknown>, keepKey: string) => void
  log?: (message: string) => void
}

/**
 * Publish the bridge entry into one registry file. Only a confirmed-missing
 * file is initialised: an existing-but-unreadable/unparseable registry is
 * preserved byte-for-byte with a warning and nothing is written
 * (`restore.written === false`), so the caller keeps the target retryable on
 * the next sync instead of emptying the user's config (issue #379).
 */
export function writeBridgeRegistryConfig(input: BridgeRegistryWriteInput): ConfigRestore {
  const { file, key, entry, doctor, prune, log } = input
  const read = readJsonConfigFileSync(file)
  if (read.status === 'unreadable' || (read.status === 'ok' && isInvalidObjectField(read.doc.mcpServers))) {
    const reason = read.status === 'unreadable' ? read.reason : 'mcpServers is not an object'
    log?.(`[mcp] preserving existing MCP config ${file} (${reason}); bridge entry not written, will retry on next sync`)
    return unwrittenRestore(file)
  }
  const previous = read.status === 'ok' ? read.text : null
  const root = read.status === 'ok' ? read.doc : {}
  const servers = (root.mcpServers ?? {}) as Record<string, unknown>
  prune(servers, key)
  servers[key] = entry
  // Foreign stdio servers (godot, blender, chrome-devtools, …) are declared to
  // Google verbatim by `agy`: ONE array without `items` fails every turn with
  // `400 INVALID_ARGUMENT … items: missing field`, so they are routed through
  // the schema doctor that ships next to the bridge (see mcp-sanitize.ts).
  const wrappedNames = doctor !== null
    ? applySchemaDoctor(servers, doctor)
    : (unwrapForeignServers(servers), [])
  root.mcpServers = servers
  const writtenBytes = JSON.stringify(root, null, 2) + '\n'
  try {
    mkdirSync(dirname(file), { recursive: true })
    writePrivateMcpFile(file, writtenBytes)
  } catch (err) {
    log?.(`[mcp] could not write MCP config ${file} (${err instanceof Error ? err.message : String(err)}); will retry on next sync`)
    return unwrittenRestore(file)
  }
  const cleared = invalidateToolStateCaches(file, wrappedNames)
  if (cleared.length > 0) {
    log?.('[mcp] dropped stale agy tool state for: ' + cleared.join(','))
  }
  return makeRegistryRestore({ file, key, previous, writtenBytes, ...(log === undefined ? {} : { log }) })
}
