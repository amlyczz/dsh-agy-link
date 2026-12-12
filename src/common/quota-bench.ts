// Pure quota-bench, cooldown, and auth-quarantine predicates shared across
// domain scheduling, host commands, and client UI so every surface derives
// account availability from a single source of truth.
import {
  accountHasArgon,
  argonSharesGoogleGroup,
  effectiveFamilyCooldown,
  effectiveFamilyQuota,
  isTerminalAuthError,
  modelMatches,
  sharedArgonPeerFamily,
  type FamilyQuotaInfo,
  type ManagedAccount,
  type ModelFamily,
} from './pool-types.ts'
import { isAuthoritativeAuthError, looksLikeValidationRequired } from './types.ts'

/** Proactive rotation thresholds: bench accounts at or below these remaining fractions until reset. */
export const LOW_QUOTA_5H = 0.10
export const LOW_QUOTA_WEEKLY = 0.05

let lowQuotaCooldownEnabled = true

/** Toggle proactive low-quota benching (5h <= 10% / weekly <= 5%) without affecting real 429 cooldowns. */
export function setLowQuotaCooldownEnabled(enabled: boolean): void {
  lowQuotaCooldownEnabled = enabled === true
}

/** True when proactive low-quota benching is active (default: true). */
export function isLowQuotaCooldownEnabled(): boolean {
  return lowQuotaCooldownEnabled
}

export type QuotaFamily = 'google' | 'argon' | 'anthropic' | 'openai'

/** Ordered quota families tracked on an account card. */
export const QUOTA_FAMILIES: readonly QuotaFamily[] = [
  'google',
  'argon',
  'anthropic',
  'openai',
]

/** Normalize user/CLI/HTTP model-family aliases onto canonical `ModelFamily` keys. */
export function normalizeModelFamily(raw?: string): ModelFamily | undefined {
  if (!raw) return undefined
  const clean = raw.trim().toLowerCase()
  if (clean === 'google' || clean === 'gemini') return 'google'
  if (clean === 'argon') return 'argon'
  if (clean === 'anthropic' || clean === 'claude') return 'anthropic'
  if (clean === 'openai' || clean === 'gpt' || clean === 'gpt-oss') return 'openai'
  if (clean === 'unknown') return 'unknown'
  return undefined
}

function isWindowBenched(fraction: number | undefined, resetTime: string | undefined, threshold: number, now: number): boolean {
  if (typeof fraction !== 'number' || fraction > threshold) return false
  if (!resetTime) return true
  const resetMs = Date.parse(resetTime)
  return Number.isNaN(resetMs) || resetMs > now
}

/** True when a family's 5-hour quota window is at or below the proactive bench threshold and not yet reset. */
export function is5hQuotaBenched(
  quota: FamilyQuotaInfo | undefined,
  clearedAt: number | undefined,
  now: number,
): boolean {
  if (!lowQuotaCooldownEnabled || !quota) return false
  if (clearedAt !== undefined && (quota.updatedAt ?? 0) <= clearedAt) return false
  return isWindowBenched(quota.remainingFraction, quota.resetTime, LOW_QUOTA_5H, now)
}

/** True when a family's weekly quota window is at or below the proactive bench threshold and not yet reset. */
export function isWeeklyQuotaBenched(
  quota: FamilyQuotaInfo | undefined,
  clearedAt: number | undefined,
  now: number,
): boolean {
  if (!lowQuotaCooldownEnabled || !quota) return false
  if (clearedAt !== undefined && (quota.updatedAt ?? 0) <= clearedAt) return false
  return isWindowBenched(quota.weeklyFraction, quota.weeklyResetTime, LOW_QUOTA_WEEKLY, now)
}

/** Effective quota-bench override timestamp, shared across google <-> argon when folded. */
export function effectiveQuotaGateClearedAt(acc: ManagedAccount, family: ModelFamily): number | undefined {
  const direct = acc.quotaGateClearedAt?.[family]
  const peerFam = sharedArgonPeerFamily(acc, family)
  const peer = peerFam ? acc.quotaGateClearedAt?.[peerFam] : undefined
  if (direct === undefined) return peer
  if (peer === undefined) return direct
  return Math.max(direct, peer)
}

/**
 * True when a family's cached quota snapshot benches the account.
 *
 * A user-visible `clearCooldown(..., includeQuotaBench = true)` records the
 * `updatedAt` of the snapshot it overrode; the gate stays off only while the
 * cached row is no newer than that stamp, so a fresh poll always re-arms it.
 */
export function isQuotaBenched(acc: ManagedAccount, family: ModelFamily, now: number, model?: string): boolean {
  if (!lowQuotaCooldownEnabled) return false
  const quota = effectiveFamilyQuota(acc, family)
  if (!quota) return false
  const clearedAt = effectiveQuotaGateClearedAt(acc, family)
  if (is5hQuotaBenched(quota, clearedAt, now) || isWeeklyQuotaBenched(quota, clearedAt, now)) return true
  if (!model || model.trim() === '' || !Array.isArray(quota.models)) return false
  if (clearedAt !== undefined && (quota.updatedAt ?? 0) <= clearedAt) return false
  const matched = quota.models.filter((m) => modelMatches(model, m.modelId))
  if (matched.length === 0) return false
  return matched.every((m) => isWindowBenched(m.remainingFraction, m.resetTime ?? quota.resetTime ?? quota.weeklyResetTime, LOW_QUOTA_WEEKLY, now))
}

/** True when any family on the account has an active local 429 cooldown timer. */
export function accountHasActiveCooldown(acc: ManagedAccount, now: number): boolean {
  return Object.values(acc.cooldowns ?? {}).some((cd) => Boolean(cd && cd.cooldownUntil > now))
}

/**
 * True when any family reported on the account is benched by its quota snapshot.
 *
 * Each family is judged on its OWN row only. An account with no `argon` row is
 * not Argon-benched (unknown ≠ drained) — a drained Gemini pool must never
 * bench Argon, because the two are separate quota books.
 */
export function accountHasQuotaBench(acc: ManagedAccount, now: number): boolean {
  return QUOTA_FAMILIES.some((fam) => isQuotaBenched(acc, fam, now))
}

/** True when a family has an active local 429 cooldown timer on this account. */
export function isFamilyInCooldown(acc: ManagedAccount, family: ModelFamily, now: number): boolean {
  const cd = effectiveFamilyCooldown(acc, family)
  return Boolean(cd && cd.cooldownUntil > now)
}

/**
 * Single source of truth for whether one model family on an account is
 * currently cooling (either via an active 429 cooldown timer or proactive
 * low-quota benching).
 */
export function isFamilyCooling(acc: ManagedAccount, family: ModelFamily, now: number): boolean {
  return isFamilyInCooldown(acc, family, now) || isQuotaBenched(acc, family, now)
}

/** Known quota families explicitly tracked on this account. */
export function accountKnownFamilies(acc: ManagedAccount): QuotaFamily[] {
  return QUOTA_FAMILIES.filter((fam) => {
    if (fam === 'argon') {
      // A bare `cooldowns.argon` entry is NOT evidence that the account has an
      // Argon book: Argon is gone from the current lineup, so the only way such
      // an entry can appear now is a retired model/role model that the account
      // can never serve again (reported 2026-12-04: a Free-tier card rendered a
      // phantom "Argon · — · 冷却中" row). Treat a family the account cannot
      // serve as unknown instead of cooling.
      return !argonSharesGoogleGroup(acc) && accountHasArgon(acc)
    }
    return acc.quotas?.[fam] !== undefined || acc.cooldowns?.[fam] !== undefined
  })
}

/** Families on this account that are currently cooling. */
export function accountCoolingFamilies(acc: ManagedAccount, now: number): QuotaFamily[] {
  return accountKnownFamilies(acc).filter((fam) => isFamilyCooling(acc, fam, now))
}

/**
 * True only when every known family on the account is cooling (drives the
 * account-level amber indicator dot without punishing healthy families).
 */
export function isAccountFullyCooling(acc: ManagedAccount, now: number): boolean {
  const known = accountKnownFamilies(acc)
  if (known.length === 0) return accountHasActiveCooldown(acc, now)
  return known.every((fam) => isFamilyCooling(acc, fam, now))
}

/**
 * Why an account is barred from running, in the terms the user needs to act on.
 *
 *   `relogin`     — authoritative OAuth state (invalid_grant / revoked…): only a
 *                   real sign-in fixes it.
 *   `validation`  — Google wants a human verification step; re-running OAuth is
 *                   the wrong button.
 *   `tos`         — terminal ToS suspension; only the appeal form helps.
 *   `review`      — flagged by non-authoritative evidence (an agy "not signed
 *                   in" banner, an unprovable identity). Nothing is known to be
 *                   broken: the background re-verification decides. Painting it
 *                   the same red as a dead login is what made the console cry
 *                   wolf (reported 2026-11-23).
 */
export type AccountAuthState = 'healthy' | 'relogin' | 'review' | 'validation' | 'tos'

export function accountAuthState(acc: ManagedAccount): AccountAuthState {
  const reason = acc.quotaUnavailable?.reason
  if (reason === 'tos_violation') return 'tos'
  if (reason === 'validation_required') return 'validation'
  if (acc.authRequired !== true) return 'healthy'
  if (isTerminalAuthError(acc.authError)) return 'tos'
  if (looksLikeValidationRequired(acc.authError)) return 'validation'
  if (isAuthoritativeAuthError(acc.authError ?? '')) return 'relogin'
  return 'review'
}

/**
 * True when the account cannot operate due to auth expiration, web verification
 * (`VALIDATION_REQUIRED`), an unverified flag, or ToS suspension
 * (`TOS_VIOLATION`).
 */
export function isAccountCriticalAuth(acc: ManagedAccount): boolean {
  return accountAuthState(acc) !== 'healthy'
}
