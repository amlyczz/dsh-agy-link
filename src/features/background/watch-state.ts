// Per-session state for the background wakeup watcher.
//
// Split out of watcher.ts so the ACP report half can be its own module: the two
// halves share exactly this shape and nothing else.
import type { WatchedTaskLog } from './brain-poll.ts'
import type { ExtractedBackgroundSignals, WakeNoticeItem } from './schedule-parse.ts'

export interface PendingScheduleTimer {
  key: string
  prompt: string
  timerCondition: string
  timer: NodeJS.Timeout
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
  knownTaskLogs: Map<string, WatchedTaskLog>
  knownSubagents: Map<string, string>
  seenWakeKeys: Set<string>
  schedules: Map<string, PendingScheduleTimer>
  acpCleanups: Array<() => void>
  pendingNotices: WakeNoticeItem[]
  coalesceTimer: NodeJS.Timeout | null
  deferTimer: NodeJS.Timeout | null
  dispatching: boolean
  /** Accumulated post-turn ACP report text, flushed as one unit. */
  acpReportText: string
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
    knownTaskLogs: new Map(),
    knownSubagents: new Map(),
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
    && st.acpReportTimer === null
    && st.acpToolGraceTimer === null
  )
}

/** True when any tracked subagent descriptor is still alive. */
export function hasAliveSubagent(st: SessionWatchState): boolean {
  for (const state of st.knownSubagents.values()) {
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
): void {
  for (const killed of signals.killedTaskIds) {
    const token = killed.toLowerCase()
    st.detachedTasks.delete(token)
    st.recurringCrons.delete(token)
  }
  for (const tool of signals.backgroundTools) {
    if (tool.detached) st.detachedTasks.add((tool.taskId ?? tool.stepKey).toLowerCase())
  }
  if (transport === 'acp') {
    for (const cron of signals.recurringCrons) {
      st.recurringCrons.add((cron.taskId ?? cron.stepKey).toLowerCase())
    }
  }
}
