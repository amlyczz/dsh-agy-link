import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test, type TestContext } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import type { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import { AcpPoolCapacityError } from '../../../src/features/acp/pool-policy.ts'
import { runAcpAttempt } from '../../../src/features/acp/run-attempt.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sandboxEnv } from '../../helpers/sandbox-env.ts'

class Peer extends EventEmitter {
  lastUsedAt = Date.now()
  isBusy = false
  active = false
  closed = false
  sessionCount = 1
  constructor(readonly pid: number) { super() }
  hasActivePrompt() { return this.active }
  hasOpenSession(id: string) { return id === 'session-' + this.pid }
  isAlive() { return !this.closed }
  close() { this.closed = true; this.emit('exit') }
}

function fixture(t: TestContext, warmGraceMs?: number) {
  const cfg = defaultConfig()
  const peers: Peer[] = []
  const pool = new AcpSessionPool({
    cfg: () => cfg, bin: () => 'agy', strays: null, warmGraceMs,
    createProcess: () => {
      const peer = new Peer(peers.length)
      peers.push(peer)
      return peer as unknown as AcpProcess
    },
  })
  t.after(() => pool.dispose())
  const acquire = (seat: number, step = 0, scoped = false) => pool.acquireProcess({
    bin: 'agy', cwd: '/workspace', mode: 'skip', sandbox: false, agent: '',
    sessionKey: scoped ? '' : 'session-' + seat, env: { DSH_MCP_ROUTE: 'route-' + seat + '-' + step },
  })
  return { cfg, pool, peers, acquire }
}

for (const seats of [8, 16]) {
  test(seats + ' interleaved bridged sessions reuse the same peers between tool calls', t => {
    const { acquire, peers } = fixture(t)
    const first = Array.from({ length: seats }, (_, i) => acquire(i))
    for (let step = 1; step <= 4; step++) {
      for (const [i, peer] of peers.entries()) {
        peer.isBusy = false
        peer.emit('idle')
        assert.equal(acquire(i, step), first[i])
        peer.isBusy = true
      }
    }
    assert.equal(peers.length, seats)
    assert.ok(peers.every(p => !p.closed))
  })
}

test('sweep trims only the oldest surplus at 90 seconds, without waiting for TTL', t => {
  const { pool, peers, acquire } = fixture(t)
  for (let i = 0; i < 16; i++) acquire(i)
  const now = Date.now()
  peers.forEach((p, i) => { p.lastUsedAt = now - i })
  assert.equal(pool.evictIdle(now + 89_984), 0)
  assert.equal(pool.evictIdle(now + 89_985), 1)
  assert.equal(pool.evictIdle(now + 90_000), 3)
  assert.deepEqual(peers.filter(p => p.closed).map(p => p.pid), [12, 13, 14, 15])
  assert.equal(pool.status().activeProcesses, 12)
})

test('scope-only peers honor a live change of target and an idle notification trims cooled peers', t => {
  const { pool, peers, acquire, cfg } = fixture(t, 50_000)
  for (let i = 0; i < 8; i++) acquire(i, 0, true)
  cfg.acpMaxProcesses = 4
  peers[7]!.emit('idle')
  assert.equal(pool.status().activeProcesses, 8)
  for (const p of peers.slice(0, 5)) p.lastUsedAt -= 60_000
  peers[7]!.emit('idle')
  assert.equal(pool.status().activeProcesses, 4)
  assert.ok(peers[7]!.isAlive())
})

test('hard bound reclaims one warm LRU peer, without evicting busy, retained or active peers', t => {
  const { pool, peers, acquire } = fixture(t)
  for (let i = 0; i < 24; i++) acquire(i)
  const now = Date.now()
  peers.forEach((p, i) => { p.lastUsedAt = now - 2000 + i })
  peers[0]!.isBusy = true
  peers[1]!.active = true
  const release = pool.retainSession('session-2')
  acquire(24)
  assert.deepEqual(peers.filter(p => p.closed).map(p => p.pid), [3])
  assert.equal(pool.status().activeProcesses, 24)
  for (const p of peers) p.isBusy = true
  assert.throws(() => acquire(25), AcpPoolCapacityError)
  assert.equal(peers.length, 25)
  assert.equal(acquire(0), peers[0])
  release()
})

test('a lower target bounds bursts at soft + 8 and admits a fresh peer once another cools', t => {
  const { pool, peers, cfg, acquire } = fixture(t)
  cfg.acpMaxProcesses = 4
  for (let i = 0; i < 12; i++) acquire(i)
  assert.equal(pool.status().activeProcesses, 12)
  acquire(12)
  assert.equal(pool.status().activeProcesses, 12)
  peers[8]!.lastUsedAt -= 100_000
  acquire(13)
  assert.ok(peers[8]!.closed)
  assert.equal(pool.status().activeProcesses, 12)
})

test('saturation returns BUSY before opening a session and releases the slot without CLI fallback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-busy-'))
  const restore = sandboxEnv(dir)
  t.after(() => { restore(); rmSync(dir, { recursive: true, force: true }) })
  const { pool, cfg, peers, acquire } = fixture(t)
  cfg.acpMaxProcesses = 4
  for (let i = 0; i < 12; i++) acquire(i)
  peers.forEach(p => { p.isBusy = true })
  let releases = 0
  const result = await runAcpAttempt(pool, {
    acquire: async () => () => {}, runs: new RunRegistry(), store: undefined as never,
    clearInFlightPrompt() {}, registerActiveRun() {}, unregisterActiveRun() {}, isSuperseded: () => false,
    noteNetworkFailure: () => 0, clearNetworkStreak() {}, dropFailoverBudget() {}, clearRateLimitFailover() {},
    sharesSingleEgress: () => false, lastAccountSpawnTime: new Map(), minSpawnIntervalMs: 0,
  }, {
    cfg, bin: 'agy', permissionMode: 'skip', sessionKey: 'new', workspaceRoot: dir, isAux: false, account: undefined,
    prompt: 'hello', model: 'gemini-3.8-flash', activeModel: 'gemini-3.8-flash', effort: '', addDirs: [],
    persistBinding: false, binding: undefined, messages: [], newlySentImageIds: [], sessionAccountKey: 'new',
    family: 'google', signal: undefined, agyOnEvent: undefined, sandbox: false, agent: '',
  }, { releaseOnce: () => { releases++ }, armHandoff: () => null })
  assert.equal(result?.failureInfo?.code, 'BUSY')
  assert.equal(releases, 1)
  assert.equal(peers.length, 12)
})
