// Unified mixed credential order across Google OAuth accounts, Gemini API Keys,
// and Gemini App accounts. Leaf module importing only ./routing-types.ts and
// ./gemini-app-types.ts so common -> domain -> host/client stay strictly acyclic.
import { extractGeminiAppId, geminiAppAccountId, isGeminiAppAccountId } from './gemini-app-types.ts'
import { extractGeminiKeyId, geminiKeyAccountId, isGeminiKeyAccountId } from './routing-types.ts'

export type UnifiedCredentialRef =
  | { kind: 'oauth'; id: string; token: string }
  | { kind: 'gemini_key'; id: string; token: string }
  | { kind: 'gemini_app'; id: string; token: string }

/** Canonical unified-order token for a Gemini API Key pool entry. */
export function credentialTokenForKey(keyId: string): string {
  return geminiKeyAccountId(keyId)
}

/** Canonical unified-order token for a Gemini App pool entry. */
export function credentialTokenForApp(appId: string): string {
  return geminiAppAccountId(appId)
}

/**
 * Resolve an interleaved ordered list of OAuth accounts, Gemini API Keys, and
 * Gemini App accounts. Honors `savedOrder` while pruning deleted entries,
 * deduplicating, and appending newly added OAuth accounts, Gemini keys, and
 * Gemini App accounts.
 */
export function resolveUnifiedCredentialOrder(
  oauthIds: readonly string[],
  keyIds: readonly string[],
  savedOrder?: readonly string[],
  geminiAppIds: readonly string[] = [],
): UnifiedCredentialRef[] {
  const oauthSet = new Set(oauthIds)
  const keySet = new Set(keyIds)
  const appSet = new Set(geminiAppIds)
  const seenTokens = new Set<string>()
  const out: UnifiedCredentialRef[] = []

  for (const rawItem of savedOrder ?? []) {
    const raw = typeof rawItem === 'string' ? rawItem.trim() : ''
    if (raw === '') continue
    if (oauthSet.has(raw)) {
      if (!seenTokens.has(raw)) {
        seenTokens.add(raw)
        out.push({ kind: 'oauth', id: raw, token: raw })
      }
      continue
    }
    const appId = isGeminiAppAccountId(raw) ? extractGeminiAppId(raw) : undefined
    if (appId && appSet.has(appId)) {
      const token = geminiAppAccountId(appId)
      if (!seenTokens.has(token)) {
        seenTokens.add(token)
        out.push({ kind: 'gemini_app', id: appId, token })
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

  for (const id of geminiAppIds) {
    const token = geminiAppAccountId(id)
    if (token && !seenTokens.has(token)) {
      seenTokens.add(token)
      out.push({ kind: 'gemini_app', id, token })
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

/** Extract the relative Gemini App account id order from a unified token list. */
export function extractAppIdsFromUnified(
  tokens: readonly string[],
  appIdSet: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const rawItem of tokens) {
    const raw = rawItem.trim()
    if (raw === '') continue
    const aid = isGeminiAppAccountId(raw) ? extractGeminiAppId(raw) : undefined
    if (!aid || !appIdSet.has(aid) || seen.has(aid)) continue
    seen.add(aid)
    out.push(aid)
  }
  return out
}

/**
 * Replace all slots belonging to `kind` inside a non-empty `savedOrder` with
 * `orderedTokens` while keeping entries of other kinds in place.
 * Returns `null` when `savedOrder` is empty (no custom unified order to sync).
 */
export function syncUnifiedOrderForSubset(
  savedOrder: readonly string[] | undefined,
  kind: 'oauth' | 'gemini_key' | 'gemini_app',
  orderedTokens: readonly string[],
): string[] | null {
  if (!savedOrder || savedOrder.length === 0) return null
  const isTarget = (raw: string): boolean => {
    const t = raw.trim()
    if (t === '') return false
    if (kind === 'gemini_key') return isGeminiKeyAccountId(t)
    if (kind === 'gemini_app') return isGeminiAppAccountId(t)
    return !isGeminiKeyAccountId(t) && !isGeminiAppAccountId(t)
  }
  const normalized = orderedTokens
    .map((t) => {
      if (kind === 'gemini_key') return geminiKeyAccountId(extractGeminiKeyId(t) ?? t)
      if (kind === 'gemini_app') return geminiAppAccountId(extractGeminiAppId(t) ?? t)
      return t.trim()
    })
    .filter(Boolean)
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
