// Cohesive streamAttempt phases extracted from AgyAdapter (adapter.ts):
// continuation span resume, TAT rate-limit spacing, session steer/debounce
// ownership, and AttemptDeps/AttemptInput assembly. Every function stays <= 120 lines.
import { LlmError, type Message, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { isGeminiAppCompatibleModel } from '../common/gemini-app-models.ts'
import { geminiAppAccountId } from '../common/gemini-app-types.ts'
import type { AgyGenerateOptions, BridgeLease } from '../common/protocol.ts'
import { defaultPoolData, modelFamilyOf, type ManagedAccount, type ModelFamily, type RouteTier } from '../common/pool-types.ts'
import { Err, type PluginConfig } from '../common/types.ts'
import { resolveUnifiedChannelRoute } from '../domain/accounts/waterfall.ts'
import { selectEligibleGeminiAppAccount } from '../domain/gemini-app/pool.ts'
import { resolveModelSlug } from '../domain/models/parse.ts'
import type { AgyAdapterDeps, GeminiAppBridge } from '../provider/adapter-contract.ts'
import { resolveAttemptOverrides, waitForRunSettle, type AttemptDeps, type AttemptInput } from '../provider/attempt.ts'
import type { CallContext } from '../provider/call-context.ts'
import type { FailoverBudget } from '../provider/failover-budget.ts'
import type { StatusNoticeBlock } from '../provider/notices.ts'
import type { PromptPlan } from '../provider/prompt.ts'
import { isPeerNotice, sourceKindRulesOf } from '../common/source-kinds.ts'
import { promptBudgetBytes } from '../provider/prompt-budget.ts'
import { bindingWatermarks } from '../provider/prompt-binding.ts'
import {
  INTERRUPTION_NOTICE,
  MID_TURN_STEER_NOTICE,
  hasNewHumanTask,
  currentTurnInputs,
  promptIdentity,
  withInterruptionNotice,
  withMidTurnSteerNotice,
} from '../provider/prompt-identity.ts'
import { isRevivableFailure } from '../provider/retry-policy.ts'
import { driveSpan as driveSpanImpl } from '../provider/span.ts'
import type { SpawnLimiter } from '../provider/spawn-limiter.ts'
import { plannedWatermarks } from '../provider/system-budget.ts'
import type { SessionBinding } from '../common/session-binding.ts'
import type { ActiveRunTracker } from './active-runs.ts'
import type { GoalContext } from './dsh-goal.ts'
import type { BridgeToolSupport } from './host-tools.ts'
import { steerLiveRun } from './native-steer.ts'
import type { RunRecording } from './recording.ts'

export interface ActiveSessionPromptEntry {
  prompt: string
  startedAt: number
  inFlight: boolean
}

export async function* tryResumeContinuation(opts: {
  deps: AgyAdapterDeps
  continuation: { runId: string; eventIndex: number }
  mirrorTools: boolean
  hasToolSupport: boolean
  isCodeMode: boolean
  goalContext: GoalContext | null
  bridgeTools: BridgeToolSupport
  signal: AbortSignal | undefined
  sessionKey: string
  lease: BridgeLease | undefined
  claimFailover: (sessionKey: string, code: string | undefined) => boolean
  sharesSingleEgress: () => boolean
  warnOnce: (key: string, msg: string) => void
}): AsyncGenerator<StreamChunk, boolean, void> {
  const rec = opts.deps.runs.get(opts.continuation.runId)
  if (rec !== undefined && !rec.isSettled && rec.hasResult && !rec.hasConsumableResult && !opts.signal?.aborted) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, 3_500)
      timer.unref?.()
      opts.signal?.addEventListener('abort', done, { once: true })
      void rec.whenSettled().then(done, done)
    })
  }
  const deadFailure = rec !== undefined && rec.isSettled ? rec.failureInfo : null
  const mirrorLive = opts.mirrorTools && opts.hasToolSupport && (opts.deps.isMirrorToolAvailable?.(opts.sessionKey) ?? true)
  const deadNoResult = rec !== undefined && rec.isSettled && deadFailure === null
    && !rec.hasFinishableEventFrom(opts.continuation.eventIndex + 1, mirrorLive)
  const deadRevivable = deadFailure !== null && isRevivableFailure(deadFailure.code)
  if (rec !== undefined && !deadNoResult && !deadRevivable && !(deadFailure !== null && opts.claimFailover(opts.sessionKey, deadFailure.code))) {
    opts.lease?.resume()
    const telemetry: StreamChunk[] = []
    let finish: (StreamChunk & { type: 'finish' }) | null = null
    let emittedContent = false
    for await (const chunk of driveSpanImpl(
      opts.deps,
      rec,
      opts.continuation.eventIndex + 1,
      opts.mirrorTools && opts.hasToolSupport,
      opts.isCodeMode,
      opts.goalContext,
      opts.bridgeTools,
      opts.signal,
      undefined,
      false,
      opts.sessionKey,
    )) {
      if (chunk.type === 'finish') { finish = chunk; continue }
      if (chunk.type === 'usage') { telemetry.push(chunk); continue }
      emittedContent = true
      yield chunk
    }
    if (finish !== null && finish.reason.kind === 'error' && !emittedContent && rec.isSettled) {
      const f = rec.failureInfo
      if (f !== null && (isRevivableFailure(f.code) || opts.claimFailover(opts.sessionKey, f.code))) {
        opts.deps.runs.forget(opts.continuation.runId)
        opts.warnOnce(
          'dead-continuation:' + opts.continuation.runId,
          'agy run ' + opts.continuation.runId + ' settled in ' + f.code + ' — retrying this step instead of replaying it'
            + (isRevivableFailure(f.code) ? ' with a fresh process' : (f.code === Err.NETWORK && opts.sharesSingleEgress() ? ' on the same account (shared egress)' : ' on another account')),
        )
        return false
      }
    }
    for (const chunk of telemetry) yield chunk
    if (finish !== null) yield finish
    if (!rec.isSettled && !rec.isAbortRequested && !opts.signal?.aborted) opts.lease?.hold?.(rec.whenSettled())
    return true
  }
  if (rec !== undefined) {
    opts.deps.runs.forget(opts.continuation.runId)
    opts.warnOnce(
      'dead-continuation:' + opts.continuation.runId,
      deadNoResult
        ? 'agy run ' + opts.continuation.runId + ' settled without a consumable result — retrying this step instead of replaying it'
        : 'agy run ' + opts.continuation.runId + ' settled in ' + (deadFailure?.code ?? '') + ' — retrying this step instead of replaying it'
          + (deadRevivable ? ' with a fresh process' : (deadFailure?.code === Err.NETWORK && opts.sharesSingleEgress() ? ' on the same account (shared egress)' : ' on another account')),
    )
  } else {
    opts.warnOnce(
      'stale-continuation:' + opts.continuation.runId,
      'agy run ' + opts.continuation.runId + ' is no longer available in memory (server restarted?) — falling back to fresh turn prompt assembly',
    )
  }
  return false
}

export async function reserveRateLimitSpacing(
  spawnLimiter: SpawnLimiter,
  rateLimitPerMinute: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (rateLimitPerMinute <= 0) return
  const { delayMs, slotAt } = spawnLimiter.reserveRateLimitSlot(rateLimitPerMinute)
  if (delayMs <= 0) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    const onAbort = () => {
      clearTimeout(timer)
      spawnLimiter.cancelRateLimitSlot(slotAt)
      reject(new LlmError('aborted during rate-limit spacing', Err.AGY_ERROR))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function preemptLiveRun(opts: {
  activeRuns: ActiveRunTracker
  sessionKey: string
  liveRun: NonNullable<ReturnType<ActiveRunTracker['get']>>
  account: ManagedAccount | undefined
  plan: PromptPlan
  cfg: PluginConfig
  messages: readonly Message[]
  isAux: boolean
  prompt: string
  binding: SessionBinding | undefined
  log: AgyAdapterDeps['log'] | undefined
  warnOnce: (key: string, msg: string) => void
}): Promise<{ prompt: string; binding: SessionBinding | undefined }> {
  let { prompt, binding } = opts
  const { liveRun } = opts
  if (liveRun.hasResult) {
    const exited = await waitForRunSettle(liveRun, 1_500)
    if (!exited) opts.log?.('previous agy run did not exit within 1.5s after producing its result — preempting it')
  }
  const wasConsumable = liveRun.hasConsumableResult
  const inputs = currentTurnInputs(opts.messages, 0, sourceKindRulesOf(opts.cfg))
  const sameTurnSteer = !wasConsumable && !binding?.interrupted && inputs.length >= 2
  if (!liveRun.isSettled) {
    const liveCid = (liveRun.accountHome ?? '') === (opts.account?.dir ?? '') ? liveRun.conversationId : null
    if (!wasConsumable && !sameTurnSteer) {
      if (liveCid !== null && binding === undefined && !opts.isAux && opts.plan.sessionAccountKey !== '') {
        binding = {
          conversationId: liveCid,
          lastMessageCount: Math.max(0, opts.plan.lastAssistantIdx + 1),
          updatedAt: Date.now(),
          model: opts.plan.currentModel,
          interrupted: true,
        }
      } else if (binding !== undefined) {
        binding.interrupted = true
      }
    } else if (sameTurnSteer && liveCid !== null && binding === undefined && !opts.isAux && opts.plan.sessionAccountKey !== '') {
      binding = {
        conversationId: liveCid,
        lastMessageCount: opts.messages.length,
        ...bindingWatermarks(opts.messages, undefined),
        updatedAt: Date.now(),
        model: opts.plan.currentModel,
      }
    }
    if (sameTurnSteer) opts.activeRuns.supersede(opts.sessionKey, liveRun)
    liveRun.markAbortRequested()
    liveRun.requestAbort?.()
    const exited = await waitForRunSettle(liveRun, 3_500)
    if (!exited) {
      opts.warnOnce(
        'settle-timeout:' + opts.sessionKey,
        'the preempted agy run did not exit within 3.5s — starting the replacement anyway; its late write-back is ignored because the newer run owns the session',
      )
    }
    if (!wasConsumable) {
      if (sameTurnSteer) {
        if (!isPeerNotice(inputs.at(-1)) && !prompt.includes(MID_TURN_STEER_NOTICE)) {
          prompt = withMidTurnSteerNotice(prompt, promptBudgetBytes(opts.cfg))
        }
      } else if (!prompt.includes(INTERRUPTION_NOTICE)) {
        prompt = withInterruptionNotice(prompt, promptBudgetBytes(opts.cfg))
      }
    }
  }
  return { prompt, binding }
}

export async function* acquireSessionOwnership(opts: {
  deps: AgyAdapterDeps
  activeSessionPrompts: Map<string, ActiveSessionPromptEntry>
  activeRuns: ActiveRunTracker
  noticeBlock: StatusNoticeBlock
  cfg: PluginConfig
  messages: readonly Message[]
  account: ManagedAccount | undefined
  activeModel: string
  plan: PromptPlan
  prompt: string
  binding: SessionBinding | undefined
  sessionKey: string
  isAux: boolean
  mirrorTools: boolean
  hasToolSupport: boolean
  isCodeMode: boolean
  goalContext: GoalContext | null
  bridgeTools: BridgeToolSupport
  signal: AbortSignal | undefined
  lease: BridgeLease | undefined
  warnOnce: (key: string, msg: string) => void
}): AsyncGenerator<StreamChunk, { handled: true } | { handled: false; prompt: string; binding: SessionBinding | undefined }, void> {
  let prompt = opts.prompt
  let binding = opts.binding
  const now = Date.now()
  if (opts.activeSessionPrompts.size > 100) {
    for (const [k, v] of opts.activeSessionPrompts) {
      if (now - v.startedAt >= 30_000) opts.activeSessionPrompts.delete(k)
    }
  }
  const prevPrompt = opts.activeSessionPrompts.get(opts.sessionKey)
  const liveRun = opts.activeRuns.get(opts.sessionKey)
  const runLive = liveRun !== undefined && !liveRun.isSettled && !liveRun.isAbortRequested
  const identity = promptIdentity(prompt)
  const sourceRules = sourceKindRulesOf(opts.cfg)
  const lifecycleHop = !hasNewHumanTask(opts.messages, sourceRules)
    && !opts.messages.slice(opts.plan.lastAssistantIdx + 1).some(isPeerNotice)
  const samePrompt = prevPrompt !== undefined && (prevPrompt.prompt === identity || lifecycleHop)
  const redriveLiveRun = async function* (run: RunRecording, from: number): AsyncGenerator<StreamChunk, void, void> {
    opts.activeSessionPrompts.set(opts.sessionKey, { prompt: identity, startedAt: now, inFlight: true })
    opts.lease?.resume()
    yield* opts.noticeBlock.close()
    yield* driveSpanImpl(opts.deps, run, from, opts.mirrorTools && opts.hasToolSupport, opts.isCodeMode, opts.goalContext, opts.bridgeTools, opts.signal, undefined, false, opts.sessionKey, opts.noticeBlock.nextBlockIndex)
    if (!run.isSettled && !run.isAbortRequested && !opts.signal?.aborted) opts.lease?.hold?.(run.whenSettled())
  }
  if (runLive && samePrompt) {
    const rescueFrom = liveRun.lastCutIndex !== null ? liveRun.lastCutIndex + 1 : null
    if (rescueFrom !== null) {
      opts.deps.log?.(
        (lifecycleHop ? 'lifecycle-continuation rescue: no new human turn for live agy run ' : 'duplicate-debounce rescue: identical prompt for a live agy run ')
          + liveRun.runId + ' — re-driving from event ' + rescueFrom + ' instead of throwing BUSY',
      )
      yield* redriveLiveRun(liveRun, rescueFrom)
      return { handled: true }
    }
    throw new LlmError(
      lifecycleHop
        ? 'Duplicate request ignored: a harness continuation arrived while the same request is still running for this session.'
        : 'Duplicate request ignored: an identical request is already running for this session.',
      Err.BUSY,
    )
  }
  if (
    samePrompt &&
    prevPrompt !== undefined &&
    prevPrompt.inFlight &&
    liveRun === undefined &&
    now - prevPrompt.startedAt < 2_000
  ) {
    throw new LlmError(
      'Duplicate request ignored: an identical request is already running for this session.',
      Err.BUSY,
    )
  }
  if (runLive && !samePrompt && await steerLiveRun({
    liveRun, account: opts.account, activeModel: opts.activeModel, plan: opts.plan,
    messages: opts.messages, binding, isAux: opts.isAux, log: opts.deps.log, sourceRules,
  })) {
    yield* redriveLiveRun(liveRun, (liveRun.lastCutIndex ?? -1) + 1)
    return { handled: true }
  }
  if (runLive && !samePrompt) {
    const res = await preemptLiveRun({
      activeRuns: opts.activeRuns,
      sessionKey: opts.sessionKey,
      liveRun,
      account: opts.account,
      plan: opts.plan,
      cfg: opts.cfg,
      messages: opts.messages,
      isAux: opts.isAux,
      prompt,
      binding,
      log: opts.deps.log,
      warnOnce: opts.warnOnce,
    })
    prompt = res.prompt
    binding = res.binding
  }
  if (liveRun !== undefined && !liveRun.isSettled && liveRun.isAbortRequested) await waitForRunSettle(liveRun, 1_500)
  opts.activeSessionPrompts.set(opts.sessionKey, { prompt: identity, startedAt: now, inFlight: true })
  return { handled: false, prompt, binding }
}

export function buildAttemptDispatch(opts: {
  deps: AgyAdapterDeps
  activeRuns: ActiveRunTracker
  failover: FailoverBudget
  spawnLimiter: SpawnLimiter
  lastAccountSpawnTime: Map<string, number>
  minSpawnIntervalMs: number
  sharesSingleEgress: () => boolean
  clearInFlightPrompt: (sessionKey: string, prompt: string) => void
  options: AgyGenerateOptions
  cfg: PluginConfig
  ctx: CallContext
  agyPermissionMode: PluginConfig['permissionMode']
  account: ManagedAccount | undefined
  model: string
  activeModel: string
  effort: string | undefined
  family: ModelFamily
  routeTier?: RouteTier
  prompt: string
  binding: SessionBinding | undefined
  plan: PromptPlan
  planPrompt: (fresh: boolean, cli?: boolean) => Promise<PromptPlan>
  lease: BridgeLease | undefined
  compactionResume?: boolean
}): { attemptDeps: AttemptDeps; attemptInput: AttemptInput } {
  const { deps, options, cfg, ctx } = opts
  const attemptDeps: AttemptDeps = {
    acquire: (signal?: AbortSignal) => deps.acquire(signal),
    pool: deps.pool, runs: deps.runs, store: deps.store, log: deps.log,
    onParser: deps.onParser, onRun: deps.onRun,
    ...(deps.geminiKeys === undefined ? {} : { geminiKeys: deps.geminiKeys }),
    ...(deps.onAccountUsed === undefined ? {} : { onAccountUsed: deps.onAccountUsed }),
    ...(deps.ensureFreshToken === undefined ? {} : { ensureFreshToken: deps.ensureFreshToken }),
    clearInFlightPrompt: (key, sent) => opts.clearInFlightPrompt(key,
      opts.lease && cfg.mcpConfigScope === 'acp' && key === ctx.sessionKey ? opts.prompt : sent),
    ...opts.activeRuns.attemptHooks(),
    noteNetworkFailure: (key: string) => opts.failover.noteNetworkFailure(key),
    clearNetworkStreak: (key: string) => opts.failover.clearNetworkStreak(key),
    dropFailoverBudget: (key: string) => opts.failover.dropBudget(key),
    clearRateLimitFailover: (key: string) => opts.failover.clearRateLimit(key),
    sharesSingleEgress: opts.sharesSingleEgress,
    lastAccountSpawnTime: opts.lastAccountSpawnTime,
    minSpawnIntervalMs: opts.minSpawnIntervalMs,
    spawnLimiter: opts.spawnLimiter,
    ...(deps.runAcp === undefined ? {} : { runAcp: deps.runAcp }),
    ...(deps.bindBridgeRoute === undefined ? {} : { bindBridgeRoute: deps.bindBridgeRoute }),
    ...(deps.agyVersion === undefined ? {} : { agyVersion: deps.agyVersion }),
    ...(deps.resolveAgyVersion === undefined ? {} : { resolveAgyVersion: deps.resolveAgyVersion }),
    ...(deps.backgroundObserver === undefined ? {} : { backgroundObserver: deps.backgroundObserver }),
    ...(deps.appendAcpNotice === undefined ? {} : { appendAcpNotice: deps.appendAcpNotice }),
    ...(deps.noteAcpReport === undefined ? {} : { noteAcpReport: deps.noteAcpReport }),
    ...(deps.reinstallCredentialSlot === undefined ? {} : { reinstallCredentialSlot: deps.reinstallCredentialSlot }),
    ...(deps.hasPendingHumanSteer === undefined ? {} : { hasPendingHumanSteer: deps.hasPendingHumanSteer }),
    ...(deps.subscribeHumanSteer === undefined ? {} : { subscribeHumanSteer: deps.subscribeHumanSteer }),
  }
  const attemptInput: AttemptInput = {
    bridgeRoute: opts.lease?.bind(JSON.stringify([
      opts.account?.id,
      ctx.permissionMode,
      options.agyTransport ?? cfg.transport,
      options.agySandbox ?? cfg.sandbox,
      options.agyAgent ?? cfg.agent,
      cfg.mcpBridgeScope,
      cfg.mcpToolAllowlist,
      ...(cfg.mcpNativeWeb ? ['native-web'] : []),
    ])),
    ...(opts.lease?.sealTurn ? { bridgeTurn: opts.lease.sealTurn() } : {}),
    askBridge: !ctx.isAux && cfg.askQuestionBridge ? (deps.getAskBridge?.() ?? null) : null,
    cfg,
    bin: ctx.bin,
    permissionMode: opts.agyPermissionMode,
    sessionKey: ctx.sessionKey,
    workspaceRoot: ctx.workspaceRoot,
    isAux: ctx.isAux,
    isBackgroundAux: ctx.isCompaction || ctx.isTitle || ctx.isReview || ctx.isCustomAux,
    account: opts.account,
    prompt: opts.prompt,
    model: opts.model,
    activeModel: opts.activeModel,
    effort: opts.effort,
    addDirs: opts.plan.addDirs,
    persistBinding: opts.plan.persistBinding,
    ...(opts.compactionResume ? { compactionResume: true } : {}),
    binding: opts.binding,
    messages: options.messages,
    newlySentImageIds: opts.plan.newlySentImageIds,
    systemWatermarks: plannedWatermarks(opts.plan),
    freshPromptPlan: cfg.forwardSystemPrompt || opts.plan.nextSnapshotHashes ? () => opts.planPrompt(true) : undefined,
    cliPromptPlan: opts.lease && cfg.mcpConfigScope === 'acp' && (options.agyTransport ?? cfg.transport) === 'acp'
      ? (fresh) => opts.planPrompt(fresh, true) : undefined,
    ...(opts.plan.stagedImages.length > 0 ? { stagedImages: opts.plan.stagedImages } : {}),
    sessionAccountKey: opts.plan.sessionAccountKey,
    family: opts.family,
    ...(opts.routeTier === undefined ? {} : { routeTier: opts.routeTier }),
    signal: options.signal,
    agyOnEvent: options.agyOnEvent,
    ...(options.agyQuotaModel === undefined ? {} : { quotaModel: options.agyQuotaModel }),
    ...(options.agyAvoidAccountIds === undefined ? {} : { avoidAccountIds: options.agyAvoidAccountIds }),
    ...resolveAttemptOverrides(options, cfg),
  }
  return { attemptDeps, attemptInput }
}

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (err instanceof LlmError && err.code === 'ABORTED') return true
  return err instanceof Error && err.name === 'AbortError'
}

function peekUnifiedRouteDecision(
  deps: AgyAdapterDeps,
  effective: AgyGenerateOptions,
  geminiApp: GeminiAppBridge,
  avoidIds: readonly string[],
) {
  const cfg = deps.getConfig()
  const rawModel = resolveModelSlug(effective.model)
  const model = rawModel !== '' ? rawModel : cfg.defaultModel
  const rawPool = deps.pool?.getPoolData?.(cfg.proxyUrl?.trim() || undefined)
  const poolData = deps.pool
    ? { ...defaultPoolData(), ...(rawPool ?? {}), accounts: [...(rawPool?.accounts ?? deps.pool.getAccounts?.() ?? [])] }
    : undefined
  const keyPool = deps.geminiKeys?.getPool()
  const appCfg = geminiApp.getConfigView?.()
  const appPool = geminiApp.getPoolSnapshot?.()
  const driverKinds = geminiApp.getDriverKinds?.()
  return resolveUnifiedChannelRoute({
    cfg,
    ...(poolData !== undefined ? { poolData } : {}),
    ...(deps.pool !== undefined ? { poolSource: deps.pool } : {}),
    ...(keyPool !== undefined ? { keyPool } : {}),
    ...(appCfg !== undefined ? { geminiAppConfig: appCfg } : {}),
    ...(appPool !== undefined ? { geminiAppPool: appPool } : {}),
    ...(driverKinds !== undefined ? { geminiAppDriverKinds: driverKinds } : {}),
    ...(effective.purpose !== undefined ? { purpose: effective.purpose } : {}),
    family: modelFamilyOf(model),
    model,
    ...(avoidIds.length > 0 ? { avoidAccountIds: avoidIds } : {}),
  })
}

async function* streamTrackedChunks(
  source: AsyncIterable<StreamChunk>,
  onContent: () => void,
): AsyncIterable<StreamChunk> {
  for await (const chunk of source) {
    if (chunk.type === 'text-delta' || chunk.type === 'block-start') {
      onContent()
    }
    yield chunk
  }
}

/**
 * Unified sequential/failover router across OAuth, AI Credits, Gemini API Key,
 * and Gemini App. When `authMode !== 'pool_fallback'`, preserves direct
 * Gemini App route ownership (`canServe`). When `authMode === 'pool_fallback'`,
 * follows unified `credentialOrder` / waterfall precedence and fails over
 * cleanly across channels before any text is emitted.
 */
export async function* streamUnifiedWithGeminiApp(opts: {
  deps: AgyAdapterDeps
  effective: AgyGenerateOptions
  geminiApp: GeminiAppBridge
  runAgyStream: (effective: AgyGenerateOptions) => AsyncIterable<StreamChunk>
}): AsyncIterable<StreamChunk> {
  const { deps, effective, geminiApp, runAgyStream } = opts
  const cfg = deps.getConfig()
  if (cfg.authMode !== 'pool_fallback') {
    if (geminiApp.canServe(effective)) {
      yield* geminiApp.stream(effective)
      return
    }
    yield* runAgyStream(effective)
    return
  }

  const avoidIds: string[] = []
  let agyExhausted = false
  let lastError: unknown
  const appCount = geminiApp.getPoolSnapshot?.()?.accounts.length ?? 1
  const maxHops = Math.max(3, appCount + 3)

  for (let hop = 0; hop < maxHops; hop++) {
    let emitted = false
    const appCfg = geminiApp.getConfigView?.()
    const appPool = geminiApp.getPoolSnapshot?.()
    const decision = appPool ? peekUnifiedRouteDecision(deps, effective, geminiApp, avoidIds) : null
    const appTurnId = !agyExhausted && decision?.kind === 'selected' && decision.tier === 'gemini_app'
      ? decision.appAccount.id
      : (!agyExhausted && !appPool && avoidIds.length === 0 && geminiApp.canServe(effective) ? '__default__' : undefined)

    if (appTurnId !== undefined) {
      try {
        const src = appTurnId !== '__default__' && geminiApp.streamAccount
          ? geminiApp.streamAccount(appTurnId, effective)
          : geminiApp.stream(effective)
        yield* streamTrackedChunks(src, () => { emitted = true })
        return
      } catch (err) {
        if (emitted || isAbortLikeError(err, effective.signal)) throw err
        lastError = err
        const errMsg = err instanceof Error ? err.message : String(err)
        deps.log?.(`[gemini-app] ${appTurnId} failed before output (${errMsg}); falling back to next channel`, 'warn')
        if (appTurnId === '__default__') {
          avoidIds.push('__default_app__')
        } else {
          avoidIds.push(geminiAppAccountId(appTurnId))
        }
        continue
      }
    }

    if (!agyExhausted && hop === 0 && appCfg?.enabled && appCfg.active) {
      const targetModel = resolveModelSlug(effective.model) || cfg.defaultModel
      const reason = decision?.kind === 'selected' ? `${decision.tier}` : (decision?.kind ?? 'no-decision')
      deps.log?.(
        `[gemini-app] active but bypassed for model=${targetModel} purpose=${JSON.stringify(effective.purpose)} (decision=${reason})`,
        'warn',
      )
    }

    if (!agyExhausted) {
      try {
        yield* streamTrackedChunks(runAgyStream(effective), () => { emitted = true })
        return
      } catch (err) {
        if (emitted || isAbortLikeError(err, effective.signal)) throw err
        lastError = err
        agyExhausted = true
        if (!appCfg?.enabled || !appPool || !isGeminiAppCompatibleModel(resolveModelSlug(effective.model) || cfg.defaultModel, effective.purpose)) {
          throw err
        }
      }
    }

    const driverKinds = geminiApp.getDriverKinds?.()
    const fallbackApp = appCfg?.enabled && appPool && isGeminiAppCompatibleModel(resolveModelSlug(effective.model) || cfg.defaultModel, effective.purpose)
      ? selectEligibleGeminiAppAccount(appPool, {
          avoidIds: new Set(avoidIds),
          ...(driverKinds && driverKinds.length > 0 ? { driverKinds } : {}),
        })
      : null
    if (!fallbackApp) throw (lastError ?? new LlmError('all credentials exhausted', 'RATE_LIMIT'))
    try {
      const src = geminiApp.streamAccount
        ? geminiApp.streamAccount(fallbackApp.id, effective)
        : geminiApp.stream(effective)
      yield* streamTrackedChunks(src, () => { emitted = true })
      return
    } catch (err) {
      if (emitted || isAbortLikeError(err, effective.signal)) throw err
      lastError = err
      avoidIds.push(geminiAppAccountId(fallbackApp.id))
    }
  }
  if (lastError !== undefined) throw lastError
}
