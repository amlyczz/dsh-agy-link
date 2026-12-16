// Pure 3-tier waterfall routing engine (`L1 pool_free` -> `L2 pool_credits` <->
// `L3 gemini_api_key`), AI Credits eligibility, and banked-reset hints.
import {
  accountHasArgon,
  resolveFamilyPinnedId,
  type AccountPoolData,
  type ManagedAccount,
  type ModelFamily,
} from '../../common/pool-types.ts'
import { isAccountCriticalAuth } from '../../common/quota-bench.ts'
import {
  isGeminiApiKeyCompatibleModel,
  type AuthMode,
  type PoolFallbackOrder,
  type PoolSelectionPolicy,
  type RouteTier,
} from '../../common/routing-types.ts'
import {
  earliestGeminiKeyAvailableCountdown,
  explainGeminiKeyIneligibility,
  isKeyAvoided,
  selectEligibleGeminiKey,
  type StoredGeminiKey,
  type StoredGeminiKeyPool,
} from '../keys/selection.ts'
import {
  explainGatewayIneligibility,
  gatewayAvailableCountdown,
} from '../gateway/selection.ts'
import { earliestAvailableCountdown } from './countdown.ts'
import {
  cyclicDistance,
  explainIneligibility,
  findPinnedCandidate,
  isModelQuotaClear,
  orderCandidates,
  resolveGoogleAnchorAccountId,
  type DedicatedGroupSource,
} from './selection.ts'
import {
  resolveUnifiedManualRoute,
  type BankedResetHint,
  type CreditsIneligibilityReason,
  type WaterfallConfigView,
  type WaterfallRouteDecision,
  type WaterfallRouteInput,
} from './unified-waterfall.ts'

export type {
  BankedResetHint,
  CreditsIneligibilityReason,
  WaterfallConfigView,
  WaterfallRouteDecision,
  WaterfallRouteInput,
}

export function effectiveAccountCreditsAllowed(
  cfg: Pick<WaterfallConfigView, 'useG1Credits'>,
  acc: Pick<ManagedAccount, 'useG1Credits'>,
): boolean {
  return acc.useG1Credits !== undefined ? acc.useG1Credits : Boolean(cfg.useG1Credits)
}

export function explainCreditsIneligibility(
  acc: ManagedAccount,
  family: ModelFamily,
  now: number,
  pool: DedicatedGroupSource | null | undefined,
  cfg: Pick<WaterfallConfigView, 'useG1Credits'>,
  model?: string,
): CreditsIneligibilityReason | null {
  if (!acc.enabled) return 'disabled'
  if (isAccountCriticalAuth(acc)) return 'auth'
  if (!effectiveAccountCreditsAllowed(cfg, acc)) return 'credits-disabled'
  if (typeof acc.aiCreditsBalance === 'number' && acc.aiCreditsBalance <= 0) return 'credits-empty'
  if (acc.creditsCooldown && acc.creditsCooldown.cooldownUntil > now) return 'credits-cooldown'
  if (family === 'argon' && !accountHasArgon(acc, pool, pool?.catalogForAccount?.(acc.id))) return 'unsupported'
  if (model && pool?.isModelSupported && !pool.isModelSupported(acc, model)) return 'model-unsupported'
  return null
}

export function isAccountCreditsEligible(
  acc: ManagedAccount,
  family: ModelFamily,
  now: number,
  pool: DedicatedGroupSource | null | undefined,
  cfg: Pick<WaterfallConfigView, 'useG1Credits'>,
  model?: string,
): boolean {
  return explainCreditsIneligibility(acc, family, now, pool, cfg, model) === null
}

export function selectCreditsCandidate(
  data: AccountPoolData,
  pool: DedicatedGroupSource | null | undefined,
  cfg: Pick<WaterfallConfigView, 'useG1Credits' | 'poolSelectionPolicy'>,
  input: {
    family: ModelFamily
    model?: string
    avoid?: readonly string[]
    now: number
    authStrikes?: ReadonlyMap<string, number>
  },
): ManagedAccount | null {
  const skip = new Set(input.avoid ?? [])
  const candidates = data.accounts.filter(
    (acc) => !skip.has(acc.id) && explainCreditsIneligibility(acc, input.family, input.now, pool, cfg, input.model) === null,
  )
  if (candidates.length === 0) return null
  if (data.activeCreditsAccountId) {
    const stickyCredits = candidates.find((a) => a.id === data.activeCreditsAccountId)
    if (stickyCredits) return stickyCredits
  }
  const anchorId = input.family === 'google'
    ? undefined
    : resolveGoogleAnchorAccountId(data.accounts, data.activeAccountIds, data.lastActiveAccountId, pool, input.now, input.authStrikes, cfg.poolSelectionPolicy)
  const familyPinned = findPinnedCandidate(candidates, data.activeAccountIds, input.family, anchorId)
  if (familyPinned) return familyPinned
  const fromId = data.activeCreditsAccountId ?? resolveFamilyPinnedId(data.accounts, data.activeAccountIds, input.family) ?? anchorId
  if (cfg.poolSelectionPolicy === 'manual_order') {
    return [...candidates].sort((a, b) => cyclicDistance(data.accounts, fromId, a.id) - cyclicDistance(data.accounts, fromId, b.id))[0] ?? null
  }
  // In expiry_first, prefer highest known credits balance (or unknown over low) + fewest cooldown failures, then cyclic order.
  return [...candidates].sort((a, b) => {
    const fa = a.creditsCooldown?.consecutiveFailures ?? 0
    const fb = b.creditsCooldown?.consecutiveFailures ?? 0
    if (fa !== fb) return fa - fb
    const ba = typeof a.aiCreditsBalance === 'number' ? a.aiCreditsBalance : Number.MAX_SAFE_INTEGER
    const bb = typeof b.aiCreditsBalance === 'number' ? b.aiCreditsBalance : Number.MAX_SAFE_INTEGER
    if (ba !== bb) return bb - ba
    return cyclicDistance(data.accounts, fromId, a.id) - cyclicDistance(data.accounts, fromId, b.id)
  })[0] ?? null
}

export function earliestCreditsAvailableCountdown(
  accounts: readonly ManagedAccount[],
  family: ModelFamily,
  cfg: Pick<WaterfallConfigView, 'useG1Credits'>,
  now: number,
  pool?: DedicatedGroupSource | null,
  model?: string,
  avoidAccountIds?: readonly string[],
): number | null {
  const skip = new Set(avoidAccountIds ?? [])
  let earliest: number | null = null
  for (const acc of accounts) {
    if (skip.has(acc.id)) continue
    const reason = explainCreditsIneligibility(acc, family, now, pool, cfg, model)
    if (reason === null) return 0
    if (reason !== 'credits-cooldown' || !acc.creditsCooldown) continue
    const rem = Math.max(0, acc.creditsCooldown.cooldownUntil - now)
    if (earliest === null || rem < earliest) earliest = rem
  }
  return earliest
}

export function collectBankedResetHints(accounts: readonly ManagedAccount[]): BankedResetHint[] {
  const hints: BankedResetHint[] = []
  for (const acc of accounts) {
    if (!acc.enabled || isAccountCriticalAuth(acc)) continue
    let count = 0
    for (const r of acc.bankedResets ?? []) {
      if (r.claimable === false) continue
      const c = typeof r.remainingCount === 'number' ? r.remainingCount : 1
      if (c > 0) count += c
    }
    if (count > 0) hints.push({ accountId: acc.id, alias: acc.alias || acc.id, count })
  }
  return hints
}

function pickPureL1Candidate(
  data: AccountPoolData,
  pool: DedicatedGroupSource | null | undefined,
  policy: PoolSelectionPolicy,
  input: {
    family: ModelFamily
    model?: string
    quotaModel?: string
    avoid?: readonly string[]
    now: number
    authStrikes?: ReadonlyMap<string, number>
  },
): ManagedAccount | null {
  const skip = new Set(input.avoid ?? [])
  const quotaModel = (input.quotaModel ?? '').trim()
  const lqCooldown = pool?.isLowQuotaCooldownEnabled?.() ?? true
  const candidates = data.accounts.filter(
    (acc) =>
      !skip.has(acc.id) &&
      explainIneligibility(acc, input.family, input.now, pool, input.model, lqCooldown) === null &&
      (quotaModel === '' || isModelQuotaClear(acc, input.family, quotaModel, input.now, lqCooldown)),
  )
  if (candidates.length === 0) return null
  const anchorId = input.family === 'google'
    ? undefined
    : resolveGoogleAnchorAccountId(data.accounts, data.activeAccountIds, data.lastActiveAccountId, pool, input.now, input.authStrikes, policy)
  const pinned = findPinnedCandidate(candidates, data.activeAccountIds, input.family, anchorId)
  if (pinned) return pinned
  const fromId = resolveFamilyPinnedId(data.accounts, data.activeAccountIds, input.family) ?? anchorId
  return orderCandidates(data.accounts, candidates, input.family, fromId, input.now, input.authStrikes, policy)[0] ?? null
}

function virtualGatewayAccount(state?: WaterfallRouteInput['gatewayState']): ManagedAccount {
  return {
    id: 'llm_gateway',
    alias: state?.alias || 'LLM Gateway',
    dir: '',
    enabled: true,
    systemHome: false,
    quotas: {},
    cooldowns: {},
    createdAt: 0,
  }
}

function resolveGatewayOnlyRoute(input: WaterfallRouteInput, now: number, hints: BankedResetHint[]): WaterfallRouteDecision {
  const reason = explainGatewayIneligibility(
    input.gatewayState,
    input.gatewayConfig,
    input.model,
    now,
    input.avoidAccountIds,
    input.gatewayCatalog,
  )
  if (reason === null) {
    return { kind: 'selected', tier: 'llm_gateway', account: virtualGatewayAccount(input.gatewayState), fallback: false, bankedResetHints: hints }
  }
  const cd = gatewayAvailableCountdown(
    input.gatewayState,
    input.gatewayConfig,
    input.model,
    now,
    input.avoidAccountIds,
    input.gatewayCatalog,
  )
  return {
    kind: 'unavailable',
    l1Reasons: [],
    l2Reasons: [],
    l3Blocked: false,
    l3SkippedIncompatibleModel: false,
    l3Empty: true,
    gatewayBlocked: true,
    gatewayNotConfigured: reason === 'not-configured',
    gatewaySkippedIncompatibleModel: reason === 'model-unsupported',
    gatewayAuthInvalid: reason === 'auth',
    gatewayReason: reason,
    earliestUnblockMs: cd,
    resetCanUnblock: reason === 'cooldown' && cd !== null && cd > 0,
    bankedResetHints: hints,
  }
}

function resolveKeyOnlyRoute(input: WaterfallRouteInput, now: number, hints: BankedResetHint[]): WaterfallRouteDecision {
  const keys = input.keyPool?.keys ?? []
  const compatible = isGeminiApiKeyCompatibleModel(input.model, input.keyCatalog)
  if (!compatible) {
    return {
      kind: 'unavailable',
      l1Reasons: [],
      l2Reasons: [],
      l3Blocked: true,
      l3SkippedIncompatibleModel: true,
      l3Empty: keys.length === 0,
      earliestUnblockMs: null,
      resetCanUnblock: false,
      bankedResetHints: hints,
    }
  }
  const picked = input.keyPool ? selectEligibleGeminiKey(input.keyPool, now, input.avoidAccountIds) : undefined
  if (picked) {
    return { kind: 'selected', tier: 'gemini_api_key', key: picked, fallback: false, bankedResetHints: hints }
  }
  const skip = new Set(input.avoidAccountIds ?? [])
  const earliestKey = earliestGeminiKeyAvailableCountdown(keys, now, input.avoidAccountIds)
  const hasCoolingOnly = keys.some((k) => !isKeyAvoided(k, skip) && explainGeminiKeyIneligibility(k, now) === 'cooldown')
  return {
    kind: 'unavailable',
    l1Reasons: [],
    l2Reasons: [],
    l3Blocked: true,
    l3SkippedIncompatibleModel: false,
    l3Empty: keys.length === 0,
    earliestUnblockMs: earliestKey,
    resetCanUnblock: hasCoolingOnly && earliestKey !== null && earliestKey > 0,
    bankedResetHints: hints,
  }
}

function l1WaitState(input: WaterfallRouteInput, now: number): {
  l1Reasons: Array<string | null>
  countdown: number | null
  canUnblock: boolean
} {
  const accounts = input.poolData?.accounts ?? []
  const enabled = accounts.filter((a) => a.enabled)
  const skip = new Set(input.avoidAccountIds ?? [])
  const lowQuotaCooldown = input.poolSource?.isLowQuotaCooldownEnabled?.() ?? true
  const l1Reasons = enabled.map((a) =>
    typeof input.poolSource?.explainIneligibility === 'function'
      ? input.poolSource.explainIneligibility(a, input.family, now, input.model)
      : typeof input.poolSource?.isAccountEligible === 'function'
        ? (input.poolSource.isAccountEligible(a, input.family) ? null : 'cooldown')
        : explainIneligibility(a, input.family, now, input.poolSource, input.model, lowQuotaCooldown),
  )
  const allRecoverable =
    enabled.length > 0 &&
    l1Reasons.every((r) => r === 'cooldown' || r === 'quota' || r === 'model-cooldown' || r === null)
  const nonAvoidedAccounts = skip.size > 0 ? accounts.filter((a) => !skip.has(a.id)) : accounts
  const lqCooldown = input.poolSource?.isLowQuotaCooldownEnabled?.() ?? true
  const computedCd = earliestAvailableCountdown(nonAvoidedAccounts, input.family, now, input.model, lqCooldown)
  const sourceCd = input.poolSource?.getEarliestAvailableCountdown?.(input.family)
    ?? input.poolSource?.getEarliestResetCountdown?.(input.family)
    ?? null
  const countdown = l1Reasons.some((r) => r === 'model-cooldown')
    ? (computedCd ?? sourceCd)
    : (sourceCd ?? computedCd)
  const canUnblock = allRecoverable && countdown !== null && countdown > 0
  return { l1Reasons, countdown, canUnblock }
}

function buildUnavailableDecision(
  input: WaterfallRouteInput,
  accounts: readonly ManagedAccount[],
  now: number,
  keyCompatible: boolean,
  hints: BankedResetHint[],
): WaterfallRouteDecision {
  const enabled = accounts.filter((a) => a.enabled)
  const l1Info = l1WaitState(input, now)
  const l2Reasons = enabled
    .map((a) => explainCreditsIneligibility(a, input.family, now, input.poolSource, input.cfg, input.model))
    .filter((r): r is CreditsIneligibilityReason => r !== null)
  const l2Cd = earliestCreditsAvailableCountdown(accounts, input.family, input.cfg, now, input.poolSource, input.model, input.avoidAccountIds)
  const keys = input.keyPool?.keys ?? []
  const skip = new Set(input.avoidAccountIds ?? [])
  const allowL3 = input.cfg.authMode === 'pool_fallback' || (input.cfg.authMode === 'gateway_fallback' && keys.some((k) => k.enabled))
  const l3Cd = allowL3 && keyCompatible ? earliestGeminiKeyAvailableCountdown(keys, now, input.avoidAccountIds) : null
  const gwActive = input.cfg.authMode === 'gateway_fallback'
  const gwReason = gwActive
    ? explainGatewayIneligibility(input.gatewayState, input.gatewayConfig, input.model, now, input.avoidAccountIds, input.gatewayCatalog)
    : null
  const gwCd = gwActive
    ? gatewayAvailableCountdown(input.gatewayState, input.gatewayConfig, input.model, now, input.avoidAccountIds, input.gatewayCatalog)
    : null
  const finiteWaits = [
    ...(gwCd !== null && gwCd > 0 ? [gwCd] : []),
    ...(l1Info.canUnblock && l1Info.countdown !== null && l1Info.countdown > 0 ? [l1Info.countdown] : []),
    ...(l2Cd !== null && l2Cd > 0 ? [l2Cd] : []),
    ...(l3Cd !== null && l3Cd > 0 ? [l3Cd] : []),
  ]
  const earliestUnblockMs = finiteWaits.length > 0 ? Math.min(...finiteWaits) : (gwCd ?? l1Info.countdown)
  const l3Cooling =
    allowL3 &&
    keyCompatible &&
    l3Cd !== null &&
    l3Cd > 0 &&
    keys.some((k) => !isKeyAvoided(k, skip) && explainGeminiKeyIneligibility(k, now) === 'cooldown')
  const l2Cooling = l2Cd !== null && l2Cd > 0 && l2Reasons.some((r) => r === 'credits-cooldown')
  const gwCooling = gwActive && gwReason === 'cooldown' && gwCd !== null && gwCd > 0
  return {
    kind: 'unavailable',
    l1Reasons: l1Info.l1Reasons,
    l2Reasons,
    l3Blocked: allowL3,
    l3SkippedIncompatibleModel: allowL3 && !keyCompatible,
    l3Empty: keys.length === 0,
    ...(gwActive ? {
      gatewayBlocked: true,
      gatewayNotConfigured: gwReason === 'not-configured',
      gatewaySkippedIncompatibleModel: gwReason === 'model-unsupported',
      gatewayAuthInvalid: gwReason === 'auth',
      gatewayReason: gwReason,
    } : {}),
    earliestUnblockMs,
    resetCanUnblock: gwCooling || l1Info.canUnblock || l2Cooling || l3Cooling,
    bankedResetHints: hints,
  }
}

/**
 * Pure waterfall route resolver: decides which tier (`pool_free`, `pool_credits`,
 * or `gemini_api_key`) and which specific account/key serves the turn.
 */
export function resolveWaterfallRoute(input: WaterfallRouteInput): WaterfallRouteDecision {
  const now = input.now ?? Date.now()
  const accounts = input.poolData?.accounts ?? []
  const hints = collectBankedResetHints(accounts)
  if (input.cfg.authMode === 'llm_gateway') {
    return resolveGatewayOnlyRoute(input, now, hints)
  }
  if (input.cfg.authMode === 'gemini_api_key') {
    return resolveKeyOnlyRoute(input, now, hints)
  }

  const keyCompatible = isGeminiApiKeyCompatibleModel(input.model, input.keyCatalog)
  const tryL2 = (): WaterfallRouteDecision | null => {
    if (!input.poolData) return null
    const picked = selectCreditsCandidate(input.poolData, input.poolSource, input.cfg, {
      family: input.family,
      model: input.model,
      ...(input.avoidAccountIds !== undefined ? { avoid: input.avoidAccountIds } : {}),
      now,
      ...(input.authStrikes !== undefined ? { authStrikes: input.authStrikes } : {}),
    })
    return picked ? { kind: 'selected', tier: 'pool_credits', account: picked, fallback: true, bankedResetHints: hints } : null
  }

  if (input.cfg.authMode === 'gateway_fallback') {
    if (explainGatewayIneligibility(input.gatewayState, input.gatewayConfig, input.model, now, input.avoidAccountIds, input.gatewayCatalog) === null) {
      return { kind: 'selected', tier: 'llm_gateway', account: virtualGatewayAccount(input.gatewayState), fallback: false, bankedResetHints: hints }
    }
  }

  if (input.cfg.authMode === 'pool_fallback' && input.cfg.poolSelectionPolicy === 'manual_order') {
    const unified = resolveUnifiedManualRoute(input, now, hints, tryL2)
    if (unified) return unified
    return buildUnavailableDecision(input, accounts, now, keyCompatible, hints)
  }

  const l1 = input.l1PickOverride
    ? input.l1PickOverride()
    : (input.poolData
      ? pickPureL1Candidate(input.poolData, input.poolSource, input.cfg.poolSelectionPolicy, {
          family: input.family,
          model: input.model,
          ...(input.quotaModel !== undefined ? { quotaModel: input.quotaModel } : {}),
          ...(input.avoidAccountIds !== undefined ? { avoid: input.avoidAccountIds } : {}),
          now,
          ...(input.authStrikes !== undefined ? { authStrikes: input.authStrikes } : {}),
        })
      : undefined)
  if (l1) {
    return {
      kind: 'selected',
      tier: 'pool_free',
      account: l1,
      fallback: input.cfg.authMode === 'gateway_fallback',
      bankedResetHints: hints,
    }
  }

  const allowL3 = input.cfg.authMode === 'pool_fallback' || (input.cfg.authMode === 'gateway_fallback' && Boolean(input.keyPool?.keys.some((k) => k.enabled)))
  const tryL3 = (): WaterfallRouteDecision | null => {
    if (!allowL3 || !keyCompatible || !input.keyPool) return null
    const picked = selectEligibleGeminiKey(input.keyPool, now, input.avoidAccountIds)
    return picked ? { kind: 'selected', tier: 'gemini_api_key', key: picked, fallback: true, bankedResetHints: hints } : null
  }

  const order: readonly RouteTier[] =
    input.cfg.authMode === 'pool_fallback' && input.cfg.poolFallbackOrder === 'key_then_credits'
      ? ['gemini_api_key', 'pool_credits']
      : ['pool_credits', 'gemini_api_key']
  for (const tier of order) {
    const hit = tier === 'pool_credits' ? tryL2() : tryL3()
    if (hit) return hit
  }

  return buildUnavailableDecision(input, accounts, now, keyCompatible, hints)
}
