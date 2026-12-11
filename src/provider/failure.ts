// Pure failure classification for one agy attempt.
//
// Single place that turns process outcome + parser evidence + transport signals
// into a stable code/message; keeping it pure makes every branch testable
// without spawning agy.
import { extractHttpsActionUrlFromText } from '../common/action-url.ts'
import {
  Err,
  classifyAgyTerminalBanner,
  ELIGIBILITY_ERROR_HINT,
  extractAgyFailureBanner,
  extractAgyResultErrorBanner,
  HEADLESS_PERMISSION_ERROR_HINT,
  isAuthEgressFailure,
  isGeminiKeyAuthFailure,
  isDeterministicRequestBanner,
  isTransientBurstRateLimit,
  isTransientUpstreamBanner,
  looksLikeAiCreditsLow,
  looksLikeAuthFailure,
  looksLikeContextWindowExceeded,
  looksLikeEligibilityFailure,
  looksLikeHardRateLimit,
  looksLikeHeadlessPermissionDenial,
  looksLikeInvalidGeminiApiKey,
  looksLikePrepaidBalanceEmpty,
  looksLikeTosViolation,
  looksLikeValidationRequired,
  selectAgyFailureBanner,
  stripMcpAuthLines,
} from '../common/types.ts'
import type { RouteTier } from '../common/routing-types.ts'
import type { PluginConfig } from '../common/types.ts'

function brief(s: string): string {
  const flat = s.trim().replace(/\s+/g, ' ')
  return flat.length > 300 ? flat.slice(0, 300) + '...' : flat
}

export interface AttemptFailure {
  kind: 'error' | 'aborted'
  code: string
  message: string
  retryAfterMs?: number
}

export interface FailureContext {
  cfg: PluginConfig
  routeTier?: RouteTier
  outcome: {
    aborted: boolean
    capped: boolean
    timedOut: boolean
    idleGraceTerminated?: boolean
    code: number | null
    stderrTail: string
  }
  parser: {
    stats: {
      sawAuthFailure: boolean
      lastResultError: string | undefined
      garbage: number
    }
  }
  sawAuthFailure: boolean
  consumable: boolean
  transportFailure: boolean
  keyringJitter: boolean
  rawErrText: string
  isRateLimit: boolean
  silentTimeout: boolean
  failureBanner?: string
}

function detailText(c: FailureContext, fallback = ''): string {
  return c.parser.stats.lastResultError ?? (c.outcome.stderrTail !== '' ? brief(c.outcome.stderrTail) : fallback)
}

function withPreservedActionUrl(message: string, rawErrText: string, resultErr: string): string {
  const actionUrl = extractHttpsActionUrlFromText(rawErrText) ?? extractHttpsActionUrlFromText(resultErr)
  if (!actionUrl || message.includes(actionUrl)) return message
  return `${message} (${actionUrl})`
}

function classifyPolicy(c: FailureContext, policyBanner: string | undefined): AttemptFailure | null {
  if (policyBanner === undefined && c.transportFailure) return null
  const resultErr = c.parser.stats.lastResultError ?? ''
  const raw = policyBanner ?? c.rawErrText
  const detail = policyBanner === undefined ? detailText(c, brief(raw)) : brief(raw)
  if (looksLikeTosViolation(raw) || looksLikeTosViolation(resultErr)) {
    // Terminal Google suspension (TOS_VIOLATION): non-rotatable AGY_ERROR stops
    // DSH immediately (preventing an IP-correlated ban sweep across sibling
    // accounts) while finalizeAttempt quarantines ONLY this account.
    return {
      kind: 'error',
      code: Err.AGY_ERROR,
      message: withPreservedActionUrl(
        'Google Antigravity account suspended (TOS_VIOLATION): ' + detail,
        raw,
        resultErr,
      ),
    }
  }
  if (!isAuthEgressFailure(raw) && (looksLikeValidationRequired(raw) || looksLikeValidationRequired(resultErr))) {
    return {
      kind: 'error',
      code: Err.AGY_ERROR,
      message: withPreservedActionUrl(
        'Google Antigravity account requires verification (VALIDATION_REQUIRED): ' + detail,
        raw,
        resultErr,
      ),
    }
  }
  return policyBanner === undefined ? null : { kind: 'error', code: Err.AGY_ERROR, message: detail }
}

function classifyPolicyOrQuota(c: FailureContext, banner: string | undefined): AttemptFailure | null {
  const terminal = banner ? classifyAgyTerminalBanner(banner) : undefined
  const policy = classifyPolicy(c, terminal === 'policy' ? banner : undefined)
  if (policy) return policy
  if (terminal === undefined && banner && isDeterministicRequestBanner(banner)) {
    return { kind: 'error', code: Err.AGY_ERROR, message: banner }
  }
  if (isAuthEgressFailure([banner, c.rawErrText, c.parser.stats.lastResultError].filter(Boolean).join('\n'))) {
    return { kind: 'error', code: Err.NETWORK, message: detailText(c, brief(c.rawErrText)) }
  }
  const authText = stripMcpAuthLines([banner, c.rawErrText, c.parser.stats.lastResultError].filter(Boolean).join('\n'))
  const keyRoute = c.routeTier === 'gemini_api_key'
  const keyFailure = keyRoute && isGeminiKeyAuthFailure(authText)
  const googleAuth = !keyRoute && !looksLikeInvalidGeminiApiKey(authText) &&
    (terminal === 'auth' || c.sawAuthFailure || looksLikeAuthFailure(authText))
  if (keyFailure || (terminal === 'auth' && googleAuth && !c.transportFailure)) {
    return { kind: 'error', code: Err.AUTH, message: brief(banner ?? authText) }
  }
  if (terminal === 'quota' && !isTransientBurstRateLimit(banner))
    return { kind: 'error', code: Err.RATE_LIMIT, message: 'Google Antigravity quota / rate limit reached: ' + brief(banner!) }
  if (googleAuth) {
    return c.transportFailure
      ? {
          kind: 'error',
          code: Err.NETWORK,
          message: 'agy could not validate its Google login over the network (transport failure'
            + (c.keyringJitter ? '; its own log shows keyring auth timing out on the network, not a sign-out' : '') + ')'
            + (c.rawErrText !== '' ? ': ' + brief(c.rawErrText) : ''),
        }
      : { kind: 'error', code: Err.AUTH, message: 'agy is not signed in — run /agy auth (or run agy once in a terminal) to login' }
  }
  if (c.isRateLimit || terminal === 'quota') {
    const bestMsg = detailText(c, 'Rate limit or quota reached')
    const aiCreditsLow = looksLikeAiCreditsLow(c.rawErrText) || looksLikeAiCreditsLow(bestMsg)
    const transientBurst = !aiCreditsLow && isTransientBurstRateLimit(c.rawErrText)
    const hard = !transientBurst && (looksLikeHardRateLimit(c.rawErrText) || aiCreditsLow)
    return {
      kind: 'error',
      code: hard ? Err.RATE_LIMIT : Err.OVERLOADED,
      message: aiCreditsLow
        ? 'Google Antigravity AI credits balance is too low: ' + bestMsg
        : hard
          ? 'Google Antigravity quota / rate limit reached: ' + bestMsg
          : 'Google Antigravity quota / rate limit reached (server capacity overloaded): ' + bestMsg,
    }
  }
  const resultErr = c.parser.stats.lastResultError ?? ''
  if (looksLikeContextWindowExceeded(c.rawErrText) || looksLikeContextWindowExceeded(resultErr)) {
    return {
      kind: 'error',
      code: Err.CONTEXT_WINDOW_EXCEEDED,
      message: 'Google Antigravity context window exceeded: ' + detailText(c, 'Prompt exceeds context window limit'),
    }
  }
  if (!c.transportFailure && (looksLikePrepaidBalanceEmpty(c.rawErrText) || looksLikePrepaidBalanceEmpty(resultErr))) {
    return {
      kind: 'error',
      code: Err.QUOTA,
      message: 'Google AI prepaid / credit balance exhausted: ' + detailText(c, brief(c.rawErrText)),
    }
  }
  if (!c.transportFailure && (looksLikeEligibilityFailure(c.rawErrText) || looksLikeEligibilityFailure(resultErr))) {
    const detail = detailText(c)
    return {
      kind: 'error',
      code: Err.ELIGIBILITY,
      message: ELIGIBILITY_ERROR_HINT + (detail !== '' ? ' (' + detail + ')' : ''),
    }
  }
  if (looksLikeHeadlessPermissionDenial(c.rawErrText) || looksLikeHeadlessPermissionDenial(resultErr)) {
    const detail = detailText(c)
    return {
      kind: 'error',
      code: Err.AGY_ERROR,
      message: HEADLESS_PERMISSION_ERROR_HINT + (detail !== '' ? ' (' + detail + ')' : ''),
    }
  }
  return null
}

function classifyExitOrFallback(c: FailureContext, banner: string | undefined): AttemptFailure {
  if (c.outcome.code !== 0) {
    // `detailText` only looks at the parsed result / stderr. The ACP path's own
    // exception (e.g. "ACP prompt returned an empty turn: ...") lives in
    // rawErrText, and dropping it turned every such failure into the useless
    // "agy exited with code 1". Fall back to it when nothing else is present.
    const detail = detailText(c, brief(c.rawErrText))
    if (c.transportFailure) {
      return {
        kind: 'error',
        code: Err.NETWORK,
        message: 'agy hit a network error while talking to Google — the automatic retry usually succeeds. ' + (detail !== '' ? detail : brief(c.rawErrText)),
      }
    }
    if (banner !== undefined && !isTransientUpstreamBanner(banner)) {
      return { kind: 'error', code: Err.AGY_ERROR, message: brief(banner) }
    }
    return { kind: 'error', code: Err.PROCESS_EXIT, message: 'agy exited with code ' + c.outcome.code + (detail !== '' ? ': ' + detail : '') }
  }
  if (c.transportFailure) {
    return {
      kind: 'error',
      code: Err.NETWORK,
      message: 'agy hit a network error while talking to Google — the automatic retry usually succeeds. ' + brief(c.rawErrText),
    }
  }
  if (c.parser.stats.lastResultError) {
    return { kind: 'error', code: Err.AGY_ERROR, message: 'agy reported an error: ' + c.parser.stats.lastResultError }
  }
  if (banner !== undefined) {
    return isTransientUpstreamBanner(banner)
      ? { kind: 'error', code: Err.PROCESS_EXIT, message: 'agy ended with upstream error banner: ' + brief(banner) }
      : { kind: 'error', code: Err.AGY_ERROR, message: brief(banner) }
  }
  return { kind: 'error', code: Err.INVALID_OUTPUT, message: 'agy produced no result event (' + c.parser.stats.garbage + ' unparseable lines)' }
}

export function classifyFailure(c: FailureContext): AttemptFailure | null {
  // Caller abort, the turn cap and idle timeout outrank any dangling banner.
  // Account/policy banners are otherwise classified before transport retries.
  if (c.outcome.aborted) {
    return { kind: 'aborted', code: 'ABORTED', message: 'agy run aborted by caller' }
  }
  if (c.outcome.capped) {
    return {
      kind: 'error',
      code: Err.TIMEOUT,
      message: 'agy turn exceeded maxTurnMinutes (' + c.cfg.maxTurnMinutes + ' min) — the agy process tree was terminated. Re-send to continue. 本轮超过 maxTurnMinutes 上限，已终止 agy 进程树',
    }
  }
  if (c.outcome.timedOut) {
    return {
      kind: 'error',
      code: Err.TIMEOUT,
      message: 'agy run was idle for ' + c.cfg.timeoutMs + 'ms without output'
        + (c.silentTimeout
          ? ' — agy never emitted a single event; it is likely unable to reach Google (check proxy/network). 无法连接 Google，请检查代理或网络配置'
          : ''),
    }
  }
  if ((c.outcome.idleGraceTerminated && c.failureBanner === undefined) || c.consumable) {
    return null
  }
  const banner = selectAgyFailureBanner([
    c.failureBanner, extractAgyResultErrorBanner(c.parser.stats.lastResultError), extractAgyFailureBanner(c.rawErrText),
  ])
  return classifyPolicyOrQuota(c, banner) ?? classifyExitOrFallback(c, banner)
}
