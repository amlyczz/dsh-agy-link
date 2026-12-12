// Pure account-selection policy for the multi-account pool: eligibility
// predicates, quota-bench detection, reset bookkeeping and the "use it or
// lose it" rotation order.
//
// Nothing here touches disk or reads the wall clock: every function takes its
// inputs explicitly (account, family, now, pool) so the scheduling rules stay
// side-effect-free and can be unit-tested in isolation. AccountPoolManager
// keeps thin delegating methods with the original signatures, so callers are
// unchanged.
import { accountHasFamilyAccess } from '../../common/account-models.ts'
import {
  accountHasArgon,
  argonSharesGoogleGroup,
  baseModelSlug,
  effectiveFamilyCooldown,
  effectiveFamilyQuota,
  resolveFamilyPinnedId,
  type FamilyQuotaInfo,
  type ManagedAccount,
  type ModelFamily,
} from '../../common/pool-types.ts'
import {
  isAccountCriticalAuth,
  isQuotaBenched,
  LOW_QUOTA_5H,
  LOW_QUOTA_WEEKLY,
} from '../../common/quota-bench.ts'
import type { PoolSelectionPolicy } from '../../common/routing-types.ts'
import { computeQuotaPacing, FIVE_HOUR_WINDOW_MS, WEEKLY_WINDOW_MS } from '../../common/quota-pacing.ts'

export { isQuotaBenched, LOW_QUOTA_5H, LOW_QUOTA_WEEKLY, resolveFamilyPinnedId }

/** Why a pool account cannot serve a family right now (diagnostics only). */
export type AccountIneligibilityReason = 'disabled' | 'auth' | 'cooldown' | 'quota' | 'unsupported' | 'model-unsupported' | 'model-cooldown'

/**
 * The slice of the pool the Argon check needs: whether an account has itself
 * reported a dedicated quota group for a family. Passed explicitly instead of
 * reaching for `this`.
 */
export interface DedicatedGroupSource {
  hasDedicatedGroup?: (id: string, family: ModelFamily) => boolean
  isModelSupported?: (acc: ManagedAccount, model: string) => boolean
  catalogForAccount?: (id: string) => { source?: string; models?: readonly { id: string }[] } | undefined
  /** Whether proactive low-quota benching (5h <= 10% / weekly <= 5%) is active (default: true). */
  isLowQuotaCooldownEnabled?: () => boolean
}

function resolveLowQuotaCooldown(pool?: DedicatedGroupSource | null, override?: boolean): boolean {
  return override ?? pool?.isLowQuotaCooldownEnabled?.() ?? true
}

/**
 * Why this account cannot serve `family` right now, or null when it can.
 *
 * Exists so callers can report the ACTUAL blocker: quota rotation used to be
 * folded into "in cooldown", which pointed users at `/agy clear-cooldown` for
 * a state that command did not touch.
 */
export function explainIneligibility(
  acc: ManagedAccount,
  family: ModelFamily,
  now: number,
  pool?: DedicatedGroupSource | null,
  model?: string,
  lowQuotaCooldown?: boolean,
): AccountIneligibilityReason | null {
  if (!acc.enabled) return 'disabled'
  if (isAccountCriticalAuth(acc)) return 'auth'
  if (family === 'argon' && !accountHasArgon(acc, pool, pool?.catalogForAccount?.(acc.id))) return 'unsupported'
  // "This model is not in the account's catalog" is NOT the same diagnosis as
  // "the account has no access to this family / plan" (issues #120, #122).
  if (model && pool?.isModelSupported && !pool.isModelSupported(acc, model)) {
    return 'model-unsupported'
  }
  if ((!model || !pool?.isModelSupported) && (family === 'anthropic' || family === 'openai')) {
    const cat = pool?.catalogForAccount?.(acc.id)
    const discovered = cat?.source === 'discovered' && Array.isArray(cat.models) && cat.models.length > 0 ? cat.models : undefined
    if ((discovered !== undefined || acc.quotas?.google !== undefined) && !accountHasFamilyAccess(acc, family, discovered, now)) {
      return 'unsupported'
    }
  }
  const cd = effectiveFamilyCooldown(acc, family)
  if (cd && cd.cooldownUntil > now) return 'cooldown'
  // A model-scoped cooldown (e.g. the image model's own 429) removes the
  // account only for THAT model — other models in the family stay usable.
  if (model) {
    const mcd = acc.modelCooldowns?.[baseModelSlug(model)]
    if (mcd && mcd.cooldownUntil > now) return 'model-cooldown'
  }
  if (isQuotaBenched(acc, family, now, model, resolveLowQuotaCooldown(pool, lowQuotaCooldown))) return 'quota'
  return null
}

/**
 * Find the pinned candidate in `candidates` for `family`, honouring the
 * shared-group `google` <-> `argon` peer pointer when `family`'s own pointer
 * is absent or points elsewhere.
 */
export function findPinnedCandidate(
  candidates: readonly ManagedAccount[],
  activeAccountIds: Partial<Record<ModelFamily, string>> | undefined,
  family: ModelFamily,
  followAnchorId?: string,
): ManagedAccount | undefined {
  const directId = activeAccountIds?.[family]
  if (directId) {
    const direct = candidates.find((a) => a.id === directId)
    if (direct) return direct
  }
  const peerFam = family === 'argon' ? 'google' : family === 'google' ? 'argon' : undefined
  const peerId = peerFam ? activeAccountIds?.[peerFam] : undefined
  if (peerId) {
    const peer = candidates.find((a) => a.id === peerId)
    if (peer && argonSharesGoogleGroup(peer)) return peer
  }
  if (followAnchorId && family !== 'google') {
    const anchor = candidates.find((a) => a.id === followAnchorId)
    if (anchor) return anchor
  }
  return undefined
}

/**
 * Pick an eligible account WITHOUT mutating any active pointer.
 *
 * Used by cross-model requests (image generation): rotating a model-scoped
 * bucket must never steal the family's sticky account from a chat turn.
 */
export function pickEligibleAccount(
  accounts: readonly ManagedAccount[],
  pool: DedicatedGroupSource | null | undefined,
  input: {
    family: ModelFamily
    model?: string
    quotaModel?: string
    avoid?: readonly string[]
    activeId?: string
    now: number
    authStrikes?: ReadonlyMap<string, number>
    policy?: PoolSelectionPolicy
    lowQuotaCooldown?: boolean
  },
): ManagedAccount | null {
  const skip = new Set(input.avoid ?? [])
  const lqCooldown = resolveLowQuotaCooldown(pool, input.lowQuotaCooldown)
  const candidates = accounts.filter(
    (acc) =>
      !skip.has(acc.id) &&
      explainIneligibility(acc, input.family, input.now, pool, input.model, lqCooldown) === null &&
      (input.quotaModel === undefined || input.quotaModel === '' ||
        isModelQuotaClear(acc, input.family, input.quotaModel, input.now, lqCooldown)),
  )
  if (candidates.length === 0) return null
  const active = candidates.find((acc) => acc.id === input.activeId)
  return active ?? orderCandidates(accounts, candidates, input.family, input.activeId, input.now, input.authStrikes, input.policy)[0] ?? null
}

/**
 * True when a specific MODEL's quota bucket still has room on this account.
 *
 * Used for cross-model eligibility: an image request must pick an account whose
 * IMAGE bucket is healthy even though the driving chat model lives in the same
 * `google` family. Family-level checks alone cannot see that.
 */
export function isModelQuotaClear(
  acc: ManagedAccount,
  family: ModelFamily,
  model: string,
  now: number,
  lowQuotaCooldown = true,
): boolean {
  if (model.trim() === '') return true
  const mcd = acc.modelCooldowns?.[baseModelSlug(model)]
  if (mcd && mcd.cooldownUntil > now) return false
  return !isQuotaBenched(acc, family, now, model, lowQuotaCooldown)
}

/**
 * Check whether an account is eligible to serve requests for the given family.
 */
export function isAccountEligible(
  acc: ManagedAccount,
  family: ModelFamily,
  now: number,
  pool?: DedicatedGroupSource | null,
  model?: string,
  lowQuotaCooldown?: boolean,
): boolean {
  return explainIneligibility(acc, family, now, pool, model, lowQuotaCooldown) === null
}

/** Reset timestamps within 5m belong to the same reset cohort (avoids 1-60s clock jitter). */
const RESET_COHORT_TOLERANCE_MS = 5 * 60_000

/**
 * Next moment this account's quota state refreshes for one family: the
 * sooner of the 5h window reset and the weekly cap reset. NaN when unknown.
 */
export function nextQuotaResetAt(acc: ManagedAccount, family: ModelFamily): number {
  const q = effectiveFamilyQuota(acc, family)
  const stamps = [q?.resetTime, q?.weeklyResetTime]
    .filter((v): v is string => typeof v === 'string' && v !== '')
    .map((v) => Date.parse(v))
    .filter((t) => !Number.isNaN(t))
  return stamps.length === 0 ? Number.NaN : Math.min(...stamps)
}

/** Cyclic distance from `fromId` (0 = itself), so ties keep pool order. */
export function cyclicDistance(
  accounts: readonly ManagedAccount[],
  fromId: string | undefined,
  id: string,
): number {
  const total = accounts.length
  const idx = accounts.findIndex((a) => a.id === id)
  if (idx === -1) return Number.MAX_SAFE_INTEGER
  if (fromId === undefined) return idx
  const start = accounts.findIndex((a) => a.id === fromId)
  if (start === -1) return idx
  return (idx - start + total) % total
}

function candidateSurplusScore(q: FamilyQuotaInfo | undefined, now: number): number | null {
  if (!q) return null
  const scores: number[] = []
  if (typeof q.weeklyFraction === 'number') {
    scores.push(computeQuotaPacing(q.weeklyFraction, q.weeklyResetTime, WEEKLY_WINDOW_MS, now).surplus)
  }
  if (typeof q.remainingFraction === 'number') {
    scores.push(computeQuotaPacing(q.remainingFraction, q.resetTime, FIVE_HOUR_WINDOW_MS, now).surplus)
  }
  return scores.length > 0 ? Math.min(...scores) : null
}

/**
 * "Use it or lose it" rotation order with cohort burn-rate surplus tie-breaking.
 * Priority 1: Weekly quota expiring soonest (>5m difference).
 * Priority 2: 5-hour quota expiring soonest (>5m difference).
 * Priority 3: Within the same reset cohort, fewest consecutive failures, then
 *             highest quota pacing surplus (>5% difference).
 * Priority 4: Cyclic distance from `fromId` (or pool order).
 */
export function orderByExpiry(
  accounts: readonly ManagedAccount[],
  candidates: readonly ManagedAccount[],
  family: ModelFamily,
  fromId: string | undefined,
  now: number,
  authStrikes?: ReadonlyMap<string, number>,
): ManagedAccount[] {
  return candidates
    .map((acc, index) => {
      const q = effectiveFamilyQuota(acc, family)
      const weeklyMs = q?.weeklyResetTime ? Date.parse(q.weeklyResetTime) : Number.NaN
      const fiveHourMs = q?.resetTime ? Date.parse(q.resetTime) : Number.NaN
      const weeklyRemaining = !Number.isNaN(weeklyMs) && weeklyMs > now ? weeklyMs - now : Number.POSITIVE_INFINITY
      const fiveHourRemaining = !Number.isNaN(fiveHourMs) && fiveHourMs > now ? fiveHourMs - now : Number.POSITIVE_INFINITY
      const surplus = candidateSurplusScore(q, now)
      return {
        acc,
        index,
        // Quantized bucket keys guarantee strict weak ordering (transitivity).
        weeklyBucket: Number.isFinite(weeklyRemaining) ? Math.round(weeklyRemaining / RESET_COHORT_TOLERANCE_MS) : Number.POSITIVE_INFINITY,
        fiveHourBucket: Number.isFinite(fiveHourRemaining) ? Math.round(fiveHourRemaining / RESET_COHORT_TOLERANCE_MS) : Number.POSITIVE_INFINITY,
        failures: (effectiveFamilyCooldown(acc, family)?.consecutiveFailures ?? 0) + (authStrikes?.get(acc.id) ?? 0),
        surplusBucket: surplus !== null ? Math.round(surplus * 20) : null,
      }
    })
    .sort((a, b) => {
      // Priority 1: Weekly quota reset cohort (earliest 5m bucket wins)
      if (a.weeklyBucket !== b.weeklyBucket) {
        return a.weeklyBucket - b.weeklyBucket
      }

      // Priority 2: 5-hour quota reset cohort (earliest 5m bucket wins)
      if (a.fiveHourBucket !== b.fiveHourBucket) {
        return a.fiveHourBucket - b.fiveHourBucket
      }

      // Priority 3: Same reset cohort -> prefer healthier account & higher burn-rate surplus
      if (a.failures !== b.failures) {
        return a.failures - b.failures
      }
      if (a.surplusBucket !== null && b.surplusBucket !== null && a.surplusBucket !== b.surplusBucket) {
        return b.surplusBucket - a.surplusBucket
      }

      // Priority 4: Fallback to cyclic distance / pool order
      const da = cyclicDistance(accounts, fromId, a.acc.id)
      const db = cyclicDistance(accounts, fromId, b.acc.id)
      return da !== db ? da - db : a.index - b.index
    })
    .map((e) => e.acc)
}

/**
 * Order eligible candidates according to the active pool selection policy:
 * - `'expiry_first'`: nearest reset cohort / health / pacing surplus (default).
 * - `'manual_order'`: strict cyclic pool list order starting from `fromId`
 *   (or `#1` first when `fromId` is absent).
 */
export function orderCandidates(
  accounts: readonly ManagedAccount[],
  candidates: readonly ManagedAccount[],
  family: ModelFamily,
  fromId: string | undefined,
  now: number,
  authStrikes?: ReadonlyMap<string, number>,
  policy: PoolSelectionPolicy = 'expiry_first',
): ManagedAccount[] {
  if (policy === 'manual_order') {
    const indexMap = new Map(accounts.map((a, i) => [a.id, i]))
    return [...candidates].sort((a, b) => {
      const da = cyclicDistance(accounts, fromId, a.id)
      const db = cyclicDistance(accounts, fromId, b.id)
      if (da !== db) return da - db
      return (indexMap.get(a.id) ?? 0) - (indexMap.get(b.id) ?? 0)
    })
  }
  return orderByExpiry(accounts, candidates, family, fromId, now, authStrikes)
}

/**
 * Resolve the pool's current Google anchor account ID so unpinned secondary
 * families (e.g. Claude / GPT-OSS) stay on the account the user is already
 * using whenever it is eligible, instead of jumping to another account.
 */
export function resolveGoogleAnchorAccountId(
  accounts: readonly ManagedAccount[],
  activeAccountIds: Partial<Record<ModelFamily, string>> | undefined,
  lastActiveAccountId: string | undefined,
  pool?: DedicatedGroupSource | null,
  now = Date.now(),
  authStrikes?: ReadonlyMap<string, number>,
  policy: PoolSelectionPolicy = 'expiry_first',
): string | undefined {
  const googleCandidates = accounts.filter((acc) => isAccountEligible(acc, 'google', now, pool))
  if (googleCandidates.length > 0) {
    const pinned = findPinnedCandidate(googleCandidates, activeAccountIds, 'google')
    if (pinned) return pinned.id
    const fromId = resolveFamilyPinnedId(accounts, activeAccountIds, 'google')
    return orderCandidates(accounts, googleCandidates, 'google', fromId, now, authStrikes, policy)[0]?.id
  }
  return activeAccountIds?.google ?? lastActiveAccountId
}

/**
 * Pure, side-effect-free lookup of the active eligible account ID for a given
 * family. Honors a still-eligible family pin (or shared google<->argon peer)
 * first, then follows the active Google anchor for unpinned secondary families
 * before falling back to the first eligible candidate in rotation order.
 */
export function resolveEligibleActiveAccountId(
  accounts: readonly ManagedAccount[],
  activeAccountIds: Partial<Record<ModelFamily, string>> | undefined,
  family: ModelFamily,
  pool?: DedicatedGroupSource | null,
  now = Date.now(),
  model?: string,
  authStrikes?: ReadonlyMap<string, number>,
  policy: PoolSelectionPolicy = 'expiry_first',
  lastActiveAccountId?: string,
): string | undefined {
  const candidates = accounts.filter((acc) => isAccountEligible(acc, family, now, pool, model))
  if (candidates.length === 0) return undefined
  const anchorId = family === 'google'
    ? undefined
    : resolveGoogleAnchorAccountId(accounts, activeAccountIds, lastActiveAccountId, pool, now, authStrikes, policy)
  const pinned = findPinnedCandidate(candidates, activeAccountIds, family, anchorId)
  if (pinned) return pinned.id
  const fromId = resolveFamilyPinnedId(accounts, activeAccountIds, family) ?? anchorId
  return orderCandidates(accounts, candidates, family, fromId, now, authStrikes, policy)[0]?.id
}
