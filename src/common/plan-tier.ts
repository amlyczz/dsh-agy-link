// Pure plan/tier inference for Google Antigravity accounts (Free / Pro / Ultra / Enterprise).
// Zero network calls: derives the subscription tier strictly from the already-fetched
// `agy -p /usage` groups, `retrieveUserQuotaSummary` groups, model catalog and
// `quotaUnavailable` marker. Lives in `common/` so both host and client can share it.
import type {
  AccountPlanTier,
  AccountPlanTierSource,
  FamilyQuotaInfo,
  ManagedAccount,
  ModelFamily,
  QuotaUnavailableState,
} from './pool-types.ts'

export interface PlanTierGroupLike {
  name?: string
  displayName?: string
  description?: string
  buckets?: readonly {
    id?: string
    bucketId?: string
    name?: string
    displayName?: string
    window?: string
    remainingFraction?: number
    resetTime?: string
  }[]
}

function groupName(g: PlanTierGroupLike): string {
  return (g.name ?? g.displayName ?? '').toLowerCase()
}

function groupDesc(g: PlanTierGroupLike): string {
  return (g.description ?? '').toLowerCase()
}

function isDedicatedArgonGroup(g: PlanTierGroupLike): boolean {
  if (groupName(g).includes('argon')) return true
  return (g.buckets ?? []).some((b) => {
    const id = (b.id ?? b.bucketId ?? '').toLowerCase()
    const dn = (b.name ?? b.displayName ?? '').toLowerCase()
    return id.includes('argon') || dn.includes('argon')
  })
}

function isGeminiGroup(g: PlanTierGroupLike): boolean {
  if (isDedicatedArgonGroup(g)) return false
  return groupName(g).includes('gemini') || groupDesc(g).includes('gemini')
}

/**
 * The UNMETERED 5-hour placeholder a free-tier account reports: frozen at 100%
 * with a reset that is always ~5h away. It is not a paid window — reading it as
 * one badged a free account "Pro" purely because of the placeholder
 * (2026-11-23). A real 5-hour window that has been used is < 100%.
 */
function isUnmetered5hPlaceholder(q: FamilyQuotaInfo | undefined, now: number): boolean {
  if (typeof q?.remainingFraction !== 'number' || q.remainingFraction < 0.999) return false
  if (typeof q.resetTime !== 'string' || q.resetTime === '') return false
  const refNow = typeof q.updatedAt === 'number' && Number.isFinite(q.updatedAt) && q.updatedAt > 0
    ? q.updatedAt
    : now
  const ms = Date.parse(q.resetTime) - refNow
  return ms > 4.5 * 3_600_000 && ms < 5.2 * 3_600_000
}

/** True when a resetTime string encodes the Unix epoch-0 sentinel (`1970-01-01`). */
export function isEpochZeroReset(resetTime?: string): boolean {
  if (typeof resetTime !== 'string' || resetTime.trim() === '') return false
  const ms = Date.parse(resetTime)
  return Number.isFinite(ms) && ms <= 86_400_000
}

function hasFiveHourBucket(g: PlanTierGroupLike): boolean {
  return (g.buckets ?? []).some((b) => {
    const w = (b.window ?? b.id ?? b.bucketId ?? '').toLowerCase()
    const is5hName = w.includes('5h') || w.includes('five_hour') || w.includes('5-hour') || w.includes('five')
    return is5hName && !isEpochZeroReset(b.resetTime)
  })
}

function isPaidQuota5h(q: FamilyQuotaInfo | undefined, now: number): boolean {
  if (!q || typeof q.remainingFraction !== 'number') return false
  if (isEpochZeroReset(q.resetTime)) return false
  return !isUnmetered5hPlaceholder(q, now)
}

function hasWeeklyBucket(g: PlanTierGroupLike): boolean {
  return (g.buckets ?? []).some((b) => {
    const w = (b.window ?? b.id ?? b.bucketId ?? '').toLowerCase()
    return w.includes('week')
  })
}

export interface PlanTierEvidence {
  /** Argon has its OWN group/bucket (Pro splits Argon into a separate weekly bucket). */
  argonDedicated: boolean
  /** A 5-hour rolling window exists. Free accounts are weekly-ONLY. */
  has5h: boolean
  hasWeekly: boolean
}

/**
 * Collect the tier-defining evidence from groups + quotas. Exported for reconciliation.
 *
 * WHY THERE IS NO "Argon is folded into the Gemini pool" EVIDENCE ANY MORE
 * (2026-11-24): that fold used to be proven by the shared Gemini group's
 * description listing Argon as a member, or by Argon models appearing in the
 * catalog. Since agy 1.5.12 the plain `Gemini Models` group enumerates its
 * members for EVERY paid plan ("… Gemini 4 Argon …", see #130), and every paid
 * account's model catalog lists the Argon models — so that signal is true for
 * Pro and Ultra alike. It badged six Pro accounts "Ultra" on the reporting
 * machine (all of them carried the identical description). A description can
 * never distinguish the two, so neither can this function: Ultra now requires a
 * real licence read (see `inferAccountPlanTier`).
 */
function quotaUpdatedAt(q: FamilyQuotaInfo | undefined): number {
  return typeof q?.updatedAt === 'number' && Number.isFinite(q.updatedAt) && q.updatedAt > 0 ? q.updatedAt : 0
}

/**
 * True when a non-Google sibling family row carries genuine 5-hour evidence
 * that should not be masked by a weekly-only `quotas.google` row:
 * - Strictly older (`ts < googleTs`): ignored (leftover pre-downgrade row).
 * - Strictly newer (`ts > googleTs`): any paid 5h reading counts (e.g. Free -> Paid upgrade).
 * - Equal timestamp (`ts === googleTs`, including legacy rows where both omit `updatedAt`):
 *   active/dated 5h readings count (`remainingFraction < 0.999` or non-empty `resetTime`),
 *   while an undated 100% dummy placeholder (`{ remainingFraction: 1 }` on Plus REST summaries) does not.
 */
function hasLiveSibling5h(
  quotas: Partial<Record<ModelFamily, FamilyQuotaInfo>>,
  now: number,
): boolean {
  const googleTs = quotaUpdatedAt(quotas.google)
  for (const [fam, q] of Object.entries(quotas)) {
    if (fam === 'google' || !q || !isPaidQuota5h(q, now)) continue
    const ts = quotaUpdatedAt(q)
    if (ts > googleTs) return true
    if (ts === googleTs) {
      const hasReset = typeof q.resetTime === 'string' && q.resetTime.trim() !== ''
      if (q.remainingFraction! < 0.999 || hasReset) return true
    }
  }
  return false
}

function hasLiveSiblingWeekly(quotas: Partial<Record<ModelFamily, FamilyQuotaInfo>>): boolean {
  const googleTs = quotaUpdatedAt(quotas.google)
  for (const [fam, q] of Object.entries(quotas)) {
    if (fam === 'google' || !q || typeof q.weeklyFraction !== 'number') continue
    if (quotaUpdatedAt(q) >= googleTs) return true
  }
  return false
}

export function collectPlanTierEvidence(input: {
  groups?: readonly PlanTierGroupLike[]
  quotas?: Partial<Record<ModelFamily, FamilyQuotaInfo>>
  dedicatedGroups?: readonly ModelFamily[]
  modelIds?: readonly string[]
  /** Clock for placeholder detection; defaults to now. */
  now?: number
}): PlanTierEvidence {
  const groups = input.groups ?? []
  const now = input.now ?? Date.now()
  const quotas = input.quotas ?? {}

  const googleTs = quotaUpdatedAt(quotas.google)
  const googleDesc = (quotas.google?.description ?? '').toLowerCase()
  const googleVetoArgon = /gemini\s*4|hydrogen/i.test(googleDesc) && !googleDesc.includes('argon')
  const liveArgonQuota = quotas.argon !== undefined && !googleVetoArgon && quotaUpdatedAt(quotas.argon) >= googleTs
  const argonDedicated =
    groups.some(isDedicatedArgonGroup) ||
    liveArgonQuota ||
    (!googleVetoArgon && input.dedicatedGroups?.includes('argon') === true)

  const geminiGroup = groups.find(isGeminiGroup)
  const hasGoogleQuota =
    typeof quotas.google?.remainingFraction === 'number' ||
    typeof quotas.google?.weeklyFraction === 'number'

  const has5h = geminiGroup
    ? hasFiveHourBucket(geminiGroup)
    : groups.length > 0
      ? groups.some((g) => hasFiveHourBucket(g)) || isPaidQuota5h(quotas.google, now)
      : hasGoogleQuota
        ? isPaidQuota5h(quotas.google, now) || hasLiveSibling5h(quotas, now)
        : Object.values(quotas).some((q) => isPaidQuota5h(q, now))
  const hasWeekly = geminiGroup
    ? hasWeeklyBucket(geminiGroup)
    : groups.length > 0
      ? groups.some((g) => hasWeeklyBucket(g)) || typeof quotas.google?.weeklyFraction === 'number'
      : hasGoogleQuota
        ? typeof quotas.google?.weeklyFraction === 'number' || hasLiveSiblingWeekly(quotas)
        : Object.values(quotas).some((q) => typeof q?.weeklyFraction === 'number')

  return { argonDedicated, has5h, hasWeekly }
}

/** True when groups or persisted quotas contain genuine paid 5-hour quota evidence. */
export function hasPaidFiveHourEvidence(input: {
  groups?: readonly PlanTierGroupLike[]
  quotas?: Partial<Record<ModelFamily, FamilyQuotaInfo>>
  now?: number
}): boolean {
  return collectPlanTierEvidence(input).has5h
}

export function inferAccountPlanTier(input: {
  groups?: readonly PlanTierGroupLike[]
  quotas?: Partial<Record<ModelFamily, FamilyQuotaInfo>>
  dedicatedGroups?: readonly ModelFamily[]
  quotaUnavailable?: QuotaUnavailableState
  modelIds?: readonly string[]
  /** Clock for placeholder detection; defaults to now. */
  now?: number
}): AccountPlanTier | undefined {
  const groups = input.groups ?? []

  for (const g of groups) {
    const combined = `${groupName(g)} ${groupDesc(g)}`
    if (/\b(?:enterprise|business|workspace)\b/i.test(combined)) return 'enterprise'
  }

  const ev = collectPlanTierEvidence(input)

  // Free = weekly-only, or an explicit refusal with no paid window in evidence.
  // A 5-hour window is the paid marker: no free account has one.
  if (input.quotaUnavailable?.reason === 'no_summary_access' && !ev.has5h) return 'free'

  // A dedicated Argon bucket is Pro's defining marker (Pro splits Argon into its
  // own weekly pool). There is deliberately NO `ultra` inference here: on agy
  // 1.5.15 the quota summary carries no separate Argon group for ANY paid
  // account, `/usage` reports no tier field at all, and the shared Gemini group
  // enumerates "Gemini 4 Argon" for Pro and Ultra alike — so every price signal
  // the plugin can read is identical for the two plans. Guessing "Ultra" from it
  // badged six Pro accounts as Ultra (2026-11-24). The real tier only exists in
  // the Antigravity licence service (`:fetchLicenses` / `currentTier`), which
  // this plugin does not probe; a paid account is therefore reported as Pro,
  // which is both the common plan and the conservative answer.
  if (ev.argonDedicated) return 'pro'

  // Any paid 5-hour window without Argon evidence is a Pro subscription. Do NOT
  // call a Flash-only Gemini group free: Flash models ship on paid plans too,
  // and the account in front of us carries a 5h window, which Free never has.
  if (ev.has5h) return 'pro'
  if (ev.hasWeekly) return 'free'

  return undefined
}

function extractTierRecord(payload: unknown): { id: string; name: string } | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null
  const obj = payload as Record<string, unknown>
  const hasMeta = '_meta' in obj || 'meta' in obj
  let candidate: unknown = obj
  if (hasMeta) {
    const meta = obj._meta ?? obj.meta
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return null
    const agy = (meta as Record<string, unknown>).antigravity
    if (agy === null || typeof agy !== 'object' || Array.isArray(agy)) return null
    candidate = (agy as Record<string, unknown>).tier
  }
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return null
  const rec = candidate as Record<string, unknown>
  const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : ''
  const name = typeof rec.name === 'string' ? rec.name.trim().toLowerCase() : ''
  if (id === '' && name === '') return null
  return { id, name }
}

/**
 * Parse an Antigravity subscription tier from an `agy acp` response
 * (`_meta.antigravity.tier`) or a direct `{ id, name }` tier object.
 */
export function parseAcpPlanTier(payload: unknown): AccountPlanTier | undefined {
  const rec = extractTierRecord(payload)
  if (!rec) return undefined
  const { id, name } = rec
  if (
    /(?:^|[-_])(?:enterprise|business|workspace|paygo)(?:$|[-_])|^gcp[-_]/.test(id) ||
    /\b(?:enterprise|business|workspace)\b/.test(name)
  ) {
    return 'enterprise'
  }
  if (/(?:^|[-_])ultra(?:$|[-_])/.test(id) || /\bultra\b/.test(name)) {
    return 'ultra'
  }
  if (/(?:^|[-_])plus(?:$|[-_])/.test(id) || /\bplus\b/.test(name)) {
    return 'plus'
  }
  if (/(?:^|[-_])(?:pro|standard)(?:$|[-_])/.test(id) || /\b(?:pro|standard)\b/.test(name)) {
    if (/(?:^|[-_])trial(?:$|[-_])/.test(id) || /\btrial\b/.test(name)) {
      return 'pro-trial'
    }
    return 'pro'
  }
  if (/(?:^|[-_])(?:free|legacy)(?:$|[-_])/.test(id) || /\b(?:free|legacy)\b/.test(name)) {
    return 'free'
  }
  return undefined
}

/**
 * True when a PERSISTED tier is contradicted by the evidence in front of us, in
 * which case the stored value is stale and must be recomputed.
 *
 * Each tier has one defining marker, so an absent marker invalidates the tier:
 *  - `free` and `plus` (Antigravity Starter Quota) require "no 5-hour window",
 *  - `ultra` without `source === 'acp'` is always recomputed (legacy quota-guessed
 *    Ultra badges had no licence proof); ACP-verified Ultra stays valid unless the
 *    account clearly downgraded to free (`no_summary_access` with no 5h window).
 * Pro / Pro Trial / Enterprise are never auto-downgraded here without
 * `no_summary_access`: a weaker probe must not erase a tier that a richer probe
 * (CLI `/usage` or `agy acp`) legitimately detected.
 */
export function isStalePlanTier(
  tier: AccountPlanTier,
  ev: PlanTierEvidence,
  quotaUnavailable?: QuotaUnavailableState,
  source?: AccountPlanTierSource,
): boolean {
  if (tier === 'free') return ev.has5h
  if (tier === 'plus') return ev.has5h || quotaUnavailable?.reason === 'no_summary_access'
  if (tier === 'ultra') {
    return source === 'acp'
      ? quotaUnavailable?.reason === 'no_summary_access' && !ev.has5h
      : true
  }
  // A refused summary on an account with NO 5-hour window is the free-tier
  // shape, so a persisted "pro" / "pro-trial" contradicts the evidence in front of us.
  if (tier === 'pro' || tier === 'pro-trial') return quotaUnavailable?.reason === 'no_summary_access' && !ev.has5h
  return false
}

/**
 * Resolve how `setAccountPlanTier` mutates `(planTier, planTierSource)`,
 * keeping ACP-verified `'ultra'`/`'pro-trial'`/`'plus'`/`'enterprise'` safe from
 * conservative quota inference while allowing ACP or real downgrades to update it.
 */
export function resolvePlanTierMutation(
  current: {
    planTier?: AccountPlanTier
    planTierSource?: AccountPlanTierSource
    quotaUnavailable?: QuotaUnavailableState
  },
  nextTier: AccountPlanTier | undefined,
  source: AccountPlanTierSource = 'inferred',
  opts?: { allowDowngrade?: boolean },
): { changed: boolean; planTier: AccountPlanTier | undefined; planTierSource: AccountPlanTierSource | undefined } {
  const normalized = nextTier === 'unknown' ? undefined : nextTier
  if (source === 'acp') {
    const planTierSource: AccountPlanTierSource | undefined = normalized === undefined ? undefined : 'acp'
    return {
      changed: current.planTier !== normalized || current.planTierSource !== planTierSource,
      planTier: normalized,
      planTierSource,
    }
  }
  const hasNoSummaryAccess = current.quotaUnavailable?.reason === 'no_summary_access'
  const allowDowngrade = opts?.allowDowngrade === true || hasNoSummaryAccess
  if (current.planTierSource === 'acp') {
    if (normalized === current.planTier) {
      return { changed: false, planTier: current.planTier, planTierSource: current.planTierSource }
    }
    if (normalized === 'free') {
      // Plus shares the exact same weekly-only `/usage` shape as Free; only an
      // authoritative ACP read or `no_summary_access` proves a Plus -> Free downgrade.
      const canDowngradeToFree = current.planTier === 'plus' ? hasNoSummaryAccess : allowDowngrade
      if (canDowngradeToFree) {
        return { changed: true, planTier: 'free', planTierSource: undefined }
      }
    }
    if ((current.planTier === 'free' || current.planTier === 'plus') && (normalized === 'pro' || normalized === 'enterprise')) {
      return { changed: true, planTier: normalized, planTierSource: undefined }
    }
    return { changed: false, planTier: current.planTier, planTierSource: current.planTierSource }
  }
  if ((current.planTier === 'pro' || current.planTier === 'pro-trial' || current.planTier === 'enterprise') && normalized === 'free' && !allowDowngrade) {
    return { changed: false, planTier: current.planTier, planTierSource: current.planTierSource }
  }
  const planTierSource: AccountPlanTierSource | undefined = undefined
  return {
    changed: current.planTier !== normalized || current.planTierSource !== planTierSource,
    planTier: normalized,
    planTierSource,
  }
}

export function resolveAccountPlanTier(
  acc: ManagedAccount,
  discoveredModelIds?: readonly string[],
): AccountPlanTier | undefined {
  // A tier the user pinned outranks everything.
  const pinned = acc.planTierOverride !== undefined && acc.planTierOverride !== 'unknown'
    ? acc.planTierOverride
    : undefined
  if (pinned !== undefined) return pinned
  const evidence = collectPlanTierEvidence({
    quotas: acc.quotas,
    dedicatedGroups: acc.dedicatedGroups,
    modelIds: discoveredModelIds,
  })
  const inferred = inferAccountPlanTier({
    quotas: acc.quotas,
    dedicatedGroups: acc.dedicatedGroups,
    quotaUnavailable: acc.quotaUnavailable,
    modelIds: discoveredModelIds,
  })
  const persisted = acc.planTier && acc.planTier !== 'unknown' ? acc.planTier : undefined
  if (persisted === undefined) return inferred
  // A stored tier that its own defining marker contradicts is stale (e.g. a
  // "free" badge on an account that clearly has a 5-hour paid window).
  if (isStalePlanTier(persisted, evidence, acc.quotaUnavailable, acc.planTierSource)) return inferred ?? persisted
  return persisted
}
