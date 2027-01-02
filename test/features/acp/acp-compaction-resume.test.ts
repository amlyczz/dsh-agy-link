// ACP-layer tests for warm compaction resume:
// - `applyForkedSessionConfig` applies plan mode and closes the forked session if plan mode fails
// - `runAcpAttempt` with `compactionResume: true` forks the restored session via `session/fork`
//   in plan mode, denies all tool permission prompts, runs `session/prompt` exclusively on the
//   forked session, retires both parent and forked sessions, and tags `compactionForked: true`.
// - `runAcpAttempt` with `compactionResume: true` aborts cleanly without rebuilding when
//   `resumeFailed: true`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { defaultConfig, type PluginConfig } from '../../../src/common/types.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { applyForkedSessionConfig, type AcpSessionOpsHost } from '../../../src/features/acp/session-ops.ts'
import { runAcpAttempt } from '../../../src/features/acp/run-attempt.ts'
import type { AcpProcess } from '../../../src/features/acp/client.ts'
import type { AcpSessionPool } from '../../../src/features/acp/pool.ts'

function createFakeHost(
  responder: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>,
) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const closed: string[] = []
  const host: AcpSessionOpsHost = {
    async request(method, params) {
      calls.push({ method, params })
      return responder(method, params)
    },
    subscribeSession() { return () => undefined },
    rememberModels() {},
    async closeSession(sid) { closed.push(sid) },
    sessionModelsFor() { return undefined },
  }
  return { host, calls, closed }
}

function makeFakeDepsAndInput(overrides: Partial<AttemptInput> = {}): {
  deps: AttemptDeps
  input: AttemptInput
  slot: AttemptSlot
} {
  const cfg: PluginConfig = { ...defaultConfig(), permissionMode: 'skip', transport: 'acp' }
  const deps: AttemptDeps = {
    acquire: async () => () => {},
    runs: new RunRegistry(),
    store: {
      get: () => undefined,
      set: () => {},
      delete: () => {},
    } as never,
    clearInFlightPrompt: () => {},
    registerActiveRun: () => {},
    unregisterActiveRun: () => {},
    isSuperseded: () => false,
    noteNetworkFailure: () => 0,
    clearNetworkStreak: () => {},
    dropFailoverBudget: () => {},
    clearRateLimitFailover: () => {},
    sharesSingleEgress: () => false,
    lastAccountSpawnTime: new Map(),
    minSpawnIntervalMs: 0,
    spawnLimiter: { reserve: async () => {} } as never,
  }
  const input: AttemptInput = {
    cfg,
    bin: 'agy',
    account: undefined,
    signal: undefined,
    agyOnEvent: undefined,
    permissionMode: 'plan',
    sessionKey: 'sess-acp-1',
    workspaceRoot: '/tmp/ws',
    isAux: true,
    isBackgroundAux: true,
    compactionResume: true,
    prompt: 'Summarize this conversation.',
    model: 'gemini-4-neon',
    activeModel: 'gemini-4-neon',
    effort: 'medium',
    addDirs: ['/tmp/ws'],
    persistBinding: false,
    binding: {
      conversationId: 'parent-sid-1',
      lastMessageCount: 4,
      updatedAt: Date.now(),
      model: 'gemini-4-neon',
      effort: 'medium',
      lastInputTokens: 60_000,
      cwd: '/tmp/ws',
    },
    messages: [],
    sessionAccountKey: 'sess-acp-1',
    family: 'gemini' as never,
    newlySentImageIds: [],
    ...overrides,
  }
  const slot: AttemptSlot = {
    releaseOnce: () => {},
    armHandoff: () => ({ onFirstEvent: () => {} }),
  } as unknown as AttemptSlot
  return { deps, input, slot }
}

test('applyForkedSessionConfig enables plan mode and closes the forked session if session/set_mode fails', async () => {
  // 1) Happy path: sets plan mode and preserves matching model/effort without redundant RPCs.
  const ok = createFakeHost(async () => ({}))
  const next = await applyForkedSessionConfig(
    ok.host,
    'fork-sid-ok',
    { mode: 'skip', model: 'gemini-4-neon', effort: 'medium' },
    { mode: 'plan', model: 'gemini-4-neon', effort: 'medium' },
  )
  assert.equal(next.mode, 'plan')
  assert.deepEqual(ok.calls.map((c) => c.method), ['session/set_mode'])
  assert.deepEqual(ok.calls[0]?.params, { sessionId: 'fork-sid-ok', modeId: 'plan' })
  assert.deepEqual(ok.closed, [])

  // 2) Failure path: session/set_mode('plan') fails -> fail closed and close forked session.
  const fail = createFakeHost(async (method) => {
    if (method === 'session/set_mode') throw new Error('mode rejected')
    return {}
  })
  await assert.rejects(
    applyForkedSessionConfig(
      fail.host,
      'fork-sid-fail',
      { mode: 'skip', model: 'gemini-4-neon', effort: 'medium' },
      { mode: 'plan', model: 'gemini-4-neon', effort: 'medium' },
    ),
    /plan mode could not be enabled/i,
  )
  assert.deepEqual(fail.closed, ['fork-sid-fail'])
})

test('runAcpAttempt with compactionResume forks restored session in plan mode, denies tools, and retires both sessions', async () => {
  const retired: Array<{ sid: string; reason: string }> = []
  const forkedCalls: Array<Record<string, unknown>> = []
  const promptedSids: string[] = []
  let installedDenier: { sid: string; fn: (toolName: string) => boolean } | undefined

  const proc = Object.assign(new EventEmitter(), {
    canForkSession: true,
    isBusy: false,
    observedPlanTier: undefined,
    advertisedModels: [],
    advertisedModelIds: [],
    openSession: async (opts: { resumeId?: string; mode?: string; onOpening?: (sid: string, rebuilding: boolean) => void }) => {
      assert.equal(opts.resumeId, 'parent-sid-1')
      assert.equal(opts.mode, 'plan')
      opts.onOpening?.('parent-sid-1', false)
      return { sessionId: 'parent-sid-1', status: 'resumed' as const, resumeFailed: false }
    },
    forkSession: async (opts: Record<string, unknown>) => {
      forkedCalls.push(opts)
      return { sessionId: 'forked-sid-2' }
    },
    setPermissionHandler: () => () => {},
    setPermissionDenier: (sid: string, fn: (toolName: string) => boolean) => {
      installedDenier = { sid, fn }
      return () => {}
    },
    prompt: async (opts: { sessionId: string; onUpdate?: (u: Record<string, unknown>) => void }) => {
      promptedSids.push(opts.sessionId)
      opts.onUpdate?.({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Forked compaction summary' },
      })
      return { stopReason: 'end_turn' }
    },
    cancelSession: () => {},
    closeSession: async () => {},
    stderrOffset: () => 0,
    readStderrSince: () => '',
    stderrLength: () => 0,
    hasPendingPromptFor: () => false,
  }) as unknown as AcpProcess

  const pool = {
    acquireProcess: (req: { mode: string }) => {
      assert.equal(req.mode, 'plan', 'ACP process must be acquired in plan mode')
      return proc
    },
    withSessionClaim: async <T>(_sid: string, _signal: AbortSignal | undefined, fn: () => Promise<T>) => fn(),
    releaseSessionOwnership: async () => 0,
    assertGeneration: () => {},
    isSessionProtected: () => false,
    retireSession: async (_p: AcpProcess, sid: string, reason: string) => {
      retired.push({ sid, reason })
    },
    openingFailed: () => {},
    noteAttemptSettled: () => {},
  } as unknown as AcpSessionPool

  const { deps, input, slot } = makeFakeDepsAndInput()
  const rec = await runAcpAttempt(pool, deps, input, slot)
  assert.ok(rec !== null)
  await rec.whenSettled()
  await new Promise<void>((resolve) => setImmediate(resolve))

  assert.equal(forkedCalls.length, 1, 'must fork the restored parent session')
  assert.equal(forkedCalls[0]?.sessionId, 'parent-sid-1')
  assert.equal(forkedCalls[0]?.mode, 'plan')
  assert.equal(forkedCalls[0]?.effort, 'medium')
  assert.deepEqual(promptedSids, ['forked-sid-2'], 'prompt must run ONLY on the forked session')
  assert.equal(installedDenier?.sid, 'forked-sid-2')
  assert.equal(installedDenier?.fn('run_command'), true, 'permissionDenier must deny all tools on forked session')

  const initEv = rec.eventAt(0)
  assert.equal(initEv?.kind, 'init')
  assert.equal(initEv?.conversationId, 'forked-sid-2')
  assert.equal((initEv?.raw as { compactionForked?: boolean })?.compactionForked, true)

  assert.deepEqual(
    retired.map((r) => r.sid),
    ['parent-sid-1', 'forked-sid-2'],
    'both parent (on plan proc) and ephemeral forked session must be retired cleanly',
  )
})

test('runAcpAttempt with compactionResume aborts without rebuilding when resumeFailed is true', async () => {
  const retired: string[] = []
  let prompted = false

  const proc = Object.assign(new EventEmitter(), {
    canForkSession: true,
    isBusy: false,
    openSession: async (opts: { onOpening?: (sid: string, rebuilding: boolean) => void }) => {
      opts.onOpening?.('blank-sid-new', true)
      return { sessionId: 'blank-sid-new', status: 'created' as const, resumeFailed: true }
    },
    prompt: async () => { prompted = true; return {} },
    cancelSession: () => {},
    closeSession: async () => {},
  }) as unknown as AcpProcess

  const pool = {
    acquireProcess: () => proc,
    withSessionClaim: async <T>(_sid: string, _signal: AbortSignal | undefined, fn: () => Promise<T>) => fn(),
    releaseSessionOwnership: async () => 0,
    assertGeneration: () => {},
    retireSession: async (_p: AcpProcess, sid: string) => { retired.push(sid) },
    openingFailed: () => {},
  } as unknown as AcpSessionPool

  const { deps, input, slot } = makeFakeDepsAndInput()
  const rec = await runAcpAttempt(pool, deps, input, slot)
  assert.ok(rec !== null)
  await rec.whenSettled()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(prompted, false, 'must never prompt a blank rebuilt session during compactionResume')
  assert.deepEqual(retired, ['blank-sid-new'])
})
