// Per-session state for the background wakeup watcher.
//
// Split out of watcher.ts so the ACP report half can be its own module: the two
// halves share exactly this shape and nothing else.
import type { ResolvedBackgroundWork } from '../../common/background-types.ts'
import type { WatchedTaskLog } from './brain-poll.ts'
import type { ExtractedBackgroundSignals, WakeNoticeItem } from './schedule-parse.ts'

export interface PendingScheduleTimer {
  key: string
  prompt: string
  timerCondition: string
  timer: NodeJS.Timeout
  /** Wall-clock deadline; long delays are re-armed in timer-safe chunks. */
  dueAt: number
  /** True when agy's native timer is still alive (ACP, not scheduleReleased) and this local timer is only a fallback. */
  nativeAcp?: boolean
}

export interface SessionWatchState {
  sessionKey: string
  generation: number
  wakesUsed: number
  activeTurn: boolean
  expiresAt: number
  brainDir: string | null
  hasActiveTasks: boolean
  seenMessageKeys: Set<string>
  messageParseRetries: Map<string, number>
  knownTaskLogs: Map<string, WatchedTaskLog>
  knownSubagents: Map<string, string>
  resolvedSubagents: Set<string>
  seenWakeKeys: Set<string>
  schedules: Map<string, PendingScheduleTimer>
  acpCleanups: Array<() => void>
  pendingNotices: WakeNoticeItem[]
  coalesceTimer: NodeJS.Timeout | null
  deferTimer: NodeJS.Timeout | null
  dispatching: boolean
  /** Accumulated post-turn ACP report text, flushed as one unit. */
  acpReportText: string
  acpReportTextTruncated?: boolean
  acpReportTimer: NodeJS.Timeout | null
  /** Tool completions held back during the agent's own-report grace window. */
  acpDeferredTools: WakeNoticeItem[]
  acpToolGraceTimer: NodeJS.Timeout | null
  /**
   * Background tool calls that were still live when the last turn ended and
   * have not reported a terminal status yet. The ACP watch must survive until
   * this drains: dropping it on the first wake silently loses every later
   * completion of a command or subagent that outlives one turn.
   */
  acpOutstanding: Set<string>
  /** Detached background tasks (e.g. run_command IsDaemon / background handoff) still running. */
  detachedTasks: Set<string>
  /** Standing ACP recurring cron schedules armed in agy. */
  recurringCrons: Set<string>
  /** True while an autonomous post-turn ACP wave (thoughts/tools/text) is active. */
  acpAutonomousActive: boolean
  /** In-flight ACP toolCallIds observed after `session/prompt` returned. */
  acpActiveTools: Set<string>
  /** Timestamp (`Date.now()`) of the latest post-turn autonomous ACP activity. */
  acpLastAutonomousAt: number
  /**
   * Turn generation the accumulated report belongs to. A report may only be
   * delivered while the session is still on that generation: the flush awaits
   * the host, and a human turn that lands meanwhile owns the transcript now.
   */
  acpReportGen: number
  /** Last report text handed to the session; the brain-poll dedup baseline. */
  acpLastReport: string
  /** Pending release of the ACP watch once nothing is outstanding any more. */
  acpIdleTimer: NodeJS.Timeout | null
  /** Transcript seq that report was written at (0 when it went via a wake). */
  acpLastReportSeq: number
  /**
   * Announcement-nudge bookkeeping. `announcementTurn` is the generation whose
   * promise was already answered, so one turn can never be nudged twice;
   * `announcementPending` holds the nudge text while it waits out the grace
   * window (a human turn or a new attempt clears it).
   */
  announcementTurn: number
  announcementNudges: number
  announcementPending: string
  announcementTimer: NodeJS.Timeout | null
}

/** A fresh state block for one session. */
export function createWatchState(sessionKey: string): SessionWatchState {
  return {
    sessionKey,
    generation: 0,
    wakesUsed: 0,
    activeTurn: false,
    expiresAt: 0,
    brainDir: null,
    hasActiveTasks: false,
    seenMessageKeys: new Set(),
    messageParseRetries: new Map(),
    knownTaskLogs: new Map(),
    knownSubagents: new Map(),
    resolvedSubagents: new Set(),
    seenWakeKeys: new Set(),
    schedules: new Map(),
    acpCleanups: [],
    pendingNotices: [],
    coalesceTimer: null,
    deferTimer: null,
    dispatching: false,
    acpReportText: '',
    acpReportTimer: null,
    acpDeferredTools: [],
    acpToolGraceTimer: null,
    acpOutstanding: new Set(),
    detachedTasks: new Set(),
    recurringCrons: new Set(),
    acpAutonomousActive: false,
    acpActiveTools: new Set(),
    acpLastAutonomousAt: 0,
    acpReportGen: 0,
    acpIdleTimer: null,
    acpLastReport: '',
    acpLastReportSeq: 0,
    announcementTurn: -1,
    announcementNudges: 0,
    announcementPending: '',
    announcementTimer: null,
  }
}

/** True when a session has no active schedules, tasks, or pending ACP follow-up watches. */
export function isWatchStateIdle(st: SessionWatchState): boolean {
  return (
    st.schedules.size === 0
    && !st.hasActiveTasks
    && st.acpOutstanding.size === 0
    && !st.acpAutonomousActive
    && st.acpActiveTools.size === 0
    && st.acpReportTimer === null
    && st.acpToolGraceTimer === null
  )
}

/** True when any tracked subagent descriptor is still alive. */
export function hasAliveSubagent(st: SessionWatchState): boolean {
  for (const [id, state] of st.knownSubagents) {
    if (st.resolvedSubagents.has(id)) continue
    if (state === '' || state === 'SUBAGENT_STATE_ALIVE') return true
  }
  return false
}

/** True when standing detached daemons, recurring crons, or alive subagents still need ACP kept open. */
export function hasStandingBackgroundWork(st: SessionWatchState): boolean {
  return st.detachedTasks.size > 0 || st.recurringCrons.size > 0 || hasAliveSubagent(st)
}

/** Apply newly settled turn signals onto the session's standing background task sets. */
export function recordStandingSignals(
  st: SessionWatchState,
  signals: ExtractedBackgroundSignals,
  transport: string,
  resolvedInTurn?: ResolvedBackgroundWork,
  alreadyCompletedTasks?: ReadonlySet<string>,
): void {
  for (const killed of signals.killedTaskIds) {
    const token = killed.toLowerCase()
    st.detachedTasks.delete(token)
    st.recurringCrons.delete(token)
  }
  if (resolvedInTurn?.tasks) {
    for (const t of resolvedInTurn.tasks) {
      st.detachedTasks.delete(t.toLowerCase())
      st.recurringCrons.delete(t.toLowerCase())
    }
  }
  if (resolvedInTurn?.subagents) {
    for (const id of resolvedInTurn.subagents) st.resolvedSubagents.add(id)
  }
  for (const tool of signals.backgroundTools) {
    if (!tool.detached) continue
    const token = (tool.taskId ?? tool.stepKey).toLowerCase()
    if (alreadyCompletedTasks?.has(token)) continue
    st.detachedTasks.add(token)
  }
  if (transport === 'acp') {
    for (const cron of signals.recurringCrons) {
      st.recurringCrons.add((cron.taskId ?? cron.stepKey).toLowerCase())
    }
  }
}

/** Reset timers and transient watch collections for one session. */
export function resetWatchState(st: SessionWatchState): void {
  st.hasActiveTasks = false
  st.expiresAt = 0
  st.acpOutstanding.clear()
  st.detachedTasks.clear()
  st.recurringCrons.clear()
  st.resolvedSubagents.clear()
  st.messageParseRetries.clear()
  st.acpAutonomousActive = false
  st.acpActiveTools.clear()
  st.acpLastAutonomousAt = 0
  st.pendingNotices = []
  st.acpReportText = ''
  st.acpReportTextTruncated = false
  st.acpReportGen = 0
  st.acpDeferredTools = []
  if (st.acpReportTimer !== null) { clearTimeout(st.acpReportTimer); st.acpReportTimer = null }
  if (st.acpToolGraceTimer !== null) { clearTimeout(st.acpToolGraceTimer); st.acpToolGraceTimer = null }
  if (st.acpIdleTimer !== null) { clearTimeout(st.acpIdleTimer); st.acpIdleTimer = null }
  for (const s of st.schedules.values()) clearTimeout(s.timer)
  st.schedules.clear()
  if (st.coalesceTimer !== null) { clearTimeout(st.coalesceTimer); st.coalesceTimer = null }
  if (st.deferTimer !== null) { clearTimeout(st.deferTimer); st.deferTimer = null }
}

/**
 * Bound per-session dedup collections. Insertion order is age order for these
 * Set/Map instances, so trimming from the front keeps the most recent keys
 * while preventing a long-lived host from growing without limit.
 */
export function pruneWatchState(st: SessionWatchState, maxEntries = 2_000): void {
  const trimSet = (set: Set<string>): void => {
    if (set.size <= maxEntries) return
    let excess = set.size - maxEntries
    for (const key of set) {
      if (excess <= 0) break
      set.delete(key)
      excess -= 1
    }
  }
  const trimMap = <T>(map: Map<string, T>): void => {
    if (map.size <= maxEntries) return
    let excess = map.size - maxEntries
    for (const key of [...map.keys()]) {
      if (excess <= 0) break
      map.delete(key)
      excess -= 1
    }
  }
  trimSet(st.seenWakeKeys)
  trimSet(st.seenMessageKeys)
  trimSet(st.resolvedSubagents)
  trimMap(st.knownTaskLogs)
  trimMap(st.knownSubagents)
  trimMap(st.messageParseRetries)
}

/** Upper bound on idle session bookkeeping kept by a long-lived host. */
export const MAX_TRACKED_SESSIONS = 128

/**
 * Evict least-recently-used idle session states (Map insertion order) until
 * the tracked-session count fits the bound. Sessions with live timers, pending
 * notices or retained ACP work are never dropped.
 */
export function evictIdleWatchStates(states: Map<string, SessionWatchState>, max = MAX_TRACKED_SESSIONS): void {
  if (states.size <= max) return
  for (const [key, st] of states) {
    if (states.size <= max) break
    const idle = !st.activeTurn && !st.dispatching && st.schedules.size === 0 && !st.hasActiveTasks &&
      st.pendingNotices.length === 0 && st.acpOutstanding.size === 0 && st.detachedTasks.size === 0 &&
      st.recurringCrons.size === 0 && st.acpCleanups.length === 0 && st.coalesceTimer === null &&
      st.deferTimer === null && st.acpReportTimer === null && st.acpToolGraceTimer === null &&
      st.acpDeferredTools.length === 0 && st.acpReportText === '' && st.announcementTimer === null
    if (idle) states.delete(key)
  }
}

/** Get (or create) a session's watch state while keeping idle bookkeeping bounded. */
export function getOrCreateWatchState(
  states: Map<string, SessionWatchState>,
  sessionKey: string,
): SessionWatchState {
  let st = states.get(sessionKey)
  if (!st) {
    evictIdleWatchStates(states, MAX_TRACKED_SESSIONS - 1)
    st = createWatchState(sessionKey)
    states.set(sessionKey, st)
  } else {
    // Refresh insertion order so eviction drops the least recently used idle session.
    states.delete(sessionKey)
    states.set(sessionKey, st)
  }
  return st
}
