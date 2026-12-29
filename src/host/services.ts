// Shared host services for dsh-agy-link.
import type { Context } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import { dshHome, overridesPath, readOverrides, resolveConfig, stateDir } from '../common/config.ts'
import { RoutingChangeBus } from '../common/routing-bus.ts'
import { Semaphore } from '../common/semaphore.ts'
import { geminiKeyAccountId, isGeminiKeyAccountId, modelMatches, type ManagedAccount } from '../common/pool-types.ts'
import { PROVIDER_ID, type PluginConfig } from '../common/types.ts'
import { AcpSessionPool } from '../features/acp/index.ts'
import { BackgroundWakeWatcher } from '../features/background/watcher.ts'
import { EcosystemService } from '../features/ecosystem/index.ts'
import { AccountQuotaRefresher } from '../features/quota/freshness.ts'
import { supportsSshIsolation } from '../runtime/agy/env.ts'
import { buildAgyEnv, setGeminiApiKeyReader, setGeminiKeyCredentialsReader } from '../runtime/net/account-env.ts'
import type { AgyAdapter } from './adapter.ts'
import type { GeminiAppBridge } from '../provider/adapter-contract.ts'
import { AuthHelper } from './auth.ts'
import { BridgeSteps } from './bridge-steps.ts'
import { createCachedConfigResolver } from './config-cache.ts'
import { collectSessionCwds, readSessionImage, resolveSessionGoal, sessionWorkingCwd, sessionWorkspaceDirs } from './dsh-session-bridge.ts'
import { createEffortUnsupportedStore } from './effort-unsupported-store.ts'
import { GeminiAppHostService } from './gemini-app-service.ts'
import { GeminiKeyPoolManager } from './gemini-key-pool.ts'
import { createCatalogDiscoverFn, readGeminiApiKey } from './gemini-key-store.ts'
import { createForcedPlanGuard } from './host-aux-runners.ts'
import { agyMcpConfigPath, registerBridgeMcpConfig, type BridgeRegistryState } from './mcp-bridge.ts'
import { isStaleAccountCatalog } from '../domain/models/catalog-merge.ts'
import { defaultMediaDir } from './media.ts'
import { ModelCatalog } from './models.ts'
import { setRuntimeAgyVersion } from './oauth.ts'
import { resolveVersionWithCache } from './version-cache.ts'
import { optionalService } from './optional-service.ts'
import { StreamJsonParser } from './parser.ts'
import { AccountPoolManager } from './pool.ts'
import { PoolAuthFlow } from './pool-auth.ts'
import { QuotaService } from './quota.ts'
import { buildCliQuotaDeps } from './quota-cli-deps.ts'
import { RunRegistry } from './run-registry.ts'
import { healAgyBinAfterFailedUpdate, isCmdShim, isolatedHomeEnv, parseVersion, probeProcess, resolveAgyBin } from './runner.ts'
import { ACP_REPORT_RECORD_TYPE, createSessionRecords } from './session-records.ts'
import { SessionStore } from './sessions.ts'
import {
  createAgyAdapterForHost,
  createAuxFeatureServices,
  createPrimarySlotRestorer,
  isSessionArchivedInCtx,
  resolveBackgroundAgentInCtx,
  safeCtxGet,
} from './services-wiring.ts'
import { agyHooksConfigPath, registerAskHooksConfig, type AskHooksRegistryState } from './user-questions-bridge.ts'
import { WarmupService } from './warmup.ts'
import { detectSystemProxy, detectSystemProxyNonBlocking } from './wincred.ts'

type LastRunTelemetry = {
  processOk: boolean
  processCode: string
  toolErrors: readonly string[]
  durationMs: number
  model: string
  tokenSpeed: { lastTps: number | null; avgTps: number | null; outputTokens: number; measuredSteps: number; generatingMs: number }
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

function createCoreHostHelpers(ctx: Context, entryConfig: Record<string, unknown>, onVersionChanged: () => void) {
  const tag = '[dsh-agy-link] '
  const log = (msg: string, level: 'info' | 'warn' = 'info') => {
    const logger = (ctx as unknown as { logger?: Partial<Record<'info' | 'warn', (m: string) => void>> }).logger
    if (level === 'warn' && logger?.warn) logger.warn(tag + msg)
    else logger?.info?.(tag + (level === 'warn' ? 'WARNING: ' : '') + msg)
  }
  const state = {
    binCache: undefined as string | null | undefined,
    versionCache: null as string | null,
    dormantReason: null as string | null,
    lastRun: null as LastRunTelemetry | null,
    lastParser: new StreamJsonParser(),
  }
  const getConfig = createCachedConfigResolver((): PluginConfig => resolveConfig(entryConfig))
  let adapterSyncFn: (() => void) | null = null
  const setAdapterSync = (fn: (() => void) | null): void => { adapterSyncFn = fn }
  const notifyPicker = (): void => {
    try { adapterSyncFn?.() } catch (e) { log('adapter sync failed: ' + String(e), 'warn') }
    try { ;(ctx.emit as (event: string, ...args: unknown[]) => void)('llm/models-updated', PROVIDER_ID) } catch { /* host optional */ }
    try { ctx.emit('llm/adapters-updated') } catch { /* host optional */ }
  }
  const bin = (): string | null => {
    // Re-probe if a previously cached binary disappeared (e.g. live agy self-update rename).
    if (state.binCache !== undefined && state.binCache !== null && !existsSync(state.binCache)) {
      state.binCache = undefined
    }
    if (state.binCache === undefined || state.binCache === null) {
      const hit = resolveAgyBin(getConfig())
      if (hit === null || isCmdShim(hit)) {
        // agy's own updater can rename the running exe away and fail to swap
        // the staged build back in (see self-heal.ts). Restore the newest
        // backup that proves it runs before giving up or falling back to a shim.
        const healed = healAgyBinAfterFailedUpdate(getConfig())
        if (healed.bin !== null) {
          log('[agy-bin] restored agy ' + (healed.version ?? 'unknown') + ' from ' + (healed.from ?? '?') +
            ' after an interrupted self-update' +
            (healed.quarantined === null ? '' : ' (quarantined staged update at ' + healed.quarantined + ')'))
          state.binCache = healed.bin
        } else {
          state.binCache = hit
        }
      } else {
        state.binCache = hit
      }
    }
    return state.binCache
  }
  const version = () => state.versionCache
  const status = {
    get version(): string | null { return state.versionCache },
    set version(v: string | null) { state.versionCache = v },
    get dormantReason(): string | null { return state.dormantReason },
    set dormantReason(v: string | null) { state.dormantReason = v },
  }
  // Boot, MCP and lease acquisition share one probe. Later callers can retry a failed probe.
  let versionProbe: Promise<string | null> | null = null
  const resolveVersion = (): Promise<string | null> => {
    if (state.versionCache !== null) return Promise.resolve(state.versionCache)
    const b = bin()
    if (!b) return Promise.resolve(null)
    versionProbe ??= resolveVersionWithCache({
      bin: b,
      cacheFile: join(stateDir(), 'agy-version-cache.json'),
      probe: async () => parseVersion((await probeProcess(b, ['--version'], 10_000, undefined, undefined, getConfig().suppressAgyAutoUpdate)).stdout),
    }).then((parsed) => {
        const previous = state.versionCache
        state.versionCache = parsed
        if (parsed) {
          setRuntimeAgyVersion(parsed)
          if (previous !== parsed) onVersionChanged()
        }
        return parsed
      })
      .finally(() => { versionProbe = null })
    return versionProbe
  }
  return { log, state, getConfig, notifyPicker, setAdapterSync, bin, version, status, resolveVersion }
}

function autoIncludeNewModelsInOverrides(
  newModelIds: readonly string[],
  invalidateConfig: () => void,
  log: (msg: string, level?: 'info' | 'warn') => void,
): void {
  const overrides = readOverrides()
  const rawSelected = overrides.selectedModels
  if (!Array.isArray(rawSelected) || rawSelected.length === 0) return
  const selected = rawSelected.filter((s): s is string => typeof s === 'string' && s.trim() !== '')
  if (selected.length === 0) return
  const hidden = Array.isArray(overrides.hiddenModels)
    ? overrides.hiddenModels.filter((s): s is string => typeof s === 'string' && s.trim() !== '')
    : []
  const toAdd = newModelIds.filter((id) =>
    !hidden.some((h) => modelMatches(h, id)) && !selected.some((w) => modelMatches(w, id)))
  if (toAdd.length === 0) return
  const next = { ...overrides, selectedModels: [...selected, ...toAdd] }
  try {
    writeFileAtomicSync(overridesPath(), JSON.stringify(next, null, 2), 0o600)
    invalidateConfig()
    log(`auto-enabled newly discovered model(s) in selectedModels: ${toAdd.join(', ')}`)
  } catch (err) {
    log(`failed to auto-enable new model(s): ${String(err)}`, 'warn')
  }
}

function wirePoolAndAccountRuntime(opts: {
  ctx: Context
  getConfig: () => PluginConfig
  invalidateConfig: () => void
  bin: () => string | null
  version: () => string | null
  log: (msg: string, level?: 'info' | 'warn') => void
  notifyPicker: () => void
}) {
  const { ctx, getConfig, invalidateConfig, bin, version, log, notifyPicker } = opts
  const store = new SessionStore(join(stateDir(), 'sessions.json'), { debounceMs: 300, maxWaitMs: 1000 })
  const routingBus = new RoutingChangeBus()
  const pool = new AccountPoolManager()
  const geminiKeys = new GeminiKeyPoolManager()
  pool.setPolicyGetter(() => getConfig().poolSelectionPolicy)
  pool.setLowQuotaCooldownGetter(() => getConfig().lowQuotaCooldown)
  pool.onChange = () => { routingBus.notify(); notifyPicker() }
  geminiKeys.onChange = () => { routingBus.notify(); notifyPicker() }
  setGeminiApiKeyReader(readGeminiApiKey)
  setGeminiKeyCredentialsReader((accountId) => geminiKeys.resolveCredentials(accountId, getConfig().geminiBaseUrl))
  const quota = new QuotaService(pool, () => getConfig().proxyUrl || detectSystemProxy() || '', version, {
    ...buildCliQuotaDeps({
      bin, viaCli: () => getConfig().quotaViaCli, preemptAutoUpdate: () => getConfig().suppressAgyAutoUpdate,
      poolDir: () => pool.dir, respectExternalSignIn: () => getConfig().respectExternalSignIn, log,
    }),
    respectExternalSignIn: () => getConfig().respectExternalSignIn,
  })
  const getDiscoveryEnv = (account?: ManagedAccount): NodeJS.ProcessEnv => {
    const cfg = getConfig()
    const env = buildAgyEnv({ ...(account === undefined ? {} : { account }), cfg, telemetryFlags: true })
    if (cfg.authMode !== 'gemini_api_key' && !isGeminiKeyAccountId(account?.id)) {
      delete env.GEMINI_API_KEY
      delete env.GOOGLE_API_KEY
      delete env.GOOGLE_GEMINI_BASE_URL
    }
    return env
  }
  const catalog = new ModelCatalog(
    createCatalogDiscoverFn({ bin, version, pool, geminiKeys, getConfig, getDiscoveryEnv, log }),
    getConfig().fallbackModels, getConfig().modelsCacheTtlMs, notifyPicker,
    {
      cacheFile: join(stateDir(), 'model-catalog.json'),
      agyVersion: version,
      onNewModelsDiscovered: (ids) => autoIncludeNewModelsInOverrides(ids, invalidateConfig, log),
    },
  )
  pool.setCatalog(catalog)
  const sessionsSvc = () => optionalService<{ get(id: unknown): SessionLike | undefined }>(ctx, 'sessions')
  const { appendRecordTo, appendPluginRecordTo, appendAcpNotice } = createSessionRecords({ session: (id) => sessionsSvc()?.get(id), log })
  const bridgeState: BridgeRegistryState = { bridge: null, restores: [], log }
  const askBridgeState: AskHooksRegistryState = { server: null, restores: [] }
  const ecosystem = new EcosystemService({ pool, getConfig, log })
  let acpPoolRef: AcpSessionPool | null = null
  const restorePrimarySlot = createPrimarySlotRestorer({ pool, acpPool: () => acpPoolRef!, getConfig, log })
  const isArchived = (sid: string) => isSessionArchivedInCtx(ctx, sid)
  const acpPool = new AcpSessionPool({
    bin, cfg: getConfig, log, isArchived,
    onDrainExpired: info => log(`[acp] drain overdue (${info.reason}); preserving background work`, 'warn'),
    onDrainClosed: () => { void restorePrimarySlot('drain-closed') },
    onIdle: () => { void restorePrimarySlot('idle') },
  })
  acpPoolRef = acpPool
  geminiKeys.onKeyChanged = (keyId) => { acpPool.evictAccount(geminiKeyAccountId(keyId), false); routingBus.notify() }
  geminiKeys.onKeyRemoved = (keyId) => { acpPool.evictAccount(geminiKeyAccountId(keyId), true); routingBus.notify() }
  const poolAuth = new PoolAuthFlow(pool, quota, log, {
    onUpdate: () => { notifyPicker(); const activeId = pool.getActiveAccountId('google'); if (activeId) void catalog.forceRefreshAndNotify(activeId).catch(() => undefined) },
    onAccountReauthenticated: (id) => { acpPool.evictAccount(id) },
    onIsolatedAccountCommitted: (acc) => {
      const cfg = getConfig()
      if (cfg.syncAccountCustomizations) ecosystem.syncAccount(acc)
      if (bridgeState.bridge !== null && acc.dir && (cfg.mcpConfigScope === 'global' || cfg.mcpConfigScope === 'both')) {
        registerBridgeMcpConfig(bridgeState, agyMcpConfigPath('', isolatedHomeEnv(acc.dir)), cfg.mcpSchemaDoctor)
      }
      if (askBridgeState.server !== null && acc.dir && cfg.hooksConfigPath === '') {
        registerAskHooksConfig(askBridgeState, agyHooksConfigPath('', '', isolatedHomeEnv(acc.dir)))
      }
    },
  })
  return {
    store, routingBus, pool, geminiKeys, quota, catalog, sessionsSvc, appendRecordTo, appendPluginRecordTo,
    appendAcpNotice, bridgeState, askBridgeState, ecosystem, acpPool, poolAuth, isArchived,
  }
}

function makeGeminiAppBridge(get: () => GeminiAppHostService | undefined): () => GeminiAppBridge | undefined {
  return () => {
    const ga = get()
    if (ga === undefined) return undefined
    return {
      canServe: (options) => ga.canServeAgyModel(options),
      stream: (options) => ga.adapter.stream(options as unknown as Parameters<typeof ga.adapter.stream>[0]),
      streamAccount: (accountId, options) =>
        ga.adapter.streamAccount(accountId, options as unknown as Parameters<typeof ga.adapter.stream>[0]),
      getConfigView: () => ({ enabled: ga.getConfig().enabled, active: ga.getConfig().active }),
      getPoolSnapshot: () => ga.pool.snapshot(),
      getDriverKinds: () => ga.supportedDriverKinds(),
      getCapabilities: () => ga.publicStatus().capabilities,
      getAccountCapabilities: () => ga.publicStatus().accountCapabilities,
    }
  }
}

export function createHostServices(ctx: Context, entryConfig: Record<string, unknown> = {}) {
  const { log, state, getConfig, notifyPicker, setAdapterSync, bin, version, status, resolveVersion } = createCoreHostHelpers(ctx, entryConfig, () => {
    core.bridgeState.bridge?.noteToolsChanged()
  })
  const core = wirePoolAndAccountRuntime({ ctx, getConfig, invalidateConfig: () => getConfig.invalidate(), bin, version, log, notifyPicker })
  const { store, routingBus, pool, geminiKeys, quota, catalog, sessionsSvc, appendRecordTo, appendPluginRecordTo, appendAcpNotice, bridgeState, askBridgeState, ecosystem, acpPool, poolAuth, isArchived } = core

  let adapterRef: AgyAdapter | null = null
  const quotaRefresher = new AccountQuotaRefresher(
    async (accountId) => { const acc = pool.getAccount(accountId); if (acc !== undefined) await quota.refreshAccountQuota(acc, false) },
    undefined, undefined, { isBusy: () => adapterRef !== null && adapterRef.activeRunCount() > 0 },
  )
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

  const effortStore = createEffortUnsupportedStore({ stateDir, notifyPicker, log })
  const rememberEffortGuarded = (model: string): void => {
    if (catalog.advertisedEfforts(model).length > 0) return
    effortStore.remember(model)
  }
  const warmup = new WarmupService(pool, quota, () => getConfig().proxyUrl || detectSystemProxy() || '', version, getConfig, log, undefined, {
    bin, effortUnsupported: () => effortStore.read(), onEffortUnsupported: rememberEffortGuarded,
    isBusy: () => (adapterRef?.activeRunCount() ?? 0) > 0,
  })
  pool.onPlanTierChanged = (acc) => {
    if (catalog.invalidateAccount(acc.id)) {
      notifyPicker()
      if (pool.getActiveAccountId('google') === acc.id) void catalog.forceRefreshAndNotify(acc.id).catch(() => undefined)
    }
  }
  pool.onQuotaUpdated = (acc) => {
    if (isStaleAccountCatalog(acc, catalog.getAccountCatalog(acc.id)) && catalog.invalidateAccount(acc.id)) {
      notifyPicker()
    }
    warmup.observeAccountQuotas(acc)
  }

  const semaphore = new Semaphore(() => getConfig().maxConcurrent)
  const sessionWorkspace = (sessionId: string): string | undefined =>
    sessionWorkingCwd(ctx, sessionsSvc(), sessionId)
  const sessionAuto = new Map<string, boolean>()
  const bridgeSteps = new BridgeSteps()
  const runs = new RunRegistry()
  const webServerPort: { current?: number } = {}
  const auth = new AuthHelper(bin, () => getConfig().suppressAgyAutoUpdate)
  const forcedPlan = createForcedPlanGuard()
  const backgroundWakeup = new BackgroundWakeWatcher({
    getConfig, log, getActiveRun: (sessionId) => adapterRef?.getActiveRun(sessionId),
    retainAcpSession: (sid, sessionKey) => acpPool.retainSession(sid, sessionKey),
    hasActiveAcpWork: (sessionId) => acpPool.hasActiveWorkForSession(sessionId),
    isArchived,
    resolveAgent: (sessionId) => resolveBackgroundAgentInCtx(ctx, sessionId, log),
    presentAcpReport: async (sessionId, text) => {
      const seq = await appendPluginRecordTo(sessionId, ACP_REPORT_RECORD_TYPE, { text, at: Date.now() })
      return seq === null ? false : seq
    },
    hasArmedGoal: (sessionId) => resolveSessionGoal(ctx, sessionId) != null,
  })
  let mirrorToolCheck: ((sessionId?: string) => boolean) | undefined = undefined
  let geminiAppRef: GeminiAppHostService | undefined
  const adapter = createAgyAdapterForHost({
    ctx, getConfig, bin, version, resolveVersion, log, catalog, store, pool, geminiKeys, routingBus,
    geminiAppBridge: makeGeminiAppBridge(() => geminiAppRef),
    quota, quotaRefresher, semaphore, runs, acpPool, backgroundWakeup, bridgeState, askBridgeState,
    bridgeSteps, webServerPort, effortUnsupported: () => effortStore.read(), onEffortUnsupported: rememberEffortGuarded,
    sessionWorkspace, sessionWorkspaceDirs: (id: string) => sessionWorkspaceDirs(ctx, sessionsSvc(), id), consumeForcedPlanMode: forcedPlan.consume, appendAcpNotice,
    isMirrorToolAvailable: (sessionId) => (mirrorToolCheck ? mirrorToolCheck(sessionId) : true),
    onRun: (info) => { state.lastRun = info }, onParser: (p) => { state.lastParser = p },
  })
  adapterRef = adapter
  const mediaDir = (): string => { const cfg = getConfig(); return cfg.mediaDir !== '' ? cfg.mediaDir : defaultMediaDir(stateDir()) }
  const geminiApp = new GeminiAppHostService({
    resolveWorkdir: (sid) => (sid ? sessionWorkspace(sid) : undefined) ?? getConfig().workspaceRoot ?? process.cwd(),
    resolveGlobalProxy: () => getConfig().proxyUrl.trim() || detectSystemProxyNonBlocking() || undefined,
    onChanged: () => { routingBus.notify(); notifyPicker() },
    log,
  })
  geminiAppRef = geminiApp
  const aux = createAuxFeatureServices({
    ctx, getConfig, bin, version, resolveVersion, log, pool, geminiKeys, geminiApp, mediaDir, catalog, semaphore, store, adapter,
    effortUnsupported: () => effortStore.read(), rememberEffortUnsupported: rememberEffortGuarded,
    sessionsSvc, sessionAuto, sessionWorkspace, appendRecordTo,
  })
  const setOverride = (key: string, value: unknown): void => {
    state.binCache = undefined
    const file = overridesPath()
    const current = readOverrides(file)
    if (key in current && JSON.stringify(current[key]) === JSON.stringify(value)) return
    current[key] = value
    try { writeFileAtomicSync(file, JSON.stringify(current, null, 2)); getConfig.invalidate() } catch (e) { log('failed to persist override: ' + String(e)) }
  }
  return {
    getConfig, log, notifyPicker, bin, version, resolveVersion, status, store, pool, geminiKeys, geminiApp, routingBus,
    quota, quotaRefresher, warmup, semaphore, catalog, auth, poolAuth, runs, adapter, acpPool, backgroundWakeup,
    ecosystem, imageService: aux.imageService, mediaService: aux.mediaService, translation: aux.translation, translationWorkers: aux.translationWorkers,
    btw: aux.btw, setOverride, armForcedPlan: forcedPlan.arm, clearForcedPlan: forcedPlan.clear,
    readSessionImage: (ref: import('./media.ts').MediaRefLike) => readSessionImage(ctx, dshHome(), ref),
    readEffortUnsupported: effortStore.read, rememberEffortUnsupported: rememberEffortGuarded,
    sessionsSvc, sessionAuto, sessionWorkspace,
    get lastRun() { return state.lastRun }, get lastParser() { return state.lastParser },
    mediaDir,
    bridgeState, askBridgeState, bridgeSteps, webServerPort,
    mcpToolReport: () => bridgeState.bridge?.toolReport?.() ?? null,
    activeCwds: (): string[] => collectSessionCwds(sessionsSvc(), ctx),
    connection: () => safeCtxGet<{ requestRejection(req: { readonly headers: Record<string, string | string[] | undefined> }): 401 | 403 | undefined }>(ctx, 'connection'),
    hostDir: '', setMirrorToolCheck: (fn: (sessionId?: string) => boolean): void => { mirrorToolCheck = fn },
    setAdapterSync,
    onConfigWritten: (_key: string, _value: unknown): void => undefined,
  }
}

export type HostServices = ReturnType<typeof createHostServices>
