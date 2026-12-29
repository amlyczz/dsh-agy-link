// Adapter driver shared by the `dsh-agy-image` CLI, `agy_image` tool, and `/agy image`.
// Turns one `AgyAdapter` stream into `ImageService`'s `ImageAgentResult` contract
// so account pool selection, quota/region failover, proxy and failure classification
// behave identically across headless and in-session invocations.
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PROVIDER_ID, type AgyEvent } from '../../common/types.ts'
import type { ImageAgentCall, ImageAgentResult, ImageAgentToolCall } from './types.ts'

export interface AdapterLike {
  stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>
}

function toolCallFrom(ev: AgyEvent): ImageAgentToolCall | null {
  if (ev.kind !== 'step' || ev.tool === undefined) return null
  return {
    name: ev.tool.name,
    ...(ev.tool.args === undefined ? {} : { args: ev.tool.args }),
    ...(ev.tool.output === undefined ? {} : { output: String(ev.tool.output) }),
    ...(ev.tool.error === undefined ? {} : { error: ev.tool.error }),
  }
}

function subagentsFrom(ev: AgyEvent): Array<{ conversationId?: string; logUri?: string }> {
  if (ev.kind !== 'step') return []
  const raw = ev.raw as { subagent_info?: { subagents?: unknown[] } } | undefined
  const list = raw?.subagent_info?.subagents
  if (!Array.isArray(list)) return []
  const out: Array<{ conversationId?: string; logUri?: string }> = []
  for (const d of list) {
    const one = d as { conversation_id?: unknown; log_uri?: unknown }
    out.push({
      ...(typeof one.conversation_id === 'string' ? { conversationId: one.conversation_id } : {}),
      ...(typeof one.log_uri === 'string' ? { logUri: one.log_uri } : {}),
    })
  }
  return out
}

interface AdapterRunState {
  toolCalls: ImageAgentToolCall[]
  subagents: Array<{ conversationId?: string; logUri?: string }>
  stepTexts: string[]
  prevWasFragment: boolean
  prevStepKey: string | null
  sawAccount: boolean
  deltaText: string
  responseText: string
  conversationId?: string | undefined
  home?: string | undefined
  accountId?: string | undefined
  failure: { code?: string; message?: string } | null
}

function recordAdapterEvent(state: AdapterRunState, ev: AgyEvent): void {
  if (ev.kind === 'init' && ev.conversationId !== undefined) state.conversationId = ev.conversationId
  if (ev.kind === 'step') {
    if (ev.stepKind === 'text' && ev.text !== '') {
      if (ev.fragment === true && state.prevWasFragment && state.stepTexts.length > 0) {
        state.stepTexts[state.stepTexts.length - 1] += ev.text
      } else if (ev.fragment !== true && state.prevStepKey !== null && ev.stepKey === state.prevStepKey && state.stepTexts.length > 0 && ev.text.startsWith(state.stepTexts[state.stepTexts.length - 1]!)) {
        state.stepTexts[state.stepTexts.length - 1] = ev.text
      } else state.stepTexts.push(ev.text)
      state.prevWasFragment = ev.fragment === true
      state.prevStepKey = ev.stepKey
    } else {
      state.prevWasFragment = false
      if (ev.stepKind !== 'text') state.prevStepKey = null
    }
    const tc = toolCallFrom(ev)
    if (tc !== null) state.toolCalls.push(tc)
    for (const s of subagentsFrom(ev)) state.subagents.push(s)
  }
  if (ev.kind === 'result') {
    if (ev.conversationId !== '') state.conversationId = ev.conversationId
    if (ev.response !== '') state.responseText = ev.response
    const err = (ev.raw as { result?: { error?: unknown } } | undefined)?.result?.error
    if (typeof err === 'string' && err !== '') state.failure = { message: err }
  }
}

/**
 * Drive one image generation attempt through the real adapter.
 */
export async function runViaAdapter(adapter: AdapterLike, call: ImageAgentCall): Promise<ImageAgentResult> {
  const started = Date.now()
  const state: AdapterRunState = { toolCalls: [], subagents: [], stepTexts: [], prevWasFragment: false, prevStepKey: null, sawAccount: false, deltaText: '', responseText: '', failure: null }
  let timedOut = false
  const controller = new AbortController()
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, call.timeoutMs)
  timer.unref?.()
  const signal = call.signal === undefined ? controller.signal : AbortSignal.any([call.signal, controller.signal])
  const options = {
    provider: PROVIDER_ID, model: call.model, ...(call.effort === '' ? {} : { reasoningEffort: call.effort }),
    messages: [{ role: 'user', content: [{ type: 'text', text: call.prompt }], source: { kind: 'user' } }],
    maxTokens: 4096, purpose: 'image', signal, agyImagePrompt: call.prompt, agyPermissionMode: call.permissionMode,
    ...(call.quotaModel === undefined ? {} : { agyQuotaModel: call.quotaModel }),
    ...(call.excludeAccountIds === undefined || call.excludeAccountIds.length === 0 ? {} : { agyAvoidAccountIds: call.excludeAccountIds }),
    agyOnAccount: (info: { id?: string; home?: string }) => {
      if (state.sawAccount) {
        state.toolCalls.length = 0; state.subagents.length = 0; state.stepTexts.length = 0
        state.prevWasFragment = false; state.prevStepKey = null; state.deltaText = ''; state.responseText = ''
        state.conversationId = undefined; state.failure = null
      }
      state.sawAccount = true
      if (typeof info.id === 'string') state.accountId = info.id
      if (typeof info.home === 'string' && info.home !== '') state.home = info.home
    },
    agyOnEvent: (ev: AgyEvent) => recordAdapterEvent(state, ev),
  } as unknown as Record<string, unknown>
  try {
    for await (const chunk of adapter.stream(options as unknown as GenerateOptions)) {
      if (chunk.type === 'block-start' && chunk.blockType === 'text' && state.deltaText !== '' && !state.deltaText.endsWith('\n')) state.deltaText += '\n'
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') state.deltaText += chunk.text
      if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
        state.failure = {
          ...(typeof chunk.reason.failure?.code === 'string' ? { code: chunk.reason.failure.code } : {}),
          ...(typeof chunk.reason.failure?.message === 'string' ? { message: chunk.reason.failure.message } : {}),
        }
      }
    }
  } catch (e) {
    const err = e as { code?: unknown; message?: unknown }
    const message = typeof err.message === 'string' ? err.message : String(e)
    const code = typeof err.code === 'string' ? err.code : /accounts are unavailable|no account/i.test(message) ? 'RATE_LIMIT' : undefined
    state.failure = { ...(code === undefined ? {} : { code }), message }
  } finally {
    clearTimeout(timer)
  }
  const text = ((state.deltaText === '' ? state.stepTexts : [...state.stepTexts, state.deltaText]).join('\n').trim() || state.responseText).trim()
  const base = {
    text, toolCalls: state.toolCalls, subagents: state.subagents,
    ...(state.conversationId === undefined ? {} : { conversationId: state.conversationId }),
    ...(state.home === undefined ? {} : { home: state.home }),
    ...(state.accountId === undefined ? {} : { accountId: state.accountId }),
    durationMs: Date.now() - started,
  }
  if (state.failure !== null) {
    return { ok: false, ...base, code: timedOut ? 'TIMEOUT' : (state.failure.code ?? 'AGY_ERROR'), error: timedOut ? 'timed out after ' + call.timeoutMs + 'ms' : (state.failure.message ?? 'image generation failed') }
  }
  return { ok: true, ...base }
}
