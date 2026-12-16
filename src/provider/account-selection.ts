// Session account selection: 3-tier waterfall routing, sticky affinity,
// cross-family fallback, instant RoutingChangeBus wake-up, and diagnostics.
import { LlmError } from '@deepseek-ai/dsh-llm'
import { Err, type PluginConfig } from '../common/types.ts'
import { resolveGatewayConfig, type GatewayPoolLike } from '../common/gateway.ts'
import {
  defaultPoolData,
  isGatewayAccountId,
  isGeminiKeyAccountId,
  isVirtualNonOAuthAccountId,
  LLM_GATEWAY_ACCOUNT_ID,
  modelFamilyOf,
  resolveFamilyPinnedId,
  sharedArgonPeerFamily,
  type ManagedAccount,
  type ModelFamily,
  type RouteTier,
} from '../common/pool-types.ts'
import type { RoutingChangeBus } from '../common/routing-bus.ts'
import { resolveModelSlug } from '../domain/models/parse.ts'
import { defaultGatewayState } from '../domain/gateway/selection.ts'
import { isModelQuotaClear, resolveEligibleActiveAccountId } from '../domain/accounts/selection.ts'
import { resolveWaterfallRoute, type BankedResetHint, type WaterfallRouteDecision } from '../domain/accounts/waterfall.ts'
import { buildGeminiKeyAccount } from '../host/gemini-key-store.ts'
import { readGeminiKeyPoolSnapshot, type GeminiKeyPoolManager } from '../host/gemini-key-pool.ts'
import type { AccountPoolManager } from '../host/pool.ts'
import type { SessionStore } from '../host/sessions.ts'
import {
  PREFERRED_CLAUDE,
  PREFERRED_GEMINI_ARGON,
  PREFERRED_GEMINI_HYDROGEN,
  PREFERRED_OPENAI,
} from '../common/model-lineup.ts'
import { buildGatewayOnlyUnavailableError, buildKeyOnlyUnavailableError, buildPoolUnavailableError } from './waterfall-diagnostics.ts'

export interface AccountSelectionDeps {
  pool?: AccountPoolManager
  geminiKeys?: GeminiKeyPoolManager
  gateway?: GatewayPoolLike
  routingBus?: RoutingChangeBus
  getConfig?: () => PluginConfig
  store: SessionStore
  syncSessionModel?: (sessionId: string, model: string, effort?: string) => void
  refreshQuota?: () => Promise<void>
  poolWaitNotice?: (countdownMs: number, capMs: number) => void
}

const MODEL_HEAL_TIMEOUT_MS = 20_000

export interface AccountSelectionInput {
  deps: AccountSelectionDeps
  cfg: PluginConfig
  model: string
  isAux: boolean
  sessionKey: string
  reasoningEffort?: string
  quotaModel?: string
  avoidAccountIds?: readonly string[]
  allowAuxModelFallback?: boolean
  signal?: AbortSignal
}

export interface AccountSelectionResult {
  account: ManagedAccount | undefined
  family: ModelFamily
  activeModel: string
  routeTier?: RouteTier
  routeFallback?: boolean
  geminiKeyId?: string
  bankedResetHints?: BankedResetHint[]
  effectiveCfg?: PluginConfig
}

/** Drop bindings under `sessionKey:` whose account/key no longer exists. */
function pruneDeletedSessionBindings(deps: AccountSelectionDeps, sessionKey: string): void {
  const pool = deps.pool
  if (pool === undefined || sessionKey === '') return
  const keyPool = deps.geminiKeys ?? null
  const prefix = `${sessionKey}:`
  for (const k of Object.keys(deps.store.all())) {
    if (!k.startsWith(prefix)) continue
    const targetId = k.slice(prefix.length)
    if (isGatewayAccountId(targetId)) continue
    if (isGeminiKeyAccountId(targetId)) {
      const hasKey = keyPool ? keyPool.getKeyByAccountId(targetId) !== undefined : readGeminiKeyPoolSnapshot().keys.some((g) => g.id === targetId || `gemini_key:${g.id}` === targetId)
      if (!hasKey) deps.store.delete(k)
      continue
    }
    if (pool.getAccount(targetId) === undefined) deps.store.delete(k)
  }
}

/** Check whether the session's last-used account for THIS family is still the active account. */
export function stickyAccount(
  deps: AccountSelectionDeps,
  family: ModelFamily,
  sessionKey: string,
  model?: string,
): ManagedAccount | undefined {
  const pool = deps.pool
  if (pool === undefined || sessionKey === '') return undefined
  const poolData = pool.getPoolData()
  const familyPinAt = Math.max(poolData.manualPinAt ?? 0, poolData.manualPinAtByFamily?.[family] ?? 0)
  const prefix = `${sessionKey}:`
  let mostRecent: ManagedAccount | undefined
  let latestUpdated = -1
  for (const [k, b] of Object.entries(deps.store.all())) {
    if (!k.startsWith(prefix)) continue
    const targetId = k.slice(prefix.length)
    if (isVirtualNonOAuthAccountId(targetId)) continue
    const boundAcc = pool.getAccount(targetId)
    if (boundAcc === undefined) {
      deps.store.delete(k)
      continue
    }
    const peerFam = sharedArgonPeerFamily(boundAcc, family)
    if (b.model && b.model.trim() !== '') {
      const bFam = modelFamilyOf(b.model)
      if (bFam !== family && bFam !== peerFam) continue
    }
    const effectivePinAt = Math.max(familyPinAt, peerFam ? (poolData.manualPinAtByFamily?.[peerFam] ?? 0) : 0)
    if (effectivePinAt > 0 && b.updatedAt < effectivePinAt) continue
    if (b.updatedAt > latestUpdated) {
      mostRecent = boundAcc
      latestUpdated = b.updatedAt
    }
  }
  if (mostRecent === undefined) return undefined
  const eligible = typeof pool.isAccountEligibleForModel === 'function'
    ? pool.isAccountEligibleForModel(mostRecent, family, model)
    : pool.isAccountEligible(mostRecent, family)
  if (!eligible) return undefined
  const accounts = typeof pool.getAccounts === 'function' ? pool.getAccounts() : []
  const policy = deps.getConfig?.().poolSelectionPolicy ?? 'expiry_first'
  const expectedId = accounts.length > 0
    ? resolveEligibleActiveAccountId(accounts, poolData.activeAccountIds, family, pool, Date.now(), model, undefined, policy, poolData.lastActiveAccountId)
    : (resolveFamilyPinnedId(accounts, poolData.activeAccountIds, family) ?? (family === 'google' ? poolData.lastActiveAccountId : undefined))
  if (expectedId !== undefined && mostRecent.id !== expectedId) return undefined
  return mostRecent
}

export function pickAuxFallbackCandidate(
  pool: AccountPoolManager,
  preferredFamily: ModelFamily,
  requestedModel: string,
): { account: ManagedAccount; family: ModelFamily; activeModel: string } | null {
  const reqSlug = resolveModelSlug(requestedModel)
  const seen = new Set<string>(reqSlug ? [reqSlug] : [])
  const sameFamilyMap: Partial<Record<ModelFamily, readonly string[]>> = {
    google: [PREFERRED_GEMINI_HYDROGEN, PREFERRED_GEMINI_ARGON],
    argon: [PREFERRED_GEMINI_HYDROGEN, PREFERRED_GEMINI_ARGON],
    anthropic: [PREFERRED_CLAUDE],
    openai: [PREFERRED_OPENAI],
  }
  const ordered = [
    ...(sameFamilyMap[preferredFamily] ?? []),
    PREFERRED_GEMINI_HYDROGEN,
    PREFERRED_CLAUDE,
    PREFERRED_OPENAI,
  ]
  for (const cand of ordered) {
    const slug = resolveModelSlug(cand)
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    const fam = modelFamilyOf(slug)
    const acc = pool.selectAccount(fam, slug)
    if (acc !== null && acc !== undefined) return { account: acc, family: fam, activeModel: slug }
  }
  return null
}

function crossFamilyFallback(
  deps: AccountSelectionDeps,
  family: ModelFamily,
): { account: ManagedAccount; family: ModelFamily; activeModel: string } | null {
  const pool = deps.pool
  if (pool === undefined) return null
  const familyModel: Partial<Record<ModelFamily, string>> = {
    google: PREFERRED_GEMINI_HYDROGEN,
    anthropic: PREFERRED_CLAUDE,
    openai: PREFERRED_OPENAI,
  }
  for (const fbFam of ['google', 'anthropic', 'openai'] as ModelFamily[]) {
    if (fbFam === family) continue
    const fbAcc = pool.selectAccount(fbFam)
    if (fbAcc !== null && fbAcc !== undefined) {
      return { account: fbAcc, family: fbFam, activeModel: familyModel[fbFam] ?? '' }
    }
  }
  return null
}

/** Sleep for up to `ms` OR until `routingBus` notifies of a live route/config/pool change. */
function waitResetOrBus(ms: number, bus: RoutingChangeBus | undefined, signal?: AbortSignal): Promise<'timer' | 'bus'> {
  if (signal?.aborted === true) {
    return Promise.reject(new LlmError('aborted while waiting for the Antigravity pool reset', 'ABORTED'))
  }
  return new Promise<'timer' | 'bus'>((resolve, reject) => {
    let settled = false
    let unsub: (() => void) | undefined
    const cleanup = (): void => {
      clearTimeout(timer)
      unsub?.()
      signal?.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      resolve('timer')
    }, ms)
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(new LlmError('aborted while waiting for the Antigravity pool reset', 'ABORTED'))
    }
    if (bus) {
      unsub = bus.subscribe(() => {
        if (settled) return
        settled = true
        cleanup()
        resolve('bus')
      })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function waitForPoolReset(
  deps: AccountSelectionDeps,
  initialDecision: Extract<WaterfallRouteDecision, { kind: 'unavailable' }>,
  evaluate: (curCfg: PluginConfig) => { decision: WaterfallRouteDecision; curCfg: PluginConfig },
  initialCfg: PluginConfig,
  signal?: AbortSignal,
): Promise<{ decision: WaterfallRouteDecision; curCfg: PluginConfig }> {
  let currentCfg = initialCfg
  let decision: WaterfallRouteDecision = initialDecision
  const startTime = Date.now()
  if (!(currentCfg.poolResetWaitMs > 0) || !initialDecision.resetCanUnblock) return { decision, curCfg: currentCfg }
  let lastBusVersion = deps.routingBus?.currentVersion ?? 0
  for (;;) {
    if (deps.routingBus && deps.routingBus.currentVersion !== lastBusVersion) {
      lastBusVersion = deps.routingBus.currentVersion
      const fresh = evaluate(deps.getConfig?.() ?? currentCfg)
      currentCfg = fresh.curCfg
      decision = fresh.decision
      if (decision.kind === 'selected') return { decision, curCfg: currentCfg }
    }
    const liveCapMs = currentCfg.poolResetWaitMs
    if (!(liveCapMs > 0)) return { decision, curCfg: currentCfg }
    const deadline = startTime + liveCapMs
    const countdown = decision.kind === 'unavailable' ? decision.earliestUnblockMs : null
    if (countdown === null || countdown <= 0) {
      const fresh = evaluate(deps.getConfig?.() ?? currentCfg)
      return fresh
    }
    if (countdown > deadline - Date.now()) return { decision, curCfg: currentCfg }
    deps.poolWaitNotice?.(countdown, liveCapMs)
    const wake = await waitResetOrBus(countdown + 250, deps.routingBus, signal)
    if (wake === 'bus') lastBusVersion = deps.routingBus?.currentVersion ?? lastBusVersion
    const fresh = evaluate(deps.getConfig?.() ?? currentCfg)
    currentCfg = fresh.curCfg
    decision = fresh.decision
    if (decision.kind === 'selected') return { decision, curCfg: currentCfg }
    if (wake === 'timer') {
      const after = decision.earliestUnblockMs
      if (!decision.resetCanUnblock || (after !== null && after >= countdown)) {
        return { decision, curCfg: currentCfg }
      }
    } else if (!decision.resetCanUnblock) {
      return { decision, curCfg: currentCfg }
    }
  }
}

async function healStaleModelSnapshot(
  deps: AccountSelectionDeps,
  pool: AccountPoolManager,
  family: ModelFamily,
  model: string,
): Promise<ManagedAccount | undefined> {
  const refresh = deps.refreshQuota
  if (refresh === undefined || model === '') return undefined
  const enabled = pool.getAccounts().filter((a) => a.enabled)
  if (enabled.length === 0) return undefined
  const reasons = enabled.map((a) => pool.explainIneligibility?.(a, family, Date.now(), model) ?? null)
  if (!reasons.every((r) => r === 'model-unsupported')) return undefined
  try {
    await Promise.race([
      refresh(),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, MODEL_HEAL_TIMEOUT_MS)
        t.unref?.()
      }),
    ])
  } catch {
    return undefined
  }
  return pool.selectAccount(family, model) ?? undefined
}

function finalizeSelectedDecision(
  deps: AccountSelectionDeps,
  curCfg: PluginConfig,
  decision: Extract<WaterfallRouteDecision, { kind: 'selected' }>,
  family: ModelFamily,
  activeModel: string,
  quotaModel: string,
): AccountSelectionResult {
  if (decision.tier === 'llm_gateway') {
    const acc: ManagedAccount = deps.gateway
      ? deps.gateway.buildAccount(curCfg)
      : {
          id: LLM_GATEWAY_ACCOUNT_ID,
          alias: 'LLM Gateway',
          dir: '',
          enabled: true,
          systemHome: false,
          quotas: {},
          cooldowns: {},
          createdAt: 0,
        }
    return {
      account: acc,
      family,
      activeModel,
      routeTier: 'llm_gateway',
      routeFallback: decision.fallback,
      bankedResetHints: decision.bankedResetHints,
      effectiveCfg: curCfg,
    }
  }
  if (decision.tier === 'gemini_api_key') {
    deps.geminiKeys?.markActive(decision.key.id)
    const acc = deps.geminiKeys
      ? deps.geminiKeys.buildAccountForKey(decision.key, curCfg.proxyUrl)
      : buildGeminiKeyAccount(curCfg.proxyUrl, undefined, decision.key)
    return {
      account: acc,
      family,
      activeModel,
      routeTier: 'gemini_api_key',
      routeFallback: decision.fallback,
      geminiKeyId: decision.key.id,
      bankedResetHints: decision.bankedResetHints,
      effectiveCfg: curCfg,
    }
  }
  if (decision.tier === 'pool_credits') {
    if (deps.pool && quotaModel === '') deps.pool.markCreditsAccountActive?.(decision.account.id)
    return {
      account: decision.account,
      family,
      activeModel,
      routeTier: 'pool_credits',
      routeFallback: decision.fallback,
      bankedResetHints: decision.bankedResetHints,
      effectiveCfg: curCfg,
    }
  }
  if (deps.pool && quotaModel === '') {
    if (typeof deps.pool.markAccountActive === 'function') deps.pool.markAccountActive(decision.account.id, family)
    else deps.pool.setActiveAccount(decision.account.id, family)
  }
  return {
    account: decision.account,
    family,
    activeModel,
    routeTier: 'pool_free',
    routeFallback: decision.fallback,
    bankedResetHints: decision.bankedResetHints,
    effectiveCfg: curCfg,
  }
}

export async function selectSessionAccount(input: AccountSelectionInput): Promise<AccountSelectionResult> {
  const { deps, cfg, model, isAux, sessionKey, reasoningEffort, signal } = input
  let activeModel = model === '' ? cfg.defaultModel : model
  let family = modelFamilyOf(activeModel)
  if (model === '' && activeModel !== '' && !isAux && sessionKey !== '') {
    deps.syncSessionModel?.(sessionKey, activeModel, reasoningEffort)
  }
  const pool = deps.pool
  if (pool !== undefined && !isAux && sessionKey !== '') pruneDeletedSessionBindings(deps, sessionKey)

  const avoid = new Set(input.avoidAccountIds ?? [])
  const quotaModel = (input.quotaModel ?? '').trim()
  const quotaClear = (acc: ManagedAccount | undefined, lowQuotaCooldown: boolean): acc is ManagedAccount =>
    acc !== undefined && !avoid.has(acc.id) && (quotaModel === '' || isModelQuotaClear(acc, family, quotaModel, Date.now(), lowQuotaCooldown))

  const evaluate = (curCfg: PluginConfig) => {
    const rawPoolData = pool?.getPoolData?.(curCfg.proxyUrl?.trim() || undefined)
    const poolData = pool !== undefined
      ? { ...defaultPoolData(), ...(rawPoolData ?? {}), accounts: [...(rawPoolData?.accounts ?? pool?.getAccounts?.() ?? [])] }
      : undefined
    const keyPool = deps.geminiKeys ? deps.geminiKeys.getPool() : readGeminiKeyPoolSnapshot()
    const gatewayState = deps.gateway ? deps.gateway.getState() : defaultGatewayState()
    const gatewayConfig = deps.gateway ? deps.gateway.resolveConfig(curCfg) : resolveGatewayConfig(curCfg)
    const l1Pick = pool
      ? () => {
          const hasAvoid = input.avoidAccountIds !== undefined && input.avoidAccountIds.length > 0
          const picked = (quotaModel !== '' || hasAvoid) && typeof pool.findAccount === 'function'
            ? pool.findAccount(family, activeModel, quotaModel !== '' ? quotaModel : undefined, input.avoidAccountIds) ?? undefined
            : pool.selectAccount(family, activeModel) ?? undefined
          return quotaClear(picked, curCfg.lowQuotaCooldown) ? picked : undefined
        }
      : undefined
    const useUnifiedManual = curCfg.authMode === 'pool_fallback' && curCfg.poolSelectionPolicy === 'manual_order'
    const decision = resolveWaterfallRoute({
      cfg: curCfg,
      ...(poolData !== undefined ? { poolData } : {}),
      ...(pool !== undefined ? { poolSource: pool } : {}),
      keyPool,
      gatewayState,
      gatewayConfig,
      family,
      model: activeModel,
      ...(quotaModel !== '' ? { quotaModel } : {}),
      ...(input.avoidAccountIds !== undefined ? { avoidAccountIds: input.avoidAccountIds } : {}),
      ...(!useUnifiedManual && l1Pick !== undefined ? { l1PickOverride: l1Pick } : {}),
    })
    return { decision, curCfg }
  }

  let { decision, curCfg } = evaluate(deps.getConfig?.() ?? cfg)
  if (decision.kind === 'selected') {
    return finalizeSelectedDecision(deps, curCfg, decision, family, activeModel, quotaModel)
  }

  if (curCfg.authMode === 'llm_gateway') {
    if (decision.resetCanUnblock && !isAux && curCfg.poolResetWaitMs > 0) {
      const waited = await waitForPoolReset(deps, decision, evaluate, curCfg, signal)
      curCfg = waited.curCfg
      decision = waited.decision
      if (decision.kind === 'selected') {
        return finalizeSelectedDecision(deps, curCfg, decision, family, activeModel, quotaModel)
      }
    }
    throw buildGatewayOnlyUnavailableError(activeModel, decision, curCfg.poolResetWaitMs)
  }

  if (curCfg.authMode === 'gemini_api_key') {
    if (decision.resetCanUnblock && !isAux && curCfg.poolResetWaitMs > 0) {
      const waited = await waitForPoolReset(deps, decision, evaluate, curCfg, signal)
      curCfg = waited.curCfg
      decision = waited.decision
      if (decision.kind === 'selected') {
        return finalizeSelectedDecision(deps, curCfg, decision, family, activeModel, quotaModel)
      }
    }
    throw buildKeyOnlyUnavailableError(activeModel, decision, curCfg.poolResetWaitMs)
  }

  const hasPoolAccounts = pool !== undefined && pool.getAccounts().length > 0
  if (hasPoolAccounts && input.allowAuxModelFallback) {
    const auxFb = pickAuxFallbackCandidate(pool, family, activeModel)
    if (auxFb !== null) {
      return { account: auxFb.account, family: auxFb.family, activeModel: auxFb.activeModel, routeTier: 'pool_free', effectiveCfg: curCfg }
    }
  }
  if (hasPoolAccounts && curCfg.autoFallbackModel) {
    const fb = crossFamilyFallback(deps, family)
    if (fb !== null) {
      const nextModel = fb.activeModel !== '' ? fb.activeModel : activeModel
      if (!isAux && sessionKey !== '') deps.syncSessionModel?.(sessionKey, nextModel)
      return { account: fb.account, family: fb.family, activeModel: nextModel, routeTier: 'pool_free', effectiveCfg: curCfg }
    }
  }
  if ((hasPoolAccounts || curCfg.authMode === 'pool_fallback' || curCfg.authMode === 'gateway_fallback') && !isAux) {
    const waited = await waitForPoolReset(deps, decision, evaluate, curCfg, signal)
    curCfg = waited.curCfg
    decision = waited.decision
    if (decision.kind === 'selected') {
      return finalizeSelectedDecision(deps, curCfg, decision, family, activeModel, quotaModel)
    }
  }
  if (hasPoolAccounts) {
    const healed = await healStaleModelSnapshot(deps, pool, family, activeModel)
    if (healed !== undefined) {
      return { account: healed, family, activeModel, routeTier: 'pool_free', effectiveCfg: curCfg }
    }
  }
  if (hasPoolAccounts || curCfg.authMode === 'pool_fallback' || curCfg.authMode === 'gateway_fallback') {
    if (curCfg.authMode === 'llm_gateway') {
      throw buildGatewayOnlyUnavailableError(activeModel, decision, curCfg.poolResetWaitMs)
    }
    throw curCfg.authMode === 'gemini_api_key'
      ? buildKeyOnlyUnavailableError(activeModel, decision, curCfg.poolResetWaitMs)
      : buildPoolUnavailableError(pool, family, activeModel, curCfg, decision)
  }
  return { account: undefined, family, activeModel, routeTier: 'pool_free', effectiveCfg: curCfg }
}
