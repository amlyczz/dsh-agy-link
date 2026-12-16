import type { HostServices } from '../../../host/services.ts'
import { runRoute, sendJsonWithEtag, type RawRes, type RouteRegistrar } from '../respond.ts'
import { sanitizeCatalogEntries } from '../../../host/models.ts'
import { mergeCatalogWithQuotaModels, quotaCatalogForAccount } from '../../../domain/models/quota-catalog.ts'
import { GEMINI_KEY_ACCOUNT_ID, geminiKeyAccountId, LLM_GATEWAY_ACCOUNT_ID, type ManagedAccount } from '../../../common/pool-types.ts'
import { parseGatewayModelsList, resolveGatewayConfig } from '../../../common/gateway.ts'
import { isGeminiApiKeyCompatibleModel } from '../../../common/routing-types.ts'
import { maskHttpUrl, maskPoolProxyCredentials } from '../../../common/proxy-validate.ts'
import { isOrchestratorModel } from '../../../common/orchestrator.ts'
import { buildGatewayPublicView, defaultGatewayState } from '../../../domain/gateway/selection.ts'
import { maskGatewayApiKey } from '../../../host/gateway-store.ts'
import { hasGeminiApiKey, maskGeminiApiKey, readGeminiApiKey } from '../../../host/gemini-key-store.ts'
import { buildGeminiKeyPoolView } from '../../../domain/keys/selection.ts'
import { readGeminiKeyPoolSnapshot } from '../../../host/gemini-key-pool.ts'
import { redactLine } from '../../../host/diagnostics.ts'
import { cacheMetrics } from '../../../host/cache-metrics.ts'
import { snapshotSubagents } from '../../../features/subagent/live.ts'

/**
 * The selectable universe the Settings ticks describe.
 *
 * Deliberately UNFILTERED by `selectedModels`/`hiddenModels`: unticking a model
 * must stay reversible, so the panel always receives the full set and knows the
 * current selection separately. Quota-derived models are merged in because a
 * host without the agy CLI has only the static fallback catalog while the
 * account's own quota snapshot already lists the real models (issue #131).
 */
function selectableModels(
  supportedModels: Parameters<typeof sanitizeCatalogEntries>[0],
  quotaScope: readonly ManagedAccount[],
): Array<{ id: string; name: string; efforts: string[] }> {
  const quota = quotaScope.flatMap((acc) => quotaCatalogForAccount(acc))
  return sanitizeCatalogEntries(mergeCatalogWithQuotaModels(sanitizeCatalogEntries(supportedModels).entries, quota)).entries
}

/** UI display & command opt-out flags mirrored from config into the status payload. */
function uiAndCommandFlags(cfg: ReturnType<HostServices['getConfig']>) {
  return {
    showHeaderBadge: cfg.showHeaderBadge,
    showTranslateAction: cfg.showTranslateAction,
    showOrchestration: cfg.showOrchestration,
    nativeSubagents: cfg.nativeSubagents,
    builtInMediaPreviewOnly: cfg.builtInMediaPreviewOnly,
    enhanceMediaLinks: cfg.enhanceMediaLinks,
    poolWideCatalog: cfg.poolWideCatalog,
    btwEnabled: cfg.btwEnabled,
    slashCommandsEnabled: cfg.slashCommandsEnabled,
    tslEnabled: cfg.tslEnabled,
  }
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
      out[acc.id] = sanitizeCatalogEntries(accCat.models).entries
    }
  }
  return out
}

function resolveStatusCatalogView(
  services: HostServices,
  cfg: ReturnType<HostServices['getConfig']>,
  poolData: ReturnType<HostServices['pool']['getPoolData']> | undefined,
) {
  const { pool, catalog } = services
  const cat = catalog.get()
  const activeId = (typeof pool?.peekActiveAccountId === 'function')
    ? pool.peekActiveAccountId('google')
    : (typeof pool?.getActiveAccountId === 'function'
      ? pool.getActiveAccountId('google')
      : (poolData?.lastActiveAccountId ?? poolData?.primaryAccountId))
  const activeAcc = (activeId && typeof pool?.getAccount === 'function') ? pool.getAccount(activeId) : undefined
  const allAccounts = typeof pool?.getAccounts === 'function' ? pool.getAccounts() : []
  const enabledPoolCount = allAccounts.filter((a) => a.enabled).length
  const hasEnabledKeys = services.geminiKeys ? services.geminiKeys.hasEnabledKey() : hasGeminiApiKey()
  const gwCfg = services.gateway ? services.gateway.resolveConfig(cfg) : resolveGatewayConfig(cfg)
  const isGatewayOnly = cfg.authMode === 'llm_gateway' || (cfg.authMode === 'gateway_fallback' && enabledPoolCount === 0 && gwCfg.configured)
  const isGeminiKeyMode = !isGatewayOnly && (cfg.authMode === 'gemini_api_key' || (cfg.authMode === 'pool_fallback' && enabledPoolCount === 0 && hasEnabledKeys))
  const keyPoolSnapshot = isGeminiKeyMode ? (services.geminiKeys ? services.geminiKeys.getPublicView() : undefined) : undefined
  const activeKeyCatId = keyPoolSnapshot?.activeKeyId ?? keyPoolSnapshot?.resolvedActiveKeyId ?? keyPoolSnapshot?.keys.find((k) => k.enabled)?.id
  const keyCatalogAccountId = activeKeyCatId ? geminiKeyAccountId(activeKeyCatId) : GEMINI_KEY_ACCOUNT_ID
  let supportedModels: ReturnType<typeof catalog.getModelsForAccount>
  if (isGatewayOnly) {
    const gwCat = typeof catalog.getAccountCatalog === 'function' ? catalog.getAccountCatalog(LLM_GATEWAY_ACCOUNT_ID) : undefined
    const configuredIds = parseGatewayModelsList(gwCfg.models)
    supportedModels = gwCat && gwCat.source === 'discovered' && gwCat.models.length > 0
      ? gwCat.models
      : configuredIds.length > 0
        ? configuredIds.map((id) => ({ id, name: id, efforts: [] }))
        : (catalog.get().models ?? [])
  } else if (isGeminiKeyMode) {
    const keyCat = typeof catalog.getAccountCatalog === 'function'
      ? (catalog.getAccountCatalog(keyCatalogAccountId) ?? catalog.getAccountCatalog(GEMINI_KEY_ACCOUNT_ID))
      : undefined
    supportedModels = keyCat && keyCat.source === 'discovered' && keyCat.models.length > 0
      ? keyCat.models
      : (catalog.get().models ?? []).filter((m) => isGeminiApiKeyCompatibleModel(m.id))
  } else if (cfg.poolWideCatalog || !activeAcc || !pool || typeof catalog.getModelsForAccount !== 'function') {
    supportedModels = typeof catalog.getUnion === 'function'
      ? catalog.getUnion(allAccounts, pool)
      : (typeof catalog.getAllKnownModels === 'function'
          ? catalog.getAllKnownModels(allAccounts)
          : (catalog.get().models ?? []))
  } else {
    supportedModels = catalog.getModelsForAccount(activeAcc, pool)
  }
  if (!isGatewayOnly && cfg.authMode === 'gateway_fallback' && gwCfg.configured) {
    const gwCat = typeof catalog.getAccountCatalog === 'function' ? catalog.getAccountCatalog(LLM_GATEWAY_ACCOUNT_ID) : undefined
    const configuredIds = parseGatewayModelsList(gwCfg.models)
    const discoveredGw = gwCat && gwCat.source === 'discovered' && gwCat.models.length > 0 ? gwCat.models : []
    const gwModels = [...discoveredGw, ...configuredIds.map((id) => ({ id, name: id, efforts: [] }))]
    const seen = new Set(supportedModels.map((m) => m.id))
    supportedModels = [...supportedModels, ...gwModels.filter((m) => { if (seen.has(m.id)) return false; seen.add(m.id); return true })]
  }
  const quotaScope = (isGeminiKeyMode || isGatewayOnly)
    ? []
    : (cfg.poolWideCatalog ? allAccounts : (activeAcc ? [activeAcc] : allAccounts.slice(0, 1)))
  const rawCatalogModels = selectableModels(supportedModels, quotaScope)
  const sanitizedCatalogModels = cfg.showOrchestration
    ? rawCatalogModels
    : rawCatalogModels.filter((m) => !isOrchestratorModel(m.id))
  const activeCat = isGatewayOnly && typeof catalog.getAccountCatalog === 'function'
    ? (catalog.getAccountCatalog(LLM_GATEWAY_ACCOUNT_ID) ?? cat)
    : isGeminiKeyMode && typeof catalog.getAccountCatalog === 'function'
    ? (catalog.getAccountCatalog(keyCatalogAccountId) ?? catalog.getAccountCatalog(GEMINI_KEY_ACCOUNT_ID) ?? cat)
    : ((!cfg.poolWideCatalog && activeAcc && typeof catalog.getAccountCatalog === 'function')
        ? (catalog.getAccountCatalog(activeAcc.id) ?? cat)
        : cat)
  const catalogCount = typeof catalog.getModelsForAccount === 'function'
    ? sanitizedCatalogModels.length
    : activeCat.models.length
  return {
    sanitizedCatalogModels,
    activeCat,
    cat,
    catalogCount,
    accountModels: collectAccountModels(catalog, poolData?.accounts ?? []),
  }
}

function handleStatus(services: HostServices, req: unknown, res: unknown): void {
  const { getConfig, bin, store, pool, quota, warmup, auth, poolAuth, adapter, acpPool, backgroundWakeup, translation, lastRun } = services
  const { version: versionCache, dormantReason } = services.status
      runRoute(res, async () => {
        const cfg = getConfig()
        const poolData = pool?.getPoolData ? pool.getPoolData(cfg.proxyUrl?.trim() || undefined) : undefined
        const { sanitizedCatalogModels, activeCat, cat, catalogCount, accountModels } = resolveStatusCatalogView(services, cfg, poolData)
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
        const llmGateway = services.gateway
          ? services.gateway.getPublicView(cfg)
          : buildGatewayPublicView(defaultGatewayState(), resolveGatewayConfig(cfg), maskGatewayApiKey)
        sendJsonWithEtag(req, res as RawRes, 200, {
          plugin: 'dsh-agy-link',
          bin: bin(),
          version: versionCache,
          dormantReason,
          enabled: cfg.enabled,
          authMode: cfg.authMode,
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
            configured: geminiKeyPool.keys.length > 0 || hasGeminiApiKey(),
            masked: activeKeySummary?.masked || maskGeminiApiKey(readGeminiApiKey()),
            baseUrl: safeGeminiBaseUrl,
          },
          geminiKeyPool,
          llmGateway,
          permissionMode: cfg.permissionMode,
          sandbox: cfg.sandbox,
          agent: cfg.agent,
          agySettings: safeAgySettings,
          transport: cfg.transport,
          acpStatus,
          backgroundWakeup: cfg.backgroundWakeup,
          mcpBridge: cfg.mcpBridge,
          mcpBridgeScope: cfg.mcpBridgeScope,
          mcpSchemaDoctor: cfg.mcpSchemaDoctor !== false,
          bridgeDiagnostic: adapter.bridgeDiagnostic ?? null,
          backgroundWakeupTtlMinutes: cfg.backgroundWakeupTtlMinutes,
          backgroundWakeupMaxPerSession: cfg.backgroundWakeupMaxPerSession,
          backgroundWakeState: typeof backgroundWakeup?.status === 'function' ? backgroundWakeup.status() : null,
          imageTool: cfg.imageTool,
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
          cacheStats: cacheMetrics.snapshot(),
              lastRun,
        })
      })
}

export function register(reg: RouteRegistrar, services: HostServices): void {
  reg({ kind: 'exact', path: '/plugins/agy-link/status', handler: (req, res) => handleStatus(services, req, res) })
}
