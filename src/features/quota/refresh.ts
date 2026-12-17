// I/O orchestration for a single account's quota refresh: REST fetch fan-out,
// CLI-usage fallback, credential/slot ordering and pool mutations. All network
// calls, token resolution and pool side effects are injected; the returned
// family rows come from the pure parsers in src/domain/quota/parse.ts.
import { hasPaidFiveHourEvidence } from '../../common/plan-tier.ts'
import {
  isValidationRequiredAuthError,
  quotaSummarySuppressed,
  type FamilyQuotaInfo,
  type ManagedAccount,
  type ModelFamily,
} from '../../common/pool-types.ts'
import { QUOTA_FREE_TIER_RETRY_MS, QUOTA_SUMMARY_REFUSED_RETRY_MS } from '../../common/timeouts.ts'
import {
  buildFamilyQuotas,
  buildModelsCatalog,
  type DiscoveredModelsResponse,
  type QuotaSummaryResponse,
} from '../../domain/quota/parse.ts'
import { inferAccountPlanTier } from '../../domain/quota/tier.ts'
import {
  applyRestSummaryStatus,
  reconcileAccountEmail,
  reconcileRestFamilyGroups,
  resolveRefreshIdentity,
  tryRefreshViaCli,
  type QuotaCredentialDeps,
  type QuotaPlanTierProbeDeps,
  type QuotaRefreshDeps,
  type QuotaRefreshPool,
  type QuotaRefreshPoolDeps,
  type QuotaTransportDeps,
} from './refresh-steps.ts'

export type {
  QuotaCredentialDeps,
  QuotaPlanTierProbeDeps,
  QuotaRefreshDeps,
  QuotaRefreshPool,
  QuotaRefreshPoolDeps,
  QuotaTransportDeps,
}

async function refreshAccountQuotaViaRest(
  deps: QuotaRefreshDeps,
  account: ManagedAccount,
  initialEmail: string | undefined,
  force: boolean,
  now: number,
): Promise<Partial<Record<ModelFamily, FamilyQuotaInfo>> | null> {
  const accessToken = await deps.getValidAccessToken(account)
  if (!accessToken) return null

  let email = initialEmail
  // Manual refresh (刷新/同步): the TOKEN is the only authoritative identity anchor.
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

  if (!reconcileAccountEmail(deps, account, email)) return null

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

  if (!email) {
    const info = await deps.fetchUserInfo(accessToken, deps.proxyFor(account))
    if (info?.email) email = info.email
  }

  const modelsCatalog = buildModelsCatalog(discovered, userQuota)
  const { currentUnavailReason, summaryAuthoritative } = applyRestSummaryStatus(
    deps, account, summary, modelsCatalog, suppressSummary, now,
  )

  if (!summary && Object.keys(modelsCatalog).length === 0) return null

  const { familyQuotas, summaryGroups } = buildFamilyQuotas({
    summary,
    modelsCatalog,
    prevQuotas: account.quotas,
    now,
  })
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

  const batch = <T>(fn: () => T): T => (deps.pool.batch ? deps.pool.batch(fn) : fn())
  batch(() => {
    if (account.authRequired && currentUnavailReason !== 'validation_required' && currentUnavailReason !== 'tos_violation') {
      deps.pool.clearAuthRequired(account.id, summaryAuthoritative && isValidationRequiredAuthError(account.authError))
    }
    reconcileRestFamilyGroups(deps, account, summary, summaryGroups, familyQuotas, modelsCatalog, summaryAuthoritative)
    if (restTier !== undefined) {
      deps.pool.setAccountPlanTier?.(account.id, restTier, 'inferred', {
        allowDowngrade: currentUnavailReason === 'no_summary_access' || (account.planTierSource !== 'acp' && summaryAuthoritative),
      })
    }
    if ((restTier === 'free' || restTier === 'plus') && familyQuotas.argon === undefined) {
      deps.pool.clearQuotaFamily(account.id, 'argon')
      deps.pool.clearCooldown(account.id, 'argon')
      deps.pool.forgetDedicatedGroup(account.id, 'argon')
    }
    deps.pool.updateAccountQuotas(account.id, familyQuotas, email)
  })
  return familyQuotas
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
    const latestUpdate = Math.max(...Object.values(account.quotas).map((q) => q?.updatedAt ?? 0))
    if (latestUpdate > 0 && now - latestUpdate < 10_000) return account.quotas
  }
  const identity = resolveRefreshIdentity(deps, account)
  if (!identity.ok) return null

  if (deps.shouldUseCli()) {
    const cli = await tryRefreshViaCli(deps, account, identity.email, force)
    if (cli.handled) return cli.quotas
  }
  return refreshAccountQuotaViaRest(deps, account, identity.email, force, now)
}
