// Pure ACP (Agent Client Protocol) JSON-RPC types and wire-to-AgyEvent mapping,
// verified against `agy acp` (1.5.12).
import type { AgyEvent, PermissionMode, RawUsage } from '../../common/types.ts'
import { appendCapped } from '../../common/stream-cap.ts'

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: number
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: number
  result?: Record<string, unknown>
  error?: { code: number; message: string; data?: unknown }
}

export interface AcpStreamState {
  textSeq: number
  thoughtSeq: number
  accumulatedText: string
  accumulatedTextTruncated?: boolean
  /**
   * Usage sample attached to streamed steps. agy 1.5.x's `usage_update` only
   * carries { used, size } — a context-window occupancy figure, NOT a usage
   * sample — so this stays empty until an update reports real token counts
   * (output / cache read / cache write). See issue #158: writing `used` into
   * `input_tokens` made the run's final usage `{inputTokens: used,
   * outputTokens: 0}`, which zeroed the cache-hit rate and the token speed and
   * inflated the uncached input count.
   */
  lastUsage: RawUsage
  /**
   * Latest context-window occupancy from `usage_update`. Diagnostic only: it
   * never reaches DSH's token meter, because "context used" is not "tokens
   * billed this call" (issue #158).   */
  lastContextUsed: number
  toolArgsByCallId: Map<string, { name: string; args: unknown }>
  dshApprovalRejections: Set<string>
}

export function appendAcpText(state: AcpStreamState, text: string): void {
  const next = appendCapped(state.accumulatedText, text, state.accumulatedTextTruncated)
  state.accumulatedText = next.text
  if (next.truncated) state.accumulatedTextTruncated = true
}

export function resetAcpText(state: AcpStreamState): void {
  state.accumulatedText = ''
  state.accumulatedTextTruncated = false
}

export function createAcpStreamState(): AcpStreamState {
  return {
    textSeq: 0,
    thoughtSeq: 0,
    accumulatedText: '',
    lastUsage: {},
    lastContextUsed: 0,
    toolArgsByCallId: new Map(),
    dshApprovalRejections: new Set(),
  }
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** ACP tool statuses that end a tool's lifecycle (anything else is still live). */
const ACP_TERMINAL_STATUSES = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled'])

/**
 * True when an ACP tool status is terminal. agy 1.5.x only ever reports
 * `in_progress`, `pending` (transient) and `completed`; `failed`/`cancelled`
 * are accepted defensively. An absent status is NOT terminal — the first
 * `tool_call` for a background command carries no status at all.
 */
export function isAcpTerminalStatus(rawStatus: string | undefined): boolean {
  if (rawStatus === undefined || rawStatus === '') return false
  return ACP_TERMINAL_STATUSES.has(rawStatus)
}

/** Character budget for one ACP tool-content block rendered into text. */
const ACP_CONTENT_MAX_CHARS = 20_000

function clipContent(text: string): string {
  const trimmed = text.replace(/\s+$/, '')
  return trimmed.length > ACP_CONTENT_MAX_CHARS ? trimmed.slice(0, ACP_CONTENT_MAX_CHARS) + '\n…' : trimmed
}

/** Render one ACP `tool_call.content` entry (text/diff/terminal/resource_link). */
function renderAcpContentBlock(item: unknown): string {
  const it = asObj(item)
  if (!it) return typeof item === 'string' ? item : ''
  const type = typeof it.type === 'string' ? it.type : ''
  // `{type:'content', content:{type:'text', text}}` — the shape agy uses for
  // tool output blocks. Unwrap before dispatching on the inner type.
  if (type === 'content') {
    const inner = asObj(it.content)
    if (inner) return renderAcpContentBlock(inner)
  }
  if (type === 'text' && typeof it.text === 'string') return it.text
  if (type === 'diff') {
    // ACP diff blocks carry the whole edit. A unified-ish rendering keeps it
    // readable for both the card and the model without inventing line numbers.
    const path = typeof it.path === 'string' ? it.path : ''
    const oldText = typeof it.oldText === 'string' ? it.oldText : ''
    const newText = typeof it.newText === 'string' ? it.newText : ''
    const lines: string[] = [path === '' ? '--- diff ---' : '--- ' + path + ' ---']
    if (oldText !== '') lines.push(...oldText.split('\n').map((l) => '-' + l))
    if (newText !== '') lines.push(...newText.split('\n').map((l) => '+' + l))
    return lines.join('\n')
  }
  if (type === 'terminal') {
    const output = typeof it.output === 'string' ? it.output : ''
    const exit = num(it.exitCode)
    const head = exit !== undefined && exit !== 0 ? `[exit code ${exit}]\n` : ''
    return head + output
  }
  if (type === 'resource_link' || type === 'resource') {
    const name = typeof it.name === 'string' ? it.name : (typeof it.title === 'string' ? it.title : '')
    const uri = typeof it.uri === 'string' ? it.uri : ''
    return '[' + (name === '' ? 'resource' : name) + ']' + (uri === '' ? '' : ' ' + uri)
  }
  if (type === 'image') return '[image]'
  // Unknown (or untyped) block: keep any text it carries rather than dropping
  // it. agy has shipped `{content:{text}}` without a `type` marker.
  const nested = asObj(it.content)
  if (nested !== null && typeof nested.text === 'string') return nested.text
  if (typeof it.text === 'string') return it.text
  return ''
}

export function extractAcpToolOutput(update: Record<string, unknown>): string | undefined {
  const rawOutput = update.rawOutput
  if (typeof rawOutput === 'string') return rawOutput
  const ro = asObj(rawOutput)
  if (ro) {
    if (typeof ro.output === 'string') return ro.output
    if (typeof ro.text === 'string') return ro.text
    if (typeof ro.result === 'string') return ro.result
  }
  const content = update.content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const item of content) {
      const rendered = renderAcpContentBlock(item)
      if (rendered !== '') parts.push(clipContent(rendered))
    }
    if (parts.length > 0) return parts.join('\n')
  }
  if (ro) {
    try {
      return JSON.stringify(ro)
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractAcpToolError(update: Record<string, unknown>, status: string): string | undefined {
  const ro = asObj(update.rawOutput)
  if (typeof ro?.error === 'string' && ro.error !== '') return ro.error
  const errObj = asObj(ro?.error)
  if (typeof errObj?.message === 'string' && errObj.message !== '') return errObj.message
  if (status === 'failed') return extractAcpToolOutput(update) || 'tool execution failed'
  if (status === 'cancelled' || status === 'canceled') return 'tool execution canceled'
  return undefined
}

export interface AvailableCommand {
  name: string
  description: string
  inputHint?: string
}

export function extractAvailableCommands(update: Record<string, unknown>): AvailableCommand[] | null {
  if (update.sessionUpdate !== 'available_commands_update') return null
  const raw = update.availableCommands
  if (!Array.isArray(raw)) return null
  const out: AvailableCommand[] = []
  for (const item of raw) {
    const o = asObj(item)
    const name = typeof o?.name === 'string' ? o.name.trim() : ''
    if (name === '') continue
    const description = typeof o?.description === 'string' ? o.description.trim() : ''
    const input = asObj(o?.input)
    const inputHint = typeof input?.hint === 'string' && input.hint.trim() !== '' ? input.hint.trim() : undefined
    out.push({ name, description, ...(inputHint !== undefined ? { inputHint } : {}) })
  }
  return out
}

/** Map one `session/update` payload onto normalized `AgyEvent`s. */
export function acpUpdateToAgyEvents(
  sessionId: string,
  update: Record<string, unknown>,
  state: AcpStreamState,
): AgyEvent[] {
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
  if (kind === 'agent_message_chunk') {
    const content = asObj(update.content)
    if (content?.type === 'text' && typeof content.text === 'string' && content.text !== '') {
      appendAcpText(state, content.text)
      // Only attach usage when it carries real per-call metrics (output or cache
      // tokens), never a bare `{ input_tokens: used }` snapshot from usage_update
      // which would clobber PromptResponse.usage (#158).
      const hasRealMetrics =
        state.lastUsage.output_tokens !== undefined ||
        state.lastUsage.cache_read_tokens !== undefined ||
        state.lastUsage.thinking_tokens !== undefined
      const usage = hasRealMetrics ? { ...state.lastUsage } : undefined
      return [{
        kind: 'step',
        stepKey: `acp-text-${state.textSeq}`,
        stepKind: 'text',
        fragment: true,
        text: content.text,
        conversationId: sessionId,
        ...(usage ? { usage } : {}),
      }]
    }
    return []
  }
  if (kind === 'agent_thought_chunk') {
    const content = asObj(update.content)
    if (content?.type === 'text' && typeof content.text === 'string' && content.text !== '') {
      return [{
        kind: 'step',
        stepKey: `acp-thought-${state.thoughtSeq}`,
        stepKind: 'thinking',
        fragment: true,
        text: content.text,
        conversationId: sessionId,
      }]
    }
    return []
  }
  if (kind === 'usage_update') {
    // agy 1.5.x sends { used, size } only: the context window occupancy at the
    // end of the internal call. It carries NO output/cache breakdown, so it is
    // recorded as a diagnostic figure and never promoted to a usage sample —
    // doing that overwrote the real `PromptResponse.usage` with
    // {inputTokens: used, outputTokens: 0} (issue #158: 0% cache hit, 0 tok/s,
    // inflated uncached input).
    const used = num(update.used)
    if (used !== undefined) state.lastContextUsed = used
    // Only populate state.lastUsage when the update actually includes detailed
    // token breakdowns; agy 1.5.x only sends `{ used, size }` here (#158).
    const detailed = acpUsageToRawUsage(update)
    // A cache-read or output count, when a future agy version does send one,
    // still counts as a real sample. Both spellings are accepted.
    const cachedRead = num(update.cachedReadTokens) ?? num(update.cache_read_tokens)
    if (cachedRead !== undefined && detailed.cache_read_tokens === undefined) {
      detailed.cache_read_tokens = cachedRead
    }
    const outputTokens = num(update.outputTokens) ?? num(update.output_tokens)
    if (outputTokens !== undefined && detailed.output_tokens === undefined) {
      detailed.output_tokens = outputTokens
    }
    if (
      detailed.output_tokens !== undefined ||
      detailed.cache_read_tokens !== undefined ||
      detailed.cache_write_tokens !== undefined ||
      detailed.thinking_tokens !== undefined
    ) {
      state.lastUsage = { ...state.lastUsage, ...detailed }
    }    return []
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const callId = typeof update.toolCallId === 'string' && update.toolCallId !== '' ? update.toolCallId : `acp-tc-${Date.now()}`
    const prev = state.toolArgsByCallId.get(callId)
    const name = typeof update.name === 'string' && update.name !== ''
      ? update.name
      : (prev?.name ?? (typeof update.title === 'string' ? update.title : 'tool'))
    const args = update.rawInput ?? update.args ?? prev?.args ?? {}
    state.toolArgsByCallId.set(callId, { name, args })
    const rawStatus = typeof update.status === 'string' ? update.status.toLowerCase() : ''
    let stepState = 'ACTIVE'
    if (rawStatus === 'completed') stepState = 'DONE'
    else if (rawStatus === 'failed' || rawStatus === 'error') stepState = 'ERROR'
    else if (rawStatus === 'cancelled' || rawStatus === 'canceled') stepState = 'CANCELED'
    if (stepState !== 'ACTIVE') {
      state.textSeq++
      state.thoughtSeq++
    }
    const output = stepState !== 'ACTIVE' ? extractAcpToolOutput(update) : undefined
    let error = stepState === 'ERROR' || stepState === 'CANCELED' ? extractAcpToolError(update, rawStatus) : undefined
    if (stepState !== 'ACTIVE' && state.dshApprovalRejections.delete(callId) && stepState !== 'DONE') {
      const reason = 'DSH approval rejected this call. The `never` session policy rejects all approval requests. Use an approval-enabled session preset if you want to review future requests.'
      error = error ? `${reason}\n\n${error}` : reason
    }
    return [{
      kind: 'step',
      stepKey: callId,
      stepKind: 'tool',
      state: stepState,
      ...(rawStatus !== '' ? { rawStatus } : {}),
      text: output ?? '',
      conversationId: sessionId,
      tool: {
        name,
        args,
        ...(output !== undefined ? { output } : {}),
        ...(error !== undefined ? { error } : {}),
      },
      raw: update,
    }]
  }
  return []
}

export function acpUsageToRawUsage(u: unknown): RawUsage {
  const o = asObj(u)
  if (!o) return {}
  const out: RawUsage = {}
  const inT = num(o.inputTokens) ?? num(o.input_tokens)
  const outT = num(o.outputTokens) ?? num(o.output_tokens)
  const cr = num(o.cachedReadTokens) ?? num(o.cache_read_tokens)
  const cw = num(o.cachedWriteTokens) ?? num(o.cache_write_tokens)
  const th = num(o.thoughtTokens) ?? num(o.thinking_tokens)
  const tot = num(o.totalTokens) ?? num(o.total_tokens)
  if (inT !== undefined) out.input_tokens = inT
  if (outT !== undefined) out.output_tokens = outT
  if (cr !== undefined) out.cache_read_tokens = cr
  if (cw !== undefined) out.cache_write_tokens = cw
  if (th !== undefined) out.thinking_tokens = th
  if (tot !== undefined) out.total_tokens = tot
  return out
}

export function acpPromptResultToAgyEvent(
  sessionId: string,
  result: Record<string, unknown>,
  accumulatedText: string,
  fallbackContextUsed?: number,
): AgyEvent {
  const stopReason = typeof result.stopReason === 'string' ? result.stopReason : 'end_turn'
  const isCancelledStop = stopReason === 'cancelled' || stopReason === 'canceled'
  const rawErr = result.error
  const errObj = asObj(rawErr)
  const extractedErr =
    typeof rawErr === 'string' && rawErr !== ''
      ? rawErr
      : typeof errObj?.message === 'string' && errObj.message !== ''
        ? errObj.message
        : isCancelledStop
          ? 'ACP prompt cancelled'
          : undefined
  const ok = stopReason !== 'error' && stopReason !== 'refusal' && !isCancelledStop && extractedErr === undefined
  const usage = acpUsageToRawUsage(result.usage)
  if (Object.keys(usage).length === 0 && typeof fallbackContextUsed === 'number' && fallbackContextUsed > 0) {
    usage.input_tokens = fallbackContextUsed
  }
  return {
    kind: 'result',
    conversationId: sessionId,
    ok,
    response: accumulatedText,
    ...(!ok && extractedErr ? { error: extractedErr } : {}),
    usage,
    raw: result,
  }
}

export type AcpPermissionOutcome = { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }

/** Extract tool name, optional callId, and human-readable reason from an ACP `session/request_permission` payload. */
export function describePermissionRequest(params: Record<string, unknown>): { toolName: string; callId?: string; reason?: string } {
  const tc = asObj(params.toolCall)
  const rawTitle = typeof tc?.title === 'string' && tc.title.trim() !== '' ? tc.title.trim() : ''
  const rawName = typeof tc?.name === 'string' && tc.name.trim() !== '' ? tc.name.trim() : ''
  const rawKind = typeof tc?.kind === 'string' && tc.kind.trim() !== '' ? tc.kind.trim() : ''
  const toolName = rawName || rawTitle || rawKind || 'agy_permission'
  const callId = [tc?.toolCallId, tc?.callId, tc?.id]
    .find((v): v is string => typeof v === 'string' && v.trim() !== '')
    ?.trim()
  const inputSummary = tc?.rawInput !== undefined ? JSON.stringify(tc.rawInput).slice(0, 320) : ''
  const reasonParts = [
    rawTitle && rawTitle !== toolName ? rawTitle : '',
    inputSummary && inputSummary !== '{}' ? inputSummary : '',
  ].filter(Boolean)
  return {
    toolName,
    ...(callId ? { callId } : {}),
    ...(reasonParts.length > 0 ? { reason: reasonParts.join(' — ') } : {}),
  }
}

/** Map a host/user approval decision onto an ACP permission optionId. */
export function resolvePermissionOutcome(
  params: Record<string, unknown>,
  decision: 'allow' | 'allow-always' | 'deny' | 'cancel',
): AcpPermissionOutcome {
  if (decision === 'cancel') return { outcome: 'cancelled' }
  const options = Array.isArray(params.options) ? params.options : []
  const parsed = options
    .map((x) => asObj(x))
    .filter((x): x is Record<string, unknown> => x !== null && typeof x.optionId === 'string')
  if (parsed.length === 0) return { outcome: 'cancelled' }
  const findKind = (...kinds: string[]) => {
    for (const k of kinds) {
      const hit = parsed.find((o) => o.kind === k)
      if (hit) return hit
    }
    return undefined
  }
  if (decision === 'deny') {
    const deny = findKind('reject_once', 'reject_always', 'deny')
    return deny ? { outcome: 'selected', optionId: String(deny.optionId) } : { outcome: 'cancelled' }
  }
  const allow = decision === 'allow-always'
    ? findKind('allow_always', 'allow_once', 'allow')
    : findKind('allow_once', 'allow_always', 'allow')
  return allow ? { outcome: 'selected', optionId: String(allow.optionId) } : { outcome: 'cancelled' }
}

/** Choose an optionId for ACP `session/request_permission` honoring `PermissionMode`. */
export function pickPermissionOption(
  params: Record<string, unknown>,
  mode: PermissionMode,
): AcpPermissionOutcome {
  if (mode === 'plan') return resolvePermissionOutcome(params, 'deny')
  if (mode === 'skip' || mode === 'auto') return resolvePermissionOutcome(params, 'allow-always')
  return resolvePermissionOutcome(params, 'allow')
}
