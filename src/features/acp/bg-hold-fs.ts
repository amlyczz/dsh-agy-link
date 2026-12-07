// Filesystem & argument parsing helpers for ACP in-turn async hold tracking.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AgyEvent } from '../../common/types.ts'
import { pick } from '../../provider/mirror/args.ts'
import { taskIdFromMessage } from '../background/brain-poll.ts'
import { readTranscriptDelta, type TranscriptCursor } from '../subagent/transcript-cursor.ts'

export const BACKGROUND_HANDOFF_RE = /running as a background task|background task with task id:/i
export const TERMINAL_TASK_LOG_RE = /(?:The command exited with code \d+|Command exited with code \d+|\[exit code \d+\]|\[command timed out)/i
export const SERVER_RESTART_RE = /stopped due to server restart/i

export function isDaemonInput(input: Record<string, unknown>): boolean {
  for (const k of ['IsDaemon', 'is_daemon']) {
    const v = input[k]
    if (v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true')) return true
  }
  return false
}

export function hasCronInput(input: Record<string, unknown>): boolean {
  for (const k of ['CronExpression', 'cron_expression']) {
    const v = input[k]
    if (typeof v === 'string' && v.trim() !== '') return true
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
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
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
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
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
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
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
    } catch { /* ignore */ }
  }
  return out
}

export interface TranscriptStepEntry {
  type: string
  status: string
  content: string
  toolCallsCount: number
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
    const toolCallsCount = Array.isArray(o.tool_calls) ? o.tool_calls.length : 0
    out.push({ type, status, content, toolCallsCount })
  }
  return out
}
