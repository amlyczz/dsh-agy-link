// Pure extraction and formatting helpers for post-turn background wakeups.
import type { Message } from '@deepseek-ai/dsh-llm'
import { isScheduleToolName, type ReadableRecordingLike, type ResolvedBackgroundWork } from '../../common/background-types.ts'
import type { AgyEvent } from '../../common/types.ts'
import { isAgyLinkNoticeSource } from '../../common/agy-link-source.ts'
import { pick, unwrapMcpTool } from '../../provider/mirror/args.ts'
import { parseBackgroundHandoff } from './handoff-parse.ts'

/** Defensive upper bound for model-provided one-shot schedule delays. */
export const MAX_SCHEDULE_DELAY_MS = 366 * 24 * 60 * 60 * 1000

const BACKGROUND_TOOL_NAMES = new Set([
  'run_command',
  'bash',
  'execute_command',
  'ops_bash',
  'sh',
  'shell',
  'invoke_subagent',
  'run_workflow',
  'swarm',
  'swarm_wait',
])

export interface PendingScheduleSignal {
  readonly stepKey: string
  readonly delayMs: number
  readonly durationSeconds: number
  readonly prompt: string
  readonly timerCondition: string
  readonly cronExpression?: string
}

export interface PendingBackgroundToolSignal {
  readonly stepKey: string
  readonly toolName: string
  readonly taskId?: string
  readonly summary: string
  /** True when the tool call completed synchronously after handing work off to a background task/daemon. */
  readonly detached?: boolean
}

export interface PendingCronScheduleSignal {
  readonly stepKey: string
  readonly cronExpression: string
  readonly prompt: string
  readonly isDaemon: boolean
  readonly taskId?: string
}

export interface ExtractedBackgroundSignals {
  readonly schedules: readonly PendingScheduleSignal[]
  readonly backgroundTools: readonly PendingBackgroundToolSignal[]
  readonly recurringCrons: readonly PendingCronScheduleSignal[]
  readonly killedTaskIds: readonly string[]
  readonly ignoredRecurringCron: boolean
}

export interface WakeNoticeItem {
  readonly kind: 'schedule' | 'task-log' | 'message' | 'subagent' | 'acp'
  readonly label: string
  readonly detail: string
  readonly sender?: string
  readonly logPath?: string
}

function numArg(input: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const raw = input[k]
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw
    if (typeof raw === 'string' && raw.trim() !== '') {
      const n = Number(raw.trim())
      if (Number.isFinite(n)) return n
    }
  }
  return undefined
}

function clipText(text: string, maxChars: number): string {
  const flat = text.replace(/\r/g, '').replace(/\s+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  return flat.slice(0, Math.max(0, maxChars - 1)) + '…'
}

/** ACP statuses that mean the tool call has not reached a terminal state yet. */
const ACP_LIVE_STATUSES = new Set(['pending', 'in_progress', 'running', 'active'])

/**
 * True when a tool call had not finished when the turn ended — the signal that
 * it was handed off to the background. `RUNNING` is what the CLI transport
 * reports; ACP never says RUNNING (it only knows pending / in_progress /
 * completed), so a live ACP status counts as well. A call that already received
 * a terminal update is never treated as background, however live it looked
 * earlier in the same turn.
 */
function isStillLive(state: string | undefined, rawStatus: string | undefined): boolean {
  // Compare case-insensitively: the recorder maps CLI statuses to upper case
  // (RUNNING / DONE) while callers and fixtures sometimes hand over the raw
  // lower-case vocabulary. Both spellings mean the same thing.
  const mapped = (state ?? '').toLowerCase()
  if (mapped === 'done' || mapped === 'error' || mapped === 'canceled' || mapped === 'cancelled') return false
  if (mapped === 'running' || mapped === 'active' || mapped === 'pending' || mapped === 'in_progress') return true
  const status = (rawStatus ?? '').toLowerCase()
  if (status !== '' && ACP_LIVE_STATUSES.has(status)) return true
  return ACP_LIVE_STATUSES.has(mapped)
}

function boolArg(input: Record<string, unknown>, ...keys: string[]): boolean {
  for (const k of keys) {
    const raw = input[k]
    if (raw === true) return true
    if (typeof raw === 'string' && raw.trim().toLowerCase() === 'true') return true
  }
  return false
}

function isFailedState(state: string | undefined, rawStatus: string | undefined): boolean {
  const mapped = (state ?? '').toLowerCase()
  const raw = (rawStatus ?? '').toLowerCase()
  return (
    mapped === 'error' || mapped === 'failed' || mapped === 'canceled' || mapped === 'cancelled' ||
    raw === 'error' || raw === 'failed' || raw === 'canceled' || raw === 'cancelled'
  )
}

const TASK_FINISHED_RE = /(?:finished with (?:result|status)|exited with code \d+|\[exit code \d+\])/i

function normalizeTaskToken(raw: string): string {
  const m = /\b(task-\d+)\b/i.exec(raw)
  return m?.[1]?.toLowerCase() ?? raw.trim().toLowerCase()
}

function isDetachedBackgroundCall(
  name: string,
  input: Record<string, unknown>,
  output: string,
  conversationId?: string,
): boolean {
  if (BACKGROUND_TOOL_NAMES.has(name) && parseBackgroundHandoff(output, conversationId) !== null) return true
  if (name === 'swarm_wait') return true
  if (name === 'swarm' && (pick(input, 'action', 'Action') ?? '').toLowerCase() === 'add') return true
  if (BACKGROUND_TOOL_NAMES.has(name) && boolArg(input, 'IsDaemon', 'is_daemon', 'run_in_background', 'background')) {
    return true
  }
  return false
}

/** Cheap pre-filter: could this call plausibly start a background job? */
function hasBackgroundTaskHint(
  input: Record<string, unknown>,
  ev: Extract<AgyEvent, { kind: 'step' }>,
  conversationId?: string,
): boolean {
  if (typeof input.bgTaskId === 'string') return true
  if (boolArg(input, 'IsDaemon', 'is_daemon', 'run_in_background', 'background')) return true
  const text = typeof ev.tool?.output === 'string' ? ev.tool.output : ev.text
  if (!isStillLive(ev.state, ev.rawStatus)) {
    return parseBackgroundHandoff(text, conversationId) !== null
  }
  if (parseBackgroundHandoff(text, conversationId) !== null || /\b(task-\d+)\b/i.test(text)) return true
  try {
    return /\b(task-\d+)\b/i.test(JSON.stringify(input))
  } catch {
    return false
  }
}

/** True when a user message was injected by dsh-agy-link's own background wake watcher. */
export function isBackgroundWakeupNotice(msg: Message | undefined): boolean {
  if (!msg || msg.role !== 'user') return false
  return isAgyLinkNoticeSource((msg as unknown as { source?: { kind?: unknown; form?: unknown } }).source)
}

type RecordedToolCall = {
  index: number
  toolName: string
  name: string
  input: Record<string, unknown>
  event: Extract<AgyEvent, { kind: 'step' }>
}

function recordScheduleEvent(
  ev: Extract<AgyEvent, { kind: 'step' }>,
  i: number,
  evTs: number,
  input: Record<string, unknown>,
  scheduleCandidates: Array<{ index: number; ts: number; item: PendingScheduleSignal }>,
  cronCandidates: Map<string, { index: number; item: PendingCronScheduleSignal }>,
): boolean {
  const cron = pick(input, 'CronExpression', 'cron_expression')
  const duration = numArg(input, 'DurationSeconds', 'duration_seconds')
  const prompt = pick(input, 'Prompt', 'prompt') ?? 'Check scheduled task progress and continue.'
  const cond = pick(input, 'TimerCondition', 'timer_condition') ?? 'never'
  const isDaemon = boolArg(input, 'IsDaemon', 'is_daemon')
  const output = typeof ev.tool?.output === 'string' ? ev.tool.output : ev.text
  if (cron && (!duration || duration <= 0)) {
    if (isFailedState(ev.state, ev.rawStatus)) cronCandidates.delete(ev.stepKey)
    else {
      const prev = cronCandidates.get(ev.stepKey)
      const taskId = /\b(task-\d+)\b/i.exec(output)?.[1] ?? prev?.item.taskId
      cronCandidates.set(ev.stepKey, { index: prev?.index ?? i, item: { stepKey: ev.stepKey, cronExpression: cron, prompt: clipText(prompt, 500), isDaemon, ...(taskId ? { taskId } : {}) } })
    }
    return true
  }
  if (isFailedState(ev.state, ev.rawStatus)) {
    for (let k = scheduleCandidates.length - 1; k >= 0; k--) {
      if (scheduleCandidates[k]?.item.stepKey === ev.stepKey) scheduleCandidates.splice(k, 1)
    }
  } else if (duration !== undefined && duration > 0) {
    const entry = { index: i, ts: evTs, item: { stepKey: ev.stepKey, delayMs: Math.max(500, Math.min(MAX_SCHEDULE_DELAY_MS, Math.round(duration * 1000))), durationSeconds: duration, prompt: clipText(prompt, 500), timerCondition: cond, ...(cron ? { cronExpression: cron } : {}) } }
    const existingIdx = scheduleCandidates.findIndex((c) => c.item.stepKey === ev.stepKey)
    if (existingIdx >= 0) scheduleCandidates[existingIdx] = entry
    else scheduleCandidates.push(entry)
  }
  return false
}

function resolvePendingBackgroundTools(
  toolCalls: Map<string, RecordedToolCall>,
  finishedInTurn: (taskId: string, afterIndex: number) => boolean,
  resolved: ResolvedBackgroundWork | undefined,
  conversationId: string | undefined,
): PendingBackgroundToolSignal[] {
  const out: PendingBackgroundToolSignal[] = []
  for (const call of toolCalls.values()) {
    if (isFailedState(call.event.state, call.event.rawStatus)) continue
    const output = typeof call.event.tool?.output === 'string' ? call.event.tool.output : call.event.text
    const stillLive = isStillLive(call.event.state, call.event.rawStatus)
    const detached = !stillLive && isDetachedBackgroundCall(call.name, call.input, output, conversationId)
    if (!stillLive && !detached) continue
    const handoff = parseBackgroundHandoff(output, conversationId)
    const fallbackTaskMatch = stillLive || boolArg(call.input, 'IsDaemon', 'is_daemon', 'run_in_background', 'background')
      ? (/\b(task-\d+)\b/i.exec(output) ?? /\b(task-\d+)\b/i.exec(JSON.stringify(call.input)))
      : undefined
    const swarmWorker = call.name === 'swarm' && (pick(call.input, 'action', 'Action') ?? '').toLowerCase() === 'add' ? pick(call.input, 'name', 'Name') : undefined
    const taskId = handoff?.taskToken ?? fallbackTaskMatch?.[1] ?? (typeof call.input.bgTaskId === 'string' ? call.input.bgTaskId : swarmWorker ? `swarm:${swarmWorker.trim().toLowerCase()}` : undefined)
    if (!BACKGROUND_TOOL_NAMES.has(call.name) && taskId === undefined && !detached) continue
    if (taskId !== undefined && finishedInTurn(taskId, call.index)) continue
    if (call.name === 'swarm_wait' && resolved?.swarms?.has('swarm_wait')) continue
    if (taskId !== undefined && taskId.toLowerCase().startsWith('swarm:') && resolved?.swarms?.has(taskId.toLowerCase())) continue
    if (call.name === 'invoke_subagent' && resolved?.subagents) {
      const m = /["']?conversation(?:Id|_id)["']?\s*[:=]\s*["']([A-Za-z0-9_-]{4,64})["']/i.exec(output) ?? /\bconversationId:\s*([A-Za-z0-9_-]{4,64})/i.exec(output)
      if (m?.[1] && resolved.subagents.has(m[1])) continue
    }
    const cmd = pick(call.input, 'CommandLine', 'command_line', 'command', 'cmd', 'Role', 'role', 'Description', 'description')
    out.push({ stepKey: call.event.stepKey, toolName: call.toolName, ...(taskId ? { taskId } : {}), ...(detached ? { detached: true } : {}), summary: cmd ? clipText(cmd, 120) : (taskId ?? call.toolName) })
  }
  return out
}

export function extractAttemptBackgroundSignals(
  rec: ReadableRecordingLike,
  now = Date.now(),
  resolved?: ResolvedBackgroundWork,
  conversationId?: string,
): ExtractedBackgroundSignals {
  const schedules: PendingScheduleSignal[] = []
  const recurringCrons: PendingCronScheduleSignal[] = []
  const killedAt = new Map<string, number>()
  const scheduleCandidates: Array<{ index: number; ts: number; item: PendingScheduleSignal }> = []
  const cronCandidates = new Map<string, { index: number; item: PendingCronScheduleSignal }>()
  const toolCalls = new Map<string, RecordedToolCall>()
  let ignoredRecurringCron = false
  for (let i = 0; i < rec.length; i++) {
    const ev = rec.eventAt(i)
    if (!ev || ev.kind !== 'step' || ev.stepKind !== 'tool' || !ev.tool) continue
    const unwrapped = unwrapMcpTool(ev.tool.name, ev.tool.args)
    const name = unwrapped.tool.toLowerCase()
    const input = unwrapped.input
    if (name === 'manage_task') {
      const taskId = pick(input, 'TaskId', 'task_id')
      if ((pick(input, 'Action', 'action') ?? '').toLowerCase() === 'kill' && taskId && !isFailedState(ev.state, ev.rawStatus)) killedAt.set(normalizeTaskToken(taskId), i)
      continue
    }
    if (name === 'swarm' && (pick(input, 'action', 'Action') ?? '').toLowerCase() === 'kill') {
      const workerName = pick(input, 'name', 'Name')
      if (workerName && !isFailedState(ev.state, ev.rawStatus)) {
        const lower = normalizeTaskToken(workerName)
        if (lower !== '') { killedAt.set(lower, i); if (!lower.startsWith('swarm:')) killedAt.set(`swarm:${lower}`, i) }
      }
      continue
    }
    if (isScheduleToolName(name)) {
      if (recordScheduleEvent(ev, i, rec.eventTimestampAt?.(i) ?? now, input, scheduleCandidates, cronCandidates)) ignoredRecurringCron = true
      continue
    }
    if (BACKGROUND_TOOL_NAMES.has(name) || hasBackgroundTaskHint(input, ev, conversationId)) {
      toolCalls.set(ev.stepKey, { index: toolCalls.get(ev.stepKey)?.index ?? i, toolName: unwrapped.tool, name, input, event: ev })
    }
  }
  const finishedInTurn = (taskId: string, afterIndex: number): boolean => {
    const token = normalizeTaskToken(taskId)
    if (resolved?.tasks?.has(token)) return true
    const killIdx = killedAt.get(token)
    if (killIdx !== undefined && killIdx > afterIndex) return true
    for (let j = afterIndex + 1; j < rec.length; j++) {
      const later = rec.eventAt(j)
      if (!later || later.kind !== 'step') continue
      const text = typeof later.tool?.output === 'string' ? later.tool.output : later.text
      if (text !== '' && text.toLowerCase().includes(token) && TASK_FINISHED_RE.test(text)) return true
    }
    return false
  }
  for (const cand of cronCandidates.values()) if (!cand.item.taskId || !finishedInTurn(cand.item.taskId, cand.index)) recurringCrons.push(cand.item)
  const backgroundTools = resolvePendingBackgroundTools(toolCalls, finishedInTurn, resolved, conversationId)
  for (const cand of scheduleCandidates) {
    if (resolved?.schedules?.has(cand.item.stepKey)) continue
    const elapsed = Math.max(0, now - cand.ts)
    let sawLater = false
    for (let j = cand.index + 1; j < rec.length; j++) {
      const later = rec.eventAt(j)
      if (!later || later.kind !== 'step') continue
      if (later.stepKind === 'tool' && !isScheduleToolName(later.tool?.name)) { sawLater = true; break }
      if (later.stepKind === 'subagent' && later.text.includes('[后台通知') && later.text.toLowerCase().includes(cand.item.stepKey.toLowerCase())) { sawLater = true; break }
    }
    if (sawLater && elapsed >= cand.item.delayMs) continue
    schedules.push({ ...cand.item, delayMs: Math.max(500, cand.item.delayMs - elapsed) })
  }
  return { schedules, backgroundTools, recurringCrons, killedTaskIds: Array.from(killedAt.keys()), ignoredRecurringCron }
}

export function matchesTimerCondition(condition: string, sender: string | undefined): boolean {
  const cond = condition.trim()
  if (cond === '' || cond.toLowerCase() === 'never') return false
  if (cond.toLowerCase() === 'any') return true
  if (!sender) return false
  const normSender = sender.trim().toLowerCase()
  if (normSender === '') return false
  const normCond = cond.toLowerCase()
  return (
    normSender === normCond ||
    normSender.endsWith('/' + normCond) ||
    normCond.endsWith('/' + normSender) ||
    normSender.includes(normCond)
  )
}

export function buildWakeupMessageText(items: readonly WakeNoticeItem[]): { summary: string; text: string } {
  const first = items[0]
  const summary =
    items.length === 1 && first
      ? clipText(`${first.label}: ${first.detail}`, 115)
      : clipText(`${items.length} background task updates (${first?.label ?? 'agy'})`, 115)

  const lines = [
    '[Background Task Wakeup · dsh-agy-link]',
    'One or more background activities or scheduled timers for this Antigravity session triggered after the previous turn ended:',
    '',
  ]
  for (const item of items) {
    lines.push(`- [${item.kind}] ${item.label}: ${item.detail}`)
    if (item.logPath) {
      lines.push(`  Log: ${item.logPath}`)
    }
  }
  lines.push(
    '',
    'Please inspect the updated state/output, execute any follow-up action requested by the scheduled task or finished job, and report the result concisely. Do not claim completion if the task is still incomplete or failed.',
  )
  return { summary, text: lines.join('\n') }
}