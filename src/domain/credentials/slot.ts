// The credential-slot state machine: same-account fast paths, refcounted
// installed secondary identities, identity-switch serialization and the
// acquire/release transitions.
//
// MOVED VERBATIM from src/host/credential-slot.ts (Phase 5g). Module-level
// mutable state (fast-path counters / installed identity / pending targets)
// lives in switch-state.ts so the host facade and every caller share exactly one
// instance.
// Platform operations arrive through `CredentialPlatform`; nothing in this file
// imports host/wincred/oauth/net.

import type { ManagedAccount } from '../../common/pool-types.ts'
import {
  accountTokenFilePath,
  credentialFingerprint,
  isProtectedNonConsumerCredential,
  normalizeCredentialJsonForDisk,
  readPrimaryCredentialAt,
  readTokenFileRaw,
  sameCredentialGrant,
  writeFileAtomic,
  writePrimaryCredentialAt,
  type PrimaryCredential,
} from './docs.ts'
import {
  assertDismissedPrimarySlotSafe,
  assertPrimarySlotSafeToReassert,
  installSlotTracked,
  restorePrimarySlotRespectingExternal,
  validateSecondaryCredential,
} from './external-guard.ts'
import { AbortedWaitError, SlotUnavailableError, WaitTimeoutError } from './errors.ts'
import { acquireCrossProcessSlotLock } from './lock.ts'
import { credentialSlotMutex } from './mutex.ts'
import { saveCredentialBackup } from './backup.ts'
import type { SlotLease } from './lease.ts'
import type { CredentialPlatform } from './platform.ts'
import { canUseStoredPrimaryCredential, isPrimaryGrant, readPrimaryGrantHashesAt, resolvePrimaryCredentialAt, type AccountPoolLike } from './resolve.ts'

// ---- same-account concurrency ----------------------------------------------
// Same-identity runs bypass the mutex (fast path); identity switches serialize
// and drain live peers. Secondary identities are refcounted so same-grant runs
// share one lease and the last holder persists rotated tokens & restores primary.

import {
  claimSwitchTarget,
  currentInstalledIdentity,
  enterPrimaryFastRun,
  leavePrimaryFastRun,
  isSlotSwitchPending,
  pendingSwitchKeys,
  primaryFastRunCount,
  releaseSwitchTarget,
  setInstalledIdentity,
  slotEvents,
  type InstalledIdentity,
} from './switch-state.ts'
import { slotEmailMatches as slotEmailMatchesIn, slotIdentity, type AcquireInput } from './guards.ts'

export { fastPathRunCount, isSlotSwitchPending } from './switch-state.ts'

// Wait helpers live in guards.ts; fast-path/switch bookkeeping lives in switch-state.ts.

/** Leave a reference-counted secondary identity and restore primary on the last holder. */
function leaveInstalledIdentity(state: InstalledIdentity): void {
  if (state.holders <= 0) return
  state.holders -= 1
  if (state.holders > 0) return
  if (currentInstalledIdentity() === state) setInstalledIdentity(null)
  state.finish()
}

export type { AcquireInput } from './guards.ts'

export interface SlotAcquireOptions {
  account: ManagedAccount
  pool: AccountPoolLike | undefined
  io: CredentialPlatform
  baseDir: string
  homeDir: string
  log: (msg: string) => void
  parallel: boolean
  isPrimarySlot: boolean
  signal: AbortSignal | undefined
  dispatchTimeoutMs: number | undefined
  proxyUrl: string | undefined
  force: boolean | undefined
  respectExternalSignIn: boolean
}

/**
 * Take ownership of the credential slot for a run and arrange its guaranteed
 * restoration.
 *
 * Non-Windows platforms have no shared slot (per-account Keychain isolation
 * works), so this is a no-op there.
 */
export async function acquireCredentialSlotAt(
  account: ManagedAccount | undefined,
  pool: AccountPoolLike | undefined,
  input: AcquireInput,
): Promise<SlotLease | undefined> {
  const io = input.platform
  if (io.platform !== 'win32' || !account) return undefined
  return new SlotAcquire({
    account,
    pool,
    io,
    baseDir: input.baseDir,
    homeDir: input.homeDir,
    log: input.log,
    parallel: input.parallel !== false,
    isPrimarySlot: Boolean(account.systemHome) || !account.dir,
    signal: input.signal,
    dispatchTimeoutMs: input.dispatchTimeoutMs,
    proxyUrl: input.proxyUrl,
    force: input.force,
    respectExternalSignIn: input.respectExternalSignIn === true,
  }).run()
}

/** One acquisition attempt. Mirrors the original inline control flow exactly. */
class SlotAcquire {
  private readonly account: ManagedAccount
  private readonly pool: AccountPoolLike | undefined
  private readonly io: CredentialPlatform
  private readonly baseDir: string
  private readonly homeDir: string
  private readonly log: (msg: string) => void
  private readonly parallel: boolean
  private readonly isPrimarySlot: boolean
  private readonly signal: AbortSignal | undefined
  private readonly dispatchTimeoutMs: number | undefined
  private readonly proxyUrl: string | undefined
  private readonly force: boolean | undefined
  private readonly respectExternalSignIn: boolean

  private claimSwitch = false
  private requestedRaw: string | null = null
  private requestedFingerprint: string | null = null
  private switchKey = 'unknown'
  private readonly joinAbort = new AbortController()
  private joinLease: SlotLease | null = null
  private releaseMutexSlot: (() => void) | null = null
  private releaseFileLock: (() => void) | null = null
  private released = false

  constructor(opts: SlotAcquireOptions) {
    this.account = opts.account
    this.pool = opts.pool
    this.io = opts.io
    this.baseDir = opts.baseDir
    this.homeDir = opts.homeDir
    this.log = opts.log
    this.parallel = opts.parallel
    this.isPrimarySlot = opts.isPrimarySlot
    this.signal = opts.signal
    this.dispatchTimeoutMs = opts.dispatchTimeoutMs
    this.proxyUrl = opts.proxyUrl
    this.force = opts.force
    this.respectExternalSignIn = opts.respectExternalSignIn
  }

  async run(): Promise<SlotLease | undefined> {
    const fast = this.fastPathPrimary()
    if (fast !== null) return fast

    // Requested identity (cheap file read): needed both to join an identity
    // that is already installed and to register this run's switch intent.
    const requestedFile = this.isPrimarySlot ? null : accountTokenFilePath(this.account, this.homeDir)
    this.requestedRaw = requestedFile === null ? null : readTokenFileRaw(requestedFile)
    if (!this.isPrimarySlot && this.requestedRaw !== null) {
      validateSecondaryCredential(this.account.alias || this.account.id, this.primaryGrantHashes(), this.requestedRaw)
    }
    this.requestedFingerprint = this.isPrimarySlot ? null : credentialFingerprint(this.requestedRaw)
    this.switchKey = this.isPrimarySlot ? 'primary' : (this.requestedFingerprint ?? 'unknown')

    const immediate = this.joinInstalled()
    if (immediate !== null) {
      this.log("[agy-link] same-identity fast path: slot already holds this account's credential — running without exclusivity")
      return immediate
    }

    // Register the intent BEFORE queueing: without this, same-identity peers
    // could keep joining and hold the installed identity forever.
    this.claim()

    const joined = await this.acquireMutexOrJoin()
    if (joined !== null) return joined

    if (this.signal?.aborted) {
      this.done()
      throw new AbortedWaitError('aborted after acquiring the credential slot')
    }
    return this.finish()
  }

  private readSlotFresh(): string | null {
    return (this.io.readSlotFresh ?? this.io.readSlot)()
  }

  /** Primary grants a secondary must never be installed with (comparison only). */
  private primaryGrantHashes(): readonly string[] {
    return readPrimaryGrantHashesAt(this.pool, this.baseDir, this.homeDir)
  }

  /**
   * Gate 1: prove the slot document really names `expected` before trusting it.
   *
   * A matching refresh grant is NOT proof of identity (signing the same account
   * in again mints a new grant), and the slot is shared by every agy process on
   * the machine. Returns false when agy's own recorded identity disagrees, so
   * the caller reinstalls instead of silently spending another account's quota.
   */
  private slotEmailMatches(expected: string | undefined): boolean {
    const matches = slotEmailMatchesIn(this.io, expected)
    if (!matches) {
      this.log(
        '[agy-link] credential slot holds ' + (slotIdentity(this.io) ?? 'an unreadable document') +
          ' but ' + expected + ' was requested — reinstalling the credential',
      )
    }
    return matches
  }

  /**
   * Same-account fast path: no mutex, no wait. N sessions on the primary
   * account run in parallel.
   */
  private fastPathPrimary(): SlotLease | null {
    if (!this.parallel || !this.isPrimarySlot || isSlotSwitchPending() || this.signal?.aborted) return null
    if (this.force !== true && !canUseStoredPrimaryCredential(this.pool)) return null
    const stored = readPrimaryCredentialAt(this.baseDir)
    const live = stored ? this.readSlotFresh() : null
    if (!stored || isProtectedNonConsumerCredential(live, stored.raw) || !sameCredentialGrant(live, stored.raw)) return null
    if (!this.slotEmailMatches(stored.email)) return null
    enterPrimaryFastRun()
    this.log('[agy-link] same-account fast path: slot already holds the primary credential — running without exclusivity')
    let leaseReleased = false
    return {
      identity: stored.email,
      release: (): void => {
        if (leaseReleased) return
        leaseReleased = true
        leavePrimaryFastRun()
        try {
          const afterRaw = this.readSlotFresh()
          if (canUseStoredPrimaryCredential(this.pool) && afterRaw && afterRaw !== stored.raw && !isProtectedNonConsumerCredential(afterRaw, stored.raw) && sameCredentialGrant(afterRaw, stored.raw) && this.slotEmailMatches(stored.email)) {
            writePrimaryCredentialAt({ raw: afterRaw, email: stored.email, savedAt: Date.now() }, this.baseDir)
          }
        } catch {
          // best effort — the durable store is refreshed on the next slow path
        }
      },
    }
  }

  /** Join a secondary identity that is already installed in the slot. */
  private joinInstalled(): SlotLease | null {
    if (!this.parallel || this.isPrimarySlot || this.requestedRaw === null || this.requestedFingerprint === null) return null
    if (this.signal?.aborted) return null
    const state = currentInstalledIdentity()
    if (state === null || state.fingerprint !== this.requestedFingerprint) return null
    if (isPrimaryGrant(this.requestedRaw, this.primaryGrantHashes())) return null
    for (const key of pendingSwitchKeys()) {
      if (key !== this.switchKey) return null
    }
    const live = this.readSlotFresh()
    if (isProtectedNonConsumerCredential(live, this.requestedRaw) || !sameCredentialGrant(live, this.requestedRaw)) return null
    if (!this.slotEmailMatches(this.account.email)) return null
    state.holders += 1
    let leaseReleased = false
    return {
      identity: this.account.email,
      release: (): void => {
        if (leaseReleased) return
        leaseReleased = true
        leaveInstalledIdentity(state)
      },
    }
  }

  private claim(): void {
    if (this.claimSwitch || !this.parallel) return
    this.claimSwitch = true
    claimSwitchTarget(this.switchKey)
  }

  private releaseClaim(): void {
    if (!this.claimSwitch) return
    this.claimSwitch = false
    releaseSwitchTarget(this.switchKey)
  }

  /**
   * Wait for the process-wide mutex, but keep polling for a same-grant join: a
   * backlog of sessions on one identity drains in parallel instead of one
   * whole run at a time. Returns a lease when the queue was joined; returns
   * null when the mutex is held (release fn stored in `releaseMutexSlot`).
   */
  private async acquireMutexOrJoin(): Promise<SlotLease | null> {
    const waitSignal = this.signal
      ? AbortSignal.any([this.signal, this.joinAbort.signal])
      : this.joinAbort.signal
    const onSlotInstalled = (fp: string): void => {
      if ((fp === this.switchKey || fp === 'any') && this.joinLease === null) {
        const lease = this.joinInstalled()
        if (lease !== null) {
          this.joinLease = lease
          this.joinAbort.abort()
        }
      }
    }
    slotEvents.on('installed', onSlotInstalled)

    const joinPoll = setInterval(() => {
      if (this.joinLease !== null) return
      const lease = this.joinInstalled()
      if (lease !== null) {
        this.joinLease = lease
        this.joinAbort.abort()
      }
    }, 100)
    joinPoll.unref?.()

    let releaseMutex: (() => void) | null = null
    try {
      releaseMutex = await credentialSlotMutex.acquire({
        signal: waitSignal,
        timeoutMs: this.dispatchTimeoutMs,
        // Heal a lost wakeup within seconds instead of parking the turn forever.
        pollMs: 5_000,
        shouldProceed: () => true,
      })
    } catch (err) {
      clearInterval(joinPoll)
      slotEvents.off('installed', onSlotInstalled)
      if (this.joinLease !== null) {
        const lease = this.joinLease
        this.releaseClaim()
        this.log('[agy-link] queued run joined an installed same-identity slot lease — running in parallel')
        return lease
      }
      this.releaseClaim()
      throw err
    }
    clearInterval(joinPoll)
    slotEvents.off('installed', onSlotInstalled)
    if (this.joinLease !== null) {
      // Both paths won in the same tick: keep the join, hand the mutex back.
      const lease = this.joinLease
      this.joinLease = null
      releaseMutex()
      this.releaseClaim()
      this.log('[agy-link] queued run joined an installed same-identity slot lease — running in parallel')
      return lease
    }
    this.releaseMutexSlot = releaseMutex
    return null
  }

  private async acquireFileLock(): Promise<void> {
    if (this.io.platform !== 'win32') return
    try {
      this.releaseFileLock = await acquireCrossProcessSlotLock(this.baseDir, {
        timeoutMs: this.dispatchTimeoutMs,
        signal: this.signal,
        log: this.log,
        holder: this.account.alias || this.account.id,
      })
    } catch (err) {
      this.releaseClaim()
      this.releaseMutexSlot?.()
      throw err
    }
  }

  private releaseLockFileNow(): void {
    try {
      this.releaseFileLock?.()
      this.releaseFileLock = null
    } catch {
      // best-effort cleanup
    }
  }

  private done(): void {
    if (this.released) return
    this.released = true
    this.releaseLockFileNow()
    this.releaseClaim()
    this.releaseMutexSlot?.()
    this.releaseMutexSlot = null
  }

  private async finish(): Promise<SlotLease> {
    try {
      const primary = await resolvePrimaryCredentialAt(this.pool, {
        baseDir: this.baseDir,
        homeDir: this.homeDir,
        platform: this.io,
        log: this.log,
        ...(this.proxyUrl === undefined ? {} : { proxyUrl: this.proxyUrl }),
        ...(this.force === undefined ? {} : { force: this.force }),
      })
      const accountFile = accountTokenFilePath(this.account, this.homeDir)
      const accountRaw = readTokenFileRaw(accountFile)

      const accounts = this.pool?.getAccounts() ?? []
      const hasPoolPrimary = accounts.some((a) => a.systemHome || a.id === 'acc_primary')
      const primaryDismissed = this.pool !== undefined && accounts.length > 0 && !hasPoolPrimary

      if (!primary && (this.isPrimarySlot || (!primaryDismissed && canUseStoredPrimaryCredential(this.pool)))) {
        this.done()
        throw new SlotUnavailableError(
          'Cannot verify the primary Antigravity credential, so the Windows credential slot cannot be ' +
            'handed over safely. Sign the primary account in again, then retry.',
          'primary',
        )
      }

      if (this.isPrimarySlot && primary) return await this.primaryLease(primary)

      await this.drainPrimaryFastRuns()
      const checked = validateSecondaryCredential(this.account.alias || this.account.id, this.primaryGrantHashes(), accountRaw)
      return await this.secondaryLease(primary, checked.accountRaw, accountFile, checked.fingerprint)
    } catch (err) {
      this.done()
      throw err
    }
  }

  /** Primary run: slot repair (or full serialization when parallel is off). */
  private async primaryLease(primary: PrimaryCredential): Promise<SlotLease> {
    await this.acquireFileLock()
    if (this.signal?.aborted) throw new AbortedWaitError('aborted after acquiring cross-process slot lock')
    // Token and quota work can reject the primary while this run waits for the lock.
    if (this.force !== true && !canUseStoredPrimaryCredential(this.pool)) {
      throw new SlotUnavailableError(
        'The primary Antigravity account was rejected while this run waited for the credential slot. ' +
          'Sign the primary account in again, then retry.',
        'primary',
      )
    }
    const live = this.readSlotFresh()
    assertPrimarySlotSafeToReassert({
      liveSlotRaw: live, primaryRaw: primary.raw, baseDir: this.baseDir,
      log: this.log, respectExternalSignIn: this.respectExternalSignIn,
    })
    const identityOk = this.slotEmailMatches(primary.email)
    if (!identityOk || !sameCredentialGrant(live, primary.raw)) {
      this.log('[agy-link] re-asserting the primary credential into the Windows credential slot')
      installSlotTracked(this.io, primary.raw, this.baseDir, this.log, 'primary')
    }
    this.releaseLockFileNow()
    // The identity is installed: same-account peers may fast-path again.
    this.releaseClaim()
    slotEvents.emit('installed', 'primary')
    let leaseReleased = false
    return {
      identity: primary.email,
      release: (): void => {
        if (leaseReleased) return
        leaseReleased = true
        try {
          const afterRaw = this.readSlotFresh()
          if (isProtectedNonConsumerCredential(afterRaw, primary.raw)) {
            this.log('[agy-link] non-consumer / GCP Antigravity sign-in detected (during primary run) — preserving credential in Windows slot')
          } else if (sameCredentialGrant(afterRaw, primary.raw)) {
            if (canUseStoredPrimaryCredential(this.pool) && afterRaw && afterRaw !== primary.raw && this.slotEmailMatches(primary.email)) {
              writePrimaryCredentialAt({ raw: afterRaw, email: primary.email, savedAt: Date.now() }, this.baseDir)
            }
          } else if (afterRaw) {
            const restored = restorePrimarySlotRespectingExternal({
              pool: this.pool,
              io: this.io, primaryRaw: primary.raw, baseDir: this.baseDir,
              log: this.log, respectExternalSignIn: this.respectExternalSignIn, contextLabel: 'during primary run',
            })
            if (restored) writePrimaryCredentialAt(primary, this.baseDir)
          }
        } finally {
          this.done()
        }
      },
    }
  }

  /** Wait out live same-account primary runs before swapping the slot. */
  private async drainPrimaryFastRuns(): Promise<void> {
    if (!this.parallel || primaryFastRunCount() <= 0) return
    const deadline = this.dispatchTimeoutMs !== undefined && this.dispatchTimeoutMs > 0
      ? Date.now() + this.dispatchTimeoutMs
      : 0
    this.log(`[agy-link] waiting for ${primaryFastRunCount()} same-account run(s) to finish before switching the credential slot to ${this.account.alias || this.account.id}`)
    while (primaryFastRunCount() > 0) {
      if (this.signal?.aborted) {
        throw new AbortedWaitError('aborted while waiting for same-account runs to finish')
      }
      if (deadline !== 0 && Date.now() > deadline) {
        throw new WaitTimeoutError(
          `timed out waiting for ${primaryFastRunCount()} same-account run(s) to finish before switching the credential slot`,
        )
      }
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  /** Secondary run: identity SWITCH, then a refcounted installed identity. */
  private async secondaryLease(
    primary: PrimaryCredential | null,
    accountRaw: string,
    accountFile: string,
    accountFingerprint: string,
  ): Promise<SlotLease> {
    await this.acquireFileLock()
    if (this.signal?.aborted) throw new AbortedWaitError('aborted after acquiring cross-process slot lock')
    const label = this.account.alias || this.account.id
    if (primary !== null) {
      assertPrimarySlotSafeToReassert({
        liveSlotRaw: this.readSlotFresh(), primaryRaw: primary.raw, baseDir: this.baseDir,
        log: this.log, respectExternalSignIn: this.respectExternalSignIn, actionLabel: `switching the slot to ${label}`,
      })
    } else {
      assertDismissedPrimarySlotSafe({
        liveSlotRaw: this.readSlotFresh(),
        accountRaw,
        baseDir: this.baseDir,
        homeDir: this.homeDir,
        accounts: this.pool?.getAccounts() ?? [],
        primaryGrantHashes: this.primaryGrantHashes(),
        respectExternalSignIn: this.respectExternalSignIn,
      })
    }
    installSlotTracked(this.io, accountRaw, this.baseDir, this.log, label, 'secondary')
    if (!this.slotEmailMatches(this.account.email)) {
      installSlotTracked(this.io, accountRaw, this.baseDir, this.log, label, 'secondary')
      if (!this.slotEmailMatches(this.account.email)) {
        this.done()
        throw new SlotUnavailableError(
          'The Windows credential slot still holds a different account after installing ' +
            label +
            "'s credential — refusing to run, because agy would authenticate as the other account.",
        )
      }
    }
    this.releaseLockFileNow()
    const state: InstalledIdentity = {
      fingerprint: accountFingerprint,
      holders: 1,
      finish: (): void => {
        try {
          const afterRaw = this.readSlotFresh()
          const afterFingerprint = credentialFingerprint(afterRaw)
          if (!isProtectedNonConsumerCredential(afterRaw, accountRaw) && sameCredentialGrant(afterRaw, accountRaw)) {
            if (afterRaw && afterRaw !== accountRaw && this.slotEmailMatches(this.account.email)) {
              const diskRaw = normalizeCredentialJsonForDisk(afterRaw)
              if (diskRaw && readTokenFileRaw(accountFile) === accountRaw && writeFileAtomic(accountFile, diskRaw)) {
                saveCredentialBackup(accountFile, diskRaw)
              }
            }
          } else if (afterFingerprint !== null) {
            this.log(
              `[agy-link] credential slot was replaced during ${this.account.alias || this.account.id}'s run — ` +
                'refusing to write a foreign credential into the account file',
            )
          }
        } finally {
          try {
            if (primary !== null) {
              restorePrimarySlotRespectingExternal({
              pool: this.pool,
                io: this.io,
                primaryRaw: primary.raw,
                baseDir: this.baseDir,
                log: this.log,
                respectExternalSignIn: this.respectExternalSignIn,
                contextLabel: `after ${this.account.alias || this.account.id}'s run`,
              })
            }
          } finally {
            this.done()
          }
        }
      },
    }
    setInstalledIdentity(state)
    this.releaseClaim()
    slotEvents.emit('installed', accountFingerprint)
    let leaseReleased = false
    return {
      identity: this.account.email,
      release: (): void => {
        if (leaseReleased) return
        leaseReleased = true
        leaveInstalledIdentity(state)
      },
    }
  }
}