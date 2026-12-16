// Shared 3-tier waterfall routing types, auth modes, policy enums, and
// Gemini API Key compatibility predicates.
import { isGeminiFamilyModel } from './model-lineup.ts'
import { isOrchestratorModel } from './orchestrator.ts'
import { EFFORT_SUFFIX_RE } from './reasoning.ts'

export type AuthMode = 'google_pool' | 'pool_fallback' | 'gemini_api_key' | 'llm_gateway' | 'gateway_fallback'

export type PoolFallbackOrder = 'credits_then_key' | 'key_then_credits'

export type PoolSelectionPolicy = 'expiry_first' | 'manual_order'

export type RouteTier = 'pool_free' | 'pool_credits' | 'gemini_api_key' | 'llm_gateway'

/** Legacy virtual account id for single-key Gemini API Key mode (`GEMINI_API_KEY`). */
export const GEMINI_KEY_ACCOUNT_ID = 'gemini_api_key'

/** Account id prefix for multi-key Gemini API Key pool entries (`gemini_key:<keyId>`). */
export const GEMINI_KEY_ACCOUNT_PREFIX = 'gemini_key:'

/** Virtual account id for the Internal LLM Gateway (`AGY_LLM_GATEWAY_*`). */
export const LLM_GATEWAY_ACCOUNT_ID = 'llm_gateway'

export function geminiKeyAccountId(keyId: string): string {
  const clean = keyId.trim()
  if (clean === '' || clean === GEMINI_KEY_ACCOUNT_ID) return GEMINI_KEY_ACCOUNT_ID
  if (clean.startsWith(GEMINI_KEY_ACCOUNT_PREFIX)) return clean
  return `${GEMINI_KEY_ACCOUNT_PREFIX}${clean}`
}

export function extractGeminiKeyId(accountId?: string): string | undefined {
  if (typeof accountId !== 'string') return undefined
  if (accountId === GEMINI_KEY_ACCOUNT_ID) return GEMINI_KEY_ACCOUNT_ID
  if (accountId.startsWith(GEMINI_KEY_ACCOUNT_PREFIX)) {
    const rest = accountId.slice(GEMINI_KEY_ACCOUNT_PREFIX.length).trim()
    return rest === '' ? undefined : rest
  }
  return undefined
}

export function isGeminiKeyAccountId(id?: string): boolean {
  return typeof id === 'string' && (id === GEMINI_KEY_ACCOUNT_ID || id.startsWith(GEMINI_KEY_ACCOUNT_PREFIX))
}

export function isGatewayAccountId(id?: string): boolean {
  return id === LLM_GATEWAY_ACCOUNT_ID
}

/** True for virtual non-OAuth credentials (Gemini API Key or LLM Gateway) that bypass OAuth slots/tokens. */
export function isVirtualNonOAuthAccountId(id?: string): boolean {
  return isGeminiKeyAccountId(id) || isGatewayAccountId(id)
}

export interface LlmGatewaySummary {
  configured: boolean
  enabled: boolean
  source: 'config' | 'env' | 'mixed' | 'none'
  alias: string
  url: string
  hasApiKey: boolean
  maskedApiKey: string
  wireProtocol: string
  models: string
  proxyUrl: string
  lastUsedAt?: number
  cooldownUntil?: number
  cooldownReason?: string
  consecutiveFailures?: number
  authInvalid?: boolean
  authError?: string
  unsupportedModels?: readonly string[]
}

export interface LlmGatewaySavePayload {
  action?: 'save' | 'enable' | 'clear-cooldown' | 'clear'
  alias?: string
  url?: string
  apiKey?: string
  clearApiKey?: boolean
  wireProtocol?: string
  models?: string
  proxyUrl?: string
  enabled?: boolean
  authMode?: AuthMode
}

export interface GeminiKeySummary {
  id: string
  alias: string
  masked: string
  baseUrl: string
  proxyUrl?: string
  enabled: boolean
  createdAt: number
  lastUsedAt?: number
  cooldownUntil?: number
  cooldownReason?: string
  consecutiveFailures?: number
  authInvalid?: boolean
  authError?: string
}

export interface GeminiKeyPoolView {
  activeKeyId?: string
  resolvedActiveKeyId?: string
  manualPinAt?: number
  keys: GeminiKeySummary[]
}

export interface GeminiKeySavePayload {
  action?: 'add' | 'update' | 'remove' | 'enable' | 'set-active' | 'clear-cooldown' | 'reorder'
  id?: string
  orderedIds?: string[]
  apiKey?: string
  alias?: string
  baseUrl?: string
  proxyUrl?: string
  enabled?: boolean
  authMode?: AuthMode
  clear?: boolean
}

function normalizeSlugForMatch(id: string): string {
  return id.trim().toLowerCase().replace(/^agy\//, '').replace(/\./g, '-').replace(EFFORT_SUFFIX_RE, '')
}

/**
 * True when a requested model is compatible with the Gemini Developer API
 * (`GEMINI_API_KEY` + `modelProvider: "gemini"`).
 *
 * Non-Gemini models (Claude, GPT-OSS, Orchestrator role models, and Argon)
 * are NEVER silently downgraded onto a Gemini key.
 */
export function isGeminiApiKeyCompatibleModel(
  modelId: string,
  discoveredCatalog?: readonly { id: string }[],
): boolean {
  const clean = typeof modelId === 'string' ? modelId.trim().toLowerCase().replace(/^agy\//, '') : ''
  if (clean === '') return true
  if (isOrchestratorModel(clean) || clean.includes('argon') || clean === 'gemini-pro-orchestrator-g1-pro') {
    return false
  }
  if (
    clean.startsWith('claude-') ||
    clean.includes('claude') ||
    clean.startsWith('gpt-') ||
    clean.startsWith('openai/') ||
    clean.includes('gpt-oss')
  ) {
    return false
  }
  if (discoveredCatalog && discoveredCatalog.length > 0) {
    const cleanBase = normalizeSlugForMatch(clean)
    if (discoveredCatalog.some((m) => m.id.trim().toLowerCase() === clean || normalizeSlugForMatch(m.id) === cleanBase)) {
      return true
    }
  }
  return isGeminiFamilyModel(clean) || /^gemma-/i.test(clean)
}
