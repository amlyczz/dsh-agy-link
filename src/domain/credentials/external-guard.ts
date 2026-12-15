// Three-branch external standalone AGY sign-in detector (issue #145).
// Distinguishes:
//   1. `slot == primary`         -> already holds primary, reuse
//   2. `slot == lastInstalled`   -> leftover from our own plugin lease, safe to restore
//   3. `slot ∉ {primary, last}`  -> external manual sign-in (refuse overwrite when respectExternalSignIn is on)
import { canUseStoredPrimaryCredential, isPrimaryGrant, type AccountPoolLike } from './resolve.ts'
import type { ManagedAccount } from '../../common/pool-types.ts'
import {
  accountTokenFilePath,
  credentialFingerprint,
  hashCredentialFingerprint,
  isExternalCredentialGrant,
  isProtectedNonConsumerCredential,
  readLastInstalledFingerprintAt,
  readTokenFileRaw,
  sameCredentialGrant,
  writeLastInstalledFingerprintAt,
  type InstalledCredentialKind,
} from './docs.ts'
import { SlotUnavailableError } from './errors.ts'
import { installSlotBestEffort, installSlotOrThrow } from './lease.ts'
import type { CredentialPlatform } from './platform.ts'

/** True when `liveSlotRaw` holds a grant distinct from both `primaryRaw` and our last plugin-installed grant. */
export function isExternalSlotSignIn(
  liveSlotRaw: string | null | undefined,
  primaryRaw: string,
  baseDir: string,
): boolean {
  return isExternalCredentialGrant(liveSlotRaw, primaryRaw, baseDir)
}

/** Record our install fingerprint immediately after writing to the Windows slot. */
export function installSlotTracked(
  io: CredentialPlatform,
  raw: string,
  baseDir: string,
  log: (msg: string) => void,
  label: string,
  kind: InstalledCredentialKind = 'primary',
): void {
  installSlotOrThrow(io, raw, log, label)
  writeLastInstalledFingerprintAt(raw, baseDir, kind)
}

/** Best-effort restore that respects non-consumer credentials and (when enabled) external consumer sign-ins. */
export function restorePrimarySlotRespectingExternal(opts: {
  pool?: AccountPoolLike | undefined
  io: CredentialPlatform
  primaryRaw: string
  baseDir: string
  log: (msg: string) => void
  respectExternalSignIn: boolean
  contextLabel: string
}): boolean {
  const { io, primaryRaw, baseDir, log, respectExternalSignIn, contextLabel } = opts
  if (!canUseStoredPrimaryCredential(opts.pool)) return false
  const live = (io.readSlotFresh ?? io.readSlot)()
  if (isProtectedNonConsumerCredential(live, primaryRaw)) {
    log(`[agy-link] non-consumer / GCP Antigravity sign-in detected (${contextLabel}) — preserving credential in Windows slot`)
    return false
  }
  if (sameCredentialGrant(live, primaryRaw)) return true
  if (isExternalSlotSignIn(live, primaryRaw, baseDir)) {
    if (respectExternalSignIn) {
      log(`[agy-link] external standalone AGY sign-in detected (${contextLabel}) — preserving external credential in Windows slot`)
      return false
    }
    log(`[agy-link] notice: external standalone AGY sign-in detected (${contextLabel}); enable respectExternalSignIn to preserve it`)
  }
  if (!installSlotBestEffort(io, primaryRaw, log, 'primary')) return false
  writeLastInstalledFingerprintAt(primaryRaw, baseDir)
  return true
}

/** Throw SlotUnavailableError when a protected non-consumer credential or (with respectExternalSignIn) external sign-in occupies the slot. */
export function assertPrimarySlotSafeToReassert(opts: {
  liveSlotRaw: string | null | undefined
  primaryRaw: string
  baseDir: string
  log: (msg: string) => void
  respectExternalSignIn: boolean
  actionLabel?: string
}): void {
  const { liveSlotRaw, primaryRaw, baseDir, log, respectExternalSignIn, actionLabel } = opts
  if (isProtectedNonConsumerCredential(liveSlotRaw, primaryRaw)) {
    throw new SlotUnavailableError(
      'Windows Credential Manager holds a non-consumer / GCP Pay-as-you-go Antigravity sign-in. ' +
        'Refusing to overwrite it with a consumer credential so Antigravity Desktop stays on GCP.',
      'primary',
    )
  }
  if (!isExternalSlotSignIn(liveSlotRaw, primaryRaw, baseDir)) return
  if (respectExternalSignIn) {
    throw new SlotUnavailableError(
      'Windows Credential Manager holds a newer standalone AGY sign-in that differs from the saved primary credential. ' +
        'Re-authenticate primary via `/agy auth` or disable `respectExternalSignIn` to allow overwriting it.',
      'primary',
    )
  }
  log(
    `[agy-link] notice: Windows credential slot holds an unrecognised external sign-in; ${actionLabel ?? 're-asserting saved primary'} (set respectExternalSignIn: true to preserve external sign-ins)`,
  )
}

/**
 * Guard secondary slot writes when no usable primary credential exists: the
 * primary was dismissed from the pool, or its sign-in was rejected. The
 * rejected primary's own grant in the slot is not an external sign-in.
 */
export function assertDismissedPrimarySlotSafe(opts: {
  liveSlotRaw: string | null | undefined
  accountRaw: string
  baseDir: string
  homeDir: string
  accounts: readonly ManagedAccount[]
  primaryGrantHashes?: readonly string[]
  respectExternalSignIn: boolean
}): void {
  const { liveSlotRaw, accountRaw, baseDir, homeDir, accounts, respectExternalSignIn } = opts
  if (isProtectedNonConsumerCredential(liveSlotRaw, accountRaw)) {
    throw new SlotUnavailableError(
      'Windows Credential Manager holds a non-consumer / GCP Pay-as-you-go Antigravity sign-in. ' +
        'Refusing to overwrite it with a consumer credential so Antigravity Desktop stays on GCP.',
      'primary',
    )
  }
  if (!respectExternalSignIn) return
  const liveFp = credentialFingerprint(liveSlotRaw)
  if (!liveFp) return
  const lastInstalled = readLastInstalledFingerprintAt(baseDir)
  // The record holds a hash; compare like with like.
  if (lastInstalled && hashCredentialFingerprint(liveSlotRaw) === lastInstalled) return
  if (isPrimaryGrant(liveSlotRaw, opts.primaryGrantHashes ?? [])) return
  const poolOwnsLive = accounts.some((acc) => {
    if (!acc.dir) return false
    const fp = credentialFingerprint(readTokenFileRaw(accountTokenFilePath(acc, homeDir)))
    return fp !== null && fp === liveFp
  })
  if (!poolOwnsLive) {
    throw new SlotUnavailableError(
      'Windows Credential Manager holds an external standalone AGY sign-in while no usable primary account is in the pool. ' +
        'Disable `respectExternalSignIn` or add the primary account to allow overwriting it.',
      'primary',
    )
  }
}

/** Validate an isolated secondary account's token file and ensure it does not duplicate a primary grant. */
export function validateSecondaryCredential(
  label: string,
  primaryGrantHashes: readonly string[],
  accountRaw: string | null,
): { accountRaw: string; fingerprint: string } {
  if (!accountRaw) {
    throw new SlotUnavailableError(
      `Account ${label} has no stored credential. Sign it in again before using it.`,
    )
  }
  const accountFingerprint = credentialFingerprint(accountRaw)
  if (!accountFingerprint) {
    throw new SlotUnavailableError(
      `Account ${label} has an unreadable credential file. Sign it in again.`,
    )
  }
  if (isPrimaryGrant(accountRaw, primaryGrantHashes)) {
    throw new SlotUnavailableError(
      `Account ${label} holds the SAME credential as the primary account — ` +
        'its login was overwritten. Sign this account in again to restore its own token.',
    )
  }
  return { accountRaw, fingerprint: accountFingerprint }
}
