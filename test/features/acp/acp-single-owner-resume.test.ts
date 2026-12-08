import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { defaultConfig } from '../../../src/common/types.ts'
import type { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import { releaseOtherSessionHolders } from '../../../src/features/acp/pool-policy.ts'
import { runAcpAttempt } from '../../../src/features/acp/run-attempt.ts'
import { AgyAdapter } from '../../../src/host/adapter.ts'
import { ModelCatalog } from '../../../src/host/models.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'

interface FakeProc {
  pid: number
  open: Set<string>
  alive: boolean
  activePrompt: boolean
  cancelled: string[]
  closedSessions: string[]
  processClosed: boolean
  events: string[]
  proc: AcpProcess
}

function makeFakeProc(pid: number, events: string[], opts: { closeDelayMs?: number } = {}): FakeProc {
  const ee = new EventEmitter()
  const state: FakeProc = {
    pid,
    open: new Set<string>(),
    alive: true,
    activePrompt: false,
    cancelled: [],
    closedSessions: [],
    processClosed: false,
    events,
    proc: ee as unknown as AcpProcess,
  }
  Object.assign(ee, {
    pid,
    isBusy: false,
    lastUsedAt: Date.now(),
    get sessionCount() { return state.open.size },
    isAlive: () => state.alive,
    hasActivePrompt: () => state.activePrompt,
    hasOpenSession: (sid: string) => state.open.has(sid),
    cancelSession: (sid: string) => {
      state.cancelled.push(sid)
      events.push(`p${pid}:cancel:${sid}`)
    },
    closeSession: async (sid: string) => {
      state.open.delete(sid)
      state.closedSessions.push(sid)
      events.push(`p${pid}:close:${sid}`)
      if (opts.closeDelayMs) await new Promise((r) => setTimeout(r, opts.closeDelayMs))
    },
    openSession: async (req: { resumeId?: string }) => {
      const sid = req.resumeId ?? `new-${pid}`
      state.open.add(sid)
      events.push(`p${pid}:open:${sid}`)
      return { sessionId: sid, status: req.resumeId ? 'resumed' : 'created', resumeFailed: false }
    },
    prompt: async (req: { onUpdate?: (u: Record<string, unknown>) => void }) => {
      events.push(`p${pid}:prompt`)
      req.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return { stopReason: 'end_turn', text: 'ok' }
    },
    subscribeSession: () => () => undefined,
    stderrOffset: () => 0,
    readStderrSince: () => '',
    logOffset: () => 0,
    readLogSince: () => '',
    setPermissionHandler: () => () => undefined,
    close: () => {
      state.alive = false
      state.processClosed = true
      events.push(`p${pid}:proc-close`)
      ee.emit('exit', 0, null)
    },
  })
  return state
}

test('releaseSessionOwnership cancels and closes the previous resident holder when pool key drifts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-single-owner-'))
  const events: string[] = []
  const fakes: FakeProc[] = []
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: defaultConfig,
    strays: null,
    createProcess: () => {
      const fake = makeFakeProc(100 + fakes.length, events)
      fakes.push(fake)
      return fake.proc
    },
  })
  try {
    const unscoped = pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
    const scoped = pool.acquireProcess({
      bin: 'agy',
      cwd: dir,
      mode: 'auto',
      sandbox: false,
      agent: '',
      sessionKey: 'dsh-s1',
      env: { DSH_MCP_ROUTE: 'route-1' },
    })
    assert.notEqual(unscoped, scoped)
    fakes[0]!.open.add('conv-shared')
    fakes[0]!.open.add('conv-other')

    const released = await pool.releaseSessionOwnership('conv-shared', scoped)
    assert.equal(released, 1)
    assert.deepEqual(fakes[0]!.cancelled, ['conv-shared'])
    assert.deepEqual(fakes[0]!.closedSessions, ['conv-shared'])
    assert.equal(fakes[0]!.open.has('conv-shared'), false)
    assert.equal(fakes[0]!.open.has('conv-other'), true, 'unrelated sessions on the old process stay open')
    assert.equal(fakes[0]!.processClosed, false)
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('releaseSessionOwnership also releases a draining holder and closes it once empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-single-owner-drain-'))
  const events: string[] = []
  const fakes: FakeProc[] = []
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: defaultConfig,
    strays: null,
    createProcess: () => {
      const fake = makeFakeProc(200 + fakes.length, events)
      fakes.push(fake)
      return fake.proc
    },
  })
  try {
    const first = pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
    fakes[0]!.open.add('conv-draining')
    const releasePin = pool.retainSession('conv-draining', 'dsh-s2')
    pool.evictAccount(undefined, false)
    assert.equal(pool.status().drainingProcesses, 1)

    const replacement = pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
    assert.notEqual(replacement, first)

    const released = await pool.releaseSessionOwnership('conv-draining', replacement)
    assert.equal(released, 1)
    assert.deepEqual(fakes[0]!.cancelled, ['conv-draining'])
    assert.deepEqual(fakes[0]!.closedSessions, ['conv-draining'])
    assert.equal(pool.status().drainingProcesses, 0, 'empty draining peer closes immediately after handoff')
    assert.equal(fakes[0]!.processClosed, true)
    releasePin()
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runAcpAttempt releases previous holder strictly before calling openSession(resumeId) on the new process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-single-owner-attempt-'))
  const events: string[] = []
  const fakes: FakeProc[] = []
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: defaultConfig,
    strays: null,
    createProcess: () => {
      const fake = makeFakeProc(300 + fakes.length, events, { closeDelayMs: 25 })
      fakes.push(fake)
      return fake.proc
    },
  })
  try {
    // Turn 1 landed in an unscoped shared peer and still holds conv-83e4 open.
    pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
    fakes[0]!.open.add('conv-83e4')

    const store = new SessionStore(join(dir, 'sessions.json'))
    const runs = new RunRegistry()
    const slot = {
      armHandoff: () => ({ onFirstEvent: () => undefined }),
      releaseOnce: () => undefined,
    }
    const rec = await runAcpAttempt(
      pool,
      {
        runs,
        store,
        acquire: async () => () => undefined,
        clearInFlightPrompt: () => undefined,
        registerActiveRun: () => undefined,
        unregisterActiveRun: () => undefined,
        isSuperseded: () => false,
        noteNetworkFailure: () => 1,
        clearNetworkStreak: () => undefined,
        dropFailoverBudget: () => undefined,
        clearRateLimitFailover: () => undefined,
        sharesSingleEgress: () => false,
        lastAccountSpawnTime: new Map(),
        minSpawnIntervalMs: 0,
      },
      {
        cfg: defaultConfig(),
        bin: 'agy',
        permissionMode: 'auto',
        sessionKey: 'dsh-46d8',
        workspaceRoot: dir,
        isAux: false,
        isBackgroundAux: false,
        prompt: 'continue',
        model: 'gemini-4-neon',
        activeModel: 'gemini-4-neon',
        addDirs: [],
        persistBinding: true,
        binding: { conversationId: 'conv-83e4', lastMessageCount: 1, updatedAt: Date.now(), cwd: dir },
        messages: [{ role: 'user', content: [{ type: 'text', text: 'continue' }] }] as unknown as Message[],
        newlySentImageIds: [],
        sessionAccountKey: 'dsh-46d8:primary',
        family: 'google',
        bridgeRoute: 'route-after-bridge-ready',
        account: undefined,
        effort: undefined,
        signal: undefined,
        agyOnEvent: undefined,
      },
      slot as never,
    )
    assert.ok(rec !== null)
    await rec.whenSettled()
    const cancelIdx = events.indexOf('p300:cancel:conv-83e4')
    const closeIdx = events.indexOf('p300:close:conv-83e4')
    const openIdx = events.indexOf('p301:open:conv-83e4')
    assert.ok(cancelIdx >= 0 && closeIdx > cancelIdx && openIdx > closeIdx, `expected cancel -> close -> open order, got: ${events.join(', ')}`)
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('releaseOtherSessionHolders bounds wait when a wedged peer never resolves closeSession', async () => {
  const wedged = {
    pid: 999,
    isAlive: () => true,
    hasOpenSession: (sid: string) => sid === 'conv-stuck',
    cancelSession: () => undefined,
    closeSession: () => new Promise<void>(() => undefined),
  }
  const started = Date.now()
  const released = await releaseOtherSessionHolders([wedged], 'conv-stuck', { closeTimeoutMs: 40 })
  assert.equal(released, 1)
  assert.ok(Date.now() - started < 500, 'bounded close timeout must prevent indefinite hangs')
})

test('AgyAdapter.stream waits for in-flight MCP bridge startup before entering a bridge step', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-ready-'))
  const order: string[] = []
  let resolveReady!: () => void
  const ready = new Promise<void>((resolve) => { resolveReady = resolve })
  const cfg = { ...defaultConfig(), mcpBridge: true }
  const adapter = new AgyAdapter({
    getConfig: () => cfg,
    catalog: new ModelCatalog(async () => ({ stdout: '', stderr: '' }), cfg.fallbackModels, 60_000),
    store: new SessionStore(join(dir, 'sessions.json')),
    runs: new RunRegistry(),
    bin: () => null,
    acquire: async () => () => undefined,
    waitForBridgeReady: async () => {
      order.push('wait:start')
      await ready
      order.push('wait:done')
    },
    enterBridgeStep: () => {
      order.push('enterBridgeStep')
      return undefined
    },
  })
  try {
    setTimeout(() => resolveReady(), 20)
    try {
      for await (const _chunk of adapter.stream({ provider: 'antigravity', model: 'gemini-4-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as unknown as Message[] })) {
        // stream terminates with AGY_NOT_INSTALLED once bridge readiness finishes
      }
    } catch {
      // expected AGY_NOT_INSTALLED when bin() returns null
    }
    assert.deepEqual(order.slice(0, 3), ['wait:start', 'wait:done', 'enterBridgeStep'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
