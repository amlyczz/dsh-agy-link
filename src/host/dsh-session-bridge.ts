// DSH Cordis service bridges: session logs, goals, plan mode, model selection,
// attachment fallback reads, host approvals, workspace cwds, and human steers.
import type { Context } from '@deepseek-ai/cordis'
import { existsSync, readdirSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isHumanSource, type SourceKindRules } from '../common/source-kinds.ts'
import { isAgyLinkNoticeSource } from '../common/agy-link-source.ts'
import type { MediaRefLike } from '../common/media-types.ts'
import { PROVIDER_ID } from '../common/types.ts'
import { optionalService } from './optional-service.ts'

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
    return undefined
  } catch {
    return undefined
  }
}

function resolveLiveSessionGoal(
  ctx: Context,
  sessionId: string,
): { resolved: true; goal: { goalId: string; revision: number } | null } | { resolved: false } {
  try {
    const agents = (ctx.get('agents') as { get(id: unknown): unknown } | undefined)
      ?? (ctx as unknown as { agents?: { get(id: unknown): unknown } }).agents
    const goals = (ctx.get('goals') as { get(agent: unknown): { id?: string; revision?: number; phase?: string; activation?: string } | undefined } | undefined)
      ?? (ctx as unknown as { goals?: { get(agent: unknown): { id?: string; revision?: number; phase?: string; activation?: string } | undefined } }).goals
    const agent = agents?.get(sessionId)
    if (agent && goals) {
      const g = goals.get(agent)
      if (g?.id && g.phase === 'active' && (g.activation === undefined || g.activation === 'armed')) {
        return { resolved: true, goal: { goalId: g.id, revision: typeof g.revision === 'number' ? g.revision : 1 } }
      }
      return { resolved: true, goal: null }
    }
    return { resolved: false }
  } catch {
    return { resolved: false }
  }
}

export function resolveSessionGoal(
  ctx: Context,
  sessionId: string,
): { goalId: string; revision: number } | null | undefined {
  const live = resolveLiveSessionGoal(ctx, sessionId)
  if (live.resolved) return live.goal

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
    return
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
    return
  }
}

type AttachmentsSvc = {
  readImage?: (r: MediaRefLike) => Promise<{ data?: Uint8Array } | null>
  readAttachment?: (r: MediaRefLike) => Promise<{ data?: Uint8Array } | Uint8Array | null>
  read?: (idOrRef: unknown) => Promise<{ data?: Uint8Array } | Uint8Array | null>
}

async function tryAttachmentReader(
  svc: AttachmentsSvc,
  fn: ((r: MediaRefLike) => Promise<{ data?: Uint8Array } | Uint8Array | null>) | undefined,
  ref: MediaRefLike,
): Promise<Uint8Array | null> {
  if (typeof fn !== 'function') return null
  try {
    const stored = await fn.call(svc, ref)
    if (stored instanceof Uint8Array) return stored
    if (stored && typeof stored === 'object' && stored.data) return stored.data
    return null
  } catch {
    return null
  }
}

const MAX_SESSION_IMAGE_BYTES = 20 * 1024 * 1024

async function readBoundedImageFile(path: string): Promise<Uint8Array | null> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size <= 0 || info.size > MAX_SESSION_IMAGE_BYTES) return null
    const data = await readFile(path)
    return data.byteLength <= MAX_SESSION_IMAGE_BYTES ? data : null
  } catch {
    return null
  }
}

export async function readSessionImage(ctx: Context, dshHomeDir: string, ref: MediaRefLike): Promise<Uint8Array | null> {
  const svc = optionalService<AttachmentsSvc>(ctx, 'attachments')
  if (svc) {
    for (const fn of [svc.readImage, svc.readAttachment, svc.read]) {
      const hit = await tryAttachmentReader(svc, fn as ((r: MediaRefLike) => Promise<{ data?: Uint8Array } | Uint8Array | null>) | undefined, ref)
      if (hit !== null) return hit.byteLength <= MAX_SESSION_IMAGE_BYTES ? hit : null
    }
  }
  try {
    const id = ref.attachmentId
    if (id && typeof id === 'string') {
      const diskPath = join(dshHomeDir, 'attachments', 'v1', 'objects', id.slice(0, 2), id)
      if (existsSync(diskPath)) return await readBoundedImageFile(diskPath)
    }
    if (typeof ref.path === 'string' && ref.path !== '' && existsSync(ref.path)) {
      return await readBoundedImageFile(ref.path)
    }
    return null
  } catch {
    return null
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

interface WorkingDirectoryServiceLike {
  get?(session: unknown): unknown
}

function pickWorkingDirectory(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() !== '' ? value : undefined
  if (value !== null && typeof value === 'object') {
    const rec = value as { cwd?: unknown; path?: unknown; current?: unknown }
    for (const v of [rec.cwd, rec.path, rec.current]) {
      if (typeof v === 'string' && v.trim() !== '') return v
    }
  }
  return undefined
}

function sessionWorkingDirectory(ctx: unknown, session: unknown): string | undefined {
  if (ctx === undefined || ctx === null) return undefined
  const wd = optionalService<WorkingDirectoryServiceLike>(ctx as Context, 'workingDirectory')
  if (!wd || typeof wd.get !== 'function') return undefined
  try {
    return pickWorkingDirectory(wd.get(session))
  } catch {
    return undefined
  }
}

/** Resolve a session's current workspace cwd: DSH's workingDirectory service
 * first (worktree sessions switch it without touching session.header.cwd),
 * then the legacy session.header.cwd fallback. */
export function sessionWorkingCwd(ctx: unknown, sessionsSvc: unknown, sessionId: string): string | undefined {
  if (sessionId === '') return undefined
  let session: unknown
  try {
    session = (sessionsSvc as { get?: (id: unknown) => unknown } | undefined)?.get?.(sessionId)
  } catch {
    session = undefined
  }
  const current = sessionWorkingDirectory(ctx, session ?? sessionId)
  if (current !== undefined) return current
  const headerCwd = (session as { header?: { cwd?: unknown } } | undefined)?.header?.cwd
  return typeof headerCwd === 'string' && headerCwd.trim() !== '' ? headerCwd : undefined
}

interface WorkspaceEnvironmentLike {
  readonly resources?: readonly { readonly kind?: unknown; readonly path?: unknown }[]
}

interface WorkspaceRegistryLike {
  resolveBySession?(sessionId: unknown): { readonly defaultEnvironmentId?: unknown } | undefined
  readonly environments?: { get?(id: unknown): WorkspaceEnvironmentLike | undefined }
}

interface SessionWorkspaceLike {
  readonly id?: unknown
  readonly header?: { readonly cwd?: unknown; readonly origin?: unknown; readonly parentSession?: unknown }
  readonly log?: readonly { readonly type?: unknown; readonly data?: unknown }[]
  snapshotEvents?(): readonly { readonly type?: unknown; readonly data?: unknown }[]
  ownEvents?(): readonly { readonly type?: unknown; readonly data?: unknown }[]
  readonly events?: readonly { readonly type?: unknown; readonly data?: unknown }[]
}

function recordedEnvironmentId(session: SessionWorkspaceLike | undefined): string | undefined {
  if (!session) return undefined
  try {
    const events = session.snapshotEvents?.() ?? session.ownEvents?.() ?? session.log ?? session.events
    if (!events) return undefined
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev?.type !== 'environment/change' || !ev.data || typeof ev.data !== 'object') continue
      const id = (ev.data as { id?: unknown }).id
      if (typeof id === 'string' && id.trim() !== '') return id
    }
    return undefined
  } catch {
    return undefined
  }
}

function resolveSessionEnvironmentId(
  registry: WorkspaceRegistryLike,
  sessionsSvc: unknown,
  session: SessionWorkspaceLike | undefined,
  sessionId: string,
  visited = new Set<string>(),
): string | undefined {
  const fromLog = recordedEnvironmentId(session)
  if (fromLog !== undefined) return fromLog
  if (sessionId !== '' && !visited.has(sessionId)) {
    visited.add(sessionId)
    try {
      const ws = registry.resolveBySession?.(sessionId)
      if (typeof ws?.defaultEnvironmentId === 'string' && ws.defaultEnvironmentId.trim() !== '') {
        return ws.defaultEnvironmentId
      }
    } catch {
      return undefined
    }
  }
  const parentId = session?.header?.origin === 'subagent' && typeof session.header.parentSession === 'string'
    ? session.header.parentSession
    : undefined
  if (parentId && !visited.has(parentId)) {
    let parent: SessionWorkspaceLike | undefined
    try {
      parent = (sessionsSvc as { get?: (id: unknown) => SessionWorkspaceLike | undefined } | undefined)?.get?.(parentId)
    } catch {
      parent = undefined
    }
    return resolveSessionEnvironmentId(registry, sessionsSvc, parent, parentId, visited)
  }
  return undefined
}

function sessionEnvironmentDirs(
  ctx: unknown,
  sessionsSvc: unknown,
  session: SessionWorkspaceLike | undefined,
  sessionId: string,
): string[] {
  if (ctx === undefined || ctx === null) return []
  const registry = optionalService<WorkspaceRegistryLike>(ctx as Context, 'workspaceRegistry')
  if (!registry?.environments || typeof registry.environments.get !== 'function') return []
  const envId = resolveSessionEnvironmentId(registry, sessionsSvc, session, sessionId)
  if (envId === undefined) return []
  let env: WorkspaceEnvironmentLike | undefined
  try {
    env = registry.environments.get(envId)
  } catch {
    return []
  }
  if (!Array.isArray(env?.resources)) return []
  const headerCwd = typeof session?.header?.cwd === 'string' ? session.header.cwd.trim() : ''
  const liveCwd = sessionWorkingDirectory(ctx, session ?? sessionId)?.trim() ?? ''
  const out: string[] = []
  for (const res of env.resources) {
    if (res?.kind !== 'dir' || typeof res.path !== 'string') continue
    const dir = res.path.trim()
    if (dir === '' || dir === headerCwd || dir === liveCwd || out.includes(dir)) continue
    out.push(dir)
  }
  return out
}

/** Resolve a session's additional DSH multi-folder workspace directories
 * (from `environment/change` or `workspaceRegistry.resolveBySession`), in
 * environment order, excluding the session's main/live working directory. */
export function sessionWorkspaceDirs(ctx: unknown, sessionsSvc: unknown, sessionId: string): string[] {
  if (sessionId === '') return []
  let session: SessionWorkspaceLike | undefined
  try {
    session = (sessionsSvc as { get?: (id: unknown) => SessionWorkspaceLike | undefined } | undefined)?.get?.(sessionId)
  } catch {
    session = undefined
  }
  return sessionEnvironmentDirs(ctx, sessionsSvc, session, sessionId)
}

/** Collect unique workspace cwds from DSH's active session store, including
 * each session's live workingDirectory path and multi-folder environment
 * directories when those services are mounted. */
export function collectSessionCwds(sessionsSvc: unknown, ctx?: unknown): string[] {
  const list: string[] = []
  const add = (cwd: unknown): void => {
    if (typeof cwd === 'string' && cwd.trim() !== '' && !list.includes(cwd)) list.push(cwd)
  }
  try {
    const svc = sessionsSvc as
      | { list?: () => Iterable<SessionWorkspaceLike>; values?: () => Iterable<SessionWorkspaceLike> }
      | undefined
    const source = typeof svc?.list === 'function' ? svc.list() : typeof svc?.values === 'function' ? svc.values() : []
    for (const s of source) {
      add(s?.header?.cwd)
      add(sessionWorkingDirectory(ctx, s))
      const sid = typeof s?.id === 'string' ? s.id : ''
      for (const dir of sessionEnvironmentDirs(ctx, sessionsSvc, s, sid)) add(dir)
    }
    return list
  } catch {
    return list
  }
}

function isHumanNextStepMessage(msg: unknown, rules?: SourceKindRules): boolean {
  if (msg === null || typeof msg !== 'object') return false
  const source = (msg as { source?: { kind?: unknown; form?: unknown } }).source
  return isHumanSource(source, rules)
}

/** True when DSH's `agent.inbox.nextStep` currently holds an un-claimed human steer message. */
export function hasPendingHumanNextStep(
  ctx: Context,
  sessionId: string,
  rules?: SourceKindRules,
): boolean {
  if (sessionId === '') return false
  try {
    const agents = (ctx.get('agents') as { get(id: unknown): { inbox?: { nextStep?: readonly unknown[] } } | undefined } | undefined)
      ?? (ctx as unknown as { agents?: { get(id: unknown): { inbox?: { nextStep?: readonly unknown[] } } | undefined } }).agents
    const nextStep = agents?.get(sessionId)?.inbox?.nextStep
    return Array.isArray(nextStep) && nextStep.some((m) => isHumanNextStepMessage(m, rules))
  } catch {
    return false
  }
}

/** Notify `onSteer` whenever a human message is spliced into `agent.inbox` (`next-step`) for `sessionId`. */
export function subscribeHumanNextStep(
  ctx: Context,
  sessionId: string,
  onSteer: () => void,
  getRules?: () => SourceKindRules | undefined,
): () => void {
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
          const rules = getRules?.()
          if (Array.isArray(inserted) && inserted.some((m) => isHumanNextStepMessage(m, rules))) onSteer()
        } catch {
          return
        }
      },
      { global: true },
    )
    return typeof unlisten === 'function' ? unlisten : () => {}
  } catch {
    return () => {}
  }
}
