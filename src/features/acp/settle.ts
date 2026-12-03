// Settling one ACP attempt: finalize the recording exactly like the CLI path
// and release everything the ACP transport borrowed (slot, active run, watcher).
//
// Split out of ./run-attempt.ts to keep that file inside the size budget; the
// semantics are unchanged.
import type { ManagedAccount, ModelFamily } from '../../common/pool-types.ts'
import {
  Err,
  extractAgyFailureBanner,
  failureBannerAfter,
  isAgyFailureBanner,
  isTransientUpstreamBanner,
  sleepWithAbort,
  TrailingBannerTracker,
  transientRetryDelayMs,
} from '../../common/types.ts'
import type { AgyEvent } from '../../common/types.ts'
import type { RunRecording } from '../../host/recording.ts'
import type { RunOutcome } from '../../host/runner.ts'
import { createAttemptRecorder, type AttemptDeps, type AttemptInput, type AttemptSlot } from '../../provider/attempt.ts'
import type { AttemptFailure } from '../../provider/failure.ts'
import { finalizeAttempt } from '../../provider/finalize.ts'
import type { LiveQuotaFailoverState } from '../../provider/quota-failover.ts'
import type { AcpProcess } from './client.ts'
import type { AcpSessionPool } from './pool.ts'
import type { acpPromptResultToAgyEvent } from './protocol.ts'
import { firstLine } from './turn-format.ts'

export { extractAgyFailureBanner, failureBannerAfter, isAgyFailureBanner, isTransientUpstreamBanner, sleepWithAbort, TrailingBannerTracker }

const INVALID_OUTPUT_RE = /model produced invalid output/i
export interface AcpPromptFlags {
  sawText: boolean
  sawThinking: boolean
  sawTools: boolean
  sawRealOutput: boolean
  trailingSawText?: boolean
  trailingSawThinking?: boolean
}

export const THINKING_ONLY_NO_REPLY_NOTICE =
  '⚠️ 模型本轮仅输出了思考过程，未返回正文答复或下一步工具调用（已自动尝试续写一次仍无正文）；请发送「继续」让其接着输出。\n'
  + '⚠️ The model ended after thinking without a visible reply or tool call (even after an automatic continue nudge) — send "Continue" to resume.\n'

/**
 * True when an ACP prompt ended with either an empty thinking-only turn (no
 * visible text and no tool calls), a post-tool trailing span that only thought
 * without emitting visible text/tools, or agy's transient `⚠ Model produced
 * invalid output.` error, making a single same-session warm nudge worthwhile.
 */
export function shouldSelfHealAcpResult(
  resEv: ReturnType<typeof acpPromptResultToAgyEvent>,
  flags: {
    sawText: boolean
    sawThinking: boolean
    sawTools: boolean
    trailingSawText?: boolean
    trailingSawThinking?: boolean
  },
): boolean {
  if (resEv.kind !== 'result') return false
  if (flags.sawTools) {
    return resEv.ok && flags.trailingSawThinking === true && flags.trailingSawText === false
  }
  if (INVALID_OUTPUT_RE.test(resEv.error ?? '') || INVALID_OUTPUT_RE.test(resEv.response)) return true
  return resEv.ok && !flags.sawText && flags.sawThinking && resEv.response.trim() === ''
}

/**
 * If a non-aux turn still ends cleanly (`ok: true`) after thinking with no
 * visible text in its trailing span, emit a visible notice so the user never
 * sees a silent `completed` turn.
 */
export function applyThinkingOnlyNoReplyFallback(
  rec: RunRecording,
  resEv: AgyEvent,
  opts: {
    sid: string
    isAux?: boolean
    cancelled?: boolean
    quotaCancelled?: boolean
    scheduleReleased?: boolean
    flags: AcpPromptFlags
    onEvent?: (ev: AgyEvent) => void
  },
): AgyEvent {
  if (opts.isAux || opts.cancelled || opts.quotaCancelled || opts.scheduleReleased) return resEv
  if (resEv.kind !== 'result' || !resEv.ok) return resEv
  if (opts.flags.trailingSawThinking !== true || opts.flags.trailingSawText !== false) return resEv
  const stepEv: AgyEvent = {
    kind: 'step',
    stepKey: 'acp-thinking-only-notice',
    stepKind: 'text',
    text: THINKING_ONLY_NO_REPLY_NOTICE,
    state: 'DONE',
    conversationId: opts.sid,
    raw: {},
  }
  rec.append(stepEv)
  opts.onEvent?.(stepEv)
  return resEv.response.trim() === '' ? { ...resEv, response: THINKING_ONLY_NO_REPLY_NOTICE } : resEv
}

export const MAX_ACP_MID_TURN_TRANSIENT_RETRIES = 2

/** Delay (ms) before retrying a mid-turn transient upstream banner on the same ACP session. */
export const transientAcpRetryDelayMs = transientRetryDelayMs

/** Inspect both streamed trailing banner and result envelope for a failure banner. */
export function extractTrailingAcpBanner(
  streamBanner: string | null,
  resEv: ReturnType<typeof acpPromptResultToAgyEvent>,
): string | null {
  if (streamBanner !== null) return streamBanner
  if (resEv.kind !== 'result') return null
  const fromResp = extractAgyFailureBanner(resEv.response)
  if (fromResp !== undefined) return fromResp
  if (resEv.error && isAgyFailureBanner(resEv.error)) return resEv.error
  return null
}

/**
 * Bounded same-session recovery for empty thinking-only turns, invalid output,
 * and mid-turn transient upstream banners after real progress has already run.
 */
export async function recoverAcpPromptResult(opts: {
  deps: AttemptDeps
  input: AttemptInput
  sid: string
  initialResEv: ReturnType<typeof acpPromptResultToAgyEvent>
  banners: TrailingBannerTracker
  flags: AcpPromptFlags | (() => AcpPromptFlags)
  canRetryTurn: () => boolean
  nudgeAndRefresh: () => Promise<ReturnType<typeof acpPromptResultToAgyEvent>>
}): Promise<{ resEv: ReturnType<typeof acpPromptResultToAgyEvent>; selfHealed: boolean; danglingBanner: string | null }> {
  const readFlags = () => (typeof opts.flags === 'function' ? opts.flags() : opts.flags)
  let resEv = opts.initialResEv
  let selfHealed = false
  if (opts.canRetryTurn() && shouldSelfHealAcpResult(resEv, readFlags())) {
    selfHealed = true
    opts.deps.log?.(`acp self-heal: retrying empty/invalid model output on same session ${opts.sid}`)
    resEv = await opts.nudgeAndRefresh()
  }
  let transientRetries = 0
  let danglingBanner = extractTrailingAcpBanner(opts.banners.current, resEv)
  while (
    transientRetries < MAX_ACP_MID_TURN_TRANSIENT_RETRIES &&
    readFlags().sawRealOutput &&
    danglingBanner !== null &&
    isTransientUpstreamBanner(danglingBanner) &&
    opts.canRetryTurn()
  ) {
    transientRetries += 1
    opts.deps.log?.(`acp mid-turn transient retry (${transientRetries}/${MAX_ACP_MID_TURN_TRANSIENT_RETRIES}): ${firstLine(danglingBanner)}`)
    await sleepWithAbort(transientAcpRetryDelayMs(transientRetries), opts.input.signal)
    if (!opts.canRetryTurn()) break
    resEv = await opts.nudgeAndRefresh()
    danglingBanner = extractTrailingAcpBanner(opts.banners.current, resEv)
  }
  return { resEv, selfHealed, danglingBanner }
}

export interface AcpPromptOutcome {
  failure: AttemptFailure | null
  durationMs: number
  /** This turn's stderr slice only. */
  stderr: string
  rawErrText: string
  runLogText: string
  silentTimeout: boolean
  outcomeOverride?: RunOutcome
  /** Live quota failover state when the turn was ended by a quota trigger. */
  quotaFailover?: LiveQuotaFailoverState | null
  /** Model families the live quota controller cooled down during the turn. */
  cooledInLiveFamilies?: ReadonlySet<ModelFamily>
  /** Nothing at all was emitted — safe to re-run on the CLI transport. */
  empty: boolean
  /**
   * The failure was only a keyring/token-refresh blip. Retrying it on the CLI
   * transport would just re-trigger the same blip AND spend a second credential
   * handoff, so this one is surfaced instead of retried.
   */
  keyringJitter?: boolean
}

/**
 * True when an ACP prompt failed before producing any model output and is safe
 * to retire and re-run over the CLI `-p` transport on the same account.
 */
export function shouldRetryAcpOnCli(result: AcpPromptOutcome, signalAborted: boolean | undefined): boolean {
  const failure = result.failure
  return (
    failure !== null &&
    result.empty &&
    failure.kind !== 'aborted' &&
    failure.code !== Err.TIMEOUT &&
    failure.code !== Err.AUTH &&
    failure.code !== Err.RATE_LIMIT &&
    failure.code !== Err.ELIGIBILITY &&
    result.keyringJitter !== true &&
    !signalAborted
  )
}

export function buildAcpPromptOutcome(
  failure: AttemptFailure | null,
  startedAt: number,
  stderr: string,
  cooledInLiveFamilies: AcpPromptOutcome['cooledInLiveFamilies'],
): AcpPromptOutcome {
  return {
    failure,
    durationMs: Date.now() - startedAt,
    stderr,
    rawErrText: '',
    runLogText: '',
    silentTimeout: false,
    empty: false,
    cooledInLiveFamilies,
  }
}


export async function settleAcpOutcome(opts: {
  deps: AttemptDeps
  input: AttemptInput
  rec: RunRecording
  account: ManagedAccount | undefined
  sid: string | null
  failure: AttemptFailure | null
  durationMs: number
  stderr: string
  rawErrText: string
  runLogText: string
  silentTimeout: boolean
  quotaFailover?: LiveQuotaFailoverState | null
  cooledInLiveFamilies?: ReadonlySet<ModelFamily>
  outcomeOverride?: RunOutcome
}): Promise<void> {
  const {
    deps, input, rec, account, sid, failure, durationMs, stderr, rawErrText, runLogText, silentTimeout,
    quotaFailover, cooledInLiveFamilies, outcomeOverride,
  } = opts
  const outcome: RunOutcome = outcomeOverride ?? {
    code: failure ? 1 : 0,
    signal: null,
    timedOut: failure?.code === Err.TIMEOUT,
    aborted: failure?.kind === 'aborted' || Boolean(input.signal?.aborted),
    capped: false,
    stdout: '',
    stderrTail: stderr,
    durationMs,
  }
  await finalizeAttempt({
    rec,
    outcome,
    failure,
    store: deps.store,
    ...(deps.pool === undefined ? {} : { pool: deps.pool }),
    ...(account === undefined ? {} : { account }),
    family: input.family,
    persistBinding: input.persistBinding,
    sessionAccountKey: input.sessionAccountKey,
    ...(input.binding === undefined ? {} : { binding: input.binding }),
    conversationId: sid,
    cwd: input.binding?.cwd || input.workspaceRoot,
    messages: input.messages,
    model: input.model,
    activeModel: input.activeModel,
    superseded: deps.isSuperseded(input.sessionKey, rec),
    systemWatermarks: input.systemWatermarks,
    acpResultUsage: true,
    newlySentImageIds: input.newlySentImageIds,
    rawErrText,
    runLogText,
    silentTimeout,
    sessionKey: input.sessionKey,
    ...(quotaFailover === undefined ? {} : { quotaFailover }),
    ...(cooledInLiveFamilies === undefined ? {} : { cooledInLiveFamilies }),
    clearNetworkStreak: (k) => deps.clearNetworkStreak(k),
    dropFailoverBudget: (k) => deps.dropFailoverBudget(k),
    clearRateLimitFailover: (k) => deps.clearRateLimitFailover(k),
    sharesSingleEgress: () => deps.sharesSingleEgress(),
    ...(deps.onRun === undefined ? {} : { onRun: deps.onRun }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
}

/** Settle the attempt and release everything the ACP path borrowed. */
export async function finishAcpAttempt(opts: {
  pool?: AcpSessionPool
  deps: AttemptDeps
  input: AttemptInput
  recorder: ReturnType<typeof createAttemptRecorder>
  slot: AttemptSlot
  proc: AcpProcess
  sid: string
  result: AcpPromptOutcome
}): Promise<void> {
  const { pool, deps, input, recorder, slot, proc, sid, result } = opts
  const { sessionKey } = input
  try {
    await settleAcpOutcome({
      deps,
      input,
      rec: recorder.rec,
      account: input.account,
      sid,
      failure: result.failure,
      durationMs: result.durationMs,
      stderr: result.stderr,
      rawErrText: result.rawErrText,
      runLogText: result.runLogText,
      silentTimeout: result.silentTimeout,
      ...(result.quotaFailover === undefined ? {} : { quotaFailover: result.quotaFailover }),
      ...(result.cooledInLiveFamilies === undefined ? {} : { cooledInLiveFamilies: result.cooledInLiveFamilies }),
      ...(result.outcomeOverride === undefined ? {} : { outcomeOverride: result.outcomeOverride }),
    })
    if (!input.isAux && input.account !== undefined && result.failure === null) {
      deps.onAccountUsed?.(input.account.id, input.family)
    }
  } finally {
    recorder.stop()
    deps.unregisterActiveRun(sessionKey, recorder.rec)
    slot.releaseOnce()
    deps.clearInFlightPrompt(sessionKey, input.prompt)
    recorder.rec.settle(result.failure)
    if (input.isAux && !input.persistBinding && typeof proc.closeSession === 'function') {
      void proc.closeSession(sid)
    }
    if (!input.isAux && sessionKey !== '') {
      const superseded = deps.isSuperseded(sessionKey, recorder.rec)
      if (!superseded) {
        pool?.noteAttemptSettled(sid, sessionKey, recorder.rec, recorder.rec.accountHome)
      }
      deps.backgroundObserver?.onAttemptSettled?.({
        sessionKey,
        conversationId: sid,
        ...(recorder.rec.accountHome === undefined ? {} : { accountHome: recorder.rec.accountHome }),
        transport: 'acp',
        recording: recorder.rec,
        failure: result.failure,
        superseded,
        acpProcess: proc,
        acpSessionId: sid,
      })
    }
  }
}

/**
 * Settle a turn that must NOT be retried on the CLI transport (an identity /
 * credential failure). Re-running it over CLI would pick the same wrong
 * account and burn more quota; surface an actionable AUTH error instead.
 */
export async function settleEarlyFailure(
  deps: AttemptDeps,
  input: AttemptInput,
  slot: AttemptSlot,
  sid: string | null,
  failure: AttemptFailure,
): Promise<RunRecording> {
  const recorder = createAttemptRecorder(deps, input.cfg, input.account, sid ?? input.binding?.conversationId, false)
  try {
    await settleAcpOutcome({
      deps, input, rec: recorder.rec, account: input.account, sid,
      failure, durationMs: 0, stderr: '', rawErrText: failure.message, runLogText: '', silentTimeout: false,
    })
  } finally {
    recorder.stop()
    slot.releaseOnce()
    deps.clearInFlightPrompt(input.sessionKey, input.prompt)
    recorder.rec.settle(failure)
  }
  return recorder.rec
}

/** Which identity gate fired, from its message prefix. */
export function identityFailureKind(message: string): 'mismatch' | 'unproven' | null {
  if (/^ACP identity unproven/i.test(message)) return 'unproven'
  if (/^ACP identity mismatch/i.test(message)) return 'mismatch'
  return null
}

/**
 * Settle an identity-gate failure.
 *
 * `mismatch` — the log names ANOTHER account (or proves a keyring fallback with
 * no transport excuse): that login is unusable, so it is AUTH and the account is
 * flagged. `unproven` — agy fell back to the keyring and its own userinfo lookup
 * died on the network: nothing is known about the login, so it is a retryable
 * NETWORK failure that rotates the turn and never writes a 需重新登录 flag (a
 * false positive there used to cost ~70 minutes of red badge).
 */
export async function settleIdentityFailure(
  deps: AttemptDeps,
  input: AttemptInput,
  slot: AttemptSlot,
  sid: string | null,
  message: string,
  kind: 'mismatch' | 'unproven',
): Promise<RunRecording> {
  return settleEarlyFailure(deps, input, slot, sid, {
    kind: 'error',
    code: kind === 'unproven' ? Err.NETWORK : Err.AUTH,
    message,
  })
}

export async function settleEarlyAbort(
  deps: AttemptDeps,
  input: AttemptInput,
  slot: AttemptSlot,
  sid: string | null,
  message: string,
): Promise<RunRecording> {
  const recorder = createAttemptRecorder(deps, input.cfg, input.account, sid ?? input.binding?.conversationId, false)
  recorder.setTrackerSession?.(input.sessionKey)
  const failure: AttemptFailure = { kind: 'aborted', code: Err.AGY_ERROR, message }
  try {
    await settleAcpOutcome({
      deps, input, rec: recorder.rec, account: input.account, sid,
      failure, durationMs: 0, stderr: '', rawErrText: '', runLogText: '', silentTimeout: false,
    })
  } finally {
    recorder.stop()
    slot.releaseOnce()
    deps.clearInFlightPrompt(input.sessionKey, input.prompt)
    recorder.rec.settle(failure)
  }
  return recorder.rec
}
