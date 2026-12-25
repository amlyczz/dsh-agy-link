// Unified model listing and metadata resolution across Antigravity OAuth
// accounts, Gemini API Keys, and Gemini App accounts.
// Reused by both AgyAdapter (DSH model picker) and /plugins/agy-link/status
// (console Models tab & feature pickers) so active-account model scoping
// always agrees across the entire plugin.
import type { LlmModelInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { resolveUnifiedCredentialOrder } from '../common/credential-order.ts'
import { filterGeminiAppLineup, findGeminiAppModel } from '../common/gemini-app-models.ts'
import type { DriverCapabilities, GeminiAppConfig, GeminiAppDriverKind, GeminiAppPoolData } from '../common/gemini-app-types.ts'
import { foldOrchestratorModels, isOrchestratorModel, ORCHESTRATOR_DISPLAY_NAME } from '../common/orchestrator.ts'
import { accountSupportsModel, GEMINI_KEY_ACCOUNT_ID, geminiKeyAccountId, modelMatches, type ManagedAccount } from '../common/pool-types.ts'
import { accountAuthState, isFamilyCooling } from '../common/quota-bench.ts'
import { effortLabel, normalizeEfforts } from '../common/reasoning.ts'
import { isGeminiApiKeyCompatibleModel } from '../common/routing-types.ts'
import { PROVIDER_ID, type PluginConfig, defaultConfig } from '../common/types.ts'
import { isGeminiAppAccountEligible } from '../domain/gemini-app/pool.ts'
import { defaultEffortFor, findEntry, sanitizeCatalogEntries, type CatalogEntry } from '../domain/models/parse.ts'
import { mergeCatalogWithQuotaModels, quotaCatalogForAccount } from '../domain/models/quota-catalog.ts'
import { learnedContextWindow } from '../features/acp/context-window.ts'
import type { GeminiKeyPoolManager } from '../host/gemini-key-pool.ts'
import { hasGeminiApiKey } from '../host/gemini-key-store.ts'
import type { ModelCatalog } from '../host/models.ts'
import type { AccountPoolManager } from '../host/pool.ts'

/** `contextWindowDefault` as shipped: the value that means "no preference". */
const SHIPPED_DEFAULT_CONTEXT_WINDOW = defaultConfig().contextWindowDefault

export type ActiveCredentialKind = 'oauth' | 'gemini_key' | 'gemini_app'

export interface GeminiAppCatalogView {
  readonly config: Pick<GeminiAppConfig, 'enabled' | 'active'>
  readonly pool: GeminiAppPoolData
  readonly driverKinds?: readonly GeminiAppDriverKind[]
  readonly capabilities?: DriverCapabilities | null
  readonly accountCapabilities?: Readonly<Record<string, DriverCapabilities>>
}

/** One picker row after sanitizing (efforts are always a concrete array). */
export type SanitizedEntry = { id: string; name: string; efforts: string[] }

/** What model resolution needs from the adapter or HTTP status handler. */
export interface ModelResolutionDeps {
  catalog: ModelCatalog
  pool?: AccountPoolManager
  geminiKeys?: GeminiKeyPoolManager
  geminiApp?: GeminiAppCatalogView
  getConfig: () => PluginConfig
  isEffortUnsupported: (model: string) => boolean
  warnOnce: (key: string, message: string) => void
}

function resolveGeminiAppAvailableModels(view?: GeminiAppCatalogView, poolWide = false): readonly string[] | undefined {
  if (!view) return undefined
  const accounts = view.pool.accounts
  const modelsForAcc = (acc: (typeof accounts)[number] | undefined): readonly string[] | undefined => {
    if (!acc) return view.capabilities?.availableModels
    const caps = view.accountCapabilities?.[acc.id] ?? (!acc.profileDir ? view.capabilities : undefined)
    return caps?.availableModels ?? acc.availableModels ?? caps?.usageLimits?.availableModels ?? acc.cachedUsageLimits?.availableModels
  }
  if (poolWide) {
    const eligible = accounts.filter((a) => a.enabled && !a.authRequired)
    if (eligible.length === 0) return undefined
    const union = new Set<string>()
    for (const acc of eligible) {
      const list = modelsForAcc(acc)
      if (!list || list.length === 0) return undefined
      for (const id of list) union.add(id)
    }
    return union.size > 0 ? [...union] : undefined
  }
  const target = (view.pool.activeAccountId ? accounts.find((a) => a.id === view.pool.activeAccountId) : undefined)
    ?? accounts.find((a) => a.enabled && !a.authRequired)
  return modelsForAcc(target)
}

function geminiAppCatalogEntries(view?: GeminiAppCatalogView, poolWide = false): CatalogEntry[] {
  const lineup = filterGeminiAppLineup(resolveGeminiAppAvailableModels(view, poolWide))
  return lineup.map((m) => ({ id: m.id, name: m.name, efforts: [] }))
}

export function activeAccount(
  deps: ModelResolutionDeps,
  mutateActiveLookup = true,
  preloadedPoolData?: ReturnType<AccountPoolManager['getPoolData']>,
): ManagedAccount | undefined {
  const pool = deps.pool
  if (!pool) return undefined
  const activeId = (!mutateActiveLookup && typeof pool.peekActiveAccountId === 'function')
    ? pool.peekActiveAccountId('google')
    : (typeof pool.getActiveAccountId === 'function'
      ? pool.getActiveAccountId('google')
      : (() => {
          const poolData = preloadedPoolData ?? (typeof pool.getPoolData === 'function' ? pool.getPoolData() : undefined)
          return poolData?.lastActiveAccountId ?? poolData?.primaryAccountId
        })())
  return activeId ? pool.getAccount(activeId) : undefined
}

function isKeyReadyNow(k: { enabled: boolean; authInvalid?: boolean; cooldownUntil?: number }, now: number): boolean {
  return k.enabled && !k.authInvalid && !(typeof k.cooldownUntil === 'number' && k.cooldownUntil > now)
}

function isOAuthReadyForGoogle(acc: ManagedAccount | undefined, now: number, lq: boolean): boolean {
  if (!acc || !acc.enabled) return false
  return accountAuthState(acc) === 'healthy' && !isFamilyCooling(acc, 'google', now, lq)
}

function hasCompatibleGeminiAppAccount(view?: GeminiAppCatalogView, now = Date.now()): boolean {
  if (!view?.config.enabled) return false
  return view.pool.accounts.some((a) =>
    isGeminiAppAccountEligible(a, {
      now,
      ...(view.driverKinds && view.driverKinds.length > 0 ? { driverKinds: view.driverKinds } : {}),
    }),
  )
}

function isPinnedGeminiAppReady(view?: GeminiAppCatalogView, now = Date.now()): boolean {
  if (!view?.config.enabled || !view.config.active) return false
  const opts = {
    now,
    ...(view.driverKinds && view.driverKinds.length > 0 ? { driverKinds: view.driverKinds } : {}),
  }
  if (view.pool.activeAccountId) {
    const pinned = view.pool.accounts.find((a) => a.id === view.pool.activeAccountId)
    if (pinned && isGeminiAppAccountEligible(pinned, opts)) return true
  }
  return view.pool.accounts.some((a) => isGeminiAppAccountEligible(a, opts))
}

/**
 * Determine which credential kind (`oauth` | `gemini_key` | `gemini_app`) is
 * currently active for model-catalog scoping, respecting explicit pins (`设为当前`)
 * and unified `credentialOrder` precedence in `pool_fallback` + `manual_order`.
 */
export function resolveActiveCredentialKind(
  deps: ModelResolutionDeps,
  opts: {
    enabledOAuths: readonly ManagedAccount[]
    activeAcc?: ManagedAccount
    poolData?: ReturnType<AccountPoolManager['getPoolData']>
  } = { enabledOAuths: [] },
): ActiveCredentialKind {
  const cfg = deps.getConfig()
  const now = Date.now()
  const lq = cfg.lowQuotaCooldown === true
  const keyView = deps.geminiKeys?.getPublicView()
  const hasEnabledKey = deps.geminiKeys ? deps.geminiKeys.hasEnabledKey() : hasGeminiApiKey()
  const hasReadyKey = keyView
    ? keyView.keys.some((k) => isKeyReadyNow(k, now))
    : hasEnabledKey
  const hasReadyApp = hasCompatibleGeminiAppAccount(deps.geminiApp, now)
  const appOwnsRoute = isPinnedGeminiAppReady(deps.geminiApp, now)

  if (cfg.authMode === 'gemini_api_key') return 'gemini_key'

  if (cfg.authMode === 'pool_fallback' && cfg.poolSelectionPolicy === 'manual_order') {
    const poolData = opts.poolData ?? (typeof deps.pool?.getPoolData === 'function' ? deps.pool.getPoolData() : undefined)
    const rawOAuthPinAt = Math.max(
      poolData?.activeAccountIds?.google ? (poolData.manualPinAt ?? 0) : 0,
      poolData?.manualPinAtByFamily?.google ?? 0,
    )
    const oauthPinAt = isOAuthReadyForGoogle(opts.activeAcc, now, lq) ? rawOAuthPinAt : 0
    const pinnedKey = keyView?.activeKeyId ? keyView.keys.find((k) => k.id === keyView.activeKeyId) : undefined
    const keyPinAt = pinnedKey && isKeyReadyNow(pinnedKey, now) ? (keyView?.manualPinAt ?? 0) : 0
    const appPinAt = appOwnsRoute ? (deps.geminiApp?.pool.manualPinAt ?? 1) : 0

    if (appPinAt > 0 && appPinAt >= oauthPinAt && appPinAt >= keyPinAt) return 'gemini_app'
    if (keyPinAt > 0 && keyPinAt >= oauthPinAt && keyPinAt >= appPinAt) return 'gemini_key'
    if (oauthPinAt > 0 && opts.activeAcc) return 'oauth'

    const oauthReady = new Map(
      opts.enabledOAuths.map((a) => [a.id, isOAuthReadyForGoogle(a, now, lq)]),
    )
    const keyReady = new Map((keyView?.keys ?? []).map((k) => [k.id, isKeyReadyNow(k, now)]))
    const appReady = new Map(
      (deps.geminiApp?.config.enabled ? deps.geminiApp.pool.accounts : []).map((a) => [
        a.id,
        isGeminiAppAccountEligible(a, {
          now,
          ...(deps.geminiApp?.driverKinds && deps.geminiApp.driverKinds.length > 0
            ? { driverKinds: deps.geminiApp.driverKinds }
            : {}),
        }),
      ]),
    )
    const order = resolveUnifiedCredentialOrder(
      opts.enabledOAuths.map((a) => a.id),
      (keyView?.keys ?? []).map((k) => k.id),
      cfg.credentialOrder,
      deps.geminiApp?.config.enabled ? deps.geminiApp.pool.accounts.map((a) => a.id) : [],
    )
    for (const ref of order) {
      if (ref.kind === 'oauth' && oauthReady.get(ref.id)) return 'oauth'
      if (ref.kind === 'gemini_key' && keyReady.get(ref.id)) return 'gemini_key'
      if (ref.kind === 'gemini_app' && appReady.get(ref.id)) return 'gemini_app'
    }
    if (opts.enabledOAuths.length > 0) return 'oauth'
    if (hasEnabledKey) return 'gemini_key'
    if (hasReadyApp) return 'gemini_app'
    return 'oauth'
  }

  if (appOwnsRoute) return 'gemini_app'
  if (cfg.authMode === 'pool_fallback') {
    const anyReadyOAuth = opts.enabledOAuths.some((a) => isOAuthReadyForGoogle(a, now, lq))
    if (anyReadyOAuth) return 'oauth'
    if (hasReadyKey) return 'gemini_key'
    if (hasReadyApp) return 'gemini_app'
    if (opts.enabledOAuths.length > 0) return 'oauth'
    if (hasEnabledKey) return 'gemini_key'
  }
  return 'oauth'
}

function mergeCatalogEntries(base: readonly CatalogEntry[], extra: readonly CatalogEntry[]): CatalogEntry[] {
  const seen = new Set(base.map((m) => m.id))
  const out = [...base]
  for (const entry of extra) {
    if (!seen.has(entry.id)) {
      seen.add(entry.id)
      out.push(entry)
    }
  }
  return out
}

export interface UnifiedCatalogSnapshot {
  readonly activeKind: ActiveCredentialKind
  readonly entries: readonly SanitizedEntry[]
  readonly mergedModels: readonly CatalogEntry[]
  readonly activeKeyCatalogId: string
  readonly activeAcc: ManagedAccount | undefined
}

/**
 * Resolve the model catalog for either the currently active credential (`poolWideCatalog = false`)
 * or the pool-wide union (`poolWideCatalog = true`), shared across DSH's model picker and
 * the settings console's `/status` route.
 */
export function resolveUnifiedCatalogSnapshot(
  deps: ModelResolutionDeps,
  opts: {
    enabledOnly?: boolean
    mutateActiveLookup?: boolean
    poolData?: ReturnType<AccountPoolManager['getPoolData']>
  } = {},
): UnifiedCatalogSnapshot {
  const pool = deps.pool
  const cfg = deps.getConfig()
  const allAccounts = pool ? pool.getAccounts() : []
  const enabledAccounts = allAccounts.filter((a) => a.enabled)
  const scopeAccounts = opts.enabledOnly === false ? allAccounts : enabledAccounts
  const activeAcc = activeAccount(deps, opts.mutateActiveLookup !== false, opts.poolData)
  const activeKind = resolveActiveCredentialKind(deps, {
    enabledOAuths: enabledAccounts,
    ...(activeAcc ? { activeAcc } : {}),
    ...(opts.poolData ? { poolData: opts.poolData } : {}),
  })
  const keyView = deps.geminiKeys?.getPublicView()
  const keyTargetId = keyView?.activeKeyId ?? keyView?.resolvedActiveKeyId ?? keyView?.keys.find((k) => k.enabled)?.id
  const activeKeyCatalogId = keyTargetId ? geminiKeyAccountId(keyTargetId) : GEMINI_KEY_ACCOUNT_ID

  const resolveKeyModels = (): readonly CatalogEntry[] => {
    const keyCat = typeof deps.catalog.getAccountCatalog === 'function'
      ? (deps.catalog.getAccountCatalog(activeKeyCatalogId) ?? deps.catalog.getAccountCatalog(GEMINI_KEY_ACCOUNT_ID))
      : undefined
    if (keyCat && keyCat.source === 'discovered' && keyCat.models.length > 0) {
      return keyCat.models
    }
    if (opts.mutateActiveLookup !== false && typeof deps.catalog.ensureAccountCatalog === 'function') {
      void deps.catalog.ensureAccountCatalog(activeKeyCatalogId).catch(() => undefined)
    }
    return (deps.catalog.get().models ?? []).filter((m) => isGeminiApiKeyCompatibleModel(m.id))
  }

  let models: readonly CatalogEntry[]
  let quotaScope: readonly ManagedAccount[] = []
  let catalogActiveAcc = activeAcc
  if (
    activeKind === 'oauth' &&
    !cfg.poolWideCatalog &&
    cfg.authMode === 'pool_fallback' &&
    cfg.poolSelectionPolicy === 'manual_order' &&
    !isOAuthReadyForGoogle(activeAcc, Date.now(), cfg.lowQuotaCooldown === true)
  ) {
    const now = Date.now()
    const lq = cfg.lowQuotaCooldown === true
    const byId = new Map(enabledAccounts.map((a) => [a.id, a]))
    const order = resolveUnifiedCredentialOrder(
      enabledAccounts.map((a) => a.id),
      [],
      cfg.credentialOrder,
      [],
    )
    const nextReady = order.map((r) => byId.get(r.id)).find((a) => isOAuthReadyForGoogle(a, now, lq))
    if (nextReady) catalogActiveAcc = nextReady
  }

  if (cfg.poolWideCatalog && cfg.authMode !== 'gemini_api_key') {
    let union = pool && typeof deps.catalog.getUnion === 'function'
      ? deps.catalog.getUnion(scopeAccounts, pool)
      : (typeof deps.catalog.getAllKnownModels === 'function'
          ? deps.catalog.getAllKnownModels(scopeAccounts)
          : (deps.catalog.get().models ?? []))
    if (cfg.authMode === 'pool_fallback' && (deps.geminiKeys?.hasEnabledKey() ?? hasGeminiApiKey())) {
      union = mergeCatalogEntries(union, resolveKeyModels())
    }
    if (hasCompatibleGeminiAppAccount(deps.geminiApp) && (cfg.authMode === 'pool_fallback' || deps.geminiApp?.config.active)) {
      union = mergeCatalogEntries(union, geminiAppCatalogEntries(deps.geminiApp, true))
    }
    models = union
    quotaScope = scopeAccounts
  } else if (activeKind === 'gemini_app') {
    models = geminiAppCatalogEntries(deps.geminiApp, false)
    quotaScope = []
  } else if (activeKind === 'gemini_key') {
    models = resolveKeyModels()
    quotaScope = []
  } else if (catalogActiveAcc && pool && typeof deps.catalog.getModelsForAccount === 'function') {
    models = deps.catalog.getModelsForAccount(catalogActiveAcc, pool)
    if (opts.mutateActiveLookup !== false && typeof deps.catalog.hasAccountCatalog === 'function' && !deps.catalog.hasAccountCatalog(catalogActiveAcc.id)) {
      void deps.catalog.ensureAccountCatalog(catalogActiveAcc.id).catch(() => undefined)
    }
    quotaScope = [catalogActiveAcc]
  } else {
    models = pool && typeof deps.catalog.getUnion === 'function'
      ? deps.catalog.getUnion(scopeAccounts, pool)
      : (deps.catalog.get().models ?? [])
    quotaScope = quotaScopeAccounts(pool, scopeAccounts, catalogActiveAcc, cfg.poolWideCatalog)
  }

  const { entries, dropped } = sanitizeCatalogEntries(models)
  if (dropped.length > 0) {
    deps.warnOnce(
      'catalog-dupes',
      'model catalog contained duplicate ids [' + dropped.join(', ') + '] — kept first occurrence so DSH does not drop the whole provider group (INVALID_CATALOG)',
    )
  }
  const quota = quotaCatalogForAccounts(quotaScope)
  const mergedModels = foldOrchestratorModels(mergeCatalogWithQuotaModels(entries, quota))
  return { activeKind, entries: foldOrchestratorModels(entries), mergedModels, activeKeyCatalogId, activeAcc: catalogActiveAcc }
}

export function listAvailableModels(deps: ModelResolutionDeps): readonly LlmModelInfo[] {
  const cfg = deps.getConfig()
  const snap = resolveUnifiedCatalogSnapshot(deps, { enabledOnly: true, mutateActiveLookup: true })
  let visible = applyModelVisibilityFilters(snap.mergedModels, cfg)
  if (snap.activeKind === 'gemini_app' && visible.length === 0 && snap.mergedModels.length > 0) {
    const hidden = new Set(cfg.hiddenModels.map((s) => s.trim()))
    visible = snap.mergedModels.filter((m) => !hidden.has(m.id))
  }
  return visible.map((m) => ({
    provider: PROVIDER_ID,
    id: m.id,
    name: m.name,
    inputModalities: ['text', 'image'] as const,
  }))
}

function quotaScopeAccounts(
  pool: ModelResolutionDeps['pool'],
  accounts: readonly ManagedAccount[],
  activeAcc: ManagedAccount | undefined,
  poolWide: boolean,
): readonly ManagedAccount[] {
  if (!pool) return []
  if (poolWide) return accounts
  if (activeAcc) return [activeAcc]
  return accounts.slice(0, 1)
}

function applyModelVisibilityFilters(
  merged: readonly CatalogEntry[],
  cfg: PluginConfig,
): readonly CatalogEntry[] {
  const selected = cfg.selectedModels.map((s) => s.trim()).filter((s) => s !== '')
  const hidden = new Set(cfg.hiddenModels.map((s) => s.trim()))
  const hideAllOrch = cfg.hiddenModels.some((s) => s.trim().toLowerCase() === 'orchestrator')
  return merged.filter((m) =>
    (cfg.showOrchestration || !isOrchestratorModel(m.id)) &&
    (selected.length === 0 || isSelected(m.id, selected)) &&
    !hidden.has(m.id) &&
    !(hideAllOrch && isOrchestratorModel(m.id)),
  )
}

function isSelected(id: string, selected: readonly string[]): boolean {
  const orch = isOrchestratorModel(id)
  return selected.some((want) => modelMatches(want, id) || (orch && isOrchestratorModel(want)))
}

/** Union of the quota-derived catalogs of several accounts, first label wins. */
function quotaCatalogForAccounts(accounts: readonly ManagedAccount[]): CatalogEntry[] {
  const out: CatalogEntry[] = []
  const seen = new Set<string>()
  for (const acc of accounts) {
    for (const entry of quotaCatalogForAccount(acc)) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      out.push(entry)
    }
  }
  return out
}

export function resolveModelInfo(deps: ModelResolutionDeps, model: string): LlmResolvedModelInfo {
  const pool = deps.pool
  const activeAcc = activeAccount(deps)
  const cfg = deps.getConfig()
  const accounts = pool ? pool.getAccounts().filter((a) => a.enabled) : []
  const rawModel = typeof model === 'string' ? model.trim() : ''
  const cleanId = rawModel !== '' ? rawModel : cfg.defaultModel

  const unionModels = deps.catalog.getUnion(accounts, pool)
  const allModels = deps.catalog.getAllKnownModels(accounts)
  const appDef = findGeminiAppModel(cleanId)
  const activeKind = resolveActiveCredentialKind(deps, {
    enabledOAuths: accounts,
    ...(activeAcc ? { activeAcc } : {}),
  })
  const entry = (activeKind === 'gemini_app' && appDef && !cfg.poolWideCatalog)
    ? { id: appDef.id, name: appDef.name, efforts: [] }
    : (unionModels.find((m) => m.id === cleanId)
      ?? allModels.find((m) => m.id === cleanId)
      ?? findEntry(deps.catalog.get(GEMINI_KEY_ACCOUNT_ID), cleanId)
      ?? findEntry(deps.catalog.get(activeAcc?.id), cleanId)
      ?? findEntry(deps.catalog.get(), cleanId)
      ?? quotaCatalogForAccounts(quotaScopeAccounts(pool, accounts, activeAcc, cfg.poolWideCatalog)).find((m) => m.id === cleanId)
      ?? (appDef ? { id: appDef.id, name: appDef.name, efforts: [] } : undefined))
  const rawName = (isOrchestratorModel(cleanId) || cleanId.toLowerCase() === 'orchestrator')
    ? ORCHESTRATOR_DISPLAY_NAME
    : (entry ? entry.name : cleanId)
  const name = (typeof rawName === 'string' && rawName.trim() !== '') ? rawName.trim() : cleanId
  const configuredWindow = typeof cfg.contextWindowDefault === 'number' && cfg.contextWindowDefault > 0 ? cfg.contextWindowDefault : 200_000
  const appWindow = activeKind === 'gemini_app' ? appDef?.contextWindow : undefined
  const contextWindow = configuredWindow === SHIPPED_DEFAULT_CONTEXT_WINDOW
    ? (learnedContextWindow(cleanId) ?? appWindow ?? configuredWindow)
    : configuredWindow
  const resolved: LlmResolvedModelInfo = {
    provider: PROVIDER_ID,
    id: cleanId,
    name,
    inputModalities: ['text', 'image'] as const,
    context: { contextWindow },
    defaultMaxTokens: typeof cfg.maxTokensDefault === 'number' && cfg.maxTokensDefault > 0 ? cfg.maxTokensDefault : 8192,
  }
  if (deps.isEffortUnsupported(cleanId)) {
    // Learned refusal (issue #67): do not offer levels the model rejects.
  } else if (entry && Array.isArray(entry.efforts) && entry.efforts.length > 0) {
    const cleanEfforts = normalizeEfforts(entry.efforts)
    if (cleanEfforts.length > 0) {
      const def = defaultEffortFor({ ...entry, efforts: cleanEfforts }, cfg)
      const validDef = def && cleanEfforts.includes(def) ? def : cleanEfforts[0]
      resolved.reasoning = {
        efforts: cleanEfforts.map((e) => ({ id: e as never, name: effortLabel(e) })),
        ...(validDef ? { defaultEffort: validDef as never } : {}),
      }
    }
  }
  return resolved
}
