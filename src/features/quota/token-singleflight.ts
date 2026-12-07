// Single-flight OAuth token refresh coordination & bounded grant-scoped token cache.
//
// Prevents duplicate concurrent refresh calls for the same account across
// different validity windows (e.g. 60s REST vs 5m CLI) and avoids repeated
// refreshes on macOS where Keychain-backed primary accounts skip disk persistence.
import type { ManagedAccount } from '../../common/pool-types.ts'
import { sameCredentialGrant, type StoredToken } from '../../domain/quota/identity.ts'

const MAX_GRANT_CACHE_ENTRIES = 64

interface CachedGrantEntry {
  grant: StoredToken
  accessToken: string
  expiryMs: number
}

const grantTokenCache = new Map<string, CachedGrantEntry>()

function cacheKeyFor(account: ManagedAccount): string {
  return account.id || account.dir
}

/** Drop any cached access token when an account is removed or force-cleared. */
export function forgetCachedGrantToken(accountId: string): void {
  grantTokenCache.delete(accountId)
}

/** Return a cached fresh access token if it still belongs to the same OAuth grant. */
export function lookupGrantCachedToken(
  account: ManagedAccount,
  currentGrant: StoredToken,
  now = Date.now(),
  bufferMs = 60_000,
): string | null {
  const key = cacheKeyFor(account)
  const entry = grantTokenCache.get(key)
  if (!entry) return null
  if (!sameCredentialGrant(entry.grant, currentGrant)) {
    grantTokenCache.delete(key)
    return null
  }
  if (entry.expiryMs <= now + bufferMs) return null
  // Refresh LRU insertion order
  grantTokenCache.delete(key)
  grantTokenCache.set(key, entry)
  return entry.accessToken
}

/** Cache a newly minted access token keyed by account + grant. */
export function cacheGrantToken(
  account: ManagedAccount,
  grant: StoredToken,
  accessToken: string,
  expiryMs: number | undefined,
): void {
  if (!accessToken || typeof expiryMs !== 'number' || !Number.isFinite(expiryMs)) return
  const key = cacheKeyFor(account)
  grantTokenCache.delete(key)
  if (grantTokenCache.size >= MAX_GRANT_CACHE_ENTRIES) {
    const oldest = grantTokenCache.keys().next().value
    if (oldest !== undefined) grantTokenCache.delete(oldest)
  }
  grantTokenCache.set(key, { grant, accessToken, expiryMs })
}

/**
 * Serialize OAuth refreshes on a SINGLE key (`account.id`) regardless of
 * `minValidityMs`. If a longer validity caller awaits an existing shorter-window
 * run, it reuses the grant-cached token without firing a duplicate HTTP call.
 */
export async function runSingleFlightTokenRefresh(
  account: ManagedAccount,
  tokenRefreshInFlight: Map<string, Promise<string | null>>,
  minValidityMs: number | undefined,
  refreshUncached: () => Promise<string | null>,
): Promise<string | null> {
  const key = account.id
  const existing = tokenRefreshInFlight.get(key)
  if (existing !== undefined) {
    const firstResult = await existing
    const wantedBuffer = minValidityMs ?? 60_000
    if (firstResult === null || wantedBuffer <= 60_000) {
      return firstResult
    }
    const cached = grantTokenCache.get(cacheKeyFor(account))
    if (cached && cached.accessToken === firstResult && cached.expiryMs > Date.now() + wantedBuffer) {
      return firstResult
    }
    const stillInFlight = tokenRefreshInFlight.get(key)
    if (stillInFlight !== undefined) return stillInFlight
  }

  const attempt = refreshUncached().finally(() => {
    if (tokenRefreshInFlight.get(key) === attempt) {
      tokenRefreshInFlight.delete(key)
    }
  })
  tokenRefreshInFlight.set(key, attempt)
  return attempt
}
