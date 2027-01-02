// Run an attempt through the persistent ACP pool and share the CLI recording lifecycle.
// Slice stderr and logs at the offsets captured before the prompt so a prior
// turn's errors cannot affect the current turn's failure classification.
import { Err, raceAbort } from '../../common/types.ts'
import type { RunRecording } from '../../host/recording.ts'
import { ensureIsolatedKeychain } from '../../runtime/agy/keychain.ts'
import { resolveModelSlug } from '../../domain/models/parse.ts'
import { readAccountCredential } from '../../domain/credentials/backup.ts'
import { accountTokenFilePath } from '../../domain/credentials/docs.ts'
import { buildAgyEnv } from '../../runtime/net/account-env.ts'
import { prepareOrchestratorSettingsForAcp } from './orchestrator-prep.ts'
import { createAttemptRecorder, type AttemptDeps, type AttemptInput, type AttemptSlot } from '../../provider/attempt.ts'
import { isGeminiKeyAccountId } from '../../common/pool-types.ts'
import { beginOrchestrationTurn } from '../orchestration/instrument.ts'
import { AcpSessionHandoffError } from './session-handoff.ts'
import type { AcpProcess } from './client.ts'
import type { AcpSessionPool } from './pool.ts'
import type { AcpStdioMcpServer } from './session-ops.ts'
import { bindAttemptRoute, configureRouteEnv, openOwnedSession } from './session-routes.ts'
import { rebuildAcpSession } from './rebuild.ts'
import {
  identityFailureKind, settleDispatchedAcpAttempt, settleEarlyAbort, settleEarlyFailure,
  settleIdentityFailure, type AcpPromptOutcome,
} from './settle.ts'
export { isAgyFailureBanner, shouldSelfHealAcpResult } from './settle.ts'
import { FIRST_OUTPUT_GATE_MS, mergeAddDirs } from './turn-format.ts'
import { persistInterimAcpBinding } from './bg-wait-notice.ts'
import { healAcpAuthOnce, isAcpPreStreamAuthError, needsSharedSlot } from './auth-heal.ts'
import { runAcpPrompt } from './run-prompt.ts'

type OpenedSessionStatus = 'created' | 'resumed' | 'loaded' | 'cached' | 'rebuilt'

type OpenSessionResult =
  | {
      kind: 'opened'
      proc: AcpProcess
      sid: string
      prompt: string
      openedStatus: OpenedSessionStatus
      grant: ReturnType<typeof bindAttemptRoute>
      compactionForked: boolean
    }
  | {
      kind: 'settled'
      recording: RunRecording | null
    }

async function handleCompactionResumeFailed(
  pool: AcpSessionPool,
  deps: AttemptDeps,
  input: AttemptInput,
  slot: AttemptSlot,
  proc: AcpProcess,
  sid: string,
  grant: ReturnType<typeof bindAttemptRoute>,
): Promise<OpenSessionResult> {
  if (sid) await pool.retireSession(proc, sid, 'opening')
  grant.release()
  return {
    kind: 'settled',
    recording: await settleEarlyFailure(deps, input, slot, null, {
      kind: 'error',
      code: Err.AGY_ERROR,
      message: 'warm compaction resume failed: conversation could not be restored',
    }),
  }
}

async function maybeForkForCompaction(opts: {
  pool: AcpSessionPool
  deps: AttemptDeps
  input: AttemptInput
  proc: AcpProcess
  sid: string
  sessionCwd: string
  mergedSessionDirs: readonly string[]
  mcpServers?: readonly AcpStdioMcpServer[]
  env: NodeJS.ProcessEnv
  grant: ReturnType<typeof bindAttemptRoute>
  onSessionOpened?: (proc: AcpProcess, sid: string, env: NodeJS.ProcessEnv) => void
}): Promise<{ sid: string; forked: boolean }> {
  const { pool, deps, input, proc, sid, sessionCwd, mergedSessionDirs, mcpServers, env, grant, onSessionOpened } = opts
  if (!input.compactionResume || !proc.canForkSession || typeof proc.forkSession !== 'function') return { sid, forked: false }
  const forked = await proc.forkSession({
    sessionId: sid,
    cwd: sessionCwd,
    addDirs: mergedSessionDirs,
    ...(mcpServers ? { mcpServers } : {}),
    model: resolveModelSlug(input.activeModel || input.cfg.defaultModel),
    ...(input.effort ? { effort: input.effort } : {}),
    mode: input.permissionMode,
    ...(input.signal ? { signal: input.signal } : {}),
  }).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err)
    if (input.signal?.aborted || /plan mode could not be enabled/i.test(msg)) throw err
    deps.log?.(`[compaction] ACP session/fork failed (${msg}); continuing on in-place plan session`)
    return null
  })
  if (!forked) return { sid, forked: false }
  grant.opened(forked.sessionId)
  onSessionOpened?.(proc, forked.sessionId, env)
  await pool.retireSession(proc, sid, 'aux').catch(() => undefined)
  return { sid: forked.sessionId, forked: true }
}

async function openAcpSessionWithRetry(opts: {
  pool: AcpSessionPool
  deps: AttemptDeps
  input: AttemptInput
  slot: AttemptSlot
  env: NodeJS.ProcessEnv
  multiplex: boolean
  settingsTag: string | undefined
  usesSharedSlot: boolean
  mcpServers?: readonly AcpStdioMcpServer[]
  onSessionOpened?: (proc: AcpProcess, sid: string, env: NodeJS.ProcessEnv) => void
  onSessionOpening?: (env: NodeJS.ProcessEnv) => (() => void) | undefined
}): Promise<OpenSessionResult> {
  const { pool, deps, input, slot, env, multiplex, settingsTag, usesSharedSlot, mcpServers, onSessionOpened, onSessionOpening } = opts
  const { cfg, account, sessionKey, workspaceRoot } = input
  let proc!: AcpProcess
  let sid = ''
  let prompt = input.prompt
  let openedStatus: OpenedSessionStatus = 'created'
  let compactionForked = false
  let identityRetried = false
  let authRetried = false
  let grant: ReturnType<typeof bindAttemptRoute> | undefined
  for (;;) {
    try {
      sid = ''
      const mergedSessionDirs = mergeAddDirs(input.addDirs, cfg.addDirs)
      const procAddDirs = mergeAddDirs(cfg.mediaDir !== '' ? [cfg.mediaDir] : [], cfg.addDirs)
      proc = pool.acquireProcess({
        bin: input.bin, cwd: workspaceRoot, env,
        ...(sessionKey !== '' && !input.isAux ? { sessionKey } : {}),
        ...(account ? { accountId: account.id } : {}),
        mode: input.permissionMode, sandbox: input.sandbox ?? cfg.sandbox, agent: (input.agent ?? cfg.agent).trim(),
        ...(procAddDirs.length > 0 ? { addDirs: procAddDirs } : {}),
        preemptAutoUpdate: cfg.suppressAgyAutoUpdate,
        ...(account?.email ? { expectedEmail: account.email } : {}),
        ...(account?.dir && !account.systemHome && !isGeminiKeyAccountId(account.id) ? { expectedIsolated: true } : {}),
        ...(settingsTag === undefined ? {} : { settingsTag }),
        usesSharedSlot, multiplex,
      })
      grant = bindAttemptRoute(proc, multiplex, mcpServers, input.bridgeRoute, deps.bindBridgeRoute, input.signal)
      const onOpening = (id: string, rebuilding: boolean) => { sid = id; if (!rebuilding) grant?.opened(id) }
      const resumeId = (input.persistBinding || input.compactionResume) ? input.binding?.conversationId : undefined
      const sessionCwd = resumeId && input.binding?.cwd ? input.binding.cwd : workspaceRoot
      const runOpen = () => openOwnedSession({
        pool, proc, env, resumeId, sessionCwd, mergedSessionDirs, mcpServers,
        model: resolveModelSlug(input.activeModel || cfg.defaultModel),
        effort: input.effort, permissionMode: input.permissionMode,
        systemPromptAppend: input.systemPromptAppend, signal: input.signal,
        onOpening, grant, onSessionOpened, onSessionOpening,
      })
      const opened = resumeId && typeof pool.withSessionClaim === 'function'
        ? await pool.withSessionClaim(resumeId, input.signal, runOpen)
        : await runOpen()
      sid = opened.sessionId
      openedStatus = opened.resumeFailed ? 'rebuilt' : opened.status
      if (opened.resumeFailed) {
        if (input.compactionResume) {
          return handleCompactionResumeFailed(pool, deps, input, slot, proc, sid, grant)
        }
        const rebuilt = await rebuildAcpSession({ deps, input, proc, previousSid: sid, onOpening, workspaceRoot, openedCwd: sessionCwd, ...(mcpServers ? { mcpServers } : {}) })
        sid = rebuilt.sid
        grant.opened(sid)
        onSessionOpened?.(proc, sid, env)
        prompt = rebuilt.prompt
      } else if (input.compactionResume) {
        const res = await maybeForkForCompaction({
          pool, deps, input, proc, sid, sessionCwd, mergedSessionDirs, env, grant,
          ...(mcpServers ? { mcpServers } : {}), ...(onSessionOpened ? { onSessionOpened } : {}),
        })
        sid = res.sid; compactionForked = res.forked
      }
      pool.assertGeneration?.(proc)
      const verifiedTier = opened.planTier ?? proc.observedPlanTier
      if (account && verifiedTier !== undefined) deps.pool?.setAccountPlanTier?.(account.id, verifiedTier, 'acp')
      const acpModels = Array.isArray(proc.advertisedModels) && proc.advertisedModels.length > 0 ? proc.advertisedModels : proc.advertisedModelIds
      if (Array.isArray(acpModels) && acpModels.length > 0) deps.onAcpModels?.(acpModels, account?.id)
      return { kind: 'opened', proc, sid, prompt, openedStatus, grant, compactionForked }
    } catch (err) {
      grant?.revoke()
      const msg = err instanceof Error ? err.message : String(err)
      const identityFailure = identityFailureKind(msg)
      const auth = !identityFailure && isAcpPreStreamAuthError(msg)
      try {
        if (proc && (identityFailure || auth)) pool.openingFailed(proc, identityFailure ?? 'unauthenticated')
        if (sid && proc) await pool.retireSession(proc, sid, 'opening')
        if (input.signal?.aborted) {
          return { kind: 'settled', recording: await settleEarlyAbort(deps, input, slot, input.binding?.conversationId ?? null, msg) }
        }
        if (err instanceof AcpSessionHandoffError) {
          deps.log?.(`${msg} — refusing concurrent resume and CLI fallback`)
          return { kind: 'settled', recording: await settleEarlyFailure(deps, input, slot, input.binding?.conversationId ?? null, { kind: 'error', code: Err.BUSY, message: msg }) }
        }
        // mismatch = another account in the log (AUTH); unproven = userinfo died on the network (NETWORK).
        if (identityFailure === 'mismatch' && !identityRetried && account && deps.reinstallCredentialSlot) {
          identityRetried = true
          deps.log?.(`${msg} — reinstalling the credential slot and retrying the ACP process once`)
          if (deps.reinstallCredentialSlot(account)) continue
          return { kind: 'settled', recording: await settleIdentityFailure(deps, input, slot, sid || null, msg, identityFailure) }
        }
        if (identityFailure !== null) {
          deps.log?.(`${msg} — ${identityFailure === 'mismatch' ? 'refusing to run on the wrong account' : 'retrying without quarantining the account'}`)
          return { kind: 'settled', recording: await settleIdentityFailure(deps, input, slot, sid || null, msg, identityFailure) }
        }
        if (auth) {
          if (!authRetried && account) {
            authRetried = true
            deps.log?.(`acp pre-stream auth failure (${msg}) — discarding process, refreshing credentials for ${account.alias || account.id}, and retrying once`)
            if (await healAcpAuthOnce({ deps, account, usesSharedSlot })) continue
          }
          deps.log?.(`acp pre-stream auth failure (${msg}) — discarded unauthenticated process, falling back to CLI -p`)
          return { kind: 'settled', recording: null }
        }
        if (proc && !sid) pool.openingFailed(proc, 'opening')
        deps.log?.(`acp pre-stream failure (${msg}) — falling back to CLI -p transport`)
        return { kind: 'settled', recording: null }
      } finally { grant?.release(); grant = undefined }
    }
  }
}

/**
 * Open or resume an ACP session and fall back cleanly (`null`, keeping `slot`
 * held) on pre-stream failures. Once the session is ready, stream the prompt in
 * the background and return the live `RunRecording`.
 */
export async function runAcpAttempt(
  pool: AcpSessionPool,
  deps: AttemptDeps,
  input: AttemptInput,
  slot: AttemptSlot,
  mcpServers?: readonly AcpStdioMcpServer[],
  onSessionOpened?: (proc: AcpProcess, sid: string, env: NodeJS.ProcessEnv) => void,
  onSessionOpening?: (env: NodeJS.ProcessEnv) => (() => void) | undefined,
): Promise<RunRecording | null> {
  const { cfg, account, sessionKey } = input
  if (input.signal?.aborted) {
    return settleEarlyAbort(deps, input, slot, input.binding?.conversationId ?? null, 'request aborted before ACP session opened')
  }
  if (input.bridgeTurn && !mcpServers?.length) {
    return settleEarlyFailure(deps, input, slot, null, { kind: 'error', code: Err.BUSY, message: 'Expired ACP bridge lease' })
  }
  if (account && account.dir) {
    ensureIsolatedKeychain(account.dir)
    if (!account.systemHome && !isGeminiKeyAccountId(account.id)) readAccountCredential(accountTokenFilePath(account, account.dir), deps.log)
  }
  const env = buildAgyEnv({
    ...(account === undefined ? {} : { account }),
    cfg,
    ...(sessionKey === '' ? {} : { sessionId: sessionKey }),
    telemetryFlags: cfg.disableTelemetry,
  })
  const multiplex = cfg.mcpConfigScope === 'acp'
  configureRouteEnv(env, multiplex, input.bridgeRoute)
  // Persist orchestrator seats and/or `useG1Credits` into `<home>/.gemini/antigravity-cli/settings.json` (#204).
  const prep = prepareOrchestratorSettingsForAcp({
    cfg, activeModel: input.activeModel, account,
    skipOrchestrator: input.isAux,
    ...(input.routeTier === undefined ? {} : { routeTier: input.routeTier }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
  if (!prep.ok) return null
  if (account && deps.ensureFreshToken && input.tokenRefreshedFor !== account.id) {
    const fresh = await raceAbort(deps.ensureFreshToken(account), input.signal, 'aborted').catch(() => false)
    if (input.signal?.aborted) {
      return settleEarlyAbort(deps, input, slot, input.binding?.conversationId ?? null, 'request aborted during token pre-flight')
    }
    if (!fresh) deps.log?.('acp: token pre-flight for ' + account.id + ' could not be refreshed')
  }
  const usesSharedSlot = await needsSharedSlot(deps, input)
  const opened = await openAcpSessionWithRetry({
    pool, deps, input, slot, env, multiplex,
    settingsTag: prep.settingsTag, usesSharedSlot,
    mcpServers, onSessionOpened, onSessionOpening,
  })
  if (opened.kind === 'settled') return opened.recording
  const { proc, sid, prompt, openedStatus, grant, compactionForked } = opened

  let promptPromise: Promise<AcpPromptOutcome>
  let recorder!: ReturnType<typeof createAttemptRecorder>
  let handoff!: ReturnType<AttemptSlot['armHandoff']>
  let gate!: Promise<'stream' | 'done' | 'timeout'>
  try {
    if (input.signal?.aborted) {
      grant.revoke()
      proc.cancelSession(sid)
      try { await pool.retireSession(proc, sid, 'opening') } finally { grant.release() }
      return settleEarlyAbort(deps, input, slot, sid, 'request aborted after ACP session opened')
    }

    // runAcpPrompt owns the subagent tracker.
    recorder = createAttemptRecorder(deps, cfg, account, sid, false)
    beginOrchestrationTurn(input.isAux, sessionKey, sid)
    recorder.rec.family = input.family
    recorder.setTrackerSession?.(input.sessionKey)
    recorder.streamCid = sid
    recorder.rec.requestAbort = () => { recorder.rec.markAbortRequested(); if (multiplex) grant.revoke(); proc.cancelSession(sid) }
    if (!input.isAux && sessionKey !== '') deps.registerActiveRun(sessionKey, recorder.rec)
    // Fallback path returns `null` keeping the slot held so CLI -p re-runs on the same account.
    handoff = slot.armHandoff()

    const initEv = {
      kind: 'init' as const,
      conversationId: sid,
      raw: { transport: 'acp', ...(compactionForked ? { compactionForked: true } : {}) },
    }
    recorder.rec.append(initEv)
    input.agyOnEvent?.(initEv)

    // Watch only until the first sign of life: after that the turn is streaming and handed back immediately.
    let gateSettled = false
    let releaseGate: (value: 'stream' | 'done' | 'timeout') => void = () => {}
    gate = new Promise<'stream' | 'done' | 'timeout'>((resolve) => { releaseGate = resolve })
    const settleGate = (value: 'stream' | 'done' | 'timeout'): void => { if (!gateSettled) { gateSettled = true; releaseGate(value) } }
    const gateTimer = setTimeout(() => settleGate('timeout'), FIRST_OUTPUT_GATE_MS)
    gateTimer.unref?.()

    promptPromise = runAcpPrompt({
      pool, deps, input, recorder, proc, sid, prompt,
      hasBackgroundWork: pool.isSessionProtected(sid), sessionStatus: openedStatus,
      onFirstOutput: () => { persistInterimAcpBinding({ deps, input, recorder, sid }); settleGate('stream') },
    }).finally(grant.revoke)
    const finishGate = (): void => { clearTimeout(gateTimer); settleGate('done') }
    promptPromise.then(finishGate, finishGate)
  } catch (err) {
    grant.release()
    throw err
  }

  const started = await gate
  return settleDispatchedAcpAttempt({ pool, deps, input, recorder, slot, handoff, proc, sid, started, promptPromise, release: grant.release })
}
