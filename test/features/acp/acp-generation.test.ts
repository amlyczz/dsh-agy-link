import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { defaultConfig } from '../../../src/common/types.ts'
import type { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import { AcpSessionHandoffError } from '../../../src/features/acp/session-handoff.ts'
import { bindAttemptRoute, hasSharedAttempt, pinProcess } from '../../../src/features/acp/session-routes.ts'
import { isAcpPreStreamAuthError } from '../../../src/features/acp/auth-heal.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const request = { bin: 'agy', cwd: '/app', mode: 'skip' as const, agent: '', sandbox: false, multiplex: true }
class Child extends EventEmitter {
  open = new Set<string>()
  stopped = 0
  graceful = 0
  lastUsedAt = Date.now()
  isBusy = false
  canForkSession = true
  get residentIds() { return [...this.open] }
  get sessionCount() { return this.open.size }
  hasOpenSession(sid: string) { return this.open.has(sid) }
  isAlive() { return !(this.stopped || this.graceful) }
  close() { this.stopped++; this.emit('closing'); this.emit('exit') }
  async closeGracefully() { this.graceful++; this.emit('exit') }
  async closeSessionConfirmed(sid: string) { this.emit('session-closing', sid); return this.open.delete(sid) }
  asProc() { return this as unknown as AcpProcess }
}
function fixture(t: TestContext) {
  const children: Child[] = []
  const pool = new AcpSessionPool({
    bin: () => 'agy', cfg: defaultConfig, strays: null, maxProcesses: 1, maxSessionRoutes: 1,
    createProcess: () => { const child = new Child(); children.push(child); return child.asProc() },
  })
  t.after(() => pool.dispose())
  const proc = pool.acquireProcess(request)
  return { pool, proc, child: children[0]! }
}

for (const fault of ['timeout', 'empty-fallback', 'busy-leftover'] as const) {
  for (const sibling of ['opening', 'open', 'streaming', 'background'] as const) {
    test(fault + ' retires only S1 while S2 is ' + sibling, async t => {
      const { pool, proc, child } = fixture(t)
      child.open.add('S1')
      const opening = sibling === 'opening' ? pinProcess(proc) : undefined
      if (!opening) child.open.add('S2')
      const release = sibling === 'background' ? pool.retainSession('S2') : undefined
      child.isBusy = sibling === 'streaming'
      await pool.retireSession(proc, 'S1', fault)
      assert.equal(pool.acquireProcess(request), proc)
      assert.equal(child.open.has('S1'), false)
      if (opening) { child.open.add('S2'); opening.opened('S2'); opening.release() }
      assert.deepEqual(child.residentIds, ['S2'])
      assert.ok(child.isAlive())
      release?.()
    })
  }
}

test('revoke immediately but do not recycle during settlement, background ownership or confirmed close', async t => {
  const { pool, proc, child } = fixture(t)
  let revoked = 0
  const server = { name: 'test', command: '', args: [], env: [{ name: 'DSH_MCP_ROUTE', value: 'acp:s' }] }
  const grant = bindAttemptRoute(proc, true, [server], 'step', () => () => { revoked++ })
  child.open.add('S')
  grant.opened('S')
  grant.revoke()
  assert.equal(revoked, 1)
  assert.ok(hasSharedAttempt(proc))
  pool.evictIdle()
  pool.evictAccount()
  pool.evictIdle(Date.now() + 86_400_000)
  assert.ok(child.isAlive())
  const release = pool.retainSession('S')
  grant.release()
  pool.evictIdle(Date.now() + 86_400_000)
  assert.ok(child.isAlive())
  const close = deferred<boolean>()
  child.closeSessionConfirmed = async sid => { await close.promise; return child.open.delete(sid) }
  release()
  assert.equal(pool.status().drainingProcesses, 1)
  const replacement = pool.acquireProcess(request)
  close.resolve(true)
  await tick()
  assert.equal(pool.acquireProcess(request), replacement)
  assert.equal(child.graceful, 1)
  assert.equal(child.stopped, 0)
  assert.equal(revoked, 1)
  assert.equal(pool.status().drainingProcesses, 0)
})

test('unproven drains without killing a live sibling or evicting its replacement', async t => {
  const { pool, proc, child } = fixture(t)
  child.isBusy = true
  pool.openingFailed(proc, 'unproven')
  const next = pool.acquireProcess(request)
  assert.notEqual(next, proc)
  assert.ok(child.isAlive())
  child.isBusy = false
  child.emit('idle')
  assert.equal(child.graceful, 1)
  assert.equal(child.stopped, 0)
  pool.openingFailed(proc, 'mismatch')
  assert.equal(pool.acquireProcess(request), next)
  assert.equal(isAcpPreStreamAuthError('MCP: authentication required'), false)
  assert.equal(isAcpPreStreamAuthError('timed out waiting for authentication'), false)
  assert.equal(isAcpPreStreamAuthError('silent sign-in failed: network timeout'), false)
})

for (const reason of ['unauthenticated', 'mismatch', 'deleted', 'shutdown'] as const) {
  test(reason + ' revokes the entire generation even while pinned', t => {
    const { pool, proc, child } = fixture(t)
    const claim = pinProcess(proc)
    if (reason === 'deleted') pool.evictAccount(undefined, true)
    else if (reason === 'shutdown') pool.dispose()
    else pool.openingFailed(proc, reason)
    claim.release()
    assert.equal(child.stopped, 1)
    assert.throws(() => pool.assertGeneration(proc), AcpSessionHandoffError)
  })
}

for (const arrival of ['opening', 'open'] as const) {
  test('handoff rechecks a late sibling at ' + arrival, async t => {
    const { pool, proc, child } = fixture(t)
    const close = deferred<boolean>()
    child.open.add('S1')
    child.closeSessionConfirmed = () => close.promise
    const transfer = pool.releaseSessionOwnership('S1')
    const claim = arrival === 'opening' ? pinProcess(proc) : undefined
    if (!claim) child.open.add('S2')
    close.resolve(false)
    await assert.rejects(transfer, AcpSessionHandoffError)
    assert.ok(child.isAlive())
    claim?.release()
  })
}

test('fork pins its generation through capacity pressure and rejects a removed account', async t => {
  const { pool, proc, child } = fixture(t)
  child.open.add('old')
  const fork = deferred<{ sessionId: string }>()
  Object.assign(child, { forkSession: () => fork.promise })
  const call = pool.forkSession({ cwd: '/app', sessionId: 'old' })
  assert.ok(hasSharedAttempt(proc))
  pool.acquireProcess({ ...request, accountId: 'other' })
  assert.ok(child.isAlive())
  pool.evictAccount(undefined, true)
  fork.resolve({ sessionId: 'new' })
  assert.equal(await call, null)
  assert.equal(hasSharedAttempt(proc), false)
})

test('startup settings split children, while equivalent mounts and route rotations reuse them', t => {
  const { pool } = fixture(t)
  const base = { ...request, addDirs: ['/media', '/work'] }
  const initial = pool.acquireProcess(base)
  assert.equal(pool.acquireProcess({ ...base, addDirs: ['/work', '/media', '/work'] }), initial)
  for (const diff of [{ cwd: '/other' }, { addDirs: ['/new-media'] }, { preemptAutoUpdate: false },
    { bin: 'other' }, { expectedIsolated: true }, { multiplex: false }]) {
    const old = pool.acquireProcess(base)
    assert.notEqual(pool.acquireProcess({ ...base, ...diff }), old)
  }
  const global = { ...request, multiplex: false, env: { DSH_MCP_ROUTE: 'first' }, sessionKey: 'one' }
  const one = pool.acquireProcess(global)
  assert.equal(pool.acquireProcess({ ...global, env: { DSH_MCP_ROUTE: 'second' } }), one)
  assert.notEqual(pool.acquireProcess({ ...global, sessionKey: 'two' }), one)
})
