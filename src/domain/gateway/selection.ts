// Pure domain selection, cooldown scheduling, and public projection for the
// Internal LLM Gateway (`AGY_LLM_GATEWAY_*`).
import {
  isGatewayCompatibleModel,
  type GatewayStateSnapshot,
  type ResolvedGatewayConfig,
} from '../../common/gateway.ts'
import { maskHttpUrl, maskProxyUrl } from '../../common/proxy-validate.ts'
import { LLM_GATEWAY_ACCOUNT_ID, type LlmGatewaySummary } from '../../common/routing-types.ts'

export type GatewayIneligibilityReason =
  | 'not-configured'
  | 'disabled'
  | 'auth'
  | 'cooldown'
  | 'model-unsupported'
  | 'avoided'

const GATEWAY_COOLDOWN_STEPS_MS = [
  2 * 60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
] as const

const MIN_SERVER_COOLDOWN_MS = 15_000
const MAX_SERVER_COOLDOWN_MS = 24 * 3_600_000
/** Auto-recovery TTL for gateway auth errors so a transient 401 never bricks routing forever. */
export const GATEWAY_AUTH_COOLDOWN_MS = 10 * 60_000
/** Bounded TTL for gateway model-unsupported entries (cleared immediately on key/config/cooldown reset). */
export const GATEWAY_UNSUPPORTED_MODEL_TTL_MS = 30 * 60_000

export function defaultGatewayState(): GatewayStateSnapshot {
  return {
    enabled: true,
    alias: 'LLM Gateway',
  }
}

export function isGatewayAuthInvalid(state: GatewayStateSnapshot | undefined, now = Date.now()): boolean {
  if (!state || state.authInvalid !== true) return false
  return state.authInvalidUntil === undefined || state.authInvalidUntil > now
}

export function activeUnsupportedModels(state: GatewayStateSnapshot | undefined, now = Date.now()): string[] {
  const map = state?.unsupportedModelUntil
  if (!map) return []
  const out: string[] = []
  for (const [model, until] of Object.entries(map)) {
    if (typeof until === 'number' && Number.isFinite(until) && until > now && model.trim() !== '') {
      out.push(model)
    }
  }
  return out
}

/**
 * Compute next cooldown expiry for the LLM Gateway after a hard quota / rate-limit
 * failure. Honors an explicit future `serverResetTime` (clamped 15s..24h), else
 * uses bounded exponential backoff (2m -> 5m -> 15m -> 30m -> 60m).
 */
export function gatewayCooldownUntil(
  consecutiveFailures: number,
  serverResetTime?: string,
  now = Date.now(),
): number {
  if (serverResetTime) {
    const parsed = Date.parse(serverResetTime)
    if (!Number.isNaN(parsed) && parsed > now) {
      const delta = Math.min(MAX_SERVER_COOLDOWN_MS, Math.max(MIN_SERVER_COOLDOWN_MS, parsed - now))
      return now + delta
    }
  }
  const idx = Math.min(Math.max(0, Math.trunc(consecutiveFailures) - 1), GATEWAY_COOLDOWN_STEPS_MS.length - 1)
  return now + GATEWAY_COOLDOWN_STEPS_MS[idx]!
}

export function isGatewayAvoided(avoidAccountIds?: readonly string[]): boolean {
  if (!avoidAccountIds || avoidAccountIds.length === 0) return false
  return avoidAccountIds.includes(LLM_GATEWAY_ACCOUNT_ID)
}

export function explainGatewayIneligibility(
  state: GatewayStateSnapshot | undefined,
  cfg: ResolvedGatewayConfig | undefined,
  model: string,
  now: number,
  avoidAccountIds?: readonly string[],
  discoveredCatalog?: readonly { id: string }[],
): GatewayIneligibilityReason | null {
  if (!cfg || !cfg.configured) return 'not-configured'
  const st = state ?? defaultGatewayState()
  if (!st.enabled) return 'disabled'
  if (isGatewayAuthInvalid(st, now)) return 'auth'
  if (isGatewayAvoided(avoidAccountIds)) return 'avoided'
  if (typeof st.cooldownUntil === 'number' && st.cooldownUntil > now) return 'cooldown'
  if (!isGatewayCompatibleModel(model, cfg.models, activeUnsupportedModels(st, now), discoveredCatalog)) {
    return 'model-unsupported'
  }
  return null
}

export function gatewayAvailableCountdown(
  state: GatewayStateSnapshot | undefined,
  cfg: ResolvedGatewayConfig | undefined,
  model: string,
  now: number,
  avoidAccountIds?: readonly string[],
  discoveredCatalog?: readonly { id: string }[],
): number | null {
  const reason = explainGatewayIneligibility(state, cfg, model, now, avoidAccountIds, discoveredCatalog)
  if (reason === null) return 0
  if (reason === 'auth' && typeof state?.authInvalidUntil === 'number' && state.authInvalidUntil > now) {
    return Math.max(0, state.authInvalidUntil - now)
  }
  if (reason !== 'cooldown' || typeof state?.cooldownUntil !== 'number') return null
  return Math.max(0, state.cooldownUntil - now)
}

export function buildGatewayPublicView(
  state: GatewayStateSnapshot,
  cfg: ResolvedGatewayConfig,
  maskSecret: (secret: string) => string,
  now = Date.now(),
): LlmGatewaySummary {
  const activeCooldown = typeof state.cooldownUntil === 'number' && state.cooldownUntil > now
  const authInvalid = isGatewayAuthInvalid(state, now)
  const unsupported = activeUnsupportedModels(state, now)
  return {
    configured: cfg.configured,
    enabled: state.enabled,
    source: cfg.source,
    alias: state.alias || 'LLM Gateway',
    url: cfg.url ? (maskHttpUrl(cfg.url) ?? cfg.url) : '',
    hasApiKey: cfg.apiKey !== '',
    maskedApiKey: cfg.apiKey !== '' ? maskSecret(cfg.apiKey) : '',
    wireProtocol: cfg.wireProtocol,
    models: cfg.models,
    proxyUrl: cfg.proxyUrl ? (maskProxyUrl(cfg.proxyUrl) ?? cfg.proxyUrl) : '',
    ...(state.lastUsedAt !== undefined ? { lastUsedAt: state.lastUsedAt } : {}),
    ...(activeCooldown ? { cooldownUntil: state.cooldownUntil } : {}),
    ...(activeCooldown && state.cooldownReason ? { cooldownReason: state.cooldownReason } : {}),
    ...(activeCooldown && state.consecutiveFailures !== undefined ? { consecutiveFailures: state.consecutiveFailures } : {}),
    ...(authInvalid ? { authInvalid: true } : {}),
    ...(authInvalid && state.authError ? { authError: state.authError } : {}),
    ...(unsupported.length > 0 ? { unsupportedModels: unsupported } : {}),
  }
}
