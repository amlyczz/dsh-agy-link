// Primary-credential resolution: prove which blob belongs to the primary
// account before the slot is ever swapped.
//
// MOVED VERBATIM from src/host/credential-slot.ts (Phase 5g). The host facade
// supplies the already-resolved base dir, home dir and platform operations, so
// this module has no host dependency of its own.
import type { ManagedAccount } from '../../common/pool-types.ts'
import {
  credentialFingerprint,
  isNonConsumerCredential,
  parseCredentialDoc,
  readPrimaryCredentialAt,
  readTokenFileRaw,
  writePrimaryCredentialAt,
  accountTokenFilePath,
  type PrimaryCredential,
} from './docs.ts'
import type { CredentialPlatform } from './platform.ts'
import { PrimaryIdentityTransientError } from './errors.ts'
import { adoptSameEmailConsumerPrimary } from './slot-reconcile.ts'

/** The slice of AccountPoolManager this module needs. */
export interface AccountPoolLike {
  getAccounts(): readonly ManagedAccount[]
  clearAuthRequired?(id: string, force?: boolean): void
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
  /** Preserve (and now adopt) an external same-email desktop re-login. */
  respectExternalSignIn?: boolean
  /** Plugin's configured OAuth client id, when known (issue #459). */
  pluginClientId?: string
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

  const stored = readPrimaryCredentialAt(baseDir)
  if (stored && force !== true) {
    // Windows only: a same-email consumer re-login in the desktop app rotates
    // the refresh token; adopt it instead of guarding against our stale cache
    // (issue #407). Strictly scoped — never touches another account or a
    // non-consumer/GCP credential.
    if (platform.platform === 'win32' && input.respectExternalSignIn === true) {
      try {
        const adopted = adoptSameEmailConsumerPrimary({
          liveSlotRaw: (platform.readSlotFresh ?? platform.readSlot)(),
          primaryRaw: stored.raw,
          ...(primary?.email === undefined ? {} : { expectedEmail: primary.email }),
          ...(primary?.id === undefined ? {} : { primaryId: primary.id }),
          primaryAuthRequired: primary?.authRequired === true,
          ...(input.pluginClientId === undefined ? {} : { pluginClientId: input.pluginClientId }),
          baseDir,
          ...(pool === undefined ? {} : { pool }),
          log,
        })
        if (adopted !== null) return adopted
      } catch (err) {
        log(`[agy-link] same-email primary adoption failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return stored
  }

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
    let email: string | undefined
    try {
      email = platform.identifyDetailed
        ? await platform.identifyDetailed(candidate.raw, proxyUrl)
        : await platform.identify(candidate.raw, proxyUrl)
    } catch (err) {
      // Not provable because the network failed: retry later, never mark the
      // account authRequired or silently disable slot handoff permanently.
      const detail = err instanceof Error ? err.message : String(err)
      log(`[agy-link] primary credential identity probe for "${candidate.where}" failed transiently: ${detail}`)
      throw new PrimaryIdentityTransientError(`Cannot verify the primary Antigravity credential over the network: ${detail}`)
    }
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