// Pure 3-way merge and legacy migration helpers for PoolStore.
import {
  isTerminalAuthError,
  type AccountPoolData,
  type ManagedAccount,
  type ModelFamily,
} from '../../common/pool-types.ts'
import { reconcileCooldownsFromQuota } from './cooldown-reconcile.ts'

export function isPrimarySlotAccount(acc: ManagedAccount): boolean {
  return Boolean(acc.systemHome || acc.id === 'acc_primary')
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function applyPrimaryDismissalMerge(
  baseMerged: AccountPoolData,
  combinedAccounts: ManagedAccount[],
): AccountPoolData {
  const hasNonPrimary = combinedAccounts.some((a) => !isPrimarySlotAccount(a))
  const droppedIds = new Set(
    hasNonPrimary ? combinedAccounts.filter(isPrimarySlotAccount).map((a) => a.id) : [],
  )
  const accounts = droppedIds.size > 0
    ? combinedAccounts.filter((a) => !droppedIds.has(a.id))
    : combinedAccounts
  let activeAccountIds = baseMerged.activeAccountIds
  if (activeAccountIds && droppedIds.size > 0) {
    const nextActive = { ...activeAccountIds }
    for (const [fam, accId] of Object.entries(nextActive)) {
      if (accId && droppedIds.has(accId)) delete nextActive[fam as ModelFamily]
    }
    activeAccountIds = nextActive
  }
  return {
    ...baseMerged,
    accounts,
    primaryDismissed: true,
    ...(baseMerged.primaryAccountId && droppedIds.has(baseMerged.primaryAccountId)
      ? { primaryAccountId: undefined }
      : {}),
    ...(baseMerged.lastActiveAccountId && droppedIds.has(baseMerged.lastActiveAccountId)
      ? { lastActiveAccountId: undefined }
      : {}),
    ...(baseMerged.activeCreditsAccountId && droppedIds.has(baseMerged.activeCreditsAccountId)
      ? { activeCreditsAccountId: undefined }
      : {}),
    ...(activeAccountIds ? { activeAccountIds } : {}),
  }
}

function applyScalarDiskAdoptions(
  clone: ManagedAccount,
  ourAcc: ManagedAccount,
  diskAcc: ManagedAccount,
  baseAcc: ManagedAccount | undefined,
): boolean {
  let touched = false
  const diskTos = Boolean((diskAcc.authRequired && isTerminalAuthError(diskAcc.authError)) || diskAcc.quotaUnavailable?.reason === 'tos_violation')
  const baseTos = Boolean((baseAcc?.authRequired && isTerminalAuthError(baseAcc.authError)) || baseAcc?.quotaUnavailable?.reason === 'tos_violation')
  const ourTos = Boolean((ourAcc.authRequired && isTerminalAuthError(ourAcc.authError)) || ourAcc.quotaUnavailable?.reason === 'tos_violation')
  if (diskTos && !baseTos && !ourTos) {
    clone.authRequired = true
    clone.authError = diskAcc.authError
    clone.authMarkedAt = diskAcc.authMarkedAt
    touched = true
  }
  const adoptAcpTier =
    diskAcc.planTierSource === 'acp' && diskAcc.planTier !== undefined
    && (diskAcc.planTier !== baseAcc?.planTier || baseAcc?.planTierSource !== 'acp')
    && ourAcc.planTier === baseAcc?.planTier && ourAcc.planTierSource === baseAcc?.planTierSource
  if (adoptAcpTier) {
    clone.planTier = diskAcc.planTier
    clone.planTierSource = diskAcc.planTierSource
    if (diskAcc.planTierVerifiedAt !== undefined) clone.planTierVerifiedAt = diskAcc.planTierVerifiedAt
    touched = true
  }
  if (baseAcc !== undefined && typeof diskAcc.enabled === 'boolean' && diskAcc.enabled !== baseAcc.enabled && ourAcc.enabled === baseAcc.enabled) {
    clone.enabled = diskAcc.enabled
    touched = true
  }
  if (baseAcc !== undefined && !sameJson(diskAcc.quotaUnavailable, baseAcc.quotaUnavailable) && sameJson(ourAcc.quotaUnavailable, baseAcc.quotaUnavailable)) {
    if (diskAcc.quotaUnavailable === undefined) delete clone.quotaUnavailable
    else clone.quotaUnavailable = diskAcc.quotaUnavailable
    touched = true
  }
  if (baseAcc !== undefined && !sameJson(diskAcc.dedicatedGroups, baseAcc.dedicatedGroups) && sameJson(ourAcc.dedicatedGroups, baseAcc.dedicatedGroups)) {
    if (diskAcc.dedicatedGroups === undefined) delete clone.dedicatedGroups
    else clone.dedicatedGroups = [...diskAcc.dedicatedGroups]
    touched = true
  }
  if (baseAcc !== undefined && diskAcc.useG1Credits !== baseAcc.useG1Credits && ourAcc.useG1Credits === baseAcc.useG1Credits) {
    if (diskAcc.useG1Credits === undefined) delete clone.useG1Credits
    else clone.useG1Credits = diskAcc.useG1Credits
    touched = true
  }
  if ((diskAcc.aiCreditsUpdatedAt ?? 0) > (ourAcc.aiCreditsUpdatedAt ?? 0) && (diskAcc.aiCreditsUpdatedAt ?? 0) > (baseAcc?.aiCreditsUpdatedAt ?? 0)) {
    clone.aiCreditsBalance = diskAcc.aiCreditsBalance
    clone.aiCreditsUpdatedAt = diskAcc.aiCreditsUpdatedAt
    touched = true
  }
  const dCredCd = diskAcc.creditsCooldown
  const oCredCd = ourAcc.creditsCooldown
  const bCredCd = baseAcc?.creditsCooldown
  if (dCredCd && dCredCd.cooldownUntil > Date.now() && dCredCd.cooldownUntil > (oCredCd?.cooldownUntil ?? 0) && dCredCd.cooldownUntil !== (bCredCd?.cooldownUntil ?? 0)) {
    clone.creditsCooldown = dCredCd
    touched = true
  }
  if (baseAcc !== undefined && !sameJson(diskAcc.bankedResets, baseAcc.bankedResets) && sameJson(ourAcc.bankedResets, baseAcc.bankedResets)) {
    if (diskAcc.bankedResets === undefined) delete clone.bankedResets
    else clone.bankedResets = diskAcc.bankedResets
    touched = true
  }
  return touched
}

function mergeAccountFromDisk(
  ourAcc: ManagedAccount,
  diskAcc: ManagedAccount,
  baseAcc: ManagedAccount | undefined,
  now: number,
): { acc: ManagedAccount; changed: boolean } {
  let changed = false
  let nextQuot = ourAcc.quotas
  const adoptedForReconcile: Partial<Record<ModelFamily, NonNullable<ManagedAccount['quotas'][ModelFamily]>>> = {}
  for (const [fam, dq] of Object.entries(diskAcc.quotas ?? {}) as [ModelFamily, ManagedAccount['quotas'][ModelFamily]][]) {
    if (!dq) continue
    const oq = ourAcc.quotas?.[fam]
    const bq = baseAcc?.quotas?.[fam]
    if ((dq.updatedAt ?? 0) > (oq?.updatedAt ?? 0) && (dq.updatedAt ?? 0) > (bq?.updatedAt ?? 0)) {
      nextQuot = { ...nextQuot, [fam]: dq }
      const dcd = diskAcc.cooldowns?.[fam]
      if (!dcd || dcd.cooldownUntil <= now) adoptedForReconcile[fam] = dq
      changed = true
    }
  }
  let nextCd = ourAcc.cooldowns
  for (const [fam, dcd] of Object.entries(diskAcc.cooldowns ?? {}) as [ModelFamily, ManagedAccount['cooldowns'][ModelFamily]][]) {
    if (!dcd || dcd.cooldownUntil <= now) continue
    const ocd = ourAcc.cooldowns?.[fam]
    const bcd = baseAcc?.cooldowns?.[fam]
    if (dcd.cooldownUntil > (ocd?.cooldownUntil ?? 0) && dcd.cooldownUntil !== (bcd?.cooldownUntil ?? 0)) {
      nextCd = { ...nextCd, [fam]: dcd }
      changed = true
    }
  }
  let nextModelCd = ourAcc.modelCooldowns
  for (const [slug, dcd] of Object.entries(diskAcc.modelCooldowns ?? {})) {
    if (!dcd || dcd.cooldownUntil <= now) continue
    const ocd = ourAcc.modelCooldowns?.[slug]
    const bcd = baseAcc?.modelCooldowns?.[slug]
    if (dcd.cooldownUntil > (ocd?.cooldownUntil ?? 0) && dcd.cooldownUntil !== (bcd?.cooldownUntil ?? 0)) {
      nextModelCd = { ...(nextModelCd ?? {}), [slug]: dcd }
      changed = true
    }
  }
  let nextGateCleared = ourAcc.quotaGateClearedAt
  for (const [fam, dt] of Object.entries(diskAcc.quotaGateClearedAt ?? {}) as [ModelFamily, number | undefined][]) {
    if (typeof dt !== 'number') continue
    const ot = ourAcc.quotaGateClearedAt?.[fam] ?? 0
    const bt = baseAcc?.quotaGateClearedAt?.[fam] ?? 0
    if (dt > ot && dt > bt) {
      nextGateCleared = { ...(nextGateCleared ?? {}), [fam]: dt }
      changed = true
    }
  }
  const clone: ManagedAccount = {
    ...ourAcc,
    quotas: { ...nextQuot },
    cooldowns: { ...nextCd },
    ...(nextModelCd ? { modelCooldowns: { ...nextModelCd } } : {}),
    ...(nextGateCleared ? { quotaGateClearedAt: { ...nextGateCleared } } : {}),
  }
  const scalarTouched = applyScalarDiskAdoptions(clone, ourAcc, diskAcc, baseAcc)
  if (!changed && !scalarTouched) return { acc: ourAcc, changed: false }
  if (Object.keys(adoptedForReconcile).length > 0) {
    reconcileCooldownsFromQuota(clone, ourAcc.quotas, adoptedForReconcile, now)
  }
  return { acc: clone, changed: true }
}

const RETIRED_FAMILIES = new Set<string>(['argon', 'openai'])

function stripLegacyFamilyKeys(obj: Record<string, unknown> | undefined): void {
  if (!obj || typeof obj !== 'object') return
  for (const key of RETIRED_FAMILIES) {
    if (key in obj) delete obj[key]
  }
}

export function stripLegacyFamilyState(parsed: AccountPoolData): void {
  // Migration: Argon and GPT-OSS (`openai`) were retired upstream — silently
  // strip legacy keys from persisted pool.json files so old snapshots load
  // cleanly with no phantom rows or dangling pointers.
  stripLegacyFamilyKeys(parsed.activeAccountIds as Record<string, unknown> | undefined)
  stripLegacyFamilyKeys(parsed.manualPinAtByFamily as Record<string, unknown> | undefined)
  stripLegacyFamilyKeys(parsed.resolvedActiveAccountIds as Record<string, unknown> | undefined)
  for (const acc of parsed.accounts) {
    if (!acc || typeof acc !== 'object') continue
    stripLegacyFamilyKeys(acc.quotas as Record<string, unknown> | undefined)
    stripLegacyFamilyKeys(acc.cooldowns as Record<string, unknown> | undefined)
    stripLegacyFamilyKeys(acc.quotaGateClearedAt as Record<string, unknown> | undefined)
    if (acc.quotaGateClearedAt && Object.keys(acc.quotaGateClearedAt).length === 0) {
      delete acc.quotaGateClearedAt
    }
    if (Array.isArray(acc.dedicatedGroups)) {
      const filtered = acc.dedicatedGroups.filter((f) => !RETIRED_FAMILIES.has(f as string))
      if (filtered.length === 0) delete acc.dedicatedGroups
      else acc.dedicatedGroups = filtered
    }
  }
}

/** 3-way merge of our in-memory pool data against the current on-disk snapshot. */
export function mergePoolDataWithDisk(
  data: AccountPoolData,
  onDisk: AccountPoolData,
  base: AccountPoolData | null,
  knownIds: ReadonlySet<string>,
  now = Date.now(),
): AccountPoolData {
  if (!onDisk || !Array.isArray(onDisk.accounts)) return data
  stripLegacyFamilyState(onDisk)
  const baseMap = new Map((base?.accounts ?? []).map((a) => [a.id, a]))
  const onDiskMap = new Map(
    onDisk.accounts
      .filter((a): a is ManagedAccount => Boolean(a && typeof a === 'object' && a.id !== undefined))
      .map((a) => [a.id, a]),
  )
  let accountMerged = false
  // markKnown also covers as-yet-unwritten additions. Only the last durable
  // baseline proves that an absent disk account was removed by a peer.
  const nextAccounts = data.accounts.filter((acc) => {
    if (!baseMap.has(acc.id) || onDiskMap.has(acc.id)) return true
    accountMerged = true
    return false
  }).map((ourAcc) => {
    const diskAcc = onDiskMap.get(ourAcc.id)
    if (!diskAcc || !knownIds.has(ourAcc.id)) return ourAcc
    const res = mergeAccountFromDisk(ourAcc, diskAcc, baseMap.get(ourAcc.id), now)
    if (res.changed) accountMerged = true
    return res.acc
  })
  const adoptPrimaryDismissed =
    onDisk.primaryDismissed === true && base?.primaryDismissed !== true && data.primaryDismissed !== true
  const adoptPrimaryCleared =
    base?.primaryDismissed === true && data.primaryDismissed === true && onDisk.primaryDismissed !== true
  const dismissPrimary = (data.primaryDismissed === true && !adoptPrimaryCleared) || adoptPrimaryDismissed
  const ours = new Set(data.accounts.map((a) => a.id))
  const foreign = onDisk.accounts.filter(
    (a) => a && typeof a === 'object' && a.id !== undefined && !ours.has(a.id) && !baseMap.has(a.id) && !knownIds.has(a.id)
      && !(dismissPrimary && isPrimarySlotAccount(a)),
  )
  const combinedIds = new Set([...nextAccounts, ...foreign].map((a) => a.id))
  let nextActiveIds = data.activeAccountIds
  if (base && onDisk.activeAccountIds) {
    for (const [fam, diskId] of Object.entries(onDisk.activeAccountIds) as [ModelFamily, string | undefined][]) {
      const baseId = base.activeAccountIds?.[fam]
      const ourId = data.activeAccountIds?.[fam]
      if (diskId && diskId !== baseId && ourId === baseId && combinedIds.has(diskId)) {
        nextActiveIds = { ...(nextActiveIds ?? {}), [fam]: diskId }
        accountMerged = true
      }
    }
  }
  let nextCreditsActiveId = data.activeCreditsAccountId
  if (base && onDisk.activeCreditsAccountId !== base.activeCreditsAccountId && data.activeCreditsAccountId === base.activeCreditsAccountId) {
    nextCreditsActiveId = onDisk.activeCreditsAccountId && combinedIds.has(onDisk.activeCreditsAccountId)
      ? onDisk.activeCreditsAccountId
      : undefined
    accountMerged = true
  }
  if (!foreign.length && !accountMerged && !adoptPrimaryDismissed && !adoptPrimaryCleared) {
    return data
  }
  const combined = adoptPrimaryCleared
    ? [
        ...foreign.filter(isPrimarySlotAccount),
        ...nextAccounts,
        ...foreign.filter((a) => !isPrimarySlotAccount(a)),
      ]
    : [...nextAccounts, ...foreign]
  let merged: AccountPoolData = {
    ...data,
    accounts: combined,
    ...(nextActiveIds !== data.activeAccountIds ? { activeAccountIds: nextActiveIds } : {}),
    ...(nextCreditsActiveId !== data.activeCreditsAccountId ? { activeCreditsAccountId: nextCreditsActiveId } : {}),
  }
  if (adoptPrimaryCleared) {
    delete merged.primaryDismissed
    if (!merged.primaryAccountId) merged.primaryAccountId = foreign.find(isPrimarySlotAccount)?.id
  }
  if (adoptPrimaryDismissed) merged = applyPrimaryDismissalMerge(merged, combined)
  if (nextAccounts.length < data.accounts.length) {
    for (const field of ['primaryAccountId', 'lastActiveAccountId', 'activeCreditsAccountId'] as const) {
      const id = merged[field]
      if (id && !combinedIds.has(id)) delete merged[field]
    }
    for (const field of ['activeAccountIds', 'resolvedActiveAccountIds'] as const) {
      const ids = merged[field]
      if (ids) merged[field] = Object.fromEntries(Object.entries(ids).filter(([, id]) => combinedIds.has(id)))
    }
  }
  return merged
}

/**
 * Lightweight UI-visible summary signature for coalescing `onChange` events.
 * Excludes volatile per-turn timestamps (`lastUsedAt`) so healthy turns don't
 * storm `routingBus.notify()` / `notifyPicker()`.
 */
export function poolUiSummarySignature(data: AccountPoolData): string {
  const accounts = data.accounts.map((a) => ({
    id: a.id,
    alias: a.alias,
    email: a.email,
    enabled: a.enabled,
    authRequired: a.authRequired,
    authError: a.authError,
    planTier: a.planTier,
    planTierSource: a.planTierSource,
    useG1Credits: a.useG1Credits,
    aiCreditsBalance: a.aiCreditsBalance,
    dedicatedGroups: a.dedicatedGroups,
    quotaUnavailable: a.quotaUnavailable,
    cooldowns: a.cooldowns,
    modelCooldowns: a.modelCooldowns,
    creditsCooldown: a.creditsCooldown,
    quotas: a.quotas,
    quotaGateClearedAt: a.quotaGateClearedAt,
  }))
  return JSON.stringify({
    primaryAccountId: data.primaryAccountId,
    lastActiveAccountId: data.lastActiveAccountId,
    activeCreditsAccountId: data.activeCreditsAccountId,
    activeAccountIds: data.activeAccountIds,
    primaryDismissed: data.primaryDismissed,
    accounts,
  })
}
