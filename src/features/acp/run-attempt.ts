// Run an attempt through the persistent ACP pool and share the CLI recording lifecycle.
// Slice stderr and logs at the offsets captured before the prompt so a prior
// turn's errors cannot affect the current turn's failure classification.
import {
  Err,
  extractAgyQuotaBanner,
  isNonConsumableResultError,
  raceAbort,
  type AgyEvent,
} from '../../common/types.ts'
import { logSize, readLogSlice } from '../../host/agy-log.ts'
import type { RunRecording } from '../../host/recording.ts'
import { ensureIsolatedKeychain } from '../../runtime/agy/keychain.ts'
import { resolveModelSlug } from '../../domain/models/parse.ts'
import { readAccountCredential } from '../../domain/credentials/backup.ts'
import { accountTokenFilePath } from '../../domain/credentials/docs.ts'

import { buildAgyEnv } from '../../runtime/net/account-env.ts'
import { prepareOrchestratorSettingsForAcp } from './orchestrator-prep.ts'
import { createAttemptRecorder, type AttemptDeps, type AttemptInput, type AttemptSlot } from '../../provider/attempt.ts'
import { isGeminiKeyAccountId } from '../../common/pool-types.ts'
import { createLiveQuotaController, reportDirectToolQuota } from '../../provider/quota-failover.ts'
import { SubagentTracker } from '../subagent/tracker.ts'
import { beginOrchestrationTurn, instrumentTurn } from '../orchestration/instrument.ts'

import { noteContextWindow } from './context-window.ts'
import { AcpBannerGate } from './banner-gate.ts'
import { AcpSessionHandoffError } from './session-handoff.ts'
import type { AcpProcess } from './client.ts'
import type { AcpSessionPool } from './pool.ts'
import type { AcpStdioMcpServer } from './session-ops.ts'
import { bindAttemptRoute, configureRouteEnv } from './session-routes.ts'
import { buildEmptyAcpTurnMessage, buildPromptFailure } from './prompt-failure.ts'
import { acpPromptResultToAgyEvent, acpUpdateToAgyEvents, createAcpStreamState } from './protocol.ts'
import { rebuildAcpSession } from './rebuild.ts'
import {
  applyThinkingOnlyNoReplyFallback, buildAcpPromptOutcome, identityFailureKind, isAgyFailureBanner,
  recoverAcpPromptResult, settleDispatchedAcpAttempt, settleEarlyAbort, settleEarlyFailure,
  settleIdentityFailure, type AcpPromptFlags, type AcpPromptOutcome, TrailingBannerTracker,
} from './settle.ts'
export { isAgyFailureBanner, shouldSelfHealAcpResult } from './settle.ts'
import { AcpAsyncHoldTracker, holdAcpAsyncTurnIfNeeded } from './bg-hold.ts'
import { AcpTranscriptUsageTailer, flushTranscriptUsageSamples } from './transcript-usage.ts'
import { reportAcpCacheTurn } from './cache-turn.ts'
import { bindAcpPermissionBridge, bindInteractiveKeepalive, FIRST_OUTPUT_GATE_MS, firstLine, formatScheduleReleaseNotice, loadInlineAcpImages, maybeWarnRestrictedSubagent, mergeAddDirs, resolveAcpPromptBudgets } from './turn-format.ts'
import { createBackgroundWaitMonitor, persistInterimAcpBinding } from './bg-wait-notice.ts'
import { healAcpAuthOnce, isAcpPreStreamAuthError, needsSharedSlot } from './auth-heal.ts'

/** Drive one prompt and classify what happened. Never settles, never cleans up. */
async function runAcpPrompt(opts: {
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
}): Promise<AcpPromptOutcome> {
  const { pool, deps, input, recorder, proc, sid, prompt, onFirstOutput, hasBackgroundWork, sessionStatus } = opts
  const { cfg, account } = input
  const startedAt = Date.now()
  const streamState = createAcpStreamState()
  /** Anything at all arrived for this turn (including agy's own banners). */
  let emittedAny = false
  /** Real model output arrived (text that is not an infrastructure banner, or a tool call). */
  let sawRealOutput = false
  let sawText = false
  let sawThinking = false
  let sawTools = false
  let trailingSawText = false, trailingSawThinking = false
  const banners = new TrailingBannerTracker()
  const bannerGate = new AcpBannerGate(banners)
  let failedBanner: string | undefined
  const stderrOffset = proc.stderrOffset()
  const logFile = proc.logFilePath
  const logOffset = logSize(logFile)
  const roundStderr = (): string => proc.readStderrSince(stderrOffset)
  const roundLog = (): string => (logFile === null ? '' : readLogSlice(logFile, logOffset))
  let quotaCancelled = false
  let releaseHoldPin: (() => void) | undefined
  const quotaCtrl = createLiveQuotaController({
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
      quotaCancelled = true
      proc.cancelSession(sid)
    },
  })
  let keepaliveTurn: (() => void) | null = null
  let keepaliveHold: (() => void) | null = null
  const unbindAskPulse = bindInteractiveKeepalive(recorder.rec, () => { keepaliveTurn?.(); keepaliveHold?.() })
  const subTracker = !input.isAux && sid !== ''
    ? new SubagentTracker({
        conversationId: sid,
        sessionKey: input.sessionKey,
        resumed: Boolean(input.binding?.conversationId),
        accountHome: recorder.rec.accountHome,
        log: deps.log,
        onEvent: (ev) => wiring.onEvent(ev),
        onQuotaExhausted: (info) => quotaCtrl.handleQuotaExhausted(info),
        noteActivity: () => { keepaliveTurn?.(); keepaliveHold?.() },
      })
    : null

  const usageTailer = !input.isAux && sid !== ''
    ? new AcpTranscriptUsageTailer(sid, recorder.rec.accountHome)
    : null
  const bgWait = createBackgroundWaitMonitor(subTracker, recorder)
  // Orchestration ledger: the only place that knows which seat is speaking, what
  // the agent's plan/checklist is, and the real context window. ACP sends the
  // seat attribution only inside transcript.jsonl, which the tailer above reads,
  // so every transport event goes through the instrumentation as well.
  const wiring = instrumentTurn({
    isAux: input.isAux,
    sessionKey: input.sessionKey,
    conversationId: sid,
    activeModel: input.activeModel,
    append: (ev) => recorder.rec.append(ev),
    learnWindow: (model, size) => noteContextWindow(model, size),
  })
  wiring.resume()
  let lastSampleModel: string | undefined
  let flushedAfterContent = false
  const flushTranscriptUsage = (): number => {
    const n = flushTranscriptUsageSamples(usageTailer, (ev) => recorder.rec.append(ev), (s) => {
      if (s.model) lastSampleModel = s.model
      wiring.noteTranscriptSample(s)
    })
    if (n > 0) flushedAfterContent = true
    return n
  }

  const unbindPermission = bindAcpPermissionBridge(proc, sid, input, deps, streamState.dshApprovalRejections)
  let warnedRestrictedSubagent = false
  let holdTracker: AcpAsyncHoldTracker | null = null
  try {
    subTracker?.start()
    bgWait?.start()
    const { idleMs, longToolIdleMs, maxTurnMs, scheduleReleaseMs } = resolveAcpPromptBudgets(cfg, input)
    holdTracker = !input.isAux && sid !== ''
      ? new AcpAsyncHoldTracker({ sid, accountHome: recorder.rec.accountHome, scheduleReleaseArmed: scheduleReleaseMs > 0 })
      : null
    const inlineImages = await loadInlineAcpImages(proc.supportsImageBlocks, input.stagedImages, cfg.mediaMaxBytes)
    const emitEvent = (ev: AgyEvent, update: Record<string, unknown>) => {
      const isWsOnlyText = ev.kind === 'step' && ev.stepKind === 'text' && streamState.accumulatedText.trim() === ''
      if (
        !sawRealOutput &&
        ev.kind !== 'init' &&
        !isWsOnlyText &&
        !isAgyFailureBanner(streamState.accumulatedText) &&
        extractAgyQuotaBanner(streamState.accumulatedText) === undefined
      ) {
        sawRealOutput = true
        onFirstOutput?.()
      }
      if (ev.kind === 'step') {
        if (ev.stepKind === 'text' && ev.text.trim() !== '') { sawText = true; trailingSawText = true }
        else if (ev.stepKind === 'thinking' && ev.text.trim() !== '') { sawThinking = true; trailingSawThinking = true }
        else if (ev.stepKind === 'tool') {
          sawTools = true; trailingSawText = false; trailingSawThinking = false
          if (!cfg.nativeSubagents && !input.isAux) {
            warnedRestrictedSubagent = maybeWarnRestrictedSubagent(ev.tool?.name, recorder.rec, warnedRestrictedSubagent, deps.log)
          }
        }
      }
      recorder.rec.append(ev)
      bgWait?.noteEvent(ev)
      holdTracker?.noteEvent(ev)
      wiring.noteStep(ev, update)
      input.agyOnEvent?.(ev)
      reportDirectToolQuota(quotaCtrl, ev)
    }
    const flushBannerGate = () => {
      for (const item of bannerGate.flush()) emitEvent(item.ev, item.update)
    }
    const handleAcpUpdate = (update: Record<string, unknown>) => {
      const updateKind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
      if (updateKind === 'tool_call' || updateKind === 'tool_call_update' || updateKind === 'usage_update') {
        flushTranscriptUsage()
      }
      if (updateKind === 'agent_message_chunk' || updateKind === 'agent_thought_chunk' || updateKind === 'tool_call' || updateKind === 'tool_call_update') {
        flushedAfterContent = false
      }
      wiring.noteUpdate(update)
      for (const ev of acpUpdateToAgyEvents(sid, update, streamState)) {
        emittedAny = true
        for (const item of bannerGate.push(ev, update)) {
          emitEvent(item.ev, item.update)
        }
      }
    }
    const runOnePrompt = (promptText: string, includeImages: boolean, maxTurnOverride?: number) =>
      proc.prompt({
        sessionId: sid,
        text: promptText,
        ...(includeImages && inlineImages.length > 0 ? { images: inlineImages } : {}),
        timeoutMs: idleMs,
        idleTimeoutMs: idleMs,
        longToolIdleMs,
        maxTurnMs: maxTurnOverride ?? maxTurnMs,
        onKeepaliveReady: (trigger) => { keepaliveTurn = trigger },
        ...(hasBackgroundWork ? { hasBackgroundWork: true } : {}),
        ...(scheduleReleaseMs > 0 ? { scheduleReleaseMs } : {}),
        onScheduleRelease: ({ delayMs }) => {
          const { secs, text } = formatScheduleReleaseNotice(delayMs)
          recorder.rec.append({ kind: 'step', stepKey: `acp-schedule-release-${secs}s`, stepKind: 'subagent', text, state: 'DONE', raw: { kind: 'schedule-release', delayMs } })
          deps.log?.(`acp: released the turn for a pending one-shot schedule (${secs}s); background wakeup will re-open it`)
        },
        ...(input.signal ? { signal: input.signal } : {}),
        onUpdate: handleAcpUpdate,
      })
    let result = await runOnePrompt(prompt, true)
    flushBannerGate()
    subTracker?.flush()
    flushTranscriptUsage()
    let liveQf = quotaCtrl.failoverState()
    if (liveQf !== null) throw new Error(liveQf.rawErrorText)
    const isCancelled = () => recorder.rec.isAbortRequested || result.stopReason === 'cancelled' || result.stopReason === 'canceled'
    if (
      holdTracker &&
      !quotaCancelled &&
      !isCancelled() &&
      !input.signal?.aborted &&
      result._agyScheduleRelease !== true &&
      result.stopReason !== 'error' &&
      result.stopReason !== 'refusal' &&
      result.error === undefined &&
      extractAgyQuotaBanner(streamState.accumulatedText) === undefined &&
      typeof proc.subscribeSession === 'function' &&
      proc.isAlive()
    ) {
      result = await holdAcpAsyncTurnIfNeeded({
        sid,
        sessionKey: input.sessionKey,
        pool,
        proc,
        tracker: holdTracker,
        initialResult: result,
        streamState,
        startedAt,
        idleMs,
        longToolIdleMs,
        maxTurnMs,
        signal: input.signal,
        isCancelled: () => recorder.rec.isAbortRequested,
        hasQuotaFailover: () => quotaCtrl.failoverState()?.rawErrorText ?? null,
        log: deps.log,
        timing: deps.acpHoldTiming,
        subTrackerFlush: () => subTracker?.flush(),
        subTrackerPoll: () => subTracker?.poll(),
        flushTranscriptUsage,
        flushBannerGate,
        handleAcpUpdate,
        emitHoldNotice: (stepKey, text, raw) => recorder.rec.append({ kind: 'step', stepKey, stepKind: 'subagent', text, raw }),
        emitSyntheticText: (stepKey, text) => {
          streamState.textSeq++
          if (streamState.accumulatedText !== '' && !streamState.accumulatedText.endsWith('\n')) streamState.accumulatedText += '\n\n'
          streamState.accumulatedText += text
          emittedAny = true
          for (const item of bannerGate.push({ kind: 'step', stepKey, stepKind: 'text', text, conversationId: sid }, {})) {
            emitEvent(item.ev, item.update)
          }
          flushBannerGate()
        },
        runFallbackPrompt: (promptText, remMs) => runOnePrompt(promptText, false, remMs),
        onReleasePin: (fn) => { releaseHoldPin = fn },
        registerActivityHook: (fn) => { keepaliveHold = fn },
        ...(input.sessionKey !== '' && deps.hasPendingHumanSteer ? { hasPendingHumanSteer: () => deps.hasPendingHumanSteer!(input.sessionKey) } : {}),
        ...(input.sessionKey !== '' && deps.subscribeHumanSteer ? { subscribeHumanSteer: (cb: () => void) => deps.subscribeHumanSteer!(input.sessionKey, cb) } : {}),
      })
      liveQf = quotaCtrl.failoverState()
      if (liveQf !== null) throw new Error(liveQf.rawErrorText)
    }
    if (usageTailer && !input.signal?.aborted && !isCancelled()) {
      flushTranscriptUsage()
      for (let attempt = 0; !flushedAfterContent && attempt < (usageTailer.hasFile() ? 10 : 3); attempt++) {
        await new Promise((r) => setTimeout(r, 50))
        flushTranscriptUsage()
      }
    }
    const canRetryTurn = () => !input.isAux && !input.signal?.aborted && !quotaCancelled && !isCancelled() && result._agyScheduleRelease !== true
    const readFlags = (): AcpPromptFlags => ({ sawText, sawThinking, sawTools, sawRealOutput, trailingSawText, trailingSawThinking })
    const { resEv, selfHealed, danglingBanner } = await recoverAcpPromptResult({
      deps, input, sid,
      initialResEv: acpPromptResultToAgyEvent(sid, result, streamState.accumulatedText, streamState.lastContextUsed),
      banners,
      flags: readFlags,
      canRetryTurn,
      nudgeAndRefresh: async () => {
        streamState.accumulatedText = ''
        trailingSawText = false
        trailingSawThinking = false
        banners.reset()
        bannerGate.reset()
        result = await runOnePrompt('Continue and provide your response.', false)
        flushBannerGate()
        subTracker?.flush()
        flushTranscriptUsage()
        liveQf = quotaCtrl.failoverState()
        if (liveQf !== null) throw new Error(liveQf.rawErrorText)
        return acpPromptResultToAgyEvent(sid, result, streamState.accumulatedText, streamState.lastContextUsed)
      },
    })
    if (!input.isAux) {
      reportAcpCacheTurn({
        deps, input, sessionStatus, lastUsage: recorder.rec.lastUsage,
        envelopeUsage: resEv.kind === 'result' ? resEv.usage : undefined, selfHealed,
        ...(lastSampleModel ? { observedModel: lastSampleModel } : {}),
      })
    }
    const quotaBanner = resEv.kind === 'result'
      ? (extractAgyQuotaBanner(resEv.response) ?? extractAgyQuotaBanner(resEv.error))
      : undefined
    if (quotaBanner !== undefined) throw new Error(quotaBanner)
    const resolvedInTurn = holdTracker?.getResolvedWork()
    if (!quotaCancelled && isCancelled()) {
      return buildAcpPromptOutcome({ kind: 'aborted', code: Err.AGY_ERROR, message: 'ACP prompt cancelled' }, startedAt, roundStderr(), quotaCtrl.cooledFamilies(), { ...(resolvedInTurn ? { resolvedInTurn } : {}), ...(releaseHoldPin ? { releaseHoldPin } : {}) })
    }
    if (resEv.kind === 'result' && !resEv.ok && (resEv.response === '' || isNonConsumableResultError(resEv.ok, resEv.error, resEv.response))) {
      throw new Error(resEv.error ?? 'ACP prompt returned error without response')
    }
    if (sawRealOutput && danglingBanner !== null) {
      failedBanner = danglingBanner
      throw new Error(`ACP prompt ended with upstream error banner: ${firstLine(danglingBanner)}`)
    }
    const finalResEv = applyThinkingOnlyNoReplyFallback(recorder.rec, resEv, {
      sid, isAux: input.isAux, cancelled: isCancelled(), quotaCancelled,
      scheduleReleased: result._agyScheduleRelease === true, flags: readFlags(),
      ...(input.agyOnEvent ? { onEvent: input.agyOnEvent } : {}),
    })
    recorder.rec.append(finalResEv)
    input.agyOnEvent?.(finalResEv)
    const textOnly = streamState.accumulatedText.trim()
    if (!sawRealOutput) {
      if (danglingBanner !== null) failedBanner = danglingBanner
      throw new Error(buildEmptyAcpTurnMessage(roundStderr(), roundLog(), textOnly))
    }
    return buildAcpPromptOutcome(null, startedAt, roundStderr(), quotaCtrl.cooledFamilies(), {
      ...(resolvedInTurn ? { resolvedInTurn } : {}),
      ...(releaseHoldPin ? { releaseHoldPin } : {}),
      ...(result._agyScheduleRelease === true ? { scheduleReleased: true } : {}),
    })
  } catch (err) {
    subTracker?.flush()
    if (!input.signal?.aborted && !recorder.rec.isAbortRequested) {
      bannerGate.flush()
      failedBanner ??= banners.current ?? undefined
    }
    const resolvedInTurn = holdTracker?.getResolvedWork()
    return buildPromptFailure({
      cfg,
      deps,
      input,
      rec: recorder.rec,
      err,
      stderrText: roundStderr(),
      logText: roundLog(),
      quotaFailover: quotaCtrl.failoverState(),
      quotaCancelled,
      emittedAny,
      sawRealOutput,
      cooledInLiveFamilies: quotaCtrl.cooledFamilies(),
      startedAt,
      ...(failedBanner !== undefined ? { failureBanner: failedBanner } : {}),
      ...(resolvedInTurn !== undefined ? { resolvedInTurn } : {}),
      ...(releaseHoldPin !== undefined ? { releaseHoldPin } : {}),
    })
  } finally {
    unbindAskPulse()
    unbindPermission()
    bgWait?.stop()
    // Subagents belong to this round: stopping detaches the tracker from the
    // live registry so the header stops reporting them the moment the turn ends.
    subTracker?.stop()
    // Freeze the orchestration snapshot for the round; the sidebar keeps showing
    // the last turn, it just stops claiming to be live.
    wiring.settle()
    // The streak is counted where the failure is classified (above), so this
    // only has to clear it on a turn that actually produced model output.
    if (sawRealOutput) deps.clearNetworkStreak(input.sessionKey)
  }
}

/**
 * Open or resume an ACP session and fall back cleanly (`null`, keeping `slot`
 * held) on pre-stream failures. Once the session is ready, stream the prompt in
 * the background and return the live `RunRecording`.
 */
export async function runAcpAttempt(
  pool: AcpSessionPool,
  deps: AttemptDeps,
  input: AttemptInput,
  slot: AttemptSlot,
  mcpServers?: readonly AcpStdioMcpServer[],
  onSessionOpened?: (proc: AcpProcess, sid: string, env: NodeJS.ProcessEnv) => void,
): Promise<RunRecording | null> {
  const { cfg, account, sessionKey, workspaceRoot } = input
  if (input.signal?.aborted) {
    return settleEarlyAbort(deps, input, slot, input.binding?.conversationId ?? null, 'request aborted before ACP session opened')
  }
  if (input.bridgeTurn && !mcpServers?.length) {
    return settleEarlyFailure(deps, input, slot, null, { kind: 'error', code: Err.BUSY, message: 'Expired ACP bridge lease' })
  }
  if (account && account.dir) {
    ensureIsolatedKeychain(account.dir)
    if (!account.systemHome && !isGeminiKeyAccountId(account.id)) readAccountCredential(accountTokenFilePath(account, account.dir), deps.log)
  }
  const env = buildAgyEnv({
    ...(account === undefined ? {} : { account }),
    cfg,
    ...(sessionKey === '' ? {} : { sessionId: sessionKey }),
    telemetryFlags: cfg.disableTelemetry,
  })
  const multiplex = cfg.mcpConfigScope === 'acp'
  configureRouteEnv(env, multiplex, input.bridgeRoute)
  // Persist orchestrator seats and/or `useG1Credits` into `<home>/.gemini/antigravity-cli/settings.json` (#204).
  const prep = prepareOrchestratorSettingsForAcp({
    cfg, activeModel: input.activeModel, account,
    skipOrchestrator: input.isAux,
    ...(input.routeTier === undefined ? {} : { routeTier: input.routeTier }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
  if (!prep.ok) return null
  const settingsTag = prep.settingsTag
  if (account && deps.ensureFreshToken && input.tokenRefreshedFor !== account.id) {
    const fresh = await raceAbort(deps.ensureFreshToken(account), input.signal, 'aborted').catch(() => false)
    if (input.signal?.aborted) {
      return settleEarlyAbort(deps, input, slot, input.binding?.conversationId ?? null, 'request aborted during token pre-flight')
    }
    if (!fresh) deps.log?.('acp: token pre-flight for ' + account.id + ' could not be refreshed')
  }
  let proc!: AcpProcess
  let sid = ''
  let prompt = input.prompt
  let openedStatus: 'created' | 'resumed' | 'loaded' | 'cached' | 'rebuilt' = 'created'
  const usesSharedSlot = await needsSharedSlot(deps, input)
  let identityRetried = false
  let authRetried = false
  let grant: ReturnType<typeof bindAttemptRoute> | undefined
  for (;;) {
    try {
      sid = ''
      const mergedSessionDirs = mergeAddDirs(input.addDirs, cfg.addDirs)
      const procAddDirs = mergeAddDirs(cfg.mediaDir !== '' ? [cfg.mediaDir] : [], cfg.addDirs)
      proc = pool.acquireProcess({
        bin: input.bin, cwd: workspaceRoot, env,
        ...(sessionKey !== '' && !input.isAux ? { sessionKey } : {}),
        ...(account ? { accountId: account.id } : {}),
        mode: input.permissionMode, sandbox: input.sandbox ?? cfg.sandbox, agent: (input.agent ?? cfg.agent).trim(),
        ...(procAddDirs.length > 0 ? { addDirs: procAddDirs } : {}),
        preemptAutoUpdate: cfg.suppressAgyAutoUpdate,
        ...(account?.email ? { expectedEmail: account.email } : {}),
        ...(account?.dir && !account.systemHome && !isGeminiKeyAccountId(account.id) ? { expectedIsolated: true } : {}),
        ...(settingsTag === undefined ? {} : { settingsTag }),
        usesSharedSlot, multiplex,
      })
      grant = bindAttemptRoute(proc, multiplex, mcpServers, input.bridgeRoute, deps.bindBridgeRoute, input.signal)
      const onOpening = (id: string, rebuilding: boolean) => { sid = id; if (!rebuilding) grant?.opened(id) }
      const resumeId = input.persistBinding ? input.binding?.conversationId : undefined
      // Returning to the original cwd preserves agy's system-prompt prefix and cache hit rate.
      const sessionCwd = resumeId && input.binding?.cwd ? input.binding.cwd : workspaceRoot
      const openOwned = async () => {
        if (resumeId && typeof pool.releaseSessionOwnership === 'function') {
          await pool.releaseSessionOwnership(resumeId, proc, input.signal)
        }
        pool.assertGeneration?.(proc)
        const opened = await proc.openSession({
          onOpening, cwd: sessionCwd, ...(resumeId ? { resumeId } : {}), addDirs: mergedSessionDirs, ...(mcpServers ? { mcpServers } : {}),
          model: resolveModelSlug(input.activeModel || cfg.defaultModel),
          ...(input.effort ? { effort: input.effort } : {}), mode: input.permissionMode,
          ...(input.systemPromptAppend ? { systemPromptAppend: input.systemPromptAppend } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        })
        if (!opened.resumeFailed) grant?.opened(opened.sessionId)
        onSessionOpened?.(proc, opened.sessionId, env)
        return opened
      }
      const opened = resumeId && typeof pool.withSessionClaim === 'function'
        ? await pool.withSessionClaim(resumeId, input.signal, openOwned)
        : await openOwned()
      sid = opened.sessionId
      openedStatus = opened.resumeFailed ? 'rebuilt' : opened.status
      if (opened.resumeFailed) {
        const rebuilt = await rebuildAcpSession({ deps, input, proc, previousSid: sid, onOpening, workspaceRoot, ...(mcpServers ? { mcpServers } : {}) })
        sid = rebuilt.sid
        grant.opened(sid)
        onSessionOpened?.(proc, sid, env)
        prompt = rebuilt.prompt
      }
      pool.assertGeneration?.(proc)
      const verifiedTier = opened.planTier ?? proc.observedPlanTier
      if (account && verifiedTier !== undefined) deps.pool?.setAccountPlanTier?.(account.id, verifiedTier, 'acp')
      const acpModels = Array.isArray(proc.advertisedModels) && proc.advertisedModels.length > 0 ? proc.advertisedModels : proc.advertisedModelIds
      if (Array.isArray(acpModels) && acpModels.length > 0) deps.onAcpModels?.(acpModels, account?.id)
      break
    } catch (err) {
      grant?.revoke()
      const msg = err instanceof Error ? err.message : String(err)
      const identityFailure = identityFailureKind(msg)
      const auth = !identityFailure && isAcpPreStreamAuthError(msg)
      try {
        if (proc && (identityFailure || auth)) pool.openingFailed(proc, identityFailure ?? 'unauthenticated')
        if (sid && proc) await pool.retireSession(proc, sid, 'opening')
        if (input.signal?.aborted) {
          return await settleEarlyAbort(deps, input, slot, input.binding?.conversationId ?? null, msg)
        }
        if (err instanceof AcpSessionHandoffError) {
          deps.log?.(`${msg} — refusing concurrent resume and CLI fallback`)
          return await settleEarlyFailure(deps, input, slot, input.binding?.conversationId ?? null, { kind: 'error', code: Err.BUSY, message: msg })
        }
        // mismatch = another account in the log (AUTH); unproven = userinfo died on the network (NETWORK).
        if (identityFailure === 'mismatch' && !identityRetried && account && deps.reinstallCredentialSlot) {
          identityRetried = true
          deps.log?.(`${msg} — reinstalling the credential slot and retrying the ACP process once`)
          if (deps.reinstallCredentialSlot(account)) continue
          return await settleIdentityFailure(deps, input, slot, sid || null, msg, identityFailure)
        }
        if (identityFailure !== null) {
          deps.log?.(`${msg} — ${identityFailure === 'mismatch' ? 'refusing to run on the wrong account' : 'retrying without quarantining the account'}`)
          return await settleIdentityFailure(deps, input, slot, sid || null, msg, identityFailure)
        }
        if (auth) {
          if (!authRetried && account) {
            authRetried = true
            deps.log?.(`acp pre-stream auth failure (${msg}) — discarding process, refreshing credentials for ${account.alias || account.id}, and retrying once`)
            if (await healAcpAuthOnce({ deps, account, usesSharedSlot })) continue
          }
          deps.log?.(`acp pre-stream auth failure (${msg}) — discarded unauthenticated process, falling back to CLI -p`)
          return null
        }
        if (proc && !sid) pool.openingFailed(proc, 'opening')
        deps.log?.(`acp pre-stream failure (${msg}) — falling back to CLI -p transport`)
        return null
      } finally { grant?.release(); grant = undefined }
    }
  }

  let promptPromise: Promise<AcpPromptOutcome>
  let recorder!: ReturnType<typeof createAttemptRecorder>
  let handoff!: ReturnType<AttemptSlot['armHandoff']>
  let gate!: Promise<'stream' | 'done' | 'timeout'>
  try {
    if (input.signal?.aborted) {
      grant.revoke()
      proc.cancelSession(sid)
      try { await pool.retireSession(proc, sid, 'opening') } finally { grant.release() }
      return settleEarlyAbort(deps, input, slot, sid, 'request aborted after ACP session opened')
    }

    // runAcpPrompt owns the subagent tracker.
    recorder = createAttemptRecorder(deps, cfg, account, sid, false)
    beginOrchestrationTurn(input.isAux, sessionKey, sid)
    recorder.rec.family = input.family
    recorder.setTrackerSession?.(input.sessionKey)
    recorder.streamCid = sid
    recorder.rec.requestAbort = () => { recorder.rec.markAbortRequested(); if (multiplex) grant?.revoke(); proc.cancelSession(sid) }
    if (!input.isAux && sessionKey !== '') deps.registerActiveRun(sessionKey, recorder.rec)
    // Fallback path returns `null` keeping the slot held so CLI -p re-runs on the same account.
    handoff = slot.armHandoff()

    const initEv = { kind: 'init' as const, conversationId: sid, raw: { transport: 'acp' } }
    recorder.rec.append(initEv)
    input.agyOnEvent?.(initEv)

    // Watch only until the first sign of life: after that the turn is streaming and handed back immediately.
    let gateSettled = false
    let releaseGate: (value: 'stream' | 'done' | 'timeout') => void = () => {}
    gate = new Promise<'stream' | 'done' | 'timeout'>((resolve) => { releaseGate = resolve })
    const settleGate = (value: 'stream' | 'done' | 'timeout'): void => { if (!gateSettled) { gateSettled = true; releaseGate(value) } }
    const gateTimer = setTimeout(() => settleGate('timeout'), FIRST_OUTPUT_GATE_MS)
    gateTimer.unref?.()

    promptPromise = runAcpPrompt({
      pool, deps, input, recorder, proc, sid, prompt,
      hasBackgroundWork: pool.isSessionProtected(sid), sessionStatus: openedStatus,
      onFirstOutput: () => { persistInterimAcpBinding({ deps, input, recorder, sid }); settleGate('stream') },
    }).finally(grant.revoke)
    const finishGate = (): void => { clearTimeout(gateTimer); settleGate('done') }
    promptPromise.then(finishGate, finishGate)
  } catch (err) {
    grant.release()
    throw err
  }

  const started = await gate
  return settleDispatchedAcpAttempt({ pool, deps, input, recorder, slot, handoff, proc, sid, started, promptPromise, release: grant.release })
}
