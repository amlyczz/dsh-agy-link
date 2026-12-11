// Cohesive runtime helpers extracted from createHostServices (services.ts):
// cross-session Semaphore, DSH session/goal/model-selection bridges, attachment
// fallback reader, and the translation stream driver.
import type { Context } from '@deepseek-ai/cordis'
import { optionalService } from './optional-service.ts'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { Err, PROVIDER_ID, type PluginConfig } from '../common/types.ts'
import { isAgyLinkNoticeSource } from '../common/agy-link-source.ts'
import type { MediaRefLike } from './media.ts'
import type { TranslationRunnerRequest, TranslationRunnerResult } from '../features/translation/types.ts'
import type { TranslationWorkerPool } from '../features/translation/worker.ts'
import { BtwService, type BtwContextSnapshot, type BtwOneShotRequest, type BtwOneShotResult } from '../features/btw/service.ts'
import { extractLiveRunProgress, extractRecentHistory, type SessionLike } from './commands/slash-context.ts'
import { runAgyOnce } from './oneshot.ts'
import type { AccountPoolManager } from './pool.ts'
import type { GeminiKeyPoolManager } from './gemini-key-pool.ts'
import type { ModelCatalog } from './models.ts'
import type { SessionStore } from './sessions.ts'
import type { CommandDeps } from './commands/shared.ts'
import { findBrainDir } from '../runtime/agy/db/paths.ts'

/** Cross-session concurrency limiter (ADR-12). max() <= 0 means unlimited. */
export class Semaphore {
  private active = 0
  private queue: Array<() => void> = []
  constructor(private readonly max: () => number) {}
  private makeReleaser(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.releaseOne()
    }
  }
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new Error('aborted before semaphore acquisition')
    const limit = this.max()
    if (limit <= 0 || this.active < limit) {
      this.active++
      return this.makeReleaser()
    }
    return new Promise((resolve, reject) => {
      let entry: () => void
      const onAbort = () => {
        const idx = this.queue.indexOf(entry)
        if (idx >= 0) this.queue.splice(idx, 1)
        reject(new Error('aborted while waiting for semaphore slot'))
      }
      entry = () => {
        signal?.removeEventListener('abort', onAbort)
        this.active++
        resolve(this.makeReleaser())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.queue.push(entry)
    })
  }
  private releaseOne(): void {
    if (this.active > 0) this.active--
    const next = this.queue.shift()
    if (next) next()
  }
}

export function findSessionLogFile(dshHomeDir: string, sessionId: string): string | undefined {
  if (sessionId === '') return undefined
  try {
    const root = join(dshHomeDir, 'sessions')
    for (const bucket of readdirSync(root)) {
      const dir = join(root, bucket, 'session-' + sessionId)
      if (!existsSync(dir)) continue
      for (const name of readdirSync(dir)) {
        if (name.startsWith('session.') && name.endsWith('.jsonl.zstd')) return join(dir, name)
      }
    }
  } catch {
    // No sessions directory (or no permission)
  }
  return undefined
}

export function resolveSessionGoal(
  ctx: Context,
  sessionId: string,
): { goalId: string; revision: number } | null | undefined {
  try {
    const agents = (ctx.get('agents') as { get(id: unknown): unknown } | undefined)
      ?? (ctx as unknown as { agents?: { get(id: unknown): unknown } }).agents
    const goals = (ctx.get('goals') as { get(agent: unknown): { id?: string; revision?: number; phase?: string; activation?: string } | undefined } | undefined)
      ?? (ctx as unknown as { goals?: { get(agent: unknown): { id?: string; revision?: number; phase?: string; activation?: string } | undefined } }).goals
    const agent = agents?.get(sessionId)
    if (agent && goals) {
      const g = goals.get(agent)
      if (g?.id && g.phase === 'active' && (g.activation === undefined || g.activation === 'armed')) {
        return { goalId: g.id, revision: typeof g.revision === 'number' ? g.revision : 1 }
      }
      return null
    }
  } catch {
    // Fall back to inspecting the session log below.
  }

  type SessionWithEvents = {
    log?: readonly { type: string; data?: unknown }[]
    snapshotEvents?(): readonly { type: string; data?: unknown }[]
    ownEvents?(): readonly { type: string; data?: unknown }[]
    events?: readonly { type: string; data?: unknown }[]
  }
  const sessions = optionalService<{ get(id: unknown): SessionWithEvents | undefined }>(ctx, 'sessions')
  const session = sessions?.get(sessionId)
  if (!session) return undefined
  const evs = session.snapshotEvents?.() ?? session.ownEvents?.() ?? session.log ?? session.events
  if (!evs) return undefined
  for (let i = evs.length - 1; i >= 0; i--) {
    const ev = evs[i]
    if (ev?.type !== 'goal/change' || !ev.data || typeof ev.data !== 'object') continue
    const d = ev.data as { operation?: string; goal?: { id?: string; revision?: number; phase?: string } }
    if (d.operation === 'clear') return null
    if (d.goal?.id && d.goal.phase === 'active') {
      return { goalId: d.goal.id, revision: typeof d.goal.revision === 'number' ? d.goal.revision : 1 }
    }
    return null
  }
  return null
}

/**
 * Resolve the authoritative live DSH plan-mode flag (`pending || active`) for a session.
 * Returns `undefined` when `ctx.planMode` or the live agent is unavailable so callers
 * can fall back to `options.system` and current-turn message signals.
 */
export function resolveSessionPlanMode(ctx: Context, sessionId: string): boolean | undefined {
  if (sessionId === '') return undefined
  try {
    const agents = (ctx.get('agents') as { get(id: unknown): unknown } | undefined)
      ?? (ctx as unknown as { agents?: { get(id: unknown): unknown } }).agents
    const planMode = (ctx.get('planMode') as { get(agent: unknown): { active?: boolean; pending?: boolean } | undefined } | undefined)
      ?? (ctx as unknown as { planMode?: { get(agent: unknown): { active?: boolean; pending?: boolean } | undefined } }).planMode
    const agent = agents?.get(sessionId)
    if (!agent || !planMode || typeof planMode.get !== 'function') return undefined
    const state = planMode.get(agent)
    if (!state || typeof state !== 'object') return undefined
    // `pending:false` only means no transition is waiting; it does NOT mean
    // plan mode is inactive. Stable plan mode is `{ active:true, pending:false }`
    // and must remain read-only (issue #319).
    if (state.pending === true || state.active === true) return true
    if (typeof state.pending === 'boolean' || typeof state.active === 'boolean') return false
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve the session's latest selected Antigravity model from `model/selection`
 * session events so background compaction honors user model switches when DSH
 * passes stale `lastUsed` metadata.
 *
 * Split out of `resolveSessionPendingModel` so a caller that already holds the
 * session object (the HTTP session-view route) can read the SAME event stream
 * without reaching for `ctx`.
 */
export function latestAgyModelOf(session: unknown): string | undefined {
  try {
    type SessionWithEvents = {
      log?: readonly { type: string; data?: unknown }[]
      snapshotEvents?(): readonly { type: string; data?: unknown }[]
      ownEvents?(): readonly { type: string; data?: unknown }[]
      events?: readonly { type: string; data?: unknown }[]
    }
    if (!session) return undefined
    const s = session as SessionWithEvents
    const evs = s.snapshotEvents?.() ?? s.ownEvents?.() ?? s.log ?? s.events
    if (!evs) return undefined
    for (let i = evs.length - 1; i >= 0; i--) {
      const ev = evs[i]
      if (ev?.type !== 'model/selection' || !ev.data || typeof ev.data !== 'object') continue
      const d = ev.data as { provider?: unknown; model?: unknown }
      if (d.provider !== PROVIDER_ID) return undefined
      return typeof d.model === 'string' && d.model.trim() !== '' ? d.model.trim() : undefined
    }
    return undefined
  } catch {
    return undefined
  }
}

export function resolveSessionPendingModel(ctx: Context, sessionId: string): string | undefined {
  if (sessionId === '') return undefined
  try {
    type SessionWithEvents = {
      log?: readonly { type: string; data?: unknown }[]
      snapshotEvents?(): readonly { type: string; data?: unknown }[]
      ownEvents?(): readonly { type: string; data?: unknown }[]
      events?: readonly { type: string; data?: unknown }[]
    }
    const sessions = (ctx.get('sessions') as { get(id: unknown): SessionWithEvents | undefined } | undefined)
      ?? (ctx as unknown as { sessions?: { get(id: unknown): SessionWithEvents | undefined } }).sessions
    return latestAgyModelOf(sessions?.get(sessionId))
  } catch {
    return undefined
  }
}

export function syncSessionModelSelection(
  ctx: Context,
  sessionId: string,
  model: string,
  effort?: string,
): void {
  if (!sessionId) return
  const selection = {
    provider: PROVIDER_ID,
    model,
    ...(effort ? { reasoningEffort: effort } : {}),
  }
  try {
    const sessions = (ctx.get('sessions') as { get(id: unknown): { append?: (type: string, data: unknown) => unknown } } | undefined)
      ?? (ctx as unknown as { sessions?: { get(id: unknown): { append?: (type: string, data: unknown) => unknown } } }).sessions
    const session = sessions?.get(sessionId)
    if (session && typeof session.append === 'function') {
      session.append('model/selection', selection)
    }
  } catch {
    // safe containment
  }

  try {
    type AgentHandle = { model?: { select?: (sel: unknown) => unknown } }
    type AgentsSvc = {
      get?: (id: unknown) => AgentHandle | undefined
      resolve?: (id: unknown) => Promise<AgentHandle | undefined> | AgentHandle | undefined
      selectForNextRequest?: (a: unknown, s: unknown) => void
    }
    const agents = (ctx.get('agents') as AgentsSvc | undefined)
      ?? (ctx as unknown as { agents?: AgentsSvc }).agents
    if (!agents) return
    const applyAgentSelection = (agent: AgentHandle | undefined): void => {
      if (!agent) return
      if (typeof agent.model?.select === 'function') {
        agent.model.select(selection)
        return
      }
      if (typeof agents.selectForNextRequest === 'function') {
        agents.selectForNextRequest(agent, selection)
      }
    }
    if (typeof agents.resolve === 'function') {
      void Promise.resolve(agents.resolve(sessionId)).then(applyAgentSelection).catch(() => undefined)
    } else if (typeof agents.get === 'function') {
      applyAgentSelection(agents.get(sessionId))
    }
  } catch {
    // safe containment
  }
}

export async function readSessionImage(ctx: Context, dshHomeDir: string, ref: MediaRefLike): Promise<Uint8Array | null> {
  type AttachmentsSvc = {
    readImage?: (r: MediaRefLike) => Promise<{ data?: Uint8Array } | null>
    readAttachment?: (r: MediaRefLike) => Promise<{ data?: Uint8Array } | Uint8Array | null>
    read?: (idOrRef: unknown) => Promise<{ data?: Uint8Array } | Uint8Array | null>
  }
  const svc = optionalService<AttachmentsSvc>(ctx, 'attachments')
  if (svc) {
    for (const fn of [svc.readImage, svc.readAttachment, svc.read]) {
      if (typeof fn !== 'function') continue
      try {
        const stored = await fn.call(svc, ref)
        if (stored instanceof Uint8Array) return stored
        if (stored && typeof stored === 'object' && stored.data) return stored.data
      } catch {
        // try next reader / disk fallback
      }
    }
  }
  try {
    const id = ref.attachmentId
    if (id && typeof id === 'string') {
      const diskPath = join(dshHomeDir, 'attachments', 'v1', 'objects', id.slice(0, 2), id)
      if (existsSync(diskPath)) return readFileSync(diskPath)
    }
    if (typeof ref.path === 'string' && ref.path !== '' && existsSync(ref.path)) {
      return readFileSync(ref.path)
    }
  } catch {
    return null
  }
  return null
}

export async function runTranslationStream(
  ctx: Context,
  getConfig: () => PluginConfig,
  log: (msg: string) => void,
  req: TranslationRunnerRequest,
  workerPool?: TranslationWorkerPool,
): Promise<TranslationRunnerResult> {
  if (workerPool !== undefined) {
    const fast = await workerPool.tryTranslate(req)
    if (fast !== null) return fast
  }
  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error('translation timed out after ' + req.timeoutMs + 'ms')),
    Math.max(1_000, req.timeoutMs),
  )
  timer.unref?.()
  const signal = req.signal === undefined ? controller.signal : AbortSignal.any([req.signal, controller.signal])
  try {
    const messages = [createUserMessage({ content: [{ type: 'text', text: req.prompt }], source: { kind: 'user' } })]
    const options = {
      provider: PROVIDER_ID,
      model: req.model,
      ...(req.sessionId === undefined ? {} : { sessionId: req.sessionId }),
      messages,
      maxTokens: req.maxTokens,
      ...(req.effort === undefined || req.effort === '' ? {} : { reasoningEffort: req.effort }),
      purpose: 'translation',
      signal,
      ...(getConfig().translateBindConversation && req.setup !== undefined
        ? { agyTranslateSession: { setup: req.setup, text: req.text ?? req.prompt } }
        : {}),
    } as unknown as GenerateOptions
    let text = ''
    let failure: { code?: string; message?: string } | null = null
    let finishKind: string | undefined
    const stream = ctx.llm.stream(options) as AsyncIterable<StreamChunk>
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') {
        text += chunk.text
      } else if (chunk.type === 'finish') {
        const reason = chunk.reason
        finishKind = reason.kind
        if (reason.kind === 'error' || reason.kind === 'aborted') {
          const f = (reason as { failure?: { code?: string; message?: string } }).failure
          failure = {
            ...(f?.code === undefined ? {} : { code: f.code }),
            ...(f?.message === undefined ? {} : { message: f.message }),
          }
        }
      }
    }
    const durationMs = Date.now() - startedAt
    if (failure !== null) {
      return {
        ok: false,
        text: text.trim(),
        durationMs,
        ...(failure.code === undefined ? {} : { code: failure.code }),
        ...(failure.message === undefined ? {} : { error: failure.message }),
      }
    }
    const trimmed = text.trim()
    if (trimmed === '') {
      const detail = finishKind === undefined ? '' : ' (finish: ' + finishKind + ')'
      log(
        'translation produced no text: model=' + req.model
          + ' effort=' + (req.effort === undefined || req.effort === '' ? '-' : req.effort)
          + ' durationMs=' + durationMs + detail,
      )
      return { ok: false, text: '', durationMs, code: Err.EMPTY_RESPONSE, error: 'the translate model returned no text' + detail }
    }
    return { ok: true, text: trimmed, durationMs }
  } catch (e) {
    const err = e as { code?: string; message?: string }
    return { ok: false, text: '', durationMs: Date.now() - startedAt, ...(err.code === undefined ? {} : { code: err.code }), error: err.message ?? String(e) }
  } finally {
    clearTimeout(timer)
  }
}

function resolveMainTranscriptPath(opts: {
  sessionId: string
  activeRun: CommandDeps['activeRun']
  store?: SessionStore
  pool?: AccountPoolManager
}): string | undefined {
  const run = opts.activeRun?.(opts.sessionId)
  let conversationId = run?.conversationId ?? undefined
  let accountHome = run?.accountHome
  if (!conversationId && opts.store) {
    let bestUpdated = -1
    const prefix = `${opts.sessionId}:`
    for (const [key, binding] of Object.entries(opts.store.all())) {
      if (key !== opts.sessionId && !key.startsWith(prefix)) continue
      if (!binding?.conversationId) continue
      const ts = binding.updatedAt ?? 0
      if (ts >= bestUpdated) {
        bestUpdated = ts
        conversationId = binding.conversationId
        if (key.startsWith(prefix)) {
          const accId = key.slice(prefix.length)
          accountHome = opts.pool?.getAccount(accId)?.dir
        }
      }
    }
  }
  if (!conversationId) return undefined
  const brainDir = findBrainDir(conversationId, accountHome)
  if (!brainDir) return undefined
  const candidate = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
  return existsSync(candidate) ? candidate : undefined
}

export function resolveBtwContextSnapshot(opts: {
  cfg: () => PluginConfig
  sessions: () => { get(id: unknown): unknown } | undefined
  activeRun: CommandDeps['activeRun']
  store?: SessionStore
  pool?: AccountPoolManager
  sessionId: string
}): BtwContextSnapshot {
  const session = opts.sessions()?.get(opts.sessionId) as SessionLike | undefined
  const keepCwd = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? (existsSync(v) ? v : v.trim()) : '')
  const cwd = keepCwd(session?.header?.cwd) || keepCwd(opts.cfg().workspaceRoot) || process.cwd()
  const transcriptPath = resolveMainTranscriptPath({
    sessionId: opts.sessionId,
    activeRun: opts.activeRun,
    ...(opts.store !== undefined ? { store: opts.store } : {}),
    ...(opts.pool !== undefined ? { pool: opts.pool } : {}),
  })
  return {
    workspaceRoot: cwd,
    historyText: extractRecentHistory(session),
    liveProgress: extractLiveRunProgress({ cfg: opts.cfg, activeRun: opts.activeRun } as CommandDeps, opts.sessionId),
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
  }
}

export function createBtwServiceForHost(opts: {
  cfg: () => PluginConfig
  bin: () => string | null
  pool: AccountPoolManager
  geminiKeys?: GeminiKeyPoolManager
  catalog: ModelCatalog
  semaphore: Semaphore
  log: (msg: string) => void
  effortUnsupported: () => readonly string[]
  onEffortUnsupported: (model: string) => void
  sessions: () => { get(id: unknown): unknown } | undefined
  activeRun: CommandDeps['activeRun']
  store?: SessionStore
  agyVersion?: () => string | null
  resolveAgyVersion?: () => Promise<string | null>
}): BtwService {
  return new BtwService({
    cfg: opts.cfg,
    catalog: () => opts.catalog,
    resolveContext: (sessionId) => resolveBtwContextSnapshot({
      cfg: opts.cfg,
      sessions: opts.sessions,
      activeRun: opts.activeRun,
      ...(opts.store !== undefined ? { store: opts.store } : {}),
      pool: opts.pool,
      sessionId,
    }),
    runOnce: (req) => runAgyOnce({
      cfg: opts.cfg,
      bin: opts.bin,
      pool: () => opts.pool,
      ...(opts.geminiKeys === undefined ? {} : { geminiKeys: () => opts.geminiKeys }),
      ...(opts.agyVersion === undefined ? {} : { agyVersion: opts.agyVersion }),
      ...(opts.resolveAgyVersion === undefined ? {} : { resolveAgyVersion: opts.resolveAgyVersion }),
      acquire: (sig) => opts.semaphore.acquire(sig),
      log: opts.log,
      effortUnsupported: opts.effortUnsupported,
      onEffortUnsupported: opts.onEffortUnsupported,
    }, req),
  })
}

export type { BtwOneShotRequest, BtwOneShotResult }

const FORCED_PLAN_TTL_MS = 5 * 60_000

/** Tracks one-shot `/aplan` read-only permissions per session without leaking into later turns. */
export function createForcedPlanGuard(now: () => number = Date.now): {
  arm: (sessionId: string) => void
  consume: (sessionId: string) => boolean
  clear: (sessionId: string) => void
} {
  const armed = new Map<string, number>()
  return {
    arm: (sessionId: string): void => {
      if (sessionId !== '') armed.set(sessionId, now())
    },
    consume: (sessionId: string): boolean => {
      const ts = armed.get(sessionId)
      if (ts === undefined) return false
      armed.delete(sessionId)
      return now() - ts <= FORCED_PLAN_TTL_MS
    },
    clear: (sessionId: string): void => {
      if (sessionId !== '') armed.delete(sessionId)
    },
  }
}

export async function requestDshApproval(
  ctx: Context,
  req: { sessionKey: string; toolName: string; callId?: string; reason?: string; signal?: AbortSignal },
): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'> {
  try {
    type ApprovalSvc = {
      request?: (opts: {
        agent: unknown
        toolName: string
        callId?: string
        reason?: string
        signal?: AbortSignal
      }) => Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'>
    }
    const approval = (ctx.get('approval' as never) as ApprovalSvc | undefined)
      ?? (ctx as unknown as { approval?: ApprovalSvc }).approval
    const agents = (ctx.get('agents') as { get(id: unknown): unknown } | undefined)
      ?? (ctx as unknown as { agents?: { get(id: unknown): unknown } }).agents
    const agent = agents?.get(req.sessionKey)
    if (!approval || typeof approval.request !== 'function' || !agent) return 'unavailable'
    return await approval.request({
      agent,
      toolName: req.toolName,
      ...(req.callId ? { callId: req.callId } : {}),
      ...(req.reason ? { reason: req.reason } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
    })
  } catch {
    return 'unavailable'
  }
}

/** Collect unique workspace cwds from DSH's active session store. */
export function collectSessionCwds(sessionsSvc: unknown): string[] {
  const list: string[] = []
  try {
    const svc = sessionsSvc as
      | { list?: () => Iterable<{ header?: { cwd?: string } }>; values?: () => Iterable<{ header?: { cwd?: string } }> }
      | undefined
    const source = typeof svc?.list === 'function' ? svc.list() : typeof svc?.values === 'function' ? svc.values() : []
    for (const s of source) {
      const cwd = s?.header?.cwd
      if (cwd && !list.includes(cwd)) list.push(cwd)
    }
  } catch {
    // ignore
  }
  return list
}

function isHumanNextStepMessage(msg: unknown): boolean {
  if (msg === null || typeof msg !== 'object') return false
  const source = (msg as { source?: { kind?: unknown; form?: unknown } }).source
  return source?.kind === 'user' && !isAgyLinkNoticeSource(source)
}

/** True when DSH's `agent.inbox.nextStep` currently holds an un-claimed human steer message. */
export function hasPendingHumanNextStep(ctx: Context, sessionId: string): boolean {
  if (sessionId === '') return false
  try {
    const agents = (ctx.get('agents') as { get(id: unknown): { inbox?: { nextStep?: readonly unknown[] } } | undefined } | undefined)
      ?? (ctx as unknown as { agents?: { get(id: unknown): { inbox?: { nextStep?: readonly unknown[] } } | undefined } }).agents
    const nextStep = agents?.get(sessionId)?.inbox?.nextStep
    return Array.isArray(nextStep) && nextStep.some(isHumanNextStepMessage)
  } catch {
    return false
  }
}

/** Notify `onSteer` whenever a human message is spliced into `agent.inbox` (`next-step`) for `sessionId`. */
export function subscribeHumanNextStep(ctx: Context, sessionId: string, onSteer: () => void): () => void {
  if (sessionId === '' || typeof ctx.on !== 'function') return () => {}
  try {
    const unlisten = ctx.on(
      'session/event',
      (subject: unknown, event: unknown) => {
        try {
          const ev = event as { type?: unknown; data?: { target?: unknown; inserted?: unknown } } | null
          if (ev === null || ev.type !== 'agent/inbox/spliced' || ev.data?.target !== 'next-step') return
          const session = subject as { id?: unknown } | null
          const id = session?.id === undefined || session?.id === null ? '' : String(session.id)
          if (id !== sessionId) return
          const inserted = ev.data.inserted
          if (Array.isArray(inserted) && inserted.some(isHumanNextStepMessage)) onSteer()
        } catch {
          // contained
        }
      },
      { global: true },
    )
    return typeof unlisten === 'function' ? unlisten : () => {}
  } catch {
    return () => {}
  }
}
