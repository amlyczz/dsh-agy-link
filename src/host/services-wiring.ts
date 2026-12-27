// Cohesive factory helpers extracted from createHostServices (services.ts)
// so composition stays readable and every function remains <= 120 lines.
import { sourceKindRulesOf } from '../common/source-kinds.ts'
import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { dshHome, stateDir } from '../common/config.ts'
import { PREFERRED_IMAGE_QUOTA_MODEL } from '../common/model-lineup.ts'
import { isGeminiKeyAccountId, type ManagedAccount } from '../common/pool-types.ts'
import type { Semaphore } from '../common/semaphore.ts'
import type { PluginConfig } from '../common/types.ts'
import type { AcpSessionPool } from '../features/acp/index.ts'
import { runAcpAttempt } from '../features/acp/index.ts'
import type { AgentLike, BackgroundWakeWatcher } from '../features/background/watcher.ts'
import type { TranslationSessionLike } from '../features/translation/types.ts'
import { TranslationWorkerPool } from '../features/translation/worker.ts'
import type { MediaCapabilityService } from '../features/media/index.ts'
import { createPoolQuotaHooks } from '../provider/quota-failover.ts'
import { createMediaServiceForHost } from './media-service-wiring.ts'
import type { GeminiAppHostService } from './gemini-app-service.ts'
import { supportsSshIsolation } from '../runtime/agy/env.ts'
import type { PtcToolsServiceView } from './mcp-ptc.ts'
import { ownsNativeSubagentApproval } from './acp-mcp-approval.ts'
import { AcpMcpSessionCaches } from './acp-mcp-session-cache.ts'
import type { GeminiAppBridge } from '../provider/adapter-contract.ts'
import { AgyAdapter } from './adapter.ts'
import { DEFAULT_BRIDGE_READY_TIMEOUT_MS } from './bridge-ready.ts'
import { enterHostStep, type BridgeSteps } from './bridge-steps.ts'
import { readAccountCredential } from './credential-backup.ts'
import { prepareAccountTokenForSpawn, readPrimaryCredential, recoverPrimaryCredential, reinstallCredential } from './credential-slot.ts'
import {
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
import type { GeminiKeyPoolManager } from './gemini-key-pool.ts'
import { createBtwServiceForHost, runTranslationStream } from './host-aux-runners.ts'
import { ImageService, runViaAdapter } from './image.ts'
import { agyMcpConfigPath, mcpServerKey, type BridgeRegistryState } from './mcp-bridge.ts'
import { acpSessionServer, acpTurnOwner, bindAcpTurn, sealAcpTurn } from './acp-session-route.ts'
import type { ModelCatalog } from './models.ts'
import type { StreamJsonParser } from './parser.ts'
import type { AccountPoolManager } from './pool.ts'
import type { QuotaService } from './quota.ts'
import type { AccountQuotaRefresher } from '../features/quota/freshness.ts'
import type { RunRegistry } from './run-registry.ts'
import type { SessionStore } from './sessions.ts'
import { TRANSLATION_RECORD_TYPE, TranslationService, type TranslationRecord } from './translate.ts'
import type { AskHooksRegistryState } from './user-questions-bridge.ts'
import type { RoutingChangeBus } from '../common/routing-bus.ts'

export function safeCtxGet<T>(ctx: Context, name: string): T | undefined {
  try {
    return ctx.get(name as never) as T | undefined
  } catch {
    return undefined
  }
}

export function isSessionArchivedInCtx(ctx: Context, sessionId: string): boolean {
  try {
    const reg = safeCtxGet<{ archivedSessionIds?: Iterable<string> | { has?: (id: string) => boolean } }>(ctx, 'workspaceRegistry')
    const archived = reg?.archivedSessionIds
    if (!archived) return false
    if (typeof (archived as { has?: (id: string) => boolean }).has === 'function') {
      return (archived as { has: (id: string) => boolean }).has(sessionId)
    }
    for (const id of archived as Iterable<string>) if (id === sessionId) return true
    return false
  } catch {
    return false
  }
}

export async function resolveBackgroundAgentInCtx(
  ctx: Context,
  sessionId: string,
  log: (msg: string, level?: 'info' | 'warn') => void,
): Promise<AgentLike | null> {
  try {
    const agents = safeCtxGet<{ get?: (id: unknown) => unknown }>(ctx, 'agents')
    const live = agents?.get?.(sessionId) as AgentLike | undefined
    if (live && typeof live.followup === 'function') return live
    const ctrl = safeCtxGet<{
      resolveAgent?: (id: string) => Promise<{ agent?: AgentLike } | null | undefined>
    }>(ctx, 'sessionController')
    if (ctrl && typeof ctrl.resolveAgent === 'function') {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await ctrl.resolveAgent(sessionId)
          if (res && typeof res === 'object' && res.agent && typeof res.agent.followup === 'function') {
            return res.agent
          }
          return null
        } catch (err) {
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 250))
            continue
          }
          log('background-wakeup resolveAgent error: ' + String(err))
        }
      }
    }
  } catch (err) {
    log('background-wakeup resolveAgent error: ' + String(err))
  }
  return null
}

/**
 * Gate 3: restore the Windows machine-wide primary credential slot once no
 * secondary run owns it any more.
 */
export function createPrimarySlotRestorer(opts: {
  pool: AccountPoolManager
  acpPool: () => AcpSessionPool
  getConfig: () => PluginConfig
  log: (msg: string, level?: 'info' | 'warn') => void
}): (trigger: string) => Promise<void> {
  let restoringSlot = false
  return async (trigger: string): Promise<void> => {
    if (restoringSlot || process.platform !== 'win32' || process.env.NODE_TEST_CONTEXT !== undefined) return
    restoringSlot = true
    try {
      const cfg = opts.getConfig()
      const res = await recoverPrimaryCredential(opts.pool, {
        baseDir: opts.pool.dir,
        log: opts.log,
        respectExternalSignIn: cfg.respectExternalSignIn,
        ...(cfg.proxyUrl?.trim() ? { proxyUrl: cfg.proxyUrl.trim() } : {}),
      })
      if (res.reason === 'restored') {
        opts.acpPool().noteSlotRecovery()
        opts.log('[agy-link] restored the primary credential in the Windows slot (' + trigger + ')')
      }
    } catch (e) {
      opts.log('credential slot recovery failed (' + trigger + '): ' + String(e))
    } finally {
      restoringSlot = false
    }
  }
}

export function reinstallAccountCredentialSlot(opts: {
  pool: AccountPoolManager
  acpPool: AcpSessionPool
  getConfig: () => PluginConfig
  version: () => string | null
  log: (msg: string, level?: 'info' | 'warn') => void
  account: ManagedAccount
}): boolean {
  const { account, pool, acpPool, log } = opts
  if (isGeminiKeyAccountId(account.id)) return false
  const isPrimary = Boolean(account.systemHome || !account.dir)
  if (process.platform !== 'win32' || (!isPrimary && supportsSshIsolation(opts.version()))) return false
  const raw = isPrimary
    ? (readPrimaryCredential(pool.dir)?.raw ?? null)
    : readAccountCredential(join(account.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), log)
  if (raw === null || raw === '') return false
  const ok = reinstallCredential(
    raw,
    { baseDir: pool.dir, log, syncPrimaryDisk: isPrimary, respectExternalSignIn: opts.getConfig().respectExternalSignIn },
    account.alias || account.id,
  )
  if (ok) acpPool.noteSlotOverwrite()
  return ok
}

function runAcpAttemptForHost(
  ctx: Context,
  deps: {
    getConfig: () => PluginConfig
    catalog: ModelCatalog
    acpPool: AcpSessionPool
    bridgeState: BridgeRegistryState
    bridgeSteps: BridgeSteps
    acpMcpCaches: AcpMcpSessionCaches
  },
  attemptDeps: Parameters<typeof runAcpAttempt>[1],
  attemptInput: Parameters<typeof runAcpAttempt>[2],
  slot: Parameters<typeof runAcpAttempt>[3],
) {
  const { getConfig, catalog, acpPool, bridgeState, bridgeSteps, acpMcpCaches } = deps
  const bridge = bridgeState.bridge
  const route = attemptInput.bridgeRoute
  const owner = bridge && route ? acpTurnOwner(bridge, route, attemptInput.bridgeTurn) : undefined
  const server = attemptInput.cfg.mcpConfigScope === 'acp' && bridge && route
    ? acpSessionServer(bridge, attemptInput.sessionKey, owner) : undefined
  const trackFile = (env: NodeJS.ProcessEnv): string => {
    const file = agyMcpConfigPath('', env)
    const files = bridgeState.acpToolCacheFiles ??= new Set()
    files.add(file)
    return file
  }
  return runAcpAttempt(acpPool, {
    ...attemptDeps,
    ...(server && bridge && owner && route ? { bindBridgeRoute: bindAcpTurn(bridge, owner, route, () => bridgeState.bridge === bridge) } : {}),
    onAcpModels: (models, accId) => catalog.ingestAcpModels(models, accId),
    requestApproval: (req) => requestDshApproval(ctx, req),
    ...(server && bridge && route ? { hostOwnsMcpApproval: (name: string) =>
      bridgeState.bridge === bridge && !!owner?.valid?.() && ownsNativeSubagentApproval(
        getConfig(), bridgeSteps.resolve(route), attemptInput.sessionKey, server.name, name, ctx.get('tools') as PtcToolsServiceView | undefined,
      ),
    } : {}),
  }, attemptInput, slot, server ? [server] : undefined,
    server ? (proc, sid, env) => acpMcpCaches.track(proc, sid, trackFile(env), server.name) : undefined,
    server ? (env) => acpMcpCaches.hold(trackFile(env), server.name) : undefined,
  )
}

export function createAgyAdapterForHost(opts: {
  ctx: Context
  getConfig: () => PluginConfig
  geminiAppBridge?: () => GeminiAppBridge | undefined
  bin: () => string | null
  version: () => string | null
  resolveVersion: () => Promise<string | null>
  log: (msg: string, level?: 'info' | 'warn') => void
  catalog: ModelCatalog
  store: SessionStore
  pool: AccountPoolManager
  geminiKeys: GeminiKeyPoolManager
  routingBus: RoutingChangeBus
  quota: QuotaService
  quotaRefresher: AccountQuotaRefresher
  semaphore: Semaphore
  runs: RunRegistry
  acpPool: AcpSessionPool
  backgroundWakeup: BackgroundWakeWatcher
  bridgeState: BridgeRegistryState
  askBridgeState: AskHooksRegistryState
  bridgeSteps: BridgeSteps
  webServerPort: { current?: number }
  effortUnsupported: () => readonly string[]
  onEffortUnsupported: (model: string) => void
  sessionWorkspace: (sessionId: string) => string | undefined
  sessionWorkspaceDirs?: (sessionId: string) => readonly string[]
  consumeForcedPlanMode: (sessionId: string) => boolean
  appendAcpNotice: (sessionKey: string, notice: { kind: 'acp-reset' | 'acp-drain-aborted'; text: string }) => void
  isMirrorToolAvailable: (sessionId?: string) => boolean
  onRun: (info: {
    processOk: boolean
    processCode: string
    toolErrors: readonly string[]
    durationMs: number
    model: string
    tokenSpeed: { lastTps: number | null; avgTps: number | null; outputTokens: number; measuredSteps: number; generatingMs: number }
  }) => void
  onParser: (p: StreamJsonParser) => void
}): AgyAdapter {
  const { ctx, getConfig, log, pool, catalog, quota, acpPool, bridgeState, askBridgeState, bridgeSteps } = opts
  const acpMcpCaches = new AcpMcpSessionCaches()
  return new AgyAdapter({
    enterBridgeStep: (options) => {
      const bridge = bridgeState.bridge
      if (!bridge) return undefined
      const sessionId = getConfig().mcpConfigScope === 'acp' && options.sessionId ? String(options.sessionId) : undefined
      const lease = enterHostStep(ctx, bridgeSteps, { ...options, pinTurn: getConfig().mcpConfigScope !== 'acp' },
        mcpServerKey(bridge.port, sessionId), route => bridge.noteToolsChanged(route))
      if (!sessionId || !lease) return lease
      let route: string
      return { ...lease, bind: key => (route = lease.bind(key)), sealTurn: () => sealAcpTurn(bridge, route, lease.owner()) }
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
    getConfig, catalog, store: opts.store, pool, geminiKeys: opts.geminiKeys, routingBus: opts.routingBus, bin: opts.bin,
    ...(opts.geminiAppBridge === undefined ? {} : { geminiAppBridge: opts.geminiAppBridge }),
    acquire: (signal) => opts.semaphore.acquire(signal),
    log, runs: opts.runs,
    isMirrorToolAvailable: opts.isMirrorToolAvailable,
    getMediaBaseUrl: () => (opts.webServerPort.current ? `http://127.0.0.1:${opts.webServerPort.current}/plugins/agy-link/media` : null),
    onAccountUsed: (accountId) => { if (!isGeminiKeyAccountId(accountId)) opts.quotaRefresher.trigger(accountId) },
    ensureFreshToken: (acc) => isGeminiKeyAccountId(acc.id)
      ? Promise.resolve(true)
      : prepareAccountTokenForSpawn({ account: acc, quota, poolDir: pool.dir, log, respectExternalSignIn: getConfig().respectExternalSignIn }),
    refreshQuota: async () => {
      await quota.refreshAllQuotas(false).catch(() => undefined)
      await catalog.forceRefreshAndNotify().catch(() => undefined)
      await catalog.warmAccounts(pool.getAccounts()).catch(() => undefined)
    },
    effortUnsupported: opts.effortUnsupported,
    onEffortUnsupported: opts.onEffortUnsupported,
    sessionCwd: opts.sessionWorkspace,
    ...(opts.sessionWorkspaceDirs === undefined ? {} : { sessionWorkspaceDirs: opts.sessionWorkspaceDirs }),
    sessionGoal: (sessionId) => resolveSessionGoal(ctx, sessionId),
    sessionPlanMode: (sessionId) => resolveSessionPlanMode(ctx, sessionId),
    consumeForcedPlanMode: opts.consumeForcedPlanMode,
    sessionPendingModel: (sessionId) => resolveSessionPendingModel(ctx, sessionId),
    syncSessionModel: (sessionId, model, effort) => syncSessionModelSelection(ctx, sessionId, model, effort),
    onRun: opts.onRun,
    onParser: opts.onParser,
    readImage: (ref) => readSessionImage(ctx, dshHome(), ref),
    runAcp: (attemptDeps, attemptInput, slot) => runAcpAttemptForHost(
      ctx, { getConfig, catalog, acpPool, bridgeState, bridgeSteps, acpMcpCaches }, attemptDeps, attemptInput, slot,
    ),
    agyVersion: opts.version,
    resolveAgyVersion: opts.resolveVersion,
    backgroundObserver: opts.backgroundWakeup,
    appendAcpNotice: opts.appendAcpNotice,
    noteAcpReport: (sessionKey, text, seq) => opts.backgroundWakeup.noteAcpReport(sessionKey, text, seq),
    hasPendingHumanSteer: (sessionId) => hasPendingHumanNextStep(ctx, sessionId, sourceKindRulesOf(getConfig())),
    subscribeHumanSteer: (sessionId, onSteer) => subscribeHumanNextStep(ctx, sessionId, onSteer, () => sourceKindRulesOf(getConfig())),
    reinstallCredentialSlot: (account) => reinstallAccountCredentialSlot({
      pool, acpPool, getConfig, version: opts.version, log, account,
    }),
  })
}

export function createAuxFeatureServices(opts: {
  ctx: Context
  getConfig: () => PluginConfig
  bin: () => string | null
  version: () => string | null
  resolveVersion: () => Promise<string | null>
  log: (msg: string, level?: 'info' | 'warn') => void
  pool: AccountPoolManager
  geminiKeys: GeminiKeyPoolManager
  geminiApp: GeminiAppHostService
  mediaDir: () => string
  catalog: ModelCatalog
  semaphore: Semaphore
  store: SessionStore
  adapter: AgyAdapter
  effortUnsupported: () => readonly string[]
  rememberEffortUnsupported: (model: string) => void
  sessionsSvc: () => { get(id: unknown): TranslationSessionLike | undefined } | undefined
  sessionAuto: Map<string, boolean>
  sessionWorkspace: (sessionId: string) => string | undefined
  appendRecordTo: (sessionId: string, type: string, record: unknown, label: string) => Promise<number | null>
}) {
  const { ctx, getConfig, bin, pool, catalog, log } = opts
  const translationWorkers = new TranslationWorkerPool({
    cfg: getConfig,
    bin,
    pool,
    log,
    isEffortUnsupported: (model) => opts.effortUnsupported().includes(model),
    rememberEffortUnsupported: opts.rememberEffortUnsupported,
  })
  const quotaHooks = createPoolQuotaHooks(pool)
  const translation = new TranslationService({
    cfg: getConfig,
    catalog: () => catalog.get(),
    getSession: (id) => opts.sessionsSvc()?.get(id),
    autoEnabled: (id) => opts.sessionAuto.get(id) ?? getConfig().autoTranslate,
    sessionCwd: opts.sessionWorkspace,
    sessionLogPath: (id) => findSessionLogFile(dshHome(), id),
    poolQuotaHops: quotaHooks.poolQuotaHops,
    log,
    run: (req) => runTranslationStream(ctx, getConfig, log, req, translationWorkers),
    appendRecord: (sessionId, record: TranslationRecord) =>
      opts.appendRecordTo(sessionId, TRANSLATION_RECORD_TYPE, record, 'persist translation record'),
  })
  const mediaService: MediaCapabilityService = createMediaServiceForHost({
    getConfig,
    geminiApp: opts.geminiApp,
    geminiKeys: opts.geminiKeys,
    mediaDir: opts.mediaDir,
    log,
  })
  const imageService = new ImageService({
    cfg: getConfig,
    bin,
    run: (call) => runViaAdapter(opts.adapter, call),
    catalog: () => catalog.get(),
    ...quotaHooks,
    imageQuotaModel: () =>
      catalog.get().models.find((m) => /image/i.test(m.id))?.id ?? PREFERRED_IMAGE_QUOTA_MODEL,
    fallbackGenerate: (req, sig) => mediaService.generateImageFallback(req, sig),
    log,
  })
  const btw = createBtwServiceForHost({
    cfg: getConfig, bin, pool, geminiKeys: opts.geminiKeys, catalog, semaphore: opts.semaphore, log,
    agyVersion: opts.version, resolveAgyVersion: opts.resolveVersion,
    effortUnsupported: opts.effortUnsupported, onEffortUnsupported: opts.rememberEffortUnsupported,
    sessions: opts.sessionsSvc, sessionWorkspace: opts.sessionWorkspace, activeRun: (id) => opts.adapter.activeRun(id), store: opts.store,
  })
  return { translationWorkers, translation, imageService, mediaService, btw, stateDir }
}
