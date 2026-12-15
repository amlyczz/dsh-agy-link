// Cross-turn background wakeup watcher: keeps one-shot `schedule` timers,
// detached task-log / subagent completions, and persistent ACP updates able to
// wake an idle DSH session cleanly via `sessionController.resolveAgent` +
// `agent.followup(createUserMessage(...))`.
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type {
  BackgroundAttemptSettledInfo,
  BackgroundTurnObserver,
  BackgroundWakeStatus,
} from '../../common/background-types.ts'
import type { PluginConfig } from '../../common/types.ts'
import { findBrainDir } from '../../runtime/agy/db/paths.ts'
import { attachAcpWatch, deferBrainNoticeForAcp, noteAcpReport, type AcpWatchHost } from './acp-watch.ts'
import {
  baselineSessionBrain,
  pollSessionBrainDir,
  reconcileSessionBrainOnDirectReport,
  type WatchedTaskLog,
} from './brain-poll.ts'
import { AGY_LINK_NOTICE_KIND, agyLinkNoticeSource } from '../../common/agy-link-source.ts'
import { armChunkedTimer } from './schedule-timer.ts'
import {
  buildWakeupMessageText,
  extractAttemptBackgroundSignals,
  matchesTimerCondition,
  type WakeNoticeItem,
} from './schedule-parse.ts'
import {
  hasStandingBackgroundWork,
  isWatchStateIdle,
  recordStandingSignals,
  getOrCreateWatchState,
  pruneWatchState,
  resetWatchState,
  type SessionWatchState,
} from './watch-state.ts'
import {
  buildAnnouncementNudgeText,
  finalAssistantText,
  hasToolActivity,
  isInProgressAnnouncement,
} from '../../common/announcement.ts'

/**
 * Grace before the announcement nudge is dispatched: the settled attempt is
 * still streaming its `finish` chunk and DSH has not written `turn/end` yet.
 */
const ANNOUNCEMENT_NUDGE_DELAY_MS = 6_000

/**
 * Lifetime cap per session. A nudge is a repair for a broken turn, not a
 * standing auto-continue: if the pattern repeats this often, the model — not
 * the bridge — is the thing to change.
 */
const MAX_ANNOUNCEMENT_NUDGES = 3

export interface AgentLike {
  readonly status?: string
  readonly inbox?: { readonly nextTurn?: ReadonlyArray<{ readonly source?: { readonly plugin?: unknown; readonly form?: unknown } }> }
  followup?(msg: ReturnType<typeof createUserMessage>): void
  whenIdle?(): Promise<void>
}

export interface BackgroundWakeWatcherOptions {
  getConfig: () => PluginConfig
  resolveAgent: (sessionId: string) => Promise<AgentLike | null>
  isArchived?: (sessionId: string) => boolean
  getActiveRun?: (sessionId: string) => { isSettled: boolean } | undefined
  /** Keep an ACP session retained so its background work can still report. */
  retainAcpSession?: (sessionId: string, sessionKey: string) => () => void
  /** True when the backing ACP process still has live child processes or standing work. */
  hasActiveAcpWork?: (sessionKey: string) => boolean
  /** 方案 A: write an ACP post-turn report straight into the session transcript. */
  presentAcpReport?: (sessionId: string, text: string) => Promise<boolean | number>
  /** True when the session holds an armed goal (needs a real model turn). */
  hasArmedGoal?: (sessionId: string) => boolean | Promise<boolean>
  log?: (msg: string) => void
  pollIntervalMs?: number
  coalesceMs?: number
  acpReportSilenceMs?: number
  acpReportUsageGraceMs?: number
  acpToolGraceMs?: number
  acpReportWindowMs?: number
  announcementNudgeDelayMs?: number
}

export class BackgroundWakeWatcher implements BackgroundTurnObserver, AcpWatchHost {
  private readonly sessions = new Map<string, SessionWatchState>()
  private pollTimer: NodeJS.Timeout | null = null
  disposed = false
  private readonly pollIntervalMs: number
  private readonly coalesceMs: number

  readonly acpReportSilenceMs: number
  readonly acpReportUsageGraceMs: number
  readonly acpToolGraceMs: number
  readonly acpReportWindowMs: number
  private readonly announcementNudgeDelayMs: number
  private directPresentations = 0
  private followupWakes = 0
  /** Total announcement nudges spent in this process (status counter). */
  private announcementNudges = 0

  get log(): (msg: string) => void {
    return (msg: string) => this.opts.log?.(msg)
  }

  get presentAcpReport(): ((sessionKey: string, text: string) => Promise<boolean | number>) | undefined {
    return this.opts.presentAcpReport
  }

  get hasArmedGoal(): ((sessionKey: string) => boolean | Promise<boolean>) | undefined {
    return this.opts.hasArmedGoal
  }

  get retainAcpSession(): ((sessionId: string, sessionKey: string) => () => void) | undefined {
    return this.opts.retainAcpSession
  }

  isArchived(sessionKey: string): boolean {
    return this.opts.isArchived?.(sessionKey) ?? false
  }

  countDirectPresentation(): void {
    this.directPresentations += 1
  }

  constructor(private readonly opts: BackgroundWakeWatcherOptions) {
    this.pollIntervalMs = Math.max(50, opts.pollIntervalMs ?? 2_500)
    this.coalesceMs = Math.max(20, opts.coalesceMs ?? 350)
    this.acpReportSilenceMs = Math.max(50, opts.acpReportSilenceMs ?? 700)
    this.acpReportUsageGraceMs = Math.max(50, opts.acpReportUsageGraceMs ?? 350)
    this.acpToolGraceMs = Math.max(0, opts.acpToolGraceMs ?? 2_200)
    this.acpReportWindowMs = Math.max(0, opts.acpReportWindowMs ?? 4_000)
    this.announcementNudgeDelayMs = Math.max(0, opts.announcementNudgeDelayMs ?? ANNOUNCEMENT_NUDGE_DELAY_MS)
  }

  private getOrCreateSession(sessionKey: string): SessionWatchState {
    return getOrCreateWatchState(this.sessions, sessionKey)
  }

  /** Reuse an existing state object (tests and later slices keep the same record). */
  adopt(st: SessionWatchState): void {
    if (this.disposed) return
    const prev = this.sessions.get(st.sessionKey)
    if (prev !== undefined && prev !== st) this.clearSessionWatches(prev)
    this.sessions.set(st.sessionKey, st)
  }

  /**
   * Feed one background notice into a session's queue.
   *
   * Used by the TimerCondition cancel path, by the brain-poll scanner, and by
   * tests that need a notice without waiting for the filesystem.
   */
  noteNotice(sessionKey: string, item: WakeNoticeItem): void {
    if (this.disposed || sessionKey === '') return
    const cfg = this.opts.getConfig()
    if (!cfg.enabled || !cfg.backgroundWakeup) return
    const st = this.getOrCreateSession(sessionKey)
    this.enqueueWake(st, item)
  }

  onHumanTurn(sessionKey: string): void {
    if (this.disposed || sessionKey === '') return
    const st = this.sessions.get(sessionKey)
    if (!st) return
    st.generation += 1
    st.wakesUsed = 0
    this.clearSessionWatches(st)
  }

  /**
   * Record a report that was written into the transcript, plus the record seq
   * it landed at. agy ALSO writes the same narration into the conversation's
   * .system_generated/messages, so the brain-poll scanner sees it a second time
   * and would wake the model over a sentence the user already has on screen.
   * The text is the cross-source dedup key; the seq lets the digest tell the
   * card apart from the model turn.
   */
  noteAcpReport(sessionKey: string, text: string, seq: number): void {
    const st = this.sessions.get(sessionKey)
    if (!st) return
    noteAcpReport(st, text, seq)
  }

  onAttemptStart(sessionKey: string): void {
    if (this.disposed || sessionKey === '') return
    const st = this.getOrCreateSession(sessionKey)
    st.activeTurn = true
    // A new turn owns the session now: an armed announcement nudge would
    // interrupt work the user (or the model) already started.
    this.cancelAnnouncementNudge(st)
    if (st.deferTimer !== null) {
      clearTimeout(st.deferTimer)
      st.deferTimer = null
    }
  }

  /** Drop a pending announcement nudge (new turn, human message, disposal). */
  private cancelAnnouncementNudge(st: SessionWatchState): void {
    if (st.announcementTimer !== null) {
      clearTimeout(st.announcementTimer)
      st.announcementTimer = null
    }
    st.announcementPending = ''
  }

  onAttemptSettled(info: BackgroundAttemptSettledInfo): void {
    if (this.disposed || info.sessionKey === '') return
    const st = this.getOrCreateSession(info.sessionKey)
    st.activeTurn = false

    // A turn that ended on "I am still running X, I will report when it
    // finishes" is not an answer. This runs BEFORE the backgroundWakeup gate:
    // the promise is broken whether or not cross-turn wakeups are enabled.
    this.maybeNudgeAnnouncement(st, info)

    const cfg = this.opts.getConfig()
    if (!cfg.enabled || !cfg.backgroundWakeup) return
    if (this.opts.isArchived?.(info.sessionKey)) {
      this.clearSessionWatches(st)
      return
    }
    if (info.superseded || info.failure !== null) return

    const signals = extractAttemptBackgroundSignals(info.recording, undefined, info.resolvedInTurn, info.conversationId ?? undefined)
    if (signals.ignoredRecurringCron && info.transport === 'cli') {
      this.opts.log?.(`[background-wakeup] session=${info.sessionKey}: recurring cron schedule does not persist across CLI -p exit; use one-shot DurationSeconds or ACP transport`)
    }

    const ttlMs = Math.max(1, cfg.backgroundWakeupTtlMinutes) * 60_000
    const brainDir = info.conversationId ? findBrainDir(info.conversationId, info.accountHome) : null
    if (brainDir) st.brainDir = brainDir

    const alreadyCompletedTasks = new Set<string>()
    const aliveSubagents = brainDir
      ? this.baselineBrainDir(st, brainDir, alreadyCompletedTasks, info.resolvedInTurn?.subagents)
      : false
    recordStandingSignals(st, signals, info.transport, info.resolvedInTurn, alreadyCompletedTasks)
    const hasStanding = hasStandingBackgroundWork(st)
    const hasPendingTasks = signals.backgroundTools.length > 0 || aliveSubagents || hasStanding
    const maxScheduleDelay = signals.schedules.reduce((m, s) => Math.max(m, s.delayMs), 0)
    const watchWindow = Math.max(ttlMs, maxScheduleDelay + 15_000)

    const keepsAcpAlive = hasPendingTasks || signals.schedules.length > 0
    if (signals.schedules.length === 0 && !hasPendingTasks) {
      // Nothing new to watch — keep any live previous-turn background watch or report timer.
      if (isWatchStateIdle(st)) {
        this.releaseAcp(st)
      }
      return
    }

    st.expiresAt = Math.max(st.expiresAt, Date.now() + watchWindow)
    st.hasActiveTasks = st.hasActiveTasks || hasPendingTasks

    const turnGen = st.generation
    const scheduleReleased = info.scheduleReleased === true
    for (const s of signals.schedules) {
      this.armScheduleTimer(st, turnGen, s.stepKey, s.delayMs, s.prompt, s.timerCondition, info.transport, scheduleReleased)
    }

    if (info.transport === 'acp' && info.acpProcess && info.acpSessionId && keepsAcpAlive) {
      if (scheduleReleased && !hasPendingTasks) {
        this.releaseAcp(st)
      } else {
        const outstanding = signals.backgroundTools.filter((t) => !t.detached).map((t) => t.stepKey)
        this.attachAcpWatch(st, info.acpProcess, info.acpSessionId, turnGen, outstanding)
      }
    }

    if (hasPendingTasks && st.brainDir) {
      this.ensurePollLoop()
    }
  }

  /**
   * Repair a turn that stopped on an in-progress announcement.
   *
   * Observed 2026-11-23 00:46 (`session-e778203d`): agy answered
   * "正在运行 Windows Vulkan RTX 2080 Ti 实机多场景截帧…，完成后立即审图与精修。"
   * and finished the turn with `stop`. Nothing was left running — no live tool
   * step, no background task, no timer — so every existing wake path stayed
   * silent and the session sat idle for 16 hours. The user's next message was
   * literally "好了吗".
   *
   * Contract: at most one nudge per turn generation, at most three per session,
   * only when the turn had already executed tools, and only when nothing is
   * actually outstanding (a real background task belongs to the wake path).
   */
  private maybeNudgeAnnouncement(st: SessionWatchState, info: BackgroundAttemptSettledInfo): void {
    if (this.disposed || this.opts.isArchived?.(info.sessionKey)) return
    if (info.superseded || info.failure !== null) return
    if (!this.opts.getConfig().enabled) return
    if (st.announcementNudges >= MAX_ANNOUNCEMENT_NUDGES) return
    if (st.announcementTurn === st.generation) return

    const text = finalAssistantText(info.recording)
    if (!isInProgressAnnouncement(text)) return
    if (!hasToolActivity(info.recording)) return

    // Something really is still running: the background wake path owns that
    // turn, and a second continuation here would double-drive the same work.
    const signals = extractAttemptBackgroundSignals(info.recording, undefined, info.resolvedInTurn, info.conversationId ?? undefined)
    if (signals.backgroundTools.length > 0 || signals.schedules.length > 0 || (info.transport === 'acp' && signals.recurringCrons.length > 0)) return
    if (st.acpOutstanding.size > 0 || hasStandingBackgroundWork(st)) return

    st.announcementTurn = st.generation
    st.announcementNudges += 1
    this.announcementNudges += 1
    st.announcementPending = buildAnnouncementNudgeText(text)
    if (st.announcementTimer !== null) clearTimeout(st.announcementTimer)
    const timer = setTimeout(() => {
      st.announcementTimer = null
      void this.tryDispatch(st.sessionKey)
    }, this.announcementNudgeDelayMs)
    timer.unref?.()
    st.announcementTimer = timer
    this.opts.log?.(`[announcement-nudge] session=${info.sessionKey}: turn ended on a status announcement; continuing once`)
  }

  private baselineBrainDir(
    st: SessionWatchState,
    brainDir: string,
    outCompletedTasks?: Set<string>,
    resolvedSubagents?: ReadonlySet<string>,
  ): boolean {
    return baselineSessionBrain(st, brainDir, outCompletedTasks, resolvedSubagents)
  }

  reconcileBrainOnDirectReport(st: SessionWatchState): void {
    reconcileSessionBrainOnDirectReport(st, (item) => this.cancelMatchingScheduleTimers(st, item))
    this.stopPollLoopIfIdle()
  }

  private armScheduleTimer(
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
    const effectiveDelay = Math.max(0, delayMs) + (transport === 'acp' && !scheduleReleased ? 2_000 : 0)
    const dueAt = Date.now() + effectiveDelay
    armChunkedTimer(dueAt, (timer) => {
      st.schedules.set(key, { key, prompt, timerCondition, timer, dueAt })
    }, () => {
      st.schedules.delete(key)
      if (this.disposed || st.generation !== turnGen) return
      const wakeKey = `sched:${key}:${turnGen}`
      if (st.seenWakeKeys.has(wakeKey)) return
      st.seenWakeKeys.add(wakeKey)
      this.enqueueWake(st, {
        kind: 'schedule',
        label: 'Scheduled timer',
        detail: prompt,
      })
    })
  }

  private attachAcpWatch(
    st: SessionWatchState,
    proc: NonNullable<BackgroundAttemptSettledInfo['acpProcess']>,
    sid: string,
    turnGen: number,
    outstanding: readonly string[] = [],
  ): void {
    attachAcpWatch(this, st, proc, sid, turnGen, outstanding)
  }

  private ensurePollLoop(): void {
    if (this.pollTimer !== null || this.disposed) return
    this.pollTimer = setInterval(() => this.pollAll(), this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  private stopPollLoopIfIdle(): void {
    const anyActive = Array.from(this.sessions.values()).some((s) => s.hasActiveTasks && !s.activeTurn)
    if (!anyActive && this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  pollNow(): void {
    this.pollAll()
  }

  private pollAll(): void {
    if (this.disposed) return
    const cfg = this.opts.getConfig()
    if (!cfg.enabled || !cfg.backgroundWakeup) return
    const now = Date.now()
    for (const st of Array.from(this.sessions.values())) {
      pruneWatchState(st)
      if (this.opts.isArchived?.(st.sessionKey)) {
        this.clearSessionWatches(st)
        continue
      }
      if (st.expiresAt > 0 && now > st.expiresAt) {
        if (st.schedules.size > 0 || hasStandingBackgroundWork(st) || this.opts.hasActiveAcpWork?.(st.sessionKey) === true) {
          st.expiresAt = now + Math.max(1, cfg.backgroundWakeupTtlMinutes) * 60_000
        } else {
          this.clearSessionWatches(st)
          continue
        }
      }
      if (!st.hasActiveTasks || st.activeTurn || !st.brainDir) continue
      this.pollSessionBrain(st, st.brainDir)
    }
    this.stopPollLoopIfIdle()
  }

  private pollSessionBrain(st: SessionWatchState, brainDir: string): void {
    const delivered = st.acpLastReport === '' ? [] : [st.acpLastReport]
    const res = pollSessionBrainDir(st, brainDir, (item) => {
      if (item.kind === 'task-log' && item.sender) st.detachedTasks.delete(item.sender.toLowerCase())
      if (st.acpCleanups.length > 0) deferBrainNoticeForAcp(this, st, st.generation, item)
      else this.enqueueWake(st, item)
    }, delivered)
    if (res.stoppedByServer) {
      st.hasActiveTasks = false
      st.detachedTasks.clear()
      st.recurringCrons.clear()
      this.releaseAcp(st)
    }
  }

  cancelMatchingScheduleTimers(st: SessionWatchState, item: WakeNoticeItem): void {
    if (item.kind === 'schedule') return
    for (const [k, s] of Array.from(st.schedules.entries())) {
      if (matchesTimerCondition(s.timerCondition, item.sender ?? item.label)) {
        clearTimeout(s.timer)
        st.schedules.delete(k)
      }
    }
  }

  enqueueWake(st: SessionWatchState, item: WakeNoticeItem): void {
    if (this.disposed || this.opts.isArchived?.(st.sessionKey)) return
    this.cancelMatchingScheduleTimers(st, item)
    st.pendingNotices.push(item)
    if (st.coalesceTimer !== null) return
    st.coalesceTimer = setTimeout(() => {
      st.coalesceTimer = null
      void this.tryDispatch(st.sessionKey)
    }, this.coalesceMs)
    st.coalesceTimer.unref?.()
  }

  private scheduleDefer(st: SessionWatchState, delayMs: number): void {
    if (this.disposed || st.deferTimer !== null) return
    st.deferTimer = setTimeout(() => {
      st.deferTimer = null
      void this.tryDispatch(st.sessionKey)
    }, delayMs)
    st.deferTimer.unref?.()
  }

  private async tryDispatch(sessionKey: string): Promise<void> {
    const st = this.sessions.get(sessionKey)
    if (!st || this.disposed || st.dispatching) return
    // An announcement nudge is a repair for a turn that never finished its work.
    // It is allowed even when `backgroundWakeup` is off: otherwise a promise
    // would end the turn silently, which is the exact failure users report.
    const nudge = st.announcementPending !== ''
    if (st.pendingNotices.length === 0 && !nudge) return
    const cfg = this.opts.getConfig()
    if (!cfg.enabled || (!cfg.backgroundWakeup && !nudge) || this.opts.isArchived?.(sessionKey)) {
      this.clearSessionWatches(st)
      return
    }
    // `wakesUsed` bounds background wakeups; the nudge carries its own cap.
    const maxWakes = Math.max(1, cfg.backgroundWakeupMaxPerSession)
    if (st.pendingNotices.length > 0 && st.wakesUsed >= maxWakes) {
      st.pendingNotices = []
      if (!nudge) {
        this.clearSessionWatches(st)
        this.opts.log?.(`[background-wakeup] session=${sessionKey}: reached max wakes (${maxWakes}); pausing until next human turn`)
        return
      }
    }

    st.dispatching = true
    try {
      const liveRun = this.opts.getActiveRun?.(sessionKey)
      if (liveRun && !liveRun.isSettled) {
        this.scheduleDefer(st, 1_500)
        return
      }
      const agent = await this.opts.resolveAgent(sessionKey).catch(() => null)
      if (!agent || typeof agent.followup !== 'function') {
        if (st.pendingNotices.length > 0) this.opts.log?.(`[background-wakeup] session=${sessionKey}: agent unavailable, dropped ${st.pendingNotices.length} notice(s)`)
        st.pendingNotices = []
        this.cancelAnnouncementNudge(st)
        return
      }
      if (agent.status === 'running') {
        if (typeof agent.whenIdle === 'function') {
          void Promise.race([
            agent.whenIdle(),
            new Promise((r) => setTimeout(r, 2_000)),
          ]).then(() => this.tryDispatch(sessionKey)).catch(() => undefined)
        } else {
          this.scheduleDefer(st, 1_500)
        }
        return
      }
      const nextTurn = agent.inbox?.nextTurn
      if (Array.isArray(nextTurn) && nextTurn.some((m) => m?.source?.kind === AGY_LINK_NOTICE_KIND && m?.source?.form === 'notice')) {
        return
      }

      const items = st.pendingNotices.splice(0, st.pendingNotices.length)
      const { summary, text } = items.length > 0
        ? buildWakeupMessageText(items)
        : { summary: 'turn ended on a status announcement · continuing', text: st.announcementPending }
      st.announcementPending = ''
      const msg = createUserMessage({
        content: [{ type: 'text', text }],
        source: agyLinkNoticeSource(boundContextSummary(summary)),
      })
      if (items.length > 0) st.wakesUsed += 1
      // Keep the ACP watch while any background tool call is still live. One
      // wake is not the end of the turn's work: an 18s command and a subagent
      // each report separately, and releasing here dropped every report after
      // the first (the timer wake beat the command's own completion).
      if (st.schedules.size === 0 && st.acpOutstanding.size === 0 && !hasStandingBackgroundWork(st)) {
        st.hasActiveTasks = false
        this.releaseAcp(st)
      }
      this.followupWakes += 1
      agent.followup(msg)
      this.opts.log?.(`[background-wakeup] woken session=${sessionKey} (${summary})`)
    } finally {
      st.dispatching = false
      this.stopPollLoopIfIdle()
    }
  }

  releaseAcp(st: SessionWatchState): void {
    for (const fn of st.acpCleanups.splice(0, st.acpCleanups.length)) {
      try { fn() } catch { /* ignore */ }
    }
  }

  private clearSessionWatches(st: SessionWatchState): void {
    this.cancelAnnouncementNudge(st)
    resetWatchState(st)
    this.releaseAcp(st)
    this.stopPollLoopIfIdle()
  }

  status(): BackgroundWakeStatus {
    const cfg = this.opts.getConfig()
    let pendingTimers = 0
    let pendingTasks = 0
    let pendingAcpTools = 0
    let activeWatches = 0
    for (const st of this.sessions.values()) {
      if (st.schedules.size > 0 || st.hasActiveTasks) activeWatches += 1
      pendingTimers += st.schedules.size
      if (st.hasActiveTasks) pendingTasks += 1
      if (st.acpOutstanding.size > 0) pendingAcpTools += st.acpOutstanding.size
    }
    return {
      enabled: cfg.enabled && cfg.backgroundWakeup,
      activeWatches,
      pendingTimers,
      pendingTasks,
      directPresentations: this.directPresentations,
      followupWakes: this.followupWakes,
      pendingAcpTools,
      announcementNudges: this.announcementNudges,
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    for (const st of this.sessions.values()) {
      this.clearSessionWatches(st)
    }
    this.sessions.clear()
  }
}
