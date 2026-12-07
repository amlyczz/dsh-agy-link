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

export interface PlanTierReverify {
  /** True when `accountId` has never been verified, or its window has elapsed (checks persisted timestamp too). */
  (accountId: string, persistedVerifiedAt?: number): boolean
  /** Record that `accountId` was just verified by `agy acp`. */
  markVerified(accountId: string): void
  /** Drop an account's state (it was removed from the pool). */
  forget(accountId: string): void
}

/** In-memory + persisted-timestamp per-account windows over an injectable clock. */
export function createPlanTierReverify(now: () => number = Date.now, windowMs = ACP_TIER_REVERIFY_MS): PlanTierReverify {
  const verifiedAt = new Map<string, number>()
  const isDue = (accountId: string, persistedVerifiedAt?: number): boolean => {
    const hasMem = verifiedAt.has(accountId)
    if (!hasMem && persistedVerifiedAt === undefined) return true
    const memAt = verifiedAt.get(accountId) ?? 0
    const latest = Math.max(memAt, persistedVerifiedAt ?? 0)
    return now() - latest >= windowMs
  }
  return Object.assign(isDue, {
    markVerified: (accountId: string) => {
      verifiedAt.set(accountId, now())
    },
    forget: (accountId: string) => {
      verifiedAt.delete(accountId)
    },
  })
}
