// Pure prompt builder & thread-reuse policy for native Gemini App conversations.
// Fuses Antigravity OAuth's lossless hybrid delivery (turn-boundary archive
// spill + dual count/surface watermarks + interrupted boundary) with Gemini App
// native direct chat (follow-ups send current user turn only, zero DSH system
// prompt dumps, zero `.gemini-handoff/` files).
import { isPeerNotice, peerNoticeText, type SourceLike } from './source-kinds.ts'

export interface NativePromptMessage {
  readonly role?: string
  readonly content?: unknown
  readonly source?: SourceLike
}

export interface NativePromptOptions {
  /** Reuse the active Gemini App thread on the same account (send current user turn only). */
  readonly isFollowUp: boolean
  /** True when the previous turn on this thread was stopped/aborted mid-flight. */
  readonly previousInterrupted?: boolean
  /** Maximum character budget for the inline prompt sent into Gemini's composer. */
  readonly maxChars?: number
  /** Per-turn character cap for inline older history entries. */
  readonly maxTurnChars?: number
}

export interface SessionThreadState {
  readonly accountId: string
  readonly threadTitle?: string
  /** Normalized prefix of the thread's first user message to disambiguate duplicate sidebar titles. */
  readonly firstUserHint?: string
  /** DSH message count at last completed turn (watermark #1). */
  readonly syncedMessageCount: number
  /** Total visible text chars across all messages at last completed turn (watermark #2, catches in-place compaction/edits). */
  readonly lastSurfaceChars?: number
  /** True when the last turn on this thread was cut short (Stop/abort). */
  readonly interrupted?: boolean
  readonly updatedAt: number
}

export interface HybridNativePromptResult {
  /** Text written straight into Gemini App's composer. */
  readonly inlinePrompt: string
  /** Older turns spilled at turn boundaries when history exceeded `maxChars` (to store in `~/.dsh/agy-link/context-transfer/`). */
  readonly archiveMarkdown?: string
  /** Number of older turns moved into `archiveMarkdown`. */
  readonly archivedTurnCount: number
}

export const DEFAULT_NATIVE_PROMPT_MAX_CHARS = 24_000
export const DEFAULT_HISTORY_TURN_MAX_CHARS = 3_000
const ARCHIVE_HEADER_RESERVE = 240
const INTERRUPTED_FOLLOWUP_NOTE = '（上一轮已中断，请忽略未完成部分，直接处理下面的新消息）\n\n'

/** Extract visible text and attachment paths from a DSH message content value. */
export function extractGeminiMessageParts(content: unknown): { text: string; attachments: string[] } {
  if (typeof content === 'string') return { text: content.trim(), attachments: [] }
  if (!Array.isArray(content)) return { text: '', attachments: [] }
  const textParts: string[] = []
  const attachments: string[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const b = raw as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      textParts.push(b.text.trim())
      continue
    }
    const att = b.attachment && typeof b.attachment === 'object' ? (b.attachment as Record<string, unknown>) : b
    const path = typeof att.path === 'string' ? att.path.trim() : ''
    const name = typeof att.name === 'string' ? att.name.trim() : ''
    if (path) attachments.push(name ? `${name} (${path})` : path)
  }
  return { text: textParts.join('\n').trim(), attachments }
}

/** Total non-system visible text character count (dual watermark #2, mirrors OAuth SessionBinding). */
export function computeMessageSurfaceChars(messages: readonly NativePromptMessage[]): number {
  let total = 0
  for (const msg of messages) {
    if (!msg || msg.role === 'system') continue
    const { text, attachments } = extractGeminiMessageParts(msg.content)
    total += text.length
    for (const a of attachments) total += a.length
  }
  return total
}

/** Normalized fingerprint of the first user turn to disambiguate identical Gemini sidebar titles. */
export function computeFirstUserHint(messages: readonly NativePromptMessage[]): string | undefined {
  for (const msg of messages) {
    if (!msg || msg.role !== 'user') continue
    const { text } = extractGeminiMessageParts(msg.content)
    const norm = text.replace(/\s+/g, ' ').trim()
    if (norm) return norm.slice(0, 48)
  }
  return undefined
}

/**
 * Decide whether an existing Gemini App conversation can be reused safely:
 * - Same account id (switching accounts always transfers context)
 * - Strictly growing message count (rewinds/retries start clean)
 * - Non-shrinking surface chars when recorded (catches in-place compaction/pruning!)
 */
export function canReuseSessionThread(
  prev: SessionThreadState | undefined,
  accountId: string,
  messageCount: number,
  surfaceChars?: number,
): boolean {
  if (!prev) return false
  if (prev.accountId !== accountId) return false
  if (prev.syncedMessageCount <= 0) return false
  if (messageCount <= prev.syncedMessageCount) return false
  if (
    typeof prev.lastSurfaceChars === 'number'
    && typeof surfaceChars === 'number'
    && surfaceChars < prev.lastSurfaceChars
  ) {
    return false
  }
  return true
}

function formatAttachments(attachments: readonly string[]): string {
  if (attachments.length === 0) return ''
  return `\n[附件]\n${attachments.map((a) => `- ${a}`).join('\n')}`
}

function roleLabel(role: string): string {
  if (role === 'peer') return '其他会话的代理'
  return role === 'assistant' ? '助手' : role === 'tool' ? '工具' : '用户'
}

function truncateMiddle(text: string, limit: number): string {
  if (text.length <= limit) return text
  const keep = Math.max(80, limit - 24)
  return `${text.slice(0, keep)}\n…[已截断]`
}

function collectTurns(messages: readonly NativePromptMessage[]): Array<{ role: string; text: string; attachments: string[] }> {
  const turns: Array<{ role: string; text: string; attachments: string[] }> = []
  for (const msg of messages) {
    if (!msg || msg.role === 'system') continue
    const { text, attachments } = extractGeminiMessageParts(msg.content)
    if (!text && attachments.length === 0) continue
    if (isPeerNotice(msg)) turns.push({ role: 'peer', text: peerNoticeText(msg.source, text), attachments })
    else turns.push({ role: msg.role ?? 'user', text, attachments })
  }
  return turns
}

/**
 * Split native conversation history using OAuth's lossless hybrid policy:
 * - Follow-up on same account/thread: current user turn only (plus interrupted boundary if needed).
 * - Fits in `maxChars`: verbatim inline history + current user message (zero archive file!).
 * - Exceeds `maxChars`: splits cleanly at turn boundaries so older overflow becomes
 *   `archiveMarkdown` (for `~/.dsh/agy-link/context-transfer/`) while newest turns stay inline verbatim.
 */
export function buildHybridNativePrompt(
  messages: readonly NativePromptMessage[],
  opts: NativePromptOptions,
): HybridNativePromptResult {
  const maxChars = Math.max(500, opts.maxChars ?? DEFAULT_NATIVE_PROMPT_MAX_CHARS)
  const maxTurnChars = Math.max(200, opts.maxTurnChars ?? DEFAULT_HISTORY_TURN_MAX_CHARS)
  const turns = collectTurns(messages)
  if (turns.length === 0) return { inlinePrompt: '', archivedTurnCount: 0 }

  const lastTurn = turns[turns.length - 1]!
  const currentBody = `${lastTurn.text}${formatAttachments(lastTurn.attachments)}`.trim()
  if (opts.isFollowUp || turns.length === 1) {
    const prefix = opts.isFollowUp && opts.previousInterrupted ? INTERRUPTED_FOLLOWUP_NOTE : ''
    const combined = `${prefix}${currentBody}`
    return {
      inlinePrompt: combined.length > maxChars
        ? `${combined.slice(0, maxChars - 16)}\n…[内容过长已截断]`
        : combined,
      archivedTurnCount: 0,
    }
  }

  const peer = lastTurn.role === 'peer'
  const header = peer ? '以下是当前会话的历史上下文和代理来信：' : '以下是当前会话的历史上下文，请在此基础上继续回答最后的用户消息：'
  const currentSection = `【${peer ? '当前代理来信' : '当前用户消息'}】\n${currentBody}`
  const priorTurns = turns.slice(0, -1)

  const fullEntries = priorTurns.map((t) => `${roleLabel(t.role)}：${`${t.text}${formatAttachments(t.attachments)}`.trim()}`)
  const inlineFull = [header, fullEntries.join('\n\n'), currentSection].join('\n\n')
  if (inlineFull.length <= maxChars) {
    return { inlinePrompt: inlineFull, archivedTurnCount: 0 }
  }

  // Overflow: split cleanly at turn boundaries (matching OAuth deliverContext).
  const tailBudget = Math.max(0, maxChars - header.length - currentSection.length - ARCHIVE_HEADER_RESERVE)
  const keptReversed: string[] = []
  let used = 0
  let splitIdx = priorTurns.length
  for (let i = priorTurns.length - 1; i >= 0; i--) {
    const t = priorTurns[i]!
    const label = roleLabel(t.role)
    const rawBody = `${t.text}${formatAttachments(t.attachments)}`.trim()
    const body = truncateMiddle(rawBody, maxTurnChars)
    const entry = `${label}：${body}`
    const cost = entry.length + 2
    if (used + cost > tailBudget) {
      if (keptReversed.length === 0 && tailBudget >= 120) {
        keptReversed.push(`${label}：${truncateMiddle(rawBody, Math.max(80, tailBudget - label.length - 4))}`)
        splitIdx = i
      } else {
        splitIdx = i + 1
      }
      break
    }
    keptReversed.push(entry)
    used += cost
    splitIdx = i
  }

  const archiveTurns = priorTurns.slice(0, splitIdx)
  const archiveMarkdown = archiveTurns.length > 0
    ? [
        '# Earlier Conversation Context (Read-Only Reference)',
        '',
        ...archiveTurns.map((t) => `## ${roleLabel(t.role)}\n\n${`${t.text}${formatAttachments(t.attachments)}`.trim()}`),
      ].join('\n\n')
    : undefined

  keptReversed.reverse()
  const parts: string[] = [header]
  if (archiveTurns.length > 0) parts.push('（更早的历史对话已按回合完整归档，需要细节时再查阅）')
  if (keptReversed.length > 0) parts.push(keptReversed.join('\n\n'))
  parts.push(currentSection)
  return {
    inlinePrompt: parts.join('\n\n'),
    ...(archiveMarkdown ? { archiveMarkdown } : {}),
    archivedTurnCount: archiveTurns.length,
  }
}

/** Insert a read-only archive file reference into an overflow prompt produced by `buildHybridNativePrompt`. */
export function attachArchivePointer(inlinePrompt: string, archivePath: string): string {
  const clean = archivePath.replace(/\\/g, '/')
  const marker = '（更早的历史对话已按回合完整归档，需要细节时再查阅）'
  const replacement = `（更早的历史对话已完整归档于只读文件 \`${clean}\`，需要细节时可按需读取）`
  if (inlinePrompt.includes(marker)) {
    return inlinePrompt.replace(marker, replacement)
  }
  return `${replacement}\n\n${inlinePrompt}`
}

/** Convenience wrapper returning only the inline prompt string (used when no archive file is written). */
export function buildNativeGeminiPrompt(
  messages: readonly NativePromptMessage[],
  opts: NativePromptOptions,
): string {
  return buildHybridNativePrompt(messages, opts).inlinePrompt
}
