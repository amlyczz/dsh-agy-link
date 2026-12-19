// Unified mixed-credential sequential waterfall router for
// `authMode === 'pool_fallback' && poolSelectionPolicy === 'manual_order'`.
// Walks Google OAuth accounts, Gemini API Keys, and Gemini App accounts in strict
// interleaved `credentialOrder` (skipping non-compatible slots without silent
// downgrade) and falls back to L2 AI Credits only after primary slots exhaust.
import { resolveUnifiedCredentialOrder } from '../../common/credential-order.ts'
import { isGeminiAppCompatibleModel } from '../../common/gemini-app-models.ts'
import type {
  GeminiAppAccount,
  GeminiAppConfig,
  GeminiAppDriverKind,
  GeminiAppPoolData,
} from '../../common/gemini-app-types.ts'
import type { AccountPoolData, ManagedAccount, ModelFamily } from '../../common/pool-types.ts'
import {
  isGeminiApiKeyCompatibleModel,
  type AuthMode,
  type PoolFallbackOrder,
  type PoolSelectionPolicy,
} from '../../common/routing-types.ts'
import {
  isGeminiAppAccountEligible,
  isGeminiAppTokenAvoided,
  selectEligibleGeminiAppAccount,
} from '../gemini-app/pool.ts'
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
  geminiAppConfig?: Pick<GeminiAppConfig, 'enabled' | 'active'>
  geminiAppPool?: GeminiAppPoolData
  geminiAppDriverKinds?: readonly GeminiAppDriverKind[]
  purpose?: string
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
      kind: 'unavailable'
      l1Reasons: Array<string | null>
      l2Reasons: CreditsIneligibilityReason[]
      l3Blocked: boolean
      l3SkippedIncompatibleModel: boolean
      l3Empty: boolean
      earliestUnblockMs: number | null
      resetCanUnblock: boolean
      bankedResetHints: BankedResetHint[]
    }

export interface GeminiAppRouteDecision {
  kind: 'selected'
  tier: 'gemini_app'
  appAccount: GeminiAppAccount
  fallback: boolean
  bankedResetHints: BankedResetHint[]
}

export type UnifiedChannelRouteDecision = WaterfallRouteDecision | GeminiAppRouteDecision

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

export function isGeminiAppRouteCompatible(input: WaterfallRouteInput): boolean {
  return Boolean(
    input.geminiAppConfig?.enabled &&
    input.geminiAppPool &&
    input.geminiAppPool.accounts.length > 0 &&
    isGeminiAppCompatibleModel(input.model, input.purpose),
  )
}

export function trySelectGeminiAppCandidate(
  input: WaterfallRouteInput,
  now: number,
  hints: BankedResetHint[],
  fallback: boolean,
): GeminiAppRouteDecision | null {
  if (!isGeminiAppRouteCompatible(input) || !input.geminiAppPool) return null
  const skip = new Set(input.avoidAccountIds ?? [])
  const picked = selectEligibleGeminiAppAccount(input.geminiAppPool, {
    now,
    avoidIds: skip,
    ...(input.geminiAppDriverKinds && input.geminiAppDriverKinds.length > 0
      ? { driverKinds: input.geminiAppDriverKinds }
      : {}),
  })
  return picked
    ? { kind: 'selected', tier: 'gemini_app', appAccount: picked, fallback, bankedResetHints: hints }
    : null
}

function resolvePinnedUnifiedSlot(
  input: WaterfallRouteInput,
  now: number,
  hints: BankedResetHint[],
  oauthAccounts: readonly ManagedAccount[],
  eligibleOAuths: readonly ManagedAccount[],
  keyMap: ReadonlyMap<string, StoredGeminiKey>,
  isKeyOk: (k: StoredGeminiKey) => boolean,
  isAppOk: (a: GeminiAppAccount) => boolean,
  includeGeminiApp: boolean,
): UnifiedChannelRouteDecision | null {
  const peerFam = input.family === 'argon' ? 'google' : input.family === 'google' ? 'argon' : undefined
  const unpinnedSecondary = input.family !== 'google' && !input.poolData?.activeAccountIds?.[input.family]
  const oauthPinAt = Math.max(
    input.poolData?.activeAccountIds?.[input.family] ? (input.poolData.manualPinAt ?? 0) : 0,
    input.poolData?.manualPinAtByFamily?.[input.family] ?? 0,
    peerFam ? (input.poolData?.manualPinAtByFamily?.[peerFam] ?? 0) : 0,
    unpinnedSecondary ? (input.poolData?.manualPinAtByFamily?.google ?? 0) : 0,
  )
  const keyPinAt = input.keyPool?.activeKeyId ? (input.keyPool.manualPinAt ?? 0) : 0
  const appCompatible = includeGeminiApp && isGeminiAppRouteCompatible(input)
  const appActiveId = appCompatible && input.geminiAppConfig?.active ? input.geminiAppPool?.activeAccountId : undefined
  const appPinAt = appActiveId ? (input.geminiAppPool?.manualPinAt ?? 1) : 0

  const candidates: Array<{ kind: 'oauth' | 'gemini_key' | 'gemini_app'; pinAt: number }> = []
  if (oauthPinAt > 0) candidates.push({ kind: 'oauth', pinAt: oauthPinAt })
  if (keyPinAt > 0) candidates.push({ kind: 'gemini_key', pinAt: keyPinAt })
  if (appPinAt > 0) candidates.push({ kind: 'gemini_app', pinAt: appPinAt })
  candidates.sort((a, b) => b.pinAt - a.pinAt)

  for (const c of candidates) {
    if (c.kind === 'gemini_app' && appActiveId) {
      const appAcc = input.geminiAppPool?.accounts.find((a) => a.id === appActiveId)
      if (appAcc && isAppOk(appAcc)) {
        return { kind: 'selected', tier: 'gemini_app', appAccount: appAcc, fallback: false, bankedResetHints: hints }
      }
      continue
    }
    if (c.kind === 'gemini_key' && input.keyPool?.activeKeyId) {
      const pinnedKey = keyMap.get(input.keyPool.activeKeyId)
      if (pinnedKey && isKeyOk(pinnedKey)) {
        return { kind: 'selected', tier: 'gemini_api_key', key: pinnedKey, fallback: false, bankedResetHints: hints }
      }
      continue
    }
    if (c.kind === 'oauth' && input.poolData) {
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
  }
  return null
}

/**
 * Resolve one turn across a unified interleaved OAuth + Gemini API Key +
 * Gemini App list. Returns `null` when every slot (including L2 credits
 * fallback) is unavailable so `waterfall.ts` can build unified diagnostics.
 */
export function resolveUnifiedManualRoute(
  input: WaterfallRouteInput,
  now: number,
  hints: BankedResetHint[],
  tryL2: () => WaterfallRouteDecision | null,
): WaterfallRouteDecision | null {
  return resolveUnifiedManualRouteCore(input, now, hints, tryL2, false) as WaterfallRouteDecision | null
}

export function resolveUnifiedManualChannelRoute(
  input: WaterfallRouteInput,
  now: number,
  hints: BankedResetHint[],
  tryL2: () => WaterfallRouteDecision | null,
): UnifiedChannelRouteDecision | null {
  return resolveUnifiedManualRouteCore(input, now, hints, tryL2, true)
}

function resolveUnifiedManualRouteCore(
  input: WaterfallRouteInput,
  now: number,
  hints: BankedResetHint[],
  tryL2: () => WaterfallRouteDecision | null,
  includeGeminiApp: boolean,
): UnifiedChannelRouteDecision | null {
  const oauthAccounts = input.poolData?.accounts ?? []
  const keys = input.keyPool?.keys ?? []
  const appAccounts = includeGeminiApp ? (input.geminiAppPool?.accounts ?? []) : []
  const skip = new Set(input.avoidAccountIds ?? [])
  const quotaModel = (input.quotaModel ?? '').trim()
  const keyCompatible = isGeminiApiKeyCompatibleModel(input.model, input.keyCatalog)
  const appCompatible = includeGeminiApp && isGeminiAppRouteCompatible(input)

  const oauthMap = new Map(oauthAccounts.map((a) => [a.id, a]))
  const keyMap = new Map(keys.map((k) => [k.id, k]))
  const appMap = new Map(appAccounts.map((a) => [a.id, a]))
  const eligibleOAuths = oauthAccounts.filter((a) => isUnifiedOAuthEligible(input, a, skip, quotaModel, now))
  const isKeyOk = (k: StoredGeminiKey): boolean => keyCompatible && !isKeyAvoided(k, skip) && isGeminiKeyEligible(k, now)
  const isAppOk = (a: GeminiAppAccount): boolean =>
    appCompatible &&
    !isGeminiAppTokenAvoided(a.id, skip) &&
    isGeminiAppAccountEligible(a, {
      now,
      ...(input.geminiAppDriverKinds && input.geminiAppDriverKinds.length > 0
        ? { driverKinds: input.geminiAppDriverKinds }
        : {}),
    })

  const pinned = resolvePinnedUnifiedSlot(input, now, hints, oauthAccounts, eligibleOAuths, keyMap, isKeyOk, isAppOk, includeGeminiApp)
  if (pinned) return pinned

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
    const firstApp = appAccounts.find(isAppOk)
    if (firstApp) {
      return { kind: 'selected', tier: 'gemini_app', appAccount: firstApp, fallback: oauthAccounts.length > 0 || keys.length > 0, bankedResetHints: hints }
    }
    return null
  }

  const order = resolveUnifiedCredentialOrder(
    oauthAccounts.map((a) => a.id),
    keys.map((k) => k.id),
    input.cfg.credentialOrder,
    appAccounts.map((a) => a.id),
  )
  let sawAhead = false
  for (const ref of order) {
    if (ref.kind === 'oauth') {
      sawAhead = true
      const acc = oauthMap.get(ref.id)
      if (acc && isUnifiedOAuthEligible(input, acc, skip, quotaModel, now)) {
        return { kind: 'selected', tier: 'pool_free', account: acc, fallback: false, bankedResetHints: hints }
      }
      continue
    }
    if (ref.kind === 'gemini_app') {
      const appAcc = appMap.get(ref.id)
      if (appAcc && isAppOk(appAcc)) {
        return { kind: 'selected', tier: 'gemini_app', appAccount: appAcc, fallback: sawAhead, bankedResetHints: hints }
      }
      if (appCompatible) sawAhead = true
      continue
    }
    const key = keyMap.get(ref.id)
    if (key && isKeyOk(key)) {
      return { kind: 'selected', tier: 'gemini_api_key', key, fallback: sawAhead, bankedResetHints: hints }
    }
    if (keyCompatible) sawAhead = true
  }

  return tryL2()
}
