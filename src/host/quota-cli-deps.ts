import type { ManagedAccount } from '../common/pool-types.ts'
import { isProtectedNonConsumerCredential, isSlotAtLeastAsFresh, sameCredentialGrant } from '../domain/credentials/docs.ts'
import { installSlotTracked, isExternalSlotSignIn } from '../domain/credentials/external-guard.ts'
import type { CredentialPlatform } from '../domain/credentials/platform.ts'
import { defaultSlotIo, readPrimaryCredential, syncPrimaryDiskToken } from './credential-slot.ts'

import { canUseStoredPrimaryCredential, type AccountPoolLike } from '../domain/credentials/resolve.ts'

export interface SyncPrimarySlotOpts {
  pool?: AccountPoolLike
  respectExternalSignIn?: boolean
  log: (msg: string) => void
}

/**
 * Push `.primary-credential.json` into `io`'s Windows Credential Manager slot
 * whenever the slot is missing, expired/stale, or holds a different grant that
 * is not a protected external sign-in or non-consumer/GCP credential (issue #199).
 */
export function syncPrimarySlotFromStore(
  io: CredentialPlatform,
  poolDir: string,
  opts: SyncPrimarySlotOpts,
): boolean {
  if (!canUseStoredPrimaryCredential(opts.pool)) return false
  const raw = readPrimaryCredential(poolDir)?.raw
  if (raw === undefined || raw === '') return false
  const diskOpts = {
    baseDir: poolDir,
    respectExternalSignIn: opts.respectExternalSignIn === true,
    log: opts.log,
  }
  const live = io.readSlotFresh?.() ?? io.readSlot()
  if (isProtectedNonConsumerCredential(live, raw)) {
    opts.log('[agy-link] quota token sync skipped: preserving non-consumer / GCP credential in Windows slot')
    return false
  }
  if (isSlotAtLeastAsFresh(live, raw)) {
    syncPrimaryDiskToken(raw, diskOpts)
    return true
  }
  if (!sameCredentialGrant(live, raw) && opts.respectExternalSignIn === true && isExternalSlotSignIn(live, raw, poolDir)) {
    opts.log('[agy-link] quota token sync skipped: preserving external standalone AGY sign-in in Windows slot')
    return false
  }
  try {
    installSlotTracked(io, raw, poolDir, opts.log, 'quota token refresh')
    syncPrimaryDiskToken(raw, diskOpts)
    return true
  } catch {
    return false
  }
}

// The CLI quota read has to leave the credential in the safety window before it
// spawns agy (see src/features/quota/cli-token.ts). On Windows agy authenticates
// from Credential Manager, so the refreshed token document also has to be
// installed into the slot — and that install must happen inside the
// credentialSlotMutex the read already holds. The host supplies the write; unit
// tests leave it unwired, so no test can touch the real machine slot.
export interface CliQuotaDeps {
  bin: () => string | null
  viaCli: () => boolean
  preemptAutoUpdate: () => boolean
  syncSlot?: () => boolean
  log: (msg: string) => void
}

export function buildCliQuotaDeps(opts: {
  pool?: AccountPoolLike
  bin: () => string | null
  viaCli: () => boolean
  preemptAutoUpdate: () => boolean
  poolDir: () => string
  respectExternalSignIn?: () => boolean
  log: (msg: string) => void
}): CliQuotaDeps {
  const base = {
    bin: opts.bin,
    viaCli: opts.viaCli,
    preemptAutoUpdate: opts.preemptAutoUpdate,
    log: opts.log,
  }
  // Other platforms have no slot: agy reads the token document itself, which the
  // refresh already rewrote.
  if (process.platform !== 'win32') return base
  return {
    ...base,
    syncSlot: () =>
      syncPrimarySlotFromStore(defaultSlotIo(), opts.poolDir(), {
        ...(opts.pool === undefined ? {} : { pool: opts.pool }),
        respectExternalSignIn: opts.respectExternalSignIn?.() === true,
        log: opts.log,
      }),
  }
}

export type { ManagedAccount }
