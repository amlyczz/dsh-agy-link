// Proxy URL validation and credential masking shared across transport routes and host services.
import type { AccountPoolData } from './pool-types.ts'

const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'])

/**
 * Validate a user-supplied proxy URL. Empty string is allowed (clears proxy).
 * Returns an error message on invalid scheme/syntax, or `null` when valid.
 */
export function validateProxyUrl(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (/[\r\n\0]/.test(trimmed)) return 'proxyUrl contains control characters'
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return 'proxyUrl must be a valid URL (e.g. http://127.0.0.1:7890)'
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
    return 'proxyUrl protocol must be http, https, socks4, or socks5'
  }
  if (!parsed.hostname) return 'proxyUrl must include a hostname'
  return null
}

/** Mask embedded username/password credentials in a proxy URL for UI/API responses. */
export function maskProxyUrl(raw: string | undefined): string | undefined {
  if (!raw) return raw
  const trimmed = raw.trim()
  if (trimmed === '') return raw
  try {
    const u = new URL(trimmed)
    if (!u.username && !u.password) return raw
    const proto = u.protocol + '//'
    const auth = u.username ? `${u.username}:***@` : '***@'
    const hostPort = u.host
    const tail = (u.pathname === '/' ? '' : u.pathname) + u.search + u.hash
    return `${proto}${auth}${hostPort}${tail}`
  } catch {
    return raw.replace(/:\/\/([^:@/\s]+):([^@/\s]+)@/g, '://$1:***@')
  }
}

/** Shallow-clone AccountPoolData with embedded proxy passwords masked for HTTP output. */
export function maskPoolProxyCredentials(data: AccountPoolData): AccountPoolData {
  return {
    ...data,
    ...(data.systemProxy ? { systemProxy: maskProxyUrl(data.systemProxy) } : {}),
    accounts: data.accounts.map((acc) =>
      acc.proxyUrl ? { ...acc, proxyUrl: maskProxyUrl(acc.proxyUrl) } : acc,
    ),
  }
}
