// Model listing and metadata resolution for the Antigravity route.
//
// Extracted verbatim from AgyAdapter.listModels / resolveModel /
// getActiveAccount so the adapter keeps only thin override delegates. The
// behaviour (union catalog across enabled pool accounts, hidden-model filter,
// advisory effort levels minus learned refusals) is unchanged.
import type { LlmModelInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { PROVIDER_ID, type PluginConfig, defaultConfig } from '../common/types.ts'
import { parseGatewayModelsList, resolveGatewayConfig, type GatewayPoolLike } from '../common/gateway.ts'
import { accountSupportsModel, GEMINI_KEY_ACCOUNT_ID, geminiKeyAccountId, LLM_GATEWAY_ACCOUNT_ID, modelMatches, type ManagedAccount } from '../common/pool-types.ts'
import { isGeminiApiKeyCompatibleModel } from '../common/routing-types.ts'
import { hasGeminiApiKey } from '../host/gemini-key-store.ts'
import type { GeminiKeyPoolManager } from '../host/gemini-key-pool.ts'
import type { AccountPoolManager } from '../host/pool.ts'
import { defaultEffortFor, findEntry, sanitizeCatalogEntries, type CatalogEntry } from '../domain/models/parse.ts'
import type { ModelCatalog } from '../host/models.ts'
import { effortLabel, normalizeEfforts } from '../common/reasoning.ts'
import { isOrchestratorModel } from '../common/orchestrator.ts'
import { mergeCatalogWithQuotaModels, quotaCatalogForAccount } from '../domain/models/quota-catalog.ts'
import { learnedContextWindow } from '../features/acp/context-window.ts'

/** `contextWindowDefault` as shipped: the value that means "no preference". */
const SHIPPED_DEFAULT_CONTEXT_WINDOW = defaultConfig().contextWindowDefault

/** One picker row after sanitizing (efforts are always a concrete array). */
type SanitizedEntry = { id: string; name: string; efforts: string[] }

/** What model resolution needs from the adapter. */
export interface ModelResolutionDeps {
  catalog: ModelCatalog
  pool?: AccountPoolManager
  geminiKeys?: GeminiKeyPoolManager
  gateway?: GatewayPoolLike
  getConfig: () => PluginConfig
  isEffortUnsupported: (model: string) => boolean
  warnOnce: (key: string, message: string) => void
}

function gatewayCatalogEntries(deps: ModelResolutionDeps, cfg: PluginConfig): readonly CatalogEntry[] {
  const gwCat = deps.catalog.getAccountCatalog(LLM_GATEWAY_ACCOUNT_ID)
  const gwCfg = deps.gateway ? deps.gateway.resolveConfig(cfg) : resolveGatewayConfig(cfg)
  const configured = parseGatewayModelsList(gwCfg.models)
  if (gwCat && gwCat.source === 'discovered' && gwCat.models.length > 0) {
    if (configured.length === 0) return gwCat.models
    const seen = new Set(gwCat.models.map((m) => m.id))
    return [...gwCat.models, ...configured.filter((id) => !seen.has(id)).map((id) => ({ id, name: id, efforts: [] }))]
  }
  void deps.catalog.ensureAccountCatalog(LLM_GATEWAY_ACCOUNT_ID).catch(() => undefined)
  if (configured.length > 0) {
    return configured.map((id) => ({ id, name: id, efforts: [] }))
  }
  return deps.catalog.get().models
}

export function activeAccount(deps: ModelResolutionDeps): ManagedAccount | undefined {
  const pool = deps.pool
  if (!pool) return undefined
  const activeId = pool.getActiveAccountId('google') ?? pool.getPoolData().lastActiveAccountId ?? pool.getPoolData().primaryAccountId
  return activeId ? pool.getAccount(activeId) : undefined
}

export function listAvailableModels(deps: ModelResolutionDeps): readonly LlmModelInfo[] {
  const pool = deps.pool
  const accounts = pool ? pool.getAccounts().filter((a) => a.enabled) : []
  const cfg = deps.getConfig()
  const activeAcc = activeAccount(deps)

  // Default (issue #106 / v0.6.21 isolation): the picker shows only the models
  // the ACTIVE account supports. With `poolWideCatalog` the picker shows the
  // union across enabled accounts instead — the scheduler already routes by
  // `selectAccount(family, model)` (PR #100), so a model owned by another
  // account is served by that account without a manual switch (issue #107).
  let models: readonly CatalogEntry[]
  const hasEnabledKey = deps.geminiKeys ? deps.geminiKeys.hasEnabledKey() : hasGeminiApiKey()
  const gwCfg = deps.gateway ? deps.gateway.resolveConfig(cfg) : resolveGatewayConfig(cfg)
  const useGatewayOnlyCatalog = cfg.authMode === 'llm_gateway'
    || (cfg.authMode === 'gateway_fallback' && accounts.length === 0 && gwCfg.configured)
  const useKeyCatalog = !useGatewayOnlyCatalog
    && (cfg.authMode === 'gemini_api_key' || (cfg.authMode === 'pool_fallback' && accounts.length === 0 && hasEnabledKey))
  if (useGatewayOnlyCatalog) {
    models = gatewayCatalogEntries(deps, cfg)
  } else if (cfg.authMode === 'gateway_fallback' && gwCfg.configured) {
    const gwModels = gatewayCatalogEntries(deps, cfg)
    const poolModels = activeAcc && pool && !cfg.poolWideCatalog
      ? deps.catalog.getModelsForAccount(activeAcc, pool)
      : deps.catalog.getUnion(accounts, pool)
    const seen = new Set(poolModels.map((m) => m.id))
    models = [...poolModels, ...gwModels.filter((m) => !seen.has(m.id))]
  } else if (useKeyCatalog) {
    const keyView = deps.geminiKeys?.getPublicView()
    const keyTargetId = keyView?.activeKeyId ?? keyView?.resolvedActiveKeyId ?? keyView?.keys.find((k) => k.enabled)?.id
    const keyCatId = keyTargetId ? geminiKeyAccountId(keyTargetId) : GEMINI_KEY_ACCOUNT_ID
    const keyCat = deps.catalog.getAccountCatalog(keyCatId) ?? deps.catalog.getAccountCatalog(GEMINI_KEY_ACCOUNT_ID)
    if (keyCat && keyCat.source === 'discovered' && keyCat.models.length > 0) {
      models = keyCat.models
    } else {
      void deps.catalog.ensureAccountCatalog(keyCatId).catch(() => undefined)
      models = deps.catalog.get().models.filter((m) => isGeminiApiKeyCompatibleModel(m.id))
    }
  } else if (activeAcc && pool && !cfg.poolWideCatalog) {
    models = deps.catalog.getModelsForAccount(activeAcc, pool)
    if (!deps.catalog.hasAccountCatalog(activeAcc.id)) {
      // Read path: throttled, change-only announcements. Never use the
      // always-broadcasting account-switch path here (issue #106).
      void deps.catalog.ensureAccountCatalog(activeAcc.id).catch(() => undefined)
    }
  } else {
    models = deps.catalog.getUnion(accounts, pool)
  }

  const { entries, dropped } = sanitizeCatalogEntries(models)
  if (dropped.length > 0) {
    deps.warnOnce(
      'catalog-dupes',
      'model catalog contained duplicate ids [' + dropped.join(', ') + '] — kept first occurrence so DSH does not drop the whole provider group (INVALID_CATALOG)',
    )
  }
  const quotaScoped = (useKeyCatalog || useGatewayOnlyCatalog)
    ? []
    : quotaScopeAccounts(pool, accounts, activeAcc, cfg.poolWideCatalog)
  const visible = visibleEntries(entries, quotaScoped, cfg)
  return visible.map((m) => ({
    provider: PROVIDER_ID,
    id: m.id,
    name: m.name,
    inputModalities: ['text', 'image'] as const,
  }))
}

/**
 * Accounts whose quota snapshots describe models the picker may offer.
 *
 * Narrow mode (default) describes ONE account — the same account whose `agy
 * models` catalog the picker is showing, so the two sources never contradict
 * each other. Pool-wide mode describes every enabled account because the
 * scheduler can route to any of them (issue #107).
 */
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

/**
 * Fold quota-derived models into the catalog and apply BOTH visibility filters.
 *
 * Quota rows are merged in because a host without the agy CLI only ever has the
 * static fallback catalog, while every quota refresh already stored the real
 * per-account model list — that list is what makes the picker useful at all
 * (issue #131). Merge, don't replace: `agy models` stays authoritative for the
 * models it knows about.
 *
 * Visibility order is allow-list THEN deny-list: `selectedModels` is the
 * checkbox state the settings panel writes, `hiddenModels` remains the older
 * deny-list (env/config escape hatch) and still wins on a conflict so an
 * operator can hide a model without editing the selection.
 */
function visibleEntries(
  entries: readonly SanitizedEntry[],
  quotaScope: readonly ManagedAccount[],
  cfg: PluginConfig,
): readonly CatalogEntry[] {
  const quota = quotaCatalogForAccounts(quotaScope)
  const merged = mergeCatalogWithQuotaModels(entries, quota)
  const selected = cfg.selectedModels.map((s) => s.trim()).filter((s) => s !== '')
  const hidden = new Set(cfg.hiddenModels.map((s) => s.trim()))
  return merged.filter((m) =>
    (cfg.showOrchestration || !isOrchestratorModel(m.id)) &&
    (selected.length === 0 || isSelected(m.id, selected)) &&
    !hidden.has(m.id),
  )
}

/**
 * Whether a stored selection still covers a catalog row.
 *
 * Selections are persisted, and catalog rows are not stable: effort variants
 * (`gemini-4-hydrogen-tiered`) fold into their base row (`gemini-4-hydrogen`)
 * once the CLI or a quota snapshot reports the family, and the base row then
 * carries the effort as a flag instead of an id. Matching by exact id only
 * would turn every such row into a stale entry that silently hides the base
 * model - the user ticked it, the panel shows nothing, and nothing on screen
 * explains why. `modelMatches` degrades an effort-suffixed / aliased id to its
 * base slug, so a selection made before a fold keeps selecting the same model.
 */
function isSelected(id: string, selected: readonly string[]): boolean {
  return selected.some((want) => modelMatches(want, id))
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
  const entry = unionModels.find((m) => m.id === cleanId)
    ?? allModels.find((m) => m.id === cleanId)
    ?? findEntry(deps.catalog.get(LLM_GATEWAY_ACCOUNT_ID), cleanId)
    ?? findEntry(deps.catalog.get(GEMINI_KEY_ACCOUNT_ID), cleanId)
    ?? findEntry(deps.catalog.get(activeAcc?.id), cleanId)
    ?? findEntry(deps.catalog.get(), cleanId)
    // A model may only be known from a quota snapshot (CLI-less host, issue
    // #131). Resolution must still find it — an in-flight conversation keeps
    // working after the user unticks it in the settings panel.
    ?? quotaCatalogForAccounts(quotaScopeAccounts(pool, accounts, activeAcc, cfg.poolWideCatalog)).find((m) => m.id === cleanId)
  const rawName = entry ? entry.name : cleanId
  const name = (typeof rawName === 'string' && rawName.trim() !== '') ? rawName.trim() : cleanId
  const configuredWindow = typeof cfg.contextWindowDefault === 'number' && cfg.contextWindowDefault > 0 ? cfg.contextWindowDefault : 200_000
  // The window a model was actually started with (ACP `usage_update.size`,
  // learned per slug) is the truth for THAT model, where the shipped default is
  // one number for every agy model — so it replaces the default. It does not
  // replace a window the user set by hand: that is an explicit instruction, and
  // the documented workaround for the byte-level truncation of issue #223 is
  // exactly such a setting.
  const contextWindow = configuredWindow === SHIPPED_DEFAULT_CONTEXT_WINDOW
    ? (learnedContextWindow(cleanId) ?? configuredWindow)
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
    // Canonical order + agy's own display names (agy's picker calls `xhigh`
    // "Extra"), so the menu reads exactly like agy's model submenu.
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