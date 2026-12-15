// Primary-credential resolution: prove which blob belongs to the primary
// account before the slot is ever swapped.
//
// MOVED VERBATIM from src/host/credential-slot.ts (Phase 5g). The host facade
// supplies the already-resolved base dir, home dir and platform operations, so
// this module has no host dependency of its own.
import { readFileSync } from 'node:fs'
import { isAccountCriticalAuth } from '../../common/quota-bench.ts'
import { isAuthoritativeAuthError } from '../../common/types/failures.ts'
import type { ManagedAccount } from '../../common/pool-types.ts'
import {
  credentialFingerprint,
  hashCredentialFingerprint,
  readLastInstalledSecondaryHashAt,
  isNonConsumerCredential,
  parseCredentialDoc,
  readPrimaryCredentialAt,
  readTokenFileRaw,
  writePrimaryCredentialAt,
  accountTokenFilePath,
  type PrimaryCredential,
} from './docs.ts'
import type { CredentialPlatform } from './platform.ts'
import { currentInstalledIdentity } from './switch-state.ts'

// Last primary grant hash seen in a primary token file, per file. Hashes only:
// the evidence is for comparison and must survive a later secondary residue.
const primaryFileGrantHashes = new Map<string, string>()

/** The slice of AccountPoolManager this module needs. */
export interface AccountPoolLike {
  getAccounts(): readonly ManagedAccount[]
}

function poolPrimary(accounts: readonly ManagedAccount[]): ManagedAccount | undefined {
  return accounts.find((a) => a.systemHome) ?? accounts.find((a) => a.id === 'acc_primary')
}

/** Do not reuse a cached grant after the primary requires authentication. */
export function canUseStoredPrimaryCredential(pool: AccountPoolLike | undefined): boolean {
  const accounts = pool?.getAccounts() ?? []
  const primary = poolPrimary(accounts)
  if (!primary) return accounts.length === 0
  return !isAccountCriticalAuth(primary) && !isAuthoritativeAuthError(primary.authError ?? '') && primary.quotaUnavailable?.reason !== 'auth'
}

/** Irreversible hash of a credential's refresh grant; null when it has none. */
export function credentialGrantHash(raw: string | null | undefined): string | null {
  return parseCredentialDoc(raw)?.refreshToken ? hashCredentialFingerprint(raw) : null
}

/**
 * Grant hashes known to belong to the primary account, for duplicate checks
 * only: a rejected primary grant must never be installed, but a secondary that
 * holds it must still be refused.
 *
 * The durable store is authoritative. Without it the primary's own token file
 * is evidence unless it holds the grant this plugin last installed for a
 * secondary account. While a secondary lease is live the file is not read.
 */
export function readPrimaryGrantHashesAt(
  pool: AccountPoolLike | undefined,
  baseDir: string,
  homeDir: string,
): readonly string[] {
  const stored = credentialGrantHash(readPrimaryCredentialAt(baseDir)?.raw)
  if (stored !== null) return [stored]
  const primary = poolPrimary(pool?.getAccounts() ?? [])
  if (!primary) return []
  const file = accountTokenFilePath(primary, homeDir)
  if (currentInstalledIdentity() === null) {
    let raw: string | null
    try {
      // Plain read: evidence gathering must not restore backups or write files.
      raw = readFileSync(file, 'utf8')
    } catch {
      raw = null // no token file: keep earlier evidence
    }
    const hash = credentialGrantHash(raw)
    if (hash !== null && hash !== readLastInstalledSecondaryHashAt(baseDir)) primaryFileGrantHashes.set(file, hash)
  }
  const known = primaryFileGrantHashes.get(file)
  return known === undefined ? [] : [known]
}

/** True when `raw` holds one of the primary grants in `hashes`. */
export function isPrimaryGrant(raw: string | null | undefined, hashes: readonly string[]): boolean {
  const hash = credentialGrantHash(raw)
  return hash !== null && hashes.includes(hash)
}

/** Resolved inputs for {@link resolvePrimaryCredentialAt}. */
export interface ResolvePrimaryInput {
  baseDir: string
  homeDir: string
  platform: CredentialPlatform
  proxyUrl?: string
  log?: (message: string) => void
  /**
   * Re-derive the primary credential from live sources instead of trusting the
   * durable store. Used by the repair tool when the store itself may hold a
   * degraded (refresh-token-less) document.
   */
  force?: boolean
}

/**
 * Produce a primary credential we can PROVE belongs to the primary account.
 *
 * Order of trust:
 *   1. the durable store (written only from verified-primary sources)
 *   2. the primary's own on-disk token file
 *   3. the live credential slot
 * Candidates 2 and 3 are adopted only after a successful Google identity probe
 * that matches the pool's recorded primary email.
 *
 * Returns null when nothing can be proven — callers must then refuse to swap
 * the slot rather than guess.
 */
export async function resolvePrimaryCredentialAt(
  pool: AccountPoolLike | undefined,
  input: ResolvePrimaryInput,
): Promise<PrimaryCredential | null> {
  const { baseDir, homeDir, proxyUrl, force, platform } = input
  const log = input.log ?? ((): void => {})

  const accounts = pool?.getAccounts() ?? []
  const primary = accounts.find((a) => a.systemHome) ?? accounts.find((a) => a.id === 'acc_primary')
  if (pool !== undefined && accounts.length > 0 && !primary) {
    log('[agy-link] no system-HOME primary account in pool; skipping primary credential resolution')
    return null
  }

  if (force !== true && !canUseStoredPrimaryCredential(pool)) return null

  const stored = readPrimaryCredentialAt(baseDir)
  if (stored && force !== true) return stored

  const expectedEmail = primary?.email

  const candidates: Array<{ where: string; raw: string | null }> = []
  if (primary) {
    candidates.push({
      where: 'primary token file',
      raw: readTokenFileRaw(accountTokenFilePath(primary, homeDir)),
    })
  }
  if (platform.platform === 'win32') {
    candidates.push({ where: 'credential slot', raw: (platform.readSlotFresh ?? platform.readSlot)() })
  }

  for (const candidate of candidates) {
    if (!candidate.raw) continue
    if (isNonConsumerCredential(candidate.raw)) {
      log(`[agy-link] primary credential candidate "${candidate.where}" is a non-consumer / GCP credential — skipped`)
      continue
    }
    // A credential without a refresh token cannot be identified across access
    // token rotations, and would degrade the durable store back to an
    // unidentifiable document. Never adopt one.
    if (!parseCredentialDoc(candidate.raw)?.refreshToken) {
      log(`[agy-link] primary credential candidate "${candidate.where}" has no refresh token — skipped`)
      continue
    }
    const email = await platform.identify(candidate.raw, proxyUrl)
    if (!email) continue
    if (expectedEmail && email.toLowerCase() !== expectedEmail.toLowerCase()) {
      log(
        `[agy-link] primary credential candidate "${candidate.where}" belongs to ${email}, ` +
          `expected ${expectedEmail} — skipped`,
      )
      continue
    }
    const cred: PrimaryCredential = { raw: candidate.raw, email, savedAt: Date.now() }
    writePrimaryCredentialAt(cred, baseDir)
    log(`[agy-link] adopted primary credential from ${candidate.where} <${email}>`)
    return cred
  }

  log('[agy-link] could not verify a primary credential; slot handoff disabled to protect the system login')
  return null
}