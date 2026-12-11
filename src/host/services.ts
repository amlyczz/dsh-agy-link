// Shared host services for dsh-agy-link.
import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import { dshHome, overridesPath, readOverrides, resolveConfig, stateDir } from '../common/config.ts'
import { PROVIDER_ID, type PluginConfig } from '../common/types.ts'
import { RoutingChangeBus } from '../common/routing-bus.ts'
import { geminiKeyAccountId, isGeminiKeyAccountId, type ManagedAccount } from '../common/pool-types.ts'
import { createCatalogDiscoverFn, readGeminiApiKey } from './gemini-key-store.ts'
import { GeminiKeyPoolManager } from './gemini-key-pool.ts'
import { BridgeSteps, enterHostStep } from './bridge-steps.ts'
import { DEFAULT_BRIDGE_READY_TIMEOUT_MS } from './bridge-ready.ts'
import { AgyAdapter } from './adapter.ts'
import { AuthHelper } from './auth.ts'
import { TranslationService, TRANSLATION_RECORD_TYPE, type TranslationRecord } from './translate.ts'
import { TranslationWorkerPool } from '../features/translation/worker.ts'
import { ModelCatalog } from './models.ts'
import { RunRegistry } from './run-registry.ts'
import { resolveAgyBin, probeProcess, isolatedHomeEnv, parseVersion } from './runner.ts'
import { supportsSshIsolation } from '../runtime/agy/env.ts'
import { setRuntimeAgyVersion } from './oauth.ts'
import { SessionStore } from './sessions.ts'
import { AccountPoolManager } from './pool.ts'
import { AccountQuotaRefresher } from '../features/quota/freshness.ts'
import { PoolAuthFlow } from './pool-auth.ts'
import { QuotaService } from './quota.ts'
import { createEffortUnsupportedStore } from './effort-unsupported-store.ts'
import { WarmupService } from './warmup.ts'
import { detectSystemProxy } from './wincred.ts'
import { buildAgyEnv, setGeminiApiKeyReader, setGeminiKeyCredentialsReader } from '../runtime/net/account-env.ts'
import { StreamJsonParser } from './parser.ts'
import { defaultMediaDir } from './media.ts'
import { ImageService, runViaAdapter } from './image.ts'
import { EcosystemService } from '../features/ecosystem/index.ts'
import { AcpSessionPool, runAcpAttempt } from '../features/acp/index.ts'
import { createPoolQuotaHooks } from '../provider/quota-failover.ts'
import { PREFERRED_IMAGE_QUOTA_MODEL } from '../common/model-lineup.ts'
import { BackgroundWakeWatcher, type AgentLike } from '../features/background/watcher.ts'
import { agyMcpConfigPath, acpMcpServer, mcpServerKey, registerBridgeMcpConfig, type BridgeRegistryState } from './mcp-bridge.ts'
import { agyHooksConfigPath, registerAskHooksConfig, type AskHooksRegistryState } from './user-questions-bridge.ts'
import { readAccountCredential } from './credential-backup.ts'
import { ownsNativeSubagentApproval } from './acp-mcp-approval.ts'
import { prepareAccountTokenForSpawn, readPrimaryCredential, recoverPrimaryCredential, reinstallCredential } from './credential-slot.ts'
import { buildCliQuotaDeps } from './quota-cli-deps.ts'
import { createCachedConfigResolver } from './config-cache.ts'
import { ACP_REPORT_RECORD_TYPE, createSessionRecords } from './session-records.ts'
import { Semaphore } from '../common/semaphore.ts'
import {
  collectSessionCwds,
  findSessionLogFile,
  hasPendingHumanNextStep,
  readSessionImage,
  requestDshApproval,
  resolveSessionGoal,
  resolveSessionPendingModel,
  resolveSessionPlanMode,
  subscribeHumanNextStep,
  syncSessionModelSelection,
} from './dsh-session-bridge.ts'
import {
  createBtwServiceForHost,
  createForcedPlanGuard,
  runTranslationStream,
} from './host-aux-runners.ts'
import { optionalService } from './optional-service.ts'

function safeCtxGet<T>(ctx: Context, name: string): T | undefined {
  try {
    return ctx.get(name as never) as T | undefined
  } catch {
    return undefined
  }
}

export function createHostServices(ctx: Context, entryConfig: Record<string, unknown> = {}) {
  const tag = '[dsh-agy-link] '
  const log = (msg: string, level: 'info' | 'warn' = 'info') => {
    const logger = (ctx as unknown as { logger?: Partial<Record<'info' | 'warn', (m: string) => void>> }).logger
    if (level === 'warn' && logger?.warn) logger.warn(tag + msg)
    else logger?.info?.(tag + (level === 'warn' ? 'WARNING: ' : '') + msg)
  }

  let binCache: string | null | undefined = undefined
  let versionCache: string | null = null
  let dormantReason: string | null = null
  let lastRun: {
    processOk: boolean
    processCode: string
    toolErrors: readonly string[]
    durationMs: number
    model: string
    tokenSpeed: { lastTps: number | null; avgTps: number | null; outputTokens: number; measuredSteps: number; generatingMs: number }
  } | null = null
  let lastParser = new StreamJsonParser()
  const getConfig = createCachedConfigResolver((): PluginConfig => resolveConfig(entryConfig))

  const notifyPicker = (): void => {
    try {
      ;(ctx.emit as (event: string, ...args: unknown[]) => void)('llm/models-updated', PROVIDER_ID)
    } catch {
      // Host without the event — fall through to adapters-updated.
    }
    try {
      ctx.emit('llm/adapters-updated')
    } catch {
      // Host without the event — the picker simply stays on its snapshot.
    }
  }

  const bin = (): string | null => {
    if (binCache === undefined || binCache === null) binCache = resolveAgyBin(getConfig())
    return binCache
  }
  const version = () => versionCache
  // One `agy --version` probe shared by the boot probe and lease acquisition
  // (a lease must never guess whether SSH isolation applies). A failed probe
  // rejects and is retried by the next caller.
  let versionProbe: Promise<string | null> | null = null
  const resolveVersion = (): Promise<string | null> => {
    if (versionCache !== null) return Promise.resolve(versionCache)
    const b = bin()
    if (!b) return Promise.resolve(null)
    versionProbe ??= probeProcess(b, ['--version'], 10_000, undefined, undefined, getConfig().suppressAgyAutoUpdate)
      .then((v) => {
        const parsed = parseVersion(v.stdout)
        versionCache = parsed
        if (parsed) {
          status.version = parsed
          setRuntimeAgyVersion(parsed)
        }
        return parsed
      })
      .finally(() => { versionProbe = null })
    return versionProbe
  }
  const store = new SessionStore(join(stateDir(), 'sessions.json'))
  const routingBus = new RoutingChangeBus()
  const pool = new AccountPoolManager()
  const geminiKeys = new GeminiKeyPoolManager()
  pool.setPolicyGetter(() => getConfig().poolSelectionPolicy)
  pool.onChange = () => routingBus.notify()
  geminiKeys.onChange = () => routingBus.notify()
  setGeminiApiKeyReader(readGeminiApiKey)
  setGeminiKeyCredentialsReader((accountId) => geminiKeys.resolveCredentials(accountId, getConfig().geminiBaseUrl))
  for (const account of pool.getAccounts()) {
    if (account.dir && !account.systemHome) {
      readAccountCredential(join(account.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), log)
    }
  }
  const quota = new QuotaService(
    pool,
    () => getConfig().proxyUrl || detectSystemProxy() || '',
    version,
    {
      ...buildCliQuotaDeps({
        bin: () => bin(),
        viaCli: () => getConfig().quotaViaCli,
        preemptAutoUpdate: () => getConfig().suppressAgyAutoUpdate,
        poolDir: () => pool.dir,
        respectExternalSignIn: () => getConfig().respectExternalSignIn,
        log,
      }),
      respectExternalSignIn: () => getConfig().respectExternalSignIn,
    },
  )
  // Refresh the active account after a settled turn (throttled, fire-and-forget).
  const quotaRefresher = new AccountQuotaRefresher(
    async (accountId) => { const acc = pool.getAccount(accountId); if (acc !== undefined) await quota.refreshAccountQuota(acc, false) },
    undefined, undefined, { isBusy: () => adapter !== undefined && adapter.activeRunCount() > 0 },
  )
  const semaphore = new Semaphore(() => getConfig().maxConcurrent)

  const getDiscoveryEnv = (account?: ManagedAccount): NodeJS.ProcessEnv => {
    const cfg = getConfig()
    const env = buildAgyEnv({
      ...(account === undefined ? {} : { account }),
      cfg,
      telemetryFlags: true,
    })
    // Prevent a user's AI Studio API key in shell env from polluting `agy models`
    // subscription model discovery unless running in key mode or discovering for a key slot.
    if (cfg.authMode !== 'gemini_api_key' && !isGeminiKeyAccountId(account?.id)) {
      delete env.GEMINI_API_KEY
      delete env.GOOGLE_API_KEY
      delete env.GOOGLE_GEMINI_BASE_URL
    }
    return env
  }

  const effortStore = createEffortUnsupportedStore({ stateDir, notifyPicker, log })
  let adapterRef: AgyAdapter | null = null
  let catalogRef: ModelCatalog | null = null
  const rememberEffortGuarded = (model: string): void => {
    if (catalogRef && catalogRef.advertisedEfforts(model).length > 0) return
    effortStore.remember(model)
  }

  const warmup = new WarmupService(
    pool,
    quota,
    () => getConfig().proxyUrl || detectSystemProxy() || '',
    version,
    getConfig,
    log,
    undefined,
    {
      bin: () => bin(),
      effortUnsupported: () => effortStore.read(),
      onEffortUnsupported: rememberEffortGuarded,
      isBusy: () => (adapterRef?.activeRunCount() ?? 0) > 0,
    },
  )
  pool.onQuotaUpdated = (acc) => { warmup.observeAccountQuotas(acc) }

  const sessionWorkspace = (sessionId: string): string | undefined => {
    const sessions = ctx.get('sessions') as { get(id: unknown): { header?: { cwd?: string } } | undefined } | undefined
    return sessions?.get(sessionId)?.header?.cwd
  }

  type SessionLike = {
    id?: string
    log?: readonly { type: string; seq?: number; data?: unknown }[]
    events?: readonly { type: string; seq?: number; data?: unknown }[]
    snapshotEvents?: (fromSeq?: unknown, toSeqExclusive?: unknown) => readonly { type: string; seq?: number; data?: unknown }[]
    ownEvents?: () => readonly { type: string; seq?: number; data?: unknown }[]
    append?: (type: string, data: unknown) => { seq?: number } | number
    header?: { cwd?: string }
  }
  type SessionsServiceLike = { get(id: unknown): SessionLike | undefined }
  const sessionsSvc = (): SessionsServiceLike | undefined => optionalService<SessionsServiceLike>(ctx, 'sessions')
  const sessionAuto = new Map<string, boolean>()

  const { appendRecordTo, appendPluginRecordTo, appendAcpNotice } = createSessionRecords({
    session: (id) => sessionsSvc()?.get(id),
    log,
  })

  const status = {
    get version(): string | null { return versionCache },
    set version(v: string | null) { versionCache = v },
    get dormantReason(): string | null { return dormantReason },
    set dormantReason(v: string | null) { dormantReason = v },
  }

  const catalog = new ModelCatalog(
    createCatalogDiscoverFn({ bin, version, pool, geminiKeys, getConfig, getDiscoveryEnv, log }),
    getConfig().fallbackModels,
    getConfig().modelsCacheTtlMs,
    notifyPicker,
    {
      cacheFile: join(stateDir(), 'model-catalog.json'),
      agyVersion: version,
    },
  )

  pool.setCatalog(catalog)
  pool.onAccountSwitch = (newActiveId: string) => {
    if (process.platform === 'win32' && !supportsSshIsolation(version())) acpPool.evictOtherAccounts(newActiveId)
    notifyPicker()
    void catalog.forceRefreshAndNotify(newActiveId).catch(() => undefined)
  }
  pool.onAccountRemoved = (removedId: string) => {
    acpPool.evictAccount(removedId, true)
    quota.forgetAccount(removedId)
    quotaRefresher.forget(removedId)
  }

  const bridgeSteps = new BridgeSteps()
  const bridgeState: BridgeRegistryState = { bridge: null, restores: [], log }
  const askBridgeState: AskHooksRegistryState = { server: null, restores: [] }
  const ecosystem = new EcosystemService({ pool, getConfig, log })
  const auth = new AuthHelper(bin, () => getConfig().suppressAgyAutoUpdate)
  const poolAuth = new PoolAuthFlow(pool, quota, log, {
    onUpdate: () => {
      notifyPicker()
      const activeId = pool.getActiveAccountId('google')
      if (activeId) void catalog.forceRefreshAndNotify(activeId).catch(() => undefined)
    },
    onAccountReauthenticated: (id) => { acpPool.evictAccount(id) },
    onIsolatedAccountCommitted: (acc) => {
      if (getConfig().syncAccountCustomizations) {
        ecosystem.syncAccount(acc)
      }
      if (bridgeState.bridge !== null && acc.dir) {
        const cfg = getConfig()
        if (cfg.mcpConfigScope === 'global' || cfg.mcpConfigScope === 'both') {
          registerBridgeMcpConfig(bridgeState, agyMcpConfigPath('', isolatedHomeEnv(acc.dir)), cfg.mcpSchemaDoctor)
        }
      }
      if (askBridgeState.server !== null && acc.dir && getConfig().hooksConfigPath === '') {
        registerAskHooksConfig(askBridgeState, agyHooksConfigPath('', '', isolatedHomeEnv(acc.dir)))
      }
    },
  })
  const runs = new RunRegistry()
  const webServerPort: { current?: number } = {}
  // Gate 3: an account switch (or a crashed secondary) can leave the machine-wide
  // Windows credential slot holding another account's login. Once no run holds it
  // any more, put the primary back — otherwise the user's next turn silently
  // authenticates as someone else and spends their quota.
  let restoringSlot = false
  const restorePrimarySlot = async (trigger: string): Promise<void> => {
    if (restoringSlot || process.platform !== 'win32' || process.env.NODE_TEST_CONTEXT !== undefined) return
    restoringSlot = true
    try {
      const res = await recoverPrimaryCredential(pool, {
        baseDir: pool.dir,
        log,
        respectExternalSignIn: getConfig().respectExternalSignIn,
        ...(getConfig().proxyUrl?.trim() ? { proxyUrl: getConfig().proxyUrl.trim() } : {}),
      })
      if (res.reason === 'restored') {
        acpPool.noteSlotRecovery()
        log('[agy-link] restored the primary credential in the Windows slot (' + trigger + ')')
      }
    } catch (e) {
      log('credential slot recovery failed (' + trigger + '): ' + String(e))
    } finally {
      restoringSlot = false
    }
  }
  const isSessionArchived = (sessionId: string): boolean => {
    try {
      const reg = safeCtxGet<{ archivedSessionIds?: Iterable<string> | { has?: (id: string) => boolean } }>(ctx, 'workspaceRegistry')
      const archived = reg?.archivedSessionIds
      if (!archived) return false
      if (typeof (archived as { has?: (id: string) => boolean }).has === 'function') {
        return (archived as { has: (id: string) => boolean }).has(sessionId)
      }
      for (const id of archived as Iterable<string>) if (id === sessionId) return true
    } catch { /* ignore optional workspaceRegistry errors */ }
    return false
  }
  const acpPool = new AcpSessionPool({
    bin,
    cfg: getConfig,
    log,
    isArchived: isSessionArchived,
    onDrainExpired: (info) => {
      for (const target of info.targets) {
        appendAcpNotice(target.sessionKey, {
          kind: 'acp-drain-aborted',
          text: '因账号切换，旧账号上仍在运行的后台任务已被中止。\nBackground tasks on the previous account were stopped because the credential slot switched accounts.',
        })
      }
    },
    onDrainClosed: () => { void restorePrimarySlot('drain-closed') },
    onIdle: () => { void restorePrimarySlot('idle') },
  })
  geminiKeys.onKeyChanged = (keyId) => {
    acpPool.evictAccount(geminiKeyAccountId(keyId), false)
    routingBus.notify()
  }
  geminiKeys.onKeyRemoved = (keyId) => {
    acpPool.evictAccount(geminiKeyAccountId(keyId), true)
    routingBus.notify()
  }
  let adapter!: AgyAdapter
  const forcedPlan = createForcedPlanGuard()
  const backgroundWakeup = new BackgroundWakeWatcher({
    getConfig,
    log,
    getActiveRun: (sessionId) => adapter.getActiveRun(sessionId),
    retainAcpSession: (sid, sessionKey) => acpPool.retainSession(sid, sessionKey),
    hasActiveAcpWork: (sessionId) => acpPool.hasActiveWorkForSession(sessionId),
    isArchived: isSessionArchived,
    resolveAgent: async (sessionId) => {
      try {
        const agents = safeCtxGet<{ get?: (id: unknown) => unknown }>(ctx, 'agents')
        const live = agents?.get?.(sessionId) as AgentLike | undefined
        if (live && typeof live.followup === 'function') return live
        const ctrl = safeCtxGet<{
          resolveAgent?: (id: string) => Promise<{ agent?: AgentLike } | null | undefined>
        }>(ctx, 'sessionController')
        if (ctrl && typeof ctrl.resolveAgent === 'function') {
          const res = await ctrl.resolveAgent(sessionId)
          if (res && typeof res === 'object' && res.agent && typeof res.agent.followup === 'function') {
            return res.agent
          }
        }
      } catch (err) {
        log('background-wakeup resolveAgent error: ' + String(err))
      }
      return null
    },
    // 方案 A: the ACP turn already produced its own report; write it straight
    // into the transcript so no model turn is spent repeating it.
    presentAcpReport: async (sessionId, text) => {
      const seq = await appendPluginRecordTo(sessionId, ACP_REPORT_RECORD_TYPE, { text, at: Date.now() })
      // The seq travels back to the watcher, which uses it to recognise the same
      // narration when agy also writes it to .system_generated/messages.
      return seq === null ? false : seq
    },
    hasArmedGoal: (sessionId) => resolveSessionGoal(ctx, sessionId) != null,
  })

  let mirrorToolCheck: ((sessionId?: string) => boolean) | undefined = undefined

  adapter = new AgyAdapter({
    enterBridgeStep: options => {
      const bridge = bridgeState.bridge
      if (!bridge) return undefined
      // Notify `bridge.mjs` when a step actually binds or releases (issue #257)
      // instead of firing before bind or during a held `agy_tool` replay cut.
      return enterHostStep(ctx, bridgeSteps, options, mcpServerKey(bridge.port), () => bridge.noteToolsChanged())
    },
    waitForBridgeReady: async (signal) => {
      const gate = bridgeState.ready
      if (bridgeState.bridge !== null || !gate || signal?.aborted) return
      const settled = await gate.wait(DEFAULT_BRIDGE_READY_TIMEOUT_MS, signal)
      if (!settled && !signal?.aborted && bridgeState.bridge === null) {
        log(`mcp bridge still starting after ${DEFAULT_BRIDGE_READY_TIMEOUT_MS}ms — proceeding without bridge scope`, 'warn')
      }
    },
    bindBridgeRoute: (processRoute, stepRoute) => bridgeState.bridge?.bindProcessRoute(processRoute, stepRoute) ?? (() => {}),
    getAskBridge: () => (askBridgeState.server ? { url: askBridgeState.server.url, token: askBridgeState.server.token } : null),
    getConfig,
    catalog,
    store,
    pool,
    geminiKeys,
    routingBus,
    bin,
    acquire: (signal) => semaphore.acquire(signal),
    log,
    runs,
    isMirrorToolAvailable: (sessionId) => (mirrorToolCheck ? mirrorToolCheck(sessionId) : true),
    getMediaBaseUrl: () => (webServerPort.current ? `http://127.0.0.1:${webServerPort.current}/plugins/agy-link/media` : null),
    // Non-forced: honours per-account cooldowns so a heal cannot stampede the
    // pool. Catalog re-discovery repairs `agy models` in the same pass.
    onAccountUsed: (accountId) => { if (!isGeminiKeyAccountId(accountId)) quotaRefresher.trigger(accountId) },
    ensureFreshToken: (acc) => isGeminiKeyAccountId(acc.id)
      ? Promise.resolve(true)
      : prepareAccountTokenForSpawn({ account: acc, quota, poolDir: pool.dir, log, respectExternalSignIn: getConfig().respectExternalSignIn }),
    refreshQuota: async () => {
      await quota.refreshAllQuotas(false).catch(() => undefined)
      await catalog.forceRefreshAndNotify().catch(() => undefined)
      await catalog.warmAccounts(pool.getAccounts()).catch(() => undefined)
    },
    effortUnsupported: () => effortStore.read(),
    onEffortUnsupported: rememberEffortGuarded,
    sessionCwd: (sessionId) => sessionWorkspace(sessionId),
    sessionGoal: (sessionId) => resolveSessionGoal(ctx, sessionId),
    sessionPlanMode: (sessionId) => resolveSessionPlanMode(ctx, sessionId),
    consumeForcedPlanMode: forcedPlan.consume,
    sessionPendingModel: (sessionId) => resolveSessionPendingModel(ctx, sessionId),
    syncSessionModel: (sessionId, model, effort) => syncSessionModelSelection(ctx, sessionId, model, effort),
    onRun: (info) => { lastRun = info },
    onParser: (p) => { lastParser = p },
    readImage: (ref) => readSessionImage(ctx, dshHome(), ref),
    runAcp: (attemptDeps, attemptInput, slot) => {
      const bridge = bridgeState.bridge
      const route = attemptInput.bridgeRoute
      const servers = attemptInput.cfg.mcpConfigScope === 'acp' && bridge && route && bridgeSteps.resolve(route)
        ? [acpMcpServer(bridge, route)] : undefined
      return runAcpAttempt(acpPool, {
        ...attemptDeps,
        onAcpModels: (models, accId) => catalog.ingestAcpModels(models, accId),
        requestApproval: (req) => requestDshApproval(ctx, req),
        ...(servers && bridge && route ? { hostOwnsMcpApproval: (name: string) =>
          bridgeState.bridge === bridge && ownsNativeSubagentApproval(
            getConfig(), bridgeSteps.resolve(route), attemptInput.sessionKey, mcpServerKey(bridge.port), name,
          ),
        } : {}),
      }, attemptInput, slot, servers)
    },
    agyVersion: version,
    resolveAgyVersion: resolveVersion,
    backgroundObserver: backgroundWakeup,
    appendAcpNotice,
    noteAcpReport: (sessionKey, text, seq) => backgroundWakeup.noteAcpReport(sessionKey, text, seq),
    hasPendingHumanSteer: (sessionId) => hasPendingHumanNextStep(ctx, sessionId),
    subscribeHumanSteer: (sessionId, onSteer) => subscribeHumanNextStep(ctx, sessionId, onSteer),
    reinstallCredentialSlot: (account) => {
      if (isGeminiKeyAccountId(account.id)) return false
      const isPrimary = Boolean(account.systemHome || !account.dir)
      if (process.platform !== 'win32' || (!isPrimary && supportsSshIsolation(version()))) return false
      const raw = isPrimary
        ? (readPrimaryCredential(pool.dir)?.raw ?? null)
        : readAccountCredential(join(account.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), log)
      if (raw === null || raw === '') return false
      const ok = reinstallCredential(raw, { baseDir: pool.dir, log, syncPrimaryDisk: isPrimary, respectExternalSignIn: getConfig().respectExternalSignIn }, account.alias || account.id)
      if (ok) acpPool.noteSlotOverwrite()
      return ok
    },
  })
  adapterRef = adapter
  catalogRef = catalog

  const translationWorkers = new TranslationWorkerPool({
    cfg: getConfig,
    bin,
    pool,
    log,
    isEffortUnsupported: (model) => effortStore.read().includes(model),
    rememberEffortUnsupported: rememberEffortGuarded,
  })

  const quotaHooks = createPoolQuotaHooks(pool)

  const translation = new TranslationService({
    cfg: getConfig,
    catalog: () => catalog.get(),
    getSession: (id) => sessionsSvc()?.get(id),
    autoEnabled: (id) => sessionAuto.get(id) ?? getConfig().autoTranslate,
    sessionCwd: (id) => sessionWorkspace(id),
    sessionLogPath: (id) => findSessionLogFile(dshHome(), id),
    poolQuotaHops: quotaHooks.poolQuotaHops,
    log,
    run: (req) => runTranslationStream(ctx, getConfig, log, req, translationWorkers),
    appendRecord: (sessionId, record: TranslationRecord) =>
      appendRecordTo(sessionId, TRANSLATION_RECORD_TYPE, record, 'persist translation record'),
  })

  const setOverride = (key: string, value: unknown): void => {
    binCache = undefined
    const file = overridesPath()
    const current = readOverrides(file)
    if (key in current && JSON.stringify(current[key]) === JSON.stringify(value)) return
    current[key] = value
    try {
      writeFileAtomicSync(file, JSON.stringify(current, null, 2)); getConfig.invalidate()
    } catch (e) {
      log('failed to persist override: ' + String(e))
    }
  }

  const mediaDir = (): string => {
    const cfg = getConfig()
    return cfg.mediaDir !== '' ? cfg.mediaDir : defaultMediaDir(stateDir())
  }

  const activeCwds = (): string[] => collectSessionCwds(sessionsSvc())

  const imageService = new ImageService({
    cfg: getConfig,
    bin,
    run: (call) => runViaAdapter(adapter, call),
    catalog: () => catalog.get(),
    ...quotaHooks,
    // Prefer the advertised image model, fall back to the one agy 1.5.x ships.
    imageQuotaModel: () =>
      catalog.get().models.find((m) => /image/i.test(m.id))?.id ?? PREFERRED_IMAGE_QUOTA_MODEL,
    log,
  })

  const btw = createBtwServiceForHost({
    cfg: getConfig, bin, pool, geminiKeys, catalog, semaphore, log, agyVersion: version, resolveAgyVersion: resolveVersion,
    effortUnsupported: () => effortStore.read(), onEffortUnsupported: rememberEffortGuarded,
    sessions: sessionsSvc, activeRun: (id) => adapter.activeRun(id), store,
  })
  return {
    getConfig, log, notifyPicker, bin, version, resolveVersion, status, store, pool, geminiKeys, routingBus, quota, quotaRefresher, warmup, semaphore,
    catalog, auth, poolAuth, runs, adapter, acpPool, backgroundWakeup, ecosystem, imageService, translation, translationWorkers, btw, setOverride,
    armForcedPlan: forcedPlan.arm, clearForcedPlan: forcedPlan.clear, readSessionImage: (ref: import('./media.ts').MediaRefLike) => readSessionImage(ctx, dshHome(), ref),
    readEffortUnsupported: effortStore.read, rememberEffortUnsupported: rememberEffortGuarded,
    sessionsSvc, sessionAuto,
    get lastRun() { return lastRun },
    get lastParser() { return lastParser },
    mediaDir, bridgeState, askBridgeState, bridgeSteps, webServerPort, activeCwds,
    connection: () => safeCtxGet<{ requestRejection(req: { readonly headers: Record<string, string | string[] | undefined> }): 401 | 403 | undefined }>(ctx, 'connection'),
    hostDir: '',
    setMirrorToolCheck: (fn: (sessionId?: string) => boolean): void => { mirrorToolCheck = fn },
    onConfigWritten: (_key: string, _value: unknown): void => undefined,
  }
}

export type HostServices = ReturnType<typeof createHostServices>
