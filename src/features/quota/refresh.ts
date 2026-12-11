// I/O orchestration for a single account's quota refresh: REST fetch fan-out,
// CLI-usage fallback, credential/slot ordering and pool mutations. All network
// calls, token resolution and pool side effects are injected; the returned
// family rows come from the pure parsers in src/domain/quota/parse.ts.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { extractHttpsActionUrlFromText } from '../../common/action-url.ts'
import type {
  AccountPlanTier,
  AccountPlanTierSource,
  BankedQuotaReset,
  FamilyQuotaInfo,
  ManagedAccount,
  ModelFamily,
  QuotaUnavailableReason,
  QuotaUnavailableState,
} from '../../common/pool-types.ts'
import {
  accountHasArgon,
  isArgonModel,
  isTerminalAuthError,
  isValidationRequiredAuthError,
  quotaSummarySuppressed,
} from '../../common/pool-types.ts'
import { hasPaidFiveHourEvidence } from '../../common/plan-tier.ts'
import { QUOTA_FREE_TIER_RETRY_MS, QUOTA_LICENSE_RETRY_MS, QUOTA_SUMMARY_REFUSED_RETRY_MS } from '../../common/timeouts.ts'
import { shouldReleaseOrphanedCooldown, summaryAuthoritativelyOmitsAnthropic, summaryHasArgonGroup } from '../../domain/quota/buckets.ts'
import { inferAccountPlanTier, type PlanTierGroupLike } from '../../domain/quota/tier.ts'
import type { QuotaSummaryFailure } from './http.ts'
import {
  buildFamilyQuotas,
  buildModelsCatalog,
  keepDrainedWindows,
  parseBankedQuotaResets,
  type DiscoveredModelsResponse,
  type QuotaSummaryResponse,
  type UserQuotaResponse,
} from '../../domain/quota/parse.ts'

/** A durable primary credential record (mirrors credential-slot.PrimaryCredential). */
interface PrimaryCredentialLike {
  raw: string
  email?: string
  savedAt: number
}

/** The subset of AccountPoolManager the refresh pipeline mutates. */
export interface QuotaRefreshPool {
  readonly dir: string
  getAccounts(): readonly ManagedAccount[]
  markAuthRequired(id: string, reason?: string): void
  clearAuthRequired(id: string, force?: boolean): void
  noteDedicatedGroup(id: string, family: ModelFamily): void
  forgetDedicatedGroup(id: string, family: ModelFamily): void
  clearQuotaFamily(id: string, family: ModelFamily): void
  clearCooldown(id?: string, family?: ModelFamily, includeQuotaBench?: boolean): void
  hasDedicatedGroup(id: string, family: ModelFamily): boolean
  resetAccountIdentity(id: string, email: string): void
  updateAccountQuotas(id: string, quotas: Partial<Record<ModelFamily, FamilyQuotaInfo>>, email?: string): void
  /** Records why authoritative quota data is missing (drives the console note). */
  noteQuotaUnavailable(id: string, state: QuotaUnavailableState): void
  /** Clears that marker once an authoritative snapshot arrives. */
  clearQuotaUnavailable(id: string): void
  /** Persist banked quota reset passes reported by QuotaSummary / CLI usage. */
  setAccountBankedResets?(id: string, resets: BankedQuotaReset[] | undefined): boolean
  /** Persist inferred or ACP-verified subscription tier (optional for lightweight test doubles). */
  setAccountPlanTier?(id: string, tier: AccountPlanTier | undefined, source?: AccountPlanTierSource, opts?: { allowDowngrade?: boolean }): boolean
}

/** Shared email-collision & identity-reset guard across CLI and REST quota paths. */
function reconcileAccountEmail(
  deps: QuotaRefreshDeps,
  account: ManagedAccount,
  email: string | undefined,
): boolean {
  if (!email) return true
  const lower = email.toLowerCase()
  if (lower === (account.email ?? '').toLowerCase()) return true
  const collisionsWithSibling =
    Boolean(account.dir) &&
    !account.systemHome &&
    deps.pool.getAccounts().some(
      (other) =>
        other.id !== account.id &&
        other.email !== undefined &&
        other.email.toLowerCase() === lower &&
        other.dir !== account.dir,
    )
  if (collisionsWithSibling) {
    deps.pool.markAuthRequired(
      account.id,
      `stored credential belongs to ${email} (another account's login) — sign in again`,
    )
    return false
  }
  if (account.email) deps.pool.resetAccountIdentity(account.id, email)
  return true
}

/** Pool mutation seam used by quota refresh. */
export interface QuotaRefreshPoolDeps {
  pool: QuotaRefreshPool
}

/** CLI `/usage` and CloudCode PA HTTP transport seams used by quota refresh. */
export interface QuotaTransportDeps {
  shouldUseCli(): boolean
  readCliUsageFamilies(account: ManagedAccount): Promise<Partial<Record<ModelFamily, FamilyQuotaInfo>> | null>
  getValidAccessToken(account: ManagedAccount): Promise<string | null>
  proxyFor(account: ManagedAccount): string | undefined
  fetchUserInfo(token: string, proxyUrl?: string): Promise<{ email?: string; name?: string } | null>
  fetchQuotaSummary(token: string, proxyUrl?: string): Promise<QuotaSummaryResponse | null>
  fetchAvailableModels(token: string, proxyUrl?: string): Promise<DiscoveredModelsResponse | null>
  fetchUserQuota(token: string, proxyUrl?: string): Promise<UserQuotaResponse | null>
  /** The refusal behind the last empty summary (undefined when not tracked). */
  summaryFailure?(): QuotaSummaryFailure | null
}

/** On-disk credential and log-identity seams used by quota refresh. */
export interface QuotaCredentialDeps {
  getTokenFilePath(account: ManagedAccount): string
  detectEmailFromLogs(home: string): string | undefined
  readPrimaryCredential(baseDir: string): PrimaryCredentialLike | null
  writePrimaryCredential(cred: PrimaryCredentialLike, baseDir: string): boolean
  credentialFingerprint(raw: string | null | undefined): string | null
}

/** ACP plan-tier probe and negative-cache seams used by quota refresh. */
export interface QuotaPlanTierProbeDeps {
  /** Raw CLI `/usage` groups from the most recent readCliUsageFamilies call. */
  lastCliUsageGroups?(): readonly PlanTierGroupLike[] | undefined
  /** True when the most recent CLI `/usage` result came from structured JSON (not a text-table fallback). */
  lastCliUsageAuthoritative?(): boolean | undefined
  /** Active ACP tier probe for manual sync, first-time verification, and periodic re-verification. */
  readCliPlanTier?(account: ManagedAccount, force?: boolean): Promise<AccountPlanTier | null>
  /**
   * True when an ACP-verified tier should be checked again (its re-verify
   * window has elapsed — issue #250). Absent, a verified tier is final until a
   * manual sync.
   */
  planTierReverifyDue?(account: ManagedAccount): boolean
  /** True when background ACP probing is suppressed by per-account or capability negative cache. */
  planTierProbeSuppressed?(account: ManagedAccount): boolean
  /** True when `account` has already been ACP-verified in this host process. */
  planTierVerifiedInProcess?(account: ManagedAccount): boolean
  /** True when a paid -> weekly-only downgrade probe already settled for `account` since the last paid `/usage`. */
  planTierDowngradeHandled?(account: ManagedAccount): boolean
  /** Update the explicit downgrade-probe handled state for `account`. */
  setPlanTierDowngradeHandled?(account: ManagedAccount, handled: boolean): void
  /** Record that an ACP probe returned `null` so subsequent background polls back off. */
  notePlanTierProbeFailed?(account: ManagedAccount): void
}

/**
 * Every I/O seam the pipeline needs. QuotaService supplies these by closing
 * over its own (subclass-overridable) methods, so test doubles that override
 * fetchQuotaSummary/fetchAvailableModels/fetchUserQuota/getValidAccessToken
 * keep working unchanged.
 */
export type QuotaRefreshDeps =
  & QuotaRefreshPoolDeps
  & QuotaTransportDeps
  & QuotaCredentialDeps
  & QuotaPlanTierProbeDeps

/**
 * True when an account persisted as ACP `'pro'` by an older release shows the
 * Hydrogen-only + no-3P `/usage` shape of `Google AI Pro · Trial`, warranting a
 * one-time re-check instead of waiting up to 24h for the daily re-verify window.
 */
function looksLikeLegacyProTrial(
  account: ManagedAccount,
  cliFamilies: Partial<Record<ModelFamily, FamilyQuotaInfo>>,
  cliGroups?: readonly PlanTierGroupLike[],
): boolean {
  if (account.planTier !== 'pro' || account.planTierSource !== 'acp') return false
  if (cliFamilies.anthropic !== undefined) return false
  const geminiDesc = (
    cliFamilies.google?.description
    ?? cliGroups?.find((g) => `${g.name ?? g.displayName ?? ''} ${g.description ?? ''}`.toLowerCase().includes('gemini'))?.description
    ?? ''
  ).toLowerCase()
  return geminiDesc.includes('hydrogen') && !/\b(?:neon|carbon|argon|orchestrator)\b/.test(geminiDesc)
}

/**
 * True when a CLI `/usage` response is a complete structured snapshot (not a
 * truncated plain-text fallback or partial family map), making it safe to
 * delete a previously cached `anthropic` row whose group disappeared.
 */
function isCompleteCliUsageSnapshot(
  cliFamilies: Partial<Record<ModelFamily, FamilyQuotaInfo>>,
  cliGroups: readonly PlanTierGroupLike[] | undefined,
  authoritative: boolean | undefined,
): boolean {
  if (authoritative === false) return false
  if (!cliGroups || cliGroups.length === 0) return false
  if (cliFamilies.google === undefined) return false
  if ((cliFamilies.google.description?.trim() ?? '') === '') return false
  return cliGroups.every((g) => Array.isArray(g.buckets) && g.buckets.length > 0)
}

/** Map the HTTP verdict onto the account-level marker. */
function unavailableReason(failure: QuotaSummaryFailure | null, hasModelData: boolean): QuotaUnavailableReason {
  if (failure === null) return hasModelData ? 'partial' : 'unreachable'
  if (failure.kind === 'tos_violation') return 'tos_violation'
  if (failure.kind === 'validation_required') return 'validation_required'
  if (failure.kind === 'no_license') return 'no_license'
  if (failure.kind === 'no_summary_access') return 'no_summary_access'
  if (failure.kind === 'auth') return 'auth'
  if (failure.kind === 'network') return 'unreachable'
  return hasModelData ? 'partial' : 'unreachable'
}

/**
 * Fetch and aggregate live quota statistics (both 5-hour limit and weekly limit)
 * for a single account across model families.
 * Includes 10s cache throttle to avoid spamming Google APIs on fast clicks.
 */
export async function refreshAccountQuotaPipeline(
  deps: QuotaRefreshDeps,
  account: ManagedAccount,
  force = false,
): Promise<Partial<Record<ModelFamily, FamilyQuotaInfo>> | null> {
  const now = Date.now()
  if (!force && account.quotas) {
    const latestUpdate = Math.max(
      ...Object.values(account.quotas).map((q) => q?.updatedAt ?? 0),
    )
    if (latestUpdate > 0 && now - latestUpdate < 10_000) {
      return account.quotas
    }
  }
  const home = account.systemHome || !account.dir ? homedir() : account.dir

  // An isolated pool account must never carry the SAME OAuth grant as the
  // primary. When it does, its login was overwritten by the shared Windows
  // credential slot, and every number fetched under this row would actually
  // belong to the primary. Quarantine the slot instead of displaying — and
  // failing over onto — someone else's quota. Deterministic and offline.
  if (account.dir && process.platform === 'win32') {
    const stored = deps.readPrimaryCredential(deps.pool.dir)
    const file = deps.getTokenFilePath(account)
    const own = existsSync(file) ? readFileSync(file, 'utf8') : null
    const ownFingerprint = own ? deps.credentialFingerprint(own) : null
    if (
      stored &&
      ownFingerprint !== null &&
      ownFingerprint === deps.credentialFingerprint(stored.raw)
    ) {
      deps.pool.markAuthRequired(
        account.id,
        "stored credential is the primary account's — this login was overwritten, sign in again",
      )
      return null
    }
  }

  let email = account.email
  // On Windows, the primary account rides the durable store (.primary-credential.json)
  // whose identity is verified directly against Google. That verified identity
  // wins over stale account labels and never relies on ambiguous log scraping.
  if ((account.systemHome || !account.dir) && process.platform === 'win32') {
    const stored = deps.readPrimaryCredential(deps.pool.dir)
    if (stored?.email) {
      email = stored.email
    }
  }

  // Only inspect logs when the email is completely missing. Never adopt a
  // sibling account's email: log scraping can pick up secondary account runs
  // that temporarily executed under the same profile.
  if (!email) {
    const detected = deps.detectEmailFromLogs(home)
    const siblingEmails = new Set(
      deps.pool
        .getAccounts()
        .filter((a) => a.id !== account.id && a.email)
        .map((a) => a.email!),
    )
    if (detected && !siblingEmails.has(detected)) {
      email = detected
    }
  }

  // 1. CLI-FIRST PATH (Anti-Risk Control):
  // When CLI is available and enabled (default), run official `agy -p /usage`.
  // 100% official Google binary, real Go TLS fingerprint, native token refresh by agy Go runtime.
  // Zero Node.js REST calls to Google's internal APIs.
  if (deps.shouldUseCli()) {
    const cliFamilies = await deps.readCliUsageFamilies(account)
    if (cliFamilies !== null && Object.keys(cliFamilies).length > 0) {
      if (!reconcileAccountEmail(deps, account, email)) return null
      const cliAuthOk = deps.lastCliUsageAuthoritative?.() !== false
      if (account.authRequired) {
        deps.pool.clearAuthRequired(account.id, cliAuthOk && isValidationRequiredAuthError(account.authError))
      }
      if (cliFamilies.argon) {
        deps.pool.noteDedicatedGroup(account.id, 'argon')
      } else {
        const groupSeenBefore = typeof deps.pool.hasDedicatedGroup === 'function' && deps.pool.hasDedicatedGroup(account.id, 'argon')
        deps.pool.clearQuotaFamily(account.id, 'argon')
        if (shouldReleaseOrphanedCooldown({
          summaryAuthoritative: true,
          groupPresent: false,
          groupSeenBefore,
          hasCooldown: account.cooldowns?.argon !== undefined,
          familyImpossible: !accountHasArgon(account, deps.pool),
        })) {
          deps.pool.clearCooldown(account.id, 'argon')
        }
        deps.pool.forgetDedicatedGroup(account.id, 'argon')
      }
      const cliGroups = deps.lastCliUsageGroups?.()
      const cliComplete = isCompleteCliUsageSnapshot(cliFamilies, cliGroups, deps.lastCliUsageAuthoritative?.())
      if (cliComplete && !cliFamilies.anthropic && account.quotas?.anthropic !== undefined) {
        deps.pool.clearQuotaFamily(account.id, 'anthropic')
      }
      if (!cliFamilies.openai && account.quotas?.openai !== undefined) {
        deps.pool.clearQuotaFamily(account.id, 'openai')
      }
      // The CLI just produced authoritative quotas for this account, so any
      // marker recorded while the REST summary endpoint was down no longer
      // describes reality. This path returns before the summary branch that owns
      // clearQuotaUnavailable, which left the panel claiming "quota endpoint
      // unreachable · data from <old time>" while the stored quotas kept
      // advancing (issue #151).
      deps.pool.clearQuotaUnavailable(account.id)
      const cliTier = inferAccountPlanTier({
        groups: cliGroups,
        quotas: cliFamilies,
      })
      const starterLike = account.planTier === 'free' || account.planTier === 'plus'
      const tierUpgradedFromStarter = starterLike && (cliTier === 'pro' || cliTier === 'enterprise')
      if (cliTier === 'pro' || cliTier === 'enterprise') {
        deps.setPlanTierDowngradeHandled?.(account, false)
      }
      const downgradeAlreadyHandled =
        deps.planTierDowngradeHandled !== undefined
          ? deps.planTierDowngradeHandled(account)
          : deps.planTierVerifiedInProcess?.(account) === true
      const tierDowngradedFromPaid =
        cliComplete
        && !starterLike
        && account.planTier !== undefined
        && cliTier === 'free'
        && !downgradeAlreadyHandled
      const legacyProTrialRecheck =
        looksLikeLegacyProTrial(account, cliFamilies, cliGroups)
        && deps.planTierVerifiedInProcess?.(account) !== true
      const probeSuppressed = !force && deps.planTierProbeSuppressed?.(account) === true
      const shouldProbeAcpTier =
        deps.readCliPlanTier !== undefined
        && account.planTierOverride === undefined
        && !probeSuppressed
        && (force
          || tierUpgradedFromStarter
          || tierDowngradedFromPaid
          || legacyProTrialRecheck
          || (account.planTierSource !== 'acp' && cliTier !== undefined)
          || (account.planTierSource === 'acp' && deps.planTierReverifyDue?.(account) === true))
      const acpTier = shouldProbeAcpTier
        ? await deps.readCliPlanTier!(account, force).catch(() => null)
        : null
      if (acpTier !== null && acpTier !== undefined) {
        deps.pool.setAccountPlanTier?.(account.id, acpTier, 'acp')
        if (cliComplete && cliTier === 'free') {
          deps.setPlanTierDowngradeHandled?.(account, acpTier !== 'free' && acpTier !== 'plus')
        }
      } else {
        if (shouldProbeAcpTier) deps.notePlanTierProbeFailed?.(account)
        if (cliTier !== undefined) {
          deps.pool.setAccountPlanTier?.(account.id, cliTier, 'inferred', {
            allowDowngrade: account.planTierSource !== 'acp' && (cliGroups?.length ?? 0) > 0,
          })
        }
      }
      // A cached CLI print (its background quota refresh can be cancelled at
      // exit) must not raise a window that can only drain.
      deps.pool.updateAccountQuotas(account.id, keepDrainedWindows(account.quotas, cliFamilies), email)
      return cliFamilies
    }
  }

  const accessToken = await deps.getValidAccessToken(account)
  if (!accessToken) {
    return null
  }

  // Manual refresh (刷新/同步): the TOKEN is the only authoritative identity
  // anchor. Log scraping lies — observed live: the slot was labeled
  // q98…@gmail.com while the stored token actually belonged to
  // elegantmanco@…, so every manual click fetched and displayed the WRONG
  // account's quota under the primary's name. One userinfo call per
  // explicit user click re-anchors the identity; background polls keep
  // the zero-network log-scan path below.
  if (force) {
    const info = await deps.fetchUserInfo(accessToken, deps.proxyFor(account))
    if (info?.email) {
      email = info.email
      if ((account.systemHome || !account.dir) && process.platform === 'win32') {
        const stored = deps.readPrimaryCredential(deps.pool.dir)
        if (stored && stored.email !== info.email) {
          deps.writePrimaryCredential({ ...stored, email: info.email, savedAt: Date.now() }, deps.pool.dir)
        }
      }
    }
  }

  // External re-login: the slot now hosts a DIFFERENT Google account.
  // Identity-bound state (cooldowns / quotas / auth quarantine) belongs to
  // the previous email and must be reset before anything else — otherwise
  // the new account inherits the old one's restrictions (and poll gating
  // would keep the slot quarantined forever after an invalid_grant).
  if (!reconcileAccountEmail(deps, account, email)) return null

  // Minimize upstream REST calls (anti-ban): fetch summary + model list first,
  // and only query legacy per-model retrieveUserQuota when fetchAvailableModels
  // returned no per-model quota entries (preserving issue #48 fallback).
  //
  // An account whose summary was refused as unlicensed skips that call on the
  // unattended poll (the verdict cannot change by itself); the model list is
  // still refreshed so a restored licence shows up in the picker.
  const suppressSummary = !force && quotaSummarySuppressed(account, now)
  let summary: QuotaSummaryResponse | null = null
  let discovered: DiscoveredModelsResponse | null = null
  if (suppressSummary) {
    discovered = await deps.fetchAvailableModels(accessToken, deps.proxyFor(account))
  } else {
    const [fetchedSummary, fetchedModels] = await Promise.all([
      deps.fetchQuotaSummary(accessToken, deps.proxyFor(account)),
      deps.fetchAvailableModels(accessToken, deps.proxyFor(account)),
    ])
    summary = fetchedSummary
    discovered = fetchedModels
  }
  const hasModelQuotas = Boolean(
    discovered?.models && Object.values(discovered.models).some((m) => m?.quotaInfo !== undefined),
  )
  const userQuota = !hasModelQuotas
    ? await deps.fetchUserQuota(accessToken, deps.proxyFor(account)).catch(() => null)
    : null

  // Query the userinfo endpoint ONLY when the email is still unknown.
  // Account switching on systemHome accounts is already caught locally by
  // detectEmailFromAgyLogs (no network); calling userinfo every poll cycle
  // was pure risk-control exposure for a value that never changes.
  if (!email) {
    const info = await deps.fetchUserInfo(accessToken, deps.proxyFor(account))
    if (info?.email) email = info.email
  }

  const modelsCatalog = buildModelsCatalog(discovered, userQuota)

  // Record WHY the authoritative snapshot is missing. buildFamilyQuotas keeps
  // the previous complete value on a failed summary (a partial fallback must
  // never overwrite good data), so without this marker an account whose
  // summary is refused shows yesterday's percentages forever with no error.
  let currentUnavailReason = account.quotaUnavailable?.reason
  let summaryAuthoritative = false
  if (!suppressSummary) {
    summaryAuthoritative = (summary?.groups?.length ?? 0) > 0 || (summary?.buckets?.length ?? 0) > 0
    if (summaryAuthoritative) {
      deps.pool.clearQuotaUnavailable(account.id)
      currentUnavailReason = undefined
      const bankedResets = parseBankedQuotaResets(summary?.bankedResets ?? summary?.banked_resets)
      deps.pool.setAccountBankedResets?.(account.id, bankedResets)
    } else {
      const failure = deps.summaryFailure?.() ?? null
      const reason = unavailableReason(failure, Object.keys(modelsCatalog).length > 0)
      currentUnavailReason = reason
      const previous = account.quotaUnavailable
      const has5hEvidence = hasPaidFiveHourEvidence({ quotas: account.quotas, now })
      const retryMs = reason === 'no_summary_access'
        ? (has5hEvidence ? QUOTA_SUMMARY_REFUSED_RETRY_MS : QUOTA_FREE_TIER_RETRY_MS)
        : QUOTA_LICENSE_RETRY_MS
      deps.pool.noteQuotaUnavailable(account.id, {
        reason,
        since: previous?.reason === reason ? previous.since : now,
        retryAfter: now + retryMs,
        ...(failure?.detail === undefined ? {} : { detail: failure.detail }),
        ...(failure?.actionUrl === undefined ? {} : { actionUrl: failure.actionUrl }),
      })
      const needsTos = reason === 'tos_violation' && !isTerminalAuthError(account.authError)
      const needsValidation = reason === 'validation_required' && !isValidationRequiredAuthError(account.authError)
      const existingUrl = extractHttpsActionUrlFromText(account.authError)
      const refreshActionUrl =
        (reason === 'validation_required' || reason === 'tos_violation')
        && typeof failure?.actionUrl === 'string'
        && existingUrl !== failure.actionUrl
      if (needsTos || needsValidation || refreshActionUrl) {
        const tag = reason === 'tos_violation' ? 'TOS_VIOLATION' : 'VALIDATION_REQUIRED'
        const suffix = failure?.actionUrl ? ` (${failure.actionUrl})` : ''
        deps.pool.markAuthRequired(account.id, `${tag}${suffix}`)
      }
    }
  }

  if (!summary && Object.keys(modelsCatalog).length === 0) {
    return null
  }

  // Authenticated backend calls just succeeded with this token: any stale
  // authRequired flag (e.g. set while the OLD account was logging out) is
  // disproven — unless the summary call JUST revealed VALIDATION_REQUIRED or
  // TOS_VIOLATION, which requires user intervention before the account can run.
  if (account.authRequired && currentUnavailReason !== 'validation_required' && currentUnavailReason !== 'tos_violation') {
    deps.pool.clearAuthRequired(account.id, summaryAuthoritative && isValidationRequiredAuthError(account.authError))
  }

  const { familyQuotas, summaryGroups } = buildFamilyQuotas({
    summary,
    modelsCatalog,
    prevQuotas: account.quotas,
    now,
  })

  // Track whether this account reports a dedicated Argon bucket, so a retired one
  // can be told apart from one that never existed (see shouldReleaseOrphanedCooldown).
  if (summaryGroups.length > 0) {
    const argonGroupPresent = summaryHasArgonGroup(summaryGroups)
    if (argonGroupPresent) {
      deps.pool.noteDedicatedGroup(account.id, 'argon')
    } else {
      // The backend stopped reporting a dedicated Argon group. A synthesized
      // `argon` row may still exist because the model-level fallback projects
      // the shared Gemini bucket onto it — that row is NOT evidence that the
      // group is present. Checking `familyQuotas.argon` here made this branch
      // unreachable in exactly the Pro -> Ultra fold it was written for, so a
      // cooldown taken against the retired pool was never released.
      const groupSeenBefore = deps.pool.hasDedicatedGroup(account.id, 'argon')
      if (familyQuotas.argon === undefined || isArgonModel(familyQuotas.google?.description)) {
        delete familyQuotas.argon
        deps.pool.clearQuotaFamily(account.id, 'argon')
      }
      if (shouldReleaseOrphanedCooldown({
        summaryAuthoritative: true,
        groupPresent: false,
        groupSeenBefore,
        hasCooldown: account.cooldowns?.argon !== undefined,
        familyImpossible: !accountHasArgon(account, deps.pool, {
          source: 'discovered',
          models: Object.keys(modelsCatalog).map((id) => ({ id })),
        }),
      })) {
        deps.pool.clearCooldown(account.id, 'argon')
      }
      deps.pool.forgetDedicatedGroup(account.id, 'argon')
    }
    if (summaryAuthoritative && summaryAuthoritativelyOmitsAnthropic(summary, summaryGroups)) {
      delete familyQuotas.anthropic
      if (account.quotas?.anthropic !== undefined) {
        deps.pool.clearQuotaFamily(account.id, 'anthropic')
      }
    }
    if (familyQuotas.openai === undefined && account.quotas?.openai !== undefined) {
      deps.pool.clearQuotaFamily(account.id, 'openai')
    }
  }

  const restTier = inferAccountPlanTier({
    groups: summaryGroups,
    quotas: familyQuotas,
    quotaUnavailable: currentUnavailReason === 'no_summary_access'
      ? {
        reason: 'no_summary_access',
        since: now,
        retryAfter: now + (hasPaidFiveHourEvidence({ groups: summaryGroups, quotas: familyQuotas, now })
          ? QUOTA_SUMMARY_REFUSED_RETRY_MS
          : QUOTA_FREE_TIER_RETRY_MS),
      }
      : account.quotaUnavailable,
    modelIds: Object.keys(modelsCatalog),
  })
  if (restTier !== undefined) {
    deps.pool.setAccountPlanTier?.(account.id, restTier, 'inferred', {
      allowDowngrade: currentUnavailReason === 'no_summary_access' || (account.planTierSource !== 'acp' && summaryAuthoritative),
    })
  }

  deps.pool.updateAccountQuotas(account.id, familyQuotas, email)
  return familyQuotas
}
