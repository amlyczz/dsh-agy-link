// Drive one ACP prompt turn: event emission, async hold, recovery, and settlement.
// Extracted from ./run-attempt.ts to keep every function under the 120-line budget.
import {
  Err,
  extractAgyQuotaBanner,
  isNonConsumableResultError,
  type AgyEvent,
} from '../../common/types.ts'
import { logSize, readLogSlice } from '../../runtime/agy/log.ts'
import { createAttemptRecorder, type AttemptDeps, type AttemptInput } from '../../provider/attempt.ts'
import { createLiveQuotaController, reportDirectToolQuota } from '../../provider/quota-failover.ts'
import { SubagentTracker } from '../subagent/tracker.ts'
import { instrumentTurn } from '../orchestration/instrument.ts'
import { noteContextWindow } from '../../runtime/agy/context-window.ts'
import { AcpBannerGate } from './banner-gate.ts'
import type { AcpProcess } from './client.ts'
import type { AcpSessionPool } from './pool.ts'
import { buildEmptyAcpTurnMessage, buildPromptFailure } from './prompt-failure.ts'
import { acpPromptResultToAgyEvent, acpUpdateToAgyEvents, appendAcpText, createAcpStreamState, resetAcpText } from './protocol.ts'
import {
  applyThinkingOnlyNoReplyFallback, buildAcpPromptOutcome, isAgyFailureBanner,
  recoverAcpPromptResult, type AcpPromptFlags, type AcpPromptOutcome, TrailingBannerTracker,
} from './settle.ts'
import { AcpAsyncHoldTracker, holdAcpAsyncTurnIfNeeded } from './bg-hold.ts'
import { AcpTranscriptUsageTailer, flushTranscriptUsageSamples } from './transcript-usage.ts'
import { reportAcpCacheTurn } from './cache-turn.ts'
import { bindAcpPermissionBridge, bindInteractiveKeepalive, firstLine, formatScheduleReleaseNotice, loadInlineAcpImages, maybeWarnRestrictedStep, maybeWarnRestrictedSubagent, resolveAcpPromptBudgets } from './turn-format.ts'
import { createBackgroundWaitMonitor } from './bg-wait-notice.ts'
import { bindRunSteer } from './steer.ts'

export interface RunAcpPromptOpts {
  pool?: AcpSessionPool
  deps: AttemptDeps
  input: AttemptInput
  recorder: ReturnType<typeof createAttemptRecorder>
  proc: AcpProcess
  sid: string
  prompt: string
  onFirstOutput?: () => void
  hasBackgroundWork?: boolean
  sessionStatus: 'created' | 'resumed' | 'loaded' | 'cached' | 'rebuilt'
}

type PromptBudgets = ReturnType<typeof resolveAcpPromptBudgets>
type PromptResult = Awaited<ReturnType<AcpProcess['prompt']>>
type InlineImages = Awaited<ReturnType<typeof loadInlineAcpImages>>

interface AcpPromptContext {
  opts: RunAcpPromptOpts
  startedAt: number
  streamState: ReturnType<typeof createAcpStreamState>
  emittedAny: boolean
  sawRealOutput: boolean
  sawText: boolean
  sawThinking: boolean
  sawTools: boolean
  trailingSawText: boolean
  trailingSawThinking: boolean
  failedBanner: string | undefined
  quotaCancelled: boolean
  releaseHoldPin: (() => void) | undefined
  lastSampleModel: string | undefined
  flushedAfterContent: boolean
  warnedRestrictedSubagent: boolean
  warnedRestrictedStep: boolean
  banners: TrailingBannerTracker
  bannerGate: AcpBannerGate
  roundStderr: () => string
  roundLog: () => string
  quotaCtrl: ReturnType<typeof createLiveQuotaController>
  keepaliveTurn: (() => void) | null
  keepaliveHold: (() => void) | null
  unbindAskPulse: () => void
  subTracker: SubagentTracker | null
  usageTailer: AcpTranscriptUsageTailer | null
  holdTracker: AcpAsyncHoldTracker | null
  bgWait: ReturnType<typeof createBackgroundWaitMonitor>
  wiring: ReturnType<typeof instrumentTurn>
  flushTranscriptUsage: () => number
  unbindPermission: () => void
}

function createAcpPromptContext(opts: RunAcpPromptOpts): AcpPromptContext {
  const { deps, input, recorder, proc, sid } = opts
  const { cfg, account } = input
  const startedAt = Date.now()
  const streamState = createAcpStreamState()
  const banners = new TrailingBannerTracker()
  const bannerGate = new AcpBannerGate(banners)
  const stderrOffset = proc.stderrOffset()
  const logFile = proc.logFilePath
  const logOffset = logSize(logFile)

  const ctx: AcpPromptContext = {
    opts,
    startedAt,
    streamState,
    emittedAny: false,
    sawRealOutput: false,
    sawText: false,
    sawThinking: false,
    sawTools: false,
    trailingSawText: false,
    trailingSawThinking: false,
    failedBanner: undefined,
    quotaCancelled: false,
    releaseHoldPin: undefined,
    lastSampleModel: undefined,
    flushedAfterContent: false,
    warnedRestrictedSubagent: false,
    warnedRestrictedStep: false,
    banners,
    bannerGate,
    roundStderr: () => proc.readStderrSince(stderrOffset),
    roundLog: () => (logFile === null ? '' : readLogSlice(logFile, logOffset)),
    quotaCtrl: null as unknown as ReturnType<typeof createLiveQuotaController>,
    keepaliveTurn: null,
    keepaliveHold: null,
    unbindAskPulse: () => {},
    subTracker: null,
    usageTailer: null,
    holdTracker: null,
    bgWait: null,
    wiring: null as unknown as ReturnType<typeof instrumentTurn>,
    flushTranscriptUsage: () => 0,
    unbindPermission: () => {},
  }

  ctx.quotaCtrl = createLiveQuotaController({
    pool: deps.pool,
    geminiKeys: deps.geminiKeys,
    account,
    inputFamily: input.family,
    routeTier: input.routeTier,
    authMode: cfg.authMode,
    useG1Credits: cfg.useG1Credits,
    activeModel: input.activeModel,
    emitNotice: (stepKey, text) => recorder.rec.append({ kind: 'step', stepKey, stepKind: 'subagent', text, raw: {} }),
    onTriggerKill: () => {
      ctx.quotaCancelled = true
      proc.cancelSession(sid)
    },
  })
  ctx.unbindAskPulse = bindInteractiveKeepalive(recorder.rec, () => {
    ctx.keepaliveTurn?.()
    ctx.keepaliveHold?.()
  })
  // Orchestration ledger: ACP sends seat attribution only inside transcript.jsonl,
  // which the tailer below reads, so every transport event goes through wiring too.
  ctx.wiring = instrumentTurn({
    isAux: input.isAux,
    sessionKey: input.sessionKey,
    conversationId: sid,
    activeModel: input.activeModel,
    append: (ev) => recorder.rec.append(ev),
    learnWindow: (model, size) => noteContextWindow(model, size),
  })
  ctx.wiring.resume()
  ctx.subTracker = !input.isAux && sid !== ''
    ? new SubagentTracker({
        conversationId: sid,
        sessionKey: input.sessionKey,
        resumed: Boolean(input.binding?.conversationId),
        accountHome: recorder.rec.accountHome,
        log: deps.log,
        onEvent: (ev) => ctx.wiring.onEvent(ev),
        onQuotaExhausted: (info) => ctx.quotaCtrl.handleQuotaExhausted(info),
        noteActivity: () => { ctx.keepaliveTurn?.(); ctx.keepaliveHold?.() },
      })
    : null
  ctx.usageTailer = (!input.isAux || input.compactionResume === true) && sid !== ''
    ? new AcpTranscriptUsageTailer(sid, recorder.rec.accountHome)
    : null
  ctx.bgWait = createBackgroundWaitMonitor(ctx.subTracker, recorder, () => ctx.holdTracker)
  ctx.flushTranscriptUsage = (): number => {
    const n = flushTranscriptUsageSamples(ctx.usageTailer, (ev) => recorder.rec.append(ev), (s) => {
      if (s.model) ctx.lastSampleModel = s.model
      ctx.wiring.noteTranscriptSample(s)
    })
    if (n > 0) ctx.flushedAfterContent = true
    return n
  }
  ctx.unbindPermission = bindAcpPermissionBridge(proc, sid, input, deps, streamState.dshApprovalRejections)
  return ctx
}

function readPromptFlags(ctx: AcpPromptContext): AcpPromptFlags {
  return {
    sawText: ctx.sawText,
    sawThinking: ctx.sawThinking,
    sawTools: ctx.sawTools,
    sawRealOutput: ctx.sawRealOutput,
    trailingSawText: ctx.trailingSawText,
    trailingSawThinking: ctx.trailingSawThinking,
  }
}

function isResultCancelled(ctx: AcpPromptContext, result: PromptResult): boolean {
  return ctx.opts.recorder.rec.isAbortRequested || result.stopReason === 'cancelled' || result.stopReason === 'canceled'
}

interface PromptEventHandlers {
  emitEvent: (ev: AgyEvent, update: Record<string, unknown>) => void
  flushBannerGate: () => void
  handleAcpUpdate: (update: Record<string, unknown>) => void
  runOnePrompt: (promptText: string, includeImages: boolean, maxTurnOverride?: number) => Promise<PromptResult>
}

function createPromptEventHandlers(
  ctx: AcpPromptContext,
  budgets: PromptBudgets,
  inlineImages: InlineImages,
): PromptEventHandlers {
  const { deps, input, recorder, proc, sid, onFirstOutput, hasBackgroundWork } = ctx.opts
  const { cfg } = input
  const emitEvent = (ev: AgyEvent, update: Record<string, unknown>) => {
    const isWsOnlyText = ev.kind === 'step' && ev.stepKind === 'text' && ctx.streamState.accumulatedText.trim() === ''
    if (
      !ctx.sawRealOutput &&
      ev.kind !== 'init' &&
      !isWsOnlyText &&
      !isAgyFailureBanner(ctx.streamState.accumulatedText) &&
      extractAgyQuotaBanner(ctx.streamState.accumulatedText) === undefined
    ) {
      ctx.sawRealOutput = true
      onFirstOutput?.()
    }
    if (ev.kind === 'step') {
      if (ev.stepKind === 'text' && ev.text.trim() !== '') { ctx.sawText = true; ctx.trailingSawText = true }
      else if (ev.stepKind === 'thinking' && ev.text.trim() !== '') { ctx.sawThinking = true; ctx.trailingSawThinking = true }
      else if (ev.stepKind === 'tool') {
        ctx.sawTools = true; ctx.trailingSawText = false; ctx.trailingSawThinking = false
        if (!cfg.nativeSubagents && !input.isAux) {
          ctx.warnedRestrictedSubagent = maybeWarnRestrictedSubagent(ev.tool?.name, recorder.rec, ctx.warnedRestrictedSubagent, deps.log)
        }
        if (cfg.nativeUpdateSteps === false && !input.isAux) {
          ctx.warnedRestrictedStep = maybeWarnRestrictedStep(ev.tool?.name, recorder.rec, ctx.warnedRestrictedStep, deps.log)
        }
      }
    }
    recorder.rec.append(ev)
    ctx.bgWait?.noteEvent(ev)
    ctx.holdTracker?.noteEvent(ev)
    ctx.wiring.noteStep(ev, update)
    input.agyOnEvent?.(ev)
    reportDirectToolQuota(ctx.quotaCtrl, ev)
  }
  const flushBannerGate = () => {
    for (const item of ctx.bannerGate.flush()) emitEvent(item.ev, item.update)
  }
  const handleAcpUpdate = (update: Record<string, unknown>) => {
    const updateKind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    if (updateKind === 'tool_call' || updateKind === 'tool_call_update' || updateKind === 'usage_update') {
      ctx.flushTranscriptUsage()
    }
    if (updateKind === 'agent_message_chunk' || updateKind === 'agent_thought_chunk' || updateKind === 'tool_call' || updateKind === 'tool_call_update') {
      ctx.flushedAfterContent = false
    }
    ctx.wiring.noteUpdate(update)
    for (const ev of acpUpdateToAgyEvents(sid, update, ctx.streamState)) {
      ctx.emittedAny = true
      for (const item of ctx.bannerGate.push(ev, update)) emitEvent(item.ev, item.update)
    }
  }
  const runOnePrompt = (promptText: string, includeImages: boolean, maxTurnOverride?: number) =>
    proc.prompt({
      sessionId: sid,
      text: promptText,
      ...(includeImages && inlineImages.length > 0 ? { images: inlineImages } : {}),
      timeoutMs: budgets.idleMs,
      idleTimeoutMs: budgets.idleMs,
      longToolIdleMs: budgets.longToolIdleMs,
      maxTurnMs: maxTurnOverride ?? budgets.maxTurnMs,
      onKeepaliveReady: (trigger) => { ctx.keepaliveTurn = trigger },
      onSteerReady: bindRunSteer(recorder.rec, input),
      ...(hasBackgroundWork ? { hasBackgroundWork: true } : {}),
      ...(budgets.scheduleReleaseMs > 0 ? { scheduleReleaseMs: budgets.scheduleReleaseMs } : {}),
      onScheduleRelease: ({ delayMs }) => {
        const { secs, text } = formatScheduleReleaseNotice(delayMs)
        recorder.rec.append({ kind: 'step', stepKey: `acp-schedule-release-${secs}s`, stepKind: 'subagent', text, state: 'DONE', raw: { kind: 'schedule-release', delayMs } })
        deps.log?.(`acp: released the turn for a pending one-shot schedule (${secs}s); background wakeup will re-open it`)
      },
      ...(input.signal ? { signal: input.signal } : {}),
      onUpdate: handleAcpUpdate,
    })
  return { emitEvent, flushBannerGate, handleAcpUpdate, runOnePrompt }
}

async function maybeHoldAsyncTurn(
  ctx: AcpPromptContext,
  result: PromptResult,
  handlers: PromptEventHandlers,
  budgets: PromptBudgets,
): Promise<PromptResult> {
  const { pool, deps, input, recorder, proc, sid } = ctx.opts
  if (
    !ctx.holdTracker ||
    ctx.quotaCancelled ||
    isResultCancelled(ctx, result) ||
    input.signal?.aborted ||
    result._agyScheduleRelease === true ||
    result.stopReason === 'error' ||
    result.stopReason === 'refusal' ||
    result.error !== undefined ||
    extractAgyQuotaBanner(ctx.streamState.accumulatedText) !== undefined ||
    typeof proc.subscribeSession !== 'function' ||
    !proc.isAlive()
  ) {
    return result
  }
  const held = await holdAcpAsyncTurnIfNeeded({
    sid,
    sessionKey: input.sessionKey,
    pool,
    proc,
    tracker: ctx.holdTracker,
    initialResult: result,
    streamState: ctx.streamState,
    startedAt: ctx.startedAt,
    idleMs: budgets.idleMs,
    longToolIdleMs: budgets.longToolIdleMs,
    maxTurnMs: budgets.maxTurnMs,
    signal: input.signal,
    isCancelled: () => recorder.rec.isAbortRequested,
    hasQuotaFailover: () => ctx.quotaCtrl.failoverState()?.rawErrorText ?? null,
    log: deps.log,
    timing: deps.acpHoldTiming,
    subTrackerFlush: () => ctx.subTracker?.flush(),
    subTrackerPoll: () => ctx.subTracker?.poll(),
    flushTranscriptUsage: ctx.flushTranscriptUsage,
    flushBannerGate: handlers.flushBannerGate,
    handleAcpUpdate: handlers.handleAcpUpdate,
    emitHoldNotice: (stepKey, text, raw) => recorder.rec.append({ kind: 'step', stepKey, stepKind: 'subagent', text, raw }),
    emitSyntheticText: (stepKey, text) => {
      ctx.streamState.textSeq++
      if (ctx.streamState.accumulatedText !== '' && !ctx.streamState.accumulatedText.endsWith('\n')) appendAcpText(ctx.streamState, '\n\n')
      appendAcpText(ctx.streamState, text)
      ctx.emittedAny = true
      for (const item of ctx.bannerGate.push({ kind: 'step', stepKey, stepKind: 'text', text, conversationId: sid }, {})) {
        handlers.emitEvent(item.ev, item.update)
      }
      handlers.flushBannerGate()
    },
    runFallbackPrompt: (promptText, remMs) => handlers.runOnePrompt(promptText, false, remMs),
    onReleasePin: (fn) => { ctx.releaseHoldPin = fn },
    registerActivityHook: (fn) => { ctx.keepaliveHold = fn },
    ...(input.sessionKey !== '' && deps.hasPendingHumanSteer ? { hasPendingHumanSteer: () => deps.hasPendingHumanSteer!(input.sessionKey) } : {}),
    ...(input.sessionKey !== '' && deps.subscribeHumanSteer ? { subscribeHumanSteer: (cb: () => void) => deps.subscribeHumanSteer!(input.sessionKey, cb) } : {}),
  })
  const liveQf = ctx.quotaCtrl.failoverState()
  if (liveQf !== null) throw new Error(liveQf.rawErrorText)
  return held
}

function finalizePromptOutcome(
  ctx: AcpPromptContext,
  result: PromptResult,
  resEv: AgyEvent,
  selfHealed: boolean,
  danglingBanner: string | null,
): AcpPromptOutcome {
  const { deps, input, recorder, sid, sessionStatus } = ctx.opts
  if (!input.isAux) {
    reportAcpCacheTurn({
      deps, input, sessionStatus, lastUsage: recorder.rec.lastUsage,
      envelopeUsage: resEv.kind === 'result' ? resEv.usage : undefined, selfHealed,
      ...(ctx.lastSampleModel ? { observedModel: ctx.lastSampleModel } : {}),
    })
  }
  const quotaBanner = resEv.kind === 'result'
    ? (extractAgyQuotaBanner(resEv.response) ?? extractAgyQuotaBanner(resEv.error))
    : undefined
  if (quotaBanner !== undefined) throw new Error(quotaBanner)
  const resolvedInTurn = ctx.holdTracker?.getResolvedWork()
  if (!ctx.quotaCancelled && isResultCancelled(ctx, result)) {
    return buildAcpPromptOutcome(
      { kind: 'aborted', code: Err.AGY_ERROR, message: 'ACP prompt cancelled' },
      ctx.startedAt, ctx.roundStderr(), ctx.quotaCtrl.cooledFamilies(),
      { ...(resolvedInTurn ? { resolvedInTurn } : {}), ...(ctx.releaseHoldPin ? { releaseHoldPin: ctx.releaseHoldPin } : {}) },
    )
  }
  if (resEv.kind === 'result' && !resEv.ok && (resEv.response === '' || isNonConsumableResultError(resEv.ok, resEv.error, resEv.response))) {
    throw new Error(resEv.error ?? 'ACP prompt returned error without response')
  }
  if (ctx.sawRealOutput && danglingBanner !== null) {
    ctx.failedBanner = danglingBanner
    throw new Error(`ACP prompt ended with upstream error banner: ${firstLine(danglingBanner)}`)
  }
  const finalResEv = applyThinkingOnlyNoReplyFallback(recorder.rec, resEv, {
    sid, isAux: input.isAux, cancelled: isResultCancelled(ctx, result), quotaCancelled: ctx.quotaCancelled,
    scheduleReleased: result._agyScheduleRelease === true, flags: readPromptFlags(ctx),
    ...(input.agyOnEvent ? { onEvent: input.agyOnEvent } : {}),
  })
  recorder.rec.append(finalResEv)
  input.agyOnEvent?.(finalResEv)
  const textOnly = ctx.streamState.accumulatedText.trim()
  if (!ctx.sawRealOutput) {
    if (danglingBanner !== null) ctx.failedBanner = danglingBanner
    throw new Error(buildEmptyAcpTurnMessage(ctx.roundStderr(), ctx.roundLog(), textOnly))
  }
  return buildAcpPromptOutcome(null, ctx.startedAt, ctx.roundStderr(), ctx.quotaCtrl.cooledFamilies(), {
    ...(resolvedInTurn ? { resolvedInTurn } : {}),
    ...(ctx.releaseHoldPin ? { releaseHoldPin: ctx.releaseHoldPin } : {}),
    ...(result._agyScheduleRelease === true ? { scheduleReleased: true } : {}),
  })
}

/** Drive one prompt and classify what happened. Never settles, never cleans up. */
export async function runAcpPrompt(opts: RunAcpPromptOpts): Promise<AcpPromptOutcome> {
  const { deps, input, recorder, proc, sid, prompt } = opts
  const { cfg } = input
  const ctx = createAcpPromptContext(opts)
  try {
    ctx.subTracker?.start()
    ctx.bgWait?.start()
    const budgets = resolveAcpPromptBudgets(cfg, input)
    ctx.holdTracker = !input.isAux && sid !== ''
      ? new AcpAsyncHoldTracker({ sid, accountHome: recorder.rec.accountHome, scheduleReleaseArmed: budgets.scheduleReleaseMs > 0 })
      : null
    const inlineImages = await loadInlineAcpImages(proc.supportsImageBlocks, input.stagedImages, cfg.mediaMaxBytes)
    const handlers = createPromptEventHandlers(ctx, budgets, inlineImages)

    let result = await handlers.runOnePrompt(prompt, true)
    handlers.flushBannerGate()
    ctx.subTracker?.flush()
    ctx.flushTranscriptUsage()
    const liveQf = ctx.quotaCtrl.failoverState()
    if (liveQf !== null) throw new Error(liveQf.rawErrorText)

    result = await maybeHoldAsyncTurn(ctx, result, handlers, budgets)
    if (ctx.usageTailer && !input.signal?.aborted && !isResultCancelled(ctx, result)) {
      ctx.flushTranscriptUsage()
      for (let attempt = 0; !ctx.flushedAfterContent && attempt < (ctx.usageTailer.hasFile() ? 10 : 3); attempt++) {
        await new Promise((r) => setTimeout(r, 50))
        ctx.flushTranscriptUsage()
      }
    }
    const canRetryTurn = () =>
      !input.isAux && !input.signal?.aborted && !ctx.quotaCancelled && !isResultCancelled(ctx, result) &&
      result._agyScheduleRelease !== true && result._agyHoldInterrupted === undefined
    const { resEv, selfHealed, danglingBanner } = await recoverAcpPromptResult({
      deps, input, sid,
      initialResEv: acpPromptResultToAgyEvent(sid, result, ctx.streamState.accumulatedText, ctx.streamState.lastContextUsed),
      banners: ctx.banners,
      flags: () => readPromptFlags(ctx),
      canRetryTurn,
      nudgeAndRefresh: async () => {
        resetAcpText(ctx.streamState)
        ctx.trailingSawText = false
        ctx.trailingSawThinking = false
        ctx.banners.reset()
        ctx.bannerGate.reset()
        result = await handlers.runOnePrompt('Continue and provide your response.', false)
        handlers.flushBannerGate()
        ctx.subTracker?.flush()
        ctx.flushTranscriptUsage()
        const retryQf = ctx.quotaCtrl.failoverState()
        if (retryQf !== null) throw new Error(retryQf.rawErrorText)
        return acpPromptResultToAgyEvent(sid, result, ctx.streamState.accumulatedText, ctx.streamState.lastContextUsed)
      },
    })
    return finalizePromptOutcome(ctx, result, resEv, selfHealed, danglingBanner)
  } catch (err) {
    ctx.subTracker?.flush()
    if (!input.signal?.aborted && !recorder.rec.isAbortRequested) {
      ctx.bannerGate.flush()
      ctx.failedBanner ??= ctx.banners.current ?? undefined
    }
    const resolvedInTurn = ctx.holdTracker?.getResolvedWork()
    return buildPromptFailure({
      cfg,
      deps,
      input,
      rec: recorder.rec,
      err,
      stderrText: ctx.roundStderr(),
      logText: ctx.roundLog(),
      quotaFailover: ctx.quotaCtrl.failoverState(),
      quotaCancelled: ctx.quotaCancelled,
      emittedAny: ctx.emittedAny,
      sawRealOutput: ctx.sawRealOutput,
      cooledInLiveFamilies: ctx.quotaCtrl.cooledFamilies(),
      startedAt: ctx.startedAt,
      ...(ctx.failedBanner !== undefined ? { failureBanner: ctx.failedBanner } : {}),
      ...(resolvedInTurn !== undefined ? { resolvedInTurn } : {}),
      ...(ctx.releaseHoldPin !== undefined ? { releaseHoldPin: ctx.releaseHoldPin } : {}),
    })
  } finally {
    ctx.unbindAskPulse()
    ctx.unbindPermission()
    ctx.bgWait?.stop()
    // Detach the tracker from the live registry the moment the turn ends.
    ctx.subTracker?.stop()
    // Freeze the orchestration snapshot for the round.
    ctx.wiring.settle()
    if (ctx.sawRealOutput) deps.clearNetworkStreak(input.sessionKey)
  }
}
