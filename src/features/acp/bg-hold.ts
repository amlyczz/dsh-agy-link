// In-turn async continuation hold loop for ACP (issue #290).
//
// When `session/prompt` settles early on `end_turn` while non-daemon background
// work is still active, this loop holds the current DSH turn open, pins the ACP
// process, forwards `agy`'s native `<SYSTEM_MESSAGE>` stream updates live into
// the same recording, and only falls back to a bounded in-turn continuation if
// native wakeup stays silent past `nativeWakeGraceMs`.
import { raceAbort } from '../../common/types.ts'
import type { AcpAsyncHoldTiming } from '../../common/background-types.ts'
import { AcpAsyncHoldTracker } from './bg-hold-tracker.ts'
import { appendAcpText, type AcpStreamState } from './protocol.ts'

export { AcpAsyncHoldTracker, type AcpAsyncHoldTrackerOptions } from './bg-hold-tracker.ts'

const TERMINAL_TOOL_STATUS = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled'])

const DEFAULT_HOLD_TIMING: Required<AcpAsyncHoldTiming> = {
  pollMs: 500,
  nativeWakeGraceMs: 6_000,
  autonomousDrainMs: 600,
  autonomousTextQuietMs: 3_500,
  autonomousTextFallbackMs: 30_000,
  maxContinuations: 12,
}

function buildInTurnContinuePrompt(summary: string): string {
  return (
    `[In-turn async continuation] Pending background activity (${summary}) finished. ` +
    'Inspect the result/messages, complete any remaining follow-up work, and deliver the final response.'
  )
}

function formatHoldNotice(pending: readonly string[]): string {
  const label = pending.length > 0 ? pending.join(', ') : 'background task'
  return (
    `[后台等待] 检测到后台异步任务（${label}）仍在执行，保持当前回合持续接收后续进展，完成后自动收尾。\n` +
    `[Async hold] Keeping this turn open while background activity (${label}) finishes; subsequent updates will stream into this turn.\n`
  )
}

export type HoldInterruptReason = 'proc_exit' | 'idle_cap' | 'turn_cap' | 'max_continuations'

function formatHoldInterruptedNotice(
  reason: HoldInterruptReason,
  pending: readonly string[],
  maxContinuations: number,
): string {
  const hasPending = pending.length > 0
  const label = hasPending ? pending.join(', ') : ''
  if (reason === 'proc_exit') {
    const zh = hasPending
      ? `⚠️ 后台等待被中断：agy 进程在后台任务（${label}）完成前退出（例如宿主重启/重载或进程终止）；任务结果未确认，请重新核查状态。\n`
      : '⚠️ 后台等待被中断：agy 进程在收到后台任务完成回复前退出（例如宿主重启/重载或进程终止）；任务结果未确认，请重新核查状态。\n'
    const en = hasPending
      ? `⚠️ Async hold interrupted: agy exited before pending background work (${label}) finished (e.g. host restart/reload or process termination). Outcome is unconfirmed — please re-check status.\n`
      : '⚠️ Async hold interrupted: agy exited before delivering the final reply for a background completion (e.g. host restart/reload or process termination). Outcome is unconfirmed — please re-check status.\n'
    return zh + en
  }
  if (reason === 'max_continuations') {
    const zhTarget = hasPending ? `后台任务（${label}）尚未完成` : '后台任务完成通知尚未收尾'
    const enTarget = hasPending ? `background work (${label}) was still pending` : 'a background completion remained unanswered'
    return (
      `⚠️ 后台等待已达最大续轮次数（${maxContinuations}），本轮在${zhTarget}时结束；任务结果未确认。\n` +
      `⚠️ Async hold reached its maximum continuation limit (${maxContinuations}) while ${enTarget}. Outcome is unconfirmed.\n`
    )
  }
  const zhCap = reason === 'turn_cap' ? '回合时长上限' : '空闲超时'
  const enCap = reason === 'turn_cap' ? 'turn duration cap' : 'idle timeout'
  const zhTarget = hasPending ? `后台任务（${label}）尚未完成` : '后台任务完成通知尚未收尾'
  const enTarget = hasPending ? `background work (${label}) was still pending` : 'a background completion remained unanswered'
  return (
    `⚠️ 后台等待已达${zhCap}，本轮在${zhTarget}时结束；任务结果未确认。\n` +
    `⚠️ Async hold reached its ${enCap} while ${enTarget}. Outcome is unconfirmed.\n`
  )
}

function settleInterruptedHold(
  opts: HoldLoopOptions,
  reason: HoldInterruptReason,
  currentResult: Record<string, unknown>,
  maxContinuations: number,
  now: () => number,
): Record<string, unknown> {
  opts.flushBannerGate()
  opts.subTrackerFlush?.()
  opts.flushTranscriptUsage()
  opts.tracker.refreshFromDisk()
  const hasPending = opts.tracker.hasPendingWork(now())
  if (!hasPending && !opts.tracker.hasUnansweredCompletion()) return currentResult
  const pending = hasPending ? opts.tracker.describePending() : []
  opts.log?.(`acp: async hold interrupted (${reason}) with unresolved work (${pending.join(', ') || 'unanswered completion'})`)
  opts.emitSyntheticText('acp-hold-interrupted', formatHoldInterruptedNotice(reason, pending, maxContinuations))
  return { ...currentResult, _agyHoldInterrupted: reason }
}

function bumpStreamWave(streamState: AcpStreamState): void {
  streamState.textSeq++
  streamState.thoughtSeq++
  if (streamState.accumulatedText !== '' && !streamState.accumulatedText.endsWith('\n')) {
    appendAcpText(streamState, '\n\n')
  }
}

export interface HoldProcLike {
  isAlive(): boolean
  subscribeSession(sessionId: string, listener: (update: Record<string, unknown>) => void): () => void
  cancelSession(sessionId: string): void
  once?(event: 'exit', listener: () => void): unknown
  off?(event: 'exit', listener: () => void): unknown
  removeListener?(event: 'exit', listener: () => void): unknown
}

export interface HoldPoolLike {
  retainSession?(acpSessionId: string, sessionKey?: string): () => void
}

export interface HoldLoopOptions {
  sid: string
  sessionKey: string
  pool?: HoldPoolLike | undefined
  proc: HoldProcLike
  tracker: AcpAsyncHoldTracker
  initialResult: Record<string, unknown>
  streamState: AcpStreamState
  startedAt: number
  idleMs: number
  longToolIdleMs: number
  maxTurnMs: number
  signal?: AbortSignal | undefined
  isCancelled: () => boolean
  hasQuotaFailover: () => string | null
  log?: ((msg: string) => void) | undefined
  timing?: AcpAsyncHoldTiming | undefined
  subTrackerFlush?: (() => void) | undefined
  subTrackerPoll?: (() => void) | undefined
  flushTranscriptUsage: () => number
  flushBannerGate: () => void
  handleAcpUpdate: (update: Record<string, unknown>) => void
  emitHoldNotice: (stepKey: string, text: string, raw: unknown) => void
  emitSyntheticText: (stepKey: string, text: string) => void
  runFallbackPrompt: (promptText: string, remainingMaxTurnMs?: number) => Promise<Record<string, unknown>>
  registerActivityHook: (fn: (() => void) | null) => void
  onReleasePin?: (release: () => void) => void
  hasPendingHumanSteer?: (() => boolean) | undefined
  subscribeHumanSteer?: ((onSteer: () => void) => () => void) | undefined
  now?: (() => number) | undefined
}

/**
 * Keep an ACP turn open after an early `end_turn` whenever non-daemon async work
 * (`task-NNN`, spawned subagent, `swarm`/`swarm_wait`, or un-released schedule)
 * is still outstanding, consuming `agy`'s native `<SYSTEM_MESSAGE>` stream live.
 */
/** A silent wave may only settle when no autonomous tool has run in this wave:
 * post-tool PLANNER_RESPONSE TTFT routinely exceeds the 3.5 s text-quiet window
 * (#397), so treating that silence as a finished wave returns the stale
 * pre-hold end_turn while agy is still working. */
/** An ACP autonomous wave with streamed text finishes promptly once
 * `usage_update` arrives (`drainMs`). Without `usage_update` or a terminal
 * transcript `PLANNER_RESPONSE`, agy may still be streaming a large tool call
 * argument in the same response (#463), so only fall back after `fallbackMs`
 * (30 s by default) instead of the 3.5 s text-quiet window. */
export function isAcpWaveDone(input: {
  openToolCount: number
  sawTextSinceTool: boolean
  sawUsageAfterText: boolean
  quietFor: number
  drainMs: number
  fallbackMs: number
}): boolean {
  if (input.openToolCount !== 0 || !input.sawTextSinceTool) return false
  return (input.sawUsageAfterText && input.quietFor >= input.drainMs) || input.quietFor >= input.fallbackMs
}

export function isSilentWaveDone(input: {
  transcriptDone: boolean
  acpDone: boolean
  openToolCount: number
  sawTextSinceTool: boolean
  sawToolInWave: boolean
  quietFor: number
  quietMs: number
}): boolean {
  return !input.transcriptDone &&
    !input.acpDone &&
    input.openToolCount === 0 &&
    !input.sawTextSinceTool &&
    !input.sawToolInWave &&
    input.quietFor >= input.quietMs
}

interface HoldWaveState {
  autonomousActive: boolean
  waveStartSeq: number
  openAutonomousTools: Set<string>
  sawAutonomousTextSinceTool: boolean
  sawAutonomousToolInWave: boolean
  sawUsageAfterText: boolean
  sawAutonomousTextChunk: boolean
  lastAutonomousUpdateAt: number
  completedWaitSince: number | null
  continuations: number
  lastActivityAt: number
}

function applyHoldUpdate(state: HoldWaveState, update: Record<string, unknown>, ts: number): string {
  state.lastActivityAt = ts
  state.lastAutonomousUpdateAt = ts
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
  if (kind === 'agent_thought_chunk') {
    state.autonomousActive = true; state.openAutonomousTools.clear(); state.sawUsageAfterText = false
  } else if (kind === 'agent_message_chunk') {
    state.autonomousActive = true; state.openAutonomousTools.clear()
    state.sawAutonomousTextSinceTool = true; state.sawAutonomousTextChunk = true; state.sawUsageAfterText = false
  } else if (kind === 'tool_call' || kind === 'tool_call_update') {
    state.autonomousActive = true; state.sawAutonomousTextSinceTool = false; state.sawAutonomousTextChunk = false
    state.sawAutonomousToolInWave = true; state.sawUsageAfterText = false
    const callId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
    const status = typeof update.status === 'string' ? update.status.toLowerCase() : ''
    if (callId !== '') {
      if (TERMINAL_TOOL_STATUS.has(status)) state.openAutonomousTools.delete(callId)
      else state.openAutonomousTools.add(callId)
    }
  } else if (kind === 'usage_update' && state.autonomousActive && state.openAutonomousTools.size === 0 && state.sawAutonomousTextSinceTool) {
    state.sawUsageAfterText = true
  }
  return kind
}

function settleAutonomousWave(
  opts: HoldLoopOptions,
  state: HoldWaveState,
  timing: Required<AcpAsyncHoldTiming>,
  ts: number,
  now: () => number,
  flushForEarlyYield: () => void,
  resetWave: () => void,
): 'continue' | 'return' | 'max_continuations' {
  const quietFor = ts - state.lastAutonomousUpdateAt
  const transcriptDone = state.openAutonomousTools.size === 0 && opts.tracker.sawNewFinalPlannerSince(state.waveStartSeq) && quietFor >= timing.autonomousDrainMs
  const acpDone = isAcpWaveDone({ openToolCount: state.openAutonomousTools.size, sawTextSinceTool: state.sawAutonomousTextSinceTool, sawUsageAfterText: state.sawUsageAfterText, quietFor, drainMs: timing.autonomousDrainMs, fallbackMs: opts.timing?.autonomousTextFallbackMs ?? Math.max(timing.autonomousTextFallbackMs, timing.autonomousTextQuietMs) })
  const silentWaveDone = isSilentWaveDone({ transcriptDone, acpDone, openToolCount: state.openAutonomousTools.size, sawTextSinceTool: state.sawAutonomousTextSinceTool, sawToolInWave: state.sawAutonomousToolInWave, quietFor, quietMs: timing.autonomousTextQuietMs })
  if (!transcriptDone && !acpDone && !silentWaveDone) return 'continue'
  flushForEarlyYield()
  if (silentWaveDone && !opts.tracker.sawNewFinalPlannerSince(state.waveStartSeq)) {
    resetWave()
    if (opts.tracker.hasPendingWork(now())) { state.completedWaitSince = null; return 'continue' }
    if (opts.tracker.hasUnansweredCompletion()) { state.completedWaitSince = state.completedWaitSince ?? ts; return 'continue' }
    return 'return'
  }
  if (!state.sawAutonomousTextChunk && opts.tracker.sawNewFinalPlannerSince(state.waveStartSeq)) {
    const synthetic = opts.tracker.latestPlannerContent().trim()
    if (synthetic !== '' && !opts.streamState.accumulatedText.trimEnd().endsWith(synthetic)) opts.emitSyntheticText(`acp-hold-reply-${state.continuations + 1}`, synthetic)
  }
  opts.tracker.finishAutonomousWave(true)
  opts.tracker.refreshFromDisk()
  if (!opts.tracker.shouldHold(now())) return 'return'
  if (state.continuations >= timing.maxContinuations) return 'max_continuations'
  state.continuations += 1; state.completedWaitSince = null; resetWave(); bumpStreamWave(opts.streamState)
  return 'continue'
}

export async function holdAcpAsyncTurnIfNeeded(opts: HoldLoopOptions): Promise<Record<string, unknown>> {
  const now = opts.now ?? Date.now
  const timing: Required<AcpAsyncHoldTiming> = { ...DEFAULT_HOLD_TIMING, ...opts.timing }
  opts.tracker.refreshFromDisk()
  if (!opts.tracker.shouldHold(now())) return opts.initialResult
  if (opts.hasPendingHumanSteer?.()) {
    opts.log?.('acp: skipping async hold — pending human steer in next-step inbox')
    return opts.initialResult
  }
  const pendingDesc = opts.tracker.describePending()
  opts.log?.(`acp: holding turn open for async work (${pendingDesc.join(', ') || 'completion'})`)
  opts.emitHoldNotice('acp-async-hold-1', formatHoldNotice(pendingDesc), { kind: 'acp-async-hold', pending: pendingDesc })
  bumpStreamWave(opts.streamState)
  opts.tracker.markHoldEntered(opts.streamState.accumulatedText)
  const releasePin = opts.pool?.retainSession?.(opts.sid, opts.sessionKey)
  if (releasePin && opts.onReleasePin) opts.onReleasePin(releasePin)
  let currentResult = opts.initialResult, procExited = !opts.proc.isAlive(), steerTriggered = false
  let wakeResolve: (() => void) | null = null, wakeTimer: NodeJS.Timeout | null = null, unsub: (() => void) | null = null
  let breakReason: HoldInterruptReason | null = null
  const wakeLoop = (): void => {
    if (wakeTimer !== null) { clearTimeout(wakeTimer); wakeTimer = null }
    const r = wakeResolve; wakeResolve = null; r?.()
  }
  const waitStep = (ms: number): Promise<void> => new Promise<void>((resolve) => {
    wakeResolve = resolve
    wakeTimer = setTimeout(() => { wakeTimer = null; if (wakeResolve === resolve) wakeResolve = null; resolve() }, Math.max(5, ms))
    wakeTimer.unref?.()
  })
  const state: HoldWaveState = {
    autonomousActive: false, waveStartSeq: opts.tracker.beginAutonomousWave(), openAutonomousTools: new Set<string>(),
    sawAutonomousTextSinceTool: false, sawAutonomousToolInWave: false, sawUsageAfterText: false, sawAutonomousTextChunk: false,
    lastAutonomousUpdateAt: now(), completedWaitSince: null, continuations: 0, lastActivityAt: now(),
  }
  const onHoldUpdate = (update: Record<string, unknown>): void => {
    const kind = applyHoldUpdate(state, update, now())
    opts.handleAcpUpdate(update)
    if (kind === 'agent_message_chunk' || kind === 'tool_call' || kind === 'tool_call_update' || kind === 'usage_update') wakeLoop()
  }
  const subscribe = () => { if (unsub === null) unsub = opts.proc.subscribeSession(opts.sid, onHoldUpdate) }
  const unsubscribe = () => { if (unsub !== null) { unsub(); unsub = null } }
  const onExit = () => { procExited = true; wakeLoop() }
  const onAbort = () => { opts.proc.cancelSession(opts.sid); wakeLoop() }
  opts.proc.once?.('exit', onExit)
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  opts.registerActivityHook(() => { state.lastActivityAt = now() })
  const unsubSteer = opts.subscribeHumanSteer?.(() => { steerTriggered = true; wakeLoop() })
  const resetWave = () => {
    state.autonomousActive = false; state.openAutonomousTools.clear()
    state.sawAutonomousTextSinceTool = false; state.sawAutonomousToolInWave = false
    state.sawUsageAfterText = false; state.sawAutonomousTextChunk = false
    state.waveStartSeq = opts.tracker.beginAutonomousWave()
  }
  const flushForEarlyYield = () => { opts.flushBannerGate(); opts.subTrackerFlush?.(); opts.flushTranscriptUsage(); opts.tracker.refreshFromDisk() }
  subscribe()
  try {
    const effectiveIdleMs = opts.longToolIdleMs > 0 ? Math.max(opts.idleMs, opts.longToolIdleMs) : Math.max(opts.idleMs, 15 * 60_000)
    for (;;) {
      if (opts.signal?.aborted) { opts.proc.cancelSession(opts.sid); return { stopReason: 'cancelled' } }
      if (opts.isCancelled()) return currentResult
      if (steerTriggered || opts.hasPendingHumanSteer?.()) {
        flushForEarlyYield(); opts.log?.('acp: yielding async hold early for pending human steer (next-step)'); return currentResult
      }
      if (procExited || !opts.proc.isAlive()) { breakReason = 'proc_exit'; break }
      const qfErr = opts.hasQuotaFailover()
      if (qfErr !== null) throw new Error(qfErr)
      opts.subTrackerPoll?.(); opts.flushTranscriptUsage()
      if (opts.tracker.refreshFromDisk()) state.lastActivityAt = now()
      const ts = now()
      const hitTurnCap = opts.maxTurnMs > 0 && ts - opts.startedAt >= opts.maxTurnMs
      if (hitTurnCap || (effectiveIdleMs > 0 && ts - state.lastActivityAt >= effectiveIdleMs)) {
        breakReason = hitTurnCap ? 'turn_cap' : 'idle_cap'; opts.log?.(`acp: async hold reached ${breakReason}; settling turn`); break
      }
      if (state.autonomousActive) {
        const res = settleAutonomousWave(opts, state, timing, ts, now, flushForEarlyYield, resetWave)
        if (res === 'return') return currentResult
        if (res === 'max_continuations') { breakReason = 'max_continuations'; break }
      } else if (opts.tracker.hasPendingWork(ts)) {
        state.completedWaitSince = null; state.sawAutonomousToolInWave = false; state.waveStartSeq = opts.tracker.beginAutonomousWave()
      } else if (opts.tracker.hasUnansweredCompletion() || state.completedWaitSince !== null) {
        state.completedWaitSince ??= ts
        if (opts.tracker.sawNewPlannerSince(state.waveStartSeq)) { state.autonomousActive = true; state.lastAutonomousUpdateAt = ts }
        else if (ts - state.completedWaitSince >= timing.nativeWakeGraceMs) {
          if (state.continuations >= timing.maxContinuations) { breakReason = 'max_continuations'; break }
          if (steerTriggered || opts.hasPendingHumanSteer?.()) {
            flushForEarlyYield(); opts.log?.('acp: yielding async hold early for pending human steer (next-step)'); return currentResult
          }
          state.continuations += 1
          const summary = opts.tracker.consumeCompletedSummary()
          opts.log?.(`acp: native cascade wake absent after ${timing.nativeWakeGraceMs}ms for (${summary}); sending in-turn continuation`)
          opts.tracker.beginAutonomousWave(); unsubscribe()
          try {
            const remMaxTurnMs = opts.maxTurnMs > 0 ? Math.max(1_000, opts.maxTurnMs - (now() - opts.startedAt)) : 0
            currentResult = await raceAbort(opts.runFallbackPrompt(buildInTurnContinuePrompt(summary), remMaxTurnMs), opts.signal, 'ACP async continuation aborted')
          } catch (err) {
            if (opts.signal?.aborted) return { stopReason: 'cancelled' }
            throw err
          } finally { subscribe() }
          flushForEarlyYield(); opts.tracker.finishAutonomousWave(true)
          if (opts.isCancelled() || opts.signal?.aborted || steerTriggered || opts.hasPendingHumanSteer?.() || currentResult._agyScheduleRelease === true || currentResult.stopReason === 'error' || currentResult.stopReason === 'refusal' || currentResult.stopReason === 'cancelled' || currentResult.stopReason === 'canceled' || !opts.tracker.shouldHold(now())) {
            return currentResult
          }
          state.waveStartSeq = opts.tracker.beginAutonomousWave(); bumpStreamWave(opts.streamState)
          state.completedWaitSince = null; state.lastActivityAt = now()
        }
      } else { return currentResult }
      await waitStep(timing.pollMs)
    }
    return breakReason !== null ? settleInterruptedHold(opts, breakReason, currentResult, timing.maxContinuations, now) : currentResult
  } finally {
    if (wakeTimer !== null) { clearTimeout(wakeTimer); wakeTimer = null }
    unsubSteer?.(); unsubscribe(); opts.registerActivityHook(null); opts.signal?.removeEventListener('abort', onAbort)
    if (typeof opts.proc.off === 'function') opts.proc.off('exit', onExit)
    else opts.proc.removeListener?.('exit', onExit)
    if (!opts.onReleasePin) releasePin?.()
  }
}
