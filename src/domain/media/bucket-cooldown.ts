// Pure per-capability cooldown & failure classification primitives.
// Zero Node I/O: shared across GeminiAppPool, GeminiKeyPool, and MediaOrchestrator.

import {
  isMediaCapability,
  type CapabilityCooldownEntry,
  type CapabilityCooldownMap,
  type MediaCapability,
  type MediaErrorCode,
} from '../../common/media-capability-types.ts'
import { detectUpstreamRefusal } from '../../common/upstream-refusal.ts'

export const DEFAULT_CAPABILITY_COOLDOWN_MS = 15 * 60_000
export const ENDPOINT_UNSUPPORTED_TTL_MS = 60 * 60_000
export const BILLING_UNSUPPORTED_TTL_MS = 6 * 60 * 60_000

export interface MediaFailureDisposition {
  readonly code: MediaErrorCode
  /** Terminal safety/TOS trip: immediately stop ALL cross-account & cross-backend retries. */
  readonly terminalTrip: boolean
  /** Rotate to another account/key inside the same backend. */
  readonly rotateAccount: boolean
  /** Overflow to the next permitted backend (still subject to Cost Gate). */
  readonly overflowBackend: boolean
  /** Allow overflow specifically into a paid API tier even when Cost Gate is open. */
  readonly allowPaidOverflow: boolean
  /** Cool down ONLY this capability bucket on the failed credential. */
  readonly coolCapabilityBucket: boolean
  /** Mark this capability unsupported on this credential without cooling chat/text routing. */
  readonly markCapabilityUnsupported: boolean
  readonly suggestedCooldownMs?: number
}

export function normalizeCapabilityCooldowns(raw: unknown): CapabilityCooldownMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: CapabilityCooldownMap = {}
  let count = 0
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!isMediaCapability(key) || !val || typeof val !== 'object') continue
    const rec = val as Record<string, unknown>
    const until = typeof rec.until === 'number' && Number.isFinite(rec.until) ? rec.until : 0
    if (until <= 0) continue
    out[key] = {
      until,
      ...(typeof rec.reason === 'string' && rec.reason.trim() !== '' ? { reason: rec.reason.trim().slice(0, 240) } : {}),
      ...(rec.unsupported === true ? { unsupported: true } : {}),
    }
    count += 1
  }
  return count > 0 ? out : undefined
}

export function getActiveCapabilityCooldown(
  map: CapabilityCooldownMap | undefined,
  capability: MediaCapability,
  now = Date.now(),
): CapabilityCooldownEntry | null {
  const entry = map?.[capability]
  if (!entry || entry.until <= now) return null
  return entry
}

export function isCapabilityCooling(
  map: CapabilityCooldownMap | undefined,
  capability: MediaCapability,
  now = Date.now(),
): boolean {
  return getActiveCapabilityCooldown(map, capability, now) !== null
}

export function setCapabilityCooldown(
  map: CapabilityCooldownMap | undefined,
  capability: MediaCapability,
  until: number,
  reason?: string,
  unsupported = false,
): CapabilityCooldownMap {
  return {
    ...(map ?? {}),
    [capability]: {
      until,
      ...(reason && reason.trim() !== '' ? { reason: reason.trim().slice(0, 240) } : {}),
      ...(unsupported ? { unsupported: true } : {}),
    },
  }
}

export function clearCapabilityCooldown(
  map: CapabilityCooldownMap | undefined,
  capability?: MediaCapability,
): CapabilityCooldownMap | undefined {
  if (!map) return undefined
  if (!capability) return undefined
  const next: CapabilityCooldownMap = { ...map }
  delete next[capability]
  return Object.keys(next).length > 0 ? next : undefined
}

export function pruneExpiredCapabilityCooldowns(
  map: CapabilityCooldownMap | undefined,
  now = Date.now(),
): CapabilityCooldownMap | undefined {
  if (!map) return undefined
  const next: CapabilityCooldownMap = {}
  let kept = 0
  for (const [k, v] of Object.entries(map) as Array<[MediaCapability, CapabilityCooldownEntry | undefined]>) {
    if (v && v.until > now) {
      next[k] = v
      kept += 1
    }
  }
  return kept > 0 ? next : undefined
}

/**
 * Determine exact rotation, bucket-cooling, and overflow semantics for a failed attempt.
 *
 * Critical invariants:
 * - `TOS_VIOLATION` trips immediately (never rotates or overflows, avoiding cascading bans).
 * - `UI_SELECTOR_DRIFT` and `TAKEOVER_REQUIRED` NEVER overflow into paid API billing.
 * - `BILLING_REQUIRED` and `ENDPOINT_UNSUPPORTED` (e.g., 404/501 on third-party relays)
 *   only mark that capability unsupported on that key, never cooling chat routing.
 */
export function classifyMediaFailure(
  code: MediaErrorCode,
  message = '',
  retryAfterMs?: number,
): MediaFailureDisposition {
  const refusal = detectUpstreamRefusal(message)
  if (code === 'TOS_VIOLATION' || refusal === 'tos_violation') {
    return {
      code: 'TOS_VIOLATION',
      terminalTrip: true,
      rotateAccount: false,
      overflowBackend: false,
      allowPaidOverflow: false,
      coolCapabilityBucket: false,
      markCapabilityUnsupported: false,
    }
  }
  if (code === 'BAD_PARAMS' || code === 'EMPTY_PROMPT' || code === 'ABORTED' || code === 'PAID_FALLBACK_BLOCKED') {
    return {
      code,
      terminalTrip: false,
      rotateAccount: false,
      overflowBackend: false,
      allowPaidOverflow: false,
      coolCapabilityBucket: false,
      markCapabilityUnsupported: false,
    }
  }
  if (code === 'UI_SELECTOR_DRIFT' || code === 'TAKEOVER_REQUIRED') {
    return {
      code,
      terminalTrip: false,
      rotateAccount: false,
      overflowBackend: false,
      allowPaidOverflow: false,
      coolCapabilityBucket: false,
      markCapabilityUnsupported: false,
    }
  }
  if (code === 'BILLING_REQUIRED') {
    return {
      code,
      terminalTrip: false,
      rotateAccount: true,
      overflowBackend: true,
      allowPaidOverflow: true,
      coolCapabilityBucket: false,
      markCapabilityUnsupported: true,
      suggestedCooldownMs: BILLING_UNSUPPORTED_TTL_MS,
    }
  }
  if (code === 'ENDPOINT_UNSUPPORTED') {
    return {
      code,
      terminalTrip: false,
      rotateAccount: true,
      overflowBackend: true,
      allowPaidOverflow: true,
      coolCapabilityBucket: false,
      markCapabilityUnsupported: true,
      suggestedCooldownMs: ENDPOINT_UNSUPPORTED_TTL_MS,
    }
  }
  if (code === 'QUOTA_EXHAUSTED' || code === 'NO_ACCOUNT' || code === 'REGION_UNSUPPORTED') {
    return {
      code,
      terminalTrip: false,
      rotateAccount: true,
      overflowBackend: true,
      allowPaidOverflow: true,
      coolCapabilityBucket: true,
      markCapabilityUnsupported: false,
      suggestedCooldownMs: retryAfterMs && retryAfterMs > 0 ? retryAfterMs : DEFAULT_CAPABILITY_COOLDOWN_MS,
    }
  }
  if (code === 'AUTH_ERROR') {
    return {
      code,
      terminalTrip: false,
      rotateAccount: true,
      overflowBackend: true,
      allowPaidOverflow: false,
      coolCapabilityBucket: true,
      markCapabilityUnsupported: false,
      suggestedCooldownMs: DEFAULT_CAPABILITY_COOLDOWN_MS,
    }
  }
  return {
    code,
    terminalTrip: false,
    rotateAccount: code === 'TIMEOUT' || code === 'ARTIFACT_NOT_FOUND',
    overflowBackend: false,
    allowPaidOverflow: false,
    coolCapabilityBucket: false,
    markCapabilityUnsupported: false,
  }
}
