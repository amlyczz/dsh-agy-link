// Rich unavailable-route diagnostic formatter for the 3-tier waterfall.
import { LlmError } from '@deepseek-ai/dsh-llm'
import { Err, type PluginConfig } from '../common/types.ts'
import type { ModelFamily } from '../common/pool-types.ts'
import type { WaterfallRouteDecision } from '../domain/accounts/waterfall.ts'
import type { AccountPoolManager } from '../host/pool.ts'

type UnavailableDecision = Extract<WaterfallRouteDecision, { kind: 'unavailable' }>

function formatBankedHint(decision: UnavailableDecision): string {
  if (decision.bankedResetHints.length === 0) return ''
  const items = decision.bankedResetHints.map((h) => `${h.alias} ×${h.count}`).join(', ')
  return ` Claimable banked quota resets: ${items} (claim in console or via /agy reset-card).`
}

function formatFallbackNotes(
  cfg: PluginConfig,
  model: string,
  decision: UnavailableDecision,
): string {
  const parts: string[] = []
  const emptyCredits = decision.l2Reasons.filter((r) => r === 'credits-empty').length
  const coolingCredits = decision.l2Reasons.filter((r) => r === 'credits-cooldown').length
  if (emptyCredits > 0 || coolingCredits > 0) {
    const sub: string[] = []
    if (emptyCredits > 0) sub.push(`${emptyCredits} AI Credits depleted`)
    if (coolingCredits > 0) sub.push(`${coolingCredits} AI Credits cooling`)
    parts.push(`AI Credits fallback unavailable (${sub.join(', ')})`)
  }
  if (cfg.authMode === 'gateway_fallback' && decision.gatewayBlocked) {
    if (decision.gatewayNotConfigured) {
      parts.push('LLM Gateway is not configured (set AGY_LLM_GATEWAY_URL or configure in settings)')
    } else if (decision.gatewaySkippedIncompatibleModel) {
      parts.push(`LLM Gateway skipped: model "${model}" is not enabled on the gateway`)
    } else if (decision.gatewayAuthInvalid) {
      parts.push('LLM Gateway authentication failed (check AGY_LLM_GATEWAY_API_KEY)')
    } else if (decision.gatewayReason === 'disabled') {
      parts.push('LLM Gateway is disabled')
    } else {
      parts.push('LLM Gateway is currently cooling down')
    }
  }
  if (cfg.authMode === 'pool_fallback') {
    if (decision.l3SkippedIncompatibleModel) {
      parts.push(`Gemini API Key fallback skipped: model "${model}" is not Gemini-compatible (no silent downgrade)`)
    } else if (decision.l3Empty) {
      parts.push('Gemini API Key fallback has no configured keys')
    } else if (decision.l3Blocked) {
      parts.push('All Gemini API Keys are cooling, disabled, or invalid')
    }
  }
  return parts.length > 0 ? ` ${parts.join('. ')}.` : ''
}

export function buildGatewayOnlyUnavailableError(
  model: string,
  decision: UnavailableDecision,
  waitCapMs: number,
): LlmError {
  if (decision.gatewayNotConfigured) {
    return new LlmError(
      'LLM Gateway mode is enabled, but AGY_LLM_GATEWAY_URL is not configured. Export AGY_LLM_GATEWAY_URL (and AGY_LLM_GATEWAY_API_KEY) or configure the gateway in the console.',
      Err.AUTH,
    )
  }
  if (decision.gatewaySkippedIncompatibleModel) {
    return new LlmError(
      `Model "${model}" is not available on the configured LLM Gateway. Add it to AGY_LLM_GATEWAY_MODELS, switch to Gateway + Google Fallback mode, or choose a supported model.`,
      Err.AGY_ERROR,
    )
  }
  if (decision.gatewayAuthInvalid) {
    return new LlmError(
      'LLM Gateway authentication failed (invalid or missing API key). Update AGY_LLM_GATEWAY_API_KEY or configure the gateway key in the console.',
      Err.AUTH,
    )
  }
  if (decision.gatewayReason === 'disabled') {
    return new LlmError(
      'LLM Gateway is disabled. Enable it in the console or switch authMode.',
      Err.AGY_ERROR,
    )
  }
  const countdown = decision.earliestUnblockMs
  const waitStr = countdown !== null && countdown > 0 ? ` (reset in ${Math.ceil(countdown / 1000)}s)` : ''
  const capHint = waitCapMs > 0 && countdown !== null && countdown > waitCapMs
    ? ` The reset is beyond the ${Math.ceil(waitCapMs / 1000)}s wait cap (poolResetWaitMs); raise the cap or clear gateway cooldown in the console.`
    : ''
  return new LlmError(
    `LLM Gateway is currently cooling down${waitStr}. Wait for reset, clear gateway cooldown in the console, or switch to Gateway + Google Fallback mode.${capHint}`,
    Err.AGY_ERROR,
  )
}

export function buildKeyOnlyUnavailableError(
  model: string,
  decision: UnavailableDecision,
  waitCapMs: number,
): LlmError {
  if (decision.l3SkippedIncompatibleModel) {
    return new LlmError(
      `Model "${model}" is not supported in Gemini API Key mode (Gemini Developer API only supports Gemini models — no silent downgrade). Switch to Google Pool or Pool + Key Fallback mode, or choose a Gemini model.`,
      Err.AGY_ERROR,
    )
  }
  if (decision.l3Empty) {
    return new LlmError(
      'Gemini API Key mode is enabled, but GEMINI_API_KEY is not configured. Configure it in the console or run /agy gemini-key add <key>.',
      Err.AUTH,
    )
  }
  const countdown = decision.earliestUnblockMs
  const waitStr = countdown !== null && countdown > 0 ? ` (earliest key reset in ${Math.ceil(countdown / 1000)}s)` : ''
  const capHint = waitCapMs > 0 && countdown !== null && countdown > waitCapMs
    ? ` The reset is beyond the ${Math.ceil(waitCapMs / 1000)}s wait cap (poolResetWaitMs); raise the cap to outlast it.`
    : ''
  if (!decision.resetCanUnblock && (countdown === null || countdown === 0)) {
    return new LlmError(
      'All configured Gemini API Keys are disabled or invalid. Enable/update a key in the console or run /agy gemini-key add <key>.',
      Err.AUTH,
    )
  }
  return new LlmError(
    `All Gemini API Keys are currently cooling down${waitStr}. Add another key, wait for reset, or clear key cooldown in the console.${capHint}`,
    Err.AGY_ERROR,
  )
}

export function buildPoolUnavailableError(
  pool: AccountPoolManager | undefined,
  family: ModelFamily,
  model: string,
  cfg: PluginConfig,
  decision: UnavailableDecision,
): LlmError {
  const allAccounts = pool ? pool.getAccounts() : []
  const accounts = allAccounts.filter((a) => a.enabled)
  const disabled = allAccounts.length - accounts.length
  const reasons = decision.l1Reasons
  const cooling = reasons.filter((r) => r === 'cooldown').length
  const quotaBlocked = reasons.filter((r) => r === 'quota').length
  const unsupported = reasons.filter((r) => r === 'unsupported').length
  const modelUnsupported = reasons.filter((r) => r === 'model-unsupported').length
  const signedOut = accounts.filter((a) => a.authRequired === true).length
  const countdown = decision.earliestUnblockMs
  let why: string
  if (accounts.length === 0 && allAccounts.length > 0) {
    why = 'all accounts are disabled (enable an account in the console or run /agy enable-account)'
  } else if (signedOut > 0 && signedOut === accounts.length) {
    why = 'every account needs a re-login (run /agy auth)'
  } else {
    const details: string[] = []
    if (cooling > 0) details.push(`${cooling} in cooldown`)
    if (quotaBlocked > 0) details.push(`${quotaBlocked} quota-exhausted`)
    if (unsupported > 0) details.push(`${unsupported} lack ${family} access`)
    if (modelUnsupported > 0) details.push(`${modelUnsupported} lack model "${model}" in their catalog`)
    if (signedOut > 0) details.push(`${signedOut} signed out`)
    if (disabled > 0) details.push(`${disabled} disabled`)
    why = `no account can serve ${family} right now${details.length > 0 ? ` (${details.join(', ')})` : ''}`
  }
  const waitStr = countdown !== null && countdown > 0 ? ` (earliest reset in ${Math.ceil(countdown / 1000)}s)` : ''
  const waitCapMs = cfg.poolResetWaitMs
  const capHint = waitCapMs > 0 && countdown !== null && countdown > waitCapMs
    ? ` The reset is beyond the ${Math.ceil(waitCapMs / 1000)}s wait cap (poolResetWaitMs); raise the cap to outlast it.`
    : ''
  const hint = modelUnsupported > 0 && unsupported === 0 && quotaBlocked === 0 && cooling === 0
    ? `Requested model "${model}" is not in any enabled account's catalog — refresh the model list (POST /plugins/agy-link/pool/refresh-quota) or pick a listed model. It is NOT a missing ${family} plan.`
    : unsupported > 0 && quotaBlocked === 0 && cooling === 0
      ? `No enabled account has access to ${family} (requires a plan with ${family} enabled).`
      : quotaBlocked > 0 && cooling === 0
        ? 'Add an account, wait for the quota reset, or run /agy clear-cooldown to override the current quota snapshot.'
        : 'Add an account, wait for reset, or run /agy clear-cooldown.'
  return new LlmError(
    `All Antigravity accounts are unavailable: ${why}${waitStr}. ${hint}${capHint}${formatFallbackNotes(cfg, model, decision)}${formatBankedHint(decision)}`,
    Err.AGY_ERROR,
  )
}
