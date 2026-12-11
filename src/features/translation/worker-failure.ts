import type { ManagedAccount, ModelFamily } from '../../common/pool-types.ts'
import {
  Err,
  classifyAgyTerminalBanner,
  findAccountAuthLine,
  isAuthEgressFailure,
  isAuthoritativeAuthError,
  isDeterministicRequestBanner,
  isTransientUpstreamBanner,
  looksLikeTosViolation,
  isTransientBurstRateLimit,
  looksLikeAuthFailure,
  looksLikeAuthVerificationJitter,
  looksLikeEligibilityFailure,
  looksLikeHardRateLimit,
  looksLikeInvalidGeminiApiKey,
  isModelScopedQuotaFailure,
  looksLikeNetworkError,
  looksLikeRateLimit,
  looksLikeValidationRequired,
  parseResetDurationMs,
  stripMcpAuthLines,
} from '../../common/types.ts'
import { parseModelNotRecognized } from '../../provider/effort-policy.ts'
import type { TranslationRunnerResult } from './types.ts'
import type { AccountPoolManager } from '../../host/pool.ts'

export type TranslationAccountPool = AccountPoolManager

export function settleTranslationWorkerFailure(
  errText: string,
  pool: TranslationAccountPool | undefined,
  account: ManagedAccount | undefined,
  family: ModelFamily,
  resolvedModel: string,
  wasResultEnvelope: boolean,
  durationMs: number,
  sawAuthFailure: boolean,
  now: number,
  banner?: string,
): TranslationRunnerResult {
  const accountPatch = account ? { accountId: account.id } : {}
  const terminal = banner ? classifyAgyTerminalBanner(banner) : undefined
  const evidence = banner && !errText.includes(banner) ? [banner, errText].filter(Boolean).join('\n') : errText
  if (looksLikeTosViolation(evidence)) {
    if (account) pool?.markAuthRequired(account.id, evidence)
    return { ok: false, text: '', code: Err.AGY_ERROR, error: evidence, ...accountPatch, durationMs }
  }
  if (isAuthEgressFailure(evidence)) return { ok: false, text: '', code: Err.NETWORK, error: evidence, ...accountPatch, durationMs }
  const authText = stripMcpAuthLines(evidence)
  const validationLine = findAccountAuthLine(authText, looksLikeValidationRequired)
  if (validationLine) {
    if (account) pool?.markAuthRequired(account.id, validationLine)
    return { ok: false, text: '', code: Err.AGY_ERROR, error: authText, ...accountPatch, durationMs }
  }
  if (terminal === 'policy' || (terminal === undefined && banner && isDeterministicRequestBanner(banner))) {
    return { ok: false, text: '', code: Err.AGY_ERROR, error: banner!, ...accountPatch, durationMs }
  }
  const authFailure = !looksLikeInvalidGeminiApiKey(authText) &&
    (terminal === 'auth' || sawAuthFailure || looksLikeAuthFailure(authText))
  const settleAuth = (): TranslationRunnerResult => {
    if (account && pool) {
      const authoritativeLine = findAccountAuthLine(authText, isAuthoritativeAuthError)
      if (authoritativeLine) pool.markAuthRequired(account.id, authoritativeLine)
      else pool.noteAuthFailure(account.id, authText)
      if (pool.getActiveAccountId(family) === account.id) pool.advanceAccount(account.id, family, resolvedModel)
    }
    return { ok: false, text: '', code: Err.AUTH, error: banner ?? authText, ...accountPatch, durationMs }
  }
  if (terminal === 'auth' && authFailure) return settleAuth()
  if ((terminal === 'quota' || looksLikeHardRateLimit(errText)) && !isTransientBurstRateLimit(evidence)) {
    if (account && pool) {
      const resetMs = parseResetDurationMs(evidence)
      const resetIso = resetMs ? new Date(now + resetMs).toISOString() : undefined
      if (isModelScopedQuotaFailure(evidence)) pool.advanceAccount(account.id, family, resolvedModel)
      else pool.recordFailure(account.id, family, evidence, resetIso)
      if (pool.getActiveAccountId(family) === account.id) {
        pool.advanceAccount(account.id, family, resolvedModel)
      }
    }
    return { ok: false, text: '', code: Err.RATE_LIMIT, error: evidence, ...accountPatch, durationMs }
  }
  if (looksLikeRateLimit(errText)) {
    return { ok: false, text: '', code: Err.OVERLOADED, error: errText, ...accountPatch, durationMs }
  }
  if (looksLikeNetworkError(errText) || looksLikeAuthVerificationJitter(errText) || isTransientUpstreamBanner(banner)) {
    return { ok: false, text: '', code: Err.NETWORK, error: evidence, ...accountPatch, durationMs }
  }
  const unrecog = parseModelNotRecognized(errText)
  if (unrecog || looksLikeEligibilityFailure(errText)) {
    if (account && pool) {
      if (unrecog && typeof (pool as unknown as { markModelUnsupported?: (id: string, m: string) => void }).markModelUnsupported === 'function') {
        ;(pool as unknown as { markModelUnsupported: (id: string, m: string) => void }).markModelUnsupported(account.id, unrecog)
      }
      pool.advanceAccount(account.id, family, resolvedModel)
    }
    return { ok: false, text: '', code: Err.ELIGIBILITY, error: errText, ...accountPatch, durationMs }
  }
  if (authFailure) return settleAuth()
  return {
    ok: false,
    text: '',
    code: wasResultEnvelope ? Err.AGY_ERROR : Err.PROCESS_EXIT,
    error: errText || 'translation worker failed',
    ...accountPatch,
    durationMs,
  }
}
