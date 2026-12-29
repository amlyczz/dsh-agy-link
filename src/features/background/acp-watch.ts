// The ACP half of the background wakeup watcher.
//
// An `agy acp` process outlives the turn: background commands, subagents and
// one-shot timers keep narrating after `session/prompt` returned. Those frames
// are the model's OWN words, so spending a fresh model turn to re-read them is
// pure waste — and on a busy session it doubles the visible reply (方案 A: write
// the report into the transcript directly). Only an armed goal or a host that
// cannot write into the transcript still needs a real wake.
//
// Split out of watcher.ts to keep both files inside the module size budget. The
// watcher supplies the shared plumbing through `AcpWatchHost`.
import type { BackgroundAttemptSettledInfo } from '../../common/background-types.ts'
import { appendCapped } from '../../common/stream-cap.ts'
import { armChunkedTimer } from './schedule-timer.ts'
import { hasStandingBackgroundWork, type SessionWatchState } from './watch-state.ts'
import type { WakeNoticeItem } from './schedule-parse.ts'

const TERMINAL_TOOL_STATUS = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled'])
const AUTONOMOUS_TOOL_GRACE_FLOOR_MS = 6_000
/** Re-check interval while a non-released ACP native timer wave is still running (issue #467). */
const NATIVE_SCHEDULE_DEFER_MS = 2_000
/** Hard cap on how long an active native ACP wave may postpone its local fallback timer. */
const NATIVE_SCHEDULE_DEFER_CAP_MS = 90_000
/** Tolerance around a timer's dueAt so a native report landing slightly before local +2s still covers it. */
const NATIVE_SCHEDULE_DUE_TOLERANCE_MS = 15_000

/** True while native ACP post-turn work or a foreground turn could still narrate a due schedule itself. */
function isNativeAcpBusy(st: SessionWatchState): boolean {
  return (
    st.activeTurn
    || st.acpAutonomousActive
    || st.acpActiveTools.size > 0
    || st.acpReportText.trim() !== ''
    || st.acpReportTimer !== null
  )
}

/**
 * A native ACP report is reaching the transcript (or being delivered as the wake):
 * cancel due/near-due local fallback timers for native ACP schedules and drop any
 * `kind: 'schedule'` notices already queued, without touching future schedules (#467).
 */
export function clearNativeScheduleFallbacks(st: SessionWatchState, now = Date.now()): void {
  for (const [key, entry] of st.schedules) {
    if (entry.nativeAcp !== true || entry.dueAt > now + NATIVE_SCHEDULE_DUE_TOLERANCE_MS) continue
    clearTimeout(entry.timer)
    st.schedules.delete(key)
    st.seenWakeKeys.add(`sched:${key}:${st.generation}`)
  }
  if (st.pendingNotices.some(item => item.kind === 'schedule')) {
    st.pendingNotices = st.pendingNotices.filter(item => item.kind !== 'schedule')
  }
}

/**
 * Arm one `schedule` timer. When agy's native ACP timer stays alive (`nativeAcp`),
 * the local timer is a fallback: it holds briefly while native ACP is mid-wave and
 * is cleared when a native report covers it. Primary timers (CLI / scheduleReleased)
 * fire unconditionally at `dueAt` (issue #296, #467).
 */
export function armScheduleTimer(
  host: AcpWatchHost,
  st: SessionWatchState,
  turnGen: number,
  key: string,
  delayMs: number,
  prompt: string,
  timerCondition: string,
  transport: string,
  scheduleReleased = false,
): void {
  const existing = st.schedules.get(key)
  if (existing) clearTimeout(existing.timer)
  const nativeAcp = transport === 'acp' && !scheduleReleased
  const initialDueAt = Date.now() + Math.max(0, delayMs)
  const hardDeferUntil = initialDueAt + NATIVE_SCHEDULE_DEFER_CAP_MS
  const scheduleNext = (at: number): void => {
    armChunkedTimer(at, (timer) => {
      const cur = st.schedules.get(key)
      st.schedules.set(key, {
        key, prompt, timerCondition, timer,
        dueAt: cur?.dueAt ?? initialDueAt,
        ...(nativeAcp ? { nativeAcp: true } : {}),
      })
    }, () => {
      const wakeKey = `sched:${key}:${turnGen}`
      if (host.disposed || st.generation !== turnGen || st.seenWakeKeys.has(wakeKey)) {
        st.schedules.delete(key)
        return
      }
      if (nativeAcp && isNativeAcpBusy(st) && Date.now() < hardDeferUntil) {
        scheduleNext(Date.now() + NATIVE_SCHEDULE_DEFER_MS)
        return
      }
      st.schedules.delete(key)
      st.seenWakeKeys.add(wakeKey)
      host.enqueueWake(st, { kind: 'schedule', label: 'Scheduled timer', detail: prompt })
    })
  }
  scheduleNext(initialDueAt + (nativeAcp ? 2_000 : 0))
}

/** True when a terminal `schedule` update belongs to a timer already owned by DSH `st.schedules` (issue #296). */
function isManagedScheduleTool(st: SessionWatchState, callId: string, title: string): boolean {
  if (callId !== '' && st.schedules.has(callId)) return true
  return st.schedules.size > 0 && /^(?:run\s+)?schedule\b/i.test(title.trim())
}

function cancelToolGrace(st: SessionWatchState): void {
  if (st.acpToolGraceTimer !== null) {
    clearTimeout(st.acpToolGraceTimer)
    st.acpToolGraceTimer = null
  }
}

function cancelReportTimer(st: SessionWatchState): void {
  if (st.acpReportTimer !== null) {
    clearTimeout(st.acpReportTimer)
    st.acpReportTimer = null
  }
}

function markAutonomousActivity(st: SessionWatchState): void {
  st.acpAutonomousActive = true
  st.acpLastAutonomousAt = Date.now()
  cancelToolGrace(st)
}

/** What this module needs from the watcher (structural, no circular import). */
export interface AcpWatchHost {
  readonly disposed: boolean
  readonly acpReportSilenceMs: number
  readonly acpReportUsageGraceMs: number
  readonly acpToolGraceMs: number
  readonly acpReportWindowMs: number
  log?(msg: string): void
  isArchived?(sessionKey: string): boolean
  presentAcpReport?: (sessionKey: string, text: string) => Promise<boolean | number>
  hasArmedGoal?: (sessionKey: string) => boolean | Promise<boolean>
  retainAcpSession?: (sessionId: string, sessionKey: string) => () => void
  enqueueWake(st: SessionWatchState, item: WakeNoticeItem): void
  releaseAcp(st: SessionWatchState): void
  cancelMatchingScheduleTimers(st: SessionWatchState, item: WakeNoticeItem): void
  /** Quietly reconcile disk completion files when an autonomous ACP report is presented directly. */
  reconcileBrainOnDirectReport?(st: SessionWatchState): void
  /** Count one report that went straight into the transcript (no wake spent). */
  countDirectPresentation(): void
}

/** Subscribe to the process's post-turn stream and retain the session. */
export function attachAcpWatch(
  host: AcpWatchHost,
  st: SessionWatchState,
  proc: NonNullable<BackgroundAttemptSettledInfo['acpProcess']>,
  sid: string,
  turnGen: number,
  outstanding: readonly string[] = [],
): void {
  host.releaseAcp(st)
  cancelReportTimer(st)
  cancelToolGrace(st)
  st.acpReportText = ''
  st.acpReportTextTruncated = false
  st.acpReportGen = turnGen
  st.acpDeferredTools = []
  st.acpOutstanding = new Set(outstanding)
  st.acpAutonomousActive = false
  st.acpActiveTools.clear()
  st.acpLastAutonomousAt = 0
  const unsub = proc.subscribeSession(sid, (update) => {
    if (host.disposed || st.generation !== turnGen || st.activeTurn) return
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    if (kind === 'agent_thought_chunk') {
      cancelReportTimer(st)
      markAutonomousActivity(st)
      if (st.acpDeferredTools.length > 0 && st.acpActiveTools.size === 0 && st.acpReportText.trim() === '') {
        armAcpToolGrace(host, st, turnGen)
      }
      return
    }
    if (kind === 'tool_call') {
      const callId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
      const status = typeof update.status === 'string' ? update.status.toLowerCase() : ''
      if (TERMINAL_TOOL_STATUS.has(status)) {
        if (callId !== '') st.acpActiveTools.delete(callId)
        onToolUpdate(host, st, turnGen, update)
      } else {
        if (callId !== '') st.acpActiveTools.add(callId)
        cancelReportTimer(st)
        markAutonomousActivity(st)
      }
      return
    }
    if (kind === 'tool_call_update') onToolUpdate(host, st, turnGen, update)
    else if (kind === 'agent_message_chunk') {
      const content = update.content as { text?: unknown } | undefined
      const text = typeof content?.text === 'string' ? content.text : ''
      if (text !== '') {
        // 方案 A: merge every chunk of one post-turn report into a single
        // delivery instead of waking once per chunk. Whitespace-only chunks are
        // kept: a lone "\n\n" is a paragraph break, and dropping it glued
        // separate paragraphs together.
        markAutonomousActivity(st)
        const capped = appendCapped(st.acpReportText, text, st.acpReportTextTruncated === true)
        st.acpReportText = capped.text
        if (capped.truncated) st.acpReportTextTruncated = true
        armAcpReportFlush(host, st, turnGen, host.acpReportSilenceMs)
      }
    } else if (kind === 'usage_update') {
      // A usage_update is the last frame of an autonomous report burst, so it
      // can shorten the silence window without cutting the text short.
      if (st.acpReportText.trim() !== '') armAcpReportFlush(host, st, turnGen, host.acpReportUsageGraceMs)
    }
  })
  st.acpCleanups.push(unsub)
  if (st.acpIdleTimer !== null) {
    clearTimeout(st.acpIdleTimer)
    st.acpIdleTimer = null
  }
  if (host.retainAcpSession) st.acpCleanups.push(host.retainAcpSession(sid, st.sessionKey))
}

function onToolUpdate(
  host: AcpWatchHost,
  st: SessionWatchState,
  turnGen: number,
  update: Record<string, unknown>,
): void {
  const status = typeof update.status === 'string' ? update.status.toLowerCase() : ''
  const title = typeof update.title === 'string' && update.title !== '' ? update.title : 'ACP background tool'
  const callId = typeof update.toolCallId === 'string' ? update.toolCallId : title
  if (!TERMINAL_TOOL_STATUS.has(status)) {
    if (status !== '' || (callId !== '' && st.acpActiveTools.has(callId))) {
      if (callId !== '') st.acpActiveTools.add(callId)
      cancelReportTimer(st)
      markAutonomousActivity(st)
    }
    return
  }
  const wasActiveTool = callId !== '' && st.acpActiveTools.delete(callId)
  if (wasActiveTool || st.acpAutonomousActive) {
    st.acpAutonomousActive = true
    st.acpLastAutonomousAt = Date.now()
  }
  const wakeKey = `acp-tool:${callId}:${status}`
  if (st.seenWakeKeys.has(wakeKey)) {
    if (st.acpActiveTools.size === 0) {
      if (st.acpReportText.trim() !== '') armAcpReportFlush(host, st, turnGen, host.acpReportSilenceMs)
      else if (st.acpDeferredTools.length > 0) armAcpToolGrace(host, st, turnGen)
    }
    return
  }
  st.seenWakeKeys.add(wakeKey)
  // A terminal status is the only proof that this call is done. Only then may
  // the ACP watch be released — after the report window.
  st.acpOutstanding.delete(callId)
  if (st.acpOutstanding.size === 0) armAcpIdleRelease(host, st, turnGen)
  if (isManagedScheduleTool(st, callId, title)) {
    if (st.acpActiveTools.size === 0) {
      if (st.acpReportText.trim() !== '') armAcpReportFlush(host, st, turnGen, host.acpReportSilenceMs)
      else if (st.acpDeferredTools.length > 0) armAcpToolGrace(host, st, turnGen)
    }
    return
  }
  const item: WakeNoticeItem = {
    kind: 'acp',
    label: `${title} (${status})`,
    detail: `ACP tool ${status}`,
    sender: callId,
  }
  // The agent usually narrates its own completion right after the tool
  // finishes. Hold the mechanical notice for a short grace window: if that
  // narration arrives it becomes the single report, and the tool notice is
  // dropped instead of racing it into a second wake.
  st.acpDeferredTools.push(item)
  if (st.acpActiveTools.size === 0) {
    if (st.acpReportText.trim() !== '') armAcpReportFlush(host, st, turnGen, host.acpReportSilenceMs)
    else armAcpToolGrace(host, st, turnGen)
  }
}

/**
 * Arm (or postpone) the mechanical tool/filesystem wake timer until all
 * in-flight autonomous ACP tools settle and the quiet window expires.
 */
export function armAcpToolGrace(host: AcpWatchHost, st: SessionWatchState, turnGen: number): void {
  if (host.disposed || st.generation !== turnGen || st.activeTurn) return
  if (st.acpDeferredTools.length === 0) return
  if (st.acpActiveTools.size > 0 || st.acpReportText.trim() !== '') {
    cancelToolGrace(st)
    return
  }
  const baseGrace = Math.max(0, host.acpToolGraceMs)
  const effectiveGrace =
    st.acpAutonomousActive && baseGrace >= 500
      ? Math.max(baseGrace, AUTONOMOUS_TOOL_GRACE_FLOOR_MS)
      : baseGrace
  const elapsed = st.acpLastAutonomousAt > 0 ? Math.max(0, Date.now() - st.acpLastAutonomousAt) : effectiveGrace
  const delayMs = st.acpAutonomousActive ? Math.max(baseGrace, effectiveGrace - elapsed) : baseGrace
  cancelToolGrace(st)
  st.acpToolGraceTimer = setTimeout(() => {
    st.acpToolGraceTimer = null
    if (host.disposed || st.generation !== turnGen || st.activeTurn) return
    if (st.acpActiveTools.size > 0 || st.acpReportText.trim() !== '') return
    if (st.acpAutonomousActive && baseGrace >= 500 && st.acpLastAutonomousAt > 0) {
      const quietMs = Date.now() - st.acpLastAutonomousAt
      if (quietMs < effectiveGrace) {
        armAcpToolGrace(host, st, turnGen)
        return
      }
    }
    st.acpAutonomousActive = false
    const pending = st.acpDeferredTools.splice(0, st.acpDeferredTools.length)
    for (const it of pending) host.enqueueWake(st, it)
  }, delayMs)
  st.acpToolGraceTimer.unref?.()
}

/**
 * Defer a filesystem-polled wake notice while an ACP stream is attached so the
 * agent's own autonomous response can narrate first without racing a duplicate wake.
 */
export function deferBrainNoticeForAcp(
  host: AcpWatchHost,
  st: SessionWatchState,
  turnGen: number,
  item: WakeNoticeItem,
): void {
  if (host.disposed || st.generation !== turnGen || st.activeTurn) return
  if (
    host.acpToolGraceMs === 0
    && !st.acpAutonomousActive
    && st.acpActiveTools.size === 0
    && st.acpReportText.trim() === ''
  ) {
    host.enqueueWake(st, item)
    return
  }
  host.cancelMatchingScheduleTimers(st, item)
  st.acpDeferredTools.push(item)
  if (st.acpReportTimer !== null && st.acpReportText.trim() !== '') return
  if (st.acpActiveTools.size === 0) armAcpToolGrace(host, st, turnGen)
}

/**
 * Nothing is outstanding any more, but the agent has not spoken yet. Hold the
 * watch open for a short window so its own narration still reaches the session;
 * if the window closes silently, release everything.
 */
export function armAcpIdleRelease(host: AcpWatchHost, st: SessionWatchState, turnGen: number): void {
  if (st.acpIdleTimer !== null) clearTimeout(st.acpIdleTimer)
  st.acpIdleTimer = setTimeout(() => {
    st.acpIdleTimer = null
    if (host.disposed || st.generation !== turnGen) return
    if (
      st.activeTurn
      || st.acpOutstanding.size > 0
      || st.schedules.size > 0
      || st.acpReportTimer !== null
      || st.acpToolGraceTimer !== null
      || st.acpDeferredTools.length > 0
      || st.acpAutonomousActive
      || st.acpActiveTools.size > 0
      || hasStandingBackgroundWork(st)
    ) return
    st.hasActiveTasks = false
    host.releaseAcp(st)
  }, host.acpReportWindowMs)
  st.acpIdleTimer.unref?.()
}

/**
 * (Re)arm the single delivery timer for the accumulated post-turn report. Every
 * new chunk pushes the deadline back, so one burst of 1–4 chunks is delivered
 * exactly once, after the burst has gone quiet.
 */
export function armAcpReportFlush(
  host: AcpWatchHost,
  st: SessionWatchState,
  turnGen: number,
  delayMs: number,
): void {
  if (st.acpReportTimer !== null) clearTimeout(st.acpReportTimer)
  st.acpReportTimer = setTimeout(() => {
    st.acpReportTimer = null
    if (host.disposed || st.generation !== turnGen || st.activeTurn) return
    void flushAcpReport(host, st)
  }, delayMs)
  st.acpReportTimer.unref?.()
}

/**
 * 方案 A: hand the agent's own post-turn report to the session.
 *
 * Two cases still need a real turn: an armed goal (only a model turn advances
 * it) and a host that cannot write into the transcript.
 */
export async function flushAcpReport(host: AcpWatchHost, st: SessionWatchState): Promise<void> {
  if (st.acpActiveTools.size > 0) return
  const text = st.acpReportText.trim()
  if (text === '') {
    if (st.acpDeferredTools.length > 0) armAcpToolGrace(host, st, st.generation)
    return
  }
  st.acpReportText = ''
  st.acpReportTextTruncated = false
  st.acpLastReport = text
  // The agent already narrated what these tools did; the mechanical notices
  // would only repeat it.
  st.acpDeferredTools = []
  st.acpAutonomousActive = false
  st.acpActiveTools.clear()
  cancelToolGrace(st)
  const reportGen = st.acpReportGen
  const goalArmed = await Promise.resolve(host.hasArmedGoal?.(st.sessionKey) ?? false).catch(() => false)
  // Both awaits above can outlive the session state they were armed for: a
  // human turn may have started (and taken the transcript over), or the whole
  // watch may have been cleared. Re-check before writing anything.
  if (!stillOwns(host, st, reportGen)) return
  if (!goalArmed && host.presentAcpReport) {
    const shown = await host.presentAcpReport(st.sessionKey, text).catch(() => false as const)
    if (!stillOwns(host, st, reportGen)) return
    if (shown !== false) {
      st.acpDeferredTools = []
      st.acpAutonomousActive = false
      st.acpActiveTools.clear()
      cancelToolGrace(st)
      st.acpLastReport = text
      st.acpLastReportSeq = typeof shown === 'number' ? shown : 0
      host.countDirectPresentation()
      host.log?.(`[background-wakeup] presented ACP report directly in session=${st.sessionKey} (${text.length} chars)`)
      // agy already narrated the timer that just fired, so the fallback wake
      // timer for the same schedule would only repeat it.
      clearNativeScheduleFallbacks(st)
      host.cancelMatchingScheduleTimers(st, {
        kind: 'acp',
        label: 'ACP post-turn report',
        detail: text.slice(0, 240),
      })
      host.reconcileBrainOnDirectReport?.(st)
      // A direct presentation spends no wake, so it must release the watch
      // itself once nothing else is still running.
      if (
        st.schedules.size === 0
        && st.acpOutstanding.size === 0
        && !st.acpAutonomousActive
        && st.acpActiveTools.size === 0
        && !hasStandingBackgroundWork(st)
      ) {
        st.hasActiveTasks = false
        host.releaseAcp(st)
      }
      return
    }
  }
  st.acpLastReport = text
  clearNativeScheduleFallbacks(st)
  host.enqueueWake(st, {
    kind: 'acp',
    label: goalArmed ? 'ACP post-turn report (goal armed)' : 'ACP post-turn message',
    detail: text.slice(0, 240),
  })
}

/** The watch is still the one that armed this delivery. */
export function stillOwns(host: AcpWatchHost, st: SessionWatchState, turnGen: number): boolean {
  return !host.disposed && st.generation === turnGen && !st.activeTurn && !host.isArchived?.(st.sessionKey)
}

/**
 * Record a report that was written into the transcript, plus the record seq it
 * landed at. agy ALSO writes the same narration into the conversation's
 * .system_generated/messages, so the brain-poll scanner sees it a second time
 * and would wake the model over a sentence the user already has on screen.
 */
export function noteAcpReport(st: SessionWatchState, text: string, seq: number): void {
  const want = text.trim()
  st.acpLastReport = want
  st.acpLastReportSeq = seq
  if (want === '') return
  clearNativeScheduleFallbacks(st)
  if (st.acpReportText.trim() !== want) return
  // The same text is still queued for a wake: drop it, it is on screen now.
  st.acpReportText = ''
  st.acpReportTextTruncated = false
  if (st.acpReportTimer !== null) {
    clearTimeout(st.acpReportTimer)
    st.acpReportTimer = null
  }
}
