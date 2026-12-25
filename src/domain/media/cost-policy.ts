// Pure Cost-Gate & capability-aware backend waterfall router.
// Enforces the hard boundary between zero-marginal-cost subscription tiers
// (`agy_oauth`, `gemini_app`) and pay-as-you-go API keys (`gemini_api_key`).

import type {
  MediaBackendId,
  MediaBackendPreference,
  MediaCapability,
  MediaCostTier,
} from '../../common/media-capability-types.ts'
import type { AuthMode } from '../../common/routing-types.ts'

export const CAPABILITY_BACKENDS: Readonly<Record<MediaCapability, readonly MediaBackendId[]>> = {
  image: ['agy_oauth', 'gemini_app', 'gemini_api_key'],
  video: ['gemini_app', 'gemini_api_key'],
  music: ['gemini_app', 'gemini_api_key'],
  deep_research: ['gemini_app', 'gemini_api_key'],
  tts: ['gemini_api_key'],
}

export function backendCostTier(backend: MediaBackendId): MediaCostTier {
  return backend === 'gemini_api_key' ? 'paid_api' : 'subscription'
}

export function backendSupportsCapability(backend: MediaBackendId, capability: MediaCapability): boolean {
  return CAPABILITY_BACKENDS[capability].includes(backend)
}

export interface CostPolicyInput {
  readonly capability: MediaCapability
  readonly authMode: AuthMode
  readonly paidMediaFallback: boolean
  readonly configuredOrder?: readonly MediaBackendId[]
  readonly explicitBackend?: MediaBackendPreference
  /** Which backends currently have at least one configured & runnable credential/driver. */
  readonly availableBackends: ReadonlySet<MediaBackendId>
}

export interface BackendWaterfallPlan {
  readonly permitted: readonly MediaBackendId[]
  readonly blockedPaidBackends: readonly MediaBackendId[]
  readonly reason?: 'PAID_FALLBACK_BLOCKED' | 'NO_BACKEND'
}

/**
 * Paid API tier (`gemini_api_key`) is authorized ONLY when:
 * 1) caller explicitly requested `backend: 'gemini_api_key'`, OR
 * 2) user globally selected `authMode === 'gemini_api_key'`, OR
 * 3) user explicitly opted into `paidMediaFallback: true`.
 */
export function isPaidApiAuthorized(opts: {
  readonly authMode: AuthMode
  readonly paidMediaFallback: boolean
  readonly explicitBackend?: MediaBackendPreference
}): boolean {
  return opts.explicitBackend === 'gemini_api_key'
    || opts.authMode === 'gemini_api_key'
    || opts.paidMediaFallback === true
}

/**
 * Resolve the ordered list of backends to attempt for a single media/research request.
 * Never silently places `gemini_api_key` into the waterfall unless the Cost Gate passes.
 */
export function resolveBackendWaterfall(input: CostPolicyInput): BackendWaterfallPlan {
  const supported = CAPABILITY_BACKENDS[input.capability]
  const paidAllowed = isPaidApiAuthorized({
    authMode: input.authMode,
    paidMediaFallback: input.paidMediaFallback,
    ...(input.explicitBackend ? { explicitBackend: input.explicitBackend } : {}),
  })

  let candidates: MediaBackendId[]
  if (input.explicitBackend && input.explicitBackend !== 'auto') {
    candidates = supported.includes(input.explicitBackend) ? [input.explicitBackend] : []
  } else {
    const baseOrder = input.configuredOrder && input.configuredOrder.length > 0
      ? input.configuredOrder
      : supported
    const merged: MediaBackendId[] = []
    for (const id of baseOrder) {
      if (supported.includes(id) && !merged.includes(id)) merged.push(id)
    }
    for (const id of supported) {
      if (!merged.includes(id)) merged.push(id)
    }
    // In `gemini_api_key` mode, prioritize the API key pool first unless explicitly ordered otherwise.
    if (input.authMode === 'gemini_api_key' && merged.includes('gemini_api_key') && !input.configuredOrder?.length) {
      candidates = ['gemini_api_key', ...merged.filter((id) => id !== 'gemini_api_key')]
    } else {
      candidates = merged
    }
  }

  const permitted: MediaBackendId[] = []
  const blockedPaidBackends: MediaBackendId[] = []
  for (const id of candidates) {
    if (!input.availableBackends.has(id)) continue
    if (backendCostTier(id) === 'paid_api' && !paidAllowed) {
      blockedPaidBackends.push(id)
      continue
    }
    permitted.push(id)
  }

  if (permitted.length === 0) {
    if (blockedPaidBackends.length > 0) {
      return { permitted, blockedPaidBackends, reason: 'PAID_FALLBACK_BLOCKED' }
    }
    return { permitted, blockedPaidBackends, reason: 'NO_BACKEND' }
  }
  return { permitted, blockedPaidBackends }
}
