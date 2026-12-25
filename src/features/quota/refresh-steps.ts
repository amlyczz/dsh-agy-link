// Cohesive phase helpers for refreshAccountQuotaPipeline (refresh.ts):
// identity/slot validation, CLI-first quota & tier reconciliation, and REST
// summary/family-group reconciliation. Extracted to keep every function <= 120 lines.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { extractHttpsActionUrlFromText } from '../../common/action-url.ts'
import { hasPaidFiveHourEvidence } from '../../common/plan-tier.ts'
import {
  accountHasArgon,
  isArgonModel,
  isTerminalAuthError,
  isValidationRequiredAuthError,
  type AccountPlanTier,
  type AccountPlanTierSource,
  type BankedQuotaReset,
  type FamilyQuotaInfo,
  type ManagedAccount,
  type ModelFamily,
  type QuotaUnavailableReason,
  type QuotaUnavailableState,
} from '../../common/pool-types.ts'
import { QUOTA_FREE_TIER_RETRY_MS, QUOTA_LICENSE_RETRY_MS, QUOTA_SUMMARY_REFUSED_RETRY_MS } from '../../common/timeouts.ts'
import { shouldReleaseOrphanedCooldown, summaryAuthoritativelyOmitsAnthropic, summaryAuthoritativelyOmitsOpenai, summaryHasArgonGroup } from '../../domain/quota/buckets.ts'
import {
  keepDrainedWindows,
  parseBankedQuotaResets,
  type DiscoveredModelsResponse,
  type QuotaSummaryResponse,
  type UserQuotaResponse,
} from '../../domain/quota/parse.ts'
import { inferAccountPlanTier, type PlanTierGroupLike } from '../../domain/quota/tier.ts'
import type { QuotaSummaryFailure } from './http.ts'

/** A durable primary credential record (mirrors credential-slot.PrimaryCredential). */
export interface PrimaryCredentialLike {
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
  /** Optional write-coalescing batch wrapper (no-op fallback on test doubles). */
  batch?<T>(fn: () => T): T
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

/** Shared email-collision & identity-reset guard across CLI and REST quota paths. */
export function reconcileAccountEmail(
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
  return /hydrogen|helium/.test(geminiDesc) && !/\b(?:neon|carbon|argon|orchestrator)\b/.test(geminiDesc)
}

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

/** Validate Windows primary slot isolation and resolve initial account email from primary/logs. */
export function resolveRefreshIdentity(
  deps: QuotaRefreshDeps,
  account: ManagedAccount,
): { ok: false } | { ok: true; email: string | undefined } {
  const home = account.systemHome || !account.dir ? homedir() : account.dir

  // An isolated pool account must never carry the SAME OAuth grant as the primary.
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
      return { ok: false }
    }
  }

  let email = account.email
  if ((account.systemHome || !account.dir) && process.platform === 'win32') {
    const stored = deps.readPrimaryCredential(deps.pool.dir)
    if (stored?.email) email = stored.email
  }

  if (!email) {
    const detected = deps.detectEmailFromLogs(home)
    const siblingEmails = new Set(
      deps.pool
        .getAccounts()
        .filter((a) => a.id !== account.id && a.email)
        .map((a) => a.email!),
    )
    if (detected && !siblingEmails.has(detected)) email = detected
  }

  return { ok: true, email }
}

async function reconcileCliPlanTier(
  deps: QuotaRefreshDeps,
  account: ManagedAccount,
  cliFamilies: Partial<Record<ModelFamily, FamilyQuotaInfo>>,
  cliGroups: readonly PlanTierGroupLike[] | undefined,
  cliComplete: boolean,
  force: boolean,
): Promise<void> {
  const cliTier = inferAccountPlanTier({ groups: cliGroups, quotas: cliFamilies })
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
    return
  }
  if (shouldProbeAcpTier) deps.notePlanTierProbeFailed?.(account)
  if (cliTier !== undefined) {
    deps.pool.setAccountPlanTier?.(account.id, cliTier, 'inferred', {
      allowDowngrade: account.planTierSource !== 'acp' && (cliGroups?.length ?? 0) > 0,
    })
  }
}

/** CLI-first refresh path: reads `agy -p /usage`, clears stale markers, and updates pool quotas. */
export async function tryRefreshViaCli(
  deps: QuotaRefreshDeps,
  account: ManagedAccount,
  email: string | undefined,
  force: boolean,
): Promise<{ handled: boolean; quotas: Partial<Record<ModelFamily, FamilyQuotaInfo>> | null }> {
  const cliFamilies = await deps.readCliUsageFamilies(account)
  if (cliFamilies === null || Object.keys(cliFamilies).length === 0) {
    return { handled: false, quotas: null }
  }
  if (!reconcileAccountEmail(deps, account, email)) return { handled: true, quotas: null }
  const cliAuthOk = deps.lastCliUsageAuthoritative?.() !== false
  const cliGroups = deps.lastCliUsageGroups?.()
  const cliComplete = isCompleteCliUsageSnapshot(cliFamilies, cliGroups, deps.lastCliUsageAuthoritative?.())
  const batch = <T>(fn: () => T): T => (deps.pool.batch ? deps.pool.batch(fn) : fn())
  batch(() => {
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
    if (cliComplete && !cliFamilies.anthropic && account.quotas?.anthropic !== undefined) {
      deps.pool.clearQuotaFamily(account.id, 'anthropic')
    }
    if (cliComplete && !cliFamilies.openai && account.quotas?.openai !== undefined) {
      deps.pool.clearQuotaFamily(account.id, 'openai')
    }
    deps.pool.clearQuotaUnavailable(account.id)
  })
  await reconcileCliPlanTier(deps, account, cliFamilies, cliGroups, cliComplete, force)
  deps.pool.updateAccountQuotas(account.id, keepDrainedWindows(account.quotas, cliFamilies, { force }), email)
  return { handled: true, quotas: cliFamilies }
}

/** Update quotaUnavailable & authRequired markers from the REST summary outcome. */
export function applyRestSummaryStatus(
  deps: QuotaRefreshDeps,
  account: ManagedAccount,
  summary: QuotaSummaryResponse | null,
  modelsCatalog: Record<string, unknown>,
  suppressSummary: boolean,
  now: number,
): { currentUnavailReason: QuotaUnavailableReason | undefined; summaryAuthoritative: boolean } {
  let currentUnavailReason = account.quotaUnavailable?.reason
  let summaryAuthoritative = false
  if (suppressSummary) return { currentUnavailReason, summaryAuthoritative }

  summaryAuthoritative = (summary?.groups?.length ?? 0) > 0 || (summary?.buckets?.length ?? 0) > 0
  if (summaryAuthoritative) {
    deps.pool.clearQuotaUnavailable(account.id)
    currentUnavailReason = undefined
    const bankedResets = parseBankedQuotaResets(summary?.bankedResets ?? summary?.banked_resets)
    deps.pool.setAccountBankedResets?.(account.id, bankedResets)
    return { currentUnavailReason, summaryAuthoritative }
  }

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
  return { currentUnavailReason, summaryAuthoritative }
}

/** Reconcile Argon/Anthropic/OpenAI dedicated groups and orphaned cooldowns after REST quota build. */
export function reconcileRestFamilyGroups(
  deps: QuotaRefreshDeps,
  account: ManagedAccount,
  summary: QuotaSummaryResponse | null,
  summaryGroups: readonly PlanTierGroupLike[],
  familyQuotas: Partial<Record<ModelFamily, FamilyQuotaInfo>>,
  modelsCatalog: Record<string, unknown>,
  summaryAuthoritative: boolean,
): void {
  if (summaryGroups.length === 0) return
  if (summaryHasArgonGroup(summaryGroups)) {
    deps.pool.noteDedicatedGroup(account.id, 'argon')
  } else {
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
  if (summaryAuthoritative && summaryAuthoritativelyOmitsOpenai(summary, summaryGroups) && account.quotas?.openai !== undefined) {
    deps.pool.clearQuotaFamily(account.id, 'openai')
  }
}
