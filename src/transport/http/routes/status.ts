import type { HostServices } from '../../../host/services.ts'
import { runRoute, sendJsonWithEtag, type RawRes, type RouteRegistrar } from '../respond.ts'
import { sanitizeCatalogEntries } from '../../../host/models.ts'
import { GEMINI_KEY_ACCOUNT_ID } from '../../../common/pool-types.ts'
import { maskHttpUrl, maskPoolProxyCredentials } from '../../../common/proxy-validate.ts'
import { isOrchestratorModel } from '../../../common/orchestrator.ts'
import { hasGeminiApiKey, maskGeminiApiKey, readGeminiApiKey } from '../../../host/gemini-key-store.ts'
import { buildGeminiKeyPoolView } from '../../../domain/keys/selection.ts'
import { readGeminiKeyPoolSnapshot } from '../../../host/gemini-key-pool.ts'
import { redactLine } from '../../../host/diagnostics.ts'
import { cacheMetrics } from '../../../host/cache-metrics.ts'
import { snapshotSubagents } from '../../../features/subagent/live.ts'
import { resolveUnifiedCatalogSnapshot } from '../../../provider/model-resolution.ts'

/** UI display & command opt-out flags mirrored from config into the status payload. */
function uiAndCommandFlags(cfg: ReturnType<HostServices['getConfig']>) {
  return {
    showHeaderBadge: cfg.showHeaderBadge,
    showTranslateAction: cfg.showTranslateAction,
    showOrchestration: cfg.showOrchestration,
    nativeSubagents: cfg.nativeSubagents,
    nativeUpdateSteps: cfg.nativeUpdateSteps,
    forwardSystemPrompt: cfg.forwardSystemPrompt,
    showDecisionChips: cfg.showDecisionChips,
    builtInMediaPreviewOnly: cfg.builtInMediaPreviewOnly,
    enhanceMediaLinks: cfg.enhanceMediaLinks,
    poolWideCatalog: cfg.poolWideCatalog,
    btwEnabled: cfg.btwEnabled,
    slashCommandsEnabled: cfg.slashCommandsEnabled,
    tslEnabled: cfg.tslEnabled,
  }
}

const sanitizedCatalogCache = new WeakMap<readonly unknown[], Array<{ id: string; name: string; efforts: string[] }>>()

function cachedSanitizedEntries(models: readonly unknown[]): Array<{ id: string; name: string; efforts: string[] }> {
  const hit = sanitizedCatalogCache.get(models)
  if (hit) return hit
  const computed = sanitizeCatalogEntries(models as Parameters<typeof sanitizeCatalogEntries>[0]).entries
  sanitizedCatalogCache.set(models, computed)
  return computed
}

function collectAccountModels(
  catalog: HostServices['catalog'],
  accounts: readonly { id: string }[],
): Record<string, Array<{ id: string; name: string; efforts: string[] }>> {
  const out: Record<string, Array<{ id: string; name: string; efforts: string[] }>> = {}
  if (typeof catalog.getAccountCatalog !== 'function') return out
  for (const acc of accounts) {
    const accCat = catalog.getAccountCatalog(acc.id)
    if (accCat && accCat.source === 'discovered' && accCat.models.length > 0) {
      out[acc.id] = cachedSanitizedEntries(accCat.models)
    }
  }
  return out
}

type GeminiAppPublicStatusLike = ReturnType<NonNullable<HostServices['geminiApp']>['publicStatus']>

function resolveStatusCatalogView(
  services: HostServices,
  cfg: ReturnType<HostServices['getConfig']>,
  poolData: ReturnType<HostServices['pool']['getPoolData']> | undefined,
  geminiAppStatus: GeminiAppPublicStatusLike | null,
) {
  const { pool, catalog } = services
  const cat = catalog.get()
  const snap = resolveUnifiedCatalogSnapshot(
    {
      catalog,
      ...(pool ? { pool } : {}),
      ...(services.geminiKeys ? { geminiKeys: services.geminiKeys } : {}),
      ...(services.geminiApp && geminiAppStatus ? {
        geminiApp: {
          config: { enabled: geminiAppStatus.enabled, active: geminiAppStatus.active },
          pool: services.geminiApp.pool.snapshot(),
          driverKinds: services.geminiApp.supportedDriverKinds(),
          ...(geminiAppStatus.capabilities !== undefined ? { capabilities: geminiAppStatus.capabilities } : {}),
          ...(geminiAppStatus.accountCapabilities ? { accountCapabilities: geminiAppStatus.accountCapabilities } : {}),
        },
      } : {}),
      getConfig: () => cfg,
      isEffortUnsupported: () => false,
      warnOnce: () => {},
    },
    { enabledOnly: false, mutateActiveLookup: false, ...(poolData ? { poolData } : {}) },
  )
  const sanitizedCatalogModels = (cfg.showOrchestration
    ? snap.mergedModels
    : snap.mergedModels.filter((m) => !isOrchestratorModel(m.id))
  ).map((m) => ({
    id: m.id,
    name: m.name,
    efforts: Array.isArray(m.efforts) ? [...m.efforts] : [],
  }))
  const activeCat = snap.activeKind === 'gemini_key' && typeof catalog.getAccountCatalog === 'function'
    ? (catalog.getAccountCatalog(snap.activeKeyCatalogId) ?? catalog.getAccountCatalog(GEMINI_KEY_ACCOUNT_ID) ?? cat)
    : ((!cfg.poolWideCatalog && snap.activeKind === 'oauth' && snap.activeAcc && typeof catalog.getAccountCatalog === 'function')
        ? (catalog.getAccountCatalog(snap.activeAcc.id) ?? cat)
        : cat)
  const catalogCount = typeof catalog.getModelsForAccount === 'function'
    ? sanitizedCatalogModels.length
    : activeCat.models.length
  return {
    activeCredentialKind: snap.activeKind,
    sanitizedCatalogModels,
    activeCat,
    cat,
    catalogCount,
    accountModels: collectAccountModels(catalog, poolData?.accounts ?? []),
  }
}

function buildGeminiAppStatusView(gs: GeminiAppPublicStatusLike | null) {
  if (!gs) return null
  return {
    enabled: gs.enabled,
    active: gs.active,
    defaultDriverKind: gs.defaultDriverKind,
    ...(gs.systemProxy ? { systemProxy: gs.systemProxy } : {}),
    ...(gs.detectedEmail ? { detectedEmail: gs.detectedEmail } : {}),
    capabilities: gs.capabilities,
    ...(gs.accountCapabilities ? { accountCapabilities: gs.accountCapabilities } : {}),
    pool: gs.pool,
    slot: gs.slot,
    proxyGateway: gs.proxyGateway,
  }
}

function buildMediaStatusFields(services: HostServices, cfg: ReturnType<HostServices['getConfig']>) {
  return {
    imageTool: cfg.imageTool,
    mediaTool: cfg.mediaTool,
    researchTool: cfg.researchTool,
    paidMediaFallback: cfg.paidMediaFallback,
    ...(services.mediaService ? {
      mediaCapabilities: {
        authorized: [...services.mediaService.authorizedCapabilities()],
        available: [...services.mediaService.availableCapabilities()],
      },
    } : {}),
  }
}

function handleStatus(services: HostServices, req: unknown, res: unknown): void {
  const { getConfig, bin, store, pool, quota, warmup, auth, poolAuth, adapter, acpPool, backgroundWakeup, translation, lastRun } = services
  const { version: versionCache, dormantReason } = services.status
      runRoute(res, async () => {
        const cfg = getConfig()
        const poolData = pool?.getPoolData ? pool.getPoolData(cfg.proxyUrl?.trim() || undefined) : undefined
        const geminiAppStatus = services.geminiApp ? services.geminiApp.publicStatus() : null
        const { activeCredentialKind, sanitizedCatalogModels, activeCat, cat, catalogCount, accountModels } = resolveStatusCatalogView(services, cfg, poolData, geminiAppStatus)
        const rawAcpStatus = typeof acpPool?.status === 'function' ? acpPool.status() : null
        const acpStatus = rawAcpStatus && typeof rawAcpStatus === 'object' && 'availableCommands' in rawAcpStatus
          ? (({ availableCommands: _omit, ...rest }) => rest)(rawAcpStatus as Record<string, unknown>)
          : rawAcpStatus
        const safePoolData = poolData ? maskPoolProxyCredentials(poolData) : undefined
        const safeAgySettings = cfg.agySettings ? redactLine(cfg.agySettings) : cfg.agySettings
        const geminiKeyPool = services.geminiKeys
          ? services.geminiKeys.getPublicView()
          : buildGeminiKeyPoolView(readGeminiKeyPoolSnapshot(), maskGeminiApiKey)
        const safeGeminiBaseUrl = cfg.geminiBaseUrl ? (maskHttpUrl(cfg.geminiBaseUrl) ?? cfg.geminiBaseUrl) : cfg.geminiBaseUrl
        const activeKeySummary = geminiKeyPool.keys.find((k) => k.id === (geminiKeyPool.activeKeyId ?? geminiKeyPool.resolvedActiveKeyId)) ?? geminiKeyPool.keys[0]
        const keyConfigured = geminiKeyPool.keys.length > 0 || hasGeminiApiKey()
        const keyMasked = activeKeySummary?.masked || (keyConfigured ? maskGeminiApiKey(readGeminiApiKey()) : '')
        const uiStatus = {
          plugin: 'dsh-agy-link',
          bin: bin(),
          version: versionCache,
          dormantReason,
          enabled: cfg.enabled,
          authMode: cfg.authMode,
          activeCredentialKind,
          poolFallbackOrder: cfg.poolFallbackOrder,
          poolSelectionPolicy: cfg.poolSelectionPolicy,
          credentialOrder: cfg.credentialOrder,
          useG1Credits: cfg.useG1Credits,
          lowQuotaCooldown: cfg.lowQuotaCooldown,
          mcpEagerTools: cfg.mcpEagerTools,
          bootProbeEnabled: cfg.bootProbeEnabled,
          mcpToolReport: services.mcpToolReport?.() ?? null,
          autoCompactOverride: cfg.autoCompactOverride,
          geminiBaseUrl: safeGeminiBaseUrl,
          geminiApiKey: {
            configured: keyConfigured,
            masked: keyMasked,
            baseUrl: safeGeminiBaseUrl,
          },
          geminiKeyPool,
          geminiApp: buildGeminiAppStatusView(geminiAppStatus),
          permissionMode: cfg.permissionMode,
          sandbox: cfg.sandbox,
          agent: cfg.agent,
          agySettings: safeAgySettings,
          transport: cfg.transport,
          acpStatus,
          backgroundWakeup: cfg.backgroundWakeup,
          mcpBridge: cfg.mcpBridge,
          mcpBridgeScope: cfg.mcpBridgeScope,
          mcpConfigScope: cfg.mcpConfigScope,
          mcpUseHostToolPolicy: cfg.mcpUseHostToolPolicy,
          mcpNativeWeb: cfg.mcpNativeWeb,
          mcpSchemaDoctor: cfg.mcpSchemaDoctor !== false,
          bridgeDiagnostic: adapter.bridgeDiagnostic ?? null,
          backgroundWakeupTtlMinutes: cfg.backgroundWakeupTtlMinutes,
          backgroundWakeupMaxPerSession: cfg.backgroundWakeupMaxPerSession,
          backgroundWakeState: typeof backgroundWakeup?.status === 'function' ? backgroundWakeup.status() : null,
          ...buildMediaStatusFields(services, cfg),
          syncAccountCustomizations: cfg.syncAccountCustomizations,
          workspaceRoot: cfg.workspaceRoot,
          addDirs: Array.isArray(cfg.addDirs) ? cfg.addDirs : [],
          defaultModel: cfg.defaultModel,
          defaultEffort: cfg.defaultEffort,
          orchestratorPlannerModel: cfg.orchestratorPlannerModel,
          orchestratorPlannerEffort: cfg.orchestratorPlannerEffort,
          orchestratorExecutorModel: cfg.orchestratorExecutorModel,
          orchestratorExecutorEffort: cfg.orchestratorExecutorEffort,
          askTool: cfg.askTool,
          auth: auth.status(),
          poolAuth: poolAuth.status(),
          pool: safePoolData,
          // Real in-flight refreshes. The client used to derive "syncing" from
          // its own click, which cleared the moment the route answered — so a
          // ~55s serial cascade showed no progress at all.
          quotaRefreshing: typeof quota?.refreshingAccounts === 'function' ? quota.refreshingAccounts() : [],
          quotaRefreshAll: typeof quota?.isRefreshingAll === 'function' ? quota.isRefreshingAll() : false,
          warmupState: typeof warmup?.status === 'function' ? warmup.status() : null,
          // Live agy-internal subagents per session (header badge). Empty when idle.
          subagents: snapshotSubagents(),
          catalog: { source: activeCat.source, count: catalogCount, lastError: activeCat.lastError ?? cat.lastError ?? null },
          // Dynamically reflects models supported by the currently active account (e.g. hides Argon when active lacks Argon)
          catalogModels: sanitizedCatalogModels,
          accountModels,
          hiddenModels: cfg.hiddenModels,
          selectedModels: cfg.selectedModels,
          autoWarmup: cfg.autoWarmup,
          warmupModels: cfg.warmupModels,
          warmupWindows: cfg.warmupWindows,
          warmupMaxProbesPerRun: cfg.warmupMaxProbesPerRun,
          autoTranslate: cfg.autoTranslate,
          translateDisplay: cfg.translateDisplay,
          translateModel: cfg.translateModel,
          translateEffort: cfg.translateEffort,
          translateTargetLanguage: cfg.translateTargetLanguage,
          ...uiAndCommandFlags(cfg),
          imageModel: cfg.imageModel,
          imageEffort: cfg.imageEffort,
          imageOutputDir: cfg.imageOutputDir,
          btwModel: cfg.btwModel,
          btwEffort: cfg.btwEffort,
          translateState: { pending: translation.pendingFor(), stats: translation.stats() },
          bindings: Object.keys(store.all()).length,
          effortUnsupported: adapter.effortUnsupportedModels(),
        }
        // Hash UI-relevant fields for ETag so volatile diagnostic counters
        // (`cacheStats`, `lastRun`) do not bust 304 Not Modified on every turn,
        // while fresh 200 responses still deliver the full diagnostic payload.
        sendJsonWithEtag(req, res as RawRes, 200, {
          ...uiStatus,
          cacheStats: cacheMetrics.snapshot(),
          lastRun,
        }, uiStatus)
      })
}

export function register(reg: RouteRegistrar, services: HostServices): void {
  reg({ kind: 'exact', path: '/plugins/agy-link/status', handler: (req, res) => handleStatus(services, req, res) })
}
