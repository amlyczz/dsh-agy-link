// One `session/prompt` turn over a live ACP process.
//
// The process outlives the turn, so the timeouts are all per-turn: an idle
// budget that stretches while a long tool runs, an optional hard cap, and an
// abort hook. Split out of client.ts to keep the transport file inside the
// module size budget; it talks to the process through a structural interface so
// the two files do not import each other.
import { isScheduleToolName } from '../../common/background-types.ts'
import { sendSteerablePrompt, type AcpSteer } from './steer.ts'
export { isScheduleToolName }

export interface AcpTurnHost {
  subscribeSession(sessionId: string, listener: (u: Record<string, unknown>) => void): () => void
  request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>
  cancelSession(sessionId: string): void
}

export interface AcpPromptOptions {
  sessionId: string
  text: string
  /** Native inline image content blocks (sent when agy advertises promptCapabilities.image). */
  images?: readonly { data: string; mimeType: string }[]
  timeoutMs: number
  idleTimeoutMs?: number
  longToolIdleMs?: number
  maxTurnMs?: number
  /**
   * Release the turn once it is only waiting on a one-shot agy `schedule`
   * timer (issue #225). After this many quiet ms with no foreground tool open,
   * the prompt is cancelled on agy's side and resolved as `end_turn`; the host
   * re-arms the timer and wakes the session itself. 0 disables the release.
   */
  scheduleReleaseMs?: number
  /** Called when the turn was released for a pending schedule, before it resolves. */
  onScheduleRelease?: (info: { delayMs: number }) => void
  /** Receives a keepalive trigger that external observers (e.g. SubagentTracker) can call to refresh idle timers. */
  onKeepaliveReady?: (trigger: () => void) => void
  /** Receives the steer for this turn once the prompt is sent, and null when the turn is over. */
  onSteerReady?: (steer: AcpSteer | null) => void
  /** True when this session already owns standing background work (daemons/crons) that session/cancel would kill. */
  hasBackgroundWork?: boolean
  signal?: AbortSignal
  onUpdate: (update: Record<string, unknown>) => void
}

const TERMINAL_TOOL_STATUS = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled'])
const FAILED_TOOL_STATUS = new Set(['failed', 'error', 'cancelled', 'canceled'])
const SUBAGENT_TOOL_NAMES = new Set(['invoke_subagent', 'run_workflow', 'swarm', 'swarm_wait'])
const BG_HANDOFF_RE = /running as a background task|background task with task id:/i

function hasCronExpression(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false
  for (const k of ['CronExpression', 'cron_expression']) {
    const v = (input as Record<string, unknown>)[k]
    if (typeof v === 'string' && v.trim() !== '') return true
  }
  return false
}

function hasDaemonFlag(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false
  for (const k of ['IsDaemon', 'is_daemon', 'run_in_background', 'background']) {
    const v = (input as Record<string, unknown>)[k]
    if (v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true')) return true
  }
  return false
}

function updateOutputText(update: Record<string, unknown>): string {
  const ro = update.rawOutput
  if (typeof ro === 'string') return ro
  if (ro && typeof ro === 'object') {
    const obj = ro as Record<string, unknown>
    for (const k of ['output', 'text', 'result']) {
      if (typeof obj[k] === 'string') return obj[k] as string
    }
  }
  if (Array.isArray(update.content)) {
    return update.content
      .map((item) => {
        if (!item || typeof item !== 'object') return ''
        const o = item as Record<string, unknown>
        if (typeof o.text === 'string') return o.text
        const c = o.content as Record<string, unknown> | undefined
        return typeof c?.text === 'string' ? c.text : ''
      })
      .join('\n')
  }
  return ''
}

function isBackgroundWorkUpdate(
  name: unknown,
  input: unknown,
  update: Record<string, unknown>,
  skipBgHandoff = false,
): boolean {
  const norm = typeof name === 'string' ? name.trim().toLowerCase() : ''
  if (SUBAGENT_TOOL_NAMES.has(norm)) return true
  if (isScheduleToolName(norm) && hasCronExpression(input) && scheduleDurationSeconds(input) === 0) return true
  if (hasDaemonFlag(input)) return true
  if (skipBgHandoff) return false
  return BG_HANDOFF_RE.test(updateOutputText(update))
}

/** Schedule calls stay tracked through turn.ts / common/background-types.ts. */

/** The one-shot delay of a `schedule` call in seconds; 0 for cron-only / unknown. */
export function scheduleDurationSeconds(input: unknown): number {
  if (typeof input !== 'object' || input === null) return 0
  for (const k of ['DurationSeconds', 'duration_seconds']) {
    const raw = (input as Record<string, unknown>)[k]
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN
    if (Number.isFinite(n) && n > 0) return n
  }
  return 0
}

interface ScheduleCall {
  durationSeconds: number
  pending: boolean
  done: boolean
  failed: boolean
}

function applyScheduleToolUpdate(
  schedules: Map<string, ScheduleCall>,
  tcId: string,
  name: unknown,
  input: unknown,
  status: string,
  update: Record<string, unknown>,
): boolean {
  const tracked = schedules.get(tcId)
  const isTrackedSchedule = tracked !== undefined || isScheduleToolName(name)
  const duration = scheduleDurationSeconds(input) || tracked?.durationSeconds || 0
  const isOneShotSchedule = isTrackedSchedule && duration > 0 && !hasDaemonFlag(input) && !(hasCronExpression(input) && scheduleDurationSeconds(input) === 0)
  if (isOneShotSchedule) {
    const failed = status === 'failed' || status === 'error' || status === 'cancelled' || status === 'canceled'
    const pending = status === 'pending' || (status === '' && tracked?.pending === true)
    const handedOff = !pending && !failed && BG_HANDOFF_RE.test(updateOutputText(update))
    schedules.set(tcId, {
      durationSeconds: duration,
      pending,
      done: tracked?.done === true || status === 'completed' || handedOff,
      failed,
    })
  }
  return isOneShotSchedule
}

/** Stream one prompt to completion, enforcing the per-turn idle / wall-clock budgets. */
export async function runAcpTurn(host: AcpTurnHost, opts: AcpPromptOptions): Promise<Record<string, unknown>> {
  if (opts.signal?.aborted) {
    throw new Error('ACP session/prompt aborted')
  }
  const idleMs = Math.max(0, opts.idleTimeoutMs ?? opts.timeoutMs)
  const longToolIdleMs = Math.max(0, opts.longToolIdleMs ?? 0)
  const maxTurnMs = Math.max(0, opts.maxTurnMs ?? 0)
  const scheduleReleaseMs = Math.max(0, opts.scheduleReleaseMs ?? 0)
  const activeTools = new Set<string>()
  // One-shot `schedule` calls by toolCallId, so a turn that only waits on such
  // a timer can be released instead of holding the session open (issue #225).
  const schedules = new Map<string, ScheduleCall>()
  let hasBackgroundWork = opts.hasBackgroundWork === true
  let lastActivityAt = Date.now()
  let releaseTimer: NodeJS.Timeout | null = null
  let settled = false
  let idleTimer: NodeJS.Timeout | null = null
  let turnTimer: NodeJS.Timeout | null = null
  let rejectPrompt: ((err: Error) => void) | null = null
  let resolvePrompt: ((res: Record<string, unknown>) => void) | null = null

  const clearTimers = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    if (turnTimer !== null) {
      clearTimeout(turnTimer)
      turnTimer = null
    }
    if (releaseTimer !== null) {
      clearTimeout(releaseTimer)
      releaseTimer = null
    }
  }

  const failWith = (err: Error, cancel = true) => {
    if (settled) return
    settled = true
    clearTimers()
    if (cancel) host.cancelSession(opts.sessionId)
    rejectPrompt?.(err)
  }

  const armIdle = () => {
    if (settled || idleMs <= 0) return
    if (idleTimer !== null) clearTimeout(idleTimer)
    const budget = activeTools.size > 0 && longToolIdleMs > 0 ? Math.max(idleMs, longToolIdleMs) : idleMs
    idleTimer = setTimeout(() => {
      failWith(new Error(`ACP session/prompt timed out after ${budget}ms (idle)`))
    }, budget)
    idleTimer.unref?.()
  }

  /**
   * Release the turn when it is ONLY waiting on a one-shot schedule timer: the
   * timer is set (its call completed), no foreground tool is open, and the
   * model has been quiet for `scheduleReleaseMs`. agy would otherwise park the
   * cascade until the timer fires — the DSH turn never ended, new user messages
   * queued behind it, and the wake-up landed inside the same turn (issue #225).
   */
  const armScheduleRelease = () => {
    if (releaseTimer !== null) {
      clearTimeout(releaseTimer)
      releaseTimer = null
    }
    if (settled || scheduleReleaseMs <= 0 || hasBackgroundWork) return
    const armedSchedules = [...schedules.values()].filter((s) => s.durationSeconds > 0 && s.done && !s.failed)
    if (armedSchedules.length === 0) return
    // A real foreground tool still running means real work: never release then.
    for (const id of activeTools) if (!schedules.has(id)) return
    const quiet = Date.now() - lastActivityAt
    if (quiet < scheduleReleaseMs) {
      releaseTimer = setTimeout(() => {
        releaseTimer = null
        armScheduleRelease()
      }, scheduleReleaseMs - quiet)
      releaseTimer.unref?.()
      return
    }
    if (settled || resolvePrompt === null) return
    settled = true
    clearTimers()
    const delayMs = Math.max(500, Math.round(Math.max(...armedSchedules.map((s) => s.durationSeconds)) * 1000))
    // Cancelling kills the timer inside agy; the host re-arms it from the
    // recording and wakes the session itself (backgroundWakeup).
    host.cancelSession(opts.sessionId)
    opts.onScheduleRelease?.({ delayMs })
    resolvePrompt({ stopReason: 'end_turn', _agyScheduleRelease: true, _agyScheduleDelayMs: delayMs })
  }

  const onUpdate = (update: Record<string, unknown>) => {
    lastActivityAt = Date.now()
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      // Model resumed generating text/thought: clear stale open tool markers (aligned with CLI watchdog)
      // and treat any already-started one-shot schedule as armed (agy keeps `schedule` in_progress).
      activeTools.clear()
      for (const s of schedules.values()) {
        if (!s.failed && !s.pending) s.done = true
      }
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const tcId = typeof update.toolCallId === 'string' && update.toolCallId !== '' ? update.toolCallId : ''
      const status = typeof update.status === 'string' ? update.status.toLowerCase() : ''
      if (tcId !== '') {
        // The first `tool_call` names the tool and carries its input; later
        // `tool_call_update`s for the same call may only carry status, output, or a display title.
        const name = typeof update.name === 'string' && update.name !== '' ? update.name : update.title
        const input = update.rawInput ?? update.args
        const isOneShotSchedule = applyScheduleToolUpdate(schedules, tcId, name, input, status, update)
        if (!FAILED_TOOL_STATUS.has(status) && isBackgroundWorkUpdate(name, input, update, isOneShotSchedule)) {
          hasBackgroundWork = true
        }
        if (TERMINAL_TOOL_STATUS.has(status)) activeTools.delete(tcId)
        else activeTools.add(tcId)
      }
    }
    armIdle()
    armScheduleRelease()
    opts.onUpdate(update)
  }

  const unsubscribe = host.subscribeSession(opts.sessionId, onUpdate)
  opts.onKeepaliveReady?.(() => {
    if (settled) return
    lastActivityAt = Date.now()
    armIdle()
  })
  const armTurn = () => {
    if (settled || maxTurnMs <= 0) return
    if (turnTimer !== null) clearTimeout(turnTimer)
    turnTimer = setTimeout(() => failWith(new Error(`ACP session/prompt timed out after ${maxTurnMs}ms (maxTurn)`)), maxTurnMs)
    turnTimer.unref?.()
  }
  const onAbort = () => failWith(new Error('ACP session/prompt aborted'))
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    armIdle()
    armTurn()
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      rejectPrompt = reject
      resolvePrompt = resolve
      const promptBlocks: Array<Record<string, unknown>> =
        opts.images && opts.images.length > 0
          ? [
              ...opts.images.map((img) => ({ type: 'image', data: img.data, mimeType: img.mimeType })),
              { type: 'text', text: opts.text },
            ]
          : [{ type: 'text', text: opts.text }]
      const settleWith = (deliver: () => void) => {
        if (settled) return
        settled = true
        clearTimers()
        deliver()
      }
      const steer = sendSteerablePrompt({
        request: (prompt) => host.request('session/prompt', { sessionId: opts.sessionId, prompt }, 0),
        prompt: promptBlocks,
        onResult: (res) => settleWith(() => resolve(res)),
        onError: (err) => settleWith(() => reject(err)),
        onSteered: () => { armIdle(); armTurn() },
      })
      opts.onSteerReady?.(steer)
    })
  } finally {
    clearTimers()
    opts.onSteerReady?.(null)
    opts.signal?.removeEventListener('abort', onAbort)
    unsubscribe()
  }
}
