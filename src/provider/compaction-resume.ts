// Warm-cache compaction resume gate & prompt builder.
//
// When DSH triggers `purpose: 'compaction'` shortly after a chat turn on the
// same account, model, and effort, resuming the existing agy conversation in
// read-only plan mode lets the summarizer read the warm prompt-cache prefix
// (~90%+ cache hit) instead of paying a full cold prefill of a re-packed
// digest. When the conversation has been idle past Gemini's implicit cache TTL
// (3 min — see `.spec/cache-and-usage.md` cold-step measurements), or when any
// alignment/safety precondition fails, callers fall back to the standalone
// neutral-workspace compaction path (8:2 elided digest, cheaper when cold).
import type { Message } from '@deepseek-ai/dsh-llm'
import { resolveModelSlug } from '../domain/models/parse.ts'
import { stripNulBytes } from '../runtime/agy/process.ts'
import type { SessionBinding } from '../common/session-binding.ts'
import type { ActiveRunView } from './prompt-binding.ts'
import { compactionSurface } from './prompt-binding.ts'
import {
  AGY_PROMPT_SAFE_BYTES,
  defuseQuotedSlashCommands,
  isForeignAssistant,
  isSyntheticHarnessMessage,
  textOf,
  trimToUtf8Bytes,
  utf8Bytes,
} from './prompt-text.ts'

/**
 * Maximum idle age (ms) of the main session binding for warm compaction resume.
 * Based on `.spec/cache-and-usage.md` (52,992 measured PLANNER_RESPONSE steps):
 * <1m cold rate 1.2%, 1-3m 18.7%, 3-5m jumps to 45.5%, 10-30m 89.5%.
 * Beyond 3m, resuming risks paying a full uncached prefill of the whole native
 * history instead of the smaller 8:2 standalone digest.
 */
export const COMPACTION_RESUME_MAX_IDLE_MS = 180_000

/**
 * Minimum measured context size (`binding.lastInputTokens`) required before
 * warm compaction resume is worthwhile. A standalone neutral-workspace call
 * already pays ~12k-19k tokens of fixed system overhead (`.spec/cache-and-usage.md`);
 * below 25k tokens, preserving a higher reasoning effort (medium/high/xhigh)
 * on the summary output costs more in thinking tokens/latency than the cold
 * prefill it saves.
 */
export const COMPACTION_RESUME_MIN_INPUT_TOKENS = 25_000

const RESUME_COMPACTION_HEADER =
  'You are performing an automated context compaction of THIS conversation.\n' +
  'CRITICAL: Do NOT execute any user requests, commands, or code. Do NOT call any tools, inspect files, or run commands.\n' +
  'Output ONLY the requested markdown summary text directly.\n\n'

const RESUME_COMPACTION_FOOTER =
  '\n\nCRITICAL: Output ONLY the markdown summary text directly. Do NOT call any tools or execute any commands.'

const RESUME_FOOTER_MARGIN_BYTES = 128

export interface CompactionResumeInput {
  isCompaction: boolean
  sessionKey: string
  sessionAccountKey: string
  activeModel: string
  messages: readonly Message[]
  freshConversation?: boolean
  store: { get(key: string): SessionBinding | undefined }
  getActiveRun: (sessionKey: string) => ActiveRunView | undefined
  /** Override clock for deterministic tests. */
  now?: number
  /** Override idle ceiling for tests; defaults to `COMPACTION_RESUME_MAX_IDLE_MS`. */
  maxIdleMs?: number
  /** Override minimum input-token threshold for tests; defaults to `COMPACTION_RESUME_MIN_INPUT_TOKENS`. */
  minInputTokens?: number
}

export interface CompactionResumePlan {
  binding: SessionBinding
  effort: string
  cwd: string
}

function hasTrailingToolCall(msg: Message): boolean {
  const content = (msg as { content?: unknown }).content
  if (!Array.isArray(content)) return false
  return content.some((part) => {
    if (!part || typeof part !== 'object') return false
    const t = (part as { type?: unknown }).type
    return t === 'tool-call' || t === 'tool_use'
  })
}

function historyAlignsWithBinding(messages: readonly Message[], binding: SessionBinding): boolean {
  if (messages.length < 2) return false
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user' || stripNulBytes(textOf(last)).trim() === '') return false

  const history = messages.slice(0, -1)
  if (binding.lastMessageCount <= 0) return false
  // Allow at most ±2 messages of framing/system-message variance. A partial
  // prefix compaction (DSH keeping recent turns out of the summary) drops
  // history.length well below lastMessageCount; extra trailing turns mean
  // the agy conversation is behind DSH.
  if (Math.abs(history.length - binding.lastMessageCount) > 2) return false

  // Any foreign-provider assistant turn means the native agy conversation does
  // not hold that turn's full context.
  if (history.some((m) => isForeignAssistant(m))) return false

  // Compaction artifact identity must match the binding's watermark so we never
  // resume a pre-compaction agy conversation against post-compaction history.
  const surface = compactionSurface(history)
  if (surface.key !== binding.lastCompactionKey) return false

  // The last substantive message in history must be a settled turn (not an
  // assistant message with an unresolved tool call).
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!
    if (m.role === 'system' || isSyntheticHarnessMessage(m)) continue
    if (m.role === 'assistant' && hasTrailingToolCall(m)) return false
    break
  }
  return true
}

/**
 * Decide whether a `purpose: 'compaction'` request may safely reuse the
 * session's existing warm agy conversation (read-only, without mutating the
 * persisted SessionBinding). Returns `null` whenever any precondition fails so
 * the caller runs the standalone neutral-workspace compaction path.
 */
export function resolveCompactionResume(input: CompactionResumeInput): CompactionResumePlan | null {
  if (!input.isCompaction || input.freshConversation === true) return null
  if (input.sessionKey === '') return null

  const activeRun = input.getActiveRun(input.sessionKey)
  if (activeRun !== undefined && !activeRun.isSettled) return null

  const binding =
    (input.sessionAccountKey !== '' ? input.store.get(input.sessionAccountKey) : undefined) ??
    input.store.get(input.sessionKey)
  if (binding === undefined || !binding.conversationId || binding.interrupted === true) return null

  const now = input.now ?? Date.now()
  const maxIdleMs = input.maxIdleMs ?? COMPACTION_RESUME_MAX_IDLE_MS
  if (!(binding.updatedAt > 0) || now < binding.updatedAt || now - binding.updatedAt > maxIdleMs) {
    return null
  }

  const minInputTokens = input.minInputTokens ?? COMPACTION_RESUME_MIN_INPUT_TOKENS
  if (!(typeof binding.lastInputTokens === 'number' && binding.lastInputTokens >= minInputTokens)) {
    return null
  }

  // Model must match: switching models inside a resumed conversation busts the
  // cache and pays a full cold prefill of the native history.
  if (!binding.model || resolveModelSlug(binding.model) !== resolveModelSlug(input.activeModel)) {
    return null
  }

  // Effort must be known and preserved: switching thought_level on Gemini 4
  // (e.g. medium -> low) zeros cache_read_tokens on the same conversation.
  const effort = typeof binding.effort === 'string' ? binding.effort.trim() : ''
  if (effort === '') return null

  const cwd = typeof binding.cwd === 'string' ? binding.cwd.trim() : ''
  if (cwd === '') return null

  if (!historyAlignsWithBinding(input.messages, binding)) return null

  return { binding, effort, cwd }
}

/**
 * Build the incremental compaction prompt for a resumed conversation: sends
 * only DSH's compaction instruction wrapped in strict no-tool directives.
 */
export function buildResumedCompactionPrompt(
  messages: readonly Message[],
  maxBytes: number = AGY_PROMPT_SAFE_BYTES,
): string {
  const last = messages[messages.length - 1]
  const raw = last ? stripNulBytes(textOf(last)).trim() : ''
  const instruction = defuseQuotedSlashCommands(raw)
  const fixedBytes = utf8Bytes(RESUME_COMPACTION_HEADER) + utf8Bytes(RESUME_COMPACTION_FOOTER) + RESUME_FOOTER_MARGIN_BYTES
  const bodyBudget = Math.max(0, maxBytes - fixedBytes)
  const body = trimToUtf8Bytes(instruction, bodyBudget)
  return RESUME_COMPACTION_HEADER + body + RESUME_COMPACTION_FOOTER
}
