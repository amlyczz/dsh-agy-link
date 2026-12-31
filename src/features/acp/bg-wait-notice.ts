// Early ACP session binding persistence + background-task wait visibility.
//
// Why this lives beside run-attempt.ts:
// 1. Persisting `conversationId` ONLY inside `finalizeAttempt` meant a manual
//    abort, crash, or DSH restart while agy was still holding a turn open for
//    a long background task lost the ACP session id on disk — forcing the next
//    turn into a cold 400k+ token re-compaction. Persisting an interim binding
//    on first real output makes the conversation immediately recoverable while
//    preserving the prior watermark until `finalizeAttempt` settles the turn.
// 2. When agy finishes streaming its visible reply text and then sits quietly
//    waiting on background tasks (`task-NNN.log`) before resolving the ACP
//    prompt, users saw an endlessly spinning Stop button with no clue why —
//    clicking Stop then sent `session/cancel` and killed the background work.
//    `BackgroundWaitMonitor` detects that quiet window once and emits a clear
//    live notice naming the running task(s).
import { confirmedPrefix } from '../../provider/system-budget.ts'
import { bindingWatermarks } from '../../provider/prompt-binding.ts'
import type { AgyEvent } from '../../common/types.ts'
import type { createAttemptRecorder, AttemptDeps, AttemptInput } from '../../provider/attempt.ts'
import { mergeSentImageIds } from '../../provider/finalize.ts'

export interface ActiveBackgroundTaskSummary {
  taskId: string
  lastLine: string
  startedAt: number
  lastAt: number
}

/**
 * Durably persist an interim ACP conversation binding as soon as the session
 * produces its first real output. Preserves existing watermark/sentImageIds so
 * final settlement remains the single source of truth for message progression.
 */
export function persistInterimAcpBinding(opts: {
  deps: AttemptDeps
  input: AttemptInput
  recorder: ReturnType<typeof createAttemptRecorder>
  sid: string
}): boolean {
  const { deps, input, recorder, sid } = opts
  if (input.isAux || !input.persistBinding || input.sessionAccountKey === '' || sid === '') {
    return false
  }
  if (deps.isSuperseded(input.sessionKey, recorder.rec)) {
    return false
  }
  const existing = deps.store.get(input.sessionAccountKey)
  if (existing?.conversationId === sid) {
    return false
  }
  const resolvedCwd = input.binding?.cwd || existing?.cwd || input.workspaceRoot
  const inputTokens = input.binding?.lastInputTokens ?? existing?.lastInputTokens
  const contextOverheadTokens = input.binding?.lastContextOverheadTokens ?? existing?.lastContextOverheadTokens
  const hasPriorBinding = input.binding !== undefined
  const surfaceChars = input.binding?.lastSurfaceChars ?? existing?.lastSurfaceChars
  const compactionKey = input.binding?.lastCompactionKey ?? existing?.lastCompactionKey
  const spineKey = input.binding?.lastSpineKey ?? existing?.lastSpineKey
  // Fresh sessions (`input.binding === undefined`) already delivered the first-contact
  // digest + live request for `input.messages`, so seed the interim watermark from
  // `input.messages` rather than 0 — otherwise a mid-turn steer re-packs the whole
  // prior history as `foreign` and wraps only the follow-up in `CURRENT REQUEST`.
  const watermarks = hasPriorBinding || !Array.isArray(input.messages)
    ? {
        ...(typeof surfaceChars === 'number' ? { lastSurfaceChars: surfaceChars } : {}),
        ...(typeof compactionKey === 'string' && compactionKey !== '' ? { lastCompactionKey: compactionKey } : {}),
        ...(typeof spineKey === 'string' && spineKey !== '' ? { lastSpineKey: spineKey } : {}),
      }
    : bindingWatermarks(input.messages, existing)
  const lastMessageCount = hasPriorBinding
    ? input.binding!.lastMessageCount
    : (Array.isArray(input.messages) ? input.messages.length : (existing?.lastMessageCount ?? 0))
  const resolvedEffort = input.effort?.trim() || input.binding?.effort || existing?.effort
  deps.store.set(input.sessionAccountKey, {
    conversationId: sid,
    lastMessageCount,
    ...watermarks,
    updatedAt: Date.now(),
    model: input.activeModel,
    ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    ...confirmedPrefix(input.binding, sid),
    sentImageIds: mergeSentImageIds(input.binding?.sentImageIds ?? existing?.sentImageIds, []),
    ...(typeof inputTokens === 'number' && inputTokens > 0 ? { lastInputTokens: inputTokens } : {}),
    ...(typeof contextOverheadTokens === 'number' ? { lastContextOverheadTokens: contextOverheadTokens } : {}),
    ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
  })
  return true
}

export interface BackgroundWaitMonitorOptions {
  /** Query currently running background tasks tracked for this turn. */
  getActiveTasks: () => readonly ActiveBackgroundTaskSummary[]
  /** Emit a single deduplicated notice into the live run stream. */
  emitNotice: (stepKey: string, text: string, raw: unknown) => void
  /** Quiet window after main text stops streaming before warning (default 12s). */
  quietMs?: number
  /** Polling cadence for checking the quiet window (default 3s). */
  checkIntervalMs?: number
  now?: () => number
}

export interface HoldTaskSource {
  refreshFromDisk(): boolean
  activePendingTaskIds(): readonly string[]
  getResolvedWork(): { tasks?: ReadonlySet<string> | undefined }
}

function formatWaitElapsed(startedAt: number, nowMs: number): string {
  if (startedAt <= 0 || nowMs <= startedAt) return ''
  const secs = Math.floor((nowMs - startedAt) / 1000)
  if (secs < 15) return ''
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return rem > 0 ? `${mins}m${rem}s` : `${mins}m`
}

/**
 * Watches an in-flight ACP turn for the "main text finished, now quietly
 * waiting on background task(s)" state and emits one clear explanation per
 * text/tool wave so the user knows the turn is NOT stuck and that stopping
 * will cancel those tasks.
 */
export class BackgroundWaitMonitor {
  private sawMainText = false
  private lastEventAt = 0
  private notifiedInWave = false
  private waveSeq = 0
  private timer: NodeJS.Timeout | null = null
  private readonly opts: BackgroundWaitMonitorOptions
  private readonly quietMs: number
  private readonly checkIntervalMs: number
  private readonly now: () => number

  constructor(opts: BackgroundWaitMonitorOptions) {
    this.opts = opts
    this.quietMs = opts.quietMs ?? 12_000
    this.checkIntervalMs = opts.checkIntervalMs ?? 3_000
    this.now = opts.now ?? (() => Date.now())
  }

  start(): void {
    if (this.timer !== null) return
    this.timer = setInterval(() => this.check(), this.checkIntervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  noteEvent(ev: AgyEvent): void {
    if (ev.kind === 'step' && ev.stepKind === 'subagent') return
    this.lastEventAt = this.now()
    if (ev.kind === 'step' && ev.stepKind === 'tool') {
      // Tool execution begins a new wave; reset so a later final reply can notify again.
      this.sawMainText = false
      this.notifiedInWave = false
      return
    }
    if (ev.kind === 'step' && ev.stepKind === 'text' && ev.text.trim() !== '') {
      this.sawMainText = true
      this.notifiedInWave = false
    }
  }

  check(): boolean {
    if (this.notifiedInWave || !this.sawMainText || this.lastEventAt === 0) return false
    const nowMs = this.now()
    if (nowMs - this.lastEventAt < this.quietMs) return false
    const tasks = this.opts.getActiveTasks()
    if (tasks.length === 0) return false
    this.notifiedInWave = true
    this.waveSeq += 1
    const zhIds = tasks.map((t) => {
      const el = formatWaitElapsed(t.startedAt, nowMs)
      return el !== '' ? `${t.taskId} · 已运行 ${el}` : t.taskId
    }).join(', ')
    const enIds = tasks.map((t) => {
      const el = formatWaitElapsed(t.startedAt, nowMs)
      return el !== '' ? `${t.taskId}, ${el}` : t.taskId
    }).join(', ')
    const text =
      `[后台等待] 主回复已输出完毕，agy 正在等待 ${tasks.length} 个后台任务（${zhIds}）完成后结束本回合；若此时点击停止，这些后台任务也会被一并中止。\n` +
      `[Background wait] Main reply finished; agy is waiting for ${tasks.length} background task(s) (${enIds}) before ending this turn. Stopping now will also cancel them.\n`
    const stepKey = this.waveSeq === 1
      ? `acp-bg-wait-${tasks[0]!.taskId}`
      : `acp-bg-wait-${this.waveSeq}-${tasks[0]!.taskId}`
    this.opts.emitNotice(stepKey, text, {
      kind: 'acp-bg-wait',
      wave: this.waveSeq,
      tasks: tasks.map((t) => t.taskId),
    })
    return true
  }
}

export function createBackgroundWaitMonitor(
  subTracker: { activeBackgroundTasks: () => readonly ActiveBackgroundTaskSummary[] } | null,
  recorder: ReturnType<typeof createAttemptRecorder>,
  getHoldTracker?: () => HoldTaskSource | null,
): BackgroundWaitMonitor | null {
  if (!subTracker && !getHoldTracker) return null
  return new BackgroundWaitMonitor({
    getActiveTasks: () => {
      const hold = getHoldTracker?.() ?? null
      hold?.refreshFromDisk()
      const resolved = hold?.getResolvedWork().tasks
      const merged: ActiveBackgroundTaskSummary[] = []
      const seen = new Set<string>()
      for (const t of subTracker?.activeBackgroundTasks() ?? []) {
        if (resolved?.has(t.taskId)) continue
        seen.add(t.taskId)
        merged.push(t)
      }
      if (hold) {
        const now = Date.now()
        for (const taskId of hold.activePendingTaskIds()) {
          if (seen.has(taskId) || resolved?.has(taskId)) continue
          seen.add(taskId)
          merged.push({ taskId, lastLine: '', startedAt: 0, lastAt: now })
        }
      }
      return merged
    },
    emitNotice: (stepKey, text, raw) => recorder.rec.append({ kind: 'step', stepKey, stepKind: 'subagent', text, raw }),
  })
}

