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

/** Validate an HTTP(S) base URL override (empty clears it). */
export function validateHttpBaseUrl(raw: string | undefined, fieldName = 'baseUrl'): string | null {
  if (raw === undefined) return null
  if (/[\r\n\0]/.test(raw)) return `${fieldName} must not contain control characters`
  const trimmed = raw.trim()
  if (trimmed === '') return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return `${fieldName} must be empty or a valid http(s) URL`
  }
  const proto = parsed.protocol.toLowerCase()
  if ((proto !== 'http:' && proto !== 'https:') || !parsed.hostname) {
    return `${fieldName} must be empty or a valid http(s) URL`
  }
  return null
}

const SENSITIVE_QUERY_KEYS = new Set([
  'key', 'api_key', 'apikey', 'token', 'access_token', 'refresh_token',
  'id_token', 'secret', 'password', 'auth', 'client_secret',
])

/** Mask embedded user:pass credentials and secret query parameters in an HTTP URL. */
export function maskHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return raw
  const trimmed = raw.trim()
  if (trimmed === '') return raw
  try {
    const u = new URL(trimmed)
    const hadAuth = u.username !== '' || u.password !== ''
    let hadSecretParam = false
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
        u.searchParams.set(k, '***')
        hadSecretParam = true
      }
    }
    if (!hadAuth && !hadSecretParam) return raw
    const proto = u.protocol + '//'
    const auth = hadAuth ? (u.username ? `${u.username}:***@` : '***@') : ''
    const path = u.pathname === '/' && !trimmed.includes(`${u.host}/`) ? '' : u.pathname
    return `${proto}${auth}${u.host}${path}${u.search}${u.hash}`
  } catch {
    return raw
      .replace(/:\/\/([^:@/\s]+):([^@/\s]+)@/g, '://$1:***@')
      .replace(/([?&](?:access_token|refresh_token|id_token|token|api_key|apikey|client_secret|secret|password|auth|key)=)[^&\s#]+/gi, '$1***')
  }
}

/** Redact API keys, auth headers, credentials in URLs, and bearer/key env tokens from free text. */
export function redactSecretsInText(text: string): string {
  if (text === '') return text
  return text
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '<api-key-redacted>')
    .replace(/\b((?:proxy-)?authorization|cookie|set-cookie|x-goog-api-key|x-api-key)\s*[:=]\s*[^\r\n,;]+/gi, '$1: <redacted>')
    .replace(/\b(GEMINI_API_KEY|GOOGLE_API_KEY|AGY_LLM_GATEWAY_API_KEY|AGY_LLM_GATEWAY_HEADERS)\s*[:=]\s*[^\r\n\s,;]+/gi, '$1=<redacted>')
    .replace(/([?&](?:access_token|refresh_token|id_token|token|api_key|apikey|client_secret|secret|password|auth|key)=)[^&\s#]+/gi, '$1<redacted>')
    .replace(/:\/\/([^:@/\s]+):([^@/\s]+)@/g, '://$1:***@')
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
