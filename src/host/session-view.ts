// Host side of the session-scoped header readout.
//
// Resolves the model actually selected for one DSH session (the same
// `model/selection` event the provider honours when it dispatches), then the
// account + quota book the scheduler would use for that model's family. The
// resolution itself is pure (`common/session-view.ts`); this module only reads
// services.
import type { HostServices } from './services.ts'
import { latestAgyModelOf } from './dsh-session-bridge.ts'
import { resolveGatewayConfig } from '../common/gateway.ts'
import { buildSessionView, type SessionView } from '../common/session-view.ts'
import { modelFamilyOf, sharedArgonPeerFamily, type ManagedAccount, type ModelFamily } from '../common/pool-types.ts'
import {
  extractGeminiKeyId,
  geminiKeyAccountId,
  GEMINI_KEY_ACCOUNT_ID,
  isGatewayAccountId,
  isGeminiApiKeyCompatibleModel,
  isGeminiKeyAccountId,
  LLM_GATEWAY_ACCOUNT_ID,
  type RouteTier,
} from '../common/routing-types.ts'
import { defaultGatewayState, explainGatewayIneligibility } from '../domain/gateway/selection.ts'
import { explainGeminiKeyIneligibility, selectEligibleGeminiKey, type StoredGeminiKeyPool } from '../domain/keys/selection.ts'
import { resolveEligibleActiveAccountId } from '../domain/accounts/selection.ts'
import { resolveWaterfallRoute } from '../domain/accounts/waterfall.ts'
import { readGeminiKeyPoolSnapshot, type GeminiKeyPoolManager } from './gemini-key-pool.ts'
import { stickyAccount } from '../provider/account-selection.ts'

/**
 * The model that governs THIS session:
 *  1. its latest `model/selection` event (what the composer shows),
 *  2. the configured `defaultModel` — exactly the value account selection uses
 *     when DSH passes an empty model,
 *  3. the model of the most recent run (older hosts, or a session whose
 *     selection predates the event).
 */
export function resolveSessionModel(services: HostServices, sessionId: string): string {
  let model = ''
  if (sessionId !== '') {
    try {
      const session = services.sessionsSvc()?.get(sessionId)
      model = (latestAgyModelOf(session) ?? '').trim()
    } catch {
      model = ''
    }
  }
  if (model === '') model = (services.getConfig().defaultModel ?? '').trim()
  if (model === '') model = (services.lastRun?.model ?? '').trim()
  return model
}

interface LiveSessionInfo {
  accountId: string
  family: ModelFamily
  routeTier?: RouteTier
}

function liveSessionInfo(
  services: HostServices,
  accounts: readonly ManagedAccount[],
  sessionId: string,
  family: ModelFamily,
): LiveSessionInfo | undefined {
  const fromTracker = services.adapter?.activeAccountForSession?.(sessionId) as LiveSessionInfo | undefined
  const raw: LiveSessionInfo | undefined = fromTracker ?? (() => {
    const rec = services.adapter?.getActiveRun?.(sessionId) as
      | { isSettled?: boolean; accountId?: string; family?: ModelFamily; routeTier?: RouteTier }
      | undefined
    return rec && !rec.isSettled && rec.accountId && rec.family
      ? { accountId: rec.accountId, family: rec.family, ...(rec.routeTier ? { routeTier: rec.routeTier } : {}) }
      : undefined
  })()
  if (raw === undefined) return undefined
  if (isGatewayAccountId(raw.accountId)) {
    return raw.family === family
      ? { accountId: raw.accountId, family: raw.family, routeTier: raw.routeTier ?? 'llm_gateway' }
      : undefined
  }
  if (isGeminiKeyAccountId(raw.accountId)) {
    return raw.family === family
      ? { accountId: raw.accountId, family: raw.family, routeTier: raw.routeTier ?? 'gemini_api_key' }
      : undefined
  }
  const acc = accounts.find((a) => a.id === raw.accountId)
  if (acc === undefined) return undefined
  if (raw.family === family || sharedArgonPeerFamily(acc, family) === raw.family) {
    return { accountId: acc.id, family: raw.family, ...(raw.routeTier ? { routeTier: raw.routeTier } : {}) }
  }
  return undefined
}

function buildGatewaySessionView(
  model: string,
  family: ModelFamily | null,
  alias: string,
  opts: { source: 'session' | 'predicted'; eligible: boolean; cooling: boolean; fallback: boolean },
): SessionView {
  return {
    model,
    family,
    accountId: LLM_GATEWAY_ACCOUNT_ID,
    alias: alias.trim() || 'LLM Gateway',
    email: '',
    defaultAlias: false,
    systemHome: false,
    source: opts.source,
    percent: null,
    window: 'none',
    stale: false,
    cooling: opts.cooling,
    eligible: opts.eligible,
    routeTier: 'llm_gateway',
    fallback: opts.fallback,
  }
}

function buildGeminiKeySessionView(
  model: string,
  family: ModelFamily | null,
  key: { id: string; alias?: string } | undefined,
  opts: { source: 'session' | 'predicted'; eligible: boolean; cooling: boolean; fallback: boolean },
): SessionView {
  return {
    model,
    family,
    accountId: key ? geminiKeyAccountId(key.id) : GEMINI_KEY_ACCOUNT_ID,
    alias: key?.alias?.trim() || 'Gemini Key',
    email: '',
    defaultAlias: false,
    systemHome: false,
    source: opts.source,
    percent: null,
    window: 'none',
    stale: false,
    cooling: opts.cooling,
    eligible: opts.eligible,
    routeTier: 'gemini_api_key',
    fallback: opts.fallback,
  }
}

function resolveKeyOnlySessionView(
  services: HostServices,
  sessionId: string,
  model: string,
  keyPool: StoredGeminiKeyPool,
  now: number,
): SessionView {
  const fam: ModelFamily | null = model === '' ? null : modelFamilyOf(model)
  const live = sessionId !== '' && fam !== null && fam !== 'unknown'
    ? liveSessionInfo(services, [], sessionId, fam)
    : undefined
  const liveKey = live && isGeminiKeyAccountId(live.accountId)
    ? keyPool.keys.find((k) => k.id === extractGeminiKeyId(live.accountId) || geminiKeyAccountId(k.id) === live.accountId)
    : undefined
  const compatible = model === '' ? true : isGeminiApiKeyCompatibleModel(model)
  const eligibleKey = selectEligibleGeminiKey(keyPool, now)
  const fallbackKey = keyPool.keys.find((k) => k.id === keyPool.activeKeyId) ?? keyPool.keys[0]
  const cooling = compatible && eligibleKey === undefined && keyPool.keys.some((k) => explainGeminiKeyIneligibility(k, now) === 'cooldown')
  return buildGeminiKeySessionView(model, fam, liveKey ?? eligibleKey ?? fallbackKey, {
    source: 'session',
    eligible: compatible && (liveKey !== undefined || eligibleKey !== undefined),
    cooling,
    fallback: false,
  })
}

function resolveGatewayOnlySessionView(
  model: string,
  gwState: ReturnType<typeof defaultGatewayState>,
  gwCfg: ReturnType<typeof resolveGatewayConfig>,
  now: number,
): SessionView {
  const fam: ModelFamily | null = model === '' ? null : modelFamilyOf(model)
  const reason = explainGatewayIneligibility(gwState, gwCfg, model, now)
  return buildGatewaySessionView(model, fam, gwState.alias, {
    source: 'session',
    eligible: reason === null,
    cooling: reason === 'cooldown',
    fallback: false,
  })
}

function resolveWaterfallPredictionView(opts: {
  cfg: ReturnType<HostServices['getConfig']>
  pool: HostServices['pool']
  poolData: ReturnType<HostServices['pool']['getPoolData']>
  accounts: readonly ManagedAccount[]
  keyPool: StoredGeminiKeyPool
  gwState: ReturnType<typeof defaultGatewayState>
  gwCfg: ReturnType<typeof resolveGatewayConfig>
  fam: ModelFamily
  model: string
  now: number
  includePoolFree: boolean
}): SessionView | null {
  const { cfg, pool, poolData, accounts, keyPool, gwState, gwCfg, fam, model, now, includePoolFree } = opts
  const decision = resolveWaterfallRoute({
    cfg, poolData, ...(pool !== undefined ? { poolSource: pool } : {}),
    keyPool, gatewayState: gwState, gatewayConfig: gwCfg, family: fam, model, now,
  })
  if (decision.kind !== 'selected') return null
  if (decision.tier === 'llm_gateway') {
    return buildGatewaySessionView(model, fam, gwState.alias, { source: 'predicted', eligible: true, cooling: false, fallback: decision.fallback })
  }
  if (decision.tier === 'gemini_api_key') {
    return buildGeminiKeySessionView(model, fam, decision.key, { source: 'predicted', eligible: true, cooling: false, fallback: includePoolFree ? decision.fallback : true })
  }
  if (decision.tier === 'pool_credits') {
    const fb = buildSessionView({ poolData, accounts, model, stickyAccountId: decision.account.id, now, lowQuotaCooldown: cfg.lowQuotaCooldown })
    return { ...fb, source: 'predicted', cooling: false, eligible: true, routeTier: 'pool_credits', fallback: true, creditsBalance: decision.account.aiCreditsBalance ?? null }
  }
  if (includePoolFree) {
    const view = buildSessionView({ poolData, accounts, model, stickyAccountId: decision.account.id, now, lowQuotaCooldown: cfg.lowQuotaCooldown })
    return { ...view, source: 'predicted', routeTier: 'pool_free', fallback: false }
  }
  return null
}

export function resolveSessionView(services: HostServices, sessionId: string): SessionView {
  const cfg = services.getConfig()
  const model = resolveSessionModel(services, sessionId)
  const now = Date.now()
  const keyPoolMgr = (services as HostServices & { geminiKeys?: GeminiKeyPoolManager }).geminiKeys
  const keyPool = keyPoolMgr ? keyPoolMgr.getPool() : readGeminiKeyPoolSnapshot()
  const gwState = services.gateway ? services.gateway.getState() : defaultGatewayState()
  const gwCfg = services.gateway ? services.gateway.resolveConfig(cfg) : resolveGatewayConfig(cfg)
  if (cfg.authMode === 'llm_gateway') return resolveGatewayOnlySessionView(model, gwState, gwCfg, now)
  if (cfg.authMode === 'gemini_api_key') return resolveKeyOnlySessionView(services, sessionId, model, keyPool, now)

  const pool = services.pool
  let poolData = typeof pool?.getPoolData === 'function'
    ? pool.getPoolData(cfg.proxyUrl?.trim() || undefined)
    : undefined
  const accounts = typeof pool?.getAccounts === 'function'
    ? pool.getAccounts()
    : (poolData?.accounts ?? [])
  const fam = model === '' ? 'unknown' : modelFamilyOf(model)

  let stickyId: string | undefined
  let liveInfo: LiveSessionInfo | undefined
  if (model !== '' && sessionId !== '' && fam !== 'unknown') {
    liveInfo = liveSessionInfo(services, accounts, sessionId, fam)
    if (liveInfo && isGatewayAccountId(liveInfo.accountId)) {
      const gwReason = explainGatewayIneligibility(gwState, gwCfg, model, now)
      return buildGatewaySessionView(model, fam, gwState.alias, {
        source: 'session',
        eligible: gwReason === null,
        cooling: gwReason === 'cooldown',
        fallback: cfg.authMode !== 'gateway_fallback',
      })
    }
    if (liveInfo && isGeminiKeyAccountId(liveInfo.accountId)) {
      const key = keyPool.keys.find((k) => k.id === extractGeminiKeyId(liveInfo!.accountId) || geminiKeyAccountId(k.id) === liveInfo!.accountId)
      return buildGeminiKeySessionView(model, fam, key, {
        source: 'session',
        eligible: true,
        cooling: false,
        fallback: cfg.authMode === 'pool_fallback',
      })
    }
    stickyId = liveInfo?.accountId
    if (stickyId === undefined && pool !== undefined) {
      const manualKeyPinNewer =
        cfg.authMode === 'pool_fallback'
        && cfg.poolSelectionPolicy === 'manual_order'
        && Boolean(keyPool.activeKeyId)
        && (keyPool.manualPinAt ?? 0) > Math.max(poolData?.manualPinAt ?? 0, poolData?.manualPinAtByFamily?.[fam] ?? 0)
      if (!manualKeyPinNewer) {
        try {
          const bound = stickyAccount({ pool, store: services.store, getConfig: () => cfg }, fam, sessionId, model)
          stickyId = bound?.id
        } catch {
          stickyId = undefined
        }
      }
    }
  }

  if (liveInfo?.routeTier === 'pool_credits' && stickyId !== undefined) {
    const acc = accounts.find((a) => a.id === stickyId)
    if (acc) {
      const view = buildSessionView({ poolData, accounts, model, stickyAccountId: acc.id, now, lowQuotaCooldown: cfg.lowQuotaCooldown })
      return { ...view, cooling: false, eligible: true, routeTier: 'pool_credits', fallback: true, creditsBalance: acc.aiCreditsBalance ?? null }
    }
  }

  if (stickyId === undefined && fam !== 'unknown' && poolData !== undefined &&
      cfg.authMode === 'pool_fallback' && cfg.poolSelectionPolicy === 'manual_order') {
    const manual = resolveWaterfallPredictionView({ cfg, pool, poolData, accounts, keyPool, gwState, gwCfg, fam, model, now, includePoolFree: true })
    if (manual !== null) return manual
  }

  // Refine existing family prediction with the session's exact model without inventing one for unpinned families.
  if (poolData !== undefined && fam !== 'unknown' && pool !== undefined &&
      poolData.resolvedActiveAccountIds?.[fam] !== undefined) {
    let predicted: string | undefined
    try {
      predicted = resolveEligibleActiveAccountId(accounts, poolData.activeAccountIds, fam, pool, now, model, undefined, cfg.poolSelectionPolicy, poolData.lastActiveAccountId)
    } catch {
      predicted = undefined
    }
    const resolved = { ...(poolData.resolvedActiveAccountIds ?? {}) }
    if (predicted !== undefined) resolved[fam] = predicted
    else delete resolved[fam]
    poolData = { ...poolData, resolvedActiveAccountIds: resolved }
  }

  if (liveInfo === undefined && cfg.authMode === 'gateway_fallback' && explainGatewayIneligibility(gwState, gwCfg, model, now) === null) {
    return buildGatewaySessionView(model, fam === 'unknown' ? null : fam, gwState.alias, { source: 'predicted', eligible: true, cooling: false, fallback: false })
  }

  const baseView = buildSessionView({ poolData, accounts, model, stickyAccountId: stickyId, now, lowQuotaCooldown: cfg.lowQuotaCooldown })
  const needsWaterfallFallback =
    baseView.accountId === null || baseView.cooling || !baseView.eligible || poolData?.resolvedActiveAccountIds?.[fam] === undefined
  if (stickyId === undefined && fam !== 'unknown' && needsWaterfallFallback && poolData !== undefined) {
    const fallbackView = resolveWaterfallPredictionView({ cfg, pool, poolData, accounts, keyPool, gwState, gwCfg, fam, model, now, includePoolFree: false })
    if (fallbackView !== null) return fallbackView
  }
  return { ...baseView, routeTier: 'pool_free', fallback: cfg.authMode === 'gateway_fallback' }
}