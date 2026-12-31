// Filesystem & argument parsing helpers for ACP in-turn async hold tracking.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AgyEvent } from '../../common/types.ts'
import { pick } from '../../provider/mirror/args.ts'
import { taskIdFromMessage } from '../background/brain-poll.ts'
import {
  commandsMatch,
  extractTaskDescription,
  matchesDaemonCommand,
  normalizeCommandText,
  parseBackgroundHandoff,
  unwrapTranscriptArgString,
} from '../background/handoff-parse.ts'
import { readTranscriptDelta, type TranscriptCursor } from '../subagent/transcript-cursor.ts'
import { matchesTimerCondition } from '../background/schedule-parse.ts'
import { isScheduleToolName } from './turn.ts'

export {
  commandsMatch,
  extractTaskDescription,
  matchesDaemonCommand,
  normalizeCommandText,
  parseBackgroundHandoff,
  unwrapTranscriptArgString,
}

export const TERMINAL_TASK_LOG_RE = /(?:The command exited with code \d+|Command exited with code \d+|\[exit code \d+\]|\[command timed out)/i
export const SERVER_RESTART_RE = /stopped due to server restart/i
export const TASK_COMPLETION_CONTENT_RE = /\b(?:finished|completed|exited|failed|canceled|cancelled|timed out)\b/i
const TASK_STILL_RUNNING_RE = /\b(?:Background command is still running|Notification timeout reached)\b/i

/** True for `NotificationTimeoutSeconds` progress heartbeats (task is still running, not finished). */
export function isStillRunningHeartbeat(content: string): boolean {
  if (/Task id\s+"[^"]*?task-\d+"\s+finished/i.test(content)) return false
  return TASK_STILL_RUNNING_RE.test(content)
}

export function isDaemonInput(input: Record<string, unknown>): boolean {
  for (const k of ['IsDaemon', 'is_daemon']) {
    const v = input[k]
    if (v === true || unwrapTranscriptArgString(v).toLowerCase() === 'true') return true
  }
  return false
}

export function hasCronInput(input: Record<string, unknown>): boolean {
  for (const k of ['CronExpression', 'cron_expression']) {
    if (unwrapTranscriptArgString(input[k]) !== '') return true
  }
  return false
}

export function isFailedToolEvent(ev: Extract<AgyEvent, { kind: 'step' }>): boolean {
  const s = (ev.state ?? '').toUpperCase()
  const r = (ev.rawStatus ?? '').toLowerCase()
  return s === 'ERROR' || s === 'CANCELED' || s === 'CANCELLED' || r === 'failed' || r === 'error' || r === 'cancelled' || r === 'canceled'
}

export function extractTaskToken(text: string): string | undefined {
  const m = /\b(task-\d+)\b/i.exec(text)
  return m?.[1]?.toLowerCase()
}

export function extractSubagentIdFromText(text: string): string | undefined {
  const m =
    /["']?conversation(?:Id|_id)["']?\s*[:=]\s*["']([A-Za-z0-9_-]{4,64})["']/i.exec(text) ??
    /\bconversationId:\s*([A-Za-z0-9_-]{4,64})/i.exec(text)
  return m?.[1]
}

export function stringListArg(input: Record<string, unknown>, ...keys: string[]): string[] {
  for (const k of keys) {
    const v = input[k]
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())
    if (typeof v === 'string' && v.trim() !== '') return [v.trim()]
  }
  return []
}

export function swarmSpawnedNames(input: Record<string, unknown>, fallback: string): string[] {
  const base = pick(input, 'name', 'Name')?.trim() || ''
  if (base === '') return [fallback]
  const rawN = input.n ?? input.N
  const n = typeof rawN === 'number' && Number.isFinite(rawN) ? Math.floor(rawN) : 0
  const tasks = Array.isArray(input.tasks) ? input.tasks : undefined
  const count = tasks && tasks.length > 0 ? tasks.length : n > 1 ? n : 0
  if (count > 0) {
    const out: string[] = []
    for (let i = 1; i <= count; i++) out.push(`${base}-${i}`)
    return out
  }
  return [base]
}

function safeCloseFd(fd: number): boolean {
  try { closeSync(fd); return true } catch { return false }
}

export function readTaskTail(filePath: string): string {
  let fd: number | null = null
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size === 0) return ''
    const len = Math.min(st.size, 8192)
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(len)
    const read = readSync(fd, buf, 0, len, Math.max(0, st.size - len))
    const raw = buf.subarray(0, read).toString('utf8')
    return raw.length <= 4096 ? raw : raw.slice(-4096)
  } catch {
    return ''
  } finally {
    if (fd !== null) safeCloseFd(fd)
  }
}

export function readSubagentDescriptorStates(brainDir: string): Map<string, string> {
  const out = new Map<string, string>()
  const dir = join(brainDir, '.system_generated', 'subagents')
  if (!existsSync(dir)) return out
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue
      try {
        const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { conversationId?: unknown; state?: unknown }
        const id = typeof parsed?.conversationId === 'string' && parsed.conversationId !== ''
          ? parsed.conversationId
          : file.slice(0, -5)
        const state = typeof parsed?.state === 'string' ? parsed.state.trim() : ''
        out.set(id, state)
      } catch { continue }
    }
  } catch { return out }
  return out
}

export function baselineDiskMessages(brainDir: string, seen: Set<string>): void {
  const msgBase = join(brainDir, '.system_generated', 'messages')
  for (const dir of [msgBase, join(msgBase, 'undelivered')]) {
    if (!existsSync(dir)) continue
    try {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.json')) continue
        seen.add(file.slice(0, -5))
        try {
          const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { id?: unknown }
          if (typeof parsed?.id === 'string' && parsed.id.trim() !== '') seen.add(parsed.id.trim())
        } catch { continue }
      }
    } catch { continue }
  }
}

export interface UnseenBrainMessage {
  sender?: string
  content: string
  taskFromMsg?: string
}

export function readUnseenBrainMessages(brainDir: string, seen: Set<string>): UnseenBrainMessage[] {
  const out: UnseenBrainMessage[] = []
  const msgBase = join(brainDir, '.system_generated', 'messages')
  for (const dir of [msgBase, join(msgBase, 'undelivered')]) {
    if (!existsSync(dir)) continue
    try {
      for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
        const stem = file.slice(0, -5)
        if (seen.has(stem)) continue
        let parsed: { id?: unknown; sender?: unknown; content?: unknown } | undefined
        try {
          parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { id?: unknown; sender?: unknown; content?: unknown }
        } catch {
          continue
        }
        const msgId = typeof parsed?.id === 'string' ? parsed.id.trim() : ''
        if (msgId !== '' && seen.has(msgId)) {
          seen.add(stem)
          continue
        }
        seen.add(stem)
        if (msgId !== '') seen.add(msgId)
        const sender = typeof parsed?.sender === 'string' ? parsed.sender.trim() : undefined
        const content = typeof parsed?.content === 'string' ? parsed.content : ''
        if (!sender && content.trim() === '') continue
        const taskFromMsg = taskIdFromMessage(parsed)?.toLowerCase()
        out.push({
          ...(sender !== undefined ? { sender } : {}),
          content,
          ...(taskFromMsg !== undefined ? { taskFromMsg } : {}),
        })
      }
    } catch { continue }
  }
  return out
}

export interface TranscriptToolCallMeta {
  readonly name: string
  readonly isDaemon: boolean
  readonly isCron: boolean
  readonly isSchedule: boolean
  readonly durationSeconds: number
  readonly timerCondition: string
  readonly command: string
}

export interface TranscriptStepEntry {
  type: string
  status: string
  content: string
  createdAtMs?: number
  toolCallsCount: number
  toolCalls: TranscriptToolCallMeta[]
}

export interface TranscriptScheduleMeta {
  readonly prompt: string
  readonly durationSeconds: number
  readonly condition: string
  readonly nonHold: boolean
  readonly createdAtMs?: number
}

export interface PendingScheduleEntry {
  stepKey: string
  taskToken?: string
  prompt?: string
  deadlineMs: number
  condition: string
  transcriptCreatedAtMs?: number
}

export type ClassifiedTranscriptTask =
  | { kind: 'daemon'; token: string }
  | { kind: 'schedule'; token: string; durationMs: number; condition: string; prompt: string; createdAtMs?: number }
  | { kind: 'task'; token: string }

const DURATION_UNITS_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }
const DURATION_FULL_RE = /^(?:\d+(?:\.\d+)?\s*(?:ms|s|m|h|d))(?:\s*\d+(?:\.\d+)?\s*(?:ms|s|m|h|d))*$/i
const DURATION_PART_RE = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gi
const TIMER_DESC_RE = /^Timer:\s*([^,\n]+?)(?:,\s*Prompt:\s*([\s\S]*))?$/i
const CRON_DESC_RE = /^Cron:\s*([^,\n]+?)(?:,\s*Prompt:\s*([\s\S]*))?$/i
const CREATED_AT_LINE_RE = /^\s*Created At:\s*(\S+)/i

/** Parse Go/agy timer duration strings (e.g. `1m 10s`, `2m`, `500ms`, `1d 2h`) into positive ms. */
export function parseTimerDurationMs(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '' || !DURATION_FULL_RE.test(trimmed)) return null
  DURATION_PART_RE.lastIndex = 0
  let totalMs = 0
  let m: RegExpExecArray | null
  while ((m = DURATION_PART_RE.exec(trimmed)) !== null) {
    const num = Number(m[1])
    const mult = DURATION_UNITS_MS[(m[2] ?? '').toLowerCase()]
    if (!Number.isFinite(num) || mult === undefined) return null
    totalMs += num * mult
  }
  return Number.isFinite(totalMs) && totalMs > 0 ? Math.round(totalMs) : null
}

/** Parse agy's `Timer: ...` or `Cron: ...` transcript `Task Description:` lines. */
export function parseScheduleTaskDescription(
  taskDesc: string,
): { kind: 'timer' | 'cron'; durationMs?: number; prompt: string } | null {
  const trimmed = taskDesc.trim()
  if (trimmed === '') return null
  const timerMatch = TIMER_DESC_RE.exec(trimmed)
  if (timerMatch?.[1]) {
    const durationMs = parseTimerDurationMs(timerMatch[1])
    return durationMs === null ? null : { kind: 'timer', durationMs, prompt: normalizeCommandText(timerMatch[2] ?? '') }
  }
  const cronMatch = CRON_DESC_RE.exec(trimmed)
  return cronMatch ? { kind: 'cron', prompt: normalizeCommandText(cronMatch[2] ?? '') } : null
}

/** Parse transcript `created_at` or a leading `Created At:` line into epoch ms. */
export function parseTranscriptTimestampMs(raw: unknown, content: string): number | undefined {
  if (typeof raw === 'string' && raw.trim() !== '') {
    const ms = Date.parse(raw.trim())
    if (Number.isFinite(ms)) return ms
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  const lineMatch = CREATED_AT_LINE_RE.exec(content)
  if (lineMatch?.[1]) {
    const ms = Date.parse(lineMatch[1])
    if (Number.isFinite(ms)) return ms
  }
  return undefined
}

/** Parse `DurationSeconds` / `duration_seconds` from raw or JSON-quoted transcript args. */
export function parseTranscriptDurationSeconds(args: Record<string, unknown>): number {
  for (const k of ['DurationSeconds', 'duration_seconds']) {
    const raw = args[k]
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
    const s = unwrapTranscriptArgString(raw)
    if (s !== '') {
      const n = Number(s)
      if (Number.isFinite(n) && n > 0) return n
    }
  }
  return 0
}

export function readTranscriptEntries(brainDir: string, cursor: TranscriptCursor): TranscriptStepEntry[] {
  const logPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
  const out: TranscriptStepEntry[] = []
  for (const line of readTranscriptDelta(logPath, cursor)) {
    let o: Record<string, unknown>
    try {
      o = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const type = typeof o.type === 'string' ? o.type.toUpperCase() : ''
    const status = typeof o.status === 'string' ? o.status.toUpperCase() : ''
    const content = typeof o.content === 'string' ? o.content : ''
    const createdAtMs = parseTranscriptTimestampMs(o.created_at, content)
    const rawToolCalls = Array.isArray(o.tool_calls) ? o.tool_calls : []
    const toolCalls: TranscriptToolCallMeta[] = []
    for (const rawTc of rawToolCalls) {
      if (!rawTc || typeof rawTc !== 'object') continue
      const tc = rawTc as { name?: unknown; args?: unknown }
      const name = typeof tc.name === 'string' ? tc.name.trim().toLowerCase() : ''
      const args = tc.args && typeof tc.args === 'object' ? (tc.args as Record<string, unknown>) : {}
      const timerCondition = unwrapTranscriptArgString(args.TimerCondition ?? args.timer_condition ?? '') || 'never'
      const command = normalizeCommandText(unwrapTranscriptArgString(args.CommandLine ?? args.command_line ?? args.command ?? args.cmd ?? args.Prompt ?? args.prompt ?? ''))
      toolCalls.push({ name, isDaemon: isDaemonInput(args), isCron: hasCronInput(args), isSchedule: isScheduleToolName(name), durationSeconds: parseTranscriptDurationSeconds(args), timerCondition, command })
    }
    out.push({ type, status, content, ...(createdAtMs !== undefined ? { createdAtMs } : {}), toolCallsCount: rawToolCalls.length, toolCalls })
  }
  return out
}

/** Update recorded daemon commands & schedule metadata from a transcript PLANNER_RESPONSE. */
export function updateDaemonCommandsFromPlanner(
  toolCalls: readonly TranscriptToolCallMeta[],
  daemonCommands: Set<string>,
  scheduleReleaseArmed: boolean,
  cmdTools: ReadonlySet<string>,
  transcriptSchedules?: TranscriptScheduleMeta[],
  createdAtMs?: number,
): boolean | null {
  const bgCalls = toolCalls.filter((tc) => cmdTools.has(tc.name) || tc.isSchedule)
  if (bgCalls.length === 0) return null
  let allNonHold = true
  for (const tc of bgCalls) {
    if (tc.isSchedule && transcriptSchedules !== undefined) {
      transcriptSchedules.push({
        prompt: tc.command,
        durationSeconds: tc.durationSeconds,
        condition: tc.timerCondition,
        nonHold: tc.isDaemon || tc.isCron || scheduleReleaseArmed || tc.durationSeconds <= 0,
        ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      })
    }
    const nonHold = tc.isDaemon || (tc.isSchedule && (tc.isCron || scheduleReleaseArmed))
    if (nonHold) {
      if (tc.command !== '') daemonCommands.add(tc.command)
    } else {
      allNonHold = false
      if (tc.command !== '') daemonCommands.delete(tc.command)
    }
  }
  return allNonHold
}

function consumeCronScheduleMeta(transcriptSchedules: TranscriptScheduleMeta[], prompt: string): void {
  let idx = prompt !== ''
    ? transcriptSchedules.findIndex(
        (s) => (s.durationSeconds <= 0 || s.nonHold) && s.prompt !== '' && commandsMatch(prompt, s.prompt),
      )
    : -1
  if (idx < 0) idx = transcriptSchedules.findIndex((s) => s.durationSeconds <= 0 || s.nonHold)
  if (idx >= 0) transcriptSchedules.splice(idx, 1)
}

function consumeTimerScheduleMeta(
  transcriptSchedules: TranscriptScheduleMeta[],
  durationMs: number,
  prompt: string,
): TranscriptScheduleMeta | undefined {
  let idx = prompt !== ''
    ? transcriptSchedules.findIndex((s) => s.prompt !== '' && commandsMatch(prompt, s.prompt))
    : -1
  if (idx < 0) {
    idx = transcriptSchedules.findIndex(
      (s) => s.durationSeconds > 0 && Math.round(s.durationSeconds * 1000) === durationMs,
    )
  }
  if (idx < 0) {
    const timerIndices: number[] = []
    for (let i = 0; i < transcriptSchedules.length; i++) {
      if (transcriptSchedules[i]!.durationSeconds > 0) timerIndices.push(i)
    }
    if (timerIndices.length === 1) idx = timerIndices[0]!
  }
  return idx >= 0 ? transcriptSchedules.splice(idx, 1)[0] : undefined
}

function makeClassifiedSchedule(
  token: string,
  durationMs: number,
  condition: string,
  prompt: string,
  createdAtMs: number | undefined,
): ClassifiedTranscriptTask {
  return {
    kind: 'schedule',
    token,
    durationMs,
    condition,
    prompt,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
  }
}

/** Classify a `GENERIC / RUNNING` transcript row as daemon, one-shot schedule, or pending command task. */
export function classifyTranscriptRunningTask(
  content: string,
  sid: string,
  daemonTasks: ReadonlySet<string>,
  daemonCommands: ReadonlySet<string>,
  lastPlannerAllBgNonHold: boolean,
  openAsyncTools: Map<string, string>,
  transcriptSchedules: TranscriptScheduleMeta[] = [],
  scheduleReleaseArmed = false,
  entryCreatedAtMs?: number,
): ClassifiedTranscriptTask | null {
  const handoff = parseBackgroundHandoff(content, sid)
  if (handoff === null) return null
  const taskDesc = extractTaskDescription(content)
  if (taskDesc !== '') {
    for (const [stepKey, openCmd] of [...openAsyncTools.entries()]) {
      if (commandsMatch(taskDesc, openCmd)) openAsyncTools.delete(stepKey)
    }
  }
  if (daemonTasks.has(handoff.taskToken)) return { kind: 'daemon', token: handoff.taskToken }

  const createdAtMs = entryCreatedAtMs ?? parseTranscriptTimestampMs(undefined, content)
  const schedDesc = parseScheduleTaskDescription(taskDesc)
  if (schedDesc?.kind === 'cron') {
    consumeCronScheduleMeta(transcriptSchedules, schedDesc.prompt)
    return { kind: 'daemon', token: handoff.taskToken }
  }
  if (schedDesc?.kind === 'timer' && schedDesc.durationMs !== undefined) {
    const matched = consumeTimerScheduleMeta(transcriptSchedules, schedDesc.durationMs, schedDesc.prompt)
    if (matched?.nonHold || scheduleReleaseArmed) return { kind: 'daemon', token: handoff.taskToken }
    return makeClassifiedSchedule(handoff.taskToken, schedDesc.durationMs, matched?.condition ?? 'never', schedDesc.prompt || matched?.prompt || '', createdAtMs ?? matched?.createdAtMs)
  }
  if (schedDesc === null && taskDesc !== '') {
    const idx = transcriptSchedules.findIndex((s) => s.prompt !== '' && commandsMatch(taskDesc, s.prompt))
    if (idx >= 0) {
      const matched = transcriptSchedules.splice(idx, 1)[0]!
      if (matched.nonHold || scheduleReleaseArmed || matched.durationSeconds <= 0) return { kind: 'daemon', token: handoff.taskToken }
      return makeClassifiedSchedule(handoff.taskToken, Math.round(matched.durationSeconds * 1000), matched.condition, matched.prompt, createdAtMs ?? matched.createdAtMs)
    }
  }

  const isDaemon = matchesDaemonCommand(taskDesc, daemonCommands) || lastPlannerAllBgNonHold
  return isDaemon ? { kind: 'daemon', token: handoff.taskToken } : { kind: 'task', token: handoff.taskToken }
}

/** Resolve and delete any pending schedule bound to `taskToken`. */
export function resolveScheduleByToken(
  pendingSchedules: Map<string, PendingScheduleEntry>,
  resolvedSchedules: Set<string>,
  resolvedScheduleTokens: Set<string>,
  taskToken: string,
): boolean {
  resolvedScheduleTokens.add(taskToken)
  let matched = false
  for (const [k, s] of [...pendingSchedules.entries()]) {
    if (k === taskToken || s.taskToken === taskToken) {
      pendingSchedules.delete(k)
      resolvedSchedules.add(s.stepKey)
      matched = true
    }
  }
  return matched
}

/** Cancel every pending schedule whose `TimerCondition` matches `senderOrId` (respecting same-clock order). */
export function cancelMatchingSchedules(
  pendingSchedules: Map<string, PendingScheduleEntry>,
  resolvedSchedules: Set<string>,
  resolvedScheduleTokens: Set<string>,
  pendingTasks: Set<string>,
  senderOrId: string | undefined,
  eventTimeMs?: number,
): number {
  let cancelled = 0
  for (const [k, s] of [...pendingSchedules.entries()]) {
    if (!matchesTimerCondition(s.condition, senderOrId)) continue
    if (eventTimeMs !== undefined && s.transcriptCreatedAtMs !== undefined && eventTimeMs < s.transcriptCreatedAtMs - 1_000) {
      continue
    }
    pendingSchedules.delete(k)
    resolvedSchedules.add(s.stepKey)
    if (s.taskToken) {
      resolvedScheduleTokens.add(s.taskToken)
      pendingTasks.delete(s.taskToken)
    } else if (/^task-\d+$/i.test(k)) {
      resolvedScheduleTokens.add(k)
      pendingTasks.delete(k)
    }
    cancelled += 1
  }
  return cancelled
}

function findMatchingScheduleEntry(
  pendingSchedules: Map<string, PendingScheduleEntry>,
  item: Extract<ClassifiedTranscriptTask, { kind: 'schedule' }>,
  expectedDeadline: number,
): [string, PendingScheduleEntry] | undefined {
  const entries = [...pendingSchedules.entries()]
  return (
    entries.find(([k, s]) => k === item.token || s.taskToken === item.token) ??
    (item.prompt !== '' ? entries.find(([, s]) => !s.taskToken && s.prompt && commandsMatch(item.prompt, s.prompt)) : undefined) ??
    entries.find(([, s]) => !s.taskToken && s.condition === item.condition && Math.abs(s.deadlineMs - expectedDeadline) <= 60_000) ??
    (item.prompt === '' && entries.filter(([, s]) => !s.taskToken).length === 1 ? entries.find(([, s]) => !s.taskToken) : undefined)
  )
}

/** Link a transcript-discovered schedule task onto an existing ACP schedule entry or register a bounded schedule. */
export function reconcileTranscriptSchedule(
  item: Extract<ClassifiedTranscriptTask, { kind: 'schedule' }>,
  state: {
    pendingSchedules: Map<string, PendingScheduleEntry>
    resolvedSchedules: Set<string>
    resolvedScheduleTokens: Set<string>
    daemonTasks: ReadonlySet<string>
    killedTasks: ReadonlySet<string>
    completedTasks: ReadonlySet<string>
    nowMs: number
  },
): void {
  const expectedDeadline = (item.createdAtMs ?? state.nowMs) + item.durationMs
  const matched = findMatchingScheduleEntry(state.pendingSchedules, item, expectedDeadline)
  if (state.daemonTasks.has(item.token) || state.killedTasks.has(item.token) || state.completedTasks.has(item.token) || state.resolvedScheduleTokens.has(item.token)) {
    if (matched) {
      state.pendingSchedules.delete(matched[0])
      state.resolvedSchedules.add(matched[1].stepKey)
    }
    state.resolvedScheduleTokens.add(item.token)
    return
  }
  if (matched) {
    const existing = matched[1]
    existing.taskToken = item.token
    if (item.createdAtMs !== undefined) existing.transcriptCreatedAtMs = item.createdAtMs
    if (existing.condition === 'never' && item.condition !== 'never') existing.condition = item.condition
    if (!existing.prompt && item.prompt !== '') existing.prompt = item.prompt
    return
  }
  state.pendingSchedules.set(item.token, {
    stepKey: item.token,
    taskToken: item.token,
    ...(item.prompt !== '' ? { prompt: item.prompt } : {}),
    deadlineMs: expectedDeadline,
    condition: item.condition,
    ...(item.createdAtMs !== undefined ? { transcriptCreatedAtMs: item.createdAtMs } : {}),
  })
}

/** Expire every pending schedule whose deadline has elapsed at `nowMs`. */
export function expirePendingSchedules(
  pendingSchedules: Map<string, PendingScheduleEntry>,
  resolvedSchedules: Set<string>,
  resolvedScheduleTokens: Set<string>,
  nowMs: number,
): number {
  let expired = 0
  for (const [k, s] of [...pendingSchedules.entries()]) {
    if (nowMs >= s.deadlineMs) {
      pendingSchedules.delete(k)
      resolvedSchedules.add(s.stepKey)
      if (s.taskToken) resolvedScheduleTokens.add(s.taskToken)
      else if (/^task-\d+$/i.test(k)) resolvedScheduleTokens.add(k)
      expired += 1
    }
  }
  return expired
}

/** True when a lagged pre-hold PLANNER_RESPONSE text matches what already streamed before hold entered. */
export function matchesPreHoldResponse(content: string, preHoldTextNorm: string): boolean {
  const norm = normalizeCommandText(content)
  if (norm === '') return preHoldTextNorm === ''
  return preHoldTextNorm === norm || preHoldTextNorm.endsWith(norm) || preHoldTextNorm.includes(norm)
}
