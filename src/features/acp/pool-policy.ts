// Eviction and idle-TTL policies extracted from AcpSessionPool so pool.ts stays
// well below the 600-line file budget.

export const BRIDGED_SCOPE_MARKER = '|scope:'
export const BRIDGED_SESSION_MARKER = '|session:'
export const DEFAULT_ACP_IDLE_TTL_MS = 15 * 60_000

export interface PoolVictimCandidate {
  lastUsedAt: number
  isBusy: boolean
  hasActivePrompt?: () => boolean
}

/**
 * Pick one idle candidate to evict when the ACP pool is at capacity.
 *
 * Non-scoped processes keep strict LRU priority so existing unscoped eviction
 * tests and semantics do not change. When every resident process is a bridged
 * (`|scope:`) session, allow up to `maxBridgedProcesses` (at least 4, keeping
 * multi-session parallel chats warm), then evict the oldest idle unretained
 * bridged peer instead of growing unboundedly. Busy or retained peers are
 * never evicted.
 */
export function pickPoolCapacityVictim<T extends PoolVictimCandidate>(
  entries: Iterable<[string, T]>,
  opts: {
    maxProcesses: number
    maxBridgedProcesses?: number
    size: number
    isRetained: (p: T) => boolean
    isBusy?: (p: T) => boolean
  },
): string | null {
  let oldestFree: string | null = null
  let oldestFreeAt = Infinity
  let oldestAny: string | null = null
  let oldestAnyAt = Infinity
  let oldestScopedFree: string | null = null
  let oldestScopedFreeAt = Infinity

  for (const [k, p] of entries) {
    if (p.isBusy || p.hasActivePrompt?.() === true || opts.isBusy?.(p) === true) continue
    if (k.includes(BRIDGED_SCOPE_MARKER) || k.includes(BRIDGED_SESSION_MARKER)) {
      if (!opts.isRetained(p) && p.lastUsedAt < oldestScopedFreeAt) {
        oldestScopedFreeAt = p.lastUsedAt
        oldestScopedFree = k
      }
      continue
    }
    if (p.lastUsedAt < oldestAnyAt) {
      oldestAnyAt = p.lastUsedAt
      oldestAny = k
    }
    if (!opts.isRetained(p) && p.lastUsedAt < oldestFreeAt) {
      oldestFreeAt = p.lastUsedAt
      oldestFree = k
    }
  }

  const unscoped = oldestFree ?? oldestAny
  if (unscoped !== null) return unscoped

  const bridgedCap = opts.maxBridgedProcesses ?? Math.max(4, opts.maxProcesses)
  if (opts.size >= bridgedCap) return oldestScopedFree
  return null
}

/**
 * Compute ACP idle TTL: honor an explicit test override first, otherwise bound
 * the default 15-minute TTL by `agyIdleKillMs` when configured lower (> 0).
 */
export function effectiveAcpIdleTtlMs(
  explicitIdleTtlMs: number | undefined,
  agyIdleKillMs: number | undefined,
): number {
  if (explicitIdleTtlMs !== undefined) return explicitIdleTtlMs
  if (agyIdleKillMs !== undefined && agyIdleKillMs > 0 && agyIdleKillMs < DEFAULT_ACP_IDLE_TTL_MS) {
    return agyIdleKillMs
  }
  return DEFAULT_ACP_IDLE_TTL_MS
}
