// Pure account-pool state mutations & read-only resolution helpers extracted
// from PoolAdmin to keep admin.ts well below the 600-line module budget.
import {
  argonSharesGoogleGroup,
  isArgonModel,
  modelFamilyOf,
  sharedArgonPeerFamily,
  type AccountPoolData,
  type BankedQuotaReset,
  type ManagedAccount,
  type ModelFamily,
} from '../../common/pool-types.ts'
import { QUOTA_FAMILIES, isAccountCriticalAuth } from '../../common/quota-bench.ts'
import type { PoolSelectionPolicy } from '../../common/routing-types.ts'
import { cooldownUntilFor } from './model-cooldown.ts'
import {
  cyclicDistance,
  isAccountEligible,
  resolveEligibleActiveAccountId,
  type DedicatedGroupSource,
} from './selection.ts'
import { selectCreditsCandidate } from './waterfall.ts'

/** Read-only counterpart to `getActiveAccountId`: never mutates pool state or persists. */
export function peekActiveAccountIdInData(
  data: AccountPoolData,
  pool: DedicatedGroupSource,
  authStrikes: ReadonlyMap<string, number>,
  family: ModelFamily = 'google',
  model?: string,
  now = Date.now(),
  policy: PoolSelectionPolicy = 'expiry_first',
): string | undefined {
  const pinnedId = data.activeAccountIds?.[family]
  if (pinnedId) {
    const pinned = data.accounts.find((a) => a.id === pinnedId)
    if (pinned && isAccountEligible(pinned, family, now, pool, model)) {
      return pinned.id
    }
  }
  if (pinnedId === undefined && data.lastActiveAccountId && (family === 'google' || family === 'argon')) {
    const active = data.accounts.find((a) => a.id === data.lastActiveAccountId)
    if (active && (family === 'google' || argonSharesGoogleGroup(active)) && isAccountEligible(active, family, now, pool, model)) {
      return active.id
    }
  }
  const next = resolveEligibleActiveAccountId(data.accounts, data.activeAccountIds, family, pool, now, model, authStrikes, policy, data.lastActiveAccountId)
  if (next) return next
  return data.accounts.find((a) => a.id === data.primaryAccountId && a.enabled)?.id
    ?? data.accounts.find((a) => a.enabled)?.id
}

/**
 * Pin the active account in `data`.
 * When `family === 'google'` (account-level switch), pins every eligible quota
 * family on `id` simultaneously while skipping cooling/unsupported ones;
 * explicit non-`google` family pins remain family-scoped (plus shared-group
 * `google <-> argon` linkage).
 */
export function setActiveAccountInData(
  data: AccountPoolData,
  pool: DedicatedGroupSource,
  id: string,
  family: ModelFamily = 'google',
  now = Date.now(),
): boolean {
  const acc = data.accounts.find((a) => a.id === id)
  if (!acc || !isAccountEligible(acc, family, now, pool)) return false
  if (!data.activeAccountIds) data.activeAccountIds = {}
  if (!data.manualPinAtByFamily) data.manualPinAtByFamily = {}
  data.activeAccountIds[family] = id
  data.manualPinAtByFamily[family] = now
  if (family === 'google') {
    for (const fam of QUOTA_FAMILIES) {
      if (fam === 'google') continue
      if (isAccountEligible(acc, fam, now, pool)) {
        data.activeAccountIds[fam] = id
        data.manualPinAtByFamily[fam] = now
      }
    }
    data.lastActiveAccountId = id
  } else {
    const peer = sharedArgonPeerFamily(acc, family)
    const curPeer = peer === 'argon' && data.activeAccountIds.argon
      ? data.accounts.find((a) => a.id === data.activeAccountIds?.argon)
      : undefined
    const syncPeer = peer && !(curPeer && curPeer.quotas?.argon !== undefined && !argonSharesGoogleGroup(curPeer))
      ? peer
      : undefined
    if (syncPeer && isAccountEligible(acc, syncPeer, now, pool)) {
      data.activeAccountIds[syncPeer] = id
      data.manualPinAtByFamily[syncPeer] = now
    }
    if (syncPeer === 'google' || !data.lastActiveAccountId) {
      data.lastActiveAccountId = id
    }
  }
  if (acc.useG1Credits !== false) data.activeCreditsAccountId = id
  return true
}

/** Clear all active pointers referencing `id` (on delete or disable). */
export function clearAccountActivePointersInData(data: AccountPoolData, id: string): void {
  if (data.lastActiveAccountId === id) data.lastActiveAccountId = undefined
  if (data.activeCreditsAccountId === id) data.activeCreditsAccountId = undefined
  if (data.activeAccountIds) {
    for (const [fam, accId] of Object.entries(data.activeAccountIds)) {
      if (accId === id) delete data.activeAccountIds[fam as ModelFamily]
    }
  }
}

/** Clear stale active pointers when switching `poolSelectionPolicy` so new strategy applies next turn. */
export function resetActivePointersInData(data: AccountPoolData, now = Date.now()): void {
  data.activeAccountIds = {}
  data.lastActiveAccountId = undefined
  data.activeCreditsAccountId = undefined
  data.manualPinAt = now
  data.manualPinAtByFamily = {}
}

/** Promote `id` to primary slot and pin ONLY eligible families (never auth-barred/benched ones). */
export function setPrimaryAccountInData(
  data: AccountPoolData,
  pool: DedicatedGroupSource,
  id: string,
  now = Date.now(),
): boolean {
  const idx = data.accounts.findIndex((a) => a.id === id)
  if (idx === -1) return false
  const [acc] = data.accounts.splice(idx, 1)
  if (!acc) return false
  acc.enabled = true
  data.primaryAccountId = id
  data.accounts.unshift(acc)
  if (!isAccountCriticalAuth(acc)) {
    const nextActiveIds: Partial<Record<ModelFamily, string>> = {}
    for (const fam of QUOTA_FAMILIES) {
      if (isAccountEligible(acc, fam, now, pool)) {
        nextActiveIds[fam] = id
      }
    }
    data.activeAccountIds = nextActiveIds
    data.lastActiveAccountId = nextActiveIds.google === id ? id : undefined
  }
  data.manualPinAt = now
  data.manualPinAtByFamily = {}
  return true
}

/** Reorder accounts in place and reset stale sticky pointers so the new order takes effect. */
export function reorderAccountsInData(
  data: AccountPoolData,
  ids: readonly string[],
  now = Date.now(),
): boolean {
  const map = new Map(data.accounts.map((a) => [a.id, a]))
  const reordered: ManagedAccount[] = []
  for (const id of ids) {
    const acc = map.get(id)
    if (acc) {
      reordered.push(acc)
      map.delete(id)
    }
  }
  for (const remaining of map.values()) {
    reordered.push(remaining)
  }
  data.accounts = reordered
  resetActivePointersInData(data, now)
  return true
}

/** Clear cooldowns for a single account, scoping modelCooldowns to `includeQuotaBench` & `targetFamily`. */
export function clearAccountCooldownOne(
  acc: ManagedAccount,
  targetFamily: ModelFamily | undefined,
  includeQuotaBench: boolean,
  now = Date.now(),
): void {
  acc.cooldowns ??= {}
  const sharedArgon = argonSharesGoogleGroup(acc)
  if (targetFamily) {
    delete acc.cooldowns[targetFamily]
    if (targetFamily === 'google' && (sharedArgon || !acc.quotas?.argon)) delete acc.cooldowns.argon
    if (targetFamily === 'argon' && includeQuotaBench && sharedArgon) delete acc.cooldowns.google
  } else {
    acc.cooldowns = {}
  }
  if (includeQuotaBench && !targetFamily) {
    delete acc.creditsCooldown
    if (acc.aiCreditsBalance === 0) delete acc.aiCreditsBalance
  }
  if (includeQuotaBench && acc.modelCooldowns) {
    if (!targetFamily) {
      acc.modelCooldowns = {}
    } else {
      for (const slug of Object.keys(acc.modelCooldowns)) {
        const mFam = modelFamilyOf(slug)
        const matchesPeer = sharedArgon && (
          (targetFamily === 'google' && mFam === 'argon') ||
          (targetFamily === 'argon' && mFam === 'google')
        )
        if (mFam === targetFamily || matchesPeer) {
          delete acc.modelCooldowns[slug]
        }
      }
    }
  }
  if (!includeQuotaBench) return
  const families: ModelFamily[] = targetFamily
    ? ((targetFamily === 'google' && (sharedArgon || !acc.quotas?.argon)) || (targetFamily === 'argon' && sharedArgon) ? ['google', 'argon'] : [targetFamily])
    : [...new Set([...(Object.keys(acc.quotas ?? {}) as ModelFamily[]), ...(sharedArgon ? (['argon'] as ModelFamily[]) : [])])]
  if (families.length === 0) return
  acc.quotaGateClearedAt ??= {}
  for (const fam of families) {
    const updatedAt = acc.quotas?.[fam]?.updatedAt ?? (fam === 'argon' ? acc.quotas?.google?.updatedAt : undefined)
    acc.quotaGateClearedAt[fam] = Math.max(now, updatedAt ?? 0)
  }
}

export function setAccountUseG1CreditsInData(data: AccountPoolData, id: string, enabled: boolean | undefined): boolean {
  const acc = data.accounts.find((a) => a.id === id)
  if (!acc) return false
  if (enabled === undefined) {
    if (acc.useG1Credits === undefined) return false
    delete acc.useG1Credits
    return true
  }
  if (acc.useG1Credits === enabled) return false
  acc.useG1Credits = enabled
  if (enabled) delete acc.creditsCooldown
  else if (data.activeCreditsAccountId === id) data.activeCreditsAccountId = undefined
  return true
}

export function setAccountAiCreditsInData(data: AccountPoolData, id: string, balance: number, now = Date.now()): boolean {
  const acc = data.accounts.find((a) => a.id === id)
  if (!acc) return false
  acc.aiCreditsBalance = balance
  acc.aiCreditsUpdatedAt = now
  if (balance > 0) delete acc.creditsCooldown
  return true
}

export function markCreditsAccountActiveInData(data: AccountPoolData, id: string): boolean {
  if (data.activeCreditsAccountId === id) return false
  data.activeCreditsAccountId = id
  return true
}

export function recordCreditsSuccessInData(data: AccountPoolData, id: string, now = Date.now()): boolean {
  const acc = data.accounts.find((a) => a.id === id)
  if (!acc) return false
  acc.lastUsedAt = now
  if (acc.creditsCooldown) delete acc.creditsCooldown
  return true
}

export function recordCreditsFailureInData(
  data: AccountPoolData,
  pool: DedicatedGroupSource | undefined,
  id: string,
  reason: string,
  opts: {
    depleted?: boolean
    advanceOnly?: boolean
    serverResetTime?: string
    now?: number
    policy?: PoolSelectionPolicy
    authStrikes?: ReadonlyMap<string, number>
    useG1CreditsGlobal?: boolean
    family?: ModelFamily
  } = {},
): string | null {
  const acc = data.accounts.find((a) => a.id === id)
  if (!acc) return null
  const now = opts.now ?? Date.now()
  if (!opts.advanceOnly) {
    const failures = (acc.creditsCooldown?.consecutiveFailures ?? 0) + 1
    const DEPLETED_COOLDOWN_BASE_MS = 60 * 60_000
    const DEPLETED_COOLDOWN_CAP_MS = 6 * 60 * 60_000
    const cooldownUntil = opts.depleted
      ? now + Math.min(DEPLETED_COOLDOWN_BASE_MS * failures, DEPLETED_COOLDOWN_CAP_MS)
      : cooldownUntilFor(data, failures, reason, opts.serverResetTime, now)
    acc.creditsCooldown = { cooldownUntil, reason, consecutiveFailures: failures, recordedAt: now }
    if (opts.depleted) {
      acc.aiCreditsBalance = 0
      acc.aiCreditsUpdatedAt = now
    }
  }
  const curId = data.activeCreditsAccountId
  if (curId && curId !== id) {
    const curAcc = data.accounts.find((a) => a.id === curId)
    if (curAcc && curAcc.enabled && (!curAcc.creditsCooldown || curAcc.creditsCooldown.cooldownUntil <= now)) {
      return curId
    }
  }
  const next = selectCreditsCandidate(
    { ...data, activeCreditsAccountId: undefined },
    pool,
    { useG1Credits: opts.useG1CreditsGlobal ?? true, poolSelectionPolicy: opts.policy ?? 'expiry_first' },
    {
      family: opts.family ?? 'google',
      avoid: [id],
      now,
      ...(opts.authStrikes ? { authStrikes: opts.authStrikes } : {}),
    },
  )
  if (next) {
    data.activeCreditsAccountId = next.id
    return next.id
  }
  if (data.activeCreditsAccountId === id) data.activeCreditsAccountId = undefined
  return null
}

/** Reset email-bound state on external re-login while preserving slot config. */
export function resetAccountIdentityInData(acc: ManagedAccount, newEmail: string, resetAlias: boolean): void {
  acc.email = newEmail
  acc.cooldowns = {}
  acc.quotas = {}
  delete acc.modelCooldowns
  delete acc.quotaGateClearedAt
  delete acc.dedicatedGroups
  delete acc.planTier
  delete acc.planTierSource
  delete acc.planTierOverride
  delete acc.planTierVerifiedAt
  delete acc.useG1Credits
  delete acc.aiCreditsBalance
  delete acc.aiCreditsUpdatedAt
  delete acc.creditsCooldown
  delete acc.bankedResets
  delete acc.quotaUnavailable
  delete acc.authRequired
  delete acc.authError
  delete acc.authMarkedAt
  delete acc.authReverifyAttempts
  if (resetAlias && acc.systemHome) {
    acc.alias = 'Primary account (system sign-in)'
    acc.defaultAlias = true
  }
}

export function setAccountBankedResetsInData(data: AccountPoolData, id: string, resets: BankedQuotaReset[] | undefined): boolean {
  const acc = data.accounts.find((a) => a.id === id)
  if (!acc) return false
  const next = resets && resets.length > 0 ? resets : undefined
  if (JSON.stringify(acc.bankedResets) === JSON.stringify(next)) return false
  if (next === undefined) delete acc.bankedResets
  else acc.bankedResets = next
  return true
}

/** Purge stale Argon quota/group/cooldown/pointer residue from Free/Plus accounts (e.g. post-downgrade). */
export function pruneStarterArgonResidue(acc: ManagedAccount, data?: AccountPoolData): boolean {
  if (acc.planTier !== 'free' && acc.planTier !== 'plus') return false
  let changed = false
  if (acc.quotas?.argon !== undefined) {
    delete acc.quotas.argon
    changed = true
  }
  if (acc.dedicatedGroups?.includes('argon')) {
    acc.dedicatedGroups = acc.dedicatedGroups.filter((f) => f !== 'argon')
    changed = true
  }
  if (acc.cooldowns?.argon !== undefined) {
    delete acc.cooldowns.argon
    changed = true
  }
  if (acc.modelCooldowns) {
    for (const slug of Object.keys(acc.modelCooldowns)) {
      if (isArgonModel(slug)) {
        delete acc.modelCooldowns[slug]
        changed = true
      }
    }
  }
  if (data?.activeAccountIds?.argon === acc.id) {
    delete data.activeAccountIds.argon
    changed = true
  }
  return changed
}

/** Purge stale Argon residue across starter accounts and clear orphaned `activeAccountIds.argon`. */
export function prunePoolStarterResidue(
  data: AccountPoolData,
  hasArgon: (acc: ManagedAccount) => boolean,
): boolean {
  let changed = false
  for (const acc of data.accounts) {
    if (pruneStarterArgonResidue(acc, data)) changed = true
  }
  const argonId = data.activeAccountIds?.argon
  if (argonId) {
    const argonAcc = data.accounts.find((a) => a.id === argonId)
    if (!argonAcc || !hasArgon(argonAcc)) {
      delete data.activeAccountIds!.argon
      changed = true
    }
  }
  return changed
}
