// Pure quota-bucket decisions shared by the quota service: family merging,
// dedicated-Argon-group detection, orphaned-cooldown release, window matching
// and the unmetered-5h placeholder check. No I/O, no service state.
import type { FamilyQuotaInfo, ModelFamily } from '../../common/pool-types.ts'
export {
  computeQuotaPacing,
  FIVE_HOUR_WINDOW_MS,
  WEEKLY_WINDOW_MS,
  type QuotaPaceStatus,
  type QuotaPacing,
} from '../../common/quota-pacing.ts'

/**
 * When the quota-summary endpoint transiently fails, per-model fallback
 * data carries a SINGLE window (sometimes the weekly one) and no weekly
 * fields. Overwriting a previously COMPLETE family entry with that partial
 * shape dropped weeklyFraction to none and put wrong-window numbers into
 * the 5h row (observed: 5h=100% / reset a week out / weekly missing).
 * Rule: last-known-good complete data always wins over partial fallback.
 */
export function mergeFallbackFamilyQuota(
  prev: FamilyQuotaInfo | undefined,
  fallback: FamilyQuotaInfo,
): FamilyQuotaInfo {
  if (prev && typeof prev.remainingFraction === 'number') return prev
  return fallback
}

/** Minimal shape of the quota groups `retrieveUserQuotaSummary` returns. */
export interface QuotaGroupShape {
  displayName?: string
  description?: string
  buckets?: readonly { bucketId?: string; displayName?: string }[]
}

/**
 * True when any returned group is the dedicated Argon bucket.
 *
 * The backend stops emitting that group once the plan folds Argon into the
 * larger Gemini bucket (Ultra). From then on the family is governed by the
 * shared bucket, so a cooldown recorded against the retired pool — e.g. a 429
 * taken minutes before an upgrade — must not keep blocking the family for days.
 */
export function summaryHasArgonGroup(groups: readonly QuotaGroupShape[]): boolean {
  return groups.some((group) => {
    // A dedicated pool is proven by the GROUP NAME or by its bucket ids. The
    // description is NOT evidence: agy 1.5.12 makes the plain `Gemini Models`
    // group describe itself as "Models within this group: Gemini 4 Neon, Gemini
    // 4 Carbon, Gemini 4 Argon, …", so matching it classified the shared Gemini
    // pool as a dedicated Argon pool (2026-11-19).
    const fields: (string | undefined)[] = [group.displayName]
    for (const bucket of group.buckets ?? []) fields.push(bucket.bucketId, bucket.displayName)
    return fields.some((value) => typeof value === 'string' && value.toLowerCase().includes('argon'))
  })
}

/**
 * True when any authoritative summary group covers the `anthropic` (Claude) family.
 *
 * Explicit group/member taxonomy (`thirdPartyFamiliesForGroup`) wins whenever it
 * returns a nonempty family list, so a GPT-only member list under a legacy title
 * with `3p-*` buckets is never overridden back to Anthropic. Bucket-level checks
 * only inspect explicit `claude`/`anthropic` markers when group metadata carries
 * no family list (e.g. legacy top-level `summary.buckets`).
 */
export function summaryHasAnthropicGroup(groups: readonly QuotaGroupShape[]): boolean {
  return groups.some((group) => {
    const dName = (group.displayName ?? '').toLowerCase()
    const desc = (group.description ?? '').toLowerCase()
    const hasArgonBucket = (group.buckets ?? []).some(
      (b) => (b.bucketId ?? '').toLowerCase().includes('argon') || (b.displayName ?? '').toLowerCase().includes('argon'),
    )
    if (dName.includes('argon') || hasArgonBucket) return false
    if (dName.includes('gemini') || desc.includes('gemini')) return false
    const explicitFamilies = thirdPartyFamiliesForGroup(group.displayName, group.description)
    if (explicitFamilies.length > 0) return explicitFamilies.includes('anthropic')
    return (group.buckets ?? []).some((b) => {
      const fields = `${b.bucketId ?? ''} ${b.displayName ?? ''}`.toLowerCase()
      return fields.includes('claude') || fields.includes('anthropic')
    })
  })
}

function groupHasRecognizedTaxonomy(group: QuotaGroupShape): boolean {
  const dName = (group.displayName ?? '').toLowerCase()
  const desc = (group.description ?? '').toLowerCase()
  const hasArgonBucket = (group.buckets ?? []).some(
    (b) => (b.bucketId ?? '').toLowerCase().includes('argon') || (b.displayName ?? '').toLowerCase().includes('argon'),
  )
  if (dName.includes('argon') || hasArgonBucket) return true
  if (dName.includes('gemini') || desc.includes('gemini')) return true
  if (thirdPartyFamiliesForGroup(group.displayName, group.description).length > 0) return true
  return (group.buckets ?? []).some((b) => {
    const fields = `${b.bucketId ?? ''} ${b.displayName ?? ''}`.toLowerCase()
    return fields.includes('claude') || fields.includes('anthropic') || fields.includes('gpt') || fields.includes('openai')
  })
}

/**
 * True when a REST summary carries explicit, complete (`buckets.length > 0`),
 * recognized `groups[]` and none of them cover `anthropic` (Claude). Legacy
 * top-level `summary.buckets` payloads, empty-bucket groups, or unrecognized
 * group taxonomies return `false` so cached Claude quota is never deleted on an
 * ambiguous or partial response.
 */
export function summaryAuthoritativelyOmitsAnthropic(
  summary: { groups?: readonly QuotaGroupShape[]; buckets?: readonly unknown[] } | null | undefined,
  summaryGroups: readonly QuotaGroupShape[],
): boolean {
  if (!Array.isArray(summary?.groups) || summary.groups.length === 0) return false
  if (summaryGroups.length === 0) return false
  if (!summaryGroups.every((g) => Array.isArray(g.buckets) && g.buckets.length > 0 && groupHasRecognizedTaxonomy(g))) {
    return false
  }
  return !summaryHasAnthropicGroup(summaryGroups)
}


/** True when any authoritative summary group covers the `openai` (GPT) family. */
export function summaryHasOpenaiGroup(groups: readonly QuotaGroupShape[]): boolean {
  return groups.some((group) => {
    const dName = (group.displayName ?? '').toLowerCase()
    const desc = (group.description ?? '').toLowerCase()
    const hasArgonBucket = (group.buckets ?? []).some(
      (b) => (b.bucketId ?? '').toLowerCase().includes('argon') || (b.displayName ?? '').toLowerCase().includes('argon'),
    )
    if (dName.includes('argon') || hasArgonBucket) return false
    if (dName.includes('gemini') || desc.includes('gemini')) return false
    const explicitFamilies = thirdPartyFamiliesForGroup(group.displayName, group.description)
    if (explicitFamilies.length > 0) return explicitFamilies.includes('openai')
    return (group.buckets ?? []).some((b) => {
      const fields = `${b.bucketId ?? ''} ${b.displayName ?? ''}`.toLowerCase()
      return fields.includes('gpt') || fields.includes('openai')
    })
  })
}

/**
 * True when a REST summary carries explicit, complete (`buckets.length > 0`),
 * recognized `groups[]` and none of them cover `openai` (GPT). Mirrors the
 * Anthropic guard so a partial/ambiguous summary can never delete cached GPT
 * quota rows.
 */
export function summaryAuthoritativelyOmitsOpenai(
  summary: { groups?: readonly QuotaGroupShape[]; buckets?: readonly unknown[] } | null | undefined,
  summaryGroups: readonly QuotaGroupShape[],
): boolean {
  if (!Array.isArray(summary?.groups) || summary.groups.length === 0) return false
  if (summaryGroups.length === 0) return false
  if (!summaryGroups.every((g) => Array.isArray(g.buckets) && g.buckets.length > 0 && groupHasRecognizedTaxonomy(g))) {
    return false
  }
  return !summaryHasOpenaiGroup(summaryGroups)
}

/**
 * Decide whether a family's cooldown belongs to a quota bucket that no longer exists.
 *
 * A cooldown is recorded against the pool that produced the 429. A plan change can
 * retire that pool — a Pro → Ultra upgrade folds Argon into the larger Gemini bucket
 * and the backend stops emitting the `Gemini 4 Argon` group — leaving a cooldown that
 * blocks the family until a reset that no longer applies:
 *
 *   All Antigravity accounts are unavailable: no account can serve argon right now
 *   (1 in cooldown) (earliest reset in 345338s)
 *
 * `groupSeenBefore` is what keeps this from firing on accounts that never had the
 * group at all (free tier, or any plan without an Argon bucket): their argon
 * cooldowns come from genuine 429s and must survive.
 */
export function shouldReleaseOrphanedCooldown(state: {
  summaryAuthoritative: boolean
  groupPresent: boolean
  groupSeenBefore: boolean
  hasCooldown: boolean
  /**
   * The account provably cannot serve this family any more (e.g. Argon has no
   * model/quota evidence at all on a Free-tier account). A cooldown for a
   * family the account can never serve is dead state: eligibility already
   * returns `unsupported` before it looks at the cooldown, so releasing it
   * cannot change scheduling — it only stops the console rendering a phantom
   * "Argon · — · 冷却中" row (reported 2026-12-04).
   */
  familyImpossible?: boolean
}): boolean {
  if (!state.summaryAuthoritative || state.groupPresent || !state.hasCooldown) return false
  return state.groupSeenBefore || state.familyImpossible === true
}

/**
 * Pick the family fraction when this poll's summary carried no group for it.
 *
 * An *authoritative* summary (at least one group returned) means the absence is
 * real: the family lost its own bucket — a Pro → Ultra upgrade folds the
 * separate Argon pool into the larger Gemini bucket, and the backend then stops
 * reporting a `Gemini 4 Argon` group entirely while `fetchAvailableModels`
 * keeps listing the argon models with fresh per-model fractions. Keeping the
 * last-known-good row there would freeze a dead window on screen (0%, a reset
 * time from the previous tier).
 *
 * A failed or empty summary is the case `mergeFallbackFamilyQuota` protects:
 * nothing authoritative arrived, so the previous complete value stays.
 */
export function pickFamilyQuota(
  prev: FamilyQuotaInfo | undefined,
  fresh: FamilyQuotaInfo,
  summaryAuthoritative: boolean,
): FamilyQuotaInfo {
  return summaryAuthoritative ? fresh : mergeFallbackFamilyQuota(prev, fresh)
}

/** How close two ISO reset stamps must be to name the SAME quota window. */
export const QUOTA_WINDOW_MATCH_TOLERANCE_MS = 5 * 60_000

/**
 * A reset this far in the future cannot still belong to the rolling 5-hour
 * window: a live 5h bucket always resets within 5 hours of now (the backend may
 * add a little clock skew, never a day). Anything farther out is the WEEKLY
 * window, which is the only window a free-tier account has.
 */
export const WEEKLY_WINDOW_MIN_RESET_MS = 6 * 3600_000

/** True when `resetTime` can only be a weekly (7-day) quota boundary. */
export function looksLikeWeeklyWindow(resetTime?: string, now = Date.now()): boolean {
  if (typeof resetTime !== 'string' || resetTime.trim() === '') return false
  const at = Date.parse(resetTime)
  if (!Number.isFinite(at)) return false
  return at - now > WEEKLY_WINDOW_MIN_RESET_MS
}

/**
 * Move a weekly reading out of the 5-hour slot.
 *
 * `fetchAvailableModels` reports per-model `quotaInfo` with NO window label, so
 * the writer has to decide which row a reading belongs to. When the summary
 * endpoint is refused (free tier) there is nothing to match it against, and the
 * old fallback filed the WEEKLY number under the 5-hour row. On screen that is
 * "5 小时额度 100% · 周额度 (empty) · reset 6 days out" pinned to a Pro badge —
 * numbers that describe no bucket at all (live 2026-11-23/24 on the primary
 * account of `session-e778203d`).
 *
 * Migration for already-persisted rows: a 5h row whose reset is weekly-shaped,
 * and which either has no weekly row or has a weekly row describing the SAME
 * window, is that mis-filing. Move the number to the weekly slot; a genuine 5h
 * row always resets inside 5 hours and is left untouched.
 */
export function undoWeeklyInFiveHourSlot(
  row: FamilyQuotaInfo | undefined,
  now = Date.now(),
): FamilyQuotaInfo | undefined {
  if (row === undefined) return undefined
  if (typeof row.remainingFraction !== 'number') return row
  if (!looksLikeWeeklyWindow(row.resetTime, now)) return row
  const duplicateWindow = typeof row.weeklyFraction !== 'number'
    || sameQuotaWindow(row.resetTime, row.weeklyResetTime)
  if (!duplicateWindow) return row
  return {
    ...row,
    remainingFraction: undefined,
    resetTime: undefined,
    weeklyFraction: row.weeklyFraction ?? row.remainingFraction,
    weeklyResetTime: row.weeklyFraction === undefined ? row.resetTime : row.weeklyResetTime,
  }
}

/**
 * Detects whether a 5-hour quota bucket from retrieveUserQuotaSummary is an
 * unmetered placeholder (remainingFraction = 1.0 and resetTime = now + ~5h).
 * In unmetered environments (e.g. Cloud Code PA prod for free tier), the window
 * never starts billing and stays frozen at 100% forever.
 */
export function isStale5hBucket(remainingFraction?: number, resetTime?: string, now = Date.now()): boolean {
  if (remainingFraction !== 1 || !resetTime) return false
  const resetMs = Date.parse(resetTime) - now
  return resetMs > 4.5 * 3600_000 && resetMs < 5.2 * 3600_000
}

/**
 * True when two reset stamps point at the same quota window.
 *
 * `fetchAvailableModels` returns a per-model `quotaInfo` with NO window label:
 * for some accounts it carries the 5-hour bucket, for others the WEEKLY bucket
 * (live: daoxzeex@gmail.com reports the weekly fraction + weekly reset on every
 * Gemini model). The only reliable discriminator is the reset instant — it
 * matches exactly one of the `retrieveUserQuotaSummary` buckets.
 */
export function sameQuotaWindow(a?: string, b?: string, toleranceMs = QUOTA_WINDOW_MATCH_TOLERANCE_MS): boolean {
  if (!a || !b) return false
  const ta = Date.parse(a)
  const tb = Date.parse(b)
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return false
  return Math.abs(ta - tb) <= toleranceMs
}

const GROUP_MODEL_LIST_RE = /models\s+within\s+this\s+group\s*:\s*(.+)/i

/**
 * Resolve which third-party families (`anthropic` / `openai`) belong to a 3P
 * quota group.
 *
 * Upstream keeps the legacy group title ("Claude and GPT models") even after
 * retiring GPT-OSS, while its description enumerates the actual live members:
 *   "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5"
 *
 * When the description explicitly enumerates group members, trust that list so
 * a Claude-only group does not synthesize a phantom `openai` bucket (which
 * would then make warmup probe the retired `gpt-oss-120b-medium`). When no
 * explicit member list is present, fall back to the group name/description.
 */
export function thirdPartyFamiliesForGroup(
  name: string | undefined,
  description: string | undefined,
): Array<'anthropic' | 'openai'> {
  const n = (name ?? '').toLowerCase()
  const d = (description ?? '').toLowerCase()
  const memberMatch = GROUP_MODEL_LIST_RE.exec(d)
  if (memberMatch?.[1]) {
    const members = memberMatch[1]
    const out: Array<'anthropic' | 'openai'> = []
    if (members.includes('claude')) out.push('anthropic')
    if (members.includes('gpt') || members.includes('openai')) out.push('openai')
    if (out.length > 0) return out
  }
  const hasClaude = n.includes('claude') || d.includes('claude')
  const hasGpt = n.includes('gpt') || d.includes('gpt') || n.includes('openai') || d.includes('openai')
  if (hasClaude && hasGpt) return ['anthropic', 'openai']
  if (hasClaude) return ['anthropic']
  if (hasGpt) return ['openai']
  return []
}

/**
 * True when a quota group's description explicitly enumerates its member models
 * ("Models within this group: ...") and omits `family`.
 */
export function quotaDescriptionOmitsFamily(
  family: ModelFamily,
  description: string | undefined,
): boolean {
  if (family !== 'openai' && family !== 'anthropic') return false
  if (typeof description !== 'string' || description.trim() === '') return false
  const memberMatch = GROUP_MODEL_LIST_RE.exec(description)
  if (!memberMatch?.[1]) return false
  const members = memberMatch[1].toLowerCase()
  if (family === 'openai') {
    return !members.includes('gpt') && !members.includes('openai')
  }
  return !members.includes('claude')
}
