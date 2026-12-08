import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { defaultConfig, Err, type PermissionMode } from '../../../src/common/types.ts'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import {
  AcpSessionHandoffError,
  releaseOtherSessionHolders,
  SessionClaimLock,
} from '../../../src/features/acp/session-handoff.ts'
import { runAcpAttempt } from '../../../src/features/acp/run-attempt.ts'
import { AgyAdapter } from '../../../src/host/adapter.ts'
import { createBridgeReadyGate } from '../../../src/host/bridge-ready.ts'
import { teardownBridgeState, type BridgeRegistryState } from '../../../src/host/mcp-bridge.ts'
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

function makeFakeProc(
  pid: number,
  events: string[],
  opts: { closeDelayMs?: number; openDelayMs?: number; closeConfirmedResult?: boolean; closeReject?: boolean } = {},
): FakeProc {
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
    isAlive: () => state.alive,
    hasActivePrompt: () => state.activePrompt,
    hasOpenSession: (sid: string) => state.open.has(sid),
    cancelSession: (sid: string) => {
      state.cancelled.push(sid)
      events.push(`p${pid}:cancel:${sid}`)
    },
    closeSessionConfirmed: async (sid: string, _timeoutMs?: number, signal?: AbortSignal) => {
      events.push(`p${pid}:close-start:${sid}`)
      if (opts.closeDelayMs) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, opts.closeDelayMs)
          signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
        })
      }
      if (signal?.aborted) throw new Error('aborted')
      if (opts.closeReject) throw new Error('close rpc failed')
      if (opts.closeConfirmedResult === false) {
        events.push(`p${pid}:close-unresolved:${sid}`)
        return false
      }
      state.open.delete(sid)
      state.closedSessions.push(sid)
      events.push(`p${pid}:close:${sid}`)
      return true
    },
    closeSession: async (sid: string) => {
      state.open.delete(sid)
      state.closedSessions.push(sid)
      events.push(`p${pid}:close:${sid}`)
    },
    openSession: async (req: { resumeId?: string }) => {
      const sid = req.resumeId ?? `new-${pid}`
      events.push(`p${pid}:open-start:${sid}`)
      if (opts.openDelayMs) await new Promise((r) => setTimeout(r, opts.openDelayMs))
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
  Object.defineProperty(ee, 'sessionCount', { get: () => state.open.size, enumerable: true })
  return state
}

function makeAttemptDeps(store: SessionStore, runs: RunRegistry) {
  return {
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
    lastAccountSpawnTime: new Map<string, number>(),
    minSpawnIntervalMs: 0,
  }
}

function makeAttemptInput(dir: string, overrides: Record<string, unknown> = {}) {
  return {
    cfg: defaultConfig(),
    bin: 'agy',
    permissionMode: 'auto' as PermissionMode,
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
    family: 'google' as const,
    account: undefined,
    effort: undefined,
    signal: undefined,
    agyOnEvent: undefined,
    ...overrides,
  }
}

function makeSlot() {
  return {
    armHandoff: () => ({ onFirstEvent: () => undefined }),
    releaseOnce: () => undefined,
  }
}

/** Write a minimal mock ACP stdio server script for real `AcpProcess` tests. */
function writeMockAcpServer(dir: string): string {
  const script = join(dir, 'mock-acp-handoff.mjs')
  const code = `#!/usr/bin/env node
import readline from 'node:readline'
const mode = process.env.MOCK_HANDOFF_MODE || 'normal'
const rl = readline.createInterface({ input: process.stdin })
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const activePrompts = new Map()
let resumeCount = 0
const permissionOutcomes = []

rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method) {
    // Response to server->client session/request_permission
    permissionOutcomes.push(msg.result?.outcome)
    return
  }
  const { id, method, params = {} } = msg
  if (method === 'initialize') {
    write({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } })
    return
  }
  if (method === 'session/resume') {
    resumeCount += 1
    setTimeout(() => {
      write({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId, resumeCount } })
    }, 30)
    return
  }
  if (method === 'session/set_mode' || method === 'session/set_config_option') {
    write({ jsonrpc: '2.0', id, result: {} })
    return
  }
  if (method === 'session/prompt') {
    activePrompts.set(params.sessionId, id)
    if (mode === 'active-prompt-late-perm') {
      // Hold prompt until cancelled
      return
    }
    if (mode === 'pre-close-deferred-perm') {
      // Emit a permission request BEFORE close starts; prompt settles once permission is answered.
      write({
        jsonrpc: '2.0',
        id: 'perm-pre-1',
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: { title: 'run_command' },
          options: [
            { optionId: 'allow-once', kind: 'allow_once', name: 'Allow' },
            { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      })
      return
    }
    write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }
  if (method === 'session/cancel') {
    const pid = activePrompts.get(params.sessionId)
    if (pid !== undefined) {
      activePrompts.delete(params.sessionId)
      if (mode === 'active-prompt-late-perm') {
        // Emit a late permission request right during cancel before prompt finishes
        write({
          jsonrpc: '2.0',
          id: 'perm-late-1',
          method: 'session/request_permission',
          params: {
            sessionId: params.sessionId,
            toolCall: { title: 'run_command' },
            options: [
              { optionId: 'allow-once', kind: 'allow_once', name: 'Allow' },
              { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
            ],
          },
        })
      }
      setTimeout(() => {
        write({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } })
      }, 30)
    }
    return
  }
  if (method === 'test/emit_perm') {
    write({
      jsonrpc: '2.0',
      id: 'perm-post-' + permissionOutcomes.length,
      method: 'session/request_permission',
      params: {
        sessionId: params.sessionId,
        toolCall: { title: 'run_command' },
        options: [
          { optionId: 'allow-once', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
        ],
      },
    })
    write({ jsonrpc: '2.0', id, result: { ok: true } })
    return
  }
  if (method === 'session/close') {
    if (mode === 'close-error') {
      write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'internal close error' } })
      return
    }
    if (mode === 'close-hang') {
      return
    }
    write({ jsonrpc: '2.0', id, result: { ok: true } })
    return
  }
  if (method === 'test/stats') {
    write({ jsonrpc: '2.0', id, result: { resumeCount, permissionOutcomes } })
    return
  }
  if (id !== undefined) write({ jsonrpc: '2.0', id, result: {} })
})
`
  writeFileSync(script, code, 'utf8')
  return script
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
      bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '',
      sessionKey: 'dsh-s1', env: { DSH_MCP_ROUTE: 'route-1' },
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
    assert.equal(pool.status().drainingProcesses, 0, 'empty draining peer closes immediately after handoff')
    assert.equal(fakes[0]!.processClosed, true)
    releasePin()
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unresolved close on multi-session peer aborts handoff with BUSY and never resumes or falls back to CLI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-single-owner-unresolved-'))
  const events: string[] = []
  const fakes: FakeProc[] = []
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: defaultConfig,
    strays: null,
    createProcess: () => {
      const fake = makeFakeProc(350 + fakes.length, events, { closeConfirmedResult: false })
      fakes.push(fake)
      return fake.proc
    },
  })
  try {
    pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
    fakes[0]!.open.add('conv-83e4')
    fakes[0]!.open.add('conv-sibling')

    const store = new SessionStore(join(dir, 'sessions.json'))
    const rec = await runAcpAttempt(
      pool,
      makeAttemptDeps(store, new RunRegistry()),
      makeAttemptInput(dir, { bridgeRoute: 'route-after-bridge' }),
      makeSlot() as never,
    )
    assert.ok(rec !== null, 'must fail closed instead of returning null for CLI -p fallback')
    await rec.whenSettled()
    assert.equal(rec.failureInfo?.code, Err.BUSY)
    assert.equal(events.some((e) => e.startsWith('p351:open')), false, 'target process must never resume when ownership is unresolved')
    assert.equal(fakes[0]!.processClosed, false, 'multi-session peer must not be killed to protect sibling sessions')
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unresolved close on isolated single-session peer forcibly terminates it before resuming on target', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-single-owner-forcekill-'))
  const events: string[] = []
  const fakes: FakeProc[] = []
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: defaultConfig,
    strays: null,
    createProcess: () => {
      const fake = makeFakeProc(360 + fakes.length, events, { closeConfirmedResult: false })
      fakes.push(fake)
      return fake.proc
    },
  })
  try {
    pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
    fakes[0]!.open.add('conv-83e4') // isolated: only this session

    const store = new SessionStore(join(dir, 'sessions.json'))
    const rec = await runAcpAttempt(
      pool,
      makeAttemptDeps(store, new RunRegistry()),
      makeAttemptInput(dir, { bridgeRoute: 'route-after-bridge' }),
      makeSlot() as never,
    )
    assert.ok(rec !== null)
    await rec.whenSettled()
    assert.equal(rec.failureInfo, null)
    assert.equal(fakes[0]!.processClosed, true, 'isolated wedged holder must be forcibly terminated')
    assert.ok(events.indexOf('p360:proc-close') < events.indexOf('p361:open-start:conv-83e4'))
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('concurrent resumes on two pool keys serialize atomically via withSessionClaim without overlapping opens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-single-owner-race-'))
  const events: string[] = []
  const fakes: FakeProc[] = []
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: defaultConfig,
    strays: null,
    createProcess: () => {
      const fake = makeFakeProc(400 + fakes.length, events, { openDelayMs: 35, closeDelayMs: 15 })
      fakes.push(fake)
      return fake.proc
    },
  })
  try {
    const store = new SessionStore(join(dir, 'sessions.json'))
    const deps = makeAttemptDeps(store, new RunRegistry())
    const [recA, recB] = await Promise.all([
      runAcpAttempt(pool, deps, makeAttemptInput(dir, { sessionKey: 'dsh-a', bridgeRoute: 'r-a' }), makeSlot() as never),
      runAcpAttempt(pool, deps, makeAttemptInput(dir, { sessionKey: 'dsh-b', bridgeRoute: 'r-b' }), makeSlot() as never),
    ])
    assert.ok(recA !== null && recB !== null)
    await Promise.all([recA.whenSettled(), recB.whenSettled()])
    const openDoneA = events.indexOf('p400:open:conv-83e4')
    const closeStartA = events.indexOf('p400:close-start:conv-83e4')
    const closeDoneA = events.indexOf('p400:close:conv-83e4')
    const openStartB = events.indexOf('p401:open-start:conv-83e4')
    assert.ok(
      openDoneA >= 0 && closeStartA > openDoneA && closeDoneA > closeStartA && openStartB > closeDoneA,
      `expected strict open(A) -> close(A) -> open(B) serialization, got: ${events.join(', ')}`,
    )
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('abort during handoff stops before target openSession and unblocks queued claim waiters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-single-owner-abort-'))
  const events: string[] = []
  const fakes: FakeProc[] = []
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: defaultConfig,
    strays: null,
    createProcess: () => {
      const fake = makeFakeProc(450 + fakes.length, events, { closeDelayMs: 120 })
      fakes.push(fake)
      return fake.proc
    },
  })
  try {
    pool.acquireProcess({ bin: 'agy', cwd: dir, mode: 'auto', sandbox: false, agent: '' })
    fakes[0]!.open.add('conv-83e4')
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 20)
    const store = new SessionStore(join(dir, 'sessions.json'))
    const rec = await runAcpAttempt(
      pool,
      makeAttemptDeps(store, new RunRegistry()),
      makeAttemptInput(dir, { bridgeRoute: 'r-abort', signal: ac.signal }),
      makeSlot() as never,
    )
    assert.ok(rec !== null)
    await rec.whenSettled()
    assert.equal(rec.failureInfo?.kind, 'aborted')
    assert.equal(events.some((e) => e.startsWith('p451:open')), false, 'aborted handoff must not resume on target')

    // Queued waiter abort must exit immediately without stalling a third waiter.
    const lock = new SessionClaimLock()
    let releaseFirst!: () => void
    const firstDone = lock.run('s1', undefined, () => new Promise<void>((r) => { releaseFirst = r }))
    const ac2 = new AbortController()
    const secondP = lock.run('s1', ac2.signal, async () => 'second')
    const thirdP = lock.run('s1', undefined, async () => 'third')
    ac2.abort()
    await assert.rejects(secondP, /aborted/)
    releaseFirst()
    await firstDone
    assert.equal(await thirdP, 'third')
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('real AcpProcess: closing active prompt fails closed on late permission requests across auto/skip modes and rejects unresolved close', { timeout: 10_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-real-acp-handoff-'))
  const script = writeMockAcpServer(dir)
  try {
    // Platform-portable executable launcher (.cmd on Windows, chmod +x node script on POSIX).
    const launcher = process.platform === 'win32' ? join(dir, 'mock-acp.cmd') : script
    if (process.platform === 'win32') {
      writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8')
    } else {
      chmodSync(launcher, 0o755)
    }

    // 1. Fail-closed permission window during active prompt cancel+close in BOTH auto and skip modes.
    for (const mode of ['auto', 'skip'] as const) {
      const proc = new AcpProcess({
        bin: launcher,
        cwd: dir,
        permissionMode: mode,
        preemptAutoUpdate: false,
        logFile: join(dir, `acp-perm-${mode}.log`),
        env: { ...process.env, MOCK_HANDOFF_MODE: 'active-prompt-late-perm' },
      })
      const exited = once(proc, 'exit')
      try {
        const opened = await proc.openSession({ cwd: dir, resumeId: 'conv-perm', mode })
        assert.equal(opened.sessionId, 'conv-perm')
        const promptP = proc.prompt({ sessionId: 'conv-perm', text: 'do work', timeoutMs: 5_000, onUpdate: () => undefined })
        await new Promise((r) => setTimeout(r, 40))
        const confirmed = await proc.closeSessionConfirmed('conv-perm', 2_000)
        assert.equal(confirmed, true)
        assert.equal(proc.hasOpenSession('conv-perm'), false)
        const promptRes = await promptP
        assert.equal(promptRes.stopReason, 'cancelled')
        const stats = await proc.request('test/stats', {})
        const outcomes = stats.permissionOutcomes as Array<{ outcome?: string }>
        assert.equal(outcomes.length, 1, `expected late permission request in mode=${mode}`)
        assert.equal(outcomes[0]?.outcome, 'cancelled', `late permission request must fail closed in mode=${mode}`)
      } finally {
        proc.close()
        await exited
      }
    }

    // 2. Unresolved session/close RPC error keeps hasOpenSession(sid) true, quarantines cached open, and stays fail-closed.
    {
      const proc = new AcpProcess({
        bin: launcher,
        cwd: dir,
        permissionMode: 'auto',
        preemptAutoUpdate: false,
        logFile: join(dir, 'acp-close-err.log'),
        env: { ...process.env, MOCK_HANDOFF_MODE: 'close-error' },
      })
      const exited = once(proc, 'exit')
      try {
        await proc.openSession({ cwd: dir, resumeId: 'conv-err', mode: 'auto' })
        const confirmed = await proc.closeSessionConfirmed('conv-err', 1_000)
        assert.equal(confirmed, false, 'RPC error on session/close must NOT be treated as confirmed')
        assert.equal(proc.hasOpenSession('conv-err'), true, 'unresolved close must retain open session marker')
        await assert.rejects(
          proc.openSession({ cwd: dir, resumeId: 'conv-err', mode: 'auto' }),
          AcpSessionHandoffError,
          'follow-up cached open after failed close must be rejected instead of clearing tombstone',
        )
        await proc.request('test/emit_perm', { sessionId: 'conv-err' })
        await new Promise((r) => setTimeout(r, 30))
        const stats = await proc.request('test/stats', {})
        const outcomes = stats.permissionOutcomes as Array<{ outcome?: string }>
        assert.equal(outcomes.length, 1)
        assert.equal(outcomes[0]?.outcome, 'cancelled', 'tombstone must remain fail-closed after rejected cached reopen')
      } finally {
        proc.close()
        await exited
      }
    }

    // 3. Real session/close timeout (`close-hang`) returns false, keeps open marker, and quarantines cached open;
    //    forced termination via releaseOtherSessionHolders awaits real OS exit before returning.
    {
      const proc = new AcpProcess({
        bin: launcher,
        cwd: dir,
        permissionMode: 'auto',
        preemptAutoUpdate: false,
        logFile: join(dir, 'acp-close-hang.log'),
        env: { ...process.env, MOCK_HANDOFF_MODE: 'close-hang' },
      })
      try {
        await proc.openSession({ cwd: dir, resumeId: 'conv-hang', mode: 'auto' })
        const confirmed = await proc.closeSessionConfirmed('conv-hang', 80)
        assert.equal(confirmed, false, 'hanging session/close must time out as unresolved')
        assert.equal(proc.hasOpenSession('conv-hang'), true)
        assert.equal(proc.hasExited(), false)
        await assert.rejects(
          proc.openSession({ cwd: dir, resumeId: 'conv-hang', mode: 'auto' }),
          AcpSessionHandoffError,
        )
        // Now release via forceTerminate and confirm real exit is observed before handoff completes.
        const released = await releaseOtherSessionHolders([proc], 'conv-hang', {
          closeTimeoutMs: 60,
          exitTimeoutMs: 4_000,
          forceTerminate: (p) => p.close(),
        })
        assert.equal(released, 1)
        assert.equal(proc.hasExited(), true, 'handoff must not resolve until real OS exit fires')
      } finally {
        if (!proc.hasExited()) {
          proc.close()
          await proc.waitForExit(2_000)
        }
      }
    }

    // 4. Pre-close deferred permission handler resolving allow AFTER close starts must still fail closed.
    {
      const proc = new AcpProcess({
        bin: launcher,
        cwd: dir,
        permissionMode: 'auto',
        preemptAutoUpdate: false,
        logFile: join(dir, 'acp-deferred-perm.log'),
        env: { ...process.env, MOCK_HANDOFF_MODE: 'pre-close-deferred-perm' },
      })
      const exited = once(proc, 'exit')
      try {
        await proc.openSession({ cwd: dir, resumeId: 'conv-def', mode: 'auto' })
        let resolveApproval!: (outcome: { outcome: 'selected'; optionId: string }) => void
        let approvalEntered!: () => void
        const enteredP = new Promise<void>((r) => { approvalEntered = r })
        proc.setPermissionHandler('conv-def', () => {
          approvalEntered()
          return new Promise((resolve) => { resolveApproval = resolve })
        })
        const promptP = proc.prompt({ sessionId: 'conv-def', text: 'trigger approval', timeoutMs: 5_000, onUpdate: () => undefined })
        await enteredP
        // Start closing while DSH approval is still pending; approval then resolves allow AFTER close begins.
        const closeP = proc.closeSessionConfirmed('conv-def', 2_000)
        resolveApproval({ outcome: 'selected', optionId: 'allow-once' })
        assert.equal(await closeP, true)
        await promptP
        const stats = await proc.request('test/stats', {})
        const outcomes = stats.permissionOutcomes as Array<{ outcome?: string; optionId?: string }>
        assert.equal(outcomes.length, 1, 'must send exactly one permission response')
        assert.equal(outcomes[0]?.outcome, 'cancelled', 'pre-close deferred approval must never resolve allow once closing starts')
      } finally {
        proc.close()
        await exited
      }
    }

    // 5. Same-process concurrent openSession({ resumeId }) serializes into a single session/resume RPC.
    {
      const proc = new AcpProcess({
        bin: launcher,
        cwd: dir,
        permissionMode: 'auto',
        preemptAutoUpdate: false,
        logFile: join(dir, 'acp-same-proc.log'),
        env: { ...process.env, MOCK_HANDOFF_MODE: 'normal' },
      })
      const exited = once(proc, 'exit')
      try {
        const [a, b] = await Promise.all([
          proc.openSession({ cwd: dir, resumeId: 'conv-same', mode: 'auto' }),
          proc.openSession({ cwd: dir, resumeId: 'conv-same', mode: 'auto' }),
        ])
        assert.equal(a.status, 'resumed')
        assert.equal(b.status, 'cached')
        const stats = await proc.request('test/stats', {})
        assert.equal(stats.resumeCount, 1, 'same-process concurrent openSession must issue only one session/resume RPC')
      } finally {
        proc.close()
        await exited
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('releaseOtherSessionHolders awaits real exit when alive=false before OS exit and fails if exit times out', async () => {
  // Simulates SIGTERM-ignoring child: close() flips isAlive() to false immediately while OS exit lags.
  const order: string[] = []
  let alive = true
  let exited = false
  const ee = new EventEmitter()
  const slowExitPeer = Object.assign(ee, {
    pid: 777,
    sessionCount: 1,
    isAlive: () => alive,
    hasExited: () => exited,
    hasOpenSession: (sid: string) => sid === 'conv-sigterm',
    cancelSession: () => { order.push('cancel') },
    closeSessionConfirmed: async () => false,
    waitForExit: (ms = 5_000) => new Promise<boolean>((resolve) => {
      if (exited) { resolve(true); return }
      const timer = setTimeout(() => resolve(exited), ms)
      ee.once('exit', () => { clearTimeout(timer); resolve(true) })
    }),
  })
  const released = await releaseOtherSessionHolders([slowExitPeer], 'conv-sigterm', {
    closeTimeoutMs: 30,
    exitTimeoutMs: 500,
    forceTerminate: () => {
      alive = false // mimics AcpProcess.close() flipping alive before killTree finishes
      order.push('force-kill-sent')
      setTimeout(() => {
        exited = true
        order.push('os-exited')
        ee.emit('exit', 0, 'SIGKILL')
      }, 60)
    },
  })
  order.push('handoff-complete')
  assert.equal(released, 1)
  assert.deepEqual(order, ['cancel', 'force-kill-sent', 'os-exited', 'handoff-complete'])

  // If the SIGTERM-ignoring peer still has not exited before exitTimeoutMs, handoff MUST fail closed.
  let hungAlive = true
  const neverExits = {
    pid: 778,
    sessionCount: 1,
    isAlive: () => hungAlive,
    hasExited: () => false,
    hasOpenSession: (sid: string) => sid === 'conv-never-exits',
    cancelSession: () => undefined,
    closeSessionConfirmed: async () => false,
    waitForExit: async (ms = 50) => { await new Promise((r) => setTimeout(r, ms)); return false },
  }
  await assert.rejects(
    releaseOtherSessionHolders([neverExits], 'conv-never-exits', {
      closeTimeoutMs: 20,
      exitTimeoutMs: 40,
      forceTerminate: () => { hungAlive = false },
    }),
    AcpSessionHandoffError,
  )
})

test('releaseOtherSessionHolders throws AcpSessionHandoffError when unresolved without forceTerminate', async () => {
  const wedged = {
    pid: 999,
    sessionCount: 2,
    isAlive: () => true,
    hasOpenSession: (sid: string) => sid === 'conv-stuck',
    cancelSession: () => undefined,
    closeSession: () => new Promise<void>(() => undefined),
  }
  await assert.rejects(
    releaseOtherSessionHolders([wedged], 'conv-stuck', { closeTimeoutMs: 40 }),
    AcpSessionHandoffError,
  )
})

test('BridgeReadyGate handles settle, timeout, abort, failure, and teardownBridgeState with zero leaked waiters', async () => {
  // 1. Timeout detaches waiters cleanly (waiterCount returns to 0 even when never settled).
  const hanging = createBridgeReadyGate()
  const timedOut = await Promise.all([hanging.wait(20), hanging.wait(25)])
  assert.deepEqual(timedOut, [false, false])
  assert.equal(hanging.waiterCount, 0, 'timed-out waiters must unsubscribe cleanly')

  // 2. Abort detaches waiter immediately.
  const ac = new AbortController()
  const abortWait = hanging.wait(5_000, ac.signal)
  assert.equal(hanging.waiterCount, 1)
  ac.abort()
  assert.equal(await abortWait, false)
  assert.equal(hanging.waiterCount, 0)

  // 3. teardownBridgeState settles an in-flight ready gate immediately and clears it.
  const state: BridgeRegistryState = { bridge: null, ready: createBridgeReadyGate(), restores: [] }
  const waiter = state.ready!.wait(5_000)
  assert.equal(state.ready!.waiterCount, 1)
  await teardownBridgeState(state)
  assert.equal(await waiter, true, 'teardown must wake pending readiness waiters')
  assert.equal(state.ready, null)

  // 4. AgyAdapter.stream awaits waitForBridgeReady before calling enterBridgeStep.
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-ready-'))
  const order: string[] = []
  const gate = createBridgeReadyGate()
  const cfg = { ...defaultConfig(), mcpBridge: true }
  const adapter = new AgyAdapter({
    getConfig: () => cfg,
    catalog: new ModelCatalog(async () => ({ stdout: '', stderr: '' }), cfg.fallbackModels, 60_000),
    store: new SessionStore(join(dir, 'sessions.json')),
    runs: new RunRegistry(),
    bin: () => null,
    acquire: async () => () => undefined,
    waitForBridgeReady: async (signal) => {
      order.push('wait:start')
      await gate.wait(500, signal)
      order.push('wait:done')
    },
    enterBridgeStep: () => {
      order.push('enterBridgeStep')
      return undefined
    },
  })
  try {
    setTimeout(() => gate.settle(), 20)
    try {
      for await (const _chunk of adapter.stream({ provider: 'antigravity', model: 'gemini-4-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as unknown as Message[] })) {
        // terminates with AGY_NOT_INSTALLED
      }
    } catch { /* expected */ }
    assert.deepEqual(order.slice(0, 3), ['wait:start', 'wait:done', 'enterBridgeStep'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
