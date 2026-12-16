// Shared LLM Gateway configuration, environment isolation, and model compatibility
// predicates for `AGY_LLM_GATEWAY_*` (internal proxy / OpenAI / Anthropic / Gemini
// gateways supported natively by the `agy` CLI).
//
// Leaf module in `src/common/` — imports only sibling common modules so all
// higher layers (`domain`, `runtime`, `provider`, `features`, `host`, `client`)
// can share gateway types and helpers without introducing layer violations.
import { EFFORT_SUFFIX_RE } from './reasoning.ts'
import { validateHttpBaseUrl, validateProxyUrl } from './proxy-validate.ts'
import type { ManagedAccount } from './pool-types.ts'
import { LLM_GATEWAY_ACCOUNT_ID, type AuthMode, type LlmGatewaySummary } from './routing-types.ts'

/** All `AGY_LLM_GATEWAY_*` environment variables recognized by `agy` CLI. */
export const AGY_GATEWAY_ENV_KEYS = [
  'AGY_LLM_GATEWAY_URL',
  'AGY_LLM_GATEWAY_API_KEY',
  'AGY_LLM_GATEWAY_WIRE_PROTOCOL',
  'AGY_LLM_GATEWAY_HEADERS',
  'AGY_LLM_GATEWAY_MODELS',
  'AGY_LLM_GATEWAY_EXTRA_MODELS',
  'AGY_LLM_GATEWAY_PROXY_URL',
  'AGY_LLM_GATEWAY_CA_CERT',
  'AGY_LLM_GATEWAY_CLIENT_CERT',
  'AGY_LLM_GATEWAY_CLIENT_KEY',
  'AGY_LLM_GATEWAY_TIER_PRO',
  'AGY_LLM_GATEWAY_TIER_FLASH',
  'AGY_LLM_GATEWAY_TIER_FLASH_LITE',
] as const

export type GatewayConfigSource = 'config' | 'env' | 'mixed' | 'none'

export interface GatewayConfigFields {
  gatewayUrl: string
  gatewayWireProtocol: string
  gatewayModels: string
  gatewayProxyUrl: string
}

export interface ResolvedGatewayConfig {
  configured: boolean
  url: string
  apiKey: string
  wireProtocol: string
  models: string
  proxyUrl: string
  source: GatewayConfigSource
  /** Extra `AGY_LLM_GATEWAY_*` env vars inherited from the launching shell. */
  extraEnv: Record<string, string>
}

export interface GatewayStateSnapshot {
  enabled: boolean
  alias: string
  /** Normalized endpoint URL that the saved `gateway-api-key.secret` is bound to. */
  apiKeyUrl?: string
  lastUsedAt?: number
  cooldownUntil?: number
  cooldownReason?: string
  consecutiveFailures?: number
  authInvalid?: boolean
  authInvalidUntil?: number
  authError?: string
  /** Bounded-TTL unsupported models (`modelSlug -> expiresAtMs`). */
  unsupportedModelUntil?: Record<string, number>
}

/** Narrow interface consumed by `provider/` and `features/` (avoids importing `host/`). */
export interface GatewayPoolLike {
  getState(): GatewayStateSnapshot
  resolveConfig(cfg: GatewayConfigFields, env?: NodeJS.ProcessEnv): ResolvedGatewayConfig
  getPublicView(cfg: GatewayConfigFields, now?: number, env?: NodeJS.ProcessEnv): LlmGatewaySummary
  buildAccount(cfg: Partial<GatewayConfigFields> & { proxyUrl?: string }, env?: NodeJS.ProcessEnv): ManagedAccount
  recordSuccess(): void
  recordFailure(reason: string, serverResetTime?: string): void
  recordModelUnsupported(model: string): void
  markAuthInvalid(reason: string): void
  clearCooldown(): void
  onEndpointConfigChanged?(nextEffectiveUrl?: string): void
}

export function defaultGatewayConfigFields(): GatewayConfigFields {
  return {
    gatewayUrl: '',
    gatewayWireProtocol: '',
    gatewayModels: '',
    gatewayProxyUrl: '',
  }
}

function cleanGatewayStr(v: unknown): string | undefined {
  if (typeof v !== 'string' || /[\r\n\0]/.test(v)) return undefined
  return v.trim()
}

/**
 * Apply explicit gateway config fields + env overrides (`DSH_AGY_GATEWAY_*`).
 * Never rewrites `cfg.authMode` implicitly: routing through the gateway is
 * always an explicit opt-in via `DSH_AGY_AUTH_MODE`, config, or the console.
 */
export function applyGatewayConfigOverrides(
  cfg: GatewayConfigFields,
  get: (key: string) => unknown,
  env: NodeJS.ProcessEnv,
): void {
  const url = cleanGatewayStr(get('gatewayUrl'))
  if (url !== undefined && validateHttpBaseUrl(url, 'gatewayUrl') === null) cfg.gatewayUrl = url
  const proto = cleanGatewayStr(get('gatewayWireProtocol'))
  if (proto !== undefined) cfg.gatewayWireProtocol = proto
  const models = cleanGatewayStr(get('gatewayModels'))
  if (models !== undefined) cfg.gatewayModels = models
  const proxy = cleanGatewayStr(get('gatewayProxyUrl'))
  if (proxy !== undefined && validateProxyUrl(proxy) === null) cfg.gatewayProxyUrl = proxy

  if (env.DSH_AGY_GATEWAY_URL !== undefined) {
    const ev = cleanGatewayStr(env.DSH_AGY_GATEWAY_URL)
    if (ev !== undefined && validateHttpBaseUrl(ev, 'gatewayUrl') === null) cfg.gatewayUrl = ev
  }
  if (env.DSH_AGY_GATEWAY_WIRE_PROTOCOL !== undefined) {
    const ev = cleanGatewayStr(env.DSH_AGY_GATEWAY_WIRE_PROTOCOL)
    if (ev !== undefined) cfg.gatewayWireProtocol = ev
  }
  if (env.DSH_AGY_GATEWAY_MODELS !== undefined) {
    const ev = cleanGatewayStr(env.DSH_AGY_GATEWAY_MODELS)
    if (ev !== undefined) cfg.gatewayModels = ev
  }
  if (env.DSH_AGY_GATEWAY_PROXY_URL !== undefined) {
    const ev = cleanGatewayStr(env.DSH_AGY_GATEWAY_PROXY_URL)
    if (ev !== undefined && validateProxyUrl(ev) === null) cfg.gatewayProxyUrl = ev
  }
}

export function normalizeGatewayUrlForCompare(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim()
  if (trimmed === '') return ''
  try {
    const u = new URL(trimmed)
    const path = u.pathname.replace(/\/+$/, '')
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${path}`
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase()
  }
}

/**
 * Resolve effective LLM Gateway settings with strict endpoint-scoped credential
 * isolation:
 * - If panel `gatewayUrl` targets a different normalized endpoint than
 *   `env.AGY_LLM_GATEWAY_URL`, NO env secrets, headers, TLS certs, or extra
 *   `AGY_LLM_GATEWAY_*` variables from the shell endpoint are ever copied.
 * - A saved secret key bound to `storedApiKeyUrl` is only applied when the
 *   effective URL matches that bound endpoint (preventing key leakage across
 *   endpoints when URLs change or fall back to env).
 */
export function resolveGatewayConfig(
  cfg: Partial<GatewayConfigFields> | undefined,
  storedApiKey = '',
  env: NodeJS.ProcessEnv = process.env,
  storedApiKeyUrl = '',
): ResolvedGatewayConfig {
  const cfgUrl = (cfg?.gatewayUrl ?? '').trim()
  const envUrl = (env.AGY_LLM_GATEWAY_URL ?? '').trim()
  const url = cfgUrl || envUrl
  const urlNorm = normalizeGatewayUrlForCompare(url)
  const envNorm = normalizeGatewayUrlForCompare(envUrl)
  const keyBoundNorm = normalizeGatewayUrlForCompare(storedApiKeyUrl)
  const envMatchesTarget = urlNorm !== '' && envNorm !== '' && envNorm === urlNorm

  const savedKeyRaw = storedApiKey.trim()
  const savedKeyAllowed = savedKeyRaw !== '' && urlNorm !== '' && (keyBoundNorm === '' || keyBoundNorm === urlNorm)
  const savedKey = savedKeyAllowed ? savedKeyRaw : ''
  const envKey = envMatchesTarget ? (env.AGY_LLM_GATEWAY_API_KEY ?? '').trim() : ''
  const apiKey = savedKey || envKey

  const cfgProto = (cfg?.gatewayWireProtocol ?? '').trim()
  const envProto = envMatchesTarget ? (env.AGY_LLM_GATEWAY_WIRE_PROTOCOL ?? '').trim() : ''
  const wireProtocol = cfgProto || envProto

  const cfgModels = (cfg?.gatewayModels ?? '').trim()
  const envModels = envMatchesTarget ? (env.AGY_LLM_GATEWAY_MODELS ?? '').trim() : ''
  const models = cfgModels || envModels

  const cfgProxy = (cfg?.gatewayProxyUrl ?? '').trim()
  const envProxy = envMatchesTarget ? (env.AGY_LLM_GATEWAY_PROXY_URL ?? '').trim() : ''
  const proxyUrl = cfgProxy || envProxy

  const extraEnv: Record<string, string> = {}
  if (envMatchesTarget) {
    const explicitKeys = new Set<string>([
      'AGY_LLM_GATEWAY_URL',
      'AGY_LLM_GATEWAY_API_KEY',
      'AGY_LLM_GATEWAY_WIRE_PROTOCOL',
      'AGY_LLM_GATEWAY_MODELS',
      'AGY_LLM_GATEWAY_PROXY_URL',
    ])
    for (const key of AGY_GATEWAY_ENV_KEYS) {
      if (explicitKeys.has(key)) continue
      const val = env[key]
      if (typeof val === 'string' && val.trim() !== '') extraEnv[key] = val
    }
  }

  const hasConfig = cfgUrl !== '' || savedKey !== '' || cfgProto !== '' || cfgModels !== '' || cfgProxy !== ''
  const hasEnv = envMatchesTarget && (envUrl !== '' || envKey !== '' || envProto !== '' || envModels !== '' || envProxy !== '' || Object.keys(extraEnv).length > 0)
  const source: GatewayConfigSource = url === ''
    ? 'none'
    : !envMatchesTarget
      ? 'config'
      : hasConfig && hasEnv
        ? 'mixed'
        : hasConfig
          ? 'config'
          : 'env'

  return {
    configured: url !== '',
    url,
    apiKey,
    wireProtocol,
    models,
    proxyUrl,
    source,
    extraEnv,
  }
}

/** True when the environment exports an LLM Gateway URL (`AGY_LLM_GATEWAY_URL`). */
export function hasGatewayEnvConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return typeof env.AGY_LLM_GATEWAY_URL === 'string' && env.AGY_LLM_GATEWAY_URL.trim() !== ''
}

/**
 * Strip all `AGY_LLM_GATEWAY_*` environment variables from a child `agy` env so
 * Google OAuth and Gemini API Key runs authenticate directly without being
 * hijacked by shell-level gateway variables.
 *
 * Also clears an inherited `CLOUD_CODE_URL` when it matches ANY known gateway
 * endpoint (either the inherited `env.AGY_LLM_GATEWAY_URL` OR panel-configured
 * `opts.gatewayUrl` / `opts.gatewayUrls`) and the user has not configured an
 * explicit `cloudCodeUrl` override (preserving standalone issue #265
 * `CLOUD_CODE_URL`).
 */
export function stripGatewayEnv(
  env: NodeJS.ProcessEnv,
  opts?: { gatewayUrl?: string; gatewayUrls?: readonly string[]; explicitCloudCodeUrl?: string },
): NodeJS.ProcessEnv {
  const candidates = new Set<string>()
  const addCandidate = (raw: string | undefined): void => {
    const norm = normalizeGatewayUrlForCompare(raw)
    if (norm !== '') candidates.add(norm)
  }
  if (typeof env.AGY_LLM_GATEWAY_URL === 'string') addCandidate(env.AGY_LLM_GATEWAY_URL)
  addCandidate(opts?.gatewayUrl)
  for (const extra of opts?.gatewayUrls ?? []) addCandidate(extra)

  const explicitCc = (opts?.explicitCloudCodeUrl ?? '').trim()
  for (const key of AGY_GATEWAY_ENV_KEYS) {
    delete env[key]
  }
  if (explicitCc === '' && candidates.size > 0 && typeof env.CLOUD_CODE_URL === 'string') {
    const ccNorm = normalizeGatewayUrlForCompare(env.CLOUD_CODE_URL)
    if (candidates.has(ccNorm)) {
      delete env.CLOUD_CODE_URL
    }
  }
  return env
}

/** Apply resolved LLM Gateway variables onto a child `agy` process env. */
export function applyGatewayEnv(env: NodeJS.ProcessEnv, resolved: ResolvedGatewayConfig): NodeJS.ProcessEnv {
  for (const key of AGY_GATEWAY_ENV_KEYS) {
    delete env[key]
  }
  if (resolved.url !== '') env.AGY_LLM_GATEWAY_URL = resolved.url
  if (resolved.apiKey !== '') env.AGY_LLM_GATEWAY_API_KEY = resolved.apiKey
  if (resolved.wireProtocol !== '') env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = resolved.wireProtocol
  if (resolved.models !== '') env.AGY_LLM_GATEWAY_MODELS = resolved.models
  if (resolved.proxyUrl !== '') env.AGY_LLM_GATEWAY_PROXY_URL = resolved.proxyUrl
  for (const [k, v] of Object.entries(resolved.extraEnv)) {
    env[k] = v
  }
  return env
}

function normalizeGatewayModelSlug(id: string): string {
  return id.trim().toLowerCase().replace(/^agy\//, '').replace(/\./g, '-').replace(EFFORT_SUFFIX_RE, '')
}

/** Parse comma/whitespace-separated `AGY_LLM_GATEWAY_MODELS` list into unique model ids. */
export function parseGatewayModelsList(raw: string | undefined): string[] {
  if (!raw) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(/[,\n]/)) {
    const clean = part.trim()
    if (clean === '') continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

/**
 * True when `modelId` can be served by the configured LLM Gateway.
 *
 * - Rejects models previously recorded as unsupported by the gateway.
 * - If `AGY_LLM_GATEWAY_MODELS` / `cfg.gatewayModels` is non-empty, requires
 *   `modelId` (exact or effort-stripped base slug) to appear in that allowlist.
 * - Otherwise permits any model (the gateway defines its own routing).
 */
export function isGatewayCompatibleModel(
  modelId: string,
  allowedModelsCsv?: string,
  unsupportedModels?: readonly string[],
  discoveredCatalog?: readonly { id: string }[],
): boolean {
  const clean = typeof modelId === 'string' ? modelId.trim().toLowerCase().replace(/^agy\//, '') : ''
  if (clean === '') return true
  const cleanBase = normalizeGatewayModelSlug(clean)

  if (unsupportedModels && unsupportedModels.length > 0) {
    const blocked = unsupportedModels.some((m) => {
      const lm = m.trim().toLowerCase()
      return lm === clean || normalizeGatewayModelSlug(lm) === cleanBase
    })
    if (blocked) return false
  }

  const allowlist = parseGatewayModelsList(allowedModelsCsv)
  if (allowlist.length > 0) {
    return allowlist.some((m) => {
      const lm = m.toLowerCase()
      return lm === clean || normalizeGatewayModelSlug(lm) === cleanBase
    })
  }

  if (discoveredCatalog && discoveredCatalog.length > 0) {
    // Discovered catalog is advisory when no explicit allowlist is set; only
    // enforce it if non-empty and the model explicitly mismatches? No: gateways
    // often accept dynamic model aliases not enumerated in `agy models`, so
    // an empty allowlist remains permissive unless marked unsupported.
    return true
  }
  return true
}

export { LLM_GATEWAY_ACCOUNT_ID }
