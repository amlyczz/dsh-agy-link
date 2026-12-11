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
  readLastInstalledFingerprintAt,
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

// Preserve pre-handoff evidence when no durable primary record exists.
const primaryFileIdentities = new Map<string, string>()

/** The slice of AccountPoolManager this module needs. */
export interface AccountPoolLike {
  getAccounts(): readonly ManagedAccount[]
}

/** Do not reuse a cached grant after the primary requires authentication. */
export function canUseStoredPrimaryCredential(pool: AccountPoolLike | undefined): boolean {
  const accounts = pool?.getAccounts() ?? []
  const primary = accounts.find((a) => a.systemHome) ?? accounts.find((a) => a.id === 'acc_primary')
  if (!primary) return accounts.length === 0
  return !isAccountCriticalAuth(primary) && !isAuthoritativeAuthError(primary.authError ?? '') && primary.quotaUnavailable?.reason !== 'auth'
}

/** Comparison-only identity evidence; rejected grants must never be installed. */
export function readPrimaryCredentialIdentitiesAt(
  pool: AccountPoolLike | undefined,
  baseDir: string,
  homeDir: string,
): readonly string[] {
  const accounts = pool?.getAccounts() ?? []
  const primary = accounts.find((a) => a.systemHome) ?? accounts.find((a) => a.id === 'acc_primary')
  const stored = readPrimaryCredentialAt(baseDir)
  if (stored) return [stored.raw]
  if (!primary) return []
  const file = accountTokenFilePath(primary, homeDir)
  if (currentInstalledIdentity() === null) {
    try {
      // The shared file may still hold the last secondary after release.
      const raw = readFileSync(file, 'utf8')
      const hash = hashCredentialFingerprint(raw)
      if (hash !== null && hash !== readLastInstalledFingerprintAt(baseDir)) {
        primaryFileIdentities.set(file, raw)
      }
    } catch { /* Keep pre-handoff evidence without restoring or writing files. */ }
  }
  const original = primaryFileIdentities.get(file)
  return original ? [original] : []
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