import { acpProcessLimit } from '../../common/acp-limits.ts'
import type { AcpPoolOptions } from './pool-types.ts'

export const BRIDGED_SCOPE_MARKER = '|scope:'
export const BRIDGED_SESSION_MARKER = '|session:'
export const DEFAULT_ACP_IDLE_TTL_MS = 15 * 60_000

export class AcpPoolCapacityError extends Error {}

/** Keep explicit constructor limits compatible with the original small pools.
 * Host-created pools read the current configuration on admission and sweep. */
export function poolLimits(opts: AcpPoolOptions) {
  const explicit = opts.maxProcesses !== undefined || opts.maxScopedProcesses !== undefined
  const soft = opts.maxProcesses ?? (explicit ? 4 : acpProcessLimit(opts.cfg().acpMaxProcesses))
  const bridged = opts.maxScopedProcesses ?? Math.max(4, soft)
  const warmGraceMs = opts.warmGraceMs ?? (explicit ? 0 : 90_000)
  const hard = Math.max(bridged * 2, bridged + 8, soft)
  return { soft, bridged, hard, warmGraceMs }
}

export function isBridged(key: string): boolean {
  return key.includes(BRIDGED_SCOPE_MARKER) || key.includes(BRIDGED_SESSION_MARKER)
}

export interface PoolVictimCandidate {
  lastUsedAt: number
  isBusy: boolean
  hasActivePrompt?: () => boolean
}

/**
 * Keep unscoped LRU and drain ordering. A bridge peer between tool calls
 * stays resident until it cools or admission hits the hard ceiling.
 * At that ceiling, moving a retained peer to draining would not free a slot.
 */
export function pickPoolCapacityVictim<T extends PoolVictimCandidate>(
  entries: Iterable<[string, T]>,
  opts: {
    limits: ReturnType<typeof poolLimits>
    atHardLimit: boolean
    size: number
    isRetained: (p: T) => boolean
    isBusy?: (p: T) => boolean
  },
): string | null {
  const now = Date.now()
  let oldestFree: string | null = null
  let oldestFreeAt = Infinity
  let oldestAny: string | null = null
  let oldestAnyAt = Infinity
  let oldestScopedFree: string | null = null
  let oldestScopedFreeAt = Infinity

  for (const [k, p] of entries) {
    if (p.isBusy || p.hasActivePrompt?.() === true || opts.isBusy?.(p) === true) continue
    if (isBridged(k)) {
      if (!opts.atHardLimit && (opts.size < opts.limits.bridged || now - p.lastUsedAt < opts.limits.warmGraceMs)) continue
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

  return oldestFree ?? (opts.atHardLimit ? null : oldestAny) ?? oldestScopedFree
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
