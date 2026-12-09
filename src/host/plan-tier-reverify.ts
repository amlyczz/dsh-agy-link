// When an ACP-verified plan tier is due to be verified again.
//
// `agy acp` is the only source that can tell Pro from Ultra (the quota summary
// is identical for both), so a tier it reported is authoritative — but not
// forever: subscriptions change. The background quota refresh runs hourly, and
// probing on every run would start an `agy acp` child per account per hour for
// an answer that rarely moves. This is the middle: verified accounts are asked
// again at most once per window, so an upgrade shows up within a day without a
// manual sync (issue #250), and nothing is probed more often than that.

/** How long an ACP-verified tier is trusted before the next background re-check. */
export const ACP_TIER_REVERIFY_MS = 24 * 60 * 60_000

/**
 * Negative-cache TTL after an `agy acp` tier probe returns `null` (transient
 * failure or missing metadata). Longer than the hourly background poll so
 * unattended refreshes do not respawn a failing probe every hour; `force=true`
 * bypasses this cache.
 */
export const ACP_TIER_FAIL_RETRY_MS = 6 * 60 * 60_000

export interface PlanTierReverify {
  /** True when `accountId` has never been verified, or its window has elapsed (checks persisted timestamp too). */
  (accountId: string, persistedVerifiedAt?: number): boolean
  /** Record that `accountId` was just verified by `agy acp`. */
  markVerified(accountId: string, capabilityKey?: string): void
  /** Record a failed (`null`) ACP probe for `accountId` so background polls back off. */
  markFailed(accountId: string, backoffMs?: number): void
  /** Record that the current CLI binary/version lacks `_meta.antigravity.tier` support. */
  markUnsupported(capabilityKey: string, backoffMs?: number): void
  /** True when background ACP probing is currently suppressed by per-account or capability negative cache. */
  isSuppressed(accountId: string, capabilityKey?: string): boolean
  /** True when `accountId` has already been ACP-verified in this host process. */
  verifiedInProcess(accountId: string): boolean
  /** True when a paid -> weekly-only downgrade probe already settled for `accountId` since the last paid `/usage`. */
  isDowngradeHandled(accountId: string): boolean
  /** Track whether the current weekly-only downgrade signal for `accountId` has already been handled by ACP. */
  setDowngradeHandled(accountId: string, handled: boolean): void
  /** Drop an account's state (it was removed from the pool). */
  forget(accountId: string): void
}

/** In-memory + persisted-timestamp per-account windows over an injectable clock. */
export function createPlanTierReverify(
  now: () => number = Date.now,
  windowMs = ACP_TIER_REVERIFY_MS,
  failBackoffMs = ACP_TIER_FAIL_RETRY_MS,
): PlanTierReverify {
  const verifiedAt = new Map<string, number>()
  const failedUntil = new Map<string, number>()
  const unsupportedUntil = new Map<string, number>()
  const downgradeHandled = new Set<string>()
  const isDue = (accountId: string, persistedVerifiedAt?: number): boolean => {
    const hasMem = verifiedAt.has(accountId)
    if (!hasMem && persistedVerifiedAt === undefined) return true
    const memAt = verifiedAt.get(accountId) ?? 0
    const latest = Math.max(memAt, persistedVerifiedAt ?? 0)
    return now() - latest >= windowMs
  }
  return Object.assign(isDue, {
    markVerified: (accountId: string, capabilityKey?: string) => {
      verifiedAt.set(accountId, now())
      failedUntil.delete(accountId)
      if (capabilityKey) unsupportedUntil.delete(capabilityKey)
      else unsupportedUntil.clear()
    },
    markFailed: (accountId: string, backoffMs = failBackoffMs) => {
      failedUntil.set(accountId, now() + backoffMs)
    },
    markUnsupported: (capabilityKey: string, backoffMs = windowMs) => {
      if (capabilityKey) unsupportedUntil.set(capabilityKey, now() + backoffMs)
    },
    isSuppressed: (accountId: string, capabilityKey?: string) => {
      const t = now()
      if (t < (failedUntil.get(accountId) ?? 0)) return true
      if (capabilityKey && t < (unsupportedUntil.get(capabilityKey) ?? 0)) return true
      return false
    },
    verifiedInProcess: (accountId: string) => verifiedAt.has(accountId),
    isDowngradeHandled: (accountId: string) => downgradeHandled.has(accountId),
    setDowngradeHandled: (accountId: string, handled: boolean) => {
      if (handled) downgradeHandled.add(accountId)
      else downgradeHandled.delete(accountId)
    },
    forget: (accountId: string) => {
      verifiedAt.delete(accountId)
      failedUntil.delete(accountId)
      downgradeHandled.delete(accountId)
    },
  })
}
