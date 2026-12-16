// How a finished agy run settles the account pool. One classification shared by
// the one-shot runner (src/host/oneshot.ts) and external credential leases
// (src/host/external-lease.ts), so a run reported by an external process moves
// the pool exactly the way the same failure inside this plugin would.
import {
  extractAgyFailureBanner,
  extractQuotaErrorModel,
  isHardQuotaResultError,
  isNonConsumableResultError,
  isThirdPartyQuotaError,
  isTransientBurstRateLimit,
  isTransientUpstreamBanner,
  isTransportFailure,
  looksLikeAuthFailure,
  looksLikeEligibilityFailure,
  looksLikeGatewayAuthError,
  looksLikeHardRateLimit,
  looksLikeNetworkError,
  isModelScopedQuotaFailure,
  looksLikeTosViolation,
  parseResetDurationMs,
  shouldMarkAuthRequired,
  looksLikeInvalidGeminiApiKey,
  looksLikePrepaidBalanceEmpty,
  type PluginConfig,
} from '../common/types.ts'
import type { GatewayPoolLike } from '../common/gateway.ts'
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
  | { kind: 'tos'; error: string }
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
 * success, an exit-code error and empty output). Order matters and mirrors the
 * original inline one-shot checks: TOS, effort refusal, hard quota, model not
 * recognized, then eligibility / auth / other non-consumable failures.
 */
export function settleRunFailure(
  pool: SettlementPool | undefined,
  account: ManagedAccount | undefined,
  family: ModelFamily,
  model: string | undefined,
  facts: RunFailureFacts,
): RunFailure | null {
  const { rawErr, resultText, resultOk, resultError, text } = facts
  if (looksLikeTosViolation(rawErr) || looksLikeTosViolation(resultText)) {
    if (pool && account) pool.markAuthRequired(account.id, rawErr || resultText)
    return { kind: 'tos', error: rawErr || resultText || 'TOS_VIOLATION' }
  }

  if (facts.effortRefusedModel !== undefined && facts.effortRefusedModel !== null) return { kind: 'effort', refusedModel: facts.effortRefusedModel }

  const hardQuota =
    isHardQuotaResultError(resultOk !== false, resultError, resultText)
    || (looksLikeHardRateLimit(rawErr) && !isTransientBurstRateLimit(rawErr))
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
    if (pool && account) {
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
      if (typeof pool.markModelUnsupported === 'function') pool.markModelUnsupported(account.id, badModel)
      pool.advanceAccount(account.id, family, model)
      return { kind: 'model_unsupported', error: rawErr }
    }
  }

  const trailingBanner = extractAgyFailureBanner(resultText) ?? extractAgyFailureBanner(text)
  const nonConsumable = isNonConsumableResultError(resultOk !== false, resultError, resultText) || trailingBanner !== undefined
  if (nonConsumable || text === '') {
    if (looksLikeEligibilityFailure(rawErr)) {
      if (pool && account) pool.advanceAccount(account.id, family, model)
      return { kind: 'eligibility', error: rawErr }
    }
    if (looksLikeAuthFailure(rawErr) || facts.sawAuthFailure === true) {
      if (pool && account && shouldMarkAuthRequired('AUTH', rawErr)) {
        pool.noteAuthFailure(account.id, rawErr)
        pool.advanceAccount(account.id, family, model)
      }
      return { kind: 'auth', error: NOT_SIGNED_IN_ERROR }
    }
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
  gateway?: GatewayPoolLike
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
  const { cfg, pool, geminiKeys, gateway, account, routeTier, family, model, canRetry, conversationId, durationMs, rawErr, resultText, resultOk, resultError, text, sawAuthFailure, effortRefusedModel } = opts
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
  if (routeTier === 'llm_gateway') {
    const f = settleRunFailure(undefined, undefined, family, model, facts)
    if (f?.kind === 'effort') return { kind: 'effort-refused', refusedModel: f.refusedModel, durationMs }
    const gwAuthBad = !looksLikeNetworkError(rawErr) && (
      looksLikeGatewayAuthError(rawErr)
      || sawAuthFailure
      || (resultOk === false && looksLikeGatewayAuthError(resultText))
    )
    if (gwAuthBad) {
      const msg = rawErr || 'LLM Gateway authentication failed'
      gateway?.markAuthInvalid(msg)
      return canRetry
        ? { kind: 'retry', error: msg, durationMs }
        : { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: msg, durationMs } }
    }
    const unrecog = parseModelNotRecognized(rawErr)
    if (unrecog !== null || /model_not_found|no available channel for model/i.test(rawErr)) {
      gateway?.recordModelUnsupported(unrecog ?? model ?? '')
      return canRetry
        ? { kind: 'retry', error: rawErr || 'Model unsupported on gateway', durationMs }
        : { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: rawErr || 'Model unsupported on gateway', durationMs } }
    }
    if (!f) return null
    if (f.kind === 'transient') return { kind: 'transient-retry', error: f.error, durationMs }
    if (f.kind === 'quota' || looksLikePrepaidBalanceEmpty(rawErr)) {
      const resetMs = parseResetDurationMs(rawErr)
      const resetIso = resetMs && resetMs > 0 ? new Date(Date.now() + resetMs).toISOString() : undefined
      gateway?.recordFailure(f.error || rawErr, resetIso)
      return canRetry
        ? { kind: 'retry', error: f.error, durationMs }
        : { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: f.error, durationMs } }
    }
    return { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: f.error, durationMs } }
  }
  if (routeTier === 'gemini_api_key') {
    const f = settleRunFailure(undefined, undefined, family, model, facts)
    if (f?.kind === 'effort') return { kind: 'effort-refused', refusedModel: f.refusedModel, durationMs }
    const keyAuthBad = !looksLikeNetworkError(rawErr) && (
      looksLikeInvalidGeminiApiKey(rawErr)
      || sawAuthFailure
      || (resultOk === false && looksLikeInvalidGeminiApiKey(resultText))
    )
    if (keyAuthBad) {
      const msg = rawErr || 'Gemini API Key is invalid or expired'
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

  const f = settleRunFailure(routeTier === 'pool_free' ? pool : undefined, routeTier === 'pool_free' ? account : undefined, family, model, facts)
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
    } else if (f.kind !== 'tos' && f.kind !== 'non_consumable') {
      pool.recordCreditsFailure(account.id, f.error, { advanceOnly: true, useG1CreditsGlobal: cfg.useG1Credits, family })
    }
  }
  const retryable = f.kind !== 'tos' && f.kind !== 'non_consumable'
  return retryable && canRetry
    ? { kind: 'retry', error: f.error, durationMs }
    : { kind: 'done', result: { ok: false, text: '', conversationId, ...accountTag, error: f.error, durationMs } }
}
