// How a finished agy run settles the account pool. One classification shared by
// the one-shot runner (src/host/oneshot.ts) and external credential leases
// (src/host/external-lease.ts), so a run reported by an external process moves
// the pool exactly the way the same failure inside this plugin would.
import {
  classifyAgyTerminalBanner,
  extractAgyFailureBanner,
  extractAgyResultErrorBanner,
  extractQuotaErrorModel,
  findAccountAuthLine,
  isAuthEgressFailure,
  isGeminiKeyAuthFailure,
  isAuthoritativeAuthError,
  isDeterministicRequestBanner,
  isHardQuotaResultError,
  isNonConsumableResultError,
  isThirdPartyQuotaError,
  isTransientBurstRateLimit,
  isTransientUpstreamBanner,
  isTransportFailure,
  looksLikeAuthFailure,
  looksLikeEligibilityFailure,
  looksLikeHardRateLimit,
  looksLikeNetworkError,
  isModelScopedQuotaFailure,
  looksLikeTosViolation,
  looksLikeValidationRequired,
  parseResetDurationMs,
  selectAgyFailureBanner,
  stripMcpAuthLines,
  looksLikeInvalidGeminiApiKey,
  looksLikePrepaidBalanceEmpty,
  type PluginConfig,
} from '../common/types.ts'
import { modelFamilyOf, type ManagedAccount, type ModelFamily, type RouteTier } from '../common/pool-types.ts'
import { parseModelNotRecognized } from '../provider/effort-policy.ts'
import type { AccountPoolManager } from './pool.ts'
import type { GeminiKeyPoolManager } from './gemini-key-pool.ts'
import type { SlotUnavailableError } from './credential-slot.ts'

export type SettlementPool = Pick<
  AccountPoolManager,
  'markAuthRequired' | 'recordFailure' | 'advanceAccount' | 'noteAuthFailure'
> & Partial<Pick<AccountPoolManager, 'markModelUnsupported' | 'recordModelFailure'>>

export interface RunFailureFacts {
  /** Every error signal of the run joined: envelope error, last result error, stderr tail, failed response. */
  rawErr: string
  /** The result envelope's response text. */
  resultText: string
  /** The result envelope's ok flag; null when no envelope arrived. */
  resultOk: boolean | null
  resultError?: string
  /** Usable output of the run; '' when it produced none. */
  text: string
  sawAuthFailure?: boolean
  /** Model named by an `--effort` refusal (only when the run passed --effort). */
  effortRefusedModel?: string | null
}

export type RunFailure =
  | { kind: 'tos' | 'validation_required'; error: string }
  | { kind: 'effort'; refusedModel: string }
  | { kind: 'quota'; error: string }
  | { kind: 'model_unsupported'; error: string }
  | { kind: 'eligibility'; error: string }
  | { kind: 'auth'; error: string }
  | { kind: 'transient'; error: string }
  | { kind: 'non_consumable'; error: string }

export const NOT_SIGNED_IN_ERROR = 'agy is not signed in — run /agy auth'

/**
 * Classify a finished run and apply its pool side effects. Returns null when
 * the run is not one of the classified failures (the caller decides between
 * success, an exit-code error and empty output). Account policy and confirmed
 * auth evidence win before any quota or transient recovery.
 */
export function settleRunFailure(
  pool: SettlementPool | undefined,
  account: ManagedAccount | undefined,
  family: ModelFamily,
  model: string | undefined,
  facts: RunFailureFacts,
  routeTier: 'pool_free' | 'pool_credits' = 'pool_free',
): RunFailure | null {
  const { resultText, resultOk, resultError, text } = facts
  const trailingBanner = selectAgyFailureBanner([
    extractAgyFailureBanner(resultText), extractAgyFailureBanner(text), extractAgyResultErrorBanner(resultError),
    extractAgyFailureBanner(facts.rawErr),
  ])
  const terminal = trailingBanner ? classifyAgyTerminalBanner(trailingBanner) : undefined
  const rawErr = [...new Set([facts.rawErr, resultError, trailingBanner])].filter(Boolean).join('\n')
  const tos = looksLikeTosViolation(rawErr) || looksLikeTosViolation(resultText)
  if (tos) {
    const refusalText = [...new Set([rawErr, resultText].filter(looksLikeTosViolation))].join(' ')
    if (account) pool?.markAuthRequired(account.id, refusalText)
    return { kind: 'tos', error: refusalText }
  }
  const nonConsumable = isNonConsumableResultError(resultOk !== false, resultError, resultText) || trailingBanner !== undefined
  if (resultOk !== false && text !== '' && !nonConsumable) return null
  if (isAuthEgressFailure(rawErr)) return { kind: 'transient', error: rawErr }

  const authText = stripMcpAuthLines([rawErr, resultOk === false ? resultText : ''].filter(Boolean).join('\n'))
  const validationLine = findAccountAuthLine(authText, looksLikeValidationRequired)
  if (validationLine) {
    if (account) pool?.markAuthRequired(account.id, validationLine)
    return { kind: 'validation_required', error: authText }
  }
  if (terminal === 'policy') return { kind: 'non_consumable', error: trailingBanner! }
  const authFailure = !looksLikeInvalidGeminiApiKey(authText) &&
    (terminal === 'auth' || facts.sawAuthFailure === true || looksLikeAuthFailure(authText))
  const settleAuth = (): RunFailure => {
    if (pool && account && !looksLikeNetworkError(authText)) {
      const authoritativeLine = findAccountAuthLine(authText, isAuthoritativeAuthError)
      if (authoritativeLine) pool.markAuthRequired(account.id, authoritativeLine)
      else pool.noteAuthFailure(account.id, authText)
      if (routeTier === 'pool_free') pool.advanceAccount(account.id, family, model)
    }
    return { kind: 'auth', error: NOT_SIGNED_IN_ERROR }
  }
  if (terminal === 'auth' && authFailure) return settleAuth()
  if (terminal === undefined && trailingBanner && isDeterministicRequestBanner(trailingBanner)) {
    return { kind: 'non_consumable', error: trailingBanner }
  }

  if (facts.effortRefusedModel !== undefined && facts.effortRefusedModel !== null) return { kind: 'effort', refusedModel: facts.effortRefusedModel }

  const hardQuota =
    isHardQuotaResultError(resultOk !== false, resultError, resultText)
    || ((terminal === 'quota' || looksLikeHardRateLimit(rawErr)) && !isTransientBurstRateLimit(rawErr))
  const modelScopedQuota = isModelScopedQuotaFailure(rawErr)
  if (hardQuota) {
    const errModel = extractQuotaErrorModel(rawErr)
    const modelFam = errModel ? modelFamilyOf(errModel) : undefined
    const targetFam: ModelFamily =
      modelFam && modelFam !== 'unknown'
        ? modelFam
        : isThirdPartyQuotaError(rawErr) && (family === 'google' || family === 'argon')
          ? 'anthropic'
          : family
    const resetMs = parseResetDurationMs(rawErr)
    const resetIso = resetMs && resetMs > 0 ? new Date(Date.now() + resetMs).toISOString() : undefined
    if (pool && account && routeTier === 'pool_free') {
      if (modelScopedQuota) {
        const bucketModel = errModel || model
        if (bucketModel && typeof pool.recordModelFailure === 'function') {
          pool.recordModelFailure(account.id, bucketModel, rawErr || 'model quota exhausted', resetIso)
        }
      } else {
        pool.recordFailure(account.id, targetFam, rawErr || 'quota exhausted', resetIso)
        if (targetFam !== family) pool.advanceAccount(account.id, family, model)
      }
    }
    return { kind: 'quota', error: rawErr || 'Antigravity quota / rate limit reached' }
  }

  if (rawErr !== '' && (text === '' || resultOk === false)) {
    const badModel = parseModelNotRecognized(rawErr)
    if (badModel !== null && pool && account) {
      if (routeTier === 'pool_credits') return { kind: 'model_unsupported', error: rawErr }
      if (typeof pool.markModelUnsupported === 'function') pool.markModelUnsupported(account.id, badModel)
      pool.advanceAccount(account.id, family, model)
      return { kind: 'model_unsupported', error: rawErr }
    }
  }

  if (nonConsumable || text === '' || resultOk === false) {
    if (looksLikeEligibilityFailure(rawErr)) {
      if (pool && account && routeTier === 'pool_free') pool.advanceAccount(account.id, family, model)
      return { kind: 'eligibility', error: rawErr }
    }
    if (authFailure) return settleAuth()
    if (
      isTransportFailure({
        rawErrText: rawErr,
        authFailureText: '',
        stderrTail: rawErr,
        stdoutHead: '',
        runLogText: '',
      })
      || looksLikeNetworkError(rawErr)
    ) {
      return { kind: 'transient', error: rawErr || resultError || resultText || 'network/transport error' }
    }
    if (nonConsumable) {
      const msg = trailingBanner ?? (rawErr || resultText)
      return isTransientUpstreamBanner(msg)
        ? { kind: 'transient', error: msg }
        : { kind: 'non_consumable', error: msg }
    }
  }
  return null
}

/**
 * The slot refused to hand over: quarantine the account, except when only the
 * primary re-assertion failed for an isolated secondary (then just move on).
 */
export function settleSlotUnavailable(
  pool: SettlementPool,
  account: ManagedAccount,
  family: ModelFamily,
  model: string | undefined,
  err: SlotUnavailableError,
): void {
  const isPrimaryAccount = Boolean(account.systemHome) || !account.dir
  if (err.target !== 'primary' || isPrimaryAccount) pool.markAuthRequired(account.id, err.message)
  else pool.advanceAccount(account.id, family, model)
}

export interface OneShotResult {
  ok: boolean
  text: string
  conversationId: string | null
  accountId?: string
  error?: string
  durationMs: number
}

export type SingleOneShotAttemptOutcome =
  | { kind: 'done'; result: OneShotResult }
  | { kind: 'retry'; error: string; durationMs: number }
  | { kind: 'transient-retry'; error: string; durationMs: number }
  | { kind: 'effort-refused'; refusedModel: string; durationMs: number }

export function settleOneShotAttemptFailure(opts: {
  cfg: PluginConfig
  pool?: AccountPoolManager
  geminiKeys?: GeminiKeyPoolManager
  account?: ManagedAccount
  routeTier: RouteTier
  family: ModelFamily
  model?: string
  canRetry: boolean
  conversationId: string | null
  durationMs: number
  rawErr: string
  resultText: string
  resultOk: boolean | null
  resultError?: string
  text: string
  sawAuthFailure: boolean
  effortRefusedModel: string | null
}): SingleOneShotAttemptOutcome | null {
  const { cfg, pool, geminiKeys, account, routeTier, family, model, canRetry, conversationId, durationMs, rawErr, resultText, resultOk, resultError, text, sawAuthFailure, effortRefusedModel } = opts
  const accountTag = account ? { accountId: account.id } : {}
  const facts = {
    rawErr,
    resultText,
    resultOk,
    ...(resultError !== undefined ? { resultError } : {}),
    text,
    sawAuthFailure,
    effortRefusedModel,
  }
  if (routeTier === 'gemini_api_key') {
    const f = settleRunFailure(undefined, undefined, family, model, facts)
    if (f?.kind === 'effort') return { kind: 'effort-refused', refusedModel: f.refusedModel, durationMs }
    const keyEvidence = [rawErr, resultError, resultOk === false ? resultText : ''].filter(Boolean).join('\n')
    const keyAuthBad = (f !== null || resultOk === false || text === '') &&
      f?.kind !== 'tos' && f?.kind !== 'validation_required' && f?.kind !== 'transient' &&
      (f?.kind !== 'non_consumable' || (classifyAgyTerminalBanner(f.error) !== 'policy' &&
        !isDeterministicRequestBanner(f.error) && isGeminiKeyAuthFailure(f.error))) && isGeminiKeyAuthFailure(keyEvidence)
    if (keyAuthBad) {
      const msg = findAccountAuthLine(keyEvidence, isGeminiKeyAuthFailure) ?? 'Gemini API Key is invalid or expired'
      if (geminiKeys && account) geminiKeys.markAuthInvalid(account.id, msg)
      return canRetry
        ? { kind: 'retry', error: msg, durationMs }
        : { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: msg, durationMs } }
    }
    if (!f) return null
    if (f.kind === 'transient') return { kind: 'transient-retry', error: f.error, durationMs }
    if (f.kind === 'quota' && geminiKeys && account) geminiKeys.recordFailure(account.id, f.error)
    const retryable = f.kind === 'quota'
    return retryable && canRetry
      ? { kind: 'retry', error: f.error, durationMs }
      : { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: f.error, durationMs } }
  }

  const f = settleRunFailure(pool, account, family, model, facts, routeTier)
  if (!f) return null
  if (f.kind === 'effort') return { kind: 'effort-refused', refusedModel: f.refusedModel, durationMs }
  if (f.kind === 'transient') return { kind: 'transient-retry', error: f.error, durationMs }
  if (routeTier === 'pool_credits' && pool && account) {
    if (f.kind === 'quota') {
      pool.recordCreditsFailure(account.id, f.error, {
        depleted: looksLikePrepaidBalanceEmpty(rawErr),
        useG1CreditsGlobal: cfg.useG1Credits,
        family,
      })
    } else if (f.kind === 'model_unsupported') {
      const bad = parseModelNotRecognized(rawErr) ?? model ?? ''
      if (bad !== '') pool.markModelUnsupported?.(account.id, bad)
      pool.recordCreditsFailure(account.id, f.error, { advanceOnly: true, useG1CreditsGlobal: cfg.useG1Credits, family })
    } else if (f.kind !== 'tos' && f.kind !== 'validation_required' && f.kind !== 'non_consumable') {
      pool.recordCreditsFailure(account.id, f.error, { advanceOnly: true, useG1CreditsGlobal: cfg.useG1Credits, family })
    }
  }
  const retryable = f.kind !== 'tos' && f.kind !== 'validation_required' && f.kind !== 'non_consumable'
  return retryable && canRetry
    ? { kind: 'retry', error: f.error, durationMs }
    : { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: f.error, durationMs } }
}
