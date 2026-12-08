// Regression tests for Phase 0-C / 1-C engine, ACP, lifecycle, and I/O hardening.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import { ActiveRunTracker } from '../../../src/host/active-runs.ts'
import { askQuestionsOfCall, mapAgyQuestions } from '../../../src/host/dsh-ask.ts'
import { readJsonBody } from '../../../src/host/read-json-body.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { Semaphore } from '../../../src/host/service-helpers.ts'
import { applyAcpSessionConfig, restoreAcpSession } from '../../../src/features/acp/session-ops.ts'
import { runAcpTurn } from '../../../src/features/acp/turn.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import { runAgyAttempt } from '../../../src/provider/attempt-outcome.ts'
import { extractAttemptBackgroundSignals } from '../../../src/features/background/schedule-parse.ts'
import type { AcpProcess } from '../../../src/features/acp/client.ts'
import type { AttemptDeps, AttemptInput } from '../../../src/provider/attempt.ts'
import type { Message } from '@deepseek-ai/dsh-llm'

test('Phase 0-C: runAgyAttempt does not leak an unsettled CLI RunRecording on ACP turns', async () => {
  const runs = new RunRegistry()
  const acpRec = runs.create()
  acpRec.settle(null)
  const deps = {
    acquire: async () => () => {},
    runs,
    store: { get: () => undefined, set: () => {}, delete: () => {}, all: () => ({}), clear: () => {} },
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
    runAcp: async () => acpRec,
  } as unknown as AttemptDeps
  const input: AttemptInput = {
    cfg: { ...defaultConfig(), transport: 'acp' },
    bin: 'agy',
    permissionMode: 'skip',
    sessionKey: 's1',
    isAux: false,
    account: undefined,
    prompt: 'hello',
    model: 'gemini-4-neon',
    activeModel: 'gemini-4-neon',
    effort: '',
    addDirs: [],
    persistBinding: false,
    binding: undefined,
    messages: [],
    newlySentImageIds: [],
    sessionAccountKey: 's1',
    family: 'google',
    signal: undefined,
    agyOnEvent: undefined,
    workspaceRoot: process.cwd(),
  }
  const gen = runAgyAttempt(deps, input)
  let step = await gen.next()
  while (!step.done) step = await gen.next()
  assert.equal(step.value, acpRec)
  // Only the single settled ACP recording exists; zero leaked unsettled CLI recordings.
  assert.equal(runs.size, 1)
})

test('Phase 0-C: ActiveRunTracker keeps preempted run1 superseded even after run2 unregisters', () => {
  const tracker = new ActiveRunTracker()
  const runs = new RunRegistry()
  const run1 = runs.create()
  const run2 = runs.create()
  tracker.register('s1', run1)
  tracker.register('s1', run2)
  tracker.unregister('s1', run2)
  assert.equal(tracker.isSuperseded('s1', run1), true)
  assert.equal(tracker.isSuperseded('s1', run2), false)
})

test('Phase 0-C: applyAcpSessionConfig resets plan -> skip back to default and never caches failed RPCs', async () => {
  const calls: Array<[string, Record<string, unknown>]> = []
  let failModel = true
  const host = {
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params])
      if (method === 'session/set_config_option' && params.configId === 'model' && failModel) {
        throw new Error('rpc failed')
      }
      return {}
    },
    subscribeSession: () => () => {},
    rememberModels: () => {},
    closeSession: async () => {},
    sessionModelsFor: () => undefined,
  }
  const s1 = await applyAcpSessionConfig(host, 'sid-1', undefined, { mode: 'plan', model: 'gemini-4-neon', effort: 'high' })
  assert.equal(s1.mode, 'plan')
  assert.equal(s1.model, '', 'failed model RPC must NOT be cached as applied')

  failModel = false
  const s2 = await applyAcpSessionConfig(host, 'sid-1', s1, { mode: 'skip', model: 'gemini-4-neon', effort: 'high' })
  assert.equal(s2.mode, 'skip')
  assert.equal(s2.model, 'gemini-4-neon')
  assert.ok(
    calls.some(([m, p]) => m === 'session/set_mode' && p.modeId === 'default'),
    'leaving plan back to skip must send session/set_mode default',
  )
})

test('Phase 0-C: restoreAcpSession passes additionalDirectories and closes empty session/load', async () => {
  const closed: string[] = []
  let seenResumeAddDirs: unknown
  const host = {
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === 'session/resume') {
        seenResumeAddDirs = params.additionalDirectories
        throw new Error('-32603 not found')
      }
      return { sessionId: 'empty-sid' }
    },
    subscribeSession: () => () => {},
    rememberModels: () => {},
    closeSession: async (sid: string) => { closed.push(sid) },
    sessionModelsFor: () => undefined,
  }
  const restored = await restoreAcpSession(host, 'old-sid', '/ws', ['/extra'])
  assert.equal(restored, null)
  assert.deepEqual(seenResumeAddDirs, ['/extra'])
  assert.deepEqual(closed, ['empty-sid'])
})

test('Phase 0-C: AcpSessionPool bounds bridged scoped processes at maxScopedProcesses', () => {
  const closed: number[] = []
  let seq = 0
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    maxProcesses: 1,
    maxScopedProcesses: 2,
    createProcess: () => {
      const id = ++seq
      let alive = true
      return {
        pid: 100 + id,
        isAlive: () => alive,
        isBusy: false,
        hasActivePrompt: () => false,
        hasOpenSession: () => false,
        sessionCount: 0,
        lastUsedAt: 1000 + id,
        advertisedCommands: [],
        once: () => {},
        close: () => { alive = false; closed.push(id) },
      } as unknown as AcpProcess
    },
  })
  for (const route of ['r1', 'r2', 'r3']) {
    pool.acquireProcess({
      bin: 'agy',
      cwd: '/ws',
      env: { DSH_MCP_ROUTE: route },
      mode: 'skip',
      sandbox: false,
      agent: '',
    })
  }
  assert.equal(pool.status().activeProcesses, 2)
  assert.deepEqual(closed, [1])
  pool.dispose()
})

test('Phase 0-C: runAcpTurn external keepalive refreshes idle timer', async () => {
  let keepalive: (() => void) | undefined
  let resolveRpc!: (v: Record<string, unknown>) => void
  const host = {
    subscribeSession: () => () => {},
    cancelSession: () => {},
    request: () => new Promise<Record<string, unknown>>((r) => { resolveRpc = r }),
  }
  const p = runAcpTurn(host, {
    sessionId: 's',
    text: 'hi',
    timeoutMs: 80,
    idleTimeoutMs: 80,
    onKeepaliveReady: (fn) => { keepalive = fn },
    onUpdate: () => {},
  })
  await new Promise((r) => setTimeout(r, 45))
  keepalive?.()
  await new Promise((r) => setTimeout(r, 45))
  keepalive?.()
  resolveRpc({ stopReason: 'end_turn' })
  const res = await p
  assert.equal(res.stopReason, 'end_turn')
})

test('Phase 0-C: Semaphore double-release is idempotent, readJsonBody settles on abort, schedule-parse retracts failed schedules', async () => {
  const sem = new Semaphore(() => 1)
  const r1 = await sem.acquire()
  r1()
  r1() // double release must not underflow
  let secondGranted = false
  const r2 = await sem.acquire()
  const p3 = sem.acquire().then((rel) => { secondGranted = true; rel() })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(secondGranted, false, 'double-release must not bypass max=1')
  r2()
  await p3
  assert.equal(secondGranted, true)

  const fakeReq = new EventEmitter()
  const bodyPromise = readJsonBody(fakeReq)
  fakeReq.emit('aborted')
  const body = await bodyPromise
  assert.equal(body.invalid, true)

  // Failed schedule update retracts earlier ACTIVE schedule with same stepKey.
  const runs = new RunRegistry()
  const rec = runs.create()
  rec.append({ kind: 'step', stepKey: 's1', stepKind: 'tool', text: '', state: 'RUNNING', tool: { name: 'schedule', args: { DurationSeconds: 60, Prompt: 'check' } }, raw: {} })
  rec.append({ kind: 'step', stepKey: 's1', stepKind: 'tool', text: '', state: 'ERROR', tool: { name: 'schedule', args: { DurationSeconds: 60, Prompt: 'check' } }, raw: {} })
  const signals = extractAttemptBackgroundSignals(rec)
  assert.equal(signals.schedules.length, 0)
})

test('Phase 0-C: dsh-ask preserves structured object options and extracts questions from PTC run_code', () => {
  const mapped = mapAgyQuestions({
    questions: [{
      question: 'Pick a color',
      options: [{ label: 'Red', description: 'Warm' }, 'Blue'],
    }],
  })
  assert.deepEqual(mapped?.[0]?.options, [{ label: 'Red', description: 'Warm' }, { label: 'Blue' }])

  const msgs = [{
    role: 'assistant',
    content: [{
      type: 'tool-call',
      id: 'agytc-bridge-ask-1',
      name: 'run_code',
      arguments: JSON.stringify({
        code: 'await ask_user_question({"questions":[{"id":"q1","question":"Continue?"}]})',
      }),
    }],
  }] as unknown as Message[]
  const extracted = askQuestionsOfCall('agytc-bridge-ask-1', msgs)
  assert.equal(extracted?.[0]?.question, 'Continue?')
})

test('issue #319: plan mode fails closed when ACP session/set_mode is rejected', async () => {
  const calls: string[] = []
  const host = {
    request: async (method: string) => {
      calls.push(method)
      if (method === 'session/set_mode') throw new Error('unsupported mode')
      return {}
    },
    subscribeSession: () => () => {},
    rememberModels: () => {},
    closeSession: async () => {},
    sessionModelsFor: () => undefined,
  }
  await assert.rejects(
    applyAcpSessionConfig(host, 'sid-plan', undefined, { mode: 'plan', model: '', effort: '' }),
    /plan mode|set_mode/i,
    'a read-only contract must never silently fall back to a writable mode',
  )
  assert.deepEqual(calls, ['session/set_mode'])
})
