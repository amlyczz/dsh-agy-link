// Pure multi-key selection, cooldown backoff, and countdown helpers for the
// Gemini Developer API Key pool (`GEMINI_API_KEY`).
import { maskHttpUrl, maskProxyUrl, redactSecretsInText } from '../../common/proxy-validate.ts'
import type { CapabilityCooldownMap, MediaCapability } from '../../common/media-capability-types.ts'
import {
  GEMINI_KEY_ACCOUNT_ID,
  extractGeminiKeyId,
  geminiKeyAccountId,
  type GeminiKeyPoolView,
  type GeminiKeySummary,
} from '../../common/routing-types.ts'
import { parseResetDurationMs } from '../../common/types.ts'
import { isCapabilityCooling } from '../media/bucket-cooldown.ts'

export interface StoredGeminiKey {
  id: string
  alias: string
  apiKey: string
  baseUrl?: string
  proxyUrl?: string
  enabled: boolean
  createdAt: number
  lastUsedAt?: number
  cooldownUntil?: number
  cooldownReason?: string
  capabilityCooldowns?: CapabilityCooldownMap
  consecutiveFailures?: number
  authInvalid?: boolean
  authError?: string
}

export interface StoredGeminiKeyPool {
  version: 1
  activeKeyId?: string
  manualPinAt?: number
  keys: StoredGeminiKey[]
}

export type GeminiKeyIneligibilityReason = 'disabled' | 'auth' | 'cooldown'

const KEY_COOLDOWN_SCHEDULE_MS = [60_000, 180_000, 600_000, 1_800_000] as const
const MAX_KEY_COOLDOWN_MS = 60 * 60_000

export function emptyGeminiKeyPool(): StoredGeminiKeyPool {
  return { version: 1, keys: [] }
}

export function explainGeminiKeyIneligibility(
  key: StoredGeminiKey,
  now = Date.now(),
): GeminiKeyIneligibilityReason | null {
  if (!key.enabled || key.apiKey.trim() === '') return 'disabled'
  if (key.authInvalid === true) return 'auth'
  if (typeof key.cooldownUntil === 'number' && key.cooldownUntil > now) return 'cooldown'
  return null
}

export function isGeminiKeyEligible(key: StoredGeminiKey, now = Date.now()): boolean {
  return explainGeminiKeyIneligibility(key, now) === null
}

export function isGeminiKeyEligibleForCapability(
  key: StoredGeminiKey,
  capability: MediaCapability,
  now = Date.now(),
): boolean {
  return isGeminiKeyEligible(key, now) && !isCapabilityCooling(key.capabilityCooldowns, capability, now)
}

/** Local rotation selector for media/research API calls (never alters chat activeKeyId). */
export function selectEligibleGeminiKeyForCapability(
  pool: StoredGeminiKeyPool,
  capability: MediaCapability,
  now = Date.now(),
  avoidAccountIds?: readonly string[],
): StoredGeminiKey | undefined {
  const avoid = new Set(avoidAccountIds ?? [])
  const candidates = pool.keys.filter((k) => !isKeyAvoided(k, avoid) && isGeminiKeyEligibleForCapability(k, capability, now))
  if (candidates.length === 0) return undefined
  if (pool.activeKeyId) {
    const pinned = candidates.find((k) => k.id === pool.activeKeyId)
    if (pinned) return pinned
  }
  const ordered = [...candidates].sort(
    (a, b) => cyclicKeyDistance(pool.keys, pool.activeKeyId, a.id) - cyclicKeyDistance(pool.keys, pool.activeKeyId, b.id),
  )
  return ordered[0]
}

export function isKeyAvoided(key: StoredGeminiKey, avoid: ReadonlySet<string>): boolean {
  if (avoid.size === 0) return false
  if (avoid.has(key.id) || avoid.has(geminiKeyAccountId(key.id))) return true
  const raw = extractGeminiKeyId(key.id)
  return raw !== undefined && avoid.has(raw)
}

function cyclicKeyDistance(keys: readonly StoredGeminiKey[], fromKeyId: string | undefined, targetId: string): number {
  const idx = keys.findIndex((k) => k.id === targetId)
  if (idx === -1) return Number.MAX_SAFE_INTEGER
  if (!fromKeyId) return idx
  const start = keys.findIndex((k) => k.id === fromKeyId)
  if (start === -1) return idx
  return (idx - start + keys.length) % keys.length
}

/** Pick an eligible Gemini API Key: sticky active key first, else next cyclic eligible key. */
export function selectEligibleGeminiKey(
  pool: StoredGeminiKeyPool,
  now = Date.now(),
  avoidAccountIds?: readonly string[],
): StoredGeminiKey | undefined {
  const avoid = new Set(avoidAccountIds ?? [])
  const candidates = pool.keys.filter((k) => !isKeyAvoided(k, avoid) && isGeminiKeyEligible(k, now))
  if (candidates.length === 0) return undefined
  if (pool.activeKeyId) {
    const pinned = candidates.find((k) => k.id === pool.activeKeyId)
    if (pinned) return pinned
  }
  const ordered = [...candidates].sort(
    (a, b) => cyclicKeyDistance(pool.keys, pool.activeKeyId, a.id) - cyclicKeyDistance(pool.keys, pool.activeKeyId, b.id),
  )
  return ordered[0]
}

/** Pick the next eligible Gemini API Key after `fromKeyId` (excluding `fromKeyId`). */
export function nextGeminiKeyAfter(
  pool: StoredGeminiKeyPool,
  fromKeyId: string,
  now = Date.now(),
  avoidAccountIds?: readonly string[],
): StoredGeminiKey | undefined {
  const avoid = new Set(avoidAccountIds ?? [])
  const candidates = pool.keys.filter((k) => k.id !== fromKeyId && !isKeyAvoided(k, avoid) && isGeminiKeyEligible(k, now))
  if (candidates.length === 0) return undefined
  const ordered = [...candidates].sort(
    (a, b) => cyclicKeyDistance(pool.keys, fromKeyId, a.id) - cyclicKeyDistance(pool.keys, fromKeyId, b.id),
  )
  return ordered[0]
}

/** Compute cooldown expiry timestamp for a rate-limited / failed Gemini API Key. */
export function geminiKeyCooldownUntil(
  consecutiveFailures: number,
  serverResetTime?: string,
  now = Date.now(),
): number {
  const parsedDuration = parseResetDurationMs(serverResetTime || '')
  if (parsedDuration && parsedDuration > 0) {
    return now + parsedDuration + 5_000
  }
  if (serverResetTime) {
    const parsed = Date.parse(serverResetTime)
    if (!Number.isNaN(parsed) && parsed > now) return parsed + 5_000
  }
  const idx = Math.min(Math.max(1, Math.trunc(consecutiveFailures)) - 1, KEY_COOLDOWN_SCHEDULE_MS.length - 1)
  return now + Math.min(KEY_COOLDOWN_SCHEDULE_MS[idx]!, MAX_KEY_COOLDOWN_MS)
}

/** Earliest remaining ms until any enabled non-invalid Gemini Key cools down. */
export function earliestGeminiKeyAvailableCountdown(
  keys: readonly StoredGeminiKey[],
  now = Date.now(),
  avoidAccountIds?: readonly string[],
): number | null {
  const avoid = new Set(avoidAccountIds ?? [])
  let earliest: number | null = null
  for (const k of keys) {
    if (!k.enabled || k.apiKey.trim() === '' || k.authInvalid === true || isKeyAvoided(k, avoid)) continue
    if (typeof k.cooldownUntil !== 'number' || k.cooldownUntil <= now) return 0
    const rem = k.cooldownUntil - now
    if (earliest === null || rem < earliest) earliest = rem
  }
  return earliest
}

export function toGeminiKeySummary(key: StoredGeminiKey, maskFn: (raw: string) => string): GeminiKeySummary {
  const maskedBase = key.baseUrl ? maskHttpUrl(key.baseUrl) : undefined
  const maskedProxy = key.proxyUrl ? maskProxyUrl(key.proxyUrl) : undefined
  const safeCooldownReason = key.cooldownReason !== undefined ? redactSecretsInText(key.cooldownReason) : undefined
  const safeAuthError = key.authError !== undefined ? redactSecretsInText(key.authError) : undefined
  return {
    id: key.id,
    alias: key.alias || (key.id === GEMINI_KEY_ACCOUNT_ID ? 'Gemini Key' : key.id),
    masked: maskFn(key.apiKey),
    baseUrl: maskedBase ?? key.baseUrl ?? '',
    ...(maskedProxy ? { proxyUrl: maskedProxy } : {}),
    enabled: key.enabled,
    createdAt: key.createdAt,
    ...(key.lastUsedAt !== undefined ? { lastUsedAt: key.lastUsedAt } : {}),
    ...(key.cooldownUntil !== undefined ? { cooldownUntil: key.cooldownUntil } : {}),
    ...(safeCooldownReason !== undefined ? { cooldownReason: safeCooldownReason } : {}),
    ...(key.capabilityCooldowns !== undefined ? { capabilityCooldowns: key.capabilityCooldowns } : {}),
    ...(key.consecutiveFailures !== undefined ? { consecutiveFailures: key.consecutiveFailures } : {}),
    ...(key.authInvalid === true ? { authInvalid: true } : {}),
    ...(safeAuthError !== undefined ? { authError: safeAuthError } : {}),
  }
}

export function buildGeminiKeyPoolView(
  pool: StoredGeminiKeyPool,
  maskFn: (raw: string) => string,
  now = Date.now(),
): GeminiKeyPoolView {
  const resolved = selectEligibleGeminiKey(pool, now)
  return {
    ...(pool.activeKeyId ? { activeKeyId: pool.activeKeyId } : {}),
    ...(resolved ? { resolvedActiveKeyId: resolved.id } : {}),
    ...(pool.manualPinAt !== undefined ? { manualPinAt: pool.manualPinAt } : {}),
    keys: pool.keys.map((k) => toGeminiKeySummary(k, maskFn)),
  }
}
