// Shared extraction and account-hint binding for Google verification/appeal URLs.
// Lives in `common/` so host, provider, features, and client share one implementation.

const PREFERRED_ACTION_HOSTS = new Set(['accounts.google.com', 'forms.gle'])

function cleanHttpsCandidate(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/[.,;]+$/, '')
  if (!trimmed.startsWith('https://') || trimmed.length <= 'https://'.length) return undefined
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' ? trimmed : undefined
  } catch {
    return undefined
  }
}

function isPreferredActionUrl(url: string): boolean {
  try {
    return PREFERRED_ACTION_HOSTS.has(new URL(url).hostname.toLowerCase())
  } catch {
    return false
  }
}

function pickPreferredUrl(candidates: readonly string[]): string | undefined {
  for (const url of candidates) {
    if (isPreferredActionUrl(url)) return url
  }
  return candidates[0]
}

/**
 * Extract the best HTTPS verification/appeal URL from a JSON error envelope or plain text.
 * Always prefers `validation_url`/`appeal_url` and `accounts.google.com`/`forms.gle` over
 * generic help links such as `support.google.com`.
 */
export function extractHttpsActionUrlFromText(text?: string): string | undefined {
  if (!text) return undefined
  const trimmed = text.trim()
  if (trimmed === '') return undefined

  try {
    const parsed = JSON.parse(trimmed) as { error?: { details?: Array<Record<string, unknown>> } }
    const details = parsed?.error?.details
    if (Array.isArray(details)) {
      const metaCandidates: string[] = []
      const linkCandidates: string[] = []
      for (const d of details) {
        const meta = d?.metadata as Record<string, unknown> | undefined
        for (const raw of [meta?.validation_url, meta?.appeal_url, d?.url]) {
          if (typeof raw === 'string') {
            const clean = cleanHttpsCandidate(raw)
            if (clean) metaCandidates.push(clean)
          }
        }
        const links = d?.links
        if (Array.isArray(links)) {
          for (const l of links) {
            const raw = (l as Record<string, unknown> | undefined)?.url
            if (typeof raw === 'string') {
              const clean = cleanHttpsCandidate(raw)
              if (clean) linkCandidates.push(clean)
            }
          }
        }
      }
      const bestMeta = pickPreferredUrl(metaCandidates)
      if (bestMeta && isPreferredActionUrl(bestMeta)) return bestMeta
      const bestLink = pickPreferredUrl(linkCandidates)
      if (bestLink && isPreferredActionUrl(bestLink)) return bestLink
      if (bestMeta) return bestMeta
      if (bestLink) return bestLink
    }
  } catch {
    // Fall through to plain-text URL scanning.
  }

  const matches = trimmed.match(/https:\/\/[^\s)\]>"']+/g) ?? []
  const textCandidates: string[] = []
  for (const m of matches) {
    const clean = cleanHttpsCandidate(m)
    if (clean) textCandidates.push(clean)
  }
  return pickPreferredUrl(textCandidates)
}

/**
 * Bind an empty `&authuser` (or `v3/signin` path) on `accounts.google.com` to the
 * target account's email so multi-account browsers do not fall back to `authuser=0`.
 */
export function bindVerificationAccountHint(rawUrl: string, email?: string): string {
  const cleanEmail = typeof email === 'string' ? email.trim() : ''
  if (!cleanEmail) return rawUrl
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'accounts.google.com') {
      return rawUrl
    }
    const currentAuthUser = parsed.searchParams.get('authuser')
    if (parsed.searchParams.has('authuser')) {
      if (currentAuthUser === '') {
        parsed.searchParams.set('authuser', cleanEmail)
        return parsed.toString()
      }
      return rawUrl
    }
    if (parsed.pathname.startsWith('/v3/signin')) {
      parsed.searchParams.set('authuser', cleanEmail)
      return parsed.toString()
    }
    return rawUrl
  } catch {
    return rawUrl
  }
}

/**
 * Resolve the freshest verification/appeal URL for an account card.
 * Prefers `quotaUnavailable.actionUrl` (updated on every quota sync) over
 * `authError` (which may hold an older or truncated challenge URL).
 */
export function resolveAccountVerificationUrl(acc: {
  email?: string
  authError?: string
  quotaUnavailable?: { actionUrl?: string }
}): string | undefined {
  const fresh = extractHttpsActionUrlFromText(acc.quotaUnavailable?.actionUrl)
  const fallback = extractHttpsActionUrlFromText(acc.authError)
  const raw = fresh ?? fallback
  return raw ? bindVerificationAccountHint(raw, acc.email) : undefined
}
