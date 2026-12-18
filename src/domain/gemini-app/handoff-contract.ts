// Pure handoff file contract and passive fault classification for Gemini App.
// Zero Node I/O: path joining uses POSIX/cross-platform safe pure string logic.

import type {
  GeminiAppErrorCode,
  GeminiAppFault,
  HandoffJobPhase,
  HandoffJobSpec,
  HandoffProgressEvent,
} from '../../common/gemini-app-types.ts'

export const HANDOFF_ROOT_DIRNAME = '.gemini-handoff'
export const HANDOFF_GIT_EXCLUDE_ENTRY = '.gemini-handoff/'
const SAFE_JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/

const VALID_PHASES: ReadonlySet<string> = new Set<HandoffJobPhase>([
  'queued',
  'dispatching',
  'running',
  'awaiting_takeover',
  'completed',
  'failed',
  'cancelled',
])

const VALID_ERROR_CODES: ReadonlySet<string> = new Set<GeminiAppErrorCode>([
  'RATE_LIMITED',
  'QUOTA_EXHAUSTED',
  'AUTH_REQUIRED',
  'TAKEOVER_REQUIRED',
  'DRIVER_UNAVAILABLE',
  'PERMISSION_DENIED',
  'UI_SELECTOR_DRIFT',
  'PROXY_GATEWAY_ERROR',
  'DISPATCH_TIMEOUT',
  'SLOT_TIMEOUT',
  'ABORTED',
  'EXECUTION_FAILED',
])

/** Strip trailing slashes (POSIX and Windows) without corrupting root paths. */
function trimTrailingSep(dir: string): string {
  const cleaned = dir.trim()
  if (cleaned === '/' || /^[a-zA-Z]:[\\/]?$/.test(cleaned)) return cleaned
  return cleaned.replace(/[\\/]+$/, '')
}

function joinWithSep(base: string, ...parts: string[]): string {
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  const head = trimTrailingSep(base)
  const suffix = parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, '')).filter(Boolean).join(sep)
  if (!suffix) return head
  return head.endsWith(sep) ? `${head}${suffix}` : `${head}${sep}${suffix}`
}

/** Validate a job ID so it can never traverse outside `.gemini-handoff/`. */
export function isValidJobId(jobId: string): boolean {
  if (!SAFE_JOB_ID_RE.test(jobId)) return false
  return !jobId.includes('..')
}

/** Build the deterministic file layout for a single Gemini App handoff job. */
export function buildHandoffJobSpec(workdir: string, jobId: string, now = Date.now()): HandoffJobSpec {
  const trimmedWorkdir = workdir.trim()
  if (!trimmedWorkdir) throw new Error('workdir must be a non-empty path')
  if (!isValidJobId(jobId)) {
    throw new Error(`invalid handoff jobId: ${JSON.stringify(jobId)}`)
  }
  // ONE stable handoff directory per workdir: Gemini.app asks the user for
  // folder access per directory, so a per-job subdir would pop a permission
  // dialog on every task. Job-scoped FILE names keep concurrent jobs apart.
  const handoffDir = joinWithSep(trimmedWorkdir, HANDOFF_ROOT_DIRNAME)
  return {
    jobId,
    workdir: trimTrailingSep(trimmedWorkdir),
    handoffDir,
    promptFile: joinWithSep(handoffDir, `prompt-${jobId}.md`),
    progressFile: joinWithSep(handoffDir, `progress-${jobId}.jsonl`),
    resultFile: joinWithSep(handoffDir, `result-${jobId}.md`),
    createdAt: now,
  }
}

/** Parse one line of `progress.jsonl`; returns null for blank or malformed lines. */
export function parseHandoffProgressLine(line: string): HandoffProgressEvent | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  if (typeof obj.phase !== 'string' || !VALID_PHASES.has(obj.phase)) return null
  const ts = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : Date.now()
  const event: HandoffProgressEvent = {
    ts,
    phase: obj.phase as HandoffJobPhase,
    ...(typeof obj.message === 'string' ? { message: obj.message } : {}),
    ...(typeof obj.deltaText === 'string' ? { deltaText: obj.deltaText } : {}),
    ...(typeof obj.takeoverReason === 'string' ? { takeoverReason: obj.takeoverReason } : {}),
    ...(typeof obj.errorCode === 'string' && VALID_ERROR_CODES.has(obj.errorCode)
      ? { errorCode: obj.errorCode as GeminiAppErrorCode }
      : {}),
  }
  return event
}

/**
 * Classify a Gemini App error code or raw message into a structured fault with
 * explicit scope so account-level failures rotate while environment failures
 * trip the circuit without punishing healthy accounts.
 */
export function classifyGeminiAppFault(
  codeOrMessage: GeminiAppErrorCode | string,
  detail?: string,
  retryAfterMs?: number,
): GeminiAppFault {
  const explicitCode = VALID_ERROR_CODES.has(codeOrMessage)
    ? (codeOrMessage as GeminiAppErrorCode)
    : inferErrorCode(detail ?? codeOrMessage)
  const message = (detail ?? codeOrMessage).trim() || explicitCode

  switch (explicitCode) {
    case 'RATE_LIMITED':
    case 'QUOTA_EXHAUSTED':
      return {
        code: explicitCode,
        scope: 'account',
        message,
        retryable: true,
        rotateAccount: true,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      }
    case 'AUTH_REQUIRED':
      return {
        code: explicitCode,
        scope: 'account',
        message,
        retryable: true,
        rotateAccount: true,
      }
    case 'TAKEOVER_REQUIRED':
      return {
        code: explicitCode,
        scope: 'takeover',
        message,
        retryable: false,
        rotateAccount: false,
      }
    case 'DRIVER_UNAVAILABLE':
    case 'PERMISSION_DENIED':
    case 'UI_SELECTOR_DRIFT':
    case 'PROXY_GATEWAY_ERROR':
      return {
        code: explicitCode,
        scope: 'environment',
        message,
        retryable: false,
        rotateAccount: false,
      }
    case 'ABORTED':
      return {
        code: explicitCode,
        scope: 'transient',
        message,
        retryable: false,
        rotateAccount: false,
      }
    case 'DISPATCH_TIMEOUT':
    case 'SLOT_TIMEOUT':
    case 'EXECUTION_FAILED':
    default:
      return {
        code: explicitCode,
        scope: 'transient',
        message,
        retryable: true,
        rotateAccount: false,
      }
  }
}

function inferErrorCode(raw: string): GeminiAppErrorCode {
  const lower = raw.toLowerCase()
  if (/take\s*over|approval required|confirm in gemini|需要接管|请确认/.test(lower)) {
    return 'TAKEOVER_REQUIRED'
  }
  if (/quota|usage limit|reached your limit|额度|上限/.test(lower)) {
    return 'QUOTA_EXHAUSTED'
  }
  if (/rate\s*limit|too many requests|429|限流/.test(lower)) {
    return 'RATE_LIMITED'
  }
  if (/sign\s*in|logged\s*out|session expired|not signed in|重新登录|登录已过期/.test(lower)) {
    return 'AUTH_REQUIRED'
  }
  if (/accessibility|permission denied|full disk access|辅助功能/.test(lower)) {
    return 'PERMISSION_DENIED'
  }
  if (/selector|element not found|ui changed|window state/.test(lower)) {
    return 'UI_SELECTOR_DRIFT'
  }
  if (/proxy|econnrefused.*proxy|gateway/.test(lower)) {
    return 'PROXY_GATEWAY_ERROR'
  }
  if (/not installed|driver unavailable|gemini\.app.*not found|gemini\.exe.*not found/.test(lower)) {
    return 'DRIVER_UNAVAILABLE'
  }
  if (/abort|cancel/.test(lower)) {
    return 'ABORTED'
  }
  if (/timeout|timed out/.test(lower)) {
    return 'DISPATCH_TIMEOUT'
  }
  return 'EXECUTION_FAILED'
}
