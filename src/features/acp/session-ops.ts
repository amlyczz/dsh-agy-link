// Session restore & mode/model/effort configuration helpers for AcpProcess.
import { createHash } from 'node:crypto'
import { looksLikeAuthFailure, sleepWithAbort, type PermissionMode } from '../../common/types.ts'
import type { AccountPlanTier } from '../../common/pool-types.ts'

/** Spawn/configuration options for one resident `agy acp` process. */
export interface AcpProcessOptions {
  bin: string
  cwd: string
  env?: NodeJS.ProcessEnv
  permissionMode: PermissionMode
  sandbox?: boolean
  agent?: string
  addDirs?: readonly string[]
  preemptAutoUpdate?: boolean
  log?: (msg: string) => void
  /** Directory for the per-process `acp-*.log` (default: <state>/logs). */
  logDir?: string
  /** Explicit log file path (tests / diagnostics); overrides `logDir`. */
  logFile?: string
  /** Account this process is SUPPOSED to authenticate as (identity gate). */
  expectedEmail?: string
  /** Account has its own isolated HOME; a keyring fallback means the wrong account. */
  expectedIsolated?: boolean
}

export interface AcpStdioMcpServer {
  name: string
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
}

/**
 * Stable fingerprint of the MCP server config a session was opened with
 * (issue #378). Normalization makes equivalent configs compare equal: object
 * key order, server list order and env entry order are all insignificant
 * (duplicate env names resolve last-wins, as a spawned process would see
 * them), while `args` order stays significant. `DSH_MCP_ROUTE` is excluded:
 * it is a hot-swappable alias for the live bridge step (see
 * `bindProcessRoute`), so a route rebind must not restart the session — the
 * catalog behind it already refreshes via tools-changed. Only the hash is
 * ever stored or logged; config plaintext (tokens included) never is.
 */
export function mcpConfigFingerprint(servers: readonly AcpStdioMcpServer[] | undefined): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical)
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, canonical(v)]),
      )
    }
    return value
  }
  const normalized = (servers ?? []).map((server) => {
    const env = new Map<string, string>()
    for (const entry of server.env ?? []) {
      if (entry.name !== 'DSH_MCP_ROUTE') env.set(entry.name, entry.value)
    }
    return canonical({ ...server, env: [...env.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) })
  })
  normalized.sort((a, b) => {
    const [x, y] = [JSON.stringify(a), JSON.stringify(b)]
    return x < y ? -1 : x > y ? 1 : 0
  })
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}

/** The server fingerprint intentionally ignores hot route aliases (#378).
 * Directory grants are frozen at open just like the server catalog. */
export function sessionFingerprint(opts: { cwd: string; addDirs?: readonly string[]; mcpServers?: readonly AcpStdioMcpServer[] }): string {
  return createHash('sha256').update(JSON.stringify([
    mcpConfigFingerprint(opts.mcpServers), opts.cwd, [...new Set(opts.addDirs)].filter(dir => dir !== opts.cwd).sort(),
  ])).digest('hex')
}

export interface OpenOptions {
  cwd: string; resumeId?: string; addDirs?: readonly string[]; model?: string; effort?: string
  mode?: PermissionMode; systemPromptAppend?: string; signal?: AbortSignal; mcpServers?: readonly AcpStdioMcpServer[]
  onOpening?: (sid: string, rebuilding: boolean) => void
}

export interface AcpOpenSessionResult {
  sessionId: string
  status: AcpSessionOpenStatus
  /** True when resume/load failed to prove restoration. */
  resumeFailed: boolean
  planTier?: AccountPlanTier
}

/** How a requested session id was resolved when the session was opened. */
export type AcpSessionOpenStatus = 'cached' | 'resumed' | 'loaded' | 'created'

export function isAuthRpcError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return looksLikeAuthFailure(msg) || /\bauth_required\b|authentication required|invalid_grant|not logged into antigravity/i.test(msg)
}

/** JSON-RPC error carrying the numeric ACP `code` (e.g. `-32002` session not found). */
export class AcpRpcError extends Error {
  readonly code?: number
  constructor(message: string, code?: number) {
    super(message)
    this.name = 'AcpRpcError'
    if (code !== undefined) this.code = code
  }
}

export interface AcpSessionConfigState {
  mode: string
  model: string
  effort: string
}

export interface AcpSessionOpsHost {
  request(method: string, params: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<Record<string, unknown>>
  subscribeSession(sessionId: string, listener: (u: Record<string, unknown>) => void): () => void
  rememberModels(sid: string, response: Record<string, unknown>): void
  closeSession(sessionId: string): Promise<void>
  sessionModelsFor(sid: string): ReadonlySet<string> | undefined
}

/**
 * Restore a previously persisted ACP session via `session/resume`, falling back
 * to `session/load` with replay evidence. Empty `session/load` sessions are
 * closed immediately so they do not leak inside the resident ACP server.
 */
export async function restoreAcpSession(
  host: AcpSessionOpsHost,
  sessionId: string,
  cwd: string,
  addDirs?: readonly string[],
  signal?: AbortSignal,
  mcpServers: readonly AcpStdioMcpServer[] = [],
): Promise<{ sessionId: string; status: AcpSessionOpenStatus } | null> {
  if (signal?.aborted) throw new Error('ACP session restore aborted')
  const baseParams: Record<string, unknown> = {
    sessionId,
    cwd,
    mcpServers,
    ...(addDirs && addDirs.length > 0 ? { additionalDirectories: [...addDirs] } : {}),
  }
  try {
    const r = await host.request('session/resume', baseParams, 30_000, signal)
    const sid = typeof r.sessionId === 'string' && r.sessionId !== '' ? r.sessionId : sessionId
    host.rememberModels(sid, r)
    return { sessionId: sid, status: 'resumed' }
  } catch (err) {
    if (signal?.aborted || isAuthRpcError(err)) throw err
    // -32002 = session missing/expired: skip redundant session/load replay pass.
    if (err instanceof AcpRpcError && err.code === -32002) return null
  }
  let replayed = 0
  let cachedReadTokens = 0
  const unsub = host.subscribeSession(sessionId, (u) => {
    const kind = typeof u.sessionUpdate === 'string' ? u.sessionUpdate : ''
    if (
      kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' ||
      kind === 'user_message_chunk' || kind === 'tool_call' || kind === 'tool_call_update'
    ) {
      replayed += 1
    }
    if (kind === 'usage_update') {
      const raw = u.cachedReadTokens ?? u.cache_read_tokens ?? u.cached_read_tokens
      const n = typeof raw === 'number' ? raw : Number.NaN
      if (Number.isFinite(n) && n > cachedReadTokens) cachedReadTokens = n
    }
  })
  let closingUnrestoredSession = false
  try {
    const r = await host.request('session/load', baseParams, 30_000, signal)
    const sid = typeof r.sessionId === 'string' && r.sessionId !== '' ? r.sessionId : sessionId
    host.rememberModels(sid, r)
    const LOAD_REPLAY_STEP_MS = 100
    const LOAD_REPLAY_MAX_MS = 1500
    let waitedMs = 0
    while (replayed === 0 && cachedReadTokens === 0 && waitedMs < LOAD_REPLAY_MAX_MS) {
      await sleepWithAbort(LOAD_REPLAY_STEP_MS, signal)
      waitedMs += LOAD_REPLAY_STEP_MS
    }
    if (signal?.aborted) throw new Error('ACP session/load aborted')
    if (replayed === 0 && cachedReadTokens === 0) {
      closingUnrestoredSession = true
      await host.closeSession(sid)
      return null
    }
    return { sessionId: sid, status: 'loaded' }
  } catch (err) {
    // A failed close is not evidence that the old session is gone: fail closed
    // instead of returning null and allowing a replacement while it may live.
    if (closingUnrestoredSession || signal?.aborted || isAuthRpcError(err)) throw err
    return null
  } finally {
    unsub()
  }
}

/**
 * Apply mode/model/effort to an ACP session, skipping unchanged fields (#167).
 * Only records fields whose RPC actually succeeded, and resets `plan -> skip`
 * back to `default` mode so a session never gets trapped read-only.
 */
export async function applyAcpSessionConfig(
  host: AcpSessionOpsHost,
  sid: string,
  prev: AcpSessionConfigState | undefined,
  opts: { mode: PermissionMode; model: string; effort: string },
  signal?: AbortSignal,
): Promise<AcpSessionConfigState> {
  if (signal?.aborted) throw new Error('ACP session config aborted')
  const { mode, model, effort } = opts
  let appliedMode = prev?.mode ?? ''
  if (prev?.mode !== mode) {
    if (mode !== 'skip') {
      const ok = await host.request('session/set_mode', { sessionId: sid, modeId: mode }, 15_000, signal)
        .then(() => true)
        .catch(() => false)
      if (signal?.aborted) throw new Error('ACP session config aborted')
      if (!ok && mode === 'plan') {
        // Plan mode is a read-only safety contract. Never continue in an unknown
        // or writable ACP mode when the host could not apply it (issue #319).
        throw new Error('ACP plan mode could not be enabled (session/set_mode failed); refusing to run with write permissions')
      }
      if (ok) appliedMode = mode
    } else if (prev?.mode && prev.mode !== 'skip') {
      const ok = await host.request('session/set_mode', { sessionId: sid, modeId: 'default' }, 15_000, signal)
        .then(() => true)
        .catch(() => false)
      if (signal?.aborted) throw new Error('ACP session config aborted')
      if (ok) appliedMode = 'skip'
    } else {
      appliedMode = 'skip'
    }
  }
  const modelChanged = model !== '' && prev?.model !== model
  let appliedAtomically = false
  let appliedModel = prev?.model ?? ''
  if (modelChanged) {
    const atomicId = effort !== '' && !model.endsWith('-' + effort) ? `${model}-${effort}` : model
    if (host.sessionModelsFor(sid)?.has(atomicId)) {
      appliedAtomically = await host.request('session/set_model', { sessionId: sid, modelId: atomicId }, 15_000, signal)
        .then(() => true)
        .catch(() => false)
      if (signal?.aborted) throw new Error('ACP session config aborted')
      if (appliedAtomically) appliedModel = model
    }
    if (!appliedAtomically) {
      const ok = await host.request('session/set_config_option', { sessionId: sid, configId: 'model', value: model }, 15_000, signal)
        .then(() => true)
        .catch(() => false)
      if (signal?.aborted) throw new Error('ACP session config aborted')
      if (ok) appliedModel = model
    }
  }
  const effortToSend = effort !== '' ? effort : modelChanged ? '' : (prev?.effort ?? '')
  let appliedEffort = appliedAtomically ? effortToSend : (modelChanged ? '' : (prev?.effort ?? ''))
  if (!appliedAtomically && effortToSend !== '' && (modelChanged || prev?.effort !== effortToSend)) {
    const ok = await host.request('session/set_config_option', { sessionId: sid, configId: 'thought_level', value: effortToSend }, 15_000, signal)
      .then(() => true)
      .catch(() => false)
    if (signal?.aborted) throw new Error('ACP session config aborted')
    if (ok) appliedEffort = effortToSend
  }
  return { mode: appliedMode, model: appliedModel, effort: appliedEffort }
}

/** Branch a live ACP session via `session/fork` (agy 1.5.22+). */
export async function forkAcpSession(
  host: AcpSessionOpsHost,
  opts: {
    sessionId: string
    cwd: string
    addDirs?: readonly string[]
    signal?: AbortSignal
    mcpServers?: readonly AcpStdioMcpServer[]
  },
): Promise<{ sessionId: string } | null> {
  if (opts.signal?.aborted) throw new Error('ACP session fork aborted')
  const params: Record<string, unknown> = {
    sessionId: opts.sessionId,
    cwd: opts.cwd,
    mcpServers: opts.mcpServers ?? [],
    ...(opts.addDirs && opts.addDirs.length > 0 ? { additionalDirectories: [...opts.addDirs] } : {}),
  }
  const r = await host.request('session/fork', params, 30_000, opts.signal)
  const forkedSid = typeof r.sessionId === 'string' && r.sessionId.trim() !== '' ? r.sessionId.trim() : ''
  if (forkedSid === '') return null
  host.rememberModels(forkedSid, r)
  return { sessionId: forkedSid }
}

/** Apply config to a forked session and close it immediately if configuration fails. */
export async function applyForkedSessionConfig(
  host: AcpSessionOpsHost,
  sid: string,
  prev: AcpSessionConfigState | undefined,
  opts: { mode: PermissionMode; model: string; effort: string },
  signal?: AbortSignal,
): Promise<AcpSessionConfigState> {
  try {
    return await applyAcpSessionConfig(host, sid, prev, opts, signal)
  } catch (err) {
    await host.closeSession(sid).catch(() => undefined)
    throw err
  }
}
