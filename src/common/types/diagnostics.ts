import { looksLikeNetworkError, looksLikeOAuthCredentialError, looksLikeProxyAuthFailure, stripMcpAuthLines } from './failures.ts'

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
  return /authentication required|authentication failed|please sign in|not signed in|timed out waiting for authentication/i.test(
    stripMcpAuthLines(text),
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
  return text !== undefined && isValidationRequiredText(stripMcpAuthLines(text))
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
  return /RESOURCE_EXHAUSTED|\bQUOTA_EXHAUSTED\b|"?code"?\s*[:=]\s*429\b|"?status"?\s*[:=]\s*429\b|HTTP(?:\/[\d.]+)?[ :]?429\b|too many requests|individual quota reached|quota (?:exceeded|reached|exhausted|limit)|rate[ -]?limit(?:ed)? (?:exceeded|reached|hit)?|exceeded (?:your |the )?quota|has been exhausted|exhausted your (?:quota|capacity)|out of quota|check quota|insufficient quota|usage limit reached/i.test(
    text,
  )
}

/** Invalid or expired Gemini Developer API Key signature (`GEMINI_API_KEY`). */
export function looksLikeInvalidGeminiApiKey(text?: string): boolean {
  if (!text) return false
  return /\bAPI_KEY_INVALID\b|api key not valid|invalid api key|api key expired|api_key_invalid|invalid_api_key/i.test(text)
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
  return /model (?:is )?overloaded|experiencing high traffic|is overloaded|capacity (?:exhausted|unavailable)|temporarily (?:overloaded|unavailable)|server (?:is )?busy|overloaded and unable to|(?:503\s+)?service unavailable|UNAVAILABLE\s*\(code 503\)|service is currently unavailable|529\s+Overloaded/i.test(text)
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
  return classifyAgyTerminalBanner(trimmed) === 'quota' && !isTransientBurstRateLimit(body)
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
  if (isAgyQuotaBannerLine(last)) return last
  const banner = extractAgyFailureBanner(text)
  return banner && classifyAgyTerminalBanner(banner) === 'quota' && !isTransientBurstRateLimit(banner) ? banner : undefined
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

const WARNING_PREFIX = /^⚠\uFE0F?[ \t]*/
const MAX_BANNER_LINES = 4
const EXECUTOR_ERROR = /^agent executor error:\s*/i
const LEGACY_RPC_STATUS = /^(?:UNAUTHENTICATED\s*\(code 401\)|NOT_FOUND\s*\(code 404\))/i
const LEGACY_TRANSIENT = /^(?:There was a network issue connecting to the server|Our servers are experiencing high traffic(?: right now)?|Model produced invalid output|failed to fetch user info)(?=$|[.!,:;])/i
const INFRA_FAILURE = /^(?:failed to construct (?:the )?executor|plan model not specified)\b/i
const LICENSE_FAILURE = /^(?:You do not have a valid license of this product)|\b(?:invalid|expired|missing) license\b|\blicense (?:is )?(?:invalid|expired|required)\b/i
const EXECUTOR_AUTH = /\b(?:401 Unauthorized|UNAUTHENTICATED|unauthorized|token (?:has |is )?expired|invalid credentials)\b/i
const REQUEST_ERROR = /\b(?:(?:fatal )?schema (?:error|mismatch|violation)|invalid[_ -](?:argument|request|parameter|format|schema|tool call)|bad request|malformed|validation error|failed[_ ]precondition|unparseable|unsupported)\b/i
const STEP_MISMATCH = /^expected (?:pending )?tool step at index \d+/i
const HTTP_STATUS = /(?:\bHTTP(?:\/\d+(?:\.\d+)?(?=\s|[:=]))?(?:\s+error)?\s*[:=]?\s*|\b(?:code|status)"?\s*[:=]?\s*)([1-5]\d{2})\b/gi
const RPC_STATUS = /^(?:(?:code\s*=\s*)?(?:UNAVAILABLE|INTERNAL(?: error)?|DEADLINE_EXCEEDED|ABORTED|RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED)\b)/i
const UPSTREAM_STATUS = /\b(?:UNAVAILABLE|code\s*=\s*internal|internal\s+(?:error|server)|DEADLINE_EXCEEDED|ABORTED|50[0234]|service unavailable|bad gateway|gateway time-?out)\b/i
const TRANSPORT_HEAD = /^(?:broken pipe|connection (?:reset(?: by peer)?|refused|timed out)|(?:unexpected )?EOF|TLS(?=:)|TLS (?:handshake(?: timeout| failure| failed)?|alert)|i\/o timeout|context deadline exceeded|no such host|network (?:is unreachable|error)|proxyconnect(?: tcp)?|E(?:CONNRESET|CONNREFUSED|PIPE|TIMEDOUT|AI_AGAIN)|socket hang up|http\/?2(?::\s*client connection lost|\s+stream error)|stream error|(?:dial|read|write) tcp|remote error:\s*tls|GOAWAY|REFUSED_STREAM|(?:the )?(?:service|server) is (?:currently |temporarily )?unavailable|service unavailable|bad gateway|gateway time-?out)\b/i
const DIAGNOSTIC_PREFIX = /^(?:(?:(?:upstream|network|transport|proxy|rpc|http)(?: (?:error|failure|request failed))?|error|request failed|fetch failed|net\/http):\s*|(?:Post|Get)\s+(?:"https?:\/\/[^"]+"|https?:\/\/\S+?):\s*)+/i
const DIAGNOSTIC_SUFFIX = /^(?:[.!?]?$|[:;(),\-—/=\[]|\d|https?:\/\/|[\w.-]+:\d|(?:desc|code|status|message)\s*[:=])/i
const DIAGNOSTIC_CONTINUATION = /^(?:try again\b|(?:currently|temporarily) unavailable\b|(?:code|status)\s*[:=(]?\s*\d|caused by:|desc\s*=|last error\b|#\d+)/i

function hasHttpStatus(text: string, code: number): boolean {
  return [...text.matchAll(HTTP_STATUS)].some(match => Number(match[1]) === code)
}

function executorHasStatus(text: string, code: number): boolean {
  return Number(/^\d{3}\b/.exec(text)?.[0]) === code || hasHttpStatus(text, code)
}

function isDiagnosticTransport(text: string): boolean {
  const detail = text.replace(DIAGNOSTIC_PREFIX, '')
  const head = TRANSPORT_HEAD.exec(detail) ?? RPC_STATUS.exec(detail) ??
    /^(?:Proxy Authentication Required|407 Proxy Authentication Required|(?:HTTP(?: error)?|code|status)\s*[:=]?\s*407)\b/i.exec(detail)
  if (head && DIAGNOSTIC_SUFFIX.test(detail.slice(head[0].length).trimStart())) return true
  const http = [...detail.matchAll(HTTP_STATUS)][0]
  const status = http?.index === 0 ? http[0] : /^50[0234]\b/.exec(detail)?.[0]
  if (!status || !/50[0234]$/.test(status)) return false
  const reason = detail.slice(status.length).trimStart().replace(/^(?:internal server error|bad gateway|service unavailable|gateway time-?out)\b[ \t]*/i, '')
  return DIAGNOSTIC_SUFFIX.test(reason)
}

function executorAuthDetail(detail: string): boolean {
  return looksLikeOAuthCredentialError(detail) || executorHasStatus(detail, 401) ||
    EXECUTOR_AUTH.test(detail) || looksLikeInvalidGeminiApiKey(detail) || looksLikeAuthFailure(detail)
}

export function isAuthEgressFailure(text: string): boolean {
  const evidence = stripMcpAuthLines(text)
  if (looksLikeProxyAuthFailure(evidence)) return true
  if (!looksLikeNetworkError(evidence)) return false
  return evidence.split(/\r?\n/).some(line => {
    const body = line.trim().replace(WARNING_PREFIX, '')
    return EXECUTOR_ERROR.test(body) && executorAuthDetail(body.replace(EXECUTOR_ERROR, ''))
  })
}

/** Positive key evidence, applied only after a failed Gemini API-key attempt. */
export function isGeminiKeyAuthFailure(text: string): boolean {
  const evidence = stripMcpAuthLines(text)
  if (looksLikeNetworkError(evidence) || looksLikeOAuthCredentialError(evidence)) return false
  return evidence.split(/\r?\n/).some(line => {
    const body = line.trim().replace(WARNING_PREFIX, '')
    return looksLikeInvalidGeminiApiKey(body) ||
      (EXECUTOR_ERROR.test(body) && executorHasStatus(body.replace(EXECUTOR_ERROR, ''), 401))
  })
}

const TERMINAL_BANNER_RANK = { policy: 3, auth: 2, quota: 1 } as const

/** Account policy wins over authentication, which wins over quota. */
export function classifyAgyTerminalBanner(text: string): keyof typeof TERMINAL_BANNER_RANK | undefined {
  const trimmed = text.trim()
  if (!WARNING_PREFIX.test(trimmed)) return undefined
  const body = trimmed.replace(WARNING_PREFIX, '').replace(/\s+/g, ' ')
  const executor = EXECUTOR_ERROR.test(body)
  const detail = executor ? body.replace(EXECUTOR_ERROR, '') : body
  if (LICENSE_FAILURE.test(body) && (executor || /^You do not have a valid license of this product/i.test(body))) return 'policy'
  // Outside the executor wrapper, require the account status at the head.
  const policy = executor ? body : body.split(/[:;\s]/, 1)[0]
  if (looksLikeTosViolation(policy) || looksLikeValidationRequired(policy)) return 'policy'
  const authDetail = stripMcpAuthLines(trimmed).replace(WARNING_PREFIX, '').replace(EXECUTOR_ERROR, '')
  if (executor && executorAuthDetail(authDetail) && !looksLikeNetworkError(authDetail)) return 'auth'
  if (looksLikeHardRateLimit(body) || (executor && executorHasStatus(detail, 429))) return 'quota'
  return undefined
}

export function isDeterministicRequestBanner(banner: string): boolean {
  const text = banner.trim()
  if (!WARNING_PREFIX.test(text)) return false
  const body = text.replace(WARNING_PREFIX, '').replace(/\s+/g, ' ')
  const detail = body.replace(DIAGNOSTIC_PREFIX, '')
  if (!EXECUTOR_ERROR.test(detail) && !INFRA_FAILURE.test(detail)) return false
  return REQUEST_ERROR.test(detail) || executorHasStatus(detail.replace(EXECUTOR_ERROR, ''), 400)
}

/** Select one warning across the stream and result, retaining source order for ties. */
export function selectAgyFailureBanner(candidates: readonly (string | null | undefined)[]): string | undefined {
  let selected: string | undefined
  let highest = -2
  for (const banner of candidates) {
    if (!banner) continue
    const terminal = classifyAgyTerminalBanner(banner)
    const rank = terminal ? TERMINAL_BANNER_RANK[terminal] : isDeterministicRequestBanner(banner) ? 0 : -1
    if (rank <= highest) continue
    selected = banner
    highest = rank
  }
  return selected
}

/** Whether this warning still has the shape of a single diagnostic block. */
export function isPotentialAgyFailureBanner(text: string): boolean {
  const lines = text.trim().split(/\r?\n/)
  if (lines.length > MAX_BANNER_LINES || !WARNING_PREFIX.test(lines[0]!)) return false
  const first = lines[0]!.replace(WARNING_PREFIX, '').trim()
  const structured = EXECUTOR_ERROR.test(first) || INFRA_FAILURE.test(first) || LEGACY_RPC_STATUS.test(first) ||
    (first.endsWith(':') && (LEGACY_TRANSIENT.test(first) || isDiagnosticTransport(first) ||
      classifyAgyTerminalBanner(lines[0]!) !== undefined))
  return lines.slice(1).every((line) => {
    const next = line.trim()
    if (next === '' || /^(?:⚠|[>`~#|]|[-*+]\s|\d+[.)]\s|!?\[)/.test(next)) return false
    return structured || DIAGNOSTIC_CONTINUATION.test(next) || isDiagnosticTransport(next)
  })
}

/** A whole standalone AGY warning block, distinct from assistant prose. */
export function isAgyFailureBanner(text: string): boolean {
  if (!isPotentialAgyFailureBanner(text)) return false
  const head = text.trim().split(/\r?\n/, 1)[0]!.replace(WARNING_PREFIX, '').trim()
  const body = text.trim().replace(WARNING_PREFIX, '').replace(/\s+/g, ' ').trim()
  return EXECUTOR_ERROR.test(body) || LEGACY_RPC_STATUS.test(head) || LEGACY_TRANSIENT.test(head) || INFRA_FAILURE.test(body) ||
    isDiagnosticTransport(head) || classifyAgyTerminalBanner(text) !== undefined
}

/**
 * Retry confirmed upstream failures, including the server's RPC ABORTED status.
 * Local prompt cancellation is carried by ACP separately and never retried here.
 */
export function isTransientUpstreamBanner(text?: string): boolean {
  const banner = extractAgyFailureBanner(text)
  if (banner === undefined || classifyAgyTerminalBanner(banner) !== undefined || isDeterministicRequestBanner(banner)) return false
  const body = banner.replace(WARNING_PREFIX, '').replace(/\s+/g, ' ').trim()
  const head = banner.split(/\r?\n/, 1)[0]!.replace(WARNING_PREFIX, '').trim()
  if (LEGACY_RPC_STATUS.test(head) || LEGACY_TRANSIENT.test(head) || isDiagnosticTransport(head)) return true
  if (!EXECUTOR_ERROR.test(body) && !INFRA_FAILURE.test(body)) return false
  const detail = body.replace(EXECUTOR_ERROR, '')
  return STEP_MISMATCH.test(detail) || isDiagnosticTransport(detail) || looksLikeCapacityExhaustion(detail) ||
    UPSTREAM_STATUS.test(detail) || looksLikeNetworkError(detail)
}

/** Offset of a possible final warning, excluding fenced examples in assistant prose. */
export function trailingAgyWarningOffset(text: string, startsAtLine = true): number {
  if (!text.includes('⚠')) return -1
  let offset = -1
  let fence: string | undefined
  const lines = text.split(/(?<=\n)/)
  let cursor = 0
  for (const [i, line] of lines.entries()) {
    const marker = (i > 0 || startsAtLine) && line.match(/^[ \t]*(`{3,}|~{3,})/)?.[1]
    if (marker) {
      if (fence === undefined) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length &&
        /^[ \t]*(?:`+|~+)[ \t]*$/.test(line.trimEnd())) fence = undefined
    }
    if (!fence && (i > 0 || startsAtLine) && WARNING_PREFIX.test(line.trimStart())) offset = cursor
    cursor += line.length
  }
  return offset >= 0 && isPotentialAgyFailureBanner(text.slice(offset)) ? offset : -1
}

export function extractAgyFailureBanner(text?: string): string | undefined {
  if (!text) return undefined
  const offset = trailingAgyWarningOffset(text)
  if (offset < 0) return undefined
  const banner = text.slice(offset).trim()
  return isAgyFailureBanner(banner) ? banner : undefined
}

/** An exact server RPC status, distinct from caller cancellation. */
export function isServerRpcAborted(error?: string): boolean {
  const detail = error?.trim().replace(DIAGNOSTIC_PREFIX, '') ?? ''
  if (detail === 'ABORTED') return true
  const status = RPC_STATUS.exec(detail)
  return status !== null && /^ABORTED$/i.test(status[0].replace(/^code\s*=\s*/i, '')) &&
    (/^code\s*=/i.test(detail) || detail !== error?.trim() || /^ABORTED[ \t]*\(code[ \t]+10\)/i.test(detail)) &&
    DIAGNOSTIC_SUFFIX.test(detail.slice(status[0].length).trimStart())
}

export function extractAgyResultErrorBanner(error?: string): string | undefined {
  return error && isServerRpcAborted(error) ? '⚠ ' + error.trim() : extractAgyFailureBanner(error)
}

/** Retain a complete banner or its diagnostic continuation across event snapshots. */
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
        this.banner = null
        return false
      }
      const extracted = extractAgyFailureBanner(chunk)
      const continuation = extracted === undefined ? failureBannerAfter(this.banner, chunk) : null
      this.fragmentAcc = continuation === null
        ? chunk
        : this.fragmentAcc + (this.fragmentAcc.endsWith('\n') ? '' : '\n') + chunk
      this.banner = extracted ?? continuation
      return this.banner !== null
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
  if (extractAgyResultErrorBanner(error) !== undefined) return true
  if (looksLikeTosViolation(error) || looksLikeTosViolation(response)) return true
  if (looksLikeValidationRequired(error) || looksLikeValidationRequired(response)) return true
  if (error && (looksLikeEligibilityFailure(error) || looksLikeAuthFailure(error))) return true
  return false
}
