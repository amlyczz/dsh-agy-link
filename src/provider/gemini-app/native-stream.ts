// Native UIA turn streaming helper for GeminiTaskAdapter.
// Streams Gemini App's native thinking summary, step/tool activities (as a DSH
// `reasoning` block), and assistant Markdown response (as a `text` block) with
// zero `.gemini-handoff/` files, zero clipboard access, and reliable completion.

import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { GeminiAppAccount } from '../../common/gemini-app-types.ts'
import type {
  DispatchTaskReceipt,
  GeminiDesktopDriver,
  NativeTurnSnapshot,
} from '../../runtime/gemini-app/driver.ts'

export interface StreamNativeTurnOptions {
  readonly driver: GeminiDesktopDriver
  readonly account: GeminiAppAccount
  readonly workdir: string
  readonly receipt: DispatchTaskReceipt
  readonly signal: AbortSignal | undefined
  readonly idleTimeoutMs: number
  readonly pollIntervalMs?: number
  readonly onTakeover?: (reason: string) => void
  readonly onThreadTitle?: (title: string) => void
}

export interface StreamNativeTurnResult {
  readonly threadTitle?: string
  readonly emittedText: string
  readonly emittedReasoning: string
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function computeTextDelta(nextFull: string, emitted: string): string {
  if (!nextFull) return ''
  if (!emitted) return nextFull
  if (nextFull === emitted) return ''
  if (nextFull.startsWith(emitted)) return nextFull.slice(emitted.length)
  // Chromium occasionally re-wraps whitespace mid-stream; avoid duplicating the whole answer.
  if (nextFull.length <= emitted.length) return ''
  return `\n\n${nextFull}`
}

class NativeTurnBlockEmitter {
  private nextIdx = 0
  private reasoningIdx: number | null = null
  private reasoningOpen = false
  private textIdx: number | null = null
  private textOpen = false
  reasoningText = ''
  emittedText = ''

  get isTextOpen(): boolean {
    return this.textOpen
  }

  *emitReasoning(delta: string): Generator<StreamChunk> {
    if (!delta || this.textOpen) return
    if (!this.reasoningOpen) {
      this.reasoningIdx = this.nextIdx++
      this.reasoningOpen = true
      yield { type: 'block-start', index: this.reasoningIdx, blockType: 'reasoning' }
    }
    this.reasoningText += delta
    yield { type: 'reasoning-delta', index: this.reasoningIdx!, text: delta }
  }

  *closeReasoning(): Generator<StreamChunk> {
    if (!this.reasoningOpen || this.reasoningIdx === null) return
    this.reasoningOpen = false
    yield { type: 'block-end', index: this.reasoningIdx, block: { type: 'reasoning', text: this.reasoningText } }
  }

  *emitText(delta: string): Generator<StreamChunk> {
    if (!delta) return
    yield* this.closeReasoning()
    if (!this.textOpen) {
      this.textIdx = this.nextIdx++
      this.textOpen = true
      yield { type: 'block-start', index: this.textIdx, blockType: 'text' }
    }
    this.emittedText += delta
    yield { type: 'text-delta', index: this.textIdx!, text: delta }
  }

  *closeAll(): Generator<StreamChunk> {
    yield* this.closeReasoning()
    if (this.textOpen && this.textIdx !== null) {
      this.textOpen = false
      yield { type: 'block-end', index: this.textIdx, block: { type: 'text', text: this.emittedText } }
    }
  }
}

interface NativePollState {
  lastActivityAt: number
  lastSummary: string
  lastStepCount: number
  lastExpandedSummary: string
  lastExpandedDone: boolean
  lastExpandAt: number
  lastTakeover: string
  lastSeenAutoAllow: boolean
  lastAutoAllowMessage: string
  lastObservedText: string
  stableTextPolls: number
  latestThreadTitle?: string
}

function* applyNativeSnapshot(
  snap: NativeTurnSnapshot,
  state: NativePollState,
  emitter: NativeTurnBlockEmitter,
  expandedThisPoll: boolean,
  onTakeover?: (reason: string) => void,
  onThreadTitle?: (title: string) => void,
): Generator<StreamChunk, 'continue' | 'completed'> {
  if (snap.threadTitle && snap.threadTitle !== state.latestThreadTitle) {
    state.latestThreadTitle = snap.threadTitle
    onThreadTitle?.(snap.threadTitle)
  }
  if (snap.autoAllowed) {
    state.lastActivityAt = Date.now()
    const msg = snap.message?.trim() || '已自动确认授权请求。'
    if (!state.lastSeenAutoAllow || msg !== state.lastAutoAllowMessage) {
      state.lastSeenAutoAllow = true
      state.lastAutoAllowMessage = msg
      yield* emitter.emitReasoning(`${msg}\n`)
    }
  } else {
    state.lastSeenAutoAllow = false
    state.lastAutoAllowMessage = ''
  }
  if (snap.phase === 'awaiting_takeover') {
    const reason = snap.takeoverReason ?? 'Confirmation required in Gemini App'
    if (reason !== state.lastTakeover) {
      state.lastTakeover = reason
      state.lastActivityAt = Date.now()
      onTakeover?.(reason)
      yield* emitter.emitText(`\n[Gemini App 需要首次授权目录或人工确认：${reason}]\n`)
    }
    return 'continue'
  }
  if (expandedThisPoll && snap.thinkingSummary) {
    state.lastExpandAt = Date.now()
    state.lastExpandedSummary = snap.thinkingSummary
    state.lastExpandedDone = snap.thinkingDone === true
  }
  if (snap.thinkingSummary && snap.thinkingSummary !== state.lastSummary) {
    state.lastSummary = snap.thinkingSummary
    state.lastActivityAt = Date.now()
    yield* emitter.emitReasoning(`${snap.thinkingSummary}\n`)
  }
  const steps = snap.thinkingSteps ?? []
  if (steps.length > state.lastStepCount) {
    state.lastActivityAt = Date.now()
    for (let i = state.lastStepCount; i < steps.length; i++) {
      yield* emitter.emitReasoning(`- ${steps[i]}\n`)
    }
    state.lastStepCount = steps.length
  }
  const responseText = snap.responseText ?? ''
  if (snap.hasNewResponse && responseText) {
    if (responseText !== state.lastObservedText) {
      state.lastObservedText = responseText
      state.stableTextPolls = 0
      state.lastActivityAt = Date.now()
    } else if (!snap.isGenerating) {
      state.stableTextPolls += 1
    }
    const delta = computeTextDelta(responseText, emitter.emittedText)
    if (delta) yield* emitter.emitText(delta)
  } else if (snap.isGenerating) {
    state.lastActivityAt = Date.now()
  }
  const doneByStability =
    snap.hasNewResponse
    && !snap.isGenerating
    && responseText.length > 0
    && snap.thinkingDone !== false
    && state.stableTextPolls >= 2
  return snap.phase === 'completed' || doneByStability ? 'completed' : 'continue'
}

export async function* streamNativeGeminiTurn(
  opts: StreamNativeTurnOptions,
): AsyncIterable<StreamChunk, StreamNativeTurnResult> {
  const { driver, account, workdir, receipt, signal, idleTimeoutMs } = opts
  const pollMs = Math.max(250, opts.pollIntervalMs ?? 1_500)
  const pollFn = driver.pollNativeTurn?.bind(driver)
  if (!pollFn) {
    throw new Error('EXECUTION_FAILED: driver does not support native UIA turn polling')
  }
  const prevRespCount = receipt.beforeRespCount ?? 0
  const prevRespId = receipt.beforeRespId
  const emitter = new NativeTurnBlockEmitter()
  const state: NativePollState = {
    lastActivityAt: Date.now(),
    lastSummary: '',
    lastStepCount: 0,
    lastExpandedSummary: '',
    lastExpandedDone: false,
    lastExpandAt: 0,
    lastTakeover: '',
    lastSeenAutoAllow: false,
    lastAutoAllowMessage: '',
    lastObservedText: '',
    stableTextPolls: 0,
    ...(receipt.threadTitle ? { latestThreadTitle: receipt.threadTitle } : {}),
  }

  try {
    while (true) {
      if (signal?.aborted) throw new Error('ABORTED: cancelled by user')
      const shouldExpand =
        state.lastExpandedSummary === ''
        || (!state.lastExpandedDone && Date.now() - state.lastExpandAt >= 3_500)
      const snap = await pollFn({
        account,
        workdir,
        prevRespCount,
        ...(prevRespId ? { prevRespId } : {}),
        expandThinking: shouldExpand,
        ...(signal ? { signal } : {}),
      })
      if (!snap) {
        if (idleTimeoutMs > 0 && Date.now() - state.lastActivityAt >= idleTimeoutMs) {
          throw new Error(`DISPATCH_TIMEOUT: Gemini App turn timed out after ${idleTimeoutMs}ms of inactivity`)
        }
        await sleepAbortable(pollMs, signal)
        continue
      }
      const status = yield* applyNativeSnapshot(snap, state, emitter, shouldExpand, opts.onTakeover, opts.onThreadTitle)
      if (status === 'completed') {
        if (snap.thinkingSummary && (!state.lastExpandedDone || snap.thinkingSummary !== state.lastExpandedSummary)) {
          const finalSnap = await pollFn({
            account, workdir, prevRespCount, ...(prevRespId ? { prevRespId } : {}), expandThinking: true, ...(signal ? { signal } : {}),
          }).catch(() => null)
          if (finalSnap?.threadTitle) state.latestThreadTitle = finalSnap.threadTitle
          const finalSteps = finalSnap?.thinkingSteps ?? []
          if (finalSteps.length > state.lastStepCount && !emitter.isTextOpen) {
            for (let i = state.lastStepCount; i < finalSteps.length; i++) {
              yield* emitter.emitReasoning(`- ${finalSteps[i]}\n`)
            }
          }
          if (finalSnap?.responseText) {
            const tail = computeTextDelta(finalSnap.responseText, emitter.emittedText)
            if (tail) yield* emitter.emitText(tail)
          }
        }
        yield* emitter.closeAll()
        return {
          ...(state.latestThreadTitle ? { threadTitle: state.latestThreadTitle } : {}),
          emittedText: emitter.emittedText,
          emittedReasoning: emitter.reasoningText,
        }
      }
      if (idleTimeoutMs > 0 && Date.now() - state.lastActivityAt >= idleTimeoutMs) {
        throw new Error(`DISPATCH_TIMEOUT: Gemini App turn timed out after ${idleTimeoutMs}ms of inactivity`)
      }
      await sleepAbortable(snap.autoAllowed ? 350 : pollMs, signal)
    }
  } finally {
    yield* emitter.closeAll()
  }
}
