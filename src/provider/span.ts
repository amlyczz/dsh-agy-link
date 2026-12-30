// Span driving — map one RunRecording span onto StreamChunks.
//
// A "span" is one DSH model call: it consumes a recording's events from a
// message-derived cursor and stops at the next cut point (a completed tool
// step), emitting native tool-call blocks + reasoning deltas. Extracted from
// AgyAdapter so the recording→chunk mapping can be tested and reasoned about
// without the spawn/parse/finalize machinery. Behavior is byte-for-byte the
// same as the former private methods on the adapter.
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { Err, type AgyEvent } from '../common/types.ts'
import type { CompactionNotice } from '../common/compaction.ts'
import type { RunRecording } from '../host/recording.ts'
import type { RunRegistry } from '../host/run-registry.ts'
import { EventMapper } from './mapper/event-mapper.ts'
import { findConversationDb, readFullToolArgs, readStepThoughts } from '../runtime/agy/db/index.ts'
import { stepFieldRetry, type StepFieldPhase } from './step-field-retry.ts'
import { getGitHeadContentAsync } from './mirror/git-head.ts'
import { unwrapMcpTool } from './mirror/args.ts'
import type { GoalContext } from './dsh-goal.ts'
import { NO_BRIDGE_TOOLS, type BridgeToolSupport } from '../runtime/dsh/host-tools.ts'

/** What the span driver needs from the adapter (nothing more). */
export interface SpanDeps {
  /** Recordings shared with the agy_tool mirror (native tool-card mirroring). */
  runs: RunRegistry
  /** Base URL of the media route, e.g. http://127.0.0.1:PORT/plugins/agy-link/media */
  getMediaBaseUrl?: () => string | null
  /** Live check that `agy_tool` is currently registered & visible to `sessionId`. */
  isMirrorToolAvailable?: (sessionId?: string) => boolean
  /** Live goal check so turn-end completion skips goals already transitioned via MCP. */
  sessionGoal?: (sessionId: string) => { goalId: string; revision: number } | null | undefined
}

class ChunkQueue {
  private chunks: StreamChunk[] = []
  private wake: (() => void) | null = null
  private closed = false
  yieldedFinish = false

  push(ch: StreamChunk): void {
    this.chunks.push(ch)
    this.wake?.()
    this.wake = null
  }

  dropUnconsumedFinish(): void {
    this.chunks = this.chunks.filter((ch) => ch.type !== 'finish')
  }

  close(): void {
    this.closed = true
    this.wake?.()
    this.wake = null
  }

  async *drain(): AsyncIterable<StreamChunk> {
    for (;;) {
      while (this.chunks.length > 0) {
        const ch = this.chunks.shift()
        if (ch !== undefined) {
          if (ch.type === 'finish') this.yieldedFinish = true
          yield ch
        }
      }
      if (this.closed) return
      await new Promise<void>((resolve) => {
        this.wake = resolve
      });
    }
  }
}

function brief(s: string): string {
  const flat = s.trim().replace(/\s+/g, ' ')
  return flat.length > 300 ? flat.slice(0, 300) + '...' : flat
}

/**
 * The conversation id a recorded event belongs to: the recording's bound
 * conversation if any, else the event's own `conversation_id` (top level or in
 * `step_update`). Used to look the step's full args/thoughts up in agy's DB.
 */
function activeConversationId(rec: RunRecording, ev: AgyEvent): string | null {
  if ('conversationId' in ev && typeof ev.conversationId === 'string' && ev.conversationId !== '') {
    return rec.conversationId ?? ev.conversationId
  }
  const rawObj = 'raw' in ev && ev.raw && typeof ev.raw === 'object' ? (ev.raw as Record<string, unknown>) : null
  const stepUpdate = rawObj?.step_update && typeof rawObj.step_update === 'object' ? (rawObj.step_update as Record<string, unknown>) : null
  return (
    rec.conversationId ??
    (typeof rawObj?.conversation_id === 'string' ? rawObj.conversation_id : null) ??
    (typeof stepUpdate?.conversation_id === 'string' ? stepUpdate.conversation_id : null)
  )
}

/**
 * Resolve this event's thought text from agy's conversation DB (print mode
 * strips thought text from the stream). A still-empty thinking step is queued
 * in `pendingThoughtSteps` and retried on a later event.
 */
async function resolveEventThought(
  rec: RunRecording,
  ev: AgyEvent,
  i: number,
  resolvedThoughts: Map<number, string>,
  pendingThoughtSteps: Map<string, number[]>,
): Promise<string | undefined> {
  const recordedThought = rec.getThoughts(i)
  if (recordedThought !== undefined) {
    resolvedThoughts.set(i, recordedThought)
    return undefined
  }
  if (ev.kind !== 'step') return undefined
  const activeConvId = activeConversationId(rec, ev)
  const stepIdx = parseInt(ev.stepKey, 10)
  if (activeConvId === null || !Number.isFinite(stepIdx)) return undefined
  const expected = ev.state === 'DONE' || ev.state === 'ERROR' || (ev.usage?.thinking_tokens ?? 0) > 0
  const phase: StepFieldPhase = expected ? 1 : 0
  const hasDb = findConversationDb(activeConvId, rec.accountHome) !== null
  try {
    const th = hasDb
      ? await stepFieldRetry.read('thoughts', {
          key: `${activeConvId}|${stepIdx}|thoughts`,
          phase,
          read: (forceRefresh) => readStepThoughts(activeConvId, stepIdx, rec.accountHome, forceRefresh),
        })
      : await readStepThoughts(activeConvId, stepIdx, rec.accountHome, false)
    if (th !== null && th.trim() !== '') {
      resolvedThoughts.set(i, th)
      rec.setThoughts(i, th)
    } else if ((ev.usage?.thinking_tokens ?? 0) > 0 || ev.stepKind === 'thinking') {
      const list = pendingThoughtSteps.get(ev.stepKey)
      if (list) list.push(i)
      else pendingThoughtSteps.set(ev.stepKey, [i])
    }
  } catch {
    // DB read failure is non-fatal; fallback to token annotation.
  }
  return ev.stepKey
}

/** Retry thought steps that were still empty when first seen. */
async function resolvePendingThoughts(
  rec: RunRecording,
  ev: AgyEvent,
  resolvedThoughts: Map<number, string>,
  pendingThoughtSteps: Map<string, number[]>,
  skipStepKey?: string,
): Promise<void> {
  const activeConvId = activeConversationId(rec, ev)
  if (activeConvId === null) return
  const isFinal = ev.kind === 'result'
  const hasDb = findConversationDb(activeConvId, rec.accountHome) !== null
  for (const [prevStepKey, indices] of Array.from(pendingThoughtSteps.entries())) {
    if (prevStepKey === skipStepKey) continue
    const prevStepIdx = parseInt(prevStepKey, 10)
    if (!Number.isFinite(prevStepIdx)) continue
    try {
      const th = hasDb
        ? await stepFieldRetry.read('thoughts', {
            key: `${activeConvId}|${prevStepIdx}|thoughts`,
            phase: isFinal ? 1 : 0,
            read: (forceRefresh) => readStepThoughts(activeConvId, prevStepIdx, rec.accountHome, forceRefresh),
          })
        : await readStepThoughts(activeConvId, prevStepIdx, rec.accountHome, false)
      if (th !== null && th.trim() !== '') {
        for (const prevI of indices) {
          resolvedThoughts.set(prevI, th)
          rec.setThoughts(prevI, th)
        }
        pendingThoughtSteps.delete(prevStepKey)
      }
    } catch {
      // non-fatal
    }
  }
}

/**
 * Resolve a tool step's FULL args from agy's DB (agy's stream output strips
 * CodeContent/TargetContent/ReplacementContent via filterToolParameters), and,
 * for write/create tools, seed old content from git HEAD so diff cards render.
 */
async function resolveEventToolArgs(
  rec: RunRecording,
  ev: AgyEvent,
  i: number,
  resolved: Map<number, Record<string, unknown>>,
): Promise<void> {
  if (!(ev.kind === 'step' && ev.stepKind === 'tool' && ev.tool)) return
  const activeConvId = activeConversationId(rec, ev)
  const stepIdx = parseInt(ev.stepKey, 10)
  if (activeConvId !== null && Number.isFinite(stepIdx)) {
    const phase: StepFieldPhase = (ev.state === 'DONE' || ev.state === 'ERROR') ? 1 : 0
    const hasDb = findConversationDb(activeConvId, rec.accountHome) !== null
    try {
      const full = hasDb
        ? await stepFieldRetry.read('toolArgs', {
            key: `${activeConvId}|${stepIdx}|toolArgs`,
            phase,
            read: (forceRefresh) => readFullToolArgs(activeConvId, stepIdx, rec.accountHome, forceRefresh),
          })
        : await readFullToolArgs(activeConvId, stepIdx, rec.accountHome, false)
      if (full !== null && full.args !== undefined) {
        resolved.set(i, full.args)
        rec.setFullArgs(i, full.args)
      }
    } catch {
      // DB read failure is non-fatal; stream args still render.
    }
  }
  // For write_to_file / create_file: if old content is not already present, resolve from git HEAD
  const unwrapped = unwrapMcpTool(ev.tool.name, resolved.get(i) ?? ev.tool.args)
  const toolName = unwrapped.tool
  if (toolName === 'write_to_file' || toolName === 'write_file' || toolName === 'create_file') {
    const currentArgs = unwrapped.input
    const targetFile = (currentArgs.TargetFile ?? currentArgs.target_file ?? currentArgs.path ?? currentArgs.AbsolutePath) as string | undefined
    if (targetFile && typeof targetFile === 'string' && !currentArgs.oldText && !currentArgs.old_string && !currentArgs.TargetContent) {
      const head = await getGitHeadContentAsync(targetFile)
      if (head !== null) {
        const updated = { ...currentArgs, old_string: head }
        resolved.set(i, updated)
        rec.setFullArgs(i, updated)
      }
    }
  }
}

export async function* driveSpan(
  deps: SpanDeps,
  rec: RunRecording,
  from: number,
  cutOnTool: boolean,
  useCodeWrapper: boolean,
  goalContext?: GoalContext | null,
  tools: BridgeToolSupport = NO_BRIDGE_TOOLS,
  signal?: AbortSignal,
  compactionNotice?: CompactionNotice,
  skipDbEnrichment = false,
  sessionId?: string,
  initialBlockIdx = 0,
): AsyncIterable<StreamChunk> {
  if (signal?.aborted) {
    rec.markAbortRequested()
    rec.requestAbort?.()
    yield {
      type: 'finish',
      reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted by caller' } },
    }
    return
  }
  // A span can wait hours for a wedged agy tool step. Pin the recording for
  // its whole lifetime so the shared registry can never evict a run whose
  // mirror calls are still queued behind that cut, and refresh its recency
  // on the way out so the agy_tool dispatch that follows the final cut
  // still resolves (flash-blast incident, 2026-10-10).
  deps.runs.remember(rec)
  deps.runs.pin(rec.runId)
  try {
    yield* driveSpanBody(deps, rec, from, cutOnTool, useCodeWrapper, goalContext, tools, signal, compactionNotice, skipDbEnrichment, sessionId, initialBlockIdx)
  } finally {
    deps.runs.unpin(rec.runId)
    deps.runs.remember(rec)
  }
}

/** Body of {@link driveSpan}: map recorded events until the span finishes. */
export async function* driveSpanBody(
  deps: SpanDeps,
  rec: RunRecording,
  from: number,
  cutOnTool: boolean,
  useCodeWrapper: boolean,
  goalContext?: GoalContext | null,
  tools: BridgeToolSupport = NO_BRIDGE_TOOLS,
  signal?: AbortSignal,
  compactionNotice?: CompactionNotice,
  skipDbEnrichment = false,
  sessionId?: string,
  initialBlockIdx = 0,
): AsyncIterable<StreamChunk> {
  const queue = new ChunkQueue()
  // Resolve FULL tool args and thoughts from the agy conversation DB.
  const resolved = new Map<number, Record<string, unknown>>()
  const resolvedThoughts = new Map<number, string>()
  const mapper = new EventMapper({
    runId: rec.runId,
    cutOnTool,
    ...(deps.isMirrorToolAvailable === undefined
      ? {}
      : { canCutOnTool: () => cutOnTool && deps.isMirrorToolAvailable!(sessionId) }),
    initialSawText: rec.sawTextBefore(from),
    useCodeWrapper,
    usage: rec,
    resolvedFullArgs: resolved,
    resolvedThoughts,
    mediaBaseUrl: deps.getMediaBaseUrl?.() ?? undefined,
    goalContext,
    ...(deps.sessionGoal === undefined || sessionId === undefined || sessionId === ''
      ? {}
      : {
          resolveGoalContext: () => {
            const live = deps.sessionGoal!(sessionId)
            if (live === undefined) return goalContext ?? null
            return live === null ? null : { goalId: live.goalId, revision: live.revision }
          },
        }),
    supportsGoalUpdate: tools.goalUpdate,
    supportsPlanExit: tools.planExit,
    supportsAskUser: tools.askUser,
    compactionNotice: from === 0 ? compactionNotice : undefined,
    initialBlockIdx,
  })
  let abortedLocally = false
  const onAbort = () => {
    if (abortedLocally) return
    abortedLocally = true
    rec.markAbortRequested()
    rec.requestAbort?.()
    if (!queue.yieldedFinish) {
      if (!mapper.isFinished) {
        for (const ch of mapper.emitFailure('aborted', 'ABORTED', 'aborted by caller')) queue.push(ch)
      } else {
        queue.dropUnconsumedFinish()
        queue.push({
          type: 'finish',
          reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted by caller' } },
        })
      }
    }
    queue.close()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()

  void (async () => {
    let i = from
    const pendingThoughtSteps = new Map<string, number[]>()
    try {
      for await (const ev of rec.eventsFrom(from)) {
        if (abortedLocally || signal?.aborted) break
        if (!skipDbEnrichment) {
          const probedStepKey = await resolveEventThought(rec, ev, i, resolvedThoughts, pendingThoughtSteps)
          if (pendingThoughtSteps.size > 0) {
            await resolvePendingThoughts(rec, ev, resolvedThoughts, pendingThoughtSteps, probedStepKey)
          }
          await resolveEventToolArgs(rec, ev, i, resolved)
        }
        if (abortedLocally || signal?.aborted) break
        for (const ch of mapper.map(ev, i)) queue.push(ch)
        i++
        if (mapper.isFinished) {
          rec.lastCutIndex = i - 1
          break
        }
      }
      if (!mapper.isFinished && !abortedLocally && !signal?.aborted) {
        const f = rec.failureInfo
        if (f !== null) {
          for (const ch of mapper.emitFailure(f.kind, f.code, f.message, f.retryAfterMs)) queue.push(ch)
        } else {
          for (const ch of mapper.emitFailure('error', Err.INVALID_OUTPUT, 'agy stream ended without a result event')) queue.push(ch)
        }
      }
    } catch (err) {
      if (!abortedLocally && !signal?.aborted) {
        for (const ch of mapper.emitFailure('error', Err.PROCESS_EXIT, 'internal error: ' + brief(String(err)))) queue.push(ch)
      }
    }
    queue.close()
  })()
  try {
    yield* queue.drain()
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}
