// Auth-reverify backoff constants and terminal/validation error predicates for
// the account pool. Extracted from pool-types.ts to stay cleanly inside the
// 600-line module budget with zero cyclic imports.
//
// The two refusal predicates are thin POLICY aliases over the shared patterns
// (`common/upstream-refusal.ts`): the pool asks "is this terminal / does this
// need the human", it does not own the regex.
import { isTosRefusalText, isValidationRequiredText } from './upstream-refusal.ts'

/** How many independent non-authoritative auth failures trigger sticky quarantine. */
export const AUTH_CONFIRM_STRIKES = 2

/** Default delay before a flagged account becomes eligible for background re-verification. */
export const AUTH_REVERIFY_DELAY_MS = 10 * 60_000

/** First re-verification delay for a fresh auth flag (heals transient mis-classifications fast). */
export const AUTH_FAST_REVERIFY_MS = 2 * 60_000

/** Upper bound of exponential re-verification backoff. */
export const AUTH_REVERIFY_MAX_MS = 30 * 60_000

/** Exponential re-verification back-off: 2m, 4m, 8m, 16m, then 30m. */
export function authReverifyDelayMs(attempts: number): number {
  const n = Number.isFinite(attempts) ? Math.max(0, Math.floor(attempts)) : 0
  return Math.min(AUTH_FAST_REVERIFY_MS * 2 ** Math.min(n, 4), AUTH_REVERIFY_MAX_MS)
}

/** A terminal account ban (Google TOS_VIOLATION) is not a transient auth error. */
export function isTerminalAuthError(message?: string): boolean {
  return isTosRefusalText(message)
}

/** Account requires Google web verification (`VALIDATION_REQUIRED`), not background OAuth refresh. */
export function isValidationRequiredAuthError(message?: string): boolean {
  return isValidationRequiredText(message)
}

export interface AuthReverifyAccountLike {
  enabled: boolean
  authRequired?: boolean
  authError?: string
  authMarkedAt?: number
  quotaUnavailable?: { reason?: string }
}

/**
 * True when a flagged account is eligible for a background re-verification probe.
 * Terminal TOS bans and VALIDATION_REQUIRED human verification challenges are
 * excluded because their OAuth refresh token still works and background probes
 * must never lift them.
 */
export function needsAuthReverify(
  account: AuthReverifyAccountLike,
  now = Date.now(),
  delayMs = AUTH_REVERIFY_DELAY_MS,
): boolean {
  if (!account.enabled) return false
  if (!account.authRequired) return false
  if (isTerminalAuthError(account.authError) || isValidationRequiredAuthError(account.authError)) return false
  const unavail = account.quotaUnavailable?.reason
  if (unavail === 'tos_violation' || unavail === 'validation_required') return false
  if (typeof account.authMarkedAt !== 'number') return true
  return now - account.authMarkedAt > delayMs
}
