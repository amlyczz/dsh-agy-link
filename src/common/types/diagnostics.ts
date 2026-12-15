// Text sniffing shared by the runner tail, parser output and the result
// envelope: auth banners, eligibility refusals, rate-limit / capacity signals
// and reset-duration parsing.
//
// The Google account refusals (TOS / VALIDATION_REQUIRED) are recognised by the
// shared patterns in `common/upstream-refusal.ts`; this module only adds the
// policy that is specific to raw CLI text (the billing exclusion below).
import { isTosRefusalText, isValidationRequiredText } from '../upstream-refusal.ts'

// Auth-failure sniffing shared by the runner tail, parser output and the
// result envelope (observed on agy 1.1.13: an authentication-required
// banner plus result.error text). Lines attributed to third-party MCP
// servers are stripped first so a misconfigured MCP plugin never flags the
// user's Google account as signed out.
export function looksLikeAuthFailure(text: string): boolean {
  if (!text) return false
  const nonMcpLines = text
    .split(/\r?\n/)
    .filter((line) => !/\bmcp\b.*(?:authentication (?:required|failed)|not signed in|please sign in)/i.test(line))
    .join('\n')
  return /authentication required|authentication failed|please sign in|not signed in|timed out waiting for authentication/i.test(
    nonMcpLines,
  )
}

/** Terminal Google account suspension (TOS_VIOLATION). Must NEVER auto-rotate across sibling accounts or misfire on billing/prepaid 403s. */
export function looksLikeTosViolation(text?: string): boolean {
  if (!text) return false
  if (isTosRefusalText(text)) return true
  if (looksLikePrepaidBalanceEmpty(text) || looksLikeAiCreditsLow(text) || /\b(?:billing|payment|prepaid|credits?)\b/i.test(text)) {
    return false
  }
  return /This service has been disabled in this account/i.test(text)
}

/**
 * Temporary Google account challenge (VALIDATION_REQUIRED) — recoverable via verification URL.
 * Same phrase set as the pool flag (`isValidationRequiredAuthError`), by design.
 */
export function looksLikeValidationRequired(text?: string): boolean {
  return isValidationRequiredText(text)
}

/**
 * Headless print-mode permission refusal (issue #121): agy refuses interactive
 * tool approval prompts when running under `-p` without `--dangerously-skip-permissions`.
 */
export function looksLikeHeadlessPermissionDenial(text?: string): boolean {
  if (!text) return false
  return /(?:approval|confirmation|review)\s+required\s+in\s+(?:non-interactive|print|headless)|cannot\s+(?:prompt|request)\s+(?:for\s+)?(?:permission|approval|review)\s+in\s+(?:print|non-interactive)|tool\s+execution\s+denied:\s*approval\s+required|headless mode cannot prompt for|a tool required [^\n]*permission that headless mode cannot prompt for|no output produced [—-]+ a tool required/i.test(
    text,
  )
}

export const HEADLESS_PERMISSION_ERROR_HINT =
  'Antigravity refused an interactive permission prompt in headless print mode. Set permissionMode to "skip" (or run `/agy mode skip`) so unattended tool runs can proceed.'

/**
 * Google-side account/region eligibility refusals (issue #32). agy exits 1
 * with "Eligibility check failed: … not currently available in your
 * location" — not an auth bug and not something the bridge can retry past.
 */
export function looksLikeEligibilityFailure(text: string): boolean {
  return /eligibility check failed|not eligible for antigravity|not currently available in your (?:location|country|region)|not available in your (?:location|country|region)|user location is not supported|location is not supported for the api|not supported in your (?:location|country|region)/i.test(
    text,
  )
}

/** One-line guidance for an eligibility refusal (shown in the turn error). */
export const ELIGIBILITY_ERROR_HINT =
  'Google Antigravity is not eligible for this account/region. Use an account and network location where Antigravity is available (see https://antigravity.google).'

// Google OAuth consent URL pattern; trailing punctuation is trimmed.
export function extractAuthUrl(text: string): string | undefined {
  const m = text.match(/https:\/\/accounts\.google\.com\/\S+/)
  if (!m) return undefined
  return m[0].replace(/[)\]>.,;\x27\x22]+$/, '')
}

/** Account has run out of Antigravity AI credits (`Your AI credits balance is too low`). */
export function looksLikeAiCreditsLow(text?: string): boolean {
  if (!text) return false
  return /ai credits balance is too low|insufficient ai credits|out of ai credits|ai credits? (?:exhausted|depleted)/i.test(text)
}

/** Account/project prepaid quota/billing balance exhausted (agy 1.5.22+ non-ban billing 403/402). */
export function looksLikePrepaidBalanceEmpty(text?: string): boolean {
  if (!text) return false
  return /prepaid (?:balance|credits?) (?:is )?(?:empty|exhausted|depleted|zero|0\b)|insufficient prepaid|no prepaid balance|quota balance (?:is )?(?:zero|empty)|billing account (?:is )?(?:suspended|inactive|disabled)|payment required/i.test(
    text,
  )
}

/**
 * A quota refusal scoped to ONE model, not the whole account pool.
 *
 * Live signature (agy 1.5.15, image model):
 *   `ResourceExhausted, HTTP 429: You have exhausted your capacity on this
 *    model. Your quota will reset after 4h32m32s.`
 *
 * `looksLikeHardRateLimit` matches "exhausted your capacity", and the caller
 * used to cool the whole `google` FAMILY for 4.5 hours even though the family
 * aggregate still had ~20% and every text model was healthy. A model-scoped
 * refusal must never remove an account from rotation for other models.
 */
export function looksLikeModelScopedCapacity(text?: string): boolean {
  if (!text) return false
  return /\b(?:on|for) this model\b|this model(?:'s)?\s+(?:quota|capacity|limit)|model[-\s]specific\s+(?:quota|capacity|limit)/i.test(
    text,
  )
}

/** Models whose quota is not the text family's pool (`generate_image` etc.). */
export function isModelScopedQuotaTool(toolName: string): boolean {
  return toolName === 'generate_image'
}

/** Image-generation model ids carry their own per-model quota. */
export function isImageModelId(model?: string): boolean {
  return Boolean(model && /image/i.test(model))
}

/**
 * One predicate for "this refusal is about ONE model, not the account's family":
 * either the prose says so, or the error names an image model. Families must
 * never be cooled from this.
 */
export function isModelScopedQuotaFailure(text?: string): boolean {
  if (!text) return false
  if (looksLikeModelScopedCapacity(text)) return true
  return isImageModelId(extractQuotaErrorModel(text))
}

/**
 * HARD, server-issued rate-limit signatures — the ONLY patterns allowed to
 * put an account into cooldown. Deliberately narrow: bare `429` or
 * `rate limit` matched incidental substrings in the wild (hash/UUID
 * fragments, model prose mentioning quotas, unrelated tool/permission
 * errors quoting such words) and produced ghost cooldowns that froze
 * healthy accounts out of rotation.
 */
export function looksLikeHardRateLimit(text?: string): boolean {
  if (!text) return false
  if (looksLikeAiCreditsLow(text)) return true
  return /RESOURCE_EXHAUSTED|\bQUOTA_EXHAUSTED\b|"?code"?\s*[:=]\s*429\b|\(code 429\)|\bError code:\s*429\b|"?status"?\s*[:=]\s*429\b|HTTP(?:\/[\d.]+)?[ :]?429\b|too many requests|individual quota reached|quota (?:exceeded|reached|exhausted|limit)|insufficient(?:_user)?_quota|quota_not_enough|concurrency\/rpm cap reached|\brpm cap reached\b|rate[ -]?limit(?:ed)? (?:exceeded|reached|hit)?|exceeded (?:your |the )?(?:current )?quota|has been exhausted|exhausted your (?:quota|capacity)|out of quota|check quota|insufficient quota|usage limit reached|budget exceeded|额度不足|余额不足|额度已用尽/i.test(
    text,
  )
}

/** Invalid or expired Gemini Developer API Key signature (`GEMINI_API_KEY`). */
export function looksLikeInvalidGeminiApiKey(text?: string): boolean {
  if (!text) return false
  return /\bAPI_KEY_INVALID\b|api key not valid|invalid api key|api key expired|api_key_invalid|invalid_api_key/i.test(text)
}

/** Missing, invalid, or rejected API key / auth header from an LLM Gateway (`AGY_LLM_GATEWAY_*`). */
export function looksLikeGatewayAuthError(text?: string): boolean {
  if (!text) return false
  return looksLikeInvalidGeminiApiKey(text)
    || /missing authorization header|please provide your api key|incorrect api key|invalid (?:or inactive )?api key|api key (?:is )?(?:invalid|expired|revoked|disabled|inactive)|authentication failed|invalid (?:access )?token|\(code 401\)|\bError code:\s*401\b|HTTP(?:\/[\d.]+)?[ :]?401\b|\bunauthorized\b/i.test(text)
}

/**
 * Failures that belong to the ACCOUNT (spent quota, refused region, broken
 * transport, capacity refusal, signed-out login) rather than to the request.
 * The retry policy retries these and the adapter rotates the sticky pointer,
 * so the retry is served by a different account instead of interrupting the
 * user's turn. Deterministic request-level failures (AGY_ERROR, a bare
 * PROCESS_EXIT from a crash) are deliberately excluded: re-running those
 * merely repeats the same work on another account.
 */
export function isAccountScopedFailure(code: string | undefined): boolean {
  return code === 'RATE_LIMIT' || code === 'QUOTA' || code === 'ELIGIBILITY' || code === 'NETWORK' || code === 'OVERLOADED' || code === 'AUTH'
}

/**
 * Capacity exhaustion / server-side pressure signals (model overloaded / 503 / 529 / high traffic).
 * Distinct from account-level quota exhaustion (429): Google's backend capacity is shared across
 * accounts, so rotating accounts on a server capacity refusal burns every healthy account's turn
 * for nothing. The scheduler should STAY on the current account with backoff retry rather than rotating.
 */
export function looksLikeCapacityExhaustion(text?: string): boolean {
  if (!text) return false
  return /model (?:is )?overloaded|experiencing high traffic|is overloaded|capacity (?:exhausted|unavailable)|temporarily (?:overloaded|unavailable)|server (?:is )?busy|overloaded and unable to|503\s+Service\s+Unavailable|UNAVAILABLE\s*\(code 503\)|service is currently unavailable|529\s+Overloaded/i.test(text)
}

/**
 * Soft heuristic adds capacity signals (model overloaded / high traffic).
 * Shapes the user-facing error message only — NEVER cools an account down.
 */
export function looksLikeRateLimit(text?: string): boolean {
  if (!text) return false
  return looksLikeHardRateLimit(text) || looksLikeCapacityExhaustion(text)
}

/**
 * Parse reset duration in milliseconds from rate-limit / quota-exhausted error strings.
 * Supports compact formats ("Resets in 21m25s", "reset after 4h58m46s",
 * `"quotaResetDelay": "4h58m46.438s"`), verbose formats ("Resets in 15 minutes",
 * "retry after 30 seconds"), and ISO timestamps.
 */
export function parseResetDurationMs(text?: string): number | undefined {
  if (!text) return undefined

  // 1. Compact: "Resets in 2h26m6s", "reset after 4h58m46s", "quotaResetDelay": "4h58m46.438s"
  const compactMatch = text.match(
    /(?:resets?\s+(?:in|after)|"(?:quotaResetDelay|retryDelay)"\s*:\s*")\s*((?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+(?:\.\d+)?)\s*s)?)/i,
  )
  if (compactMatch && (compactMatch[2] || compactMatch[3] || compactMatch[4])) {
    const hours = parseInt(compactMatch[2] || '0', 10)
    const minutes = parseInt(compactMatch[3] || '0', 10)
    const seconds = parseFloat(compactMatch[4] || '0')
    const totalMs = Math.round((hours * 3600 + minutes * 60 + seconds) * 1000)
    if (Number.isFinite(totalMs) && totalMs > 0) return totalMs
  }

  // 2. Word-based: "Resets in 15 minutes", "resets in 2 hours", "retry after 30 seconds"
  const wordMatch = text.match(/(?:resets?|retry)\s+(?:in|after)\s+(\d+)\s*(hour|hr|minute|min|second|sec)s?/i)
  if (wordMatch) {
    const num = parseInt(wordMatch[1]!, 10)
    const unit = wordMatch[2]!.toLowerCase()
    if (unit.startsWith('h')) return num * 3600 * 1000
    if (unit.startsWith('m')) return num * 60 * 1000
    if (unit.startsWith('s')) return num * 1000
  }

  // 3. ISO timestamp or future date string
  const isoMatch = text.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/)
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[0])
    if (!Number.isNaN(parsed) && parsed > Date.now()) {
      return parsed - Date.now()
    }
  }

  return undefined
}

const TRANSIENT_BURST_CAP_MS = 30_000

/**
 * True when a 429 error represents a short transient per-minute/per-second QPS burst
 * (`reason: RATE_LIMIT_EXCEEDED` with reset <= 30s) rather than window quota exhaustion.
 * Must NOT trigger long account cooldown or kill a running parent conversation.
 */
export function isTransientBurstRateLimit(text?: string): boolean {
  if (!text) return false
  if (!/\bRATE_LIMIT_EXCEEDED\b/i.test(text)) return false
  if (/\bQUOTA_EXHAUSTED\b|individual quota reached/i.test(text)) return false
  const resetMs = parseResetDurationMs(text)
  return resetMs !== undefined && resetMs > 0 && resetMs <= TRANSIENT_BURST_CAP_MS
}

/** Extract Google RPC error metadata model slug (e.g. "gemini-3.1-flash-image"), if present. */
export function extractQuotaErrorModel(text?: string): string | undefined {
  if (!text) return undefined
  const m = text.match(/"model"\s*:\s*"([A-Za-z0-9._:/-]+)"/i)
  return m?.[1]
}

/**
 * True when Antigravity explicitly states that the third-party model pool
 * (Claude / OpenAI) hit its quota and suggests switching to Gemini models.
 * Such errors omit a `"model"` field and must never cool down `google` / `argon`.
 */
export function isThirdPartyQuotaError(text?: string): boolean {
  return Boolean(text && /\bthird[- ]party\s+quota\b|switch to gemini models/i.test(text))
}

/**
 * Standalone `⚠ ...` error banner that `agy` itself injects into assistant
 * text and closes normally (`end_turn` / `status: DONE`) when an internal LLM
 * call hits hard quota or AI-credits exhaustion. Requiring the `⚠` prefix on
 * its own line prevents normal model prose mentioning "rate limit" or "quota"
 * from ever triggering a false cooldown or account rotation.
 */
export function isAgyQuotaBannerLine(line: string): boolean {
  const trimmed = line.trim()
  if (!/^⚠\uFE0F?\s+/.test(trimmed)) return false
  const body = trimmed.replace(/^⚠\uFE0F?\s+/, '')
  return looksLikeHardRateLimit(body) && !isTransientBurstRateLimit(body)
}

/**
 * Extract a trailing standalone `⚠ <hard quota>` banner from assistant text.
 * Checking only the last non-empty line avoids false positives when prose
 * quotes a warning earlier in a legitimate response.
 */
export function extractAgyQuotaBanner(text?: string): string | undefined {
  if (!text) return undefined
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (lines.length === 0) return undefined
  const last = lines[lines.length - 1]!
  return isAgyQuotaBannerLine(last) ? last : undefined
}

/**
 * True when a result envelope carries a hard quota refusal (meaning the
 * attempt must rotate accounts rather than soft-finish on any partial text).
 * Includes `ok: true` envelopes whose trailing text is agy's own `⚠` quota banner.
 */
export function isHardQuotaResultError(ok: boolean, error?: string, response?: string): boolean {
  if (ok) return Boolean(extractAgyQuotaBanner(response))
  if (error && error.trim() !== '') {
    return looksLikeHardRateLimit(error) && !isTransientBurstRateLimit(error)
  }
  return Boolean(response && looksLikeHardRateLimit(response) && !isTransientBurstRateLimit(response))
}

const AGY_INFRA_BANNER =
  /(failed to construct (?:the )?executor|plan model not specified|failed to fetch user info|proxyconnect)/i
const AGY_TRANSIENT_INFRA_BANNER = /(failed to fetch user info|proxyconnect)/i
const AGY_TRANSIENT_BANNER =
  /^⚠\uFE0F?\s*(?:(?:UNAUTHENTICATED\s*\(code 401\)|INTERNAL\s*\(code 500\)|UNAVAILABLE\s*\(code 503\)|DEADLINE_EXCEEDED\s*\(code 504\)|NOT_FOUND\s*\(code 404\))|There was a network issue connecting to the server|Our servers are experiencing high traffic|Model produced invalid output|agent executor error:\s*expected (?:pending )?tool step at index \d+)/i
const AGY_POLICY_BANNER =
  /^⚠\uFE0F?\s*(?:You do not have a valid license of this product|Invalid(?: or inactive)? API key|Incorrect API key|API key (?:is )?(?:invalid|expired|revoked|disabled|inactive)|Missing authorization header|Authentication failed)/i

const AGY_BANNER_CONTINUATION_RE =
  /(?:try again|unavailable|timeout|timed out|proxyconnect|invalid|error|credentials|administrator|license|code \d+|#\d+)/i

function isAgyBannerTwoLineContinuation(firstLine: string, secondLine: string): boolean {
  return !/[.!?。]$/.test(firstLine.trim()) || AGY_BANNER_CONTINUATION_RE.test(secondLine)
}

/** Recognise agy's own 1-2 line infrastructure, policy, or transient upstream banners sent as end_turn text. */
export function isAgyFailureBanner(text: string): boolean {
  const body = text.trim()
  if (body === '') return false
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (lines.length === 0 || lines.length > 2) return false
  if (lines.length === 2 && !isAgyBannerTwoLineContinuation(lines[0]!, lines[1]!)) return false
  return AGY_INFRA_BANNER.test(body) || AGY_TRANSIENT_BANNER.test(body) || AGY_POLICY_BANNER.test(body)
}

/**
 * True when text (or its trailing standalone `⚠` banner) is a transient
 * upstream / transport / model-glitch banner where a bounded retry can succeed.
 */
export function isTransientUpstreamBanner(text?: string): boolean {
  const banner = extractAgyFailureBanner(text)
  if (banner === undefined) return false
  return AGY_TRANSIENT_BANNER.test(banner) || AGY_TRANSIENT_INFRA_BANNER.test(banner)
}

/**
 * Extract a trailing standalone agy failure banner from assistant text or
 * result envelope text without false-positives on multi-line prose.
 */
export function extractAgyFailureBanner(text?: string): string | undefined {
  if (!text) return undefined
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (lines.length === 0) return undefined
  if (lines.length <= 2) {
    const joined = lines.join('\n')
    if (isAgyFailureBanner(joined)) return joined
  }
  const last = lines[lines.length - 1]!
  if (/^⚠\uFE0F?\s+/.test(last) && isAgyFailureBanner(last)) return last
  if (lines.length >= 2) {
    const prev = lines[lines.length - 2]!
    if (/^⚠\uFE0F?\s+/.test(prev) && isAgyFailureBanner(`${prev}\n${last}`)) {
      return `${prev}\n${last}`
    }
  }
  return undefined
}

/**
 * The trailing banner after one more text chunk, or null when the chunk is not
 * banner text. A chunk starts a banner when it is one by itself; it CONTINUES a
 * pending one when the two together are still a single banner — at most two
 * lines, status glyph first — so a banner agy streams in pieces never has its
 * tail mistaken for a reply.
 */
export function failureBannerAfter(previous: string | null, chunk: string): string | null {
  const text = chunk.trim()
  if (isAgyFailureBanner(text)) return text
  if (previous !== null && isAgyFailureBanner(`${previous}\n${text}`)) return `${previous}\n${text}`
  return null
}

/**
 * Whether the stream currently ENDS on a failure banner. Any event that is not
 * banner text clears it, so only a banner left dangling at the very end counts:
 * a real reply that merely quotes one earlier in the turn is untouched.
 */
export class TrailingBannerTracker {
  private banner: string | null = null
  private fragmentAcc = ''
  /** Record one event; true when it is (a continuation of) the trailing banner. */
  note(ev: { kind: string; stepKind?: string; text?: string; fragment?: boolean }): boolean {
    if (ev.kind === 'step' && ev.stepKind === 'text') {
      const chunk = ev.text ?? ''
      if (ev.fragment === true) {
        this.fragmentAcc += chunk
        const extracted = extractAgyFailureBanner(this.fragmentAcc)
        if (extracted !== undefined) {
          this.banner = extracted
          return true
        }
        const next = failureBannerAfter(this.banner, chunk)
        if (next !== null) {
          this.banner = next
          return true
        }
        this.banner = null
        return false
      }
      this.fragmentAcc = ''
      const next = failureBannerAfter(this.banner, chunk)
      if (next !== null) {
        this.banner = next
        return true
      }
    }
    if (ev.kind !== 'init') {
      this.banner = null
      this.fragmentAcc = ''
    }
    return false
  }
  /** The banner the stream ends on, or null. */
  get current(): string | null {
    return this.banner
  }
  reset(): void {
    this.banner = null
    this.fragmentAcc = ''
  }
}

/**
 * True when a result envelope represents a non-consumable account/policy
 * failure even when partial response text was already buffered or agy closed
 * the turn normally after emitting a `⚠` quota or upstream failure banner.
 */
export function isNonConsumableResultError(ok: boolean, error?: string, response?: string): boolean {
  if (isHardQuotaResultError(ok, error, response)) return true
  if (extractAgyFailureBanner(response) !== undefined) return true
  if (ok) return false
  if (error && isAgyFailureBanner(error)) return true
  if (looksLikeTosViolation(error) || looksLikeTosViolation(response)) return true
  if (looksLikeValidationRequired(error) || looksLikeValidationRequired(response)) return true
  if (error && (looksLikeEligibilityFailure(error) || looksLikeAuthFailure(error))) return true
  return false
}
