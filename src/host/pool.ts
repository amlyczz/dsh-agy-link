// AccountPoolManager: multi-profile credential isolation, family-scoped cooldown,
// and sticky sequential drain scheduling for Google Antigravity accounts.
//
// Persistence lives in domain/accounts/store.ts, pure selection/ordering in
// domain/accounts/selection.ts, and CRUD/admin scheduling in
// domain/accounts/admin.ts. This class owns the in-memory cache and delegates,
// keeping every public method signature unchanged.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { macFileAuthOnly, stateDir } from '../common/config.ts'
import {
  accountHasArgon,
  argonSharesGoogleGroup,
  baseModelSlug,
  resolveFamilyPinnedId,
  sharedArgonPeerFamily,
  type AccountPlanTier,
  type AccountPlanTierSource,
  type AccountPoolData,
  type BankedQuotaReset,
  type FamilyQuotaInfo,
  type ManagedAccount,
  type ModelFamily,
  type QuotaUnavailableState,
} from '../common/pool-types.ts'
import { accountCanServeModel } from './model-support.ts'
import { defaultPoolDir } from '../domain/accounts/paths.ts'
import { PoolAdmin } from '../domain/accounts/admin.ts'
import { earliestAvailableCountdown, earliestResetCountdown, sweepOldAgyLogs, sweepOldAgyLogsAsync } from '../domain/accounts/countdown.ts'
import type { SweepRun } from '../common/dir-sweep.ts'
import { PoolStore } from '../domain/accounts/store.ts'
import { reconcileCooldownsFromQuota } from '../domain/accounts/cooldown-reconcile.ts'
import { freshlyExhaustedFamilies } from '../domain/accounts/quota-exhaustion.ts'
import {
  LOW_QUOTA_5H,
  LOW_QUOTA_WEEKLY,
  explainIneligibility,
  findPinnedCandidate,
  isAccountEligible,
  isModelQuotaClear,
  orderCandidates,
  pickEligibleAccount,
  resolveEligibleActiveAccountId,
  resolveGoogleAnchorAccountId,
  type AccountIneligibilityReason,
} from '../domain/accounts/selection.ts'
import { isAccountCreditsEligible } from '../domain/accounts/waterfall.ts'
import type { PoolSelectionPolicy } from '../common/routing-types.ts'
import { QUOTA_FAMILIES, normalizeModelFamily } from '../common/quota-bench.ts'
import { resolveAccountPlanTier } from '../common/plan-tier.ts'
import { detectSystemProxy } from './wincred.ts'
import { ensureIsolatedKeychain } from './runner.ts'

export { defaultPoolDir } from '../domain/accounts/paths.ts'
// Re-exported so the public surface of this module is unchanged: these used to
// be defined here and are still reachable from `src/host/pool.ts`.
export { LOW_QUOTA_5H, LOW_QUOTA_WEEKLY }
export type { AccountIneligibilityReason }

export class AccountPoolManager {
  private data: AccountPoolData
  private readonly baseDir: string
  /** Durable pool.json persistence (load/merge/atomic-write); owns the file bookkeeping. */
  private readonly store: PoolStore
  /** CRUD/admin scheduling over the cache, persisted through `store`. */
  private readonly admin: PoolAdmin

  /**
   * Consecutive non-authoritative auth failures per account id (noteAuthFailure).
   * Deliberately in-memory: losing the streak on restart only costs one extra
   * confirmation round, while persisting it could quarantine an account for a
   * blip that healed while the process was down.
   */
  private readonly authStrikes = new Map<string, number>()
  private readonly unsupportedModels = new Map<string, Map<string, number>>()
  private catalog?: {
    get(accountId?: string): { models?: readonly { id: string }[]; source?: string }
    getAccountCatalog?(accountId?: string): { models?: readonly { id: string }[]; source?: string } | undefined
  }
  /** True when load() had to fall back to pool.json.last-good (observable for diagnostics). */
  recoveredFromLastGood = false
  /** Callback fired whenever the active/primary account changes. */
  onAccountSwitch?: (accountId: string, family?: ModelFamily) => void
  /** Callback fired whenever an account is deleted from the pool. */
  onAccountRemoved?: (accountId: string) => void
  /** Callback fired after an account's quota snapshot is persisted. */
  onQuotaUpdated?: (account: ManagedAccount) => void
  /** Callback fired whenever durable pool state changes (wakes waiting dispatches). */
  onChange?: () => void
  private policyGetter: () => PoolSelectionPolicy = () => 'expiry_first'
  private lowQuotaCooldownGetter: () => boolean = () => true

  setPolicyGetter(getter: () => PoolSelectionPolicy): void { this.policyGetter = getter }
  setLowQuotaCooldownGetter(getter: () => boolean): void { this.lowQuotaCooldownGetter = getter }
  isLowQuotaCooldownEnabled(): boolean { return this.lowQuotaCooldownGetter() }

  setCatalog(catalog: {
    get(accountId?: string): { models?: readonly { id: string }[]; source?: string }
    getAccountCatalog?(accountId?: string): { models?: readonly { id: string }[]; source?: string } | undefined
  }): void {
    this.catalog = catalog
  }

  constructor(baseDir = defaultPoolDir()) {
    this.baseDir = baseDir
    this.store = new PoolStore(baseDir)
    const loaded = this.store.load()
    this.data = loaded.data
    this.recoveredFromLastGood = loaded.recoveredFromLastGood
    this.data = this.store.bootstrapDefaultAccount(this.data, detectSystemProxy, { firstRun: loaded.firstRun })
    this.data = this.store.normalizeLegacyPrimary(this.data)
    this.store.snapshot(this.data)
    for (const acc of this.data.accounts) this.store.markKnown(acc.id)
    this.admin = new PoolAdmin({
      baseDir,
      authStrikes: this.authStrikes,
      getData: () => this.data,
      persist: () => this.persist(),
      markKnown: (id) => this.store.markKnown(id),
      ensureIsolatedKeychain,
      pool: this,
      selectAccount: (family, model) => this.selectAccount(family, model),
      getPolicy: () => this.policyGetter(),
    })
    if (macFileAuthOnly()) {
      for (const account of this.data.accounts) {
        if (account.systemHome && account.enabled) this.admin.setAccountEnabled(account.id, false)
      }
    }
    this.admin.dropModelScopedCooldowns()
  }

  catalogForAccount(accountId: string): { models?: readonly { id: string }[]; source?: string } | undefined {
    if (!this.catalog) return undefined
    if (typeof this.catalog.getAccountCatalog === 'function') {
      return this.catalog.getAccountCatalog(accountId)
    }
    return this.catalog.get(accountId)
  }

  /** Determine whether a managed account supports a specific model. */
  isModelSupported(acc: ManagedAccount, model: string): boolean {
    return accountCanServeModel(acc, model, { unsupportedModels: this.unsupportedModels, catalogFor: (id) => this.catalogForAccount(id), pool: this })
  }

  markModelUnsupported(accountId: string, model: string): void {
    const learned = this.unsupportedModels.get(accountId) ?? new Map<string, number>()
    this.unsupportedModels.set(accountId, learned)
    learned.set(baseModelSlug(model), Date.now())
  }

  /**
   * Directory holding `pool.json` and the durable primary credential. Exposed
   * so credential handling is anchored on the pool actually in use instead of
   * a hidden process-global path (which made tests write to the real pool).
   */
  get dir(): string {
    return this.baseDir
  }

  private persist(): void {
    this.data = this.store.persist(this.data)
    this.onChange?.()
  }

  getPoolData(defaultProxy?: string): Readonly<AccountPoolData> {
    const sysProxy = defaultProxy || detectSystemProxy()
    const now = Date.now()
    const policy = this.policyGetter()
    const resolvedActiveAccountIds: Partial<Record<ModelFamily, string>> = {}
    for (const fam of QUOTA_FAMILIES) {
      const resolved = resolveEligibleActiveAccountId(this.data.accounts, this.data.activeAccountIds, fam, this, now, undefined, this.authStrikes, policy, this.data.lastActiveAccountId)
      if (resolved) resolvedActiveAccountIds[fam] = resolved
    }
    return {
      ...this.data,
      resolvedActiveAccountIds,
      activeAccountId: this.peekActiveAccountId('google'),
      ...(sysProxy ? { systemProxy: sysProxy } : {}),
    }
  }

  getAccounts(): readonly ManagedAccount[] {
    return this.data.accounts
  }

  getAccount(id: string): ManagedAccount | undefined {
    return this.data.accounts.find((a) => a.id === id)
  }

  /** Create an isolated staging directory for an unverified account login attempt. */
  createStagingSlot(): { id: string; dir: string } {
    return this.admin.createStagingSlot()
  }

  /** Commit a successfully authenticated staging account into the pool. */
  commitStagingAccount(id: string, dir: string, alias?: string, email?: string, proxyUrl?: string): ManagedAccount {
    return this.admin.commitStagingAccount(id, dir, alias, email, proxyUrl)
  }

  cleanupStagingSlot(dir: string): void { this.admin.cleanupStagingSlot(dir) }
  sweepStaleStaging(): number { return this.admin.sweepStaleStaging() }
  sweepOldLogs(maxDays = 7): number { return sweepOldAgyLogs(this.data.accounts, homedir(), maxDays, Date.now(), [join(stateDir(), 'logs')]) }
  sweepStaleStagingAsync(run: SweepRun): Promise<number> { return this.admin.sweepStaleStagingAsync(run) }
  sweepOldLogsAsync(maxDays: number, run: SweepRun): Promise<number> {
    return sweepOldAgyLogsAsync(this.data.accounts, homedir(), maxDays, Date.now(), [join(stateDir(), 'logs')], run)
  }
  createAccountSlot(alias?: string): ManagedAccount { return this.admin.createAccountSlot(alias) }

  deleteAccount(id: string): boolean {
    const wasActive = this.data.activeAccountIds?.google === id || this.data.lastActiveAccountId === id
    const ok = this.admin.deleteAccount(id)
    if (ok) {
      this.unsupportedModels.delete(id)
      this.authStrikes.delete(id)
      this.onAccountRemoved?.(id)
      const next = wasActive ? this.data.accounts.find((a) => a.enabled && !a.authRequired)?.id : undefined
      if (next) this.onAccountSwitch?.(next)
    }
    return ok
  }

  ensurePrimaryAccount(proxyUrl?: string, alias?: string): ManagedAccount { return this.admin.ensurePrimaryAccount(proxyUrl || detectSystemProxy(), alias) }
  setAccountProxy(id: string, proxyUrl?: string): boolean { return this.admin.setAccountProxy(id, proxyUrl) }
  setAccountAlias(id: string, alias: string): boolean { return this.admin.setAccountAlias(id, alias) }
  setAccountPlanTier(id: string, tier: AccountPlanTier | undefined, source?: AccountPlanTierSource, opts?: { allowDowngrade?: boolean }): boolean { return this.admin.setAccountPlanTier(id, tier, source, opts) }
  setPlanTierOverride(id: string, tier: AccountPlanTier | undefined): boolean { return this.admin.setPlanTierOverride(id, tier) }
  setAccountUseG1Credits(id: string, enabled: boolean | undefined): boolean { return this.admin.setAccountUseG1Credits(id, enabled) }
  setAccountAiCredits(id: string, balance: number): boolean { return this.admin.setAccountAiCredits(id, balance) }
  setAccountBankedResets(id: string, resets: BankedQuotaReset[] | undefined): boolean { return this.admin.setAccountBankedResets(id, resets) }

  setAccountEnabled(id: string, enabled: boolean): boolean {
    if (enabled && macFileAuthOnly() && this.getAccount(id)?.systemHome) return false
    const wasActive = this.data.activeAccountIds?.google === id || this.data.lastActiveAccountId === id
    const ok = this.admin.setAccountEnabled(id, enabled)
    if (ok && (!enabled ? wasActive : !this.data.lastActiveAccountId)) {
      const next = this.data.accounts.find((a) => a.enabled && !a.authRequired)?.id
      if (next) this.onAccountSwitch?.(next)
    }
    return ok
  }

  /**
   * Record the account a run actually spawned with. The console derives its
   * single "in use" badge from this; exactly one account runs agy at a time.
   */
  markAccountActive(id: string, family: ModelFamily = 'google'): void {
    this.admin.markAccountActive(id, family)
  }

  /**
   * Manually pin the active slot for one family (console "设为当前使用").
   * The pin survives until the scheduler legitimately rotates away (quota
   * exhaustion / cooldown / auth flag) — getActiveAccountId still enforces
   * eligibility, so pinning an ineligible slot simply does not stick.
   */
  setActiveAccount(id: string, family: ModelFamily = 'google'): boolean {
    const prev = this.getActiveAccountId(family)
    const ok = this.admin.setActiveAccount(id, family)
    if (ok && id !== prev) {
      this.onAccountSwitch?.(id, family)
    }
    return ok
  }

  markAuthRequired(id: string, reason?: string): void {
    this.admin.markAuthRequired(id, reason)
  }

  /**
   * Confirmation-gated quarantine for auth-classified failures that carry NO
   * authoritative evidence (no invalid_grant / revoked / unauthorized_client).
   * Returns true when the account is now hard-quarantined.
   */
  noteAuthFailure(id: string, reason?: string): boolean {
    return this.admin.noteAuthFailure(id, reason)
  }

  /**
   * External re-login detected (agy logout + new login): identity-bound state
   * from the PREVIOUS account must not leak onto the new one.
   */
  resetAccountIdentity(id: string, newEmail: string, resetAlias = false): void {
    this.admin.resetAccountIdentity(id, newEmail, resetAlias)
  }

  clearAuthRequired(id: string, force = false): void {
    this.admin.clearAuthRequired(id, force)
  }
  noteAuthReverifyAttempt(id: string): void { this.admin.noteAuthReverifyAttempt(id) }
  healAuthFlagsFromQuota(): string[] { return this.admin.healAuthFlagsFromQuota() }

  /** Drop an email label that is provably wrong (e.g. a foreign token overwrote it). */
  clearAccountEmail(id: string): void {
    this.admin.clearAccountEmail(id)
  }

  setPrimaryAccount(id: string): boolean {
    if (macFileAuthOnly() && this.getAccount(id)?.systemHome) return false
    const prev = this.data.primaryAccountId
    const ok = this.admin.setPrimaryAccount(id)
    if (ok && id !== prev) {
      this.onAccountSwitch?.(id)
    }
    return ok
  }

  reorderAccounts(ids: string[]): boolean {
    const prevActive = this.peekActiveAccountId('google')
    const ok = this.admin.reorderAccounts(ids)
    if (ok) {
      const nextActive = this.peekActiveAccountId('google')
      if (nextActive && nextActive !== prevActive) {
        this.onAccountSwitch?.(nextActive)
      }
    }
    return ok
  }

  setMode(_mode: 'sequential' = 'sequential'): void {
    this.admin.setMode('sequential')
  }

  /** Determine whether a managed account has confirmed access to Gemini 4 Argon. */
  accountHasArgon(acc: ManagedAccount): boolean {
    return accountHasArgon(acc, this, this.catalogForAccount(acc.id))
  }

  /**
   * Why this account cannot serve `family` right now, or null when it can.
   */
  explainIneligibility(
    acc: ManagedAccount,
    family: ModelFamily,
    now = Date.now(),
    model?: string,
  ): AccountIneligibilityReason | null {
    return explainIneligibility(acc, family, now, this, model, this.lowQuotaCooldownGetter())
  }

  /** Check whether an account is eligible to serve requests for the given family. */
  isAccountEligible(acc: ManagedAccount, family: ModelFamily, now = Date.now()): boolean {
    return isAccountEligible(acc, family, now, this, undefined, this.lowQuotaCooldownGetter())
  }

  /** Check whether an account is eligible to serve requests for the given family and model. */
  isAccountEligibleForModel(acc: ManagedAccount, family: ModelFamily, model?: string, now = Date.now()): boolean {
    return this.explainIneligibility(acc, family, now, model) === null
  }

  /** Record a 429 scoped to ONE model's quota bucket (e.g. the image model). */
  recordModelFailure(id: string, model: string, reason: string, serverResetTime?: string): void {
    this.admin.recordModelFailure(id, model, reason, serverResetTime)
  }

  /** Clear one model's cooldown after a successful call on it. */
  recordModelSuccess(id: string, model: string): void {
    this.admin.recordModelSuccess(id, model)
  }

  /** Returns the currently active and healthy account ID (see PoolAdmin). */
  peekActiveAccountId(family: ModelFamily = 'google', model?: string): string | undefined { return this.admin.peekActiveAccountId(family, model, this.policyGetter()) }
  getActiveAccountId(family: ModelFamily = 'google', model?: string): string | undefined { return this.admin.getActiveAccountId(family, model) }
  markCreditsAccountActive(id: string): void { this.admin.markCreditsAccountActive(id) }
  recordCreditsSuccess(id: string): void { this.admin.recordCreditsSuccess(id) }
  recordCreditsFailure(id: string, reason: string, opts?: { depleted?: boolean; advanceOnly?: boolean; serverResetTime?: string; useG1CreditsGlobal?: boolean; family?: ModelFamily }): string | null { return this.admin.recordCreditsFailure(id, reason, opts) }
  resetActivePointersForPolicyChange(): void { this.admin.resetActivePointersForPolicyChange() }
  isAccountCreditsEligible(acc: ManagedAccount, family: ModelFamily, useG1CreditsGlobal: boolean, model?: string, now = Date.now()): boolean { return isAccountCreditsEligible(acc, family, now, this, { useG1Credits: useG1CreditsGlobal }, model) }

  /**
   * Move the active pointer past `fromId` for one family WITHOUT cooling the
   * account down, and return the account the next run should use (see PoolAdmin).
   */
  advanceAccount(fromId: string, family: ModelFamily, model?: string): string | null {
    const nextId = this.admin.advanceAccount(fromId, family, model)
    if (nextId && nextId !== fromId) {
      this.onAccountSwitch?.(nextId, family)
    }
    return nextId
  }

  updateAccountQuotas(id: string, quotas: Partial<Record<ModelFamily, FamilyQuotaInfo>>, email?: string): void {
    const acc = this.getAccount(id)
    if (!acc) return
    const prevQuotas = acc.quotas
    acc.quotas = { ...acc.quotas, ...quotas }
    if (email) acc.email = email

    // Heal a stored tier contradicted by fresh evidence while preserving ACP-verified tier source.
    const healed = resolveAccountPlanTier(acc)
    if (healed !== undefined && acc.planTier !== healed) {
      acc.planTier = healed
      if (acc.planTierSource !== 'acp') delete acc.planTierSource
    }

    // Reconcile superseded cooldowns and proactively advance exhausted families
    // (a snapshot the user already overrode never rotates the pool).
    const now = Date.now()
    reconcileCooldownsFromQuota(acc, prevQuotas, quotas, now)
    for (const famKey of freshlyExhaustedFamilies(acc, quotas, now, this.lowQuotaCooldownGetter())) {
      const famPinned = this.data.activeAccountIds?.[famKey]
      const usesGoogleFallback = famKey === 'google' || (famKey === 'argon' && argonSharesGoogleGroup(acc))
      if (famPinned === id || (famPinned === undefined && usesGoogleFallback && this.data.lastActiveAccountId === id)) {
        this.advanceAccount(id, famKey)
      }
      // Folded/shared Argon pool rides the Gemini bucket when no dedicated argon row exists.
      const argonPinned = this.data.activeAccountIds?.argon
      if (famKey === 'google' && argonSharesGoogleGroup(acc) && (argonPinned === id || (argonPinned === undefined && this.data.lastActiveAccountId === id))) {
        this.advanceAccount(id, 'argon')
      }
    }

    this.persist()
    this.onQuotaUpdated?.(this.getAccount(id) ?? acc)
  }

  /**
   * Record that the last refresh produced no authoritative snapshot.
   *
   * Kept on the account (not just in a log line) because the console has to be
   * able to say WHY a row is frozen: a failed summary keeps the previous
   * complete value by design, so the numbers alone can never show staleness.
   */
  noteQuotaUnavailable(id: string, state: QuotaUnavailableState): void {
    const acc = this.getAccount(id)
    if (!acc) return
    acc.quotaUnavailable = state
    this.persist()
  }

  /** Clear the marker once an authoritative snapshot arrives. */
  clearQuotaUnavailable(id: string): void {
    const acc = this.getAccount(id)
    if (!acc?.quotaUnavailable) return
    delete acc.quotaUnavailable
    this.persist()
  }

  /**
   * Drop one family's quota row.
   *
   * Used when stored numbers provably cannot be attributed to this account —
   * `updateAccountQuotas` only merges, so an untrustworthy row would otherwise
   * survive every refresh.
   */
  clearQuotaFamily(id: string, family: ModelFamily): void {
    const acc = this.getAccount(id)
    if (!acc?.quotas || acc.quotas[family] === undefined) return
    delete acc.quotas[family]
    this.persist()
  }

  /** Records a rate-limit / 429 error and sets cooldown for the requested model family. */
  recordFailure(id: string, family: ModelFamily, reason: string, serverResetTime?: string): void {
    const prev = this.data.activeAccountIds?.[family] ?? this.data.lastActiveAccountId
    this.admin.recordFailure(id, family, reason, serverResetTime)
    const next = this.data.activeAccountIds?.[family] ?? this.data.lastActiveAccountId
    if (next && next !== prev) {
      this.onAccountSwitch?.(next, family)
    }
  }

  /** Records a successful run, clearing failure counter and authRequired flag for the family. */
  recordSuccess(id: string, family: ModelFamily): void {
    this.admin.recordSuccess(id, family)
  }

  /** True when this account has reported a dedicated quota group for `family`. */
  hasDedicatedGroup(id: string, family: ModelFamily): boolean {
    return this.getAccount(id)?.dedicatedGroups?.includes(family) === true
  }

  /**
   * Remember that `family` has its own quota group on this account.
   * Persists only on an actual change so a steady-state poll stays write-free.
   */
  noteDedicatedGroup(id: string, family: ModelFamily): void {
    const acc = this.getAccount(id)
    if (!acc) return
    if (acc.dedicatedGroups?.includes(family)) return
    acc.dedicatedGroups = [...(acc.dedicatedGroups ?? []), family]
    this.persist()
  }

  /** Forget a family's dedicated group after it stopped being reported. */
  forgetDedicatedGroup(id: string, family: ModelFamily): void {
    const acc = this.getAccount(id)
    if (!acc?.dedicatedGroups?.includes(family)) return
    acc.dedicatedGroups = acc.dedicatedGroups.filter((f) => f !== family)
    this.persist()
  }

  /**
   * Reset cooldown timers.
   *
   * `includeQuotaBench` (set by the user-facing `/agy clear-cooldown` command
   * and its HTTP twin) ALSO lifts the proactive low-quota rotation for the
   * cached snapshot. The override records that snapshot's `updatedAt`, so the
   * safety gate re-arms as soon as a poll produces fresher data. Internal
   * callers (orphan release, CLI quota cleanup) leave it off: they only mean to
   * drop a 429 timer.
   */
  clearCooldown(id?: string, family?: ModelFamily, includeQuotaBench = false): void {
    this.admin.clearCooldown(id, family, includeQuotaBench)
  }

  private syncSharedSelect(acc: ManagedAccount, family: ModelFamily): boolean {
    const peer = sharedArgonPeerFamily(acc, family)
    if (!peer) return false
    const curPeer = this.data.activeAccountIds?.[peer]
    const curPeerAcc = curPeer ? this.getAccount(curPeer) : undefined
    if (peer === 'argon' && curPeerAcc && curPeerAcc.quotas?.argon !== undefined && !argonSharesGoogleGroup(curPeerAcc)) {
      return false
    }
    let changed = false
    if (curPeer !== acc.id && this.isAccountEligible(acc, peer)) {
      this.data.activeAccountIds![peer] = acc.id
      changed = true
    }
    if (peer === 'google' && this.data.activeAccountIds?.google === acc.id && this.data.lastActiveAccountId !== acc.id) {
      this.data.lastActiveAccountId = acc.id
      changed = true
    }
    return changed
  }

  private commitSelectedAccount(picked: ManagedAccount, family: ModelFamily, prevId?: string): void {
    if (!this.data.activeAccountIds) this.data.activeAccountIds = {}
    this.data.activeAccountIds[family] = picked.id
    if (family === 'google' || !this.data.lastActiveAccountId) this.data.lastActiveAccountId = picked.id
    this.syncSharedSelect(picked, family)
    this.persist()
    if (prevId && prevId !== picked.id) this.onAccountSwitch?.(picked.id, family)
  }

  private anchorForFamily(family: ModelFamily, now: number, policy: PoolSelectionPolicy): string | undefined {
    return family === 'google'
      ? undefined
      : resolveGoogleAnchorAccountId(this.data.accounts, this.data.activeAccountIds, this.data.lastActiveAccountId, this, now, this.authStrikes, policy)
  }

  /** Sticky Sequential Drain: keep the active account until it is unusable. */
  selectAccount(family: ModelFamily, model?: string, quotaModel?: string): ManagedAccount | null {
    const now = Date.now()
    const candidates = this.data.accounts.filter(
      (acc) =>
        this.isAccountEligibleForModel(acc, family, model, now) &&
        (quotaModel === undefined || quotaModel === '' || isModelQuotaClear(acc, family, quotaModel, now, this.lowQuotaCooldownGetter())),
    )
    if (candidates.length === 0) return null
    const policy = this.policyGetter()
    const anchorId = this.anchorForFamily(family, now, policy)
    const activeId = resolveFamilyPinnedId(this.data.accounts, this.data.activeAccountIds, family) ?? anchorId
    const activeCandidate = findPinnedCandidate(candidates, this.data.activeAccountIds, family, anchorId)
    if (activeCandidate) {
      if (!this.data.activeAccountIds) this.data.activeAccountIds = {}
      const famChanged = this.data.activeAccountIds[family] !== activeCandidate.id
      if (famChanged) this.data.activeAccountIds[family] = activeCandidate.id
      const peerMoved = this.syncSharedSelect(activeCandidate, family)
      const needLast = (family === 'google' || !this.data.lastActiveAccountId) && this.data.lastActiveAccountId !== activeCandidate.id
      if (famChanged || needLast || peerMoved) {
        if (needLast) this.data.lastActiveAccountId = activeCandidate.id
        this.persist()
      }
      return activeCandidate
    }
    const nextAccount: ManagedAccount = orderCandidates(this.data.accounts, candidates, family, activeId, now, this.authStrikes, policy)[0]!
    this.commitSelectedAccount(nextAccount, family, activeId)
    return nextAccount
  }

  /** Pick an eligible account WITHOUT mutating the active pointer (image rotation). */
  findAccount(family: ModelFamily, model?: string, quotaModel?: string, avoid?: readonly string[]): ManagedAccount | null {
    const now = Date.now()
    const policy = this.policyGetter()
    const activeId = resolveFamilyPinnedId(this.data.accounts, this.data.activeAccountIds, family) ?? this.anchorForFamily(family, now, policy)
    return pickEligibleAccount(this.data.accounts, this, {
      family,
      ...(model === undefined ? {} : { model }),
      ...(quotaModel === undefined ? {} : { quotaModel }),
      ...(avoid === undefined ? {} : { avoid }),
      ...(activeId === undefined ? {} : { activeId }),
      now,
      authStrikes: this.authStrikes,
      policy,
    })
  }

  /** Get countdown in milliseconds until the earliest account in cooldown resets. */
  getEarliestResetCountdown(family: ModelFamily): number | null {
    return earliestResetCountdown(this.data.accounts, family)
  }

  /** Earliest moment ANY enabled account can serve `family` again. */
  getEarliestAvailableCountdown(family: ModelFamily): number | null {
    return earliestAvailableCountdown(this.data.accounts, family, Date.now(), undefined, this.lowQuotaCooldownGetter())
  }
}