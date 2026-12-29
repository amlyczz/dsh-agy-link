// Windows credential-slot handoff (dsh-agy-link) — host facade.
//
// WHY THIS MODULE EXISTS
// ---------------------
// On Windows every `agy.exe` process resolves its Google credential from ONE
// process-global Credential Manager slot. agy <= 1.5.29 uses
// `gemini:antigravity`; agy >= 1.5.30 supports the unified
// `gemini:antigravity-unified` target selected by its unified-session flag.
// `agy` ignores HOME/USERPROFILE there, so an isolated per-account directory
// does NOT isolate credentials the way a per-account Keychain does on macOS.
// Multi-account support therefore requires handing the single active slot back
// and forth around each run.
//
// The previous implementation corrupted real accounts. Three defects:
//
//   1. It snapshotted "whatever is currently in the slot" as the primary
//      backup. Any secondary run could overwrite the backup with a secondary's
//      credential, and the next restore then installed that secondary as the
//      system-wide login ("refreshing an account replaced my main account").
//
//   2. After a run it wrote the slot's content back into the account's token
//      file whenever it differed. While another account owned the slot, that
//      copied a FOREIGN credential into the account file. Observed end state:
//      all four accounts held the primary's refresh token and every quota row
//      reported the same identity.
//
//   3. Nothing serialized slot ownership. Interactive runs, background quota
//      polls and manual refreshes raced on the single slot.
//
// INVARIANTS ENFORCED HERE
// ------------------------
//   * The primary credential is resolved from a durable, identity-VERIFIED
//     store; it is never inferred from "whatever happens to be in the slot".
//   * Slot ownership is serialized by one process-wide mutex spanning the
//     whole run, so two accounts can never interleave.
//   * A run may only take the slot when the slot can be handed back afterwards.
//   * Writes into an account's own token file require that the slot still
//     carries THAT account's refresh token. Otherwise nothing is written.
//   * A secondary whose credential has been clobbered by another account's is
//     detected and refused, so it can never silently spend the primary's quota.
//
// Phase 5g moved the state machine, locking, lease/handoff logic and the token
// document helpers into src/domain/credentials/ (they receive platform
// operations through `CredentialPlatform`). This module keeps the public
// surface frozen and owns the platform-specific pieces: Windows Credential
// Manager IO, the OAuth identity probe, and the `defaultPoolDir()` defaults.
import type { ManagedAccount } from '../common/pool-types.ts'
import type { AccountPoolManager } from './pool.ts'
import { defaultPoolDir } from './pool.ts'
import {
  readAntigravityCredentialRaw,
  writeAntigravityCredentialRaw,
} from './wincred.ts'
import { fetchUserEmail, fetchUserEmailStrict, refreshTokens, resolveClientCredentials } from './oauth.ts'
import {
  accountTokenFilePath,
  ensureIsolatedDiskTokenClean,
  parseCredentialDoc,
  readPrimaryCredentialAt,
  syncPrimaryDiskTokenFile,
  writePrimaryCredentialAt,
  type PrimaryCredential,
} from '../domain/credentials/docs.ts'
import { resolvePrimaryCredentialAt } from '../domain/credentials/resolve.ts'
import { acquireCredentialSlotAt } from '../domain/credentials/slot.ts'
import {
  recoverPrimarySlotAt,
  reinstallAccountCredentialAt,
  type PrimaryRecoveryResult,
} from '../domain/credentials/guards.ts'
import type { SlotIo } from '../domain/credentials/platform.ts'
import type { SlotLease } from '../domain/credentials/lease.ts'

const noop = (): void => {}

// ---- platform seam ---------------------------------------------------------

export function defaultSlotIo(): SlotIo {
  return {
    platform: process.platform,
    readSlot: () => readAntigravityCredentialRaw(),
    readSlotFresh: () => readAntigravityCredentialRaw(0),
    writeSlot: (raw) => writeAntigravityCredentialRaw(raw),
    identify: identifyCredential,
    identifyDetailed: identifyCredentialStrict,
  }
}

// ---- identity probing ------------------------------------------------------

/** Resolve the Google email a credential blob belongs to (refresh if needed). */
export async function identifyCredential(
  raw: string | null | undefined,
  proxyUrl?: string,
): Promise<string | undefined> {
  const doc = parseCredentialDoc(raw)
  if (!doc) return undefined
  if (doc.accessToken && (!doc.expiryMs || doc.expiryMs > Date.now() + 60_000)) {
    const email = await fetchUserEmail(doc.accessToken, proxyUrl)
    if (email) return email
  }
  if (doc.refreshToken) {
    try {
      const refreshed = await refreshTokens(doc.refreshToken, proxyUrl)
      if (refreshed?.access_token) return await fetchUserEmail(refreshed.access_token, proxyUrl)
    } catch {
      return undefined
    }
  }
  return undefined
}

/** Like identifyCredential, but network failures throw so callers can retry instead of quarantining. */
export async function identifyCredentialStrict(
  raw: string | null | undefined,
  proxyUrl?: string,
): Promise<string | undefined> {
  const doc = parseCredentialDoc(raw)
  if (!doc) return undefined
  if (doc.accessToken && (!doc.expiryMs || doc.expiryMs > Date.now() + 60_000)) {
    const email = await fetchUserEmailStrict(doc.accessToken, proxyUrl)
    if (email) return email
  }
  if (doc.refreshToken) {
    try {
      const refreshed = await refreshTokens(doc.refreshToken, proxyUrl)
      if (refreshed?.access_token) return await fetchUserEmailStrict(refreshed.access_token, proxyUrl)
    } catch (err) {
      // invalid_grant proves the credential itself is dead; everything else is transport.
      if (/invalid_grant/i.test(String(err))) return undefined
      throw err
    }
  }
  return undefined
}

// ---- public options --------------------------------------------------------

export interface ResolveOptions {
  baseDir?: string
  homeDir?: string
  proxyUrl?: string
  log?: (message: string) => void
  io?: Partial<SlotIo>
  /**
   * Cancels a queued wait for the slot (Stop propagation for the dispatch
   * phase). Only consulted by acquireCredentialSlot.
   */
  signal?: AbortSignal
  /**
   * Bounds the queued wait for the slot in ms; 0/undefined = wait
   * indefinitely. Only consulted by acquireCredentialSlot.
   */
  dispatchTimeoutMs?: number
  /**
   * Same-account fast path (default true): a run whose credential is already
   * in the slot starts immediately without the mutex, so multiple sessions on
   * one account run in parallel. Only identity switches serialize. false
   * restores full-run exclusivity.
   */
  parallel?: boolean
  /**
   * Re-derive the primary credential from live sources instead of trusting the
   * durable store. Used by the repair tool when the store itself may hold a
   * degraded (refresh-token-less) document.
   */
  force?: boolean
  /** Refuse to overwrite an unrecognised external standalone AGY sign-in in the Windows slot (#145). */
  respectExternalSignIn?: boolean
  /** Mirror the verified primary credential to disk for file-based/WSL paths on Windows. */
  syncPrimaryDisk?: boolean
}

function resolveIo(options: ResolveOptions): SlotIo {
  const base = defaultSlotIo()
  const overrides = options.io
  if (!overrides) return base
  const readSlot = overrides.readSlot ?? base.readSlot
  return {
    platform: overrides.platform ?? base.platform,
    readSlot,
    readSlotFresh: overrides.readSlotFresh ?? (overrides.readSlot ? overrides.readSlot : base.readSlotFresh),
    writeSlot: overrides.writeSlot ?? base.writeSlot,
    identify: overrides.identify ?? base.identify,
    identifyDetailed: overrides.identifyDetailed ?? (overrides.identify ?? base.identifyDetailed),
  }
}

function resolvedDirs(options: ResolveOptions): { baseDir: string; homeDir: string } {
  return {
    baseDir: options.baseDir ?? defaultPoolDir(),
    homeDir: options.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? '',
  }
}

// ---- durable primary credential (host defaults) --------------------------

export function readPrimaryCredential(baseDir = defaultPoolDir()): PrimaryCredential | null {
  return readPrimaryCredentialAt(baseDir)
}

export function writePrimaryCredential(cred: PrimaryCredential, baseDir = defaultPoolDir()): boolean {
  return writePrimaryCredentialAt(cred, baseDir)
}

/** See `resolvePrimaryCredentialAt` in src/domain/credentials/resolve.ts. */
export async function resolvePrimaryCredential(
  pool: AccountPoolManager | undefined,
  options: ResolveOptions = {},
): Promise<PrimaryCredential | null> {
  const io = resolveIo(options)
  const { baseDir, homeDir } = resolvedDirs(options)
  return resolvePrimaryCredentialAt(pool, {
    baseDir,
    homeDir,
    platform: io,
    log: options.log ?? noop,
    ...(options.proxyUrl === undefined ? {} : { proxyUrl: options.proxyUrl }),
    ...(options.force === undefined ? {} : { force: options.force }),
    ...(options.respectExternalSignIn === undefined ? {} : { respectExternalSignIn: options.respectExternalSignIn }),
    pluginClientId: resolveClientCredentials().clientId,
  })
}

// ---- slot lease ------------------------------------------------------------

/**
 * Take ownership of the credential slot for a run. See
 * `acquireCredentialSlotAt` in src/domain/credentials/slot.ts for the state
 * machine; this delegate only resolves platform IO and the directory defaults.
 *
 * @throws SlotUnavailableError when the slot cannot be handed over safely.
 * @throws AbortedWaitError when the signal aborted while queued.
 * @throws WaitTimeoutError when the bounded wait elapsed.
 */
export async function acquireCredentialSlot(
  account: ManagedAccount | undefined,
  pool: AccountPoolManager | undefined,
  options: ResolveOptions = {},
): Promise<SlotLease | undefined> {
  // Resolve platform IO first and bail exactly where the original did, before
  // the directory defaults are evaluated.
  const io = resolveIo(options)
  if (io.platform !== 'win32' || !account) return undefined
  const { baseDir, homeDir } = resolvedDirs(options)
  return acquireCredentialSlotAt(account, pool, {
    baseDir,
    homeDir,
    platform: io,
    log: options.log ?? noop,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.dispatchTimeoutMs === undefined ? {} : { dispatchTimeoutMs: options.dispatchTimeoutMs }),
    ...(options.parallel === undefined ? {} : { parallel: options.parallel }),
    ...(options.proxyUrl === undefined ? {} : { proxyUrl: options.proxyUrl }),
    ...(options.force === undefined ? {} : { force: options.force }),
    ...(options.respectExternalSignIn === undefined ? {} : { respectExternalSignIn: options.respectExternalSignIn }),
  })
}

/**
 * Put the PRIMARY credential back into the Windows slot once nothing else holds
 * it. Called when an account switch drains away the last process of the other
 * account, and from the idle sweep — an account switch must never leave the
 * machine holding someone else's login.
 *
 * Refuses (reason 'busy') while a same-identity run or a queued switch is live:
 * overwriting the slot under a running agy would feed it the wrong credential at
 * its next in-run token refresh.
 */
export async function recoverPrimaryCredential(
  pool: AccountPoolManager | undefined,
  options: ResolveOptions = {},
): Promise<PrimaryRecoveryResult> {
  const io = resolveIo(options)
  if (io.platform !== 'win32') return { restored: false, reason: 'already-primary' }
  const { baseDir, homeDir } = resolvedDirs(options)
  return recoverPrimarySlotAt(pool, {
    baseDir,
    homeDir,
    platform: io,
    log: options.log ?? noop,
    ...(options.proxyUrl === undefined ? {} : { proxyUrl: options.proxyUrl }),
    ...(options.force === undefined ? {} : { force: options.force }),
    ...(options.respectExternalSignIn === undefined ? {} : { respectExternalSignIn: options.respectExternalSignIn }),
  })
}

export function syncPrimaryDiskToken(
  raw: string | null | undefined,
  opts: { homeDir?: string; log?: (msg: string) => void; baseDir?: string; respectExternalSignIn?: boolean } = {},
): boolean {
  if (process.platform !== 'win32') return false
  if (opts.homeDir === undefined && process.env.NODE_TEST_CONTEXT !== undefined) return false
  const homeDir = opts.homeDir ?? (process.env.HOME || process.env.USERPROFILE || '')
  return syncPrimaryDiskTokenFile(raw, homeDir, opts.log, {
    ...(opts.baseDir === undefined ? {} : { baseDir: opts.baseDir }),
    ...(opts.respectExternalSignIn === undefined ? {} : { respectExternalSignIn: opts.respectExternalSignIn }),
  })
}

/**
 * Prepare any account (primary OR isolated) before spawning `agy` (ACP or CLI -p):
 * refreshes its OAuth token with a 5-minute safety margin, mirrors the Windows
 * primary credential to `<HOME>/.gemini/antigravity-cli/antigravity-oauth-token`
 * for WSL UNC `cwd` runs, and unwraps/repairs isolated disk token files.
 */
export async function prepareAccountTokenForSpawn(opts: {
  account: ManagedAccount
  quota: { getValidAccessToken(account: ManagedAccount, minValidityMs?: number): Promise<string | null> }
  poolDir: string
  homeDir?: string
  log?: (msg: string) => void
  safetyWindowMs?: number
  /** Preserve an external file-based sign-in in the WSL disk token (issue #232). */
  respectExternalSignIn?: boolean
}): Promise<boolean> {
  const safetyMs = opts.safetyWindowMs ?? 5 * 60_000
  const tok = await opts.quota.getValidAccessToken(opts.account, safetyMs).catch(() => null)
  if (process.platform === 'win32') {
    if (opts.account.systemHome || !opts.account.dir) {
      const raw = readPrimaryCredentialAt(opts.poolDir)?.raw
      if (raw) {
        syncPrimaryDiskToken(raw, {
          baseDir: opts.poolDir,
          ...(opts.homeDir === undefined ? {} : { homeDir: opts.homeDir }),
          ...(opts.log === undefined ? {} : { log: opts.log }),
          ...(opts.respectExternalSignIn === undefined ? {} : { respectExternalSignIn: opts.respectExternalSignIn }),
        })
      }
    } else {
      const accountFile = accountTokenFilePath(opts.account, opts.homeDir ?? '')
      ensureIsolatedDiskTokenClean(accountFile, opts.log)
    }
  }
  return tok !== null
}

/**
 * Force `raw` into the Windows slot, ignoring leases. Only for the identity
 * mismatch recovery path, where the slot provably holds the wrong account and no
 * lease can be trusted to fix it.
 */
export function reinstallCredential(
  raw: string,
  options: ResolveOptions = {},
  label = 'primary',
): boolean {
  const io = resolveIo(options)
  if (io.platform !== 'win32') return false
  const { baseDir, homeDir } = resolvedDirs(options)
  const ok = reinstallAccountCredentialAt(
    raw,
    {
      baseDir,
      homeDir,
      platform: io,
      log: options.log ?? noop,
      ...(options.proxyUrl === undefined ? {} : { proxyUrl: options.proxyUrl }),
      ...(options.respectExternalSignIn === undefined ? {} : { respectExternalSignIn: options.respectExternalSignIn }),
    },
    label,
  )
  if (ok && (options.syncPrimaryDisk ?? label === 'primary')) {
    syncPrimaryDiskToken(raw, {
      baseDir,
      respectExternalSignIn: options.respectExternalSignIn === true,
      ...(options.homeDir === undefined ? {} : { homeDir }),
      ...(options.log === undefined ? {} : { log: options.log }),
    })
  }
  return ok
}

// ---- frozen public surface (moved implementations) ------------------------

export {
  AsyncMutex,
  credentialSlotMutex,
} from '../domain/credentials/mutex.ts'
export {
  AbortedWaitError,
  PrimaryIdentityTransientError,
  SlotUnavailableError,
  WaitTimeoutError,
} from '../domain/credentials/errors.ts'
export {
  acquireCrossProcessSlotLock,
  isProcessAlive,
  SLOT_LOCK_NAME,
  SLOT_LOCK_STALE_MS,
  slotLockFilePath,
  type SlotLockData,
} from '../domain/credentials/lock.ts'
export {
  accountTokenFilePath,
  credentialFingerprint,
  findDuplicateCredentialIdentities,
  isNonConsumerCredential,
  isProtectedNonConsumerCredential,
  parseCredentialDoc,
  primaryStorePath,
  sameCredentialGrant,
  type CredentialDoc,
  type DuplicateIdentityReport,
  type PrimaryCredential,
} from '../domain/credentials/docs.ts'
export { type CredentialPlatform, type SlotIo } from '../domain/credentials/platform.ts'
export { type SlotLease } from '../domain/credentials/lease.ts'
export {
  armSlotHandoff,
  SLOT_HANDOFF_TIMEOUT_MS,
  type SlotHandoff,
} from '../domain/credentials/handoff.ts'
export {
  fastPathRunCount,
  isSlotSwitchPending,
} from '../domain/credentials/slot.ts'
export { slotGuardStats, type PrimaryRecoveryResult } from '../domain/credentials/guards.ts'
