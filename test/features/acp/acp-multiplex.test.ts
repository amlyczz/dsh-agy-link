import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import { runAcpAttempt } from '../../../src/features/acp/run-attempt.ts'
import { bindAttemptRoute, configureRouteEnv, reachedRouteLimit, hasSharedAttempt } from '../../../src/features/acp/session-routes.ts'
import { acpSessionServer } from '../../../src/host/acp-session-route.ts'
import { BridgeSteps } from '../../../src/host/bridge-steps.ts'
import { mcpServerKey, startMcpBridge } from '../../../src/host/mcp-bridge.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import type { AttemptDeps } from '../../../src/provider/attempt.ts'
import { FIXTURES_DIR, REPO_ROOT } from '../../helpers/paths.ts'
import { sandboxEnv } from '../../helpers/sandbox-env.ts'

async function harness(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'acp-mux-'))
  const restore = sandboxEnv(home)
  const steps = new BridgeSteps()
  const calls: string[] = []
  const bridge = await startMcpBridge({
    bridgeScript: join(REPO_ROOT, 'src/host/bridge.mjs'), allowlist: () => '',
    resolveStep: route => steps.resolve(route), callRebindWaitMs: 60_000,
    tools: () => ({
      schemas: () => [],
      execute: async ({ agent, calls: requests }) => {
        const id = (agent as { session: { id: string } }).session.id
        calls.push(id + '/' + requests[0]!.name)
        return { results: requests.map(r => ({ callId: r.id, result: { text: id } })) }
      },
    }),
  })
  t.after(async () => {
    await bridge.close()
    restore()
    rmSync(home, { recursive: true, force: true })
  })
  function seat(id: string) {
    const agent = { session: { id } }
    const schema = { name: id, description: id, parameters: { type: 'object' } }
    return (key: string) => {
      // Each invocation starts a new turn, even when the account token is reused.
      const signal = new AbortController().signal
      steps.capture({ agent, signal, toolSet: { view: () => new Map([[id, schema]]) } })
      const lease = steps.enter(agent, { sessionId: id, tools: [schema], signal }, undefined, bridge.noteToolsChanged)!
      const step = lease.bind(key)
      const server = acpSessionServer(bridge, id, steps.resolve(step))!
      const route = server.env.find(e => e.name === 'DSH_MCP_ROUTE')!.value
      const request = (path: string, tool?: string) => fetch(bridge.url + path, {
        method: tool ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': route },
        ...(tool ? { body: JSON.stringify({ dshName: tool, arguments: {} }) } : {}),
        signal: AbortSignal.timeout(3000),
      })
      const list = async () => (await request('/tools')).json() as Promise<{ tools: { dshName: string }[]; epoch: number }>
      return { lease, step, server, route, request, list, id }
    }
  }
  return { home, steps, bridge, calls, seat }
}

class Peer extends EventEmitter {
  isBusy = false
  active = false
  closed = false
  lastUsedAt = Date.now()
  sessionCount = 0
  hasActivePrompt() { return this.active }
  hasOpenSession(sid: string) { return sid === 'protected' }
  isAlive() { return !this.closed }
  close() { this.closed = true; this.emit('exit') }
}

test('stable route grants only target one listener and revoke independently on close, abort, release and exit', async t => {
  const { bridge, seat, steps } = await harness(t)
  const proc = new Peer() as unknown as AcpProcess
  const seats = Array.from({ length: 16 }, (_, i) => seat('seat' + i))
  const rows = seats.map((open, i) => {
    const s = open('initial')
    const ctrl = new AbortController()
    const grant = bindAttemptRoute(proc, true, [s.server], s.step, bridge.bindProcessRoute, ctrl.signal)
    grant.opened('sid-' + i)
    return { ...s, ctrl, grant }
  })
  assert.equal(new Set(rows.map(r => r.route)).size, 16)
  assert.equal(proc.listenerCount('session-closing'), 1)
  const snapshots = await Promise.all(rows.map(row => row.list()))
  bridge.noteToolsChanged(rows[7]!.step)
  await Promise.all(rows.map(async (row, i) => {
    const { tools, epoch } = await row.list()
    assert.deepEqual(tools.map(tool => tool.dshName), [row.id])
    assert.equal(epoch > snapshots[i]!.epoch, i === 7)
    assert.equal(row.server.name, mcpServerKey(bridge.port, row.id))
    assert.equal(row.server.env.find(e => e.name === 'DSH_MCP_STEP_WAIT_MS')?.value, '0')
  }))
  const first = rows[0]!
  assert.equal(acpSessionServer(bridge, 'wrong-session', steps.resolve(first.step)), undefined)
  assert.notDeepEqual(acpSessionServer(bridge, '', steps.resolve(first.step)), acpSessionServer(bridge, '', steps.resolve(first.step)))
  assert.notDeepEqual(acpSessionServer({ ...bridge }, first.id, steps.resolve(first.step)), first.server)
  proc.emit('session-closing', 'sid-0')
  rows[1]!.ctrl.abort()
  rows[2]!.grant.release()
  rows[3]!.lease.close()
  const next = seats[3]!('initial')
  assert.equal(next.step, rows[3]!.step, 'the host can reuse the same token')
  for (const row of rows.slice(0, 4)) {
    assert.deepEqual((await row.list()).tools, [])
    assert.equal((await row.request('/call', row.id)).status, 403)
  }
  const newGrant = bindAttemptRoute(proc, true, [next.server], next.step, bridge.bindProcessRoute)
  rows[3]!.grant.release()
  assert.equal((await next.request('/call', next.id)).status, 200, 'old cleanup cannot remove a newer binding')
  assert.equal((await rows[4]!.request('/call', 'seat4')).status, 200)
  proc.emit('exit')
  assert.equal((await next.request('/call', next.id)).status, 403)
  assert.deepEqual((await rows[4]!.list()).tools, [])
  newGrant.release()
  next.lease.close()
  for (const row of rows) { row.grant.release(); row.lease.close() }
})

test('only idle shared children recycle after reaching the distinct route bound', async t => {
  const { bridge, seat } = await harness(t)
  const cfg = { ...defaultConfig(), mcpConfigScope: 'acp' as const }
  const peer = new Peer()
  const pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => cfg, strays: null, maxSessionRoutes: 2,
    createProcess: () => peer as unknown as AcpProcess })
  t.after(() => pool.dispose())
  const proc = pool.acquireProcess({ bin: 'agy', cwd: '.', mode: 'skip', sandbox: false, agent: '' })
  const open = (id: string) => {
    const s = seat(id)('initial')
    t.after(() => { s.lease.close() })
    return bindAttemptRoute(proc, true, [s.server], s.step, bridge.bindProcessRoute)
  }
  open('one').release()
  open('one').release()
  assert.equal(pool.evictIdle(), 0, 'descriptor reuse does not increase the count')
  const pending = open('two')
  assert.equal(pool.evictIdle(), 0, 'session/new still in flight')
  peer.isBusy = true
  pending.release()
  assert.equal(pool.evictIdle(), 0)
  peer.isBusy = false
  peer.active = true
  assert.equal(pool.evictIdle(), 0)
  peer.active = false
  const unpin = pool.retainSession('protected')
  peer.emit('idle')
  assert.equal(peer.closed, false)
  unpin()
  peer.emit('idle')
  assert.equal(peer.closed, true)
  assert.equal(pool.status().activeProcesses, 0)
})

test('only the ACP session scope removes ambient session and route credentials', () => {
  const env: NodeJS.ProcessEnv = { DSH_MCP_ROUTE: 'ambient', DSH_MCP_SESSION: 'first', DSH_MCP_SERVER_KEY: 'old' }
  configureRouteEnv(env, false, 'global-route')
  assert.deepEqual(env, { DSH_MCP_ROUTE: 'global-route', DSH_MCP_SESSION: 'first', DSH_MCP_SERVER_KEY: 'old' })
  configureRouteEnv(env, true, 'step')
  assert.deepEqual(env, {})
})

test('eight simultaneous ACP seats use one process and stable descriptors across close/load and step rotation', { timeout: 25_000 }, async t => {
  const { home, bridge, calls, seat } = await harness(t)
  const cfg = { ...defaultConfig(), mcpBridge: true, mcpConfigScope: 'acp' as const, suppressAgyAutoUpdate: false }
  const bin = join(FIXTURES_DIR, 'mock-acp-multiplex.mjs')
  const procs: AcpProcess[] = []
  const pool = new AcpSessionPool({
    bin: () => bin, cfg: () => cfg, strays: null,
    createProcess: opts => {
      const proc = new AcpProcess(opts)
      procs.push(proc)
      return proc
    },
  })
  const store = new SessionStore(join(home, 'sessions.json'))
  const deps: AttemptDeps = {
    acquire: async () => () => {}, runs: new RunRegistry(), store, clearInFlightPrompt() {}, registerActiveRun() {},
    unregisterActiveRun() {}, isSuperseded: () => false, noteNetworkFailure: () => 0, clearNetworkStreak() {},
    dropFailoverBudget() {}, clearRateLimitFailover() {}, sharesSingleEgress: () => false,
    lastAccountSpawnTime: new Map(), minSpawnIntervalMs: 0, bindBridgeRoute: bridge.bindProcessRoute,
  }
  const seats = Array.from({ length: 8 }, (_, i) => seat('seat' + i))
  const first = seats.map(open => open('first'))
  const run = async (s: typeof first[number], method: string) => {
    let text = ''
    const rec = await runAcpAttempt(pool, deps, {
      cfg, bin, permissionMode: 'skip', sessionKey: s.id, workspaceRoot: home, isAux: false, account: undefined,
      prompt: 'check', model: 'gemini-4-neon', activeModel: 'gemini-4-neon', effort: '', addDirs: [],
      bridgeRoute: s.step, persistBinding: true, binding: store.get(s.id), messages: [], newlySentImageIds: [],
      sessionAccountKey: s.id, family: 'google', signal: undefined, sandbox: false, agent: '',
      agyOnEvent: e => { if (e.kind === 'result') text = e.response },
    }, { releaseOnce() {}, armHandoff: () => null }, [s.server])
    assert.ok(rec, 'no CLI fallback')
    await rec.whenSettled()
    assert.equal(text, [s.id, s.id, 200, 403, true, method, false].join('/'))
    assert.deepEqual((await s.list()).tools, [])
    assert.equal((await s.request('/call', s.id)).status, 403)
    s.lease.close()
  }
  try {
    await Promise.all(first.map(s => run(s, 'session/new')))
    assert.equal(procs.length, 1)
    assert.doesNotMatch(pool.status().keys[0]!, /\|(session|scope):/)
    assert.equal(new Set(first.map(s => s.server.name)).size, 8)
    await Promise.all(first.map(s => procs[0]!.closeSession(store.get(s.id)!.conversationId)))
    await Promise.all(seats.map((open, i) => {
      const next = open('second')
      assert.notEqual(next.step, first[i]!.step)
      assert.deepEqual(next.server, first[i]!.server)
      return run(next, 'session/load')
    }))
    assert.equal(procs.length, 1)
    assert.ok(reachedRouteLimit(procs[0]!, 8) && !reachedRouteLimit(procs[0]!, 9))
    assert.deepEqual(calls.sort(), first.flatMap(s => Array(2).fill(s.id + '/' + s.id)).sort())
  } finally {
    const exits = procs.filter(p => p.isAlive()).map(p => once(p, 'exit'))
    pool.dispose()
    await Promise.all(exits)
  }
})

for (const fault of ['unproven', 'empty', 'pending', 'abort'] as const) {
  test('runAcpAttempt isolates ' + fault + ' during a sibling turn and settlement', async t => {
    const { home, seat, bridge } = await harness(t)
    const s = seat('S1')('fault')
    t.after(() => { s.lease.close() })
    const cfg = { ...defaultConfig(), mcpConfigScope: 'acp' as const, suppressAgyAutoUpdate: false }
    const peer = new Peer()
    const controller = new AbortController()
    const sessions = new Set(['S2'])
    const closed: string[] = []
    let pending = false
    let heldAtSettlement = false
    const proc = Object.assign(peer, {
      isBusy: true, active: true, logFilePath: null, advertisedCommands: [],
      stderrOffset: () => 0, readStderrSince: () => '',
      hasOpenSession: (id: string) => sessions.has(id),
      hasPendingPromptFor: (id: string) => id === 'S2' || pending,
      cancelSession: (id: string) => { assert.equal(id, 'S1'); pending = false },
      closeSessionConfirmed: async (id: string) => { closed.push(id); return sessions.delete(id) },
      openSession: async (req: { onOpening: (sid: string) => void }) => {
        sessions.add('S1')
        req.onOpening('S1')
        if (fault === 'unproven') throw new Error('ACP identity unproven: userinfo unavailable')
        if (fault === 'abort') controller.abort()
        return { sessionId: 'S1', status: 'created' }
      },
      prompt: async (opts: { onUpdate: (u: Record<string, unknown>) => void }) => {
        if (fault === 'empty') return { stopReason: 'end_turn' }
        pending = true
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
        return { stopReason: 'end_turn' }
      },
    }) as unknown as AcpProcess
    const pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => cfg, strays: null, createProcess: () => proc })
    t.after(() => pool.dispose())
    const deps: AttemptDeps = {
      acquire: async () => () => {}, runs: new RunRegistry(), store: new SessionStore(join(home, 'sessions.json')),
      clearInFlightPrompt() {}, registerActiveRun() {}, unregisterActiveRun() {}, isSuperseded: () => false,
      noteNetworkFailure: () => 1, clearNetworkStreak() {}, dropFailoverBudget() {}, clearRateLimitFailover() {},
      sharesSingleEgress: () => false, lastAccountSpawnTime: new Map(), minSpawnIntervalMs: 0,
      bindBridgeRoute: bridge.bindProcessRoute,
    }
    const settled = pool.noteAttemptSettled.bind(pool)
    pool.noteAttemptSettled = (...args) => { heldAtSettlement = hasSharedAttempt(proc); settled(...args) }
    const rec = await runAcpAttempt(pool, deps, {
      cfg, bin: 'agy', permissionMode: 'skip', sessionKey: s.id, workspaceRoot: home, isAux: false,
      account: undefined, prompt: 'check', model: 'gemini-4-neon', activeModel: 'gemini-4-neon', effort: '',
      addDirs: [], bridgeRoute: s.step, persistBinding: true, binding: undefined, messages: [], newlySentImageIds: [],
      sessionAccountKey: s.id, family: 'google', signal: controller.signal, agyOnEvent: undefined,
    }, { releaseOnce() {}, armHandoff: () => null }, [s.server])
    await rec?.whenSettled()
    await new Promise<void>(resolve => setImmediate(resolve))
    if (fault === 'pending') assert.ok(heldAtSettlement)
    if (fault === 'empty') assert.equal(rec, null)
    assert.equal((await s.request('/call', s.id)).status, 403)
    assert.deepEqual(closed, ['S1'])
    assert.deepEqual([...sessions], ['S2'])
    assert.equal(peer.closed, false)
    assert.equal(hasSharedAttempt(proc), false)
  })
}
