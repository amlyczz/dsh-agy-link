// Unified mixed credential order across Google OAuth accounts and Gemini API Keys.
// Leaf module importing only ./routing-types.ts so common -> domain -> host/client
// dependencies stay strictly acyclic.
import { extractGeminiKeyId, geminiKeyAccountId, isGatewayAccountId, isGeminiKeyAccountId, LLM_GATEWAY_ACCOUNT_ID } from './routing-types.ts'

export type UnifiedCredentialRef =
  | { kind: 'oauth'; id: string; token: string }
  | { kind: 'gemini_key'; id: string; token: string }
  | { kind: 'gateway'; id: string; token: string }

/** Canonical unified-order token for a Gemini API Key pool entry. */
export function credentialTokenForKey(keyId: string): string {
  return geminiKeyAccountId(keyId)
}

/**
 * Resolve an interleaved ordered list of OAuth accounts and Gemini API Keys.
 * Honors `savedOrder` while pruning deleted entries, deduplicating, and appending
 * newly added OAuth accounts followed by newly added Gemini keys.
 */
export function resolveUnifiedCredentialOrder(
  oauthIds: readonly string[],
  keyIds: readonly string[],
  savedOrder?: readonly string[],
  includeGateway = false,
): UnifiedCredentialRef[] {
  const oauthSet = new Set(oauthIds)
  const keySet = new Set(keyIds)
  const seenTokens = new Set<string>()
  const out: UnifiedCredentialRef[] = []

  for (const rawItem of savedOrder ?? []) {
    const raw = typeof rawItem === 'string' ? rawItem.trim() : ''
    if (raw === '') continue
    if (includeGateway && isGatewayAccountId(raw)) {
      if (!seenTokens.has(LLM_GATEWAY_ACCOUNT_ID)) {
        seenTokens.add(LLM_GATEWAY_ACCOUNT_ID)
        out.push({ kind: 'gateway', id: LLM_GATEWAY_ACCOUNT_ID, token: LLM_GATEWAY_ACCOUNT_ID })
      }
      continue
    }
    if (oauthSet.has(raw)) {
      if (!seenTokens.has(raw)) {
        seenTokens.add(raw)
        out.push({ kind: 'oauth', id: raw, token: raw })
      }
      continue
    }
    const kid = isGeminiKeyAccountId(raw) ? extractGeminiKeyId(raw) : raw
    if (kid && keySet.has(kid)) {
      const token = geminiKeyAccountId(kid)
      if (!seenTokens.has(token)) {
        seenTokens.add(token)
        out.push({ kind: 'gemini_key', id: kid, token })
      }
    }
  }

  if (includeGateway && !seenTokens.has(LLM_GATEWAY_ACCOUNT_ID)) {
    seenTokens.add(LLM_GATEWAY_ACCOUNT_ID)
    out.unshift({ kind: 'gateway', id: LLM_GATEWAY_ACCOUNT_ID, token: LLM_GATEWAY_ACCOUNT_ID })
  }

  for (const id of oauthIds) {
    if (!seenTokens.has(id)) {
      seenTokens.add(id)
      out.push({ kind: 'oauth', id, token: id })
    }
  }

  for (const id of keyIds) {
    const token = geminiKeyAccountId(id)
    if (!seenTokens.has(token)) {
      seenTokens.add(token)
      out.push({ kind: 'gemini_key', id, token })
    }
  }

  return out
}

/** Extract the relative OAuth account id order from a unified token list. */
export function extractOAuthIdsFromUnified(
  tokens: readonly string[],
  oauthIdSet: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const rawItem of tokens) {
    const raw = rawItem.trim()
    if (raw === '' || !oauthIdSet.has(raw) || seen.has(raw)) continue
    seen.add(raw)
    out.push(raw)
  }
  return out
}

/** Extract the relative Gemini API Key id order from a unified token list. */
export function extractKeyIdsFromUnified(
  tokens: readonly string[],
  keyIdSet: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const rawItem of tokens) {
    const raw = rawItem.trim()
    if (raw === '') continue
    const kid = isGeminiKeyAccountId(raw) ? extractGeminiKeyId(raw) : raw
    if (!kid || !keyIdSet.has(kid) || seen.has(kid)) continue
    seen.add(kid)
    out.push(kid)
  }
  return out
}

/** Move one credential token by `delta` positions, returning `null` if out of bounds. */
export function moveUnifiedCredential(
  tokens: readonly string[],
  token: string,
  delta: number,
): string[] | null {
  const idx = tokens.indexOf(token)
  if (idx === -1) return null
  const nextIdx = idx + delta
  if (nextIdx < 0 || nextIdx >= tokens.length || nextIdx === idx) return null
  const next = [...tokens]
  const [moved] = next.splice(idx, 1)
  if (moved === undefined) return null
  next.splice(nextIdx, 0, moved)
  return next
}

/**
 * Replace all slots belonging to `kind` inside a non-empty `savedOrder` with
 * `orderedTokens` while keeping entries of the other kind in place.
 * Returns `null` when `savedOrder` is empty (no custom unified order to sync).
 */
export function syncUnifiedOrderForSubset(
  savedOrder: readonly string[] | undefined,
  kind: 'oauth' | 'gemini_key',
  orderedTokens: readonly string[],
): string[] | null {
  if (!savedOrder || savedOrder.length === 0) return null
  const isTarget = (raw: string): boolean => {
    const t = raw.trim()
    if (t === '' || isGatewayAccountId(t)) return false
    return kind === 'gemini_key' ? isGeminiKeyAccountId(t) : !isGeminiKeyAccountId(t)
  }
  const normalized = orderedTokens.map((t) => (kind === 'gemini_key' ? geminiKeyAccountId(extractGeminiKeyId(t) ?? t) : t.trim())).filter(Boolean)
  let idx = 0
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of savedOrder) {
    const t = raw.trim()
    if (t === '') continue
    if (isTarget(t)) {
      while (idx < normalized.length && seen.has(normalized[idx]!)) idx++
      if (idx < normalized.length) {
        const tok = normalized[idx++]!
        seen.add(tok)
        out.push(tok)
      }
    } else if (!seen.has(t)) {
      seen.add(t)
      out.push(t)
    }
  }
  while (idx < normalized.length) {
    const tok = normalized[idx++]!
    if (!seen.has(tok)) {
      seen.add(tok)
      out.push(tok)
    }
  }
  return out
}
