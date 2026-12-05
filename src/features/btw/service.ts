// BtwService — non-blocking, read-only, streaming side-question orchestrator.
//
// Organizes side questions per DSH session into independent conversation
// threads (`BtwThread[]`), each owning its own `conversationId` and ordered
// turn list (`entries[]`). Follow-ups in the active thread append turns to
// that thread and resume its `conversationId`; starting a new thread opens a
// fresh `BtwThread` without touching the main session's `sessions.json`.
import { randomUUID } from 'node:crypto'
import type { BtwAskOptions, BtwEntry, BtwSessionView, BtwThread, BtwToolStep } from '../../common/btw-types.ts'
import type { AgyEvent, PluginConfig } from '../../common/types.ts'
import {
  BTW_READ_ONLY_PERMISSIONS,
  type BtwContextSnapshot,
  buildBtwAgySettings,
  buildFollowUpPrompt,
  buildInitialPrompt,
  mapToolState,
  resolveSideModel,
  summarizeToolTarget,
} from './prompt.ts'

export { BTW_READ_ONLY_PERMISSIONS, buildBtwAgySettings, type BtwContextSnapshot }

export const MAX_BTW_SESSIONS = 100
export const MAX_THREADS_PER_SESSION = 20
export const MAX_ENTRIES_PER_THREAD = 50
export const MAX_ENTRIES_PER_SESSION = MAX_THREADS_PER_SESSION

export interface BtwOneShotRequest {
  prompt: string
  model?: string
  effort?: string
  mode?: string
  cwd?: string
  disableSlashCommands?: boolean
  agySettings?: string
  timeoutMs?: number
  signal?: AbortSignal
  conversationId?: string
  onEvent?: (ev: AgyEvent) => void
  onAttemptStart?: () => void
}

export interface BtwOneShotResult {
  ok: boolean
  text: string
  conversationId: string | null
  accountId?: string
  error?: string
  durationMs: number
}

export interface BtwServiceDeps {
  cfg: () => PluginConfig
  catalog: () => { get(): { source: string; models: ReadonlyArray<{ id: string }> } } | undefined
  runOnce: (req: BtwOneShotRequest) => Promise<BtwOneShotResult>
  resolveContext: (sessionId: string) => BtwContextSnapshot
  now?: () => number
}

interface SessionBucket {
  open: boolean
  activeIndex: number
  threads: BtwThread[]
  revision: number
  activeAbort: AbortController | null
  activeEntryId: string | null
  listeners: Set<(view: BtwSessionView) => void>
}

function cloneEntry(e: BtwEntry): BtwEntry {
  return {
    ...e,
    tools: e.tools.map((t) => ({ ...t })),
  }
}

function cloneThread(th: BtwThread): BtwThread {
  return {
    ...th,
    entries: th.entries.map(cloneEntry),
  }
}

export class BtwService {
  readonly epoch = randomUUID().slice(0, 12)
  private readonly buckets = new Map<string, SessionBucket>()
  private revisionSeq = 0
  private disposed = false
  private readonly disposeListeners = new Set<() => void>()

  constructor(private readonly deps: BtwServiceDeps) {}

  onDispose(listener: () => void): () => void {
    if (this.disposed) {
      try { listener() } catch { /* contained */ }
      return () => {}
    }
    this.disposeListeners.add(listener)
    return () => {
      this.disposeListeners.delete(listener)
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private getOrCreateBucket(sessionId: string): SessionBucket {
    let bucket = this.buckets.get(sessionId)
    if (bucket) {
      // Refresh LRU order.
      this.buckets.delete(sessionId)
      this.buckets.set(sessionId, bucket)
      return bucket
    }
    bucket = {
      open: false,
      activeIndex: 0,
      threads: [],
      revision: this.revisionSeq,
      activeAbort: null,
      activeEntryId: null,
      listeners: new Set(),
    }
    this.buckets.set(sessionId, bucket)
    this.evictOldSessions()
    return bucket
  }

  private evictOldSessions(): void {
    while (this.buckets.size > MAX_BTW_SESSIONS) {
      let victim: string | undefined
      for (const [sid, b] of this.buckets) {
        if (b.activeAbort === null && b.listeners.size === 0) {
          victim = sid
          break
        }
      }
      if (victim === undefined) break
      this.buckets.delete(victim)
      this.revisionSeq += 1
    }
  }

  private snapshot(sessionId: string, bucket: SessionBucket | undefined): BtwSessionView {
    if (!bucket) {
      return { sessionId, epoch: this.epoch, open: false, activeIndex: 0, threads: [], entries: [], revision: this.revisionSeq }
    }
    const maxIdx = Math.max(0, bucket.threads.length - 1)
    const clampedIdx = Math.max(0, Math.min(bucket.activeIndex, maxIdx))
    const threads = bucket.threads.map(cloneThread)
    return {
      sessionId,
      epoch: this.epoch,
      open: bucket.open,
      activeIndex: clampedIdx,
      threads,
      entries: threads[clampedIdx]?.entries ?? [],
      revision: bucket.revision,
    }
  }

  private notify(sessionId: string, bucket: SessionBucket): void {
    bucket.revision = ++this.revisionSeq
    if (bucket.listeners.size === 0) return
    const view = this.snapshot(sessionId, bucket)
    for (const listener of [...bucket.listeners]) {
      try {
        listener(view)
      } catch {
        // contained: a closed SSE/subscriber cannot fail the service
      }
    }
  }

  view(sessionId: string): BtwSessionView {
    return this.snapshot(sessionId, this.buckets.get(sessionId))
  }

  subscribe(sessionId: string, listener: (view: BtwSessionView) => void): () => void {
    const bucket = this.getOrCreateBucket(sessionId)
    bucket.listeners.add(listener)
    return () => {
      bucket.listeners.delete(listener)
    }
  }

  cancel(sessionId: string): boolean {
    const bucket = this.buckets.get(sessionId)
    if (!bucket || !bucket.activeAbort) return false
    const ac = bucket.activeAbort
    const activeId = bucket.activeEntryId
    let activeEntry: BtwEntry | undefined
    for (const th of bucket.threads) {
      const hit = th.entries.find((e) => e.id === activeId)
      if (hit) {
        activeEntry = hit
        break
      }
    }
    bucket.activeAbort = null
    bucket.activeEntryId = null
    if (activeEntry && activeEntry.status === 'running') {
      activeEntry.status = 'aborted'
      activeEntry.finishedAt = this.now()
      activeEntry.durationMs = Math.max(0, activeEntry.finishedAt - activeEntry.startedAt)
    }
    ac.abort()
    this.notify(sessionId, bucket)
    return true
  }

  dismiss(sessionId: string, open: boolean, activeIndex?: number): BtwSessionView {
    const bucket = this.getOrCreateBucket(sessionId)
    bucket.open = open
    if (typeof activeIndex === 'number' && Number.isFinite(activeIndex) && bucket.threads.length > 0) {
      bucket.activeIndex = Math.max(0, Math.min(Math.trunc(activeIndex), bucket.threads.length - 1))
    }
    this.notify(sessionId, bucket)
    return this.snapshot(sessionId, bucket)
  }

  clear(sessionId: string): BtwSessionView {
    const bucket = this.buckets.get(sessionId)
    if (!bucket) return this.snapshot(sessionId, undefined)
    if (bucket.activeAbort) {
      const ac = bucket.activeAbort
      bucket.activeAbort = null
      bucket.activeEntryId = null
      ac.abort()
    }
    bucket.threads = []
    bucket.activeIndex = 0
    bucket.open = false
    this.notify(sessionId, bucket)
    return this.snapshot(sessionId, bucket)
  }

  start(opts: BtwAskOptions): { entryId: string; threadId: string; promise: Promise<BtwEntry>; view: BtwSessionView } {
    const sessionId = opts.sessionId.trim()
    const question = opts.question.trim()
    const bucket = this.getOrCreateBucket(sessionId)

    // Cancel any previous in-flight btw in this session before launching the new one.
    if (bucket.activeAbort) {
      this.cancel(sessionId)
    }

    let thread: BtwThread | undefined
    if (opts.newThread !== true && opts.followUp === true && bucket.threads.length > 0) {
      const reqThreadId = opts.threadId?.trim()
      thread = (reqThreadId ? bucket.threads.find((t) => t.id === reqThreadId) : undefined)
        ?? bucket.threads[bucket.activeIndex]
        ?? bucket.threads[bucket.threads.length - 1]
    }

    const followUpCid = thread?.conversationId || undefined
    const model = resolveSideModel(this.deps, opts.model)
    const effort = (opts.effort ?? '').trim() || (this.deps.cfg().btwEffort ?? '').trim() || 'medium'
    const ctxSnap = this.deps.resolveContext(sessionId)
    const prompt = followUpCid
      ? buildFollowUpPrompt(question, ctxSnap)
      : buildInitialPrompt(question, ctxSnap)

    const entryId = `btw-${randomUUID().slice(0, 8)}`
    const entry: BtwEntry = {
      id: entryId,
      question,
      answer: '',
      thinking: '',
      tools: [],
      status: 'running',
      model,
      effort,
      conversationId: followUpCid ?? null,
      startedAt: this.now(),
      durationMs: 0,
    }

    if (thread) {
      thread.entries.push(entry)
      if (thread.entries.length > MAX_ENTRIES_PER_THREAD) {
        thread.entries.splice(0, thread.entries.length - MAX_ENTRIES_PER_THREAD)
      }
      bucket.activeIndex = Math.max(0, bucket.threads.indexOf(thread))
    } else {
      thread = {
        id: `btw-th-${randomUUID().slice(0, 8)}`,
        title: question,
        conversationId: null,
        entries: [entry],
      }
      bucket.threads.push(thread)
      if (bucket.threads.length > MAX_THREADS_PER_SESSION) {
        bucket.threads.splice(0, bucket.threads.length - MAX_THREADS_PER_SESSION)
      }
      bucket.activeIndex = bucket.threads.length - 1
    }
    bucket.open = true

    const ac = new AbortController()
    bucket.activeAbort = ac
    bucket.activeEntryId = entryId
    this.notify(sessionId, bucket)

    const promise = this.runEntry(sessionId, bucket, thread, entry, prompt, ctxSnap.workspaceRoot, followUpCid, ac)
    return { entryId, threadId: thread.id, promise, view: this.snapshot(sessionId, bucket) }
  }

  async ask(opts: BtwAskOptions): Promise<BtwEntry> {
    return this.start(opts).promise
  }

  private async runEntry(
    sessionId: string,
    bucket: SessionBucket,
    thread: BtwThread,
    entry: BtwEntry,
    prompt: string,
    cwd: string,
    followUpCid: string | undefined,
    ac: AbortController,
  ): Promise<BtwEntry> {
    let prevWasStepText = false
    const resetPartial = () => {
      entry.answer = ''
      entry.thinking = ''
      entry.tools = []
      prevWasStepText = false
    }

    const onEvent = (ev: AgyEvent): void => {
      if (ac.signal.aborted || entry.status !== 'running') return
      if (ev.kind === 'init' && ev.conversationId) {
        entry.conversationId = ev.conversationId
        thread.conversationId = ev.conversationId
        this.notify(sessionId, bucket)
        return
      }
      if (ev.kind === 'step') {
        if (ev.stepKind === 'thinking') {
          if (ev.text.trim() !== '') {
            entry.thinking = ev.fragment ? entry.thinking + ev.text : ev.text
            this.notify(sessionId, bucket)
          }
          return
        }
        if (ev.stepKind === 'text' && ev.text !== '') {
          if (ev.fragment) {
            entry.answer += ev.text
            prevWasStepText = false
          } else {
            if (entry.answer !== '' && prevWasStepText && !entry.answer.endsWith('\n')) {
              entry.answer += '\n'
            }
            entry.answer += ev.text
            prevWasStepText = true
          }
          this.notify(sessionId, bucket)
          return
        }
        if (ev.stepKind === 'tool' && ev.tool) {
          const target = summarizeToolTarget(ev.tool.args)
          const state = mapToolState(ev)
          const existing = entry.tools.find((t) => t.stepKey === ev.stepKey)
          const step: BtwToolStep = {
            stepKey: ev.stepKey,
            name: ev.tool.name,
            ...(target !== undefined ? { target } : {}),
            state,
            ...(ev.tool.error ? { error: ev.tool.error } : {}),
          }
          if (existing) Object.assign(existing, step)
          else entry.tools.push(step)
          this.notify(sessionId, bucket)
        }
        return
      }
      if (ev.kind === 'result' && ev.conversationId) {
        entry.conversationId = ev.conversationId
        thread.conversationId = ev.conversationId
      }
    }

    try {
      const res = await this.deps.runOnce({
        prompt,
        mode: 'default',
        disableSlashCommands: true,
        agySettings: buildBtwAgySettings(this.deps.cfg().agySettings),
        cwd,
        model: entry.model,
        effort: entry.effort,
        signal: ac.signal,
        ...(followUpCid !== undefined ? { conversationId: followUpCid } : {}),
        onAttemptStart: () => {
          if (entry.answer !== '' || entry.tools.length > 0 || entry.thinking !== '') {
            resetPartial()
            this.notify(sessionId, bucket)
          }
        },
        onEvent,
      })

      if (bucket.activeAbort === ac) {
        bucket.activeAbort = null
        bucket.activeEntryId = null
      }
      entry.finishedAt = this.now()
      entry.durationMs = res.durationMs > 0 ? res.durationMs : Math.max(0, entry.finishedAt - entry.startedAt)
      if (res.conversationId) {
        entry.conversationId = res.conversationId
        thread.conversationId = res.conversationId
      }
      if (res.accountId) entry.accountId = res.accountId

      if (ac.signal.aborted || entry.status === 'aborted') {
        entry.status = 'aborted'
      } else if (res.ok) {
        if (entry.answer.trim() === '' && res.text.trim() !== '') {
          entry.answer = res.text
        }
        entry.status = 'done'
      } else {
        entry.status = 'error'
        entry.error = res.error ?? 'unknown error'
      }
      this.notify(sessionId, bucket)
      return cloneEntry(entry)
    } catch (err) {
      if (bucket.activeAbort === ac) {
        bucket.activeAbort = null
        bucket.activeEntryId = null
      }
      entry.finishedAt = this.now()
      entry.durationMs = Math.max(0, entry.finishedAt - entry.startedAt)
      if (ac.signal.aborted || entry.status === 'aborted') {
        entry.status = 'aborted'
      } else {
        entry.status = 'error'
        entry.error = err instanceof Error ? err.message : String(err)
      }
      this.notify(sessionId, bucket)
      return cloneEntry(entry)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const [sid, bucket] of this.buckets) {
      if (bucket.activeAbort) {
        const ac = bucket.activeAbort
        bucket.activeAbort = null
        bucket.activeEntryId = null
        ac.abort()
      }
      bucket.listeners.clear()
      void sid
    }
    this.buckets.clear()
    for (const listener of [...this.disposeListeners]) {
      try { listener() } catch { /* contained */ }
    }
    this.disposeListeners.clear()
  }
}
