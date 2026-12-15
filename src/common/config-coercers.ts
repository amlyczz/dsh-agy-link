// Pure enum and scalar coercers shared by config resolution and env overrides.
import type { AuthMode, PoolFallbackOrder, PoolSelectionPolicy } from './routing-types.ts'
import type { AgyTransportMode, PermissionMode, TranslateDisplayMode, WarmupWindowMode } from './types/config.ts'
import { validateHttpBaseUrl } from './proxy-validate.ts'

const PERMISSION_MODES: readonly PermissionMode[] = ['skip', 'auto', 'plan', 'accept-edits']

export function asMode(v: unknown): PermissionMode | undefined {
  return typeof v === 'string' && (PERMISSION_MODES as readonly string[]).includes(v)
    ? (v as PermissionMode)
    : undefined
}

export function asTransport(v: unknown): AgyTransportMode | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim().toLowerCase()
  return s === 'cli' || s === 'acp' ? s : undefined
}

export function asTranslateDisplay(v: unknown): TranslateDisplayMode | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim().toLowerCase()
  return s === 'card' || s === 'replace' ? s : undefined
}

export function asWarmupWindows(v: unknown): WarmupWindowMode | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim().toLowerCase()
  return s === 'weekly' || s === '5h' || s === 'both' ? s : undefined
}

export function asAuthMode(v: unknown): AuthMode | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim().toLowerCase()
  return s === 'google_pool' || s === 'pool_fallback' || s === 'gemini_api_key' || s === 'llm_gateway' || s === 'gateway_fallback'
    ? s
    : undefined
}

export function asPoolFallbackOrder(v: unknown): PoolFallbackOrder | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim().toLowerCase()
  return s === 'credits_then_key' || s === 'key_then_credits' ? s : undefined
}

export function asPoolSelectionPolicy(v: unknown): PoolSelectionPolicy | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim().toLowerCase()
  return s === 'expiry_first' || s === 'manual_order' ? s : undefined
}

const AUTO_COMPACT_RE = /^(?:\d+(?:\.\d+)?[KkMm]|\d+(?:\.\d+)?%|\d+)$/

export function asAutoCompactOverride(v: unknown): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 0 ? String(Math.floor(v)) : ''
  if (typeof v !== 'string') return undefined
  if (/[\r\n\0]/.test(v)) return undefined
  const t = v.trim()
  if (t === '') return ''
  return AUTO_COMPACT_RE.test(t) ? t : undefined
}

export function asGeminiBaseUrl(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return validateHttpBaseUrl(t, 'geminiBaseUrl') === null ? t : undefined
}

export function asGatewayUrl(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return validateHttpBaseUrl(t, 'gatewayUrl') === null ? t : undefined
}
