// Shared anchored background-handoff parser and transcript command matching helpers.

export interface ParsedBackgroundHandoff {
  readonly taskToken: string
  readonly conversationId?: string
}

const LEADING_CREATED_AT_RE = /^Created At:\s*\S+/i
const NON_HANDOFF_ENVELOPE_RE = /^(?:Completed At:|(?:The\s+)?command exited with code\b|Duration:|The tool's output was truncated\b|Showing lines\s+\d+)/i
const ANCHORED_HANDOFF_RE =
  /^(?:(?:tool|command)\s+(?:is\s+)?)?running as a background task(?:\s+with\s+task\s+id\s*:\s*([^\s"'`<>)]+)|\s*\(([^)\s]+)\))/i
const ANCHORED_PREFIXLESS_HANDOFF_RE = /^background task with task id\s*:\s*([^\s"'`<>)]+)/i
const TASK_TOKEN_EXACT_RE = /^(task-\d+)$/i
const TASK_DESCRIPTION_RE =
  /^Task Description:\s*([\s\S]*?)(?:\r?\n(?:Task logs are available at:|Log output:|YOU MUST TAKE ONE OF)|$)/im

/** Collapse newlines and runs of whitespace into single spaces for command comparisons. */
export function normalizeCommandText(raw: string): string {
  return raw.replace(/\r/g, '').replace(/\s+/g, ' ').trim()
}

/** Unwrap a single JSON-quoted string stored in agy's transcript.jsonl tool_calls.args. */
export function unwrapTranscriptArgString(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed === 'string') return parsed.trim()
    } catch {
      return trimmed
    }
  }
  return trimmed
}

/** Extract and normalize the `Task Description:` command from a transcript GENERIC entry. */
export function extractTaskDescription(content: string): string {
  const m = TASK_DESCRIPTION_RE.exec(content)
  return m?.[1] ? normalizeCommandText(m[1]) : ''
}

/** True when two normalized command strings match exactly or share a >=24-char prefix (for truncated logs). */
export function commandsMatch(a: string, b: string): boolean {
  if (a === '' || b === '') return false
  return a === b || (b.length >= 24 && a.startsWith(b)) || (a.length >= 24 && b.startsWith(a))
}

/** True when a transcript task description matches any recorded daemon command. */
export function matchesDaemonCommand(taskDesc: string, daemonCommands: ReadonlySet<string>): boolean {
  if (taskDesc === '') return false
  for (const dc of daemonCommands) {
    if (commandsMatch(taskDesc, dc)) return true
  }
  return false
}

/**
 * Parse a real background-task handoff envelope from tool output or a transcript
 * GENERIC entry. Only inspects the leading envelope (allowing one `Created At:`
 * line), rejects completed/truncated tool envelopes, and optionally validates
 * that `<convId>/task-N` matches `expectedSid`.
 */
export function parseBackgroundHandoff(output: string, expectedSid?: string): ParsedBackgroundHandoff | null {
  if (!output || typeof output !== 'string') return null

  const lines = output.split(/\r?\n/)
  let sawCreatedAt = false
  let firstSubstantive = ''

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === '') continue
    if (!sawCreatedAt && LEADING_CREATED_AT_RE.test(line)) {
      sawCreatedAt = true
      continue
    }
    if (NON_HANDOFF_ENVELOPE_RE.test(line)) return null
    firstSubstantive = line
    break
  }

  if (firstSubstantive === '') return null

  const match =
    ANCHORED_HANDOFF_RE.exec(firstSubstantive) ??
    ANCHORED_PREFIXLESS_HANDOFF_RE.exec(firstSubstantive)
  if (!match) return null

  const rawId = (match[1] ?? match[2] ?? '').replace(/[.,;:]+$/, '')
  if (rawId === '') return null

  const slashIdx = rawId.lastIndexOf('/')
  if (slashIdx >= 0) {
    const convId = rawId.slice(0, slashIdx)
    const leaf = rawId.slice(slashIdx + 1)
    const leafMatch = TASK_TOKEN_EXACT_RE.exec(leaf)
    if (!leafMatch?.[1]) return null
    if (expectedSid !== undefined && expectedSid !== '' && convId !== '' && convId !== expectedSid) {
      return null
    }
    return {
      taskToken: leafMatch[1].toLowerCase(),
      ...(convId !== '' ? { conversationId: convId } : {}),
    }
  }

  const exactMatch = TASK_TOKEN_EXACT_RE.exec(rawId)
  if (!exactMatch?.[1]) return null
  return { taskToken: exactMatch[1].toLowerCase() }
}
