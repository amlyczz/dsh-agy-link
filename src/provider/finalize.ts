// Finalize side effects for one agy attempt (success or failure).
//
// Extracted verbatim from the tail of AgyAdapter.streamAttempt: everything that
// happens AFTER the run settled and after the pure failure classification
// (provider/failure.ts) has been computed. Splitting it out keeps the spawn /
// parser loop readable while preserving the exact ordering and object identity
// of every store write:
//
//   - success: record account success, drop failover/rate-limit budgets, clear
//     the network streak, and persist the conversation binding (message count,
//     model, sent image ids, input tokens).
//   - failure: rotate/quarantine the account per the pool policy, then either
//     delete a stale conversation binding or persist a resumable (interrupted)
//     one.
//   - always: emit the run telemetry (`onRun`) that feeds /agy status.
//
// This module owns no adapter state: every piece of mutable adapter-private
// state it touches is passed in as a callback or a value, so the adapter keeps
// being the single owner of activeRuns / failoverBudget / rateLimitFailover /
// networkStreak.
import { bindingWatermarks } from './prompt-binding.ts'
import { estimatePromptTokens } from '../common/token-estimate.ts'
import { confirmedPrefix, type SystemWatermarks } from './system-budget.ts'
import type { Message } from '@deepseek-ai/dsh-llm'
import {
  Err,
  extractQuotaErrorModel,
  isAuthoritativeAuthError,
  isThirdPartyQuotaError,
  isTransientBurstRateLimit,
  looksLikeAiCreditsLow,
  looksLikeHardRateLimit,
  looksLikeInvalidGeminiApiKey,
  looksLikePrepaidBalanceEmpty,
  isModelScopedQuotaFailure,
  parseResetDurationMs,
  shouldMarkAuthRequired,
  type RawUsage,
} from '../common/types.ts'
import { effectiveFamilyQuota, isGeminiKeyAccountId, type ManagedAccount, type ModelFamily, type RouteTier } from '../common/pool-types.ts'
import type { AccountPoolManager } from '../host/pool.ts'
import type { GeminiKeyPoolManager } from '../host/gemini-key-pool.ts'
import { SENT_IMAGE_IDS_MAX } from '../common/media-types.ts'
import type { SessionBinding, SessionStore } from '../host/sessions.ts'
import type { RunRecording } from '../host/recording.ts'
import type { RunOutcome } from '../runtime/agy/process.ts'
import type { AttemptFailure } from './failure.ts'
import { parseModelNotRecognized } from './effort-policy.ts'
import type { LiveQuotaFailoverState } from './quota-failover.ts'

/** Shape of the /agy status last-run telemetry callback. */
export interface RunTelemetry {
  processOk: boolean
  processCode: string
  toolErrors: readonly string[]
  durationMs: number
  model: string
  /** Output-token speed over this run's generation steps (see RunRecording.speedStats). */
  tokenSpeed: ReturnType<RunRecording['speedStats']>
}

/**
 * Everything the finalize block reads. Values are copied as-is from
 * streamAttempt; `binding` keeps object identity so the same references the
 * caller held flow through untouched.
 */
export interface FinalizeInput {
  systemWatermarks?: SystemWatermarks
  /** ACP reports per-prompt usage on its result, while CLI result usage is cumulative. */
  acpResultUsage?: boolean
  rec: RunRecording
  outcome: RunOutcome
  /** null = success; the classified failure otherwise. */
  failure: AttemptFailure | null
  store: SessionStore
  pool?: AccountPoolManager
  geminiKeys?: GeminiKeyPoolManager
  account?: ManagedAccount
  family: ModelFamily
  routeTier?: RouteTier
  persistBinding: boolean
  sessionAccountKey: string
  binding?: SessionBinding
  conversationId: string | null
  /** Original working directory for this conversation (persisted to preserve prompt cache on resume). */
  cwd?: string
  messages: readonly Message[]
  /** Model slug reported to onRun (resolved model id). */
  model: string
  /** Active model recorded on the binding. */
  activeModel: string
  /** True when a newer run already owns the session — this closure's write is stale. */
  superseded: boolean
  /** Attachment ids forwarded during THIS attempt (success-path watermark merge). */
  newlySentImageIds: readonly string[]
  /** Final prompt text dispatched for this attempt (telemetry only; #373). */
  prompt?: string
  /** Raw error text used only by the failure-path auth/rate-limit heuristics. */
  rawErrText: string
  /** This run's agy log text used only by the authoritative-auth check. */
  runLogText: string
  /** Silent timeout: no stdout event at all — rotate without a cooldown. */
  silentTimeout: boolean
  sessionKey: string
  /** Live mid-run quota failover triggered by a subagent/tool before exit. */
  quotaFailover?: LiveQuotaFailoverState | null
  /** Global `useG1Credits` config default at attempt time (for L2 credits cooldown accounting). */
  useG1CreditsGlobal?: boolean
  /** Families cooled mid-run by subagent/tool quota exhaustion (preserved across soft finish). */
  cooledInLiveFamilies?: ReadonlySet<ModelFamily>
  /** Adapter-private state, injected as callbacks. */
  clearNetworkStreak: (sessionKey: string) => void
  dropFailoverBudget: (sessionKey: string) => void
  clearRateLimitFailover: (sessionKey: string) => void
  sharesSingleEgress: () => boolean
  onRun?: (info: RunTelemetry) => void
  log?: (msg: string) => void
}

/**
 * Diagnostic hook for tracking sudden watermark drops (`>= 5` -> `<= 2`) on
 * persisted session bindings without leaking any prompt content.
 */
export function warnWatermarkDrop(opts: {
  log?: (msg: string) => void
  source: string
  key: string
  conversationId: string
  previousCount: number
  nextCount: number
  messages: readonly Message[]
}): void {
  if (!opts.log || opts.previousCount < 5 || opts.nextCount > 2) return
  const roles = opts.messages.map((m) => String((m as { role?: unknown }).role ?? '?')).join(',')
  opts.log(
    `[watermark-drop] ${opts.source} key=${opts.key} cid=${opts.conversationId} prev=${opts.previousCount} next=${opts.nextCount} roles=[${roles}]`,
  )
}

/**
 * Apply the post-run side effects for one settled attempt. Declared async to
 * sit naturally in the caller's async closure; the body is synchronous, so all
 * effects land in the same turn exactly as the inline block did.
 */
export async function finalizeAttempt(input: FinalizeInput): Promise<void> {
  if (input.failure === null) {
    applySuccess(input)
  } else {
    applyFailure(input, input.failure)
  }
  emitRunTelemetry(input)
}

// ---- success path ---------------------------------------------------------

function applySuccess(input: FinalizeInput): void {
  if (input.account) {
    if (input.routeTier === 'gemini_api_key' || isGeminiKeyAccountId(input.account.id)) {
      input.geminiKeys?.recordSuccess(input.account.id)
    } else if (input.routeTier === 'pool_credits') {
      input.pool?.recordCreditsSuccess?.(input.account.id)
    } else if (!input.cooledInLiveFamilies?.has(input.family)) {
      input.pool?.recordSuccess(input.account.id, input.family)
    }
  }
  input.dropFailoverBudget(input.sessionKey)
  input.clearRateLimitFailover(input.sessionKey)
  input.clearNetworkStreak(input.sessionKey)
  if (input.persistBinding && input.sessionAccountKey !== '' && !input.superseded) {
    writeSuccessBinding(input)
  }
}

function writeSuccessBinding(input: FinalizeInput): void {
  // The run's OWN conversation id wins over the binding we entered with: an
  // ACP turn whose persisted session had to be rebuilt (session/resume and
  // session/load both produced nothing) starts a NEW agy conversation, and
  // writing the old id back would point the next turn at a session that no
  // longer exists — the exact "silently opens an empty page" failure.
  const finalId = input.conversationId ?? input.binding?.conversationId
  if (!finalId) return
  const prevCount = Math.max(
    input.binding?.lastMessageCount ?? 0,
    input.store.get(input.sessionAccountKey)?.lastMessageCount ?? 0,
  )
  warnWatermarkDrop({
    ...(input.log ? { log: input.log } : {}),
    source: 'writeSuccessBinding',
    key: input.sessionAccountKey,
    conversationId: finalId,
    previousCount: prevCount,
    nextCount: input.messages.length,
    messages: input.messages,
  })
  const previous = input.binding?.conversationId === finalId ? input.binding : undefined
  // The watermark is a HIGH-WATER mark for THIS conversation (issue #273): a
  // turn whose message list is momentarily shorter (telemetry pruning, an aux
  // hop's borrowed prefix) must not move it down, or the compaction heuristic
  // can never trip again and an oversized conversation is resumed forever. A
  // conversation change starts from zero, because the old mark says nothing
  // about the new one.
  const watermarkBaseline = input.binding === undefined || input.binding.conversationId === finalId ? prevCount : 0
  const confirmed = input.rec.getResultEvent()?.ok && !input.outcome.idleGraceTerminated
  const measuredInputTokens = confirmed ? resolveInputTokens(input, undefined) : undefined
  const firstMeasuredInputTokens = confirmed ? resolveFirstInputTokens(input) : undefined
  const inputTokens = measuredInputTokens ?? previous?.lastInputTokens
  const oldTokens = previous?.lastInputTokens ?? 0
  const compacted = oldTokens >= 40_000 && inputTokens !== undefined && inputTokens < oldTokens * 0.55
  // A different conversation may not have received the sections omitted on resume.
  const acknowledged = confirmed && (!input.binding || previous) ? input.systemWatermarks : undefined
  const resolvedCwd = input.binding?.cwd || input.cwd
  // Fixed context overhead (agy system prompt + tool schemas) = measured total
  // minus the estimated prompt text; persisted for the next compaction card.
  // Only measure it on a fresh conversation, where the prompt carries
  // everything sent: on a resumed turn the prompt is just the incremental
  // message while the measured total includes the whole history, so
  // re-deriving here records the history itself as overhead and the next
  // card reports afterTokens > beforeTokens (#373 regression). Resumed turns
  // keep the value measured when the conversation was fresh.
  const contextOverheadTokens = previous === undefined && firstMeasuredInputTokens !== undefined && typeof input.prompt === 'string'
    ? Math.max(0, firstMeasuredInputTokens - estimatePromptTokens(input.prompt))
    : previous?.lastContextOverheadTokens ?? input.binding?.lastContextOverheadTokens
  input.store.set(input.sessionAccountKey, {
    conversationId: finalId,
    lastMessageCount: Math.max(watermarkBaseline, input.messages.length),
    ...bindingWatermarks(input.messages, input.binding),
    updatedAt: Date.now(),
    model: input.activeModel,
    sentImageIds: mergeSentImageIds(input.binding?.sentImageIds, input.newlySentImageIds),
    sentSystemHash: compacted ? undefined : acknowledged?.nextSystemHash ?? previous?.sentSystemHash,
    sentSnapshotHashes: acknowledged?.nextSnapshotHashes ?? previous?.sentSnapshotHashes,
    prefixDirectoryHash: acknowledged?.nextSystemHash ? acknowledged.nextPrefixDirectoryHash : previous?.prefixDirectoryHash,
    prefixFilesExpireAt: acknowledged?.nextSystemHash ? acknowledged.nextPrefixFilesExpireAt : previous?.prefixFilesExpireAt,
    ...(typeof inputTokens === 'number' && inputTokens > 0 ? { lastInputTokens: inputTokens } : {}),
    ...(typeof contextOverheadTokens === 'number' ? { lastContextOverheadTokens: contextOverheadTokens } : {}),
    ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
  })
}

// ---- failure path ---------------------------------------------------------

function applyFailure(input: FinalizeInput, failure: AttemptFailure): void {
  rotateOnFailure(input, failure)
  persistFailureBinding(input, failure)
}

function rotateGeminiKeyOnFailure(input: FinalizeInput, failure: AttemptFailure): void {
  const { account, geminiKeys, outcome } = input
  if (!account || !geminiKeys || outcome.aborted) return
  const qf = input.quotaFailover
  const resetMs = parseResetDurationMs(input.rawErrText) ?? parseResetDurationMs(failure.message)
  const serverResetTime = qf?.resetTime ?? (resetMs && resetMs > 0 ? new Date(Date.now() + resetMs).toISOString() : undefined)
  const invalidKey =
    failure.code === Err.AUTH ||
    looksLikeInvalidGeminiApiKey(input.rawErrText) ||
    looksLikeInvalidGeminiApiKey(failure.message)
  if (invalidKey) {
    geminiKeys.markAuthInvalid(account.id, failure.message)
    return
  }
  const transientBurst = !qf && isTransientBurstRateLimit(input.rawErrText)
  if (!qf?.cooledInLive && !transientBurst && (looksLikeHardRateLimit(input.rawErrText) || failure.code === Err.RATE_LIMIT || failure.code === Err.QUOTA || Boolean(qf))) {
    geminiKeys.recordFailure(account.id, failure.message, serverResetTime)
    return
  }
  const shouldRotate =
    input.silentTimeout ||
    failure.code === Err.ELIGIBILITY ||
    (failure.code === Err.NETWORK && !input.sharesSingleEgress())
  if (shouldRotate) {
    geminiKeys.advanceKey(account.id)
  }
}

function rotateCreditsOnFailure(input: FinalizeInput, failure: AttemptFailure): void {
  const { account, pool, family, outcome } = input
  if (!account || !pool) return
  const qf = input.quotaFailover
  const thirdPartyErr = isThirdPartyQuotaError(input.rawErrText) || isThirdPartyQuotaError(failure.message)
  const targetFamily: ModelFamily =
    qf?.family ?? (thirdPartyErr && (family === 'google' || family === 'argon') ? 'anthropic' : family)
  const resetMs = parseResetDurationMs(input.rawErrText) ?? parseResetDurationMs(failure.message)
  const serverResetTime = qf?.resetTime ?? (resetMs && resetMs > 0 ? new Date(Date.now() + resetMs).toISOString() : undefined)
  const transientBurst = !qf && isTransientBurstRateLimit(input.rawErrText)
  const useG1CreditsGlobal = input.useG1CreditsGlobal ?? true
  const depleted =
    failure.code === Err.QUOTA ||
    looksLikeAiCreditsLow(input.rawErrText) ||
    looksLikeAiCreditsLow(failure.message) ||
    looksLikePrepaidBalanceEmpty(input.rawErrText) ||
    looksLikePrepaidBalanceEmpty(failure.message)
  const unrecog =
    failure.code === Err.ELIGIBILITY || failure.code === Err.PROCESS_EXIT || failure.code === Err.AGY_ERROR
      ? parseModelNotRecognized(failure.message ?? '')
      : null
  if (unrecog && typeof (pool as { markModelUnsupported?: (id: string, m: string) => void }).markModelUnsupported === 'function') {
    ;(pool as { markModelUnsupported: (id: string, m: string) => void }).markModelUnsupported(account.id, unrecog)
  }
  if (!outcome.aborted && !qf?.cooledInLive && (depleted || (!transientBurst && (looksLikeHardRateLimit(input.rawErrText) || failure.code === Err.RATE_LIMIT || Boolean(qf))))) {
    pool.recordCreditsFailure?.(account.id, failure.message, {
      depleted,
      ...(serverResetTime !== undefined ? { serverResetTime } : {}),
      useG1CreditsGlobal,
      family: targetFamily,
    })
  } else if (
    !outcome.aborted
    && (input.silentTimeout || failure.code === Err.ELIGIBILITY || failure.code === Err.AUTH || unrecog !== null || (failure.code === Err.NETWORK && !input.sharesSingleEgress()))
  ) {
    pool.recordCreditsFailure?.(account.id, failure.message, { advanceOnly: true, useG1CreditsGlobal, family: targetFamily })
  }
  if (shouldMarkAuthRequired(failure.code, failure.message)) {
    const authoritative = isAuthoritativeAuthError(input.rawErrText + ' ' + input.runLogText)
    if (failure.code === Err.AUTH && !authoritative) pool.noteAuthFailure(account.id, failure.message)
    else pool.markAuthRequired(account.id, failure.message)
  }
}

/**
 * Account rotation / quarantine policy for a failed attempt. Moved verbatim;
 * the ordering of these mutating pool calls is load-bearing.
 */
function rotateOnFailure(input: FinalizeInput, failure: AttemptFailure): void {
  const { account, pool, family, outcome } = input
  if (account && (input.routeTier === 'gemini_api_key' || isGeminiKeyAccountId(account.id))) {
    rotateGeminiKeyOnFailure(input, failure)
    return
  }
  if (account && input.routeTier === 'pool_credits') {
    rotateCreditsOnFailure(input, failure)
    return
  }
  // Cooldown is a costly local penalty (account leaves rotation): only
  // HARD server-issued signatures may trigger it. Soft signals (model
  // overloaded) shape the message above but never cool the account.
  // Caller-aborted runs (stop button / steer preemption) are NOT server
  // rate limits and must never slap a cooldown on the account.
  const qf = input.quotaFailover
  const thirdPartyErr = isThirdPartyQuotaError(input.rawErrText) || isThirdPartyQuotaError(failure.message)
  const targetFamily: ModelFamily =
    qf?.family ?? (thirdPartyErr && (family === 'google' || family === 'argon') ? 'anthropic' : family)
  const resetMs = parseResetDurationMs(input.rawErrText) ?? parseResetDurationMs(failure.message)
  const serverResetTime = qf?.resetTime ?? (resetMs && resetMs > 0 ? new Date(Date.now() + resetMs).toISOString() : undefined)
  const modelScoped =
    qf?.modelScoped === true ||
    isModelScopedQuotaFailure(input.rawErrText) ||
    isModelScopedQuotaFailure(failure.message)
  const transientBurst = !qf && isTransientBurstRateLimit(input.rawErrText)
  // Prompt WAF / bare-429 guard (.spec/quota-and-risk-control.md): a bare 429
  // with NO server resetTime while cached family quota is >50% is likely a
  // transient burst or prompt-level refusal — skip long cooldown & rotation.
  const cachedFrac = account ? effectiveFamilyQuota(account, targetFamily)?.remainingFraction : undefined
  const likelyPromptWafBare429 =
    !qf &&
    !modelScoped &&
    serverResetTime === undefined &&
    typeof cachedFrac === 'number' &&
    cachedFrac > 0.5 &&
    !/individual quota reached|exhausted your capacity|ai credits/i.test(input.rawErrText)
  if (account && !outcome.aborted && !transientBurst && !likelyPromptWafBare429 && (looksLikeHardRateLimit(input.rawErrText) || Boolean(qf))) {
    if (modelScoped) {
      // Model-scoped 429 (e.g. image model): pause ONLY that model without
      // advancing the family's sticky pointer.
      const errModel = extractQuotaErrorModel(qf?.rawErrorText ?? '') ?? extractQuotaErrorModel(input.rawErrText) ?? extractQuotaErrorModel(failure.message) ?? input.activeModel
      if (errModel && typeof pool?.recordModelFailure === 'function') {
        pool.recordModelFailure(account.id, errModel, failure.message, serverResetTime)
      }
    } else {
      if (!qf?.cooledInLive) {
        pool?.recordFailure(account.id, targetFamily, failure.message, serverResetTime)
      }
      if (qf?.crossFamily) {
        pool?.advanceAccount(account.id, family, input.activeModel)
      }
    }
  }
  // Silent timeout: rotate to the next account for the automatic retry
  // WITHOUT a cooldown. A 15-minute penalty for what may be a transient
  // network blip would pull every account out of rotation and turn the
  // accurate "cannot reach Google" hint into a misleading "all accounts
  // in cooldown".
  if (account && input.silentTimeout) {
    pool?.advanceAccount(account.id, family)
  }
  // Region refusal is scoped to the account's own egress (skip the
  // primary's direct connection, take a proxied account). Rotate so the
  // automatic retry cannot land back on the refused account.
  const unrecog =
    failure.code === Err.ELIGIBILITY || failure.code === Err.PROCESS_EXIT || failure.code === Err.AGY_ERROR
      ? parseModelNotRecognized(failure.message ?? '')
      : null
  if (account && (failure.code === Err.ELIGIBILITY || unrecog !== null)) {
    if (unrecog && typeof (pool as any)?.markModelUnsupported === 'function') {
      (pool as any).markModelUnsupported(account.id, unrecog)
    }
    pool?.advanceAccount(account.id, family, input.activeModel)
  }
  // Account-scoped failures must not let the retry land back on the
  // account that could not serve this turn. One rotation per failure:
  //  - NETWORK / OVERLOADED: transport blip or capacity refusal. Nothing
  //    was spent, so NO cooldown — a 15-minute penalty would only shrink
  //    the pool.
  //  - AUTH: the account is marked authRequired below, which already
  //    excludes it from rotation; rotating here makes the intent explicit.
  // Account-scoped failures that must advance the pointer so the retry tries another account:
  //  - RATE_LIMIT: account quota spent (cooldown applied in recordFailure above)
  //  - NETWORK / AUTH: transport blip or dead login for this specific account
  // Server capacity overload (OVERLOADED / 503 / 529): Google-side pressure.
  // We deliberately STAY on the current account with exponential backoff rather
  // than rotating, protecting healthy accounts in the pool from cascaded exhaustion.
  //
  // A transport failure only belongs on that list when the accounts have
  // SEPARATE egress. With one shared proxy the failure says nothing about
  // the account: rotating repoints the session, drops the conversation
  // binding and spends the rotation budget a quota hop needs.
  const sharedEgressNetwork = failure.code === Err.NETWORK && input.sharesSingleEgress()
  const rotateAway = !outcome.aborted && failure.code !== Err.RATE_LIMIT
    && failure.code !== Err.OVERLOADED
    && !sharedEgressNetwork
    && (failure.code === Err.NETWORK
      || failure.code === Err.AUTH)
  if (rotateAway && account) pool?.advanceAccount(account.id, family)
  // Only authoritative auth states may flag an account: the old
  // /auth/i substring matched "oauth2.googleapis.com … i/o timeout"
  // transport noise and quarantined healthy accounts until a manual
  // quota refresh disproved the flag. NETWORK is not AUTH, and
  // shouldMarkAuthRequired additionally exempts transport-shaped text.
  if (account && shouldMarkAuthRequired(failure.code, failure.message)) {
    // Authoritative OAuth evidence (invalid_grant, revoked…) or the
    // explicit re-login paths quarantine immediately. A bare "not signed
    // in" banner carries no such proof — it is byte-identical for a real
    // sign-out and a keyring validation that lost the network race — so
    // it needs a second independent confirmation before it may take the
    // account out of rotation.
    const authoritative = isAuthoritativeAuthError(input.rawErrText + ' ' + input.runLogText)
    if (failure.code === Err.AUTH && !authoritative) {
      pool?.noteAuthFailure(account.id, failure.message)
    } else {
      pool?.markAuthRequired(account.id, failure.message)
    }
  }
}

/**
 * Decide whether the failed turn's conversation binding is dropped (stale) or
 * persisted as resumable-interrupted, then write it.
 */
function persistFailureBinding(input: FinalizeInput, failure: AttemptFailure): void {
  // A conversation only becomes unusable when the login died or agy
  // itself rejected the id. Rate limits / overload / transport blips do
  // NOT invalidate it: deleting the binding there threw away a resumable
  // native conversation (and its tool history) for a 15-minute cooldown,
  // forcing a fresh 660K-char digest seed on the next turn.
  const staleConversation =
    failure.code === Err.AUTH ||
    input.quotaFailover?.crossFamily === true ||
    (failure.message !== '' && /conversation.*(not found|invalid|not recognized|expired|does not exist)|session.*(expired|invalid)/i.test(failure.message))
  // The run was cut mid-flight (Stop button / steer preemption / idle
  // watchdog) or aborted before it finished. agy's server-side turn has
  // no finalized reply, so the NEXT prompt must say so explicitly —
  // otherwise the model treats the interrupted user turn as the live
  // question and answers it instead of the newest message (the "latest
  // input ignored" bug, reproduced from session-c65a826e turns 17→19).
  const interruptedTurn = failure.kind === 'aborted' || input.outcome.timedOut === true
  if (input.persistBinding && input.sessionAccountKey !== '' && staleConversation) {
    // If auth expired or conversation rejected, drop stale binding
    input.store.delete(input.sessionAccountKey)
  } else if (input.persistBinding && input.sessionAccountKey !== '' && !input.superseded) {
    // Abort / timeout / process-exit still leave a usable agy
    // conversation behind once init or the result envelope named one.
    // Persisting it here is what lets the next hop continue instead of
    // starting a fresh conversation with a digest-only prompt
    // (issue #35 root cause ②: "aborted 分支永远存不下来").
    // Same precedence as writeSuccessBinding: the conversation this run actually
    // reached beats the one we entered with, otherwise a rebuilt ACP session
    // writes its dead id back and the next turn resumes nothing.
    const finalId = input.conversationId ?? input.binding?.conversationId
    if (!finalId) return
    const inputTokens = input.binding?.conversationId === finalId ? input.binding.lastInputTokens : undefined
    const contextOverheadTokens = input.binding?.lastContextOverheadTokens
    const resolvedCwd = input.binding?.cwd || input.cwd
    // Preserve the prior watermark when the turn failed without substantially
    // consuming the prompt (RATE_LIMIT / NETWORK / OVERLOADED / PROCESS_EXIT).
    // Advancing `lastMessageCount` on an unconsumed failure made retries and
    // A→B→A returns skip the foreign catch-up digest. Mid-flight interruptions
    // (Stop / steer / timeout) still advance alongside `interrupted: true`.
    const nextMessageCount = interruptedTurn
      ? input.messages.length
      : (input.binding !== undefined ? input.binding.lastMessageCount : 0)
    input.store.set(input.sessionAccountKey, {
      conversationId: finalId,
      lastMessageCount: nextMessageCount,
      ...bindingWatermarks(input.messages, input.binding),
      updatedAt: Date.now(),
      model: input.activeModel,
      // Images are only "delivered" when the run actually consumed
      // them. A killed run used to mark its staged screenshots as sent,
      // so re-sending the same image after a Stop was silently deduped
      // away and an image-only follow-up died with "request carries no
      // user text or images".
      sentImageIds: mergeSentImageIds(input.binding?.sentImageIds, []),
      ...confirmedPrefix(input.binding, finalId),
      ...((interruptedTurn || input.binding?.interrupted === true) ? { interrupted: true } : {}),
      ...(typeof inputTokens === 'number' && inputTokens > 0 ? { lastInputTokens: inputTokens } : {}),
      ...(typeof contextOverheadTokens === 'number' ? { lastContextOverheadTokens: contextOverheadTokens } : {}),
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    })
  }
}

// ---- telemetry ------------------------------------------------------------

function emitRunTelemetry(input: FinalizeInput): void {
  const { outcome } = input
  input.onRun?.({
    // A response can be usable even when agy reports an individual tool
    // failure. Keep process health distinct from those raw tool errors:
    // collapsing them into one "ok" bit hid real denials in /agy status.
    processOk: !outcome.aborted && !outcome.timedOut && !outcome.capped && outcome.code === 0,
    processCode: outcome.aborted
      ? 'ABORTED'
      : outcome.timedOut
        ? Err.TIMEOUT
        : outcome.code === 0
          ? 'OK'
          : 'EXIT_' + String(outcome.code),
    toolErrors: input.rec.toolErrors(),
    durationMs: outcome.durationMs,
    model: input.model,
    tokenSpeed: input.rec.speedStats(),
  })
}

// ---- shared helpers (moved verbatim from adapter.ts) ----------------------

/** Settlement can precede the mapper consuming the final step. Use recorded
 * per-call usage for the comparison; result envelopes can be cumulative. */
function resolveInputTokens({ rec, acpResultUsage }: FinalizeInput, binding: SessionBinding | undefined): number | undefined {
  let envelope: number | undefined
  for (let i = rec.length - 1; i >= 0; i--) {
    const event = rec.eventAt(i)
    if (acpResultUsage && event?.kind === 'result') envelope ??= calcPromptTokens(event.usage)
    if (event?.kind !== 'step' || !event.usage) continue
    const measured = calcPromptTokens(event.usage)
    if (measured !== undefined) return measured
  }
  return calcPromptTokens(rec.lastUsage) ?? envelope ?? binding?.lastInputTokens
}

/** First measured prompt occupancy of a fresh conversation's turn: later steps
 * include tool outputs accumulated mid-turn and would overstate fixed overhead. */
function resolveFirstInputTokens({ rec, acpResultUsage }: FinalizeInput): number | undefined {
  for (let i = 0; i < rec.length; i++) {
    const event = rec.eventAt(i)
    if (event?.kind !== 'step' || !event.usage) continue
    const measured = calcPromptTokens(event.usage)
    if (measured !== undefined) return measured
  }
  if (acpResultUsage) {
    for (let i = 0; i < rec.length; i++) {
      const event = rec.eventAt(i)
      if (event?.kind !== 'result') continue
      const measured = calcPromptTokens(event.usage)
      if (measured !== undefined) return measured
    }
  }
  return calcPromptTokens(rec.lastUsage)
}

export function calcPromptTokens(usage: RawUsage | null | undefined): number | undefined {
  if (!usage) return undefined
  const input = typeof usage.input_tokens === 'number' && usage.input_tokens > 0 ? usage.input_tokens : 0
  const cacheRead = typeof usage.cache_read_tokens === 'number' && usage.cache_read_tokens > 0 ? usage.cache_read_tokens : 0
  const cacheWrite = typeof usage.cache_write_tokens === 'number' && usage.cache_write_tokens > 0 ? usage.cache_write_tokens : 0
  const totalPrompt = input + cacheRead + cacheWrite
  return totalPrompt > 0 ? totalPrompt : undefined
}

/** Merge newly forwarded attachment ids into a bounded, oldest-first list. */
export function mergeSentImageIds(
  existing: readonly string[] | undefined,
  added: readonly string[],
  max = SENT_IMAGE_IDS_MAX,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of [...(existing ?? []), ...added]) {
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out.length > max ? out.slice(out.length - max) : out
}
