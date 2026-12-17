// Account-pool administration and scheduling, extracted from AccountPoolManager.
//
// Everything here operates on the pool's `AccountPoolData` (the manager's
// in-memory cache) and persists through injected callbacks, so this module
// needs no host dependencies: the keychain hook, the scheduler and the
// persistence/store are supplied by the caller. AccountPoolManager keeps thin
// delegating methods with the original signatures, so callers are unchanged.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import type { Stats } from 'node:fs'
import { sweepDirAsync, type SweepRun } from '../../common/dir-sweep.ts'
import {
  argonSharesGoogleGroup,
  effectiveFamilyCooldown,
  isTerminalAuthError,
  isValidationRequiredAuthError,
  sharedArgonPeerFamily,
  type AccountPlanTier,
  type AccountPlanTierSource,
  type AccountPoolData,
  type BankedQuotaReset,
  type ManagedAccount,
  type ModelFamily,
} from '../../common/pool-types.ts'
import { resolvePlanTierMutation } from '../../common/plan-tier.ts'
import { normalizeModelFamily } from '../../common/quota-bench.ts'
import { isThirdPartyQuotaError } from '../../common/types/diagnostics.ts'
import type { PoolSelectionPolicy } from '../../common/routing-types.ts'
import { applyModelFailure, clearModelCooldown, cooldownUntilFor, dropLegacyModelScopedFamilyCooldowns } from './model-cooldown.ts'
import { isAccountEligible, orderCandidates, resolveGoogleAnchorAccountId, type DedicatedGroupSource } from './selection.ts'
import { AccountAuthFlags } from './auth-state.ts'
import { materializePrimaryAccount, settleRemovedAccount } from './primary-slot.ts'
import {
  clearAccountActivePointersInData,
  clearAccountCooldownOne,
  markCreditsAccountActiveInData,
  peekActiveAccountIdInData,
  recordCreditsFailureInData,
  recordCreditsSuccessInData,
  reorderAccountsInData,
  resetAccountIdentityInData,
  resetActivePointersInData,
  setAccountAiCreditsInData,
  setAccountBankedResetsInData,
  setAccountUseG1CreditsInData,
  setActiveAccountInData,
  setPrimaryAccountInData,
} from './pool-extra-ops.ts'

/** State and capabilities AccountPoolManager lends to PoolAdmin. */
export interface PoolAdminDeps {
  baseDir: string
  /** Per-account consecutive non-authoritative auth-failure streak (in-memory). */
  authStrikes: Map<string, number>
  /** The manager's current in-memory cache. */
  getData(): AccountPoolData
  /** Persist the manager's current cache (may merge accounts from other hosts). */
  persist(): void
  /** Record an account id the pool created, so persist won't treat it as foreign. */
  markKnown(id: string): void
  /** Host keychain hook (macOS isolated accounts), injected to stay host-free. */
  ensureIsolatedKeychain(dir: string): void
  /** Pool surface used by the Argon eligibility check. */
  pool: DedicatedGroupSource
  /** The class scheduler (sticky sequential drain) that stays in the manager. */
  selectAccount(family: ModelFamily, model?: string): ManagedAccount | null
  /** Live pool selection policy (`expiry_first` | `manual_order`). */
  getPolicy?: () => PoolSelectionPolicy
}

export class PoolAdmin {
  /** 需重新登录 flag lifecycle (mark / confirm / clear / heal / back-off). */
  private readonly authFlags: AccountAuthFlags

  constructor(private readonly deps: PoolAdminDeps) {
    this.authFlags = new AccountAuthFlags(this.deps)
  }

  private account(id: string): ManagedAccount | undefined {
    return this.deps.getData().accounts.find((a) => a.id === id)
  }

  private canSyncSharedPeer(data: AccountPoolData, acc: ManagedAccount | undefined, fam: ModelFamily): ModelFamily | undefined {
    const peer = sharedArgonPeerFamily(acc, fam)
    if (!peer) return undefined
    const cur = peer === 'argon' && data.activeAccountIds?.argon ? this.account(data.activeAccountIds.argon) : undefined
    return cur && cur.quotas?.argon !== undefined && !argonSharesGoogleGroup(cur) ? undefined : peer
  }

  /**
   * Create an isolated staging directory for an unverified account login attempt.
   */
  createStagingSlot(): { id: string; dir: string } {
    const id = `acc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const dir = join(this.deps.baseDir, `staging_${id}`)
    mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
    return { id, dir }
  }

  /**
   * Commit a successfully authenticated staging account into the pool.
   */
  commitStagingAccount(id: string, dir: string, alias?: string, email?: string, proxyUrl?: string): ManagedAccount {
    const data = this.deps.getData()
    const finalDir = join(this.deps.baseDir, id)
    try {
      if (existsSync(dir)) {
        renameSync(dir, finalDir)
      }
    } catch {
      // If rename fails, keep dir
    }
    const count = data.accounts.length + 1
    const newAccount: ManagedAccount = {
      id,
      // Defaults are canonical server data, never client-localized text.
      alias: alias?.trim() || `Backup Google account ${count}`,
      defaultAlias: !alias?.trim(),
      dir: existsSync(finalDir) ? finalDir : dir,
      ...(email ? { email } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      enabled: true,
      createdAt: Date.now(),
      cooldowns: {},
      quotas: {},
    }

    if (process.platform === 'darwin' && newAccount.dir) {
      this.deps.ensureIsolatedKeychain(newAccount.dir)
    }

    data.accounts.push(newAccount)
    this.deps.markKnown(newAccount.id)
    this.deps.persist()
    return newAccount
  }

  cleanupStagingSlot(dir: string): void {
    try {
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true })
      }
    } catch {
      // Ignore cleanup error
    }
  }

  /**
   * Remove every staging_* directory left behind by interrupted add-account
   * attempts. Staging dirs are never referenced by committed accounts, so
   * sweeping them at boot is always safe. Returns the number removed.
   */
  sweepStaleStaging(minAgeMs = 30 * 60_000): number {
    let removed = 0
    const cutoff = Date.now() - Math.max(0, minAgeMs)
    try {
      for (const entry of readdirSync(this.deps.baseDir)) {
        if (!entry.startsWith('staging_')) continue
        const full = join(this.deps.baseDir, entry)
        if (minAgeMs > 0) {
          try { if (statSync(full).mtimeMs > cutoff) continue } catch { continue }
        }
        rmSync(full, { recursive: true, force: true })
        removed++
      }
    } catch {
      // Ignore sweep errors
    }
    return removed
  }

  /** Non-blocking {@link sweepStaleStaging} for the deferred maintenance pass; stops when `run` does. */
  sweepStaleStagingAsync(run: SweepRun, minAgeMs = 30 * 60_000): Promise<number> {
    const cutoff = Date.now() - Math.max(0, minAgeMs)
    return sweepDirAsync(this.deps.baseDir, run, {
      matches: (name) => name.startsWith('staging_'),
      ...(minAgeMs > 0 ? { expired: (st: Stats) => st.mtimeMs <= cutoff } : {}),
      recursive: true,
    })
  }

  /**
   * Create a new isolated account slot and prepare its filesystem home.
   */
  createAccountSlot(alias?: string): ManagedAccount {
    const data = this.deps.getData()
    const id = `acc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const dir = join(this.deps.baseDir, id)
    mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
    if (process.platform === 'darwin') {
      this.deps.ensureIsolatedKeychain(dir)
    }

    const count = data.accounts.length + 1
    const newAccount: ManagedAccount = {
      id,
      alias: alias?.trim() || `Backup Google account ${count}`,
      defaultAlias: !alias?.trim(),
      dir,
      enabled: true,
      createdAt: Date.now(),
      cooldowns: {},
      quotas: {},
    }

    data.accounts.push(newAccount)
    this.deps.markKnown(newAccount.id)
    this.deps.persist()
    return newAccount
  }

  deleteAccount(id: string): boolean {
    const data = this.deps.getData()
    const idx = data.accounts.findIndex((a) => a.id === id)
    if (idx === -1) return false
    const [removed] = data.accounts.splice(idx, 1)
    if (removed) {
      // Only ever delete directories the pool itself created under baseDir.
      // pool.json is hand-editable by design, and a hostile or typo'd `dir`
      // ("~", "/", an unrelated project folder) used to be rmSync'd
      // recursively — a data-destruction foot-gun. Out-of-base or system-HOME
      // directories are left untouched.
      const rel = removed.dir !== '' ? relative(this.deps.baseDir, removed.dir) : ''
      const contained = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
      if (removed.dir && contained && !removed.systemHome && existsSync(removed.dir)) {
        try {
          rmSync(removed.dir, { recursive: true, force: true })
        } catch {
          // Ignore deletion errors
        }
      }
    }
    // Primary-slot bookkeeping (id, dismissal markers, durable credentials).
    settleRemovedAccount(data, removed, this.deps.baseDir)
    clearAccountActivePointersInData(data, id)
    this.deps.persist()
    return true
  }

  /** Explicit `/agy auth` is the only way to re-create a deleted primary slot. */
  ensurePrimaryAccount(proxyUrl?: string, alias?: string): ManagedAccount {
    return materializePrimaryAccount(this.deps.getData(), this.deps, { proxyUrl, alias })
  }

  setAccountProxy(id: string, proxyUrl?: string): boolean {
    const acc = this.account(id)
    if (!acc) return false
    acc.proxyUrl = proxyUrl?.trim() ? proxyUrl.trim() : undefined
    this.deps.persist()
    return true
  }

  setAccountAlias(id: string, alias: string): boolean {
    const acc = this.account(id)
    if (!acc) return false
    acc.alias = alias.trim()
    acc.defaultAlias = false
    this.deps.persist()
    return true
  }

  setAccountPlanTier(id: string, tier: AccountPlanTier | undefined, source: AccountPlanTierSource = 'inferred', opts?: { allowDowngrade?: boolean }): boolean {
    const acc = this.account(id)
    if (!acc) return false
    const now = Date.now()
    const next = resolvePlanTierMutation(acc, tier, source, opts)
    if (source === 'acp') acc.planTierVerifiedAt = now
    if (!next.changed) {
      if (source === 'acp') this.deps.persist()
      return true
    }
    if (next.planTier === undefined) delete acc.planTier
    else acc.planTier = next.planTier
    if (next.planTierSource === undefined) delete acc.planTierSource
    else acc.planTierSource = next.planTierSource
    this.deps.persist()
    return true
  }

  /** Pin (or clear) the user-stated subscription tier (`/agy plan`). */
  setPlanTierOverride(id: string, tier: AccountPlanTier | undefined): boolean {
    const acc = this.account(id)
    if (!acc) return false
    const next = tier === 'unknown' ? undefined : tier
    if (acc.planTierOverride === next) return true
    if (next === undefined) delete acc.planTierOverride
    else acc.planTierOverride = next
    this.deps.persist()
    return true
  }

  setAccountEnabled(id: string, enabled: boolean): boolean {
    const data = this.deps.getData()
    const acc = this.account(id)
    if (!acc) return false
    acc.enabled = enabled
    if (!enabled) clearAccountActivePointersInData(data, id)
    this.deps.persist()
    return true
  }

  /**
   * Record the account a run ACTUALLY used, scoped to its model family.
   *
   * Family-scoped on purpose: the console's per-family "当前使用" badge must
   * describe reality, and an Argon turn on account X must not rewrite the
   * Gemini pointer (or the global `lastActiveAccountId`). Before this, an
   * unpinned family showed a *predicted* account as "in use" while the live
   * session ran somewhere else (reported 2026-11-23: Argon row claimed the
   * primary while the header showed the account really serving the turn).
   * Deliberately does NOT stamp `manualPinAtByFamily` — runtime use is not a
   * user pin, so an explicit pin still wins the tie-break in stickyAccount().
   */
  markAccountActive(id: string, family: ModelFamily = 'google'): void {
    const data = this.deps.getData()
    if (!data.activeAccountIds) data.activeAccountIds = {}
    const peer = this.canSyncSharedPeer(data, this.account(id), family)
    const updatesGoogle = family === 'google' || peer === 'google'
    const familySame = data.activeAccountIds[family] === id
    const peerSame = !peer || data.activeAccountIds[peer] === id
    const lastSame = !updatesGoogle || data.lastActiveAccountId === id
    if (familySame && peerSame && lastSame) return
    data.activeAccountIds[family] = id
    if (peer) data.activeAccountIds[peer] = id
    if (updatesGoogle || !data.lastActiveAccountId) data.lastActiveAccountId = id
    this.deps.persist()
  }

  /**
   * Manually pin the active slot (account-level when `family === 'google'`,
   * family-scoped otherwise except shared-group `google <-> argon`).
   */
  setActiveAccount(id: string, family: ModelFamily = 'google'): boolean {
    if (!setActiveAccountInData(this.deps.getData(), this.deps.pool, id, family)) return false
    this.deps.persist()
    return true
  }

  markAuthRequired(id: string, reason?: string): void {
    this.authFlags.mark(id, reason)
  }

  /** Confirmation-gated quarantine for a non-authoritative auth banner (2 strikes). */
  noteAuthFailure(id: string, reason?: string): boolean {
    return this.authFlags.noteFailure(id, reason)
  }

  /**
   * External re-login detected (agy logout + new login): identity-bound
   * state from the PREVIOUS account (cooldowns, quotas, auth quarantine)
   * must not leak onto the new one. Resets everything email-bound while
   * keeping slot config (alias, dir, proxy, enabled).
   */
  resetAccountIdentity(id: string, newEmail: string, resetAlias = false): void {
    const acc = this.account(id)
    if (!acc) return
    resetAccountIdentityInData(acc, newEmail, resetAlias)
    this.deps.authStrikes.delete(id)
    this.deps.persist()
  }

  /** Drop the flag (automatic paths never lift a terminal TOS ban; force = user action). */
  clearAuthRequired(id: string, force = false): void {
    this.authFlags.clear(id, force)
  }

  /** Count one failed background re-verification (drives the 2m→30m back-off). */
  noteAuthReverifyAttempt(id: string): void {
    this.authFlags.noteReverifyAttempt(id)
  }

  /** Clear flags that a NEWER quota snapshot already disproved (zero network). */
  healAuthFlagsFromQuota(): string[] {
    return this.authFlags.healFromQuota()
  }

  /**
   * Drop an email label that is provably wrong — e.g. an isolated account
   * whose token file was overwritten by another account's credential. The row
   * then shows its user-chosen alias instead of a foreign address.
   */
  clearAccountEmail(id: string): void {
    const acc = this.account(id)
    if (!acc) return
    delete acc.email
    this.deps.persist()
  }

  setPrimaryAccount(id: string): boolean {
    if (!setPrimaryAccountInData(this.deps.getData(), this.deps.pool, id)) return false
    this.deps.persist()
    return true
  }

  reorderAccounts(ids: string[]): boolean {
    reorderAccountsInData(this.deps.getData(), ids)
    this.deps.persist()
    return true
  }

  /** Enforce sequential drain mode (round-robin removed per anti-ban policy). */
  setMode(_mode: 'sequential' = 'sequential'): void {
    this.deps.getData().mode = 'sequential'
    this.deps.persist()
  }

  /** Drop legacy model-scoped family cooldowns at pool init. */
  dropModelScopedCooldowns(): number {
    const dropped = dropLegacyModelScopedFamilyCooldowns(this.deps.getData().accounts)
    if (dropped > 0) this.deps.persist()
    return dropped
  }

  /** Clear cooldowns (family-level; model buckets only when includeQuotaBench=true for targetFamily). */
  clearCooldown(id?: string, family?: ModelFamily, includeQuotaBench = false): void {
    const now = Date.now()
    const targetFamily = family ? (normalizeModelFamily(family) ?? family) : undefined
    if (id) {
      const acc = this.account(id)
      if (!acc) return
      clearAccountCooldownOne(acc, targetFamily, includeQuotaBench, now)
    } else {
      for (const acc of this.deps.getData().accounts) {
        clearAccountCooldownOne(acc, targetFamily, includeQuotaBench, now)
      }
    }
    this.deps.persist()
  }

  setAccountUseG1Credits(id: string, enabled: boolean | undefined): boolean {
    if (!setAccountUseG1CreditsInData(this.deps.getData(), id, enabled)) return false
    this.deps.persist()
    return true
  }

  setAccountAiCredits(id: string, balance: number): boolean {
    if (!setAccountAiCreditsInData(this.deps.getData(), id, balance)) return false
    this.deps.persist()
    return true
  }

  setAccountBankedResets(id: string, resets: BankedQuotaReset[] | undefined): boolean {
    if (!setAccountBankedResetsInData(this.deps.getData(), id, resets)) return false
    this.deps.persist()
    return true
  }

  /** Read-only counterpart to getActiveAccountId: returns effective active ID without mutating state. */
  peekActiveAccountId(family: ModelFamily = 'google', model?: string, policy?: PoolSelectionPolicy): string | undefined {
    return peekActiveAccountIdInData(this.deps.getData(), this.deps.pool, this.deps.authStrikes, family, model, Date.now(), policy ?? this.deps.getPolicy?.())
  }

  markCreditsAccountActive(id: string): void {
    if (markCreditsAccountActiveInData(this.deps.getData(), id)) this.deps.persist()
  }

  recordCreditsSuccess(id: string): void {
    if (recordCreditsSuccessInData(this.deps.getData(), id)) this.deps.persist()
  }

  recordCreditsFailure(id: string, reason: string, opts: { depleted?: boolean; advanceOnly?: boolean; serverResetTime?: string; useG1CreditsGlobal?: boolean; family?: ModelFamily } = {}): string | null {
    const next = recordCreditsFailureInData(this.deps.getData(), this.deps.pool, id, reason, {
      ...opts,
      policy: this.deps.getPolicy?.() ?? 'expiry_first',
      authStrikes: this.deps.authStrikes,
    })
    this.deps.persist()
    return next
  }

  resetActivePointersForPolicyChange(): void {
    resetActivePointersInData(this.deps.getData())
    this.deps.persist()
  }

  /** Record a 429 that belongs to ONE model's own bucket (never the family). */
  recordModelFailure(id: string, model: string, reason: string, serverResetTime?: string): void {
    const acc = this.account(id)
    const data = this.deps.getData()
    if (!acc) return
    applyModelFailure(acc, model, reason, serverResetTime, data)
    this.deps.persist()
  }

  /** Clear one model's cooldown after a successful call on it. */
  recordModelSuccess(id: string, model: string): void {
    const acc = this.account(id)
    if (acc && clearModelCooldown(acc, model)) this.deps.persist()
  }

  /** Records a rate-limit / 429 error and sets cooldown for the requested model family. */
  recordFailure(id: string, family: ModelFamily, reason: string, serverResetTime?: string): void {
    const data = this.deps.getData()
    const acc = this.account(id)
    if (!acc) return
    acc.cooldowns ??= {}
    const now = Date.now()
    const thirdPartyErr = isThirdPartyQuotaError(reason)
    const thirdPartyRedirect = (family === 'google' || family === 'argon') && thirdPartyErr
    const effectiveFamily: ModelFamily = thirdPartyRedirect ? 'anthropic' : family
    const thirdPartyPeer: ModelFamily | undefined =
      thirdPartyErr && (effectiveFamily === 'anthropic' || effectiveFamily === 'openai')
        ? (effectiveFamily === 'anthropic' ? 'openai' : 'anthropic')
        : undefined
    const prev = effectiveFamilyCooldown(acc, effectiveFamily)
    const failures = (prev?.consecutiveFailures ?? 0) + 1
    const entry = { cooldownUntil: cooldownUntilFor(data, failures, reason, serverResetTime, now), reason, consecutiveFailures: failures, recordedAt: now }
    acc.cooldowns[effectiveFamily] = entry
    if (thirdPartyPeer) acc.cooldowns[thirdPartyPeer] = { ...entry }
    const peer = thirdPartyRedirect ? undefined : sharedArgonPeerFamily(acc, effectiveFamily)
    if (peer) acc.cooldowns[peer] = { ...entry }
    // Only fall back to `lastActiveAccountId` for google (or folded argon).
    const owns = (fam: ModelFamily): boolean => {
      const p = data.activeAccountIds?.[fam]
      if (p !== undefined) return p === id
      const usesGoogleFallback = fam === 'google' || (fam === 'argon' && argonSharesGoogleGroup(acc))
      return usesGoogleFallback && (data.lastActiveAccountId === id || data.lastActiveAccountId === undefined)
    }
    if (owns(effectiveFamily)) this.advanceAccount(id, effectiveFamily)
    if (thirdPartyPeer && owns(thirdPartyPeer)) this.advanceAccount(id, thirdPartyPeer)
    if (peer && owns(peer)) this.advanceAccount(id, peer)
    this.deps.persist()
  }

  /** Records a successful run, clearing failure counter and non-terminal authRequired flag. */
  recordSuccess(id: string, family: ModelFamily): void {
    const acc = this.account(id)
    if (!acc) return
    acc.lastUsedAt = Date.now()
    const unavail = acc.quotaUnavailable?.reason
    const stickyAuth = isTerminalAuthError(acc.authError) || isValidationRequiredAuthError(acc.authError)
      || unavail === 'tos_violation' || unavail === 'validation_required'
    if (acc.authRequired && !stickyAuth) {
      delete acc.authRequired
      delete acc.authError
      delete acc.authMarkedAt
      delete acc.authReverifyAttempts
    }
    if (acc.cooldowns?.[family]) delete acc.cooldowns[family]
    const peer = sharedArgonPeerFamily(acc, family)
    if (peer && acc.cooldowns?.[peer]) delete acc.cooldowns[peer]
    this.deps.authStrikes.delete(id)
    this.deps.persist()
  }

  /** Move the active pointer past `fromId` without setting cooldown (used on silent timeout). */
  advanceAccount(fromId: string, family: ModelFamily, model?: string, policy?: PoolSelectionPolicy): string | null {
    const data = this.deps.getData()
    const now = Date.now()
    // Guard concurrent manual switch: never overwrite if another eligible account was pinned while `fromId` ran.
    const curPinnedId = data.activeAccountIds?.[family]
    if (curPinnedId && curPinnedId !== fromId) {
      const curAcc = this.account(curPinnedId)
      if (curAcc && isAccountEligible(curAcc, family, now, this.deps.pool, model)) return curPinnedId
    }
    const candidates = data.accounts.filter((a) => a.id !== fromId && isAccountEligible(a, family, now, this.deps.pool, model))
    if (candidates.length === 0) return null
    const effPolicy = policy ?? this.deps.getPolicy?.() ?? 'expiry_first'
    const anchorId = family !== 'google'
      ? resolveGoogleAnchorAccountId(data.accounts, data.activeAccountIds, data.lastActiveAccountId, this.deps.pool, now, this.deps.authStrikes, effPolicy)
      : undefined
    const next = (anchorId ? candidates.find((a) => a.id === anchorId) : undefined)
      ?? orderCandidates(data.accounts, candidates, family, fromId, now, this.deps.authStrikes, effPolicy)[0]!
    if (!data.activeAccountIds) data.activeAccountIds = {}
    data.activeAccountIds[family] = next.id
    const peer = this.canSyncSharedPeer(data, next, family)
    const peerCur = peer ? data.activeAccountIds[peer] : undefined
    const peerAcc = peerCur ? this.account(peerCur) : undefined
    const canSyncPeer = peerCur === fromId || peerCur === undefined || !peerAcc || argonSharesGoogleGroup(peerAcc) || peer === 'argon'
    if (peer && canSyncPeer && isAccountEligible(next, peer, now, this.deps.pool)) data.activeAccountIds[peer] = next.id
    if (family === 'google' || (peer === 'google' && data.activeAccountIds.google === next.id) || !data.lastActiveAccountId) data.lastActiveAccountId = next.id
    this.deps.persist()
    return next.id
  }

  /** Returns the active healthy account ID for `family` (checks family pin, then google fallback, else selects). */
  getActiveAccountId(family: ModelFamily = 'google', model?: string): string | undefined {
    const data = this.deps.getData()
    const now = Date.now()
    const pinnedId = data.activeAccountIds?.[family]
    if (pinnedId) {
      const pinned = data.accounts.find((a) => a.id === pinnedId)
      if (pinned && isAccountEligible(pinned, family, now, this.deps.pool, model)) {
        return pinned.id
      }
    }
    if (pinnedId === undefined && data.lastActiveAccountId && (family === 'google' || family === 'argon')) {
      const active = data.accounts.find((a) => a.id === data.lastActiveAccountId)
      if (active && (family === 'google' || argonSharesGoogleGroup(active)) && isAccountEligible(active, family, now, this.deps.pool, model)) {
        return active.id
      }
    }
    const next = this.deps.selectAccount(family, model)
    if (next) return next.id
    const latest = this.deps.getData()
    return latest.accounts.find((a) => a.id === latest.primaryAccountId && a.enabled)?.id
      ?? latest.accounts.find((a) => a.enabled)?.id
  }
}