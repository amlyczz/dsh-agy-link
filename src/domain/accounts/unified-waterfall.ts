// Unified mixed-credential sequential waterfall router for
// `authMode === 'pool_fallback' && poolSelectionPolicy === 'manual_order'`.
// Walks Google OAuth accounts and Gemini API Keys in strict interleaved
// `credentialOrder` (skipping API Keys on non-Gemini models without silent
// downgrade) and falls back to L2 AI Credits only after primary slots exhaust.
import { resolveUnifiedCredentialOrder } from '../../common/credential-order.ts'
import type { GatewayStateSnapshot, ResolvedGatewayConfig } from '../../common/gateway.ts'
import type { AccountPoolData, ManagedAccount, ModelFamily } from '../../common/pool-types.ts'
import {
  isGatewayAccountId,
  isGeminiApiKeyCompatibleModel,
  type AuthMode,
  type PoolFallbackOrder,
  type PoolSelectionPolicy,
} from '../../common/routing-types.ts'
import { explainGatewayIneligibility, type GatewayIneligibilityReason } from '../gateway/selection.ts'
import {
  isGeminiKeyEligible,
  isKeyAvoided,
  type StoredGeminiKey,
  type StoredGeminiKeyPool,
} from '../keys/selection.ts'
import {
  explainIneligibility,
  findPinnedCandidate,
  isModelQuotaClear,
  resolveGoogleAnchorAccountId,
  type DedicatedGroupSource,
} from './selection.ts'

export type CreditsIneligibilityReason =
  | 'disabled'
  | 'auth'
  | 'credits-disabled'
  | 'credits-empty'
  | 'credits-cooldown'
  | 'unsupported'
  | 'model-unsupported'

export interface BankedResetHint {
  accountId: string
  alias: string
  count: number
}

export interface WaterfallConfigView {
  authMode: AuthMode
  useG1Credits: boolean
  poolFallbackOrder: PoolFallbackOrder
  poolSelectionPolicy: PoolSelectionPolicy
  credentialOrder?: readonly string[]
}

export interface WaterfallRouteInput {
  cfg: WaterfallConfigView
  poolData?: AccountPoolData
  poolSource?: (DedicatedGroupSource & {
    explainIneligibility?: (acc: ManagedAccount, family: ModelFamily, now: number, model?: string) => string | null
    isAccountEligible?: (acc: ManagedAccount, family: ModelFamily) => boolean
    getEarliestAvailableCountdown?: (family: ModelFamily) => number | null
    getEarliestResetCountdown?: (family: ModelFamily) => number | null
  }) | null
  keyPool?: StoredGeminiKeyPool
  keyCatalog?: readonly { id: string }[]
  gatewayState?: GatewayStateSnapshot
  gatewayConfig?: ResolvedGatewayConfig
  gatewayCatalog?: readonly { id: string }[]
  family: ModelFamily
  model: string
  quotaModel?: string
  avoidAccountIds?: readonly string[]
  authStrikes?: ReadonlyMap<string, number>
  now?: number
  /**
   * Optional runtime L1 hook used by `selectSessionAccount` so test pool doubles
   * (with mocked `selectAccount` / `findAccount`) retain exact call semantics.
   */
  l1PickOverride?: () => ManagedAccount | null | undefined
}

export type WaterfallRouteDecision =
  | {
      kind: 'selected'
      tier: 'pool_free' | 'pool_credits'
      account: ManagedAccount
      fallback: boolean
      bankedResetHints: BankedResetHint[]
    }
  | {
      kind: 'selected'
      tier: 'gemini_api_key'
      key: StoredGeminiKey
      fallback: boolean
      bankedResetHints: BankedResetHint[]
    }
  | {
      kind: 'selected'
      tier: 'llm_gateway'
      account: ManagedAccount
      fallback: boolean
      bankedResetHints: BankedResetHint[]
    }
  | {
      kind: 'unavailable'
      l1Reasons: Array<string | null>
      l2Reasons: CreditsIneligibilityReason[]
      l3Blocked: boolean
      l3SkippedIncompatibleModel: boolean
      l3Empty: boolean
      gatewayBlocked?: boolean
      gatewayNotConfigured?: boolean
      gatewaySkippedIncompatibleModel?: boolean
      gatewayAuthInvalid?: boolean
      gatewayReason?: GatewayIneligibilityReason | null
      earliestUnblockMs: number | null
      resetCanUnblock: boolean
      bankedResetHints: BankedResetHint[]
    }

function isUnifiedOAuthEligible(
  input: WaterfallRouteInput,
  acc: ManagedAccount,
  skip: ReadonlySet<string>,
  quotaModel: string,
  now: number,
): boolean {
  if (skip.has(acc.id)) return false
  const reason = typeof input.poolSource?.explainIneligibility === 'function'
    ? input.poolSource.explainIneligibility(acc, input.family, now, input.model)
    : typeof input.poolSource?.isAccountEligible === 'function'
      ? (input.poolSource.isAccountEligible(acc, input.family) ? null : 'cooldown')
      : explainIneligibility(acc, input.family, now, input.poolSource, input.model, input.poolSource?.isLowQuotaCooldownEnabled?.() ?? true)
  if (reason !== null) return false
  const lqCooldown = input.poolSource?.isLowQuotaCooldownEnabled?.() ?? true
  return quotaModel === '' || isModelQuotaClear(acc, input.family, quotaModel, now, lqCooldown)
}

/**
 * Resolve one turn across a unified interleaved OAuth + Gemini API Key list.
 * Returns `null` when every slot (including L2 credits fallback) is unavailable
 * so `waterfall.ts` can construct the unified diagnostic failure payload.
 */
export function resolveUnifiedManualRoute(
  input: WaterfallRouteInput,
  now: number,
  hints: BankedResetHint[],
  tryL2: () => WaterfallRouteDecision | null,
): WaterfallRouteDecision | null {
  const oauthAccounts = input.poolData?.accounts ?? []
  const keys = input.keyPool?.keys ?? []
  const skip = new Set(input.avoidAccountIds ?? [])
  const quotaModel = (input.quotaModel ?? '').trim()
  const keyCompatible = isGeminiApiKeyCompatibleModel(input.model, input.keyCatalog)

  const oauthMap = new Map(oauthAccounts.map((a) => [a.id, a]))
  const keyMap = new Map(keys.map((k) => [k.id, k]))
  const eligibleOAuths = oauthAccounts.filter((a) => isUnifiedOAuthEligible(input, a, skip, quotaModel, now))
  const isKeyOk = (k: StoredGeminiKey): boolean => keyCompatible && !isKeyAvoided(k, skip) && isGeminiKeyEligible(k, now)

  const peerFam = input.family === 'argon' ? 'google' : input.family === 'google' ? 'argon' : undefined
  const unpinnedSecondary = input.family !== 'google' && !input.poolData?.activeAccountIds?.[input.family]
  const oauthPinAt = Math.max(
    input.poolData?.activeAccountIds?.[input.family] ? (input.poolData.manualPinAt ?? 0) : 0,
    input.poolData?.manualPinAtByFamily?.[input.family] ?? 0,
    peerFam ? (input.poolData?.manualPinAtByFamily?.[peerFam] ?? 0) : 0,
    unpinnedSecondary ? (input.poolData?.manualPinAtByFamily?.google ?? 0) : 0,
  )
  const keyPinAt = input.keyPool?.activeKeyId ? (input.keyPool.manualPinAt ?? 0) : 0

  if (keyCompatible && keyPinAt > 0 && keyPinAt >= oauthPinAt && input.keyPool?.activeKeyId) {
    const pinnedKey = keyMap.get(input.keyPool.activeKeyId)
    if (pinnedKey && isKeyOk(pinnedKey)) {
      return { kind: 'selected', tier: 'gemini_api_key', key: pinnedKey, fallback: false, bankedResetHints: hints }
    }
  } else if (oauthPinAt > 0 && input.poolData && (!keyCompatible || oauthPinAt > keyPinAt)) {
    const anchorId = input.family === 'google'
      ? undefined
      : resolveGoogleAnchorAccountId(
          oauthAccounts,
          input.poolData.activeAccountIds,
          input.poolData.lastActiveAccountId,
          input.poolSource,
          now,
          input.authStrikes,
          input.cfg.poolSelectionPolicy,
        )
    const pinnedAcc = findPinnedCandidate(eligibleOAuths, input.poolData.activeAccountIds, input.family, anchorId)
    if (pinnedAcc) {
      return { kind: 'selected', tier: 'pool_free', account: pinnedAcc, fallback: false, bankedResetHints: hints }
    }
  }

  const hasExplicitUnified = (input.cfg.credentialOrder ?? []).length > 0
  if (!hasExplicitUnified && input.cfg.poolFallbackOrder === 'credits_then_key') {
    const firstOAuth = eligibleOAuths[0]
    if (firstOAuth) {
      return { kind: 'selected', tier: 'pool_free', account: firstOAuth, fallback: false, bankedResetHints: hints }
    }
    const l2 = tryL2()
    if (l2) return l2
    const firstKey = keys.find(isKeyOk)
    if (firstKey) {
      return { kind: 'selected', tier: 'gemini_api_key', key: firstKey, fallback: oauthAccounts.length > 0, bankedResetHints: hints }
    }
    return null
  }

  const includeGateway = Boolean(
    input.gatewayConfig?.configured
    && (input.cfg.authMode === 'gateway_fallback' || (input.cfg.credentialOrder ?? []).some((t) => isGatewayAccountId(t.trim()))),
  )
  const order = resolveUnifiedCredentialOrder(
    oauthAccounts.map((a) => a.id),
    keys.map((k) => k.id),
    input.cfg.credentialOrder,
    includeGateway,
  )
  let sawOAuthAhead = false
  let sawGatewayAhead = false
  for (const ref of order) {
    if (ref.kind === 'gateway') {
      sawGatewayAhead = true
      if (explainGatewayIneligibility(input.gatewayState, input.gatewayConfig, input.model, now, input.avoidAccountIds, input.gatewayCatalog) === null) {
        const gwAcc: ManagedAccount = {
          id: 'llm_gateway',
          alias: input.gatewayState?.alias || 'LLM Gateway',
          dir: '',
          enabled: true,
          systemHome: false,
          quotas: {},
          cooldowns: {},
          createdAt: 0,
        }
        return { kind: 'selected', tier: 'llm_gateway', account: gwAcc, fallback: sawOAuthAhead, bankedResetHints: hints }
      }
      continue
    }
    if (ref.kind === 'oauth') {
      sawOAuthAhead = true
      const acc = oauthMap.get(ref.id)
      if (acc && isUnifiedOAuthEligible(input, acc, skip, quotaModel, now)) {
        return { kind: 'selected', tier: 'pool_free', account: acc, fallback: sawGatewayAhead, bankedResetHints: hints }
      }
      continue
    }
    const key = keyMap.get(ref.id)
    if (key && isKeyOk(key)) {
      return { kind: 'selected', tier: 'gemini_api_key', key, fallback: sawOAuthAhead || sawGatewayAhead, bankedResetHints: hints }
    }
  }

  return tryL2()
}
