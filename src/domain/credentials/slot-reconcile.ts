// Issue #407: adopt a same-email consumer desktop re-login into the primary
// cache under `respectExternalSignIn`.
//
// On Windows the machine-global credential slot is the live source of truth.
// When the user signs the SAME primary consumer account back in inside the
// Antigravity desktop app (same email, rotated refresh token), the cached
// primary document is stale — and the slot guard then blocks a legitimate
// re-assertion or leaves `authRequired` set. This helper only adopts that
// exact case: consumer credential, explicit consumer auth method, refresh
// token present, and the same lowercased email as the configured primary.

import {
  isForeignClientCredential,
  isNonConsumerCredential,
  parseCredentialDoc,
  sameCredentialGrant,
  writeLastInstalledFingerprintAt,
  writePrimaryCredentialAt,
  type PrimaryCredential,
} from './docs.ts'

export interface AdoptSameEmailInput {
  /** Raw document currently in the live Windows credential slot. */
  liveSlotRaw: string | null
  /** Raw document currently cached as the primary credential. */
  primaryRaw: string | null
  /** Configured primary account email (fallback: the cached document's email). */
  expectedEmail?: string | undefined
  /** Pool id of the primary account, for clearing a stale authRequired flag. */
  primaryId?: string | undefined
  /** Whether the cached primary account is currently flagged authRequired. */
  primaryAuthRequired?: boolean | undefined
  /** Plugin's configured OAuth client id, when known (issue #459). */
  pluginClientId?: string | undefined
  baseDir: string
  pool?: { clearAuthRequired?(id: string, force?: boolean): void }
  log?: (message: string) => void
}

const CONSUMER_AUTH_METHODS = new Set(['consumer', 'oauth-personal'])

/** Adopt the live grant when it is a fresher same-email consumer re-login. */
export function adoptSameEmailConsumerPrimary(input: AdoptSameEmailInput): PrimaryCredential | null {
  const log = input.log ?? ((): void => {})
  const live = input.liveSlotRaw
  if (!live) return null
  if (input.primaryRaw && sameCredentialGrant(live, input.primaryRaw)) return null
  if (isNonConsumerCredential(live) || isNonConsumerCredential(input.primaryRaw)) {
    log('[agy-link] same-email primary adoption skipped: non-consumer credential in the slot')
    return null
  }

  const liveDoc = parseCredentialDoc(live)
  if (!liveDoc) return null
  const expected = (input.expectedEmail ?? parseCredentialDoc(input.primaryRaw)?.email ?? '').trim().toLowerCase()
  const actual = (liveDoc.email ?? '').trim().toLowerCase()
  if (expected === '' || actual !== expected) return null
  if (!liveDoc.refreshToken?.trim()) {
    log('[agy-link] same-email primary adoption skipped: slot grant has no refresh token')
    return null
  }
  const method = liveDoc.authMethod?.trim().toLowerCase()
  if (!method || !CONSUMER_AUTH_METHODS.has(method)) {
    log('[agy-link] same-email primary adoption skipped: slot grant is not an explicit consumer sign-in')
    return null
  }

  if (
    input.primaryRaw &&
    input.primaryAuthRequired !== true &&
    parseCredentialDoc(input.primaryRaw)?.refreshToken &&
    !isForeignClientCredential(input.primaryRaw, input.pluginClientId) &&
    isForeignClientCredential(live, input.pluginClientId)
  ) {
    log('[agy-link] same-email primary adoption skipped: slot grant uses a different OAuth client (unified) while cached primary is healthy')
    return null
  }

  const cred: PrimaryCredential = { raw: live, email: liveDoc.email ?? expected, savedAt: Date.now() }
  if (!writePrimaryCredentialAt(cred, input.baseDir)) return null
  writeLastInstalledFingerprintAt(live, input.baseDir)
  if (input.primaryId !== undefined) input.pool?.clearAuthRequired?.(input.primaryId, false)
  log(`[agy-link] adopted same-email consumer re-login from the credential slot <${cred.email}>`)
  return cred
}
