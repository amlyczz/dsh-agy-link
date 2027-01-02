// AgyAdapter — turns one DSH model call into an agy process/ACP session,
// maps its event stream onto StreamChunks, and binds DSH sessions to agy
// conversations for multi-turn continuity (spec §3, ADR-4/ADR-7).
import { diagnoseBridge, type BridgeDiagnostic } from '../common/bridge-tools.ts'
import { homedir } from 'node:os'
import { LlmAdapter, LlmError, type GenerateOptions, type LlmModelInfo, type LlmProviderInfo, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { withBridgeStep } from './bridge-steps.ts'
import type { AgyGenerateOptions, BridgeLease } from '../common/protocol.ts'
import { resolveCallContext, effectivePermissionMode } from '../provider/call-context.ts'
import { purposePolicy } from '../provider/purpose-policy.ts'
import { driveSpan as driveSpanImpl } from '../provider/span.ts'
import { EffortPolicy, resolveAttemptEffort } from '../provider/effort-policy.ts'
import { FailoverBudget } from '../provider/failover-budget.ts'
import { SpawnLimiter } from '../provider/spawn-limiter.ts'
import { activeAccount, listAvailableModels, resolveActiveCredentialKind, resolveModelInfo, type ModelResolutionDeps } from '../provider/model-resolution.ts'
import { providerRetryPolicyFor, streamWithEffortRetry, countRoutingSlots } from '../provider/retry-policy.ts'
import { deliverContext } from '../provider/context-delivery.ts'
export { calcPromptTokens, mergeSentImageIds } from '../provider/finalize.ts'
import { selectSessionAccountWithWait } from '../provider/session-selection.ts'
import { StatusNoticeBlock } from '../provider/notices.ts'
import { buildPromptPlan, type PromptPlan } from '../provider/prompt.ts'
import { buildResumedCompactionPrompt, resolveCompactionResume, type CompactionResumePlan } from '../provider/compaction-resume.ts'
import { promptBudgetBytes } from '../provider/prompt-budget.ts'
import { isRealHumanTurnStart, promptIdentity } from '../provider/prompt-identity.ts'
import { logOnce } from '../provider/log-once.ts'
export { hasNewHumanTask } from '../provider/prompt-identity.ts'
import { buildAgyArgs } from '../provider/attempt.ts'
import { runAgyAttempt } from '../provider/attempt-outcome.ts'
export { STATUS_NOTICE_BLOCK_INDEX, StatusNoticeBlock, awaitWithNotices } from '../provider/notices.ts'
export { AGY_PROMPT_SAFE_BYTES, AGY_SINGLE_MESSAGE_MAX_BYTES, buildDigest, collectUnsentImageRefs, elideMiddle, isRealUserMessage, isSyntheticHarnessMessage, latestUserMessageAny, latestUserTaskText, utf8Bytes } from '../provider/prompt-text.ts'
import { pickAccountOrchestratorSlug } from '../common/orchestrator.ts'
import type { ManagedAccount } from '../common/pool-types.ts'
import { routingPoolSharesSingleEgress, PROVIDER_ID, type PluginConfig, type RouteTier } from '../common/types.ts'
import { ActiveRunTracker, type LiveSessionAccount } from './active-runs.ts'
import type { RunRecording } from './recording.ts'
import { findEntry, resolveModelSlug, type ModelCatalog } from './models.ts'
import { detectSystemProxy } from './wincred.ts'
import { classifyPlanToolContinuation, GOAL_ROUND_COMPLETION_HINT, isGoalToolContinuation, isPlanMode, resolveGoalContext } from './dsh-goal.ts'
import { classifyAskToolContinuation } from './dsh-ask.ts'
import { resolveBridgeToolSupport } from './host-tools.ts'
import {
  acquireSessionOwnership,
  buildAttemptDispatch,
  reserveRateLimitSpacing,
  streamUnifiedWithGeminiApp,
  tryResumeContinuation,
  type ActiveSessionPromptEntry,
} from './adapter-stream.ts'

import type { AgyAdapterDeps } from '../provider/adapter-contract.ts'
export type { AgyAdapterDeps } from '../provider/adapter-contract.ts'
export { parseEffortUnsupported, parseModelNotRecognized } from '../provider/effort-policy.ts'
import { sourceKindRulesOf } from '../common/source-kinds.ts'
import { detectContinuation } from '../provider/continuation.ts'
export { detectContinuation, toolCallIdOf } from '../provider/continuation.ts'

function resolveAccountWireModel(
  catalog: ModelCatalog,
  account: ManagedAccount | undefined,
  activeModel: string,
): string {
  if (!account) return activeModel
  const accCat = typeof catalog.getAccountCatalog === 'function' ? catalog.getAccountCatalog(account.id) : undefined
  const advertised = accCat?.source === 'discovered' ? accCat.models.map((m) => m.id) : undefined
  return pickAccountOrchestratorSlug(activeModel, advertised, account.quotas?.google?.models?.map((m) => m.modelId))
}

export class AgyAdapter extends LlmAdapter {
  private readonly recentlyCompactedSessions = new Map<string, number>()
  /** Effort-refusal cache (learned from agy refusals; issue #67). */
  private readonly effortPolicy: EffortPolicy
  /** Failover / rate-limit / network-streak retry budgets. */
  private readonly failover = new FailoverBudget()

  bridgeDiagnostic: BridgeDiagnostic | null = null
  private readonly warnedKeys = new Set<string>()
  /** sessionKey -> in-flight run + pre-spawn pending account assignment. */
  private readonly activeRuns = new ActiveRunTracker()
  /** sessionKey -> canonical prompt + in-flight flag for duplicate debounce/steer. */
  private readonly activeSessionPrompts = new Map<string, ActiveSessionPromptEntry>()
  /** sessionKey -> in-flight warm compaction resume guard (prevents concurrent drive on the same conversation). */
  private readonly activeCompactionResumes = new Map<string, { abort: () => void; done: Promise<void> }>()
  /** accountId -> timestamp of last spawn for spacing throttling */
  private readonly lastAccountSpawnTime = new Map<string, number>()
  private readonly minSpawnIntervalMs = 500
  private readonly spawnLimiter = new SpawnLimiter()
  private readonly lastSessionRouteTier = new Map<string, RouteTier>()

  constructor(private readonly deps: AgyAdapterDeps) {
    super()
    deps.pool?.setCatalog?.(deps.catalog)
    this.effortPolicy = new EffortPolicy(
      () => this.deps.effortUnsupported?.(),
      this.deps.log,
      this.deps.onEffortUnsupported,
    )
  }

  /** Models currently known to reject `--effort` (persisted seed + learned). */
  effortUnsupportedModels(): string[] {
    return this.effortPolicy.unsupportedModels()
  }

  /** In-flight recording for a session (used by /agy btw to inspect live turn progress). */
  activeRun(sessionKey: string): RunRecording | undefined {
    return this.activeRuns.get(sessionKey)
  }

  /** Live in-flight recording for `sessionKey`, if any. */
  getActiveRun(sessionKey: string): RunRecording | undefined {
    return this.activeRuns.get(sessionKey)
  }

  /** Turns in flight: boot probes yield to real work instead of competing. */
  activeRunCount(): number {
    return this.activeRuns.size
  }

  /** Live in-flight (or pre-spawn pending) account for `sessionKey`, if any. */
  activeAccountForSession(sessionKey: string): LiveSessionAccount | undefined {
    return this.activeRuns.activeAccountFor(sessionKey)
  }

  /** True when `--effort` must not be passed to this model. */
  isEffortUnsupported(model: string): boolean {
    return this.effortPolicy.isUnsupported(model)
  }

  /** Learn a refusal: remember it, tell the host to persist + refresh the picker. */
  learnEffortUnsupported(model: string): void {
    this.effortPolicy.learn(model)
  }

  private warnOnce(key: string, msg: string): void {
    logOnce(this.warnedKeys, key, () => this.deps.log?.('WARNING: ' + msg))
  }

  private noteNetworkFailure(sessionKey: string): number {
    return this.failover.noteNetworkFailure(sessionKey)
  }

  private clearNetworkStreak(sessionKey: string): void {
    this.failover.clearNetworkStreak(sessionKey)
  }

  /**
   * Whether every enabled account leaves through the same proxy.
   *
   * A shared egress makes a transport failure a property of the machine's
   * network, not of the account: rotating the sticky pointer repoints the
   * session for nothing and spends the rotation budget a real quota or
   * eligibility hop needs (live 2026-10-21: one flapping proxy produced EOFs
   * on every account and the turn still rotated the pool).
   */
  private sharesSingleEgress(): boolean {
    const cfg = this.deps.getConfig()
    return routingPoolSharesSingleEgress({
      authMode: cfg.authMode,
      accounts: this.deps.pool?.getAccounts() ?? [],
      ...(this.deps.geminiKeys ? { keys: this.deps.geminiKeys.getPool().keys } : {}),
      globalProxy: (cfg.proxyUrl ?? '').trim() || (detectSystemProxy() ?? ''),
      geminiBaseUrl: cfg.geminiBaseUrl,
    })
  }

  /** Mark a session prompt as no longer in flight so retries are not debounced. */
  private clearInFlightPrompt(sessionKey: string, prompt: string): void {
    if (sessionKey === '') return
    const ap = this.activeSessionPrompts.get(sessionKey)
    if (ap === undefined || ap.prompt !== promptIdentity(prompt)) return
    this.activeSessionPrompts.set(sessionKey, { ...ap, inFlight: false })
  }

  private claimFailover(sessionKey: string, code: string | undefined): boolean {
    return this.failover.claim(sessionKey, code, {
      enabledAccounts: () => countRoutingSlots(this.deps.pool, this.deps.geminiKeys, this.deps.getConfig()),
      sharesSingleEgress: () => this.sharesSingleEgress(),
    })
  }

  /** Retry policy: fail fast on auth/abort, retry transient/account-scoped failures. */
  override providerRetryPolicy(_provider: string) {
    return providerRetryPolicyFor(this.deps.pool, this.deps.geminiKeys, this.deps.getConfig())
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    const cfg = this.deps.getConfig()
    if (!cfg.poolWideCatalog) {
      const mDeps = this.modelDeps()
      const enabledOAuths = this.deps.pool ? this.deps.pool.getAccounts().filter((a) => a.enabled) : []
      const activeAcc = activeAccount(mDeps, false)
      const activeKind = resolveActiveCredentialKind(mDeps, {
        enabledOAuths,
        ...(activeAcc ? { activeAcc } : {}),
      })
      if (activeKind === 'gemini_app') {
        return { id: PROVIDER_ID, name: 'Gemini App (Task Mode)' }
      }
      if (activeKind === 'gemini_key') {
        return { id: PROVIDER_ID, name: 'Antigravity (Gemini API Key)' }
      }
    }
    return { id: PROVIDER_ID, name: 'Antigravity (agy CLI)' }
  }

  private modelDeps(): ModelResolutionDeps {
    const ga = this.deps.geminiAppBridge?.()
    const appCfg = ga?.getConfigView?.()
    const appPool = ga?.getPoolSnapshot?.()
    const appKinds = ga?.getDriverKinds?.()
    const appCaps = ga?.getCapabilities?.()
    const appAccCaps = ga?.getAccountCapabilities?.()
    return {
      catalog: this.deps.catalog,
      pool: this.deps.pool,
      ...(this.deps.geminiKeys === undefined ? {} : { geminiKeys: this.deps.geminiKeys }),
      ...(appCfg && appPool ? {
        geminiApp: {
          config: appCfg,
          pool: appPool,
          ...(appKinds ? { driverKinds: appKinds } : {}),
          ...(appCaps !== undefined ? { capabilities: appCaps } : {}),
          ...(appAccCaps ? { accountCapabilities: appAccCaps } : {}),
        },
      } : {}),
      getConfig: () => this.deps.getConfig(),
      isEffortUnsupported: (model: string) => this.isEffortUnsupported(model),
      warnOnce: (key: string, msg: string) => this.warnOnce(key, msg),
    }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return listAvailableModels(this.modelDeps())
  }

  override async resolveModel(_provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return resolveModelInfo(this.modelDeps(), model)
  }

  /**
   * Bind exact model metadata and dispatch to ONE adapter generation.
   * Required by dsh-llm >= 0.1.1-rc.2: LlmRuntime.prepareCall calls
   * registration.adapter.prepareCall(provider, model, signal) unconditionally,
   * so an adapter compiled against the old base class (no prepareCall) crashed
   * with "registration.adapter.prepareCall is not a function" on new hosts.
   * Implemented explicitly here so both old and new runtimes work: the old
   * runtime never calls it, the new runtime gets the capability-bound handle.
   * Declared without `override`/imported types on purpose: the plugin still
   * typechecks against dsh-llm ^0.1.0-rc.6 (no prepareCall in the base), while
   * the runtime contract matches the 0.1.1-rc.2 PreparedAdapterCall shape
   * { model: LlmResolvedModelInfo; stream(options): AsyncIterable<StreamChunk> }.
   */
  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{
    model: LlmResolvedModelInfo
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>
  }> {
    if (signal?.aborted) throw signal.reason ?? new LlmError('aborted', 'ABORTED')
    const modelInfo = await this.resolveModel(provider, model, signal)
    return {
      model: modelInfo,
      stream: (options) => this.stream({ ...options, signal: options.signal ?? signal }),
    }
  }

  buildArgs(opts: Parameters<typeof buildAgyArgs>[0]): string[] {
    return buildAgyArgs(opts)
  }

  /** Effort, model, and aux-quota self-healing wrapper around streamAttempt (issue #67, PR #100). */
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    let effective = options as AgyGenerateOptions
    const runAgyStream = async function* (this: AgyAdapter, nextEffective: AgyGenerateOptions): AsyncIterable<StreamChunk> {
      let prepared = nextEffective
      if (this.deps.getConfig().mcpBridge && this.deps.waitForBridgeReady) {
        await this.deps.waitForBridgeReady(prepared.signal)
      }
      if (prepared.purpose === 'compaction' && prepared.sessionId !== undefined && this.deps.sessionPendingModel) {
        const pending = this.deps.sessionPendingModel(String(prepared.sessionId))
        if (pending && pending !== '' && pending !== prepared.model) {
          prepared = { ...prepared, model: pending }
        }
      }
      yield* streamWithEffortRetry({
        streamAttempt: (opts, suppressEffort) => {
          const cfg = this.deps.getConfig()
          return withBridgeStep(cfg.mcpBridge ? this.deps.enterBridgeStep?.(opts) : undefined,
            lease => this.streamAttempt(opts, cfg, suppressEffort, lease))
        },
        learnEffortUnsupported: (model) => this.learnEffortUnsupported(model),
        catalogAdvertisesEffort: (model) => this.deps.catalog.advertisedEfforts(model).length > 0,
        pool: this.deps.pool,
        ...(this.deps.geminiKeys === undefined ? {} : { geminiKeys: this.deps.geminiKeys }),
        getConfig: () => this.deps.getConfig(),
        defaultModel: () => this.deps.getConfig().defaultModel,
      }, prepared)
    }.bind(this)

    const geminiApp = this.deps.geminiAppBridge?.()
    if (geminiApp !== undefined) {
      yield* streamUnifiedWithGeminiApp({
        deps: this.deps,
        effective,
        geminiApp,
        runAgyStream,
      })
      return
    }
    yield* runAgyStream(effective)
  }

  private noteSessionRouteTier(key: string, tier: RouteTier): RouteTier | undefined {
    const prev = this.lastSessionRouteTier.get(key)
    if (this.lastSessionRouteTier.size >= 512 && !this.lastSessionRouteTier.has(key)) {
      const oldest = this.lastSessionRouteTier.keys().next().value
      if (oldest !== undefined) this.lastSessionRouteTier.delete(oldest)
    }
    this.lastSessionRouteTier.set(key, tier)
    return prev
  }

  private invalidateMutatedCompactionBinding(sessionKey: string, sessionAccountKey: string, conversationId: string): void {
    const keys = sessionAccountKey !== '' && sessionAccountKey !== sessionKey
      ? [sessionAccountKey, sessionKey]
      : [sessionAccountKey || sessionKey]
    for (const k of keys) {
      if (k !== '' && this.deps.store.get(k)?.conversationId === conversationId) {
        this.deps.store.delete(k)
      }
    }
  }

  private async *tryResumedCompaction(opts: {
    resumed: CompactionResumePlan
    options: AgyGenerateOptions
    cfg: PluginConfig
    ctx: ReturnType<typeof resolveCallContext>
    account: ManagedAccount | undefined
    model: string
    activeModel: string
    family: import('../common/pool-types.ts').ModelFamily
    routeTier?: RouteTier
    plan: PromptPlan
    planPrompt: (fresh: boolean, cli?: boolean) => Promise<PromptPlan>
    lease: BridgeLease | undefined
    noticeBlock: StatusNoticeBlock
  }): AsyncGenerator<StreamChunk, boolean, void> {
    const { resumed, options, cfg, ctx, account, model, activeModel, family, routeTier, plan, planPrompt, lease, noticeBlock } = opts
    const sessionKey = ctx.sessionKey
    // Synchronous ownership check + claim closes the race window with concurrent
    // user turns and duplicate compaction requests on the same conversation.
    if (
      this.activeCompactionResumes.has(sessionKey)
      || this.activeRuns.activeAccountFor(sessionKey) !== undefined
      || this.activeSessionPrompts.get(sessionKey)?.inFlight === true
    ) {
      return false
    }
    const resumeAbort = new AbortController()
    const onParentAbort = () => resumeAbort.abort(options.signal?.reason)
    if (options.signal) {
      if (options.signal.aborted) resumeAbort.abort(options.signal.reason)
      else options.signal.addEventListener('abort', onParentAbort, { once: true })
    }
    let releaseDone!: () => void
    const done = new Promise<void>((resolve) => { releaseDone = resolve })
    const claim = {
      abort: () => resumeAbort.abort(new Error('preempted by concurrent session turn')),
      done,
    }
    this.activeCompactionResumes.set(sessionKey, claim)

    // Always force read-only 'plan' mode on warm compaction resume regardless of
    // cfg.permissionMode so ACP cannot fall through to 'skip' or auto-approved tools.
    const resumedCtx = { ...ctx, permissionMode: 'plan' as const, workspaceRoot: resumed.cwd, neutralAuxWorkspace: false }
    const resumedOptions: AgyGenerateOptions = { ...options, signal: resumeAbort.signal }
    const resumedPrompt = buildResumedCompactionPrompt(options.messages, promptBudgetBytes(cfg))
    const resumedPlan: PromptPlan = {
      ...plan,
      prompt: resumedPrompt,
      addDirs: [resumed.cwd],
      binding: resumed.binding,
      persistBinding: false,
    }
    const { attemptDeps, attemptInput } = buildAttemptDispatch({
      deps: this.deps, activeRuns: this.activeRuns, failover: this.failover, spawnLimiter: this.spawnLimiter,
      lastAccountSpawnTime: this.lastAccountSpawnTime, minSpawnIntervalMs: this.minSpawnIntervalMs,
      sharesSingleEgress: () => this.sharesSingleEgress(),
      clearInFlightPrompt: (key: string, p: string) => this.clearInFlightPrompt(key, p),
      options: resumedOptions, cfg, ctx: resumedCtx, agyPermissionMode: 'plan', account, model, activeModel, effort: resumed.effort,
      family, ...(routeTier === undefined ? {} : { routeTier }),
      prompt: resumedPrompt, binding: resumed.binding, plan: resumedPlan, planPrompt, lease,
      compactionResume: true,
    })
    const buffered: StreamChunk[] = []
    let hasText = false
    let rec: RunRecording | undefined
    try {
      rec = yield* runAgyAttempt(attemptDeps, attemptInput, noticeBlock)
      for await (const chunk of driveSpanImpl(this.deps, rec, 0, false, false, null, undefined, resumeAbort.signal, undefined, false, sessionKey, noticeBlock.nextBlockIndex)) {
        if (chunk.type === 'text-delta' && chunk.text.trim() !== '') hasText = true
        else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string' && chunk.block.text.trim() !== '') hasText = true
        buffered.push(chunk)
      }
      if (!hasText) {
        this.deps.log?.('[compaction] warm resume produced no summary text; falling back to standalone compaction')
        return false
      }
      yield* noticeBlock.close()
      for (const chunk of buffered) yield chunk
      return true
    } catch (err) {
      if (options.signal?.aborted) throw err
      if (err instanceof LlmError && (err.code === 'RATE_LIMIT' || err.code === 'QUOTA' || err.code === 'AUTH' || err.code === 'ELIGIBILITY')) {
        throw err
      }
      const msg = err instanceof Error ? err.message : String(err)
      this.deps.log?.(`[compaction] warm resume failed (${msg}); falling back to standalone compaction`)
      return false
    } finally {
      // If compaction ran in-place on the original conversation (no ACP session/fork),
      // atomically invalidate the old binding so a future turn never resumes a
      // conversation whose native history now has an uncounted compaction turn.
      const firstEv = rec?.eventAt(0)
      const forked = firstEv?.kind === 'init' && (firstEv.raw as { compactionForked?: unknown } | undefined)?.compactionForked === true
      if (!forked && rec !== undefined && (hasText || rec.conversationId === resumed.binding.conversationId)) {
        this.invalidateMutatedCompactionBinding(sessionKey, plan.sessionAccountKey, resumed.binding.conversationId)
      }
      options.signal?.removeEventListener('abort', onParentAbort)
      if (this.activeCompactionResumes.get(sessionKey) === claim) this.activeCompactionResumes.delete(sessionKey)
      releaseDone()
    }
  }

  private async preemptInflightCompaction(sessionKey: string): Promise<void> {
    const inflight = this.activeCompactionResumes.get(sessionKey)
    if (inflight === undefined) return
    inflight.abort()
    await Promise.race([
      inflight.done,
      new Promise<void>((resolve) => { const t = setTimeout(resolve, 1_500); t.unref?.() }),
    ])
  }

  private async *maybeRunWarmCompaction(opts: {
    options: AgyGenerateOptions
    cfg: PluginConfig
    ctx: ReturnType<typeof resolveCallContext>
    account: ManagedAccount | undefined
    model: string
    activeModel: string
    family: import('../common/pool-types.ts').ModelFamily
    routeTier?: RouteTier
    plan: PromptPlan
    planPrompt: (fresh: boolean, cli?: boolean) => Promise<PromptPlan>
    lease: BridgeLease | undefined
    noticeBlock: StatusNoticeBlock
  }): AsyncGenerator<StreamChunk, boolean, void> {
    if (!opts.ctx.isCompaction || opts.options.signal?.aborted) return false
    const resumed = resolveCompactionResume({
      isCompaction: opts.ctx.isCompaction, sessionKey: opts.ctx.sessionKey,
      sessionAccountKey: opts.plan.sessionAccountKey, activeModel: opts.activeModel,
      messages: opts.options.messages, store: this.deps.store,
      getActiveRun: (key: string) => this.activeRuns.promptView(key),
    })
    return resumed !== null && (yield* this.tryResumedCompaction({ ...opts, resumed }))
  }

  private async *streamAttempt(options: AgyGenerateOptions, cfg: PluginConfig, suppressEffort: boolean, lease?: BridgeLease): AsyncIterable<StreamChunk> {
    const ctx = resolveCallContext({
      options, cfg, bin: this.deps.bin(),
      ...(this.deps.sessionCwd === undefined ? {} : { sessionCwd: (id: string) => this.deps.sessionCwd?.(id) }),
      ...(this.deps.sessionWorkspaceDirs === undefined ? {} : { sessionWorkspaceDirs: (id: string) => this.deps.sessionWorkspaceDirs?.(id) ?? [] }),
      warnOnce: (key: string, message: string) => this.warnOnce(key, message),
    })
    const { isTitle, isCompaction, isAux, permissionMode, sessionKey, isCodeMode, hasToolSupport } = ctx
    if (!isAux) this.bridgeDiagnostic = diagnoseBridge(cfg, options.tools, (key, msg, level) =>
      logOnce(this.warnedKeys, key, () => this.deps.log?.(msg, level)))
    const policy = purposePolicy(ctx)
    if (!isAux && (isGoalToolContinuation(options.messages) || classifyPlanToolContinuation(options.messages) === 'dismissed'
      || classifyAskToolContinuation(options.messages) === 'pending')) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const liveGoal = !isAux && sessionKey !== '' && this.deps.sessionGoal ? this.deps.sessionGoal(sessionKey) : undefined
    const goalContext = !isAux ? resolveGoalContext(options.messages, liveGoal) : null
    const livePlanMode = !isAux && sessionKey !== '' && this.deps.sessionPlanMode ? this.deps.sessionPlanMode(sessionKey) : undefined
    const bridgeTools = resolveBridgeToolSupport(options.tools, options.system, { planActive: !isAux && isPlanMode(options.messages, options.system, livePlanMode), aux: isAux })
    const continuation = isAux ? null : detectContinuation(options.messages, sourceKindRulesOf(cfg))
    if (continuation !== null && (yield* tryResumeContinuation({
      deps: this.deps, continuation, mirrorTools: policy.mirrorTools, hasToolSupport, isCodeMode,
      goalContext, bridgeTools, signal: options.signal, sessionKey, lease,
      claimFailover: (k, c) => this.claimFailover(k, c),
      sharesSingleEgress: () => this.sharesSingleEgress(),
      warnOnce: (k, m) => this.warnOnce(k, m),
    }))) return

    const forcedPlan = !isAux && sessionKey !== '' && (this.deps.consumeForcedPlanMode?.(sessionKey) ?? false)
    const agyPermissionMode = effectivePermissionMode(permissionMode, Boolean(bridgeTools.planExit) || forcedPlan, isAux)
    const model = resolveModelSlug(options.model)
    const effort = resolveAttemptEffort({
      model, cfg, entry: findEntry(this.deps.catalog.get(), model),
      requestedEffort: options.reasoningEffort, suppressEffort, pinLowEffort: policy.pinLowEffort,
      isEffortUnsupported: (m) => this.isEffortUnsupported(m),
    })

    if (!isAux) await reserveRateLimitSpacing(this.spawnLimiter, cfg.rateLimitPerMinute, options.signal)

    const noticeBlock = new StatusNoticeBlock()
    const selection = yield* selectSessionAccountWithWait({
      deps: this.deps, cfg, options, model, isAux, isCompaction, isTitle, sessionKey,
      warnOnce: (key: string, message: string) => this.warnOnce(key, message),
      noteSessionRouteTier: (key, tier) => this.noteSessionRouteTier(key, tier),
      noticeBlock,
    })
    cfg = selection.effectiveCfg ?? cfg
    const account = selection.account
    const { family } = selection
    const activeModel = resolveAccountWireModel(this.deps.catalog, account, selection.activeModel)
    if (account && !isAux && !options.agyQuotaModel && (selection.routeTier === undefined || selection.routeTier === 'pool_free')) {
      this.deps.pool?.markAccountActive(account.id, family)
    }
    if (typeof options.agyOnAccount === 'function' && account) {
      try { options.agyOnAccount({ id: account.id, home: account.dir || process.env.HOME || homedir() }) } catch { /* contained */ }
    }

    const planPrompt = (fresh = false, cli = false) => buildPromptPlan({
      bridgeServer: cli ? undefined : lease?.serverName, routingTools: lease?.bridgeTools, options, cfg, ctx, policy, account, model, activeModel,
      goalCompletionHint: !isAux && bridgeTools.goalUpdate && goalContext !== null ? GOAL_ROUND_COMPLETION_HINT : undefined,
      deps: {
        store: this.deps.store,
        ...(this.deps.readImage === undefined ? {} : { readImage: this.deps.readImage }),
        getActiveRun: (key: string) => this.activeRuns.promptView(key),
        recentlyCompactedSessions: this.recentlyCompactedSessions,
        deliverContext: (digest: string, key: string, extraAddDirs: string[], opts?: import('../provider/context-delivery.ts').DeliverContextOptions) =>
          deliverContext(digest, key, extraAddDirs, cfg, opts),
      },
    }, fresh)
    const plan = await planPrompt()
    let { prompt, binding } = plan
    if (yield* this.maybeRunWarmCompaction({
      options, cfg, ctx, account, model, activeModel, family,
      ...(selection.routeTier === undefined ? {} : { routeTier: selection.routeTier }),
      plan, planPrompt, lease, noticeBlock,
    })) return
    if (!isAux && sessionKey !== '') {
      await this.preemptInflightCompaction(sessionKey)
      const owned = yield* acquireSessionOwnership({
        deps: this.deps, activeSessionPrompts: this.activeSessionPrompts, activeRuns: this.activeRuns,
        noticeBlock, cfg, messages: options.messages, account, activeModel, plan, prompt, binding, sessionKey, isAux,
        mirrorTools: policy.mirrorTools, hasToolSupport, isCodeMode, goalContext, bridgeTools,
        signal: options.signal, lease, warnOnce: (k, m) => this.warnOnce(k, m),
      })
      if (owned.handled) return
      prompt = owned.prompt
      binding = owned.binding
    }
    if (!isAux && sessionKey !== '') {
      if (isRealHumanTurnStart(options.messages)) this.deps.backgroundObserver?.onHumanTurn?.(sessionKey)
      this.deps.backgroundObserver?.onAttemptStart?.(sessionKey)
    }

    const { attemptDeps, attemptInput } = buildAttemptDispatch({
      deps: this.deps, activeRuns: this.activeRuns, failover: this.failover, spawnLimiter: this.spawnLimiter,
      lastAccountSpawnTime: this.lastAccountSpawnTime, minSpawnIntervalMs: this.minSpawnIntervalMs,
      sharesSingleEgress: () => this.sharesSingleEgress(),
      clearInFlightPrompt: (key: string, p: string) => this.clearInFlightPrompt(key, p),
      options, cfg, ctx, agyPermissionMode, account, model, activeModel, effort,
      family, ...(selection.routeTier === undefined ? {} : { routeTier: selection.routeTier }),
      prompt, binding, plan, planPrompt, lease,
    })
    const pendingToken = !isAux && sessionKey !== '' && account !== undefined
      ? this.activeRuns.setPending(sessionKey, account.id, family, selection.routeTier) : undefined
    try {
      const rec = yield* runAgyAttempt(attemptDeps, attemptInput, noticeBlock)
      yield* noticeBlock.close()
      yield* driveSpanImpl(this.deps, rec, 0, policy.mirrorTools && hasToolSupport, isCodeMode, goalContext, bridgeTools, options.signal, plan.compactionNotice, false, sessionKey, noticeBlock.nextBlockIndex)
      if (!rec.isSettled && !rec.isAbortRequested && !options.signal?.aborted) lease?.hold?.(rec.whenSettled())
    } finally {
      if (pendingToken !== undefined) this.activeRuns.clearPending(sessionKey, pendingToken)
    }
  }
}
