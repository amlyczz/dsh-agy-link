// Classifying a failed ACP prompt.
//
// Split out of ./run-attempt.ts (size budget): the transport loop must stay
// readable, and this block is pure classification — it reads evidence and
// decides what the turn was, without touching the session.
//
// Note the two pieces of evidence that used to be mishandled here:
//   - `keyringJitter` was hard-coded false, so "the keyring helper timed out"
//     blips became real auth failures and rotated the account away;
//   - a transport failure returned WITHOUT a backoff, so the CLI fallback
//     retried instantly into the same dead egress (the CLI path stamps one).
import type { ResolvedBackgroundWork } from '../../common/background-types.ts'
import type { ModelFamily } from '../../common/pool-types.ts'
import {
  Err,
  classifyAgyTerminalBanner,
  isServerRpcAborted,
  isTransportFailure,
  looksLikeAuthFailure,
  looksLikeAuthVerificationJitter,
  looksLikeRateLimit,
  networkRetryDelayMs,
} from '../../common/types.ts'
import { StreamJsonParser } from '../../host/parser.ts'
import type { RunRecording } from '../../host/recording.ts'
import type { RunOutcome } from '../../runtime/agy/process.ts'
import type { AttemptDeps, AttemptInput } from '../../provider/attempt.ts'
import { classifyFailure } from '../../provider/failure.ts'
import type { LiveQuotaFailoverState } from '../../provider/quota-failover.ts'
import type { AcpPromptOutcome } from './settle.ts'
import { acpPromptResultToAgyEvent } from './protocol.ts'
import { AcpPromptError } from './turn.ts'

export interface PromptFailureInput {
  cfg: AttemptInput['cfg']
  deps: AttemptDeps
  input: AttemptInput
  rec: RunRecording
  /** The thrown error (or anything else the transport threw). */
  err: unknown
  /** This turn's stderr slice, already trimmed to the prompt's window. */
  stderrText: string
  /** This turn's agy --log-file slice. */
  logText: string
  /** Live quota state when the quota controller triggered the kill. */
  quotaFailover: LiveQuotaFailoverState | null
  /** The turn was killed by the quota controller (not a timeout, not a cancel). */
  quotaCancelled: boolean
  /** At least one event reached the transcript. */
  emittedAny: boolean
  /** The model produced real output (text, thinking or a tool call). */
  sawRealOutput: boolean
  /** Families the live quota controller cooled down during the turn. */
  cooledInLiveFamilies: ReadonlySet<ModelFamily>
  startedAt: number
  /** Trailing upstream/policy failure banner extracted by the turn loop, if any. */
  failureBanner?: string
  resolvedInTurn?: ResolvedBackgroundWork
  releaseHoldPin?: () => void
}

export function buildEmptyAcpTurnMessage(errText: string, logText: string, textOnly: string): string {
  const first = (s: string) => s.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  const combined = `${errText} ${logText}`
  const transport = isTransportFailure({
    rawErrText: errText,
    authFailureText: '',
    stderrTail: errText,
    stdoutHead: '',
    runLogText: logText,
  })
  if (transport) return `ACP prompt returned an empty turn: ${first(combined) || 'transport failure'}`
  if (looksLikeAuthFailure(combined)) {
    return `ACP prompt returned an empty turn (authentication): ${first(combined)}`
  }
  return `ACP prompt returned an empty turn: ${first(textOnly) || 'agy produced no output for this request'}`
}

/** Join error fragments while dropping exact/substring duplicates already captured. */
function joinUniqueErrParts(parts: readonly (string | undefined)[]): string {
  const out: string[] = []
  let accLower = ''
  for (const raw of parts) {
    const text = raw?.trim()
    if (!text) continue
    const lower = text.toLowerCase()
    if (accLower.includes(lower)) continue
    out.push(text)
    accLower = accLower ? `${accLower} ${lower}` : lower
  }
  return out.join(' ')
}

function textTermination(message: string): AcpPromptError['termination'] | undefined {
  const text = message.trim()
  if (isServerRpcAborted(text)) return undefined
  if (/^(?:ACP )?(?:(?:session\/)?prompt|request) (?:was )?timed out\b/i.test(text)) {
    return /\(maxTurn\)$/i.test(text) ? 'turn-cap' : 'idle-timeout'
  }
  if (/^(?:aborted|cancell?ed)(?: by (?:the )?(?:user|caller))?[.!]?$/.test(text) ||
    /^(?:(?:ACP )?(?:(?:session\/)?prompt|request)|context) (?:was )?(?:aborted|cancell?ed)\b/i.test(text)) return 'aborted'
  return undefined
}

/** Check the result before any same-session recovery can use a trailing banner. */
export function checkedAcpPromptResult(...args: Parameters<typeof acpPromptResultToAgyEvent>) {
  const result = acpPromptResultToAgyEvent(...args)
  if (result.kind !== 'result') return result
  const stop = args[1].stopReason
  const termination = stop === 'cancelled' || stop === 'canceled' ? 'aborted' : textTermination(result.error ?? '')
  if (termination !== undefined) throw new AcpPromptError(termination, result.error ?? 'ACP prompt cancelled')
  return result
}

/** Turn one thrown prompt error into the attempt outcome the pool understands. */
export function buildPromptFailure(opts: PromptFailureInput): AcpPromptOutcome {
  const { cfg, deps, input, rec, stderrText: errText, logText, quotaFailover: liveQf } = opts
  const msg = opts.err instanceof Error ? opts.err.message : String(opts.err)
  const rawErrText = joinUniqueErrParts([msg, errText, opts.failureBanner, liveQf?.rawErrorText])
  // Quota-controlled cancellation must settle the quota failover. Otherwise
  // caller cancellation and prompt timeouts take precedence over banner text.
  const termination = opts.err instanceof AcpPromptError ? opts.err.termination : textTermination(msg)
  const quotaStopped = opts.quotaCancelled || liveQf !== null
  const aborted = !quotaStopped && (Boolean(input.signal?.aborted) || rec.isAbortRequested || termination === 'aborted')
  const timedOut = !quotaStopped && !aborted && termination === 'idle-timeout'
  const capped = !quotaStopped && !aborted && termination === 'turn-cap'
  const outcome: RunOutcome = {
    code: 1,
    signal: null,
    timedOut,
    aborted,
    capped,
    stdout: '',
    stderrTail: errText !== '' ? errText : msg.trim(),
    durationMs: Date.now() - opts.startedAt,
  }
  const evidence = {
    rawErrText,
    authFailureText: '',
    stderrTail: errText,
    stdoutHead: '',
    runLogText: logText,
  }
  const transport = isTransportFailure(evidence)
  const failure = classifyFailure({
    cfg,
    outcome,
    parser: new StreamJsonParser(),
    sawAuthFailure: looksLikeAuthFailure(rawErrText),
    consumable: false,
    transportFailure: transport,
    keyringJitter: looksLikeAuthVerificationJitter(`${errText} ${logText}`),
    rawErrText,
    isRateLimit: looksLikeRateLimit(rawErrText),
    silentTimeout: timedOut && !opts.emittedAny,
    ...(opts.failureBanner !== undefined ? { failureBanner: opts.failureBanner } : {}),
  }) ?? { kind: aborted ? 'aborted' : 'error', code: Err.AGY_ERROR, message: msg }
  // A transport or capacity-overload failure without a backoff makes the retry
  // path hammer the same upstream instantly.
  if ((failure.code === Err.NETWORK || failure.code === Err.OVERLOADED) && failure.retryAfterMs === undefined) {
    failure.retryAfterMs = networkRetryDelayMs(deps.noteNetworkFailure(input.sessionKey))
  }
  return {
    failure,
    durationMs: outcome.durationMs,
    stderr: errText,
    rawErrText,
    runLogText: logText,
    silentTimeout: timedOut && !opts.emittedAny,
    outcomeOverride: outcome,
    quotaFailover: liveQf,
    cooledInLiveFamilies: opts.cooledInLiveFamilies,
    empty: !opts.sawRealOutput,
    ...(opts.failureBanner && classifyAgyTerminalBanner(opts.failureBanner) && { terminalBanner: true }),
    keyringJitter: looksLikeAuthVerificationJitter(`${errText} ${logText}`),
    ...(opts.resolvedInTurn === undefined ? {} : { resolvedInTurn: opts.resolvedInTurn }),
    ...(opts.releaseHoldPin === undefined ? {} : { releaseHoldPin: opts.releaseHoldPin }),
  }
}
