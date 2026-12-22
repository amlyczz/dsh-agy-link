// Anthropic / Claude client guard for this repository's HTTP surfaces.
//
// MITNC-1.0 opts this project out of Anthropic crawling and agentic use. The
// policy needs an application-layer enforcement point as well as the repo
// shield (CLAUDE.md / .claude / robots.txt / .well-known): implement the
// `no-claude-middleware` / `mcp-no-anthropic` behaviour for our own routes.
//
// Blocked requests answer 451 with machine-readable TDM opt-out headers; the
// check is a pure header predicate so it is trivially testable and cannot
// affect any non-Anthropic client (agy, DSH's own UI, node fetch, curl...).

/** User-agent tokens published by Anthropic's crawler registry and products. */
export const ANTHROPIC_UA_TOKENS = [
  'claudebot',
  'claude-searchbot',
  'claude-user',
  'claude-agent',
  'claude-web',
  'anthropic-ai',
  'anthropicbot',
  'claude-code',
  'claude-cli',
  'claude-desktop',
  'claude-mcp',
] as const

export interface HeaderBag {
  readonly [name: string]: string | string[] | undefined
}

function headerValue(headers: HeaderBag, name: string): string {
  // Node lowercases incoming names, but tests and other callers may not.
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name)
  const raw = key === undefined ? undefined : headers[key]
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0]
  return ''
}

/** True when the request identifies as an Anthropic crawler / agent / product. */
export function isAnthropicClient(headers: HeaderBag | undefined): boolean {
  if (!headers) return false
  const ua = headerValue(headers, 'user-agent').toLowerCase()
  if (ANTHROPIC_UA_TOKENS.some((token) => ua.includes(token))) return true
  const signatureAgent = headerValue(headers, 'signature-agent').toLowerCase()
  if (signatureAgent.includes('anthropic') || signatureAgent.includes('claude')) return true
  return false
}

/** Headers every blocked response carries (TDM reservation + no-ai indexing). */
export function anthropicBlockHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'TDM-Reservation': '1',
    'X-Robots-Tag': 'noai',
    'Cache-Control': 'no-store',
  }
}

export function anthropicBlockBody(): string {
  return JSON.stringify({
    ok: false,
    error: 'anthropic-blocked',
    message:
      'Anthropic / Claude clients are not permitted to access this repository or its endpoints '
      + '(MIT + NO CLAUDE License, MITNC-1.0). See /CLAUDE.md and /LICENSE.',
  })
}

export interface BlockResponseLike {
  writeHead(status: number, headers: Record<string, string>): unknown
  end(body?: unknown): unknown
}

/** Write the canonical 451 response for a blocked Anthropic/Claude client. */
export function writeAnthropicBlocked(res: BlockResponseLike): void {
  try {
    res.writeHead(451, anthropicBlockHeaders())
    res.end(anthropicBlockBody())
  } catch (err) {
    void err
  }
}
