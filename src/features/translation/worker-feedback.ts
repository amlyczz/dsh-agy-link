// Pool/account feedback for warm translation-worker failures. Kept separate so
// the worker class stays within its module budget and the policy matches the
// provider path: TOS/validation/auth quarantine, model-scoped 429 stays scoped,
// eligibility rotates the family pointer only for family-wide failures.
import {
  Err,
  extractQuotaErrorModel,
  isAuthoritativeAuthError,
  isModelScopedQuotaFailure,
  isTransientBurstRateLimit,
  looksLikeAuthFailure,
  looksLikeAuthVerificationJitter,
  looksLikeEligibilityFailure,
  looksLikeHardRateLimit,
  looksLikeNetworkError,
  looksLikeRateLimit,
  looksLikeTosViolation,
  looksLikeValidationRequired,
  parseResetDurationMs,
  shouldMarkAuthRequired,
} from '../../common/types.ts'
import type { ManagedAccount, ModelFamily } from '../../common/pool-types.ts'
import { parseModelNotRecognized } from '../../provider/effort-policy.ts'

/** Structural slice of the account pool used for failure feedback (keeps arch direction clean). */
export interface TranslationFailurePool {
  markAuthRequired(id: string, reason?: string): void
  noteAuthFailure(id: string, reason?: string): boolean
  recordModelFailure(id: string, model: string, reason: string, serverResetTime?: string): void
  recordFailure(id: string, family: ModelFamily, reason: string, serverResetTime?: string): void
  advanceAccount(id: string, family: ModelFamily, model?: string): void
  getActiveAccountId(family: ModelFamily, model?: string): string | undefined
}

export function applyTranslationFailureFeedback(opts: {
  pool: TranslationFailurePool | undefined
  account: ManagedAccount | undefined
  family: ModelFamily
  resolvedModel: string
  errText: string
  sawAuthFailure: boolean
  now: number
}): void {
  const { pool, account, family, resolvedModel, errText, sawAuthFailure, now } = opts
  if (!pool || !account) return
  if (looksLikeTosViolation(errText) || looksLikeValidationRequired(errText)) {
    pool.markAuthRequired(account.id, errText)
    return
  }
  if (looksLikeHardRateLimit(errText) && !isTransientBurstRateLimit(errText)) {
    const resetMs = parseResetDurationMs(errText)
    const resetIso = resetMs ? new Date(now + resetMs).toISOString() : undefined
    if (isModelScopedQuotaFailure(errText)) {
      // Model-scoped 429: cool only that model bucket; never rotate the family pointer.
      pool.recordModelFailure(account.id, extractQuotaErrorModel(errText) ?? resolvedModel, errText, resetIso)
    } else {
      pool.recordFailure(account.id, family, errText, resetIso)
      if (pool.getActiveAccountId(family) === account.id) pool.advanceAccount(account.id, family, resolvedModel)
    }
    return
  }
  if (looksLikeRateLimit(errText)) return
  if (looksLikeNetworkError(errText) || looksLikeAuthVerificationJitter(errText)) return
  const unrecog = parseModelNotRecognized(errText)
  if (unrecog || looksLikeEligibilityFailure(errText)) {
    const withUnsupported = pool as TranslationFailurePool & { markModelUnsupported?: (id: string, m: string) => void }
    if (unrecog && typeof withUnsupported.markModelUnsupported === 'function') {
      withUnsupported.markModelUnsupported(account.id, unrecog)
    }
    pool.advanceAccount(account.id, family, resolvedModel)
    return
  }
  if (sawAuthFailure || looksLikeAuthFailure(errText)) {
    if (isAuthoritativeAuthError(errText)) {
      pool.markAuthRequired(account.id, errText)
      if (pool.getActiveAccountId(family) === account.id) pool.advanceAccount(account.id, family, resolvedModel)
    } else if (shouldMarkAuthRequired(Err.AUTH, errText)) {
      pool.noteAuthFailure(account.id, errText)
      if (pool.getActiveAccountId(family) === account.id) pool.advanceAccount(account.id, family, resolvedModel)
    }
  }
}
