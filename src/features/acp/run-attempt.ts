// Run an attempt through the persistent ACP pool and share the CLI recording lifecycle.
// Slice stderr and logs at the offsets captured before the prompt so a prior
// turn's errors cannot affect the current turn's failure classification.
import {
  Err,
  extractAgyQuotaBanner,
  isNonConsumableResultError,
  isTransportFailure,
  looksLikeAuthFailure,
  raceAbort,
  type AgyEvent,
} from '../../common/types.ts'
import { logSize, readLogSlice } from '../../host/agy-log.ts'
import type { RunRecording } from '../../host/recording.ts'
import { ensureIsolatedKeychain } from '../../host/runner.ts'
import { resolveModelSlug } from '../../host/models.ts'
import { readAccountCredential } from '../../domain/credentials/backup.ts'
import { accountTokenFilePath } from '../../domain/credentials/docs.ts'

import { supportsSshIsolation } from '../../runtime/agy/env.ts'
import { buildAgyEnv } from '../../runtime/net/account-env.ts'
import { prepareOrchestratorSettingsForAcp } from './orchestrator-prep.ts'
import { createAttemptRecorder, type AttemptDeps, type AttemptInput, type AttemptSlot } from '../../provider/attempt.ts'
import {
  createLiveQuotaController,
  reportDirectToolQuota,
} from '../../provider/quota-failover.ts'
import { SubagentTracker } from '../subagent/tracker.ts'
import { beginOrchestrationTurn, instrumentTurn } from '../orchestration/instrument.ts'

import { noteContextWindow } from './context-window.ts'
import { AcpBannerGate } from './banner-gate.ts'
import type { AcpProcess } from './client.ts'
import type { AcpSessionPool } from './pool.ts'
import type { AcpStdioMcpServer } from './session-ops.ts'
import { buildPromptFailure } from './prompt-failure.ts'
import { acpPromptResultToAgyEvent, acpUpdateToAgyEvents, createAcpStreamState } from './protocol.ts'
import { rebuildAcpSession } from './rebuild.ts'
import {
  applyThinkingOnlyNoReplyFallback,
  buildAcpPromptOutcome,
  finishAcpAttempt,
  identityFailureKind,
  isAgyFailureBanner,
  recoverAcpPromptResult,
  settleEarlyAbort,
  settleIdentityFailure,
  shouldRetryAcpOnCli,
  type AcpPromptFlags,
  type AcpPromptOutcome,
  TrailingBannerTracker,
} from './settle.ts'
export { isAgyFailureBanner, shouldSelfHealAcpResult } from './settle.ts'
import { AcpTranscriptUsageTailer, flushTranscriptUsageSamples } from './transcript-usage.ts'
import { reportAcpCacheTurn } from './cache-turn.ts'
import { bindAcpPermissionBridge, FIRST_OUTPUT_GATE_MS, firstLine, formatScheduleReleaseNotice, loadInlineAcpImages, maybeWarnRestrictedSubagent, mergeAddDirs, resolveAcpPromptBudgets } from './turn-format.ts'
import { createBackgroundWaitMonitor, persistInterimAcpBinding } from './bg-wait-notice.ts'
import { healAcpAuthOnce, isAcpPreStreamAuthError } from './auth-heal.ts'

/** Drive one prompt and classify what happened. Never settles, never cleans up. */
async function runAcpPrompt(opts: {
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
  const { deps, input, recorder, proc, sid, prompt, onFirstOutput, hasBackgroundWork, sessionStatus } = opts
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
  let trailingSawText = false
  let trailingSawThinking = false
  const banners = new TrailingBannerTracker()
  const bannerGate = new AcpBannerGate(banners)
  let failedBanner: string | undefined
  const stderrOffset = proc.stderrOffset()
  const logFile = proc.logFilePath
  const logOffset = logSize(logFile)
  const roundStderr = (): string => proc.readStderrSince(stderrOffset)
  const roundLog = (): string => (logFile === null ? '' : readLogSlice(logFile, logOffset))
  let quotaCancelled = false
  const quotaCtrl = createLiveQuotaController({
    pool: deps.pool,
    account,
    inputFamily: input.family,
    activeModel: input.activeModel,
    emitNotice: (stepKey, text) => recorder.rec.append({ kind: 'step', stepKey, stepKind: 'subagent', text, raw: {} }),
    onTriggerKill: () => {
      quotaCancelled = true
      proc.cancelSession(sid)
    },
  })
  let keepaliveTurn: (() => void) | null = null
  const subTracker = !input.isAux && sid !== ''
    ? new SubagentTracker({
        conversationId: sid,
        sessionKey: input.sessionKey,
        resumed: Boolean(input.binding?.conversationId),
        accountHome: recorder.rec.accountHome,
        log: deps.log,
        onEvent: (ev) => wiring.onEvent(ev),
        onQuotaExhausted: (info) => quotaCtrl.handleQuotaExhausted(info),
        noteActivity: () => keepaliveTurn?.(),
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
  const flushTranscriptUsage = (): number =>
    flushTranscriptUsageSamples(
      usageTailer,
      (ev) => recorder.rec.append(ev),
      (s) => wiring.noteTranscriptSample(s),
    )

  const unbindPermission = bindAcpPermissionBridge(proc, sid, input, deps, streamState.dshApprovalRejections)
  let warnedRestrictedSubagent = false
  try {
    subTracker?.start()
    bgWait?.start()
    const { idleMs, longToolIdleMs, maxTurnMs, scheduleReleaseMs } = resolveAcpPromptBudgets(cfg, input)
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
        if (ev.stepKind === 'text' && ev.text.trim() !== '') {
          sawText = true
          trailingSawText = true
        } else if (ev.stepKind === 'thinking' && ev.text.trim() !== '') {
          sawThinking = true
          trailingSawThinking = true
        } else if (ev.stepKind === 'tool') {
          sawTools = true
          trailingSawText = false
          trailingSawThinking = false
          if (!cfg.nativeSubagents && !input.isAux) {
            warnedRestrictedSubagent = maybeWarnRestrictedSubagent(ev.tool?.name, recorder.rec, warnedRestrictedSubagent, deps.log)
          }
        }
      }
      recorder.rec.append(ev)
      bgWait?.noteEvent(ev)
      wiring.noteStep(ev, update)
      input.agyOnEvent?.(ev)
      reportDirectToolQuota(quotaCtrl, ev)
    }
    const flushBannerGate = () => {
      for (const item of bannerGate.flush()) emitEvent(item.ev, item.update)
    }
    const runOnePrompt = (promptText: string, includeImages: boolean) =>
      proc.prompt({
        sessionId: sid,
        text: promptText,
        ...(includeImages && inlineImages.length > 0 ? { images: inlineImages } : {}),
        timeoutMs: idleMs,
        idleTimeoutMs: idleMs,
        longToolIdleMs,
        maxTurnMs,
        onKeepaliveReady: (trigger) => { keepaliveTurn = trigger },
        ...(hasBackgroundWork ? { hasBackgroundWork: true } : {}),
        ...(scheduleReleaseMs > 0 ? { scheduleReleaseMs } : {}),
        onScheduleRelease: ({ delayMs }) => {
          const { secs, text } = formatScheduleReleaseNotice(delayMs)
          recorder.rec.append({ kind: 'step', stepKey: `acp-schedule-release-${secs}s`, stepKind: 'subagent', text, state: 'DONE', raw: { kind: 'schedule-release', delayMs } })
          deps.log?.(`acp: released the turn for a pending one-shot schedule (${secs}s); background wakeup will re-open it`)
        },
        ...(input.signal ? { signal: input.signal } : {}),
        onUpdate: (update) => {
          const updateKind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
          if (updateKind === 'tool_call' || updateKind === 'tool_call_update' || updateKind === 'usage_update') {
            flushTranscriptUsage()
          }
          wiring.noteUpdate(update)
          for (const ev of acpUpdateToAgyEvents(sid, update, streamState)) {
            emittedAny = true
            for (const item of bannerGate.push(ev, update)) {
              emitEvent(item.ev, item.update)
            }
          }
        },
      })
    let result = await runOnePrompt(prompt, true)
    flushBannerGate()
    subTracker?.flush()
    // Flush async transcript.jsonl usage entries before falling back to envelope usage.
    if (usageTailer) {
      for (let attempt = 0; attempt < 4 && flushTranscriptUsage() === 0; attempt++) {
        await new Promise((r) => setTimeout(r, 40))
      }
    }
    let liveQf = quotaCtrl.failoverState()
    if (liveQf !== null) {
      throw new Error(liveQf.rawErrorText)
    }
    const isCancelled = () => recorder.rec.isAbortRequested || result.stopReason === 'cancelled' || result.stopReason === 'canceled'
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
      })
    }
    const quotaBanner = resEv.kind === 'result' ? (extractAgyQuotaBanner(resEv.response) ?? extractAgyQuotaBanner(resEv.error)) : undefined
    if (quotaBanner !== undefined) throw new Error(quotaBanner)
    if (!quotaCancelled && isCancelled()) {
      return buildAcpPromptOutcome({ kind: 'aborted', code: Err.AGY_ERROR, message: 'ACP prompt cancelled' }, startedAt, roundStderr(), quotaCtrl.cooledFamilies())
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
    // An empty end_turn (or failure banner only) is not a valid reply; a
    // tool-only turn still succeeds. Check agy logs for transport/auth causes.
    const textOnly = streamState.accumulatedText.trim()
    if (!sawRealOutput) {
      const errText = roundStderr()
      const logText = roundLog()
      const combined = `${errText} ${logText}`
      const transport = isTransportFailure({
        rawErrText: errText,
        authFailureText: '',
        stderrTail: errText,
        stdoutHead: '',
        runLogText: logText,
      })
      if (transport) throw new Error(`ACP prompt returned an empty turn: ${firstLine(combined) || 'transport failure'}`)
      if (looksLikeAuthFailure(combined)) {
        throw new Error(`ACP prompt returned an empty turn (authentication): ${firstLine(combined)}`)
      }
      if (danglingBanner !== null) failedBanner = danglingBanner
      throw new Error(`ACP prompt returned an empty turn: ${firstLine(textOnly) || 'agy produced no output for this request'}`)
    }
    return buildAcpPromptOutcome(null, startedAt, roundStderr(), quotaCtrl.cooledFamilies())
  } catch (err) {
    subTracker?.flush()
    if (!input.signal?.aborted && !recorder.rec.isAbortRequested) {
      bannerGate.flush()
      failedBanner ??= banners.current ?? undefined
    }
    // Classification lives in ./prompt-failure.ts: it only reads evidence.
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
    })
  } finally {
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
): Promise<RunRecording | null> {
  const { cfg, account, sessionKey, workspaceRoot } = input
  if (input.signal?.aborted) {
    return settleEarlyAbort(deps, input, slot, input.binding?.conversationId ?? null, 'request aborted before ACP session opened')
  }

  if (account && account.dir) {
    ensureIsolatedKeychain(account.dir)
    if (!account.systemHome) readAccountCredential(accountTokenFilePath(account, account.dir), deps.log)
  }
  const env = buildAgyEnv({
    ...(account === undefined ? {} : { account }),
    cfg,
    ...(sessionKey === '' ? {} : { sessionId: sessionKey }),
    telemetryFlags: cfg.disableTelemetry,
  })
  if (input.bridgeRoute) env.DSH_MCP_ROUTE = input.bridgeRoute
  else delete env.DSH_MCP_ROUTE

  // Persist orchestrator seats into `<home>/.gemini/antigravity-cli/settings.json` (#204).
  let settingsTag: string | undefined
  if (!input.isAux) {
    const prep = prepareOrchestratorSettingsForAcp({
      cfg,
      activeModel: input.activeModel,
      account,
      ...(deps.log === undefined ? {} : { log: deps.log }),
    })
    if (!prep.ok) return null
    settingsTag = prep.settingsTag
  }

  // Refresh/sync credentials before spawn unless already pre-refreshed for this account.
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
  let agyVer = deps.agyVersion?.() ?? null
  if (process.platform === 'win32' && account?.dir && !account.systemHome && agyVer === null && deps.resolveAgyVersion) {
    agyVer = await raceAbort(deps.resolveAgyVersion(), input.signal, 'aborted').catch(() => null)
  }
  const usesSharedSlot =
    process.platform === 'win32'
    && !(account?.dir && !account.systemHome && supportsSshIsolation(agyVer))
  // Gate 2 allows one self-heal on wrong-account mismatch, plus one retry after pre-stream auth refresh.
  let identityRetried = false
  let authRetried = false
  for (;;) {
    try {
      const mergedSessionDirs = mergeAddDirs(input.addDirs, cfg.addDirs)
      const procAddDirs = mergeAddDirs(cfg.mediaDir !== '' ? [cfg.mediaDir] : [], cfg.addDirs)
      proc = pool.acquireProcess({
        bin: input.bin,
        cwd: workspaceRoot,
        env,
        ...(account ? { accountId: account.id } : {}),
        mode: input.permissionMode,
        sandbox: input.sandbox ?? cfg.sandbox,
        agent: (input.agent ?? cfg.agent).trim(),
        ...(procAddDirs.length > 0 ? { addDirs: procAddDirs } : {}),
        preemptAutoUpdate: cfg.suppressAgyAutoUpdate,
        ...(account?.email ? { expectedEmail: account.email } : {}),
        ...(account?.dir && !account.systemHome ? { expectedIsolated: true } : {}),
        ...(settingsTag === undefined ? {} : { settingsTag }),
        usesSharedSlot,
      })
      const resumeId = input.persistBinding ? input.binding?.conversationId : undefined
      // Returning to the original cwd preserves agy's system-prompt prefix and
      // keeps Google prompt cache hit rate high across turns.
      const sessionCwd = resumeId && input.binding?.cwd ? input.binding.cwd : workspaceRoot
      const opened = await proc.openSession({
        cwd: sessionCwd,
        ...(resumeId ? { resumeId } : {}),
        addDirs: mergedSessionDirs,
        ...(mcpServers ? { mcpServers } : {}),
        model: resolveModelSlug(input.activeModel || cfg.defaultModel),
        ...(input.effort ? { effort: input.effort } : {}),
        mode: input.permissionMode,
        ...(input.systemPromptAppend ? { systemPromptAppend: input.systemPromptAppend } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      })
      sid = opened.sessionId
      openedStatus = opened.resumeFailed ? 'rebuilt' : opened.status
      if (opened.resumeFailed) {
        const rebuilt = await rebuildAcpSession({ deps, input, proc, previousSid: sid, workspaceRoot, ...(mcpServers ? { mcpServers } : {}) })
        sid = rebuilt.sid
        prompt = rebuilt.prompt
      }
      const verifiedTier = opened.planTier ?? proc.observedPlanTier
      if (account && verifiedTier !== undefined) {
        deps.pool?.setAccountPlanTier?.(account.id, verifiedTier, 'acp')
      }
      if (Array.isArray(proc.advertisedModelIds) && proc.advertisedModelIds.length > 0) {
        deps.onAcpModels?.(proc.advertisedModelIds, account?.id)
      }
      break
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (input.signal?.aborted) {
        return settleEarlyAbort(deps, input, slot, input.binding?.conversationId ?? null, msg)
      }
      const identityFailure = identityFailureKind(msg)
      // mismatch = another account in the log (AUTH); unproven = userinfo died on the network (NETWORK).
      if (identityFailure !== null && !identityRetried && account && deps.reinstallCredentialSlot) {
        identityRetried = true
        deps.log?.(`${msg} — reinstalling the credential slot and retrying the ACP process once`)
        pool.discardProcess(proc)
        if (deps.reinstallCredentialSlot(account)) continue
        return await settleIdentityFailure(deps, input, slot, sid || null, msg, identityFailure)
      }
      if (identityFailure !== null) {
        deps.log?.(`${msg} — ${identityFailure === 'mismatch' ? 'refusing to run on the wrong account' : 'retrying without quarantining the account'}`)
        pool.discardProcess(proc)
        return await settleIdentityFailure(deps, input, slot, sid || null, msg, identityFailure)
      }
      if (isAcpPreStreamAuthError(msg)) {
        pool.discardProcess(proc)
        if (!authRetried && account) {
          authRetried = true
          deps.log?.(`acp pre-stream auth failure (${msg}) — discarding process, refreshing credentials for ${account.alias || account.id}, and retrying once`)
          if (await healAcpAuthOnce({ deps, account, usesSharedSlot })) continue
        }
        deps.log?.(`acp pre-stream auth failure (${msg}) — discarded unauthenticated process, falling back to CLI -p`)
        return null
      }
      if (!proc.isAlive() || proc.sessionCount === 0) pool.discardProcess(proc)
      deps.log?.(`acp pre-stream failure (${msg}) — falling back to CLI -p transport`)
      return null
    }
  }

  if (input.signal?.aborted) {
    proc.cancelSession(sid)
    return settleEarlyAbort(deps, input, slot, sid, 'request aborted after ACP session opened')
  }

  // Subagent tracking is owned solely by `runAcpPrompt`'s `subTracker` (with quotaCtrl + wiring);
  // passing `false` here prevents spawning a duplicate tracker on every ACP turn.
  const recorder = createAttemptRecorder(deps, cfg, account, sid, false)
  beginOrchestrationTurn(input.isAux, sessionKey, sid)
  recorder.rec.family = input.family
  recorder.setTrackerSession?.(input.sessionKey)
  recorder.streamCid = sid
  recorder.rec.requestAbort = () => {
    recorder.rec.markAbortRequested()
    proc.cancelSession(sid)
  }
  if (!input.isAux && sessionKey !== '') {
    deps.registerActiveRun(sessionKey, recorder.rec)
  }
  // Fallback path returns `null` keeping the slot held so CLI -p re-runs on the same account.
  const handoff = slot.armHandoff()

  const initEv = { kind: 'init' as const, conversationId: sid, raw: { transport: 'acp' } }
  recorder.rec.append(initEv)
  input.agyOnEvent?.(initEv)

  // Watch only until the first sign of life: after that the turn is genuinely
  // streaming and must be handed back immediately.
  let gateSettled = false
  let releaseGate: (value: 'stream' | 'done' | 'timeout') => void = () => {}
  const gate = new Promise<'stream' | 'done' | 'timeout'>((resolve) => {
    releaseGate = resolve
  })
  const settleGate = (value: 'stream' | 'done' | 'timeout'): void => {
    if (gateSettled) return
    gateSettled = true
    releaseGate(value)
  }
  const gateTimer = setTimeout(() => settleGate('timeout'), FIRST_OUTPUT_GATE_MS)
  gateTimer.unref?.()

  const promptPromise = runAcpPrompt({
    deps,
    input,
    recorder,
    proc,
    sid,
    prompt,
    hasBackgroundWork: pool.isSessionProtected(sid),
    sessionStatus: openedStatus,
    onFirstOutput: () => {
      persistInterimAcpBinding({ deps, input, recorder, sid })
      settleGate('stream')
    },
  })
  const finishGate = (): void => {
    clearTimeout(gateTimer)
    settleGate('done')
  }
  promptPromise.then(finishGate, finishGate)

  const isTurnPoisoned = (res: AcpPromptOutcome): boolean =>
    res.failure?.code === Err.TIMEOUT || (typeof proc.hasPendingPromptFor === 'function' ? proc.hasPendingPromptFor(sid) : proc.isBusy)
  const retirePoisonedProc = (res: AcpPromptOutcome): void => {
    if (!isTurnPoisoned(res)) return
    if (res.failure?.code === Err.TIMEOUT || proc.hasPendingPromptFor?.(sid)) proc.cancelSession?.(sid)
    pool.retireProcess(proc, res.failure?.code === Err.TIMEOUT ? 'timeout' : 'busy-leftover')
  }

  const started = await gate
  if (started === 'done') {
    const result = await promptPromise
    // Drop dead pre-output processes and let the caller re-run over CLI -p.
    if (result.failure !== null && shouldRetryAcpOnCli(result, input.signal?.aborted)) {
      deps.log?.(`acp turn produced no output (${result.failure.code}) — retiring process and retrying over CLI -p`)
      recorder.stop()
      deps.unregisterActiveRun(sessionKey, recorder.rec)
      result.failure && recorder.rec.settle(result.failure)
      pool.retireProcess(proc, 'empty-fallback')
      return null
    }
    handoff?.onFirstEvent()
    retirePoisonedProc(result)
    await finishAcpAttempt({ pool, deps, input, recorder, slot, proc, sid, result })
    return recorder.rec
  }

  handoff?.onFirstEvent()
  void promptPromise
    .then((result) => {
      retirePoisonedProc(result)
      return finishAcpAttempt({ pool, deps, input, recorder, slot, proc, sid, result })
    })
    .catch((e: unknown) => {
      recorder.stop()
      deps.unregisterActiveRun(sessionKey, recorder.rec)
      slot.releaseOnce()
      deps.clearInFlightPrompt(sessionKey, input.prompt)
      recorder.rec.settle({ kind: 'error', code: Err.AGY_ERROR, message: String(e) })
    })
  return recorder.rec
}
