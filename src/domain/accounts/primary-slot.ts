// Materializing the system-HOME primary slot on an EXPLICIT user sign-in.
//
// Boot seeds the primary exactly once (first install; see
// PoolStore.bootstrapDefaultAccount) and deleting it is final. Signing the
// system account in again (`/agy auth`) is the only way back — and that path
// must create/normalize the primary row itself. It used to fall back to
// `accounts[0]`, so after the primary had been deleted a backup slot was
// silently relabelled with the system account's email/quota state (and pinned
// as `primaryAccountId`), which is cross-account identity contamination.
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AccountPoolData, ManagedAccount } from '../../common/pool-types.ts'

/** Canonical, non-localized alias for a seeded primary (translated at render time). */
export const PRIMARY_DEFAULT_ALIAS = 'Primary account (system sign-in)'

/** True for the row that represents the real system-HOME login. */
export function isPrimarySlot(acc: ManagedAccount | undefined): boolean {
  return acc?.systemHome === true || acc?.id === 'acc_primary'
}

/**
 * Record that the primary slot was deleted. Boot seeds the primary on a first
 * install only, so this marker is what keeps a deliberate deletion final.
 */
export function markPrimaryRemoved(data: AccountPoolData, removed: ManagedAccount | undefined): void {
  if (isPrimarySlot(removed)) data.primarySeeded = true
}

/**
 * Settle the pool bookkeeping after `removed` left `data`: the primary id and
 * the dismissal flags, plus the durable credential copies that belonged to the
 * row. Persisting is the caller's business.
 *
 * `primaryDismissed` is kept in step with `primarySeeded` because the pool
 * snapshot merge in PoolStore still reads it, and an explicit sign-in clears
 * both in materializePrimaryAccount().
 */
export function settleRemovedAccount(
  data: AccountPoolData,
  removed: ManagedAccount | undefined,
  baseDir: string,
): void {
  // Never promote an isolated account: only an explicit system sign-in
  // re-creates that slot.
  if (removed && data.primaryAccountId === removed.id) data.primaryAccountId = undefined
  if (data.accounts.length === 0) delete data.primaryDismissed
  else if (isPrimarySlot(removed)) data.primaryDismissed = true
  if (isPrimarySlot(removed)) {
    // The durable credential copies belong to the row that just went away.
    for (const f of ['.primary-credential.json', '.last-installed-fingerprint.json']) {
      try { rmSync(join(baseDir, f), { force: true }) } catch {}
    }
  }
  markPrimaryRemoved(data, removed)
}

export interface PrimarySlotIo {
  /** Record an account id the pool created, so persist won't treat it as foreign. */
  markKnown(id: string): void
  persist(): void
}

/**
 * Return the primary (system-HOME) account of `data`, creating it when it is
 * missing and normalizing a legacy row that still carries an isolated dir.
 * Mutates `data` and persists only when something actually changed.
 */
export function materializePrimaryAccount(
  data: AccountPoolData,
  io: PrimarySlotIo,
  opts: { proxyUrl?: string; alias?: string; now?: number } = {},
): ManagedAccount {
  const alias = opts.alias?.trim() ?? ''
  const existing = data.accounts.find((a) => a.systemHome === true)
    ?? data.accounts.find((a) => a.id === 'acc_primary')
  if (existing) {
    let changed = false
    // A pre-Keychain primary carried an isolated dir (and a stale token copy):
    // the primary rides the REAL system HOME so agy stays signed in.
    if (existing.systemHome !== true || existing.dir !== '') {
      existing.systemHome = true
      existing.dir = ''
      changed = true
    }
    if (alias !== '') {
      existing.alias = alias
      existing.defaultAlias = false
      changed = true
    }
    if (opts.proxyUrl && !existing.proxyUrl) {
      existing.proxyUrl = opts.proxyUrl
      changed = true
    }
    if (data.primaryAccountId !== existing.id) {
      data.primaryAccountId = existing.id
      changed = true
    }
    if (data.primarySeeded !== true) {
      data.primarySeeded = true
      changed = true
    }
    // The legacy "user dismissed the primary" flag must not survive a slot the
    // user has just asked for: it would make the next boot skip the seed again.
    if (data.primaryDismissed) {
      delete data.primaryDismissed
      changed = true
    }
    if (changed) io.persist()
    return existing
  }

  const account: ManagedAccount = {
    id: 'acc_primary',
    alias: alias !== '' ? alias : PRIMARY_DEFAULT_ALIAS,
    defaultAlias: alias === '',
    dir: '',
    systemHome: true,
    ...(opts.proxyUrl ? { proxyUrl: opts.proxyUrl } : {}),
    enabled: true,
    createdAt: opts.now ?? Date.now(),
    cooldowns: {},
    quotas: {},
  }
  data.accounts.unshift(account)
  data.primaryAccountId = account.id
  data.primarySeeded = true
  delete data.primaryDismissed
  io.markKnown(account.id)
  io.persist()
  return account
}
