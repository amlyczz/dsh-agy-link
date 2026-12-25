// Durable persistence for the multi-account pool: load (with JSON validation,
// legacy-record normalization and last-good recovery) and persist (atomic write
// plus a cross-process merge of accounts this process has never seen).
//
// AccountPoolManager keeps the in-memory `data` cache and its public methods;
// it delegates every read/write of `pool.json` to this store. The only state
// that must survive between calls — the set of account ids this process has
// seen and the last snapshot it wrote — lives here.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  defaultPoolData,
  isTerminalAuthError,
  type AccountPoolData,
  type ManagedAccount,
  type ModelFamily,
} from '../../common/pool-types.ts'
import { writeJsonAtomic } from './paths.ts'
import { reconcileCooldownsFromQuota } from './cooldown-reconcile.ts'

export interface PoolStoreLoadResult {
  data: AccountPoolData
  /** True when load() had to fall back to pool.json.last-good. */
  recoveredFromLastGood: boolean
  /**
   * True only when NO pool file existed at all: a genuinely fresh install.
   * A pool whose accounts the user deleted still HAS a file, so it is not a
   * first run (and must not resurrect the primary slot).
   */
  firstRun: boolean
}

function isPrimarySlotAccount(acc: ManagedAccount): boolean {
  return Boolean(acc.systemHome || acc.id === 'acc_primary')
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

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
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

function stripLegacyFamilyState(parsed: AccountPoolData): void {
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

export class PoolStore {
  private readonly baseDir: string
  private readonly file: string
  /**
   * Account ids this process has seen (loaded from disk + created here). On
   * persist, disk ids OUTSIDE this set were added by another host process and
   * are preserved instead of being clobbered (same merge contract as
   * sessions.json: web + headless share this file).
   */
  private readonly knownIds = new Set<string>()
  /** Serialized snapshot of the last successful persist/load; skips no-op writes. */
  private persistedJson = ''

  constructor(baseDir: string) {
    this.baseDir = baseDir
    this.file = join(baseDir, 'pool.json')
  }

  /** Record an account id this process created (or loaded) so persist won't treat it as foreign. */
  markKnown(id: string): void {
    this.knownIds.add(id)
  }

  /**
   * Remember the current snapshot as the last cleanly-persisted one. Called
   * once after construction so the first steady-state persist is a no-op.
   */
  snapshot(data: AccountPoolData): void {
    this.persistedJson = JSON.stringify(data)
  }

  load(): PoolStoreLoadResult {
    const primary = this.readPoolFile(this.file)
    if (primary) return { data: primary, recoveredFromLastGood: false, firstRun: false }
    // Torn or corrupt file (concurrent hosts, truncated download, manual edit):
    // keep a forensic copy, then prefer the last snapshot this process wrote
    // cleanly instead of presenting the user with an empty pool.
    try {
      if (existsSync(this.file)) copyFileSync(this.file, this.file + '.corrupt-' + Date.now())
    } catch {
      // best effort
    }
    const lastGood = this.readPoolFile(this.file + '.last-good')
    if (lastGood) return { data: lastGood, recoveredFromLastGood: true, firstRun: false }
    // No pool file anywhere: nothing has ever been installed here.
    const firstRun = !existsSync(this.file) && !existsSync(this.file + '.last-good')
    return { data: defaultPoolData(), recoveredFromLastGood: false, firstRun }
  }

  private readPoolFile(file: string): AccountPoolData | null {
    try {
      if (existsSync(file)) {
        const raw = readFileSync(file, 'utf8')
        const parsed = JSON.parse(raw) as AccountPoolData
        if (parsed && Array.isArray(parsed.accounts)) {
          // Migration: the Gemini Web login feature was removed — drop any
          // legacy web-session accounts entirely (and purge dangling active
          // pointers to them) on next persist.
          parsed.accounts = parsed.accounts.filter((acc) => acc && typeof acc === 'object' && (acc as { type?: string }).type !== 'gemini-web')
          const liveIds = new Set(parsed.accounts.map((a) => a.id))
          if (parsed.lastActiveAccountId && !liveIds.has(parsed.lastActiveAccountId)) parsed.lastActiveAccountId = undefined
          if (parsed.primaryAccountId && !liveIds.has(parsed.primaryAccountId)) parsed.primaryAccountId = undefined
          if (parsed.activeCreditsAccountId && !liveIds.has(parsed.activeCreditsAccountId)) parsed.activeCreditsAccountId = undefined
          stripLegacyFamilyState(parsed)
          if (parsed.activeAccountIds) {
            for (const [fam, id] of Object.entries(parsed.activeAccountIds)) {
              if (!id || !liveIds.has(id)) delete parsed.activeAccountIds[fam as ModelFamily]
            }
          }
          for (const acc of parsed.accounts) {
            // Normalize PARTIAL records: a hand-edited or older pool.json whose
            // account lacks cooldowns/quotas used to throw a TypeError inside
            // isAccountEligible -> selectAccount, so EVERY turn failed with an
            // opaque internal error and no failover at all.
            if (!acc || typeof acc !== 'object') continue
            if (acc.cooldowns === undefined || acc.cooldowns === null) acc.cooldowns = {}
            if (acc.quotas === undefined || acc.quotas === null) acc.quotas = {}
            if (acc.enabled === undefined) acc.enabled = true
            // A hand-edited record may have written a non-object here; the
            // eligibility checks index into it per family.
            if (
              acc.quotaGateClearedAt !== undefined
              && (typeof acc.quotaGateClearedAt !== 'object' || acc.quotaGateClearedAt === null)
            ) {
              acc.quotaGateClearedAt = undefined
            }
            for (const [fam, cd] of Object.entries(acc.cooldowns)) {
              if (cd && cd.reason === 'agy run aborted by caller') {
                delete acc.cooldowns[fam as ModelFamily]
              }
            }
          }
          return {
            ...defaultPoolData(),
            ...parsed,
            mode: 'sequential',
          }
        }
      }
    } catch {
      // Unparsable: the caller decides whether a last-good snapshot exists.
    }
    return null
  }

  /**
   * Write `data` to pool.json, merging in accounts another host process added
   * since our last look. Returns the data the manager should hold afterwards;
   * on a write failure it returns the ORIGINAL `data` (unchanged), matching the
   * old in-class persist.
   */
  persist(data: AccountPoolData): AccountPoolData {
    const serialized = JSON.stringify(data)
    // Merge with whatever another host process wrote since our last look so
    // web + headless stop erasing each other's accounts/cooldowns: disk
    // accounts this process has never seen are appended; everything else
    // (including deletions of ids we know) stays as this process wrote it.
    let merged: AccountPoolData = data
    try {
      if (existsSync(this.file)) {
        const onDisk = JSON.parse(readFileSync(this.file, 'utf8')) as AccountPoolData
        const base = this.persistedJson
          ? (JSON.parse(this.persistedJson) as AccountPoolData)
          : null
        const baseMap = new Map((base?.accounts ?? []).map((a) => [a.id, a]))
        if (onDisk && Array.isArray(onDisk.accounts)) {
          stripLegacyFamilyState(onDisk)
          const onDiskMap = new Map(
            onDisk.accounts
              .filter((a): a is ManagedAccount => Boolean(a && typeof a === 'object' && a.id !== undefined))
              .map((a) => [a.id, a]),
          )
          // 3-way merge for shared accounts (non-mutating until writeJsonAtomic succeeds).
          let accountMerged = false
          const now = Date.now()
          const nextAccounts = data.accounts.map((ourAcc) => {
            const diskAcc = onDiskMap.get(ourAcc.id)
            if (!diskAcc || !this.knownIds.has(ourAcc.id)) return ourAcc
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
            (a) => a && typeof a === 'object' && a.id !== undefined && !ours.has(a.id) && !this.knownIds.has(a.id)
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
          if (foreign.length > 0 || accountMerged || adoptPrimaryDismissed || adoptPrimaryCleared) {
            const combined = adoptPrimaryCleared
              ? [
                  ...foreign.filter(isPrimarySlotAccount),
                  ...nextAccounts,
                  ...foreign.filter((a) => !isPrimarySlotAccount(a)),
                ]
              : [...nextAccounts, ...foreign]
            merged = {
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
          }
        }
      }
    } catch {
      // unreadable/partial file: this process's view wins
    }
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      if (serialized === this.persistedJson && merged === data) return merged
      const body = JSON.stringify(merged, null, 2)
      writeJsonAtomic(this.file, body)
      for (const acc of merged.accounts) this.knownIds.add(acc.id)
      this.persistedJson = JSON.stringify(merged)
      // Keep a clean snapshot beside the pool so a torn write elsewhere can be
      // recovered on the next start (#90). Best effort: the primary write won.
      try {
        writeJsonAtomic(this.file + '.last-good', body)
      } catch {
        // recovery copy is optional
      }
      return merged
    } catch (e) {
      // Persistence failure used to be fully silent: cooldowns/quota state
      // quietly evaporated on restart. Surface it once per failure instead.
      try {
        // No logger reaches this class; stderr is the honest channel.
        console.error('[dsh-agy-link] pool persist failed: ' + String(e))
      } catch {
        // ignore
      }
      return data
    }
  }

  /**
   * Seeds the primary (system-HOME) account on FIRST INSTALL ONLY.
   *
   * The primary account rides the REAL system HOME with no directory
   * isolation: agy 1.1.15+ persists credentials in the macOS Keychain
   * ("Antigravity Safe Storage"), not in a ~/.gemini token file, so copying
   * files cannot migrate sign-in state. Injecting HOME would log the
   * primary account out of agy entirely (observed: "Please sign in").
   * Only SECONDARY pool accounts get isolated HOME directories, created
   * and signed in via /agy add-account.
   *
   * Deleting the primary slot is a deliberate user decision and is FINAL:
   * re-creating it on every boot resurrected a row the user had removed. The
   * decision is recorded as `primarySeeded` (persisted), so it survives
   * restarts, upgrades and multi-process boots. `/agy auth` (or a fresh
   * `pool.json`) is the explicit way back.
   *
   * `getSysProxy` is called only when a primary actually has to be created
   * (the caller owns the host dependency), so the system-proxy probe keeps its
   * old lazy timing.
   */
  bootstrapDefaultAccount(
    data: AccountPoolData,
    getSysProxy: (() => string | undefined) | undefined,
    opts: { firstRun: boolean },
  ): AccountPoolData {
    if (data.accounts.some((a) => a.systemHome)) {
      // A live primary exists: the seed already happened. Nothing to write —
      // loading an existing pool must never rewrite account data (locale
      // changes are display-only).
      return data
    }
    // The marker is the authority: once seeded, a missing primary means the
    // user deleted it. `primaryDismissed` is honoured too: it is the flag an
    // older build wrote for exactly this decision, and a pool written by that
    // build must not resurrect the row either.
    if (data.primarySeeded === true) return data
    if (data.primaryDismissed === true && data.accounts.length > 0) return data
    // Pre-marker installs (pool.json written before this flag existed): the
    // installation already happened, so a missing primary slot is an existing
    // decision, not a first run. Adopt it and back-fill the marker.
    if (!opts.firstRun) {
      data.primarySeeded = true
      return this.persist(data)
    }

    const sysProxy = getSysProxy?.()
    const primary: ManagedAccount = {
      id: 'acc_primary',
      alias: 'Primary account (system sign-in)',
      defaultAlias: true,
      dir: '',
      systemHome: true,
      ...(sysProxy ? { proxyUrl: sysProxy } : {}),
      enabled: true,
      createdAt: Date.now(),
      cooldowns: {},
      quotas: {},
    }

    data.accounts.unshift(primary)
    data.primaryAccountId = primary.id
    data.primarySeeded = true
    return this.persist(data)
  }

  /**
   * Migrates pool files created before Keychain-aware primaries: an
   * acc_primary that carries an isolated dir (and likely a broken token
   * copy) is converted back to the system HOME so agy stays signed in.
   * The stale directory is left untouched (never deletes user data).
   */
  normalizeLegacyPrimary(data: AccountPoolData): AccountPoolData {
    const primary = data.accounts.find((a) => a.id === 'acc_primary' || a.systemHome)
    if (!primary) return data
    let changed = false
    // Locale changes must not rewrite existing account data.
    if (!primary.systemHome || primary.dir) {
      primary.dir = ''
      primary.systemHome = true
      primary.alias = 'Primary account (system sign-in)'
      primary.defaultAlias = true
      data.primaryAccountId = primary.id
      changed = true
    }
    // On Windows, self-heal primary email from durable .primary-credential.json if present
    if (process.platform === 'win32') {
      try {
        const credFile = join(this.baseDir, '.primary-credential.json')
        if (existsSync(credFile)) {
          const parsed = JSON.parse(readFileSync(credFile, 'utf8')) as { email?: string }
          if (parsed && typeof parsed.email === 'string' && parsed.email && primary.email !== parsed.email) {
            primary.email = parsed.email
            changed = true
          }
        }
      } catch {
        // best-effort
      }
    }
    if (changed) return this.persist(data)
    return data
  }
}
