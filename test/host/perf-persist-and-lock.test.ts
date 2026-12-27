import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { withFileLockAsync, withFileLockSync } from '../../src/common/file-lock.ts'
import { writeJsonAtomic } from '../../src/domain/accounts/paths.ts'
import { poolUiSummarySignature } from '../../src/domain/accounts/store-merge.ts'
import { PoolStore } from '../../src/domain/accounts/store.ts'
import type { AccountPoolData } from '../../src/common/pool-types.ts'
import { AccountPoolManager } from '../../src/host/pool.ts'
import { SessionStore } from '../../src/host/sessions.ts'

test('an unrelated synchronous caller cannot enter an async owner lock', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lock-owner-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'state')
  let start!: () => void, end!: () => void
  const started = new Promise<void>((resolve) => { start = resolve })
  const ended = new Promise<void>((resolve) => { end = resolve })
  const outer = withFileLockAsync(file, async () => { start(); await ended })
  await started
  try {
    assert.throws(() => withFileLockSync(file, () => assert.fail('illegal entry')), /lock.*held/i)
  } finally { end(); await outer }
})

test('orphaned reclaim guard recovery never removes a live secondary guard', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lock-guard-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'state')
  const guard = target + '.lock.reclaim'
  const dead = JSON.stringify({ pid: 99999999, nonce: 'dead' })
  writeFileSync(target + '.lock', dead)
  writeFileSync(guard, dead)
  writeFileSync(guard + '.reclaim', JSON.stringify({ pid: process.pid, nonce: 'live' }))
  assert.throws(() => withFileLockSync(target, () => 1, { timeoutMs: 20 }), /Timed out/)
  assert.equal(readFileSync(guard, 'utf8'), dead)
  rmSync(guard + '.reclaim')
  assert.equal(withFileLockSync(target, () => 1, { timeoutMs: 2000 }), 1)
  assert.deepEqual(readdirSync(dir), [])
})

// Queue the peer exactly after A parsed disk, before its asynchronous temp write finishes.
async function interleave(raw: string, flush: () => Promise<void>, peer: () => void): Promise<void> {
  const parse = JSON.parse
  let fired = false
  JSON.parse = (text, reviver) => {
    const parsed = parse(text, reviver)
    if (!fired && text === raw) { fired = true; queueMicrotask(peer) }
    return parsed
  }
  try { await flush(); assert.ok(fired) } finally { JSON.parse = parse }
}

test('same-path async prepare rebases after a second instance commits synchronously', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-interleave-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'sessions.json')
  writeFileSync(file, '{}')
  const a = new SessionStore(file, { debounceMs: 5000 })
  const b = new SessionStore(dir + '/./sessions.json')
  const binding = { conversationId: 'a', lastMessageCount: 1, updatedAt: 1 }
  a.set('x', binding)
  await interleave('{}', () => a.flush(), () => b.set('y', { ...binding, conversationId: 'b' }))
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort(), ['x', 'y'])

  const first = new PoolStore(dir)
  const data = first.bootstrapDefaultAccount(first.load().data, undefined, { firstRun: true })
  const other = new PoolStore(dir + '/.')
  const second = other.load().data
  second.accounts[0]!.enabled = false
  data.accounts[0]!.lastUsedAt = 1234
  first.schedulePersist(() => data, () => {})
  const poolFile = join(dir, 'pool.json')
  await interleave(readFileSync(poolFile, 'utf8'), () => first.flush(), () => { other.persist(second) })
  const disk = JSON.parse(readFileSync(poolFile, 'utf8'))
  assert.equal(disk.accounts[0].enabled, false)
  assert.equal(disk.accounts[0].lastUsedAt, 1234)
  assert.ok(!readdirSync(dir).some((name) => /\.tmp|\.lock/.test(name)))
})

test('delayed delete and clear preserve rebinding even at identical timestamps', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-delete-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'sessions.json')
  const peer = new SessionStore(file)
  const original = { conversationId: 'original', lastMessageCount: 1, updatedAt: 1 }
  peer.set('key', original)
  const a = new SessionStore(file, { debounceMs: 5000 })
  a.delete('key')
  peer.set('key', { ...original, conversationId: 'new', updatedAt: 2 })
  await a.flush()
  assert.equal(a.get('key')?.conversationId, 'new')
  a.clear()
  peer.set('key', { ...original, conversationId: 'newer', updatedAt: 2 })
  a.flushSync()
  assert.equal(a.get('key')?.conversationId, 'newer')
})

test('a child process deleting an account wins over deferred auth/cooldown cleanup, not a local addition', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-account-delete-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const seed = new PoolStore(dir)
  const source = seed.load().data
  source.accounts.push({ id: 'old', alias: 'old', dir: '', enabled: true, createdAt: 1, authRequired: true,
    cooldowns: { google: { cooldownUntil: 123, reason: 'retry', consecutiveFailures: 1, recordedAt: 1 } }, quotas: {} })
  source.activeAccountIds = { google: 'old' }
  seed.persist(source)
  const a = new PoolStore(dir)
  let data = a.load().data
  delete data.accounts[0]!.authRequired
  delete data.accounts[0]!.cooldowns.google
  data.accounts.push({ ...data.accounts[0]!, id: 'new' })
  a.markKnown('new')
  a.schedulePersist(() => data, (merged) => { data = merged }, undefined, { debounceMs: 5000 })
  const proc = spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', `
    import { PoolStore } from './src/domain/accounts/store.ts'
    const b = new PoolStore(process.argv[1]); const data = b.load().data
    b.markKnown('old'); data.accounts = []; delete data.activeAccountIds; b.persist(data)
  `, dir], { stdio: 'inherit' })
  assert.equal(proc.status, 0)
  await a.flush()
  assert.deepEqual(data.accounts.map((acc) => acc.id), ['new'])
  assert.equal(data.activeAccountIds?.google, undefined)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8')).accounts.map((acc: {id: string}) => acc.id), ['new'])
})

test('failed sync and async flushes retry automatically, without premature notifications', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-retry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'sessions.json')
  const poolFile = join(dir, 'pool.json')
  const a = new SessionStore(file, { debounceMs: 5000 })
  const pool = new PoolStore(dir)
  const data = pool.load().data
  let applied = 0, notified = 0
  writeFileSync(file, '{bad')
  writeFileSync(poolFile, '{bad')
  pool.schedulePersist(() => data, () => { applied++ }, () => { notified++ })
  pool.flushSync()
  assert.deepEqual([applied, notified], [0, 0])
  await pool.flush()
  a.set('x', { conversationId: 'x', lastMessageCount: 1, updatedAt: 1 })
  await a.flush()
  assert.deepEqual([applied, notified], [0, 0])
  rmSync(file); rmSync(poolFile)
  for (let n = 0; n < 50 && (!notified || !existsSync(file)); n++) await delay(50)
  assert.deepEqual([applied, notified], [1, 1])
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).x.conversationId, 'x')
})

test('PoolStore: persist avoids redundant JSON.parse for persistedJson and writeJsonAtomic', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-pool-parse-'))
  const origParse = JSON.parse
  let parseCount = 0
  try {
    const store = new PoolStore(dir)
    const loaded = store.load()
    const data = store.bootstrapDefaultAccount(loaded.data, undefined, { firstRun: loaded.firstRun })
    store.markKnown('acc_primary')
    store.snapshot(data)

    JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      parseCount++
      return origParse.call(JSON, text, reviver)
    }) as typeof JSON.parse

    data.accounts[0]!.lastUsedAt = Date.now()
    store.persist(data)
    // Only onDisk (1) + cached persistedData refresh (1) + lock nonce verify (1)
    // should be parsed — never persistedJson or writeJsonAtomic temp files.
    assert.equal(parseCount, 3, 'persist should never re-parse persistedJson or writeJsonAtomic temp files')
  } finally {
    JSON.parse = origParse
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PoolStore: schedulePersist coalesces burst writes and merges concurrent disk updates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-pool-async-'))
  try {
    const storeA = new PoolStore(dir)
    const loadedA = storeA.load()
    let dataA = storeA.bootstrapDefaultAccount(loadedA.data, undefined, { firstRun: loadedA.firstRun })
    storeA.markKnown('acc_primary')
    storeA.snapshot(dataA)

    // Another process updates enabled=false on disk before storeA flushes.
    const storeB = new PoolStore(dir)
    const dataB = storeB.load().data
    storeB.markKnown('acc_primary')
    dataB.accounts[0]!.enabled = false
    storeB.persist(dataB)

    let flushed = 0
    for (let i = 1; i <= 10; i++) {
      dataA.accounts[0]!.lastUsedAt = 1000 + i
      storeA.schedulePersist(
        () => dataA,
        (merged) => { dataA = merged },
        () => { flushed++ },
        { debounceMs: 30, maxWaitMs: 120 },
      )
    }
    // Before flush fires, disk still has storeB's view without lastUsedAt=1010.
    const midDisk = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8'))
    assert.equal(midDisk.accounts[0].lastUsedAt, undefined)

    await storeA.flush()
    assert.equal(flushed, 1, '10 rapid schedulePersist calls coalesce into 1 flush')
    assert.equal(dataA.accounts[0]!.enabled, false, 'concurrent disk update must survive async 3-way merge')
    assert.equal(dataA.accounts[0]!.lastUsedAt, 1010)
    const finalDisk = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8'))
    assert.equal(finalDisk.accounts[0].enabled, false)
    assert.equal(finalDisk.accounts[0].lastUsedAt, 1010)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AccountPoolManager: recordSuccess defers writes and suppresses no-op onChange notifications', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-pool-mgr-'))
  try {
    const pool = new AccountPoolManager(dir)
    let changes = 0
    pool.onChange = () => { changes++ }

    const acc = pool.getAccounts()[0]!
    pool.recordSuccess(acc.id, 'google')
    pool.recordSuccess(acc.id, 'google')
    assert.equal(changes, 0, 'lastUsedAt-only recordSuccess must not storm onChange/notifyPicker')

    // Clearing a cooldown IS a UI-visible summary change and must notify.
    pool.recordFailure(acc.id, 'google', '429 rate limit')
    const changesAfterFail = changes
    assert.ok(changesAfterFail >= 1)
    pool.recordSuccess(acc.id, 'google')
    assert.ok(changes > changesAfterFail, 'clearing cooldown must notify onChange')

    await pool.flush()
    const onDisk = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8'))
    assert.ok(typeof onDisk.accounts[0].lastUsedAt === 'number', 'flush persists updated lastUsedAt')
    pool.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionStore: debounced async mode coalesces writes and merges concurrent host edits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-sessions-'))
  const file = join(dir, 'sessions.json')
  try {
    const asyncStore = new SessionStore(file, { debounceMs: 40, maxWaitMs: 150 })
    const peerStore = new SessionStore(file) // sync writer simulating another host process

    asyncStore.set('s1', { conversationId: 'c1', lastMessageCount: 1, updatedAt: 10 })
    asyncStore.set('s1', { conversationId: 'c1', lastMessageCount: 2, updatedAt: 20 })
    asyncStore.set('s2', { conversationId: 'c2', lastMessageCount: 1, updatedAt: 30 })

    // Not written yet while inside debounce window.
    assert.equal(existsSync(file), false, 'debounced SessionStore must not block synchronously on set()')
    assert.equal(asyncStore.get('s1')?.lastMessageCount, 2, 'in-memory reads see uncommitted dirty writes')

    // Concurrent peer writes s3 before asyncStore flushes.
    peerStore.set('s3', { conversationId: 'c3', lastMessageCount: 5, updatedAt: 40 })

    await asyncStore.flush()
    const reloaded = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(reloaded.s1.lastMessageCount, 2)
    assert.equal(reloaded.s2.conversationId, 'c2')
    assert.equal(reloaded.s3.conversationId, 'c3', 'peer write must survive async merge')
    asyncStore.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionStore: flushSync persists dirty entries synchronously on exit/dispose', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-sessions-sync-'))
  const file = join(dir, 'sessions.json')
  try {
    const store = new SessionStore(file, { debounceMs: 5_000, maxWaitMs: 10_000 })
    store.set('sync-key', { conversationId: 'csync', lastMessageCount: 7, updatedAt: 100 })
    assert.equal(existsSync(file), false)
    store.dispose()
    const reloaded = new SessionStore(file)
    assert.equal(reloaded.get('sync-key')?.conversationId, 'csync')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionStore: delete during in-flight flush never resurrects key and flushSync invalidates stale prepare', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-sess-race-'))
  const file = join(dir, 'sessions.json')
  try {
    const store = new SessionStore(file, { debounceMs: 5_000, maxWaitMs: 10_000 })
    store.set('k', { conversationId: 'c1', lastMessageCount: 1, updatedAt: 10 })
    const p = store.flush()
    store.delete('k')
    await p
    if (existsSync(file)) {
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).k, undefined, 'deleted key must not hit disk transiently')
    }
    store.flushSync()
    await store.flush()
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.k, undefined, 'deleted key must never be resurrected by stale async flush')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionStore: flushSync invalidates stale in-flight async prepare', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-sess-epoch-'))
  const file = join(dir, 'sessions.json')
  try {
    const store = new SessionStore(file, { debounceMs: 5_000, maxWaitMs: 10_000 })
    store.set('k', { conversationId: 'v1', lastMessageCount: 1, updatedAt: 10 })
    const p = store.flush()
    store.set('k', { conversationId: 'v2', lastMessageCount: 2, updatedAt: 20 })
    store.flushSync()
    await p
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.k.conversationId, 'v2', 'stale v1 async prepare must not overwrite v2 flushSync commit')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionStore: same-object nested mutation stays dirty across async flush', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-sess-mut-'))
  const file = join(dir, 'sessions.json')
  try {
    const store = new SessionStore(file, { debounceMs: 5_000, maxWaitMs: 10_000 })
    const obj = { conversationId: 'c1', lastMessageCount: 1, updatedAt: 10, sentImageIds: ['img-1'] }
    store.set('k', obj)
    const p = store.flush()
    // Mutate the SAME object reference and re-set while flush is in flight.
    obj.sentImageIds.push('img-2')
    obj.lastMessageCount = 2
    obj.updatedAt = 20
    store.set('k', obj)
    await p
    // Second flush must still write the mutated nested array because keyVersions bumped.
    await store.flush()
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(onDisk.k.sentImageIds, ['img-1', 'img-2'])
    assert.equal(onDisk.k.lastMessageCount, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionStore: non-ENOENT corrupt JSON aborts persist instead of overwriting file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-sess-corrupt-'))
  const file = join(dir, 'sessions.json')
  const corrupt = '{corrupt-json-do-not-wipe'
  try {
    writeFileSync(file, corrupt, 'utf8')
    const store = new SessionStore(file, { debounceMs: 5_000, maxWaitMs: 10_000 })
    store.set('k', { conversationId: 'c1', lastMessageCount: 1, updatedAt: 10 })
    await store.flush()
    assert.equal(readFileSync(file, 'utf8'), corrupt, 'corrupt file must not be overwritten with partial map')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('withFileLock recovers stale lock and releases lock when callback throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-lock-'))
  const target = join(dir, 'data.json')
  const lockFile = target + '.lock'
  try {
    // Seed a stale lock belonging to a dead PID.
    writeFileSync(lockFile, JSON.stringify({ pid: 99999999, acquiredAt: Date.now() - 60_000, nonce: 'dead' }))
    const old = new Date(Date.now() - 60_000)
    utimesSync(lockFile, old, old)

    assert.throws(() => withFileLockSync(target, () => { throw new Error('boom') }))
    assert.equal(existsSync(lockFile), false, 'sync lock must release on throw')

    await assert.rejects(withFileLockAsync(target, async () => { throw new Error('aboom') }))
    assert.equal(existsSync(lockFile), false, 'async lock must release on reject')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PoolStore: flushSync/dispose during in-flight async flush commits newest state and keeps persistedJson in sync', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-pool-dispose-'))
  try {
    const store = new PoolStore(dir)
    const loaded = store.load()
    let data = store.bootstrapDefaultAccount(loaded.data, undefined, { firstRun: loaded.firstRun })
    store.markKnown('acc_primary')
    store.snapshot(data)

    data.accounts[0]!.alias = 'v1'
    store.schedulePersist(() => data, (m) => { data = m }, undefined, { debounceMs: 5_000, maxWaitMs: 10_000 })
    const p = store.flush()

    // While v1 is flushing asynchronously, update to v2 and dispose synchronously.
    data.accounts[0]!.alias = 'v2'
    store.schedulePersist(() => data, (m) => { data = m }, undefined, { debounceMs: 5_000, maxWaitMs: 10_000 })
    store.dispose()
    await p

    const onDisk = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8'))
    assert.equal(onDisk.accounts[0].alias, 'v2', 'stale v1 async rename must not overwrite v2 sync commit')
    const backup = JSON.parse(readFileSync(join(dir, 'pool.json.last-good'), 'utf8'))
    assert.equal(backup.accounts[0].alias, 'v2', 'backup must also reflect v2')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('poolUiSummarySignature flips when quotaGateClearedAt changes and writeJsonAtomic cleans temp file on error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-perf-sig-tmp-'))
  try {
    const base = {
      version: 1 as const,
      mode: 'sequential' as const,
      defaultCooldownMs: 60_000,
      maxCooldownMs: 600_000,
      accounts: [{
        id: 'a1', alias: 'A', dir: '', enabled: true, createdAt: 1, cooldowns: {}, quotas: {},
      }],
    }
    const sig1 = poolUiSummarySignature(base)
    const sig2 = poolUiSummarySignature({
      ...base,
      accounts: [{ ...base.accounts[0]!, quotaGateClearedAt: { google: 12345 } }],
    })
    assert.notEqual(sig1, sig2, 'quotaGateClearedAt must invalidate UI summary signature')

    const target = join(dir, 'bad.json')
    assert.throws(() => writeJsonAtomic(target, '{invalid'))
    const leftovers = readdirSync(dir).filter((f) => f.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], 'temp file must be cleaned up on validation error')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('withFileLock: never steals live PID lock, enforces deadline, and sync is re-entrant with async', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lock-fix-'))
  try {
    const target = join(dir, 'state.json')
    const lockFile = target + '.lock'
    // Live current PID with very old acquiredAt must NOT be stolen.
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, acquiredAt: 1, nonce: 'external-live' }))
    await assert.rejects(
      () => withFileLockAsync(target, async () => 'nope', { timeoutMs: 120, pollIntervalMs: 15, staleMs: 1 }),
      /Timed out acquiring file lock/,
    )
    assert.equal(existsSync(lockFile), true, 'live PID lock must remain untouched')
    rmSync(lockFile, { force: true })

    // Re-entrant sync write inside async lock completes immediately without self-blocking.
    const started = Date.now()
    await withFileLockAsync(target, async () => {
      await Promise.resolve()
      const inner = withFileLockSync(target, () => 'sync-ok', { timeoutMs: 200, pollIntervalMs: 15 })
      assert.equal(inner, 'sync-ok')
    })
    assert.ok(Date.now() - started < 1000, 'sync re-entry must not wait on own async lock')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PoolStore: newer pendingVersion is never overwritten by in-flight older flush', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-supersede-'))
  try {
    const store = new PoolStore(dir)
    let state: AccountPoolData = {
      version: 1,
      mode: 'sequential',
      defaultCooldownMs: 60_000,
      maxCooldownMs: 600_000,
      accounts: [{
        id: 'a1', alias: 'A', dir: '', enabled: true, createdAt: 1, lastUsedAt: 100, cooldowns: {}, quotas: {},
      }],
    }
    store.persist(state)

    // Schedule v1 and start flushing it, then immediately mutate to v2 before v1 finishes.
    store.schedulePersist(
      () => state,
      (merged) => { state = merged },
      undefined,
      { debounceMs: 50, maxWaitMs: 200 },
    )
    const flushPromise = store.flush()
    // Simulate concurrent v2 update arriving in the same tick while v1 is preparing.
    state = {
      ...state,
      accounts: [{ ...state.accounts[0]!, lastUsedAt: 999, enabled: false }],
    }
    store.schedulePersist(
      () => state,
      (merged) => { state = merged },
      undefined,
      { debounceMs: 50, maxWaitMs: 200 },
    )
    await flushPromise
    assert.equal(state.accounts[0]?.lastUsedAt, 999, 'newer v2 in-memory state must survive older flush')
    assert.equal(state.accounts[0]?.enabled, false, 'newer v2 field update must survive older flush')
    const disk = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8'))
    assert.equal(disk.accounts[0]?.lastUsedAt, 999, 'disk must end up with v2')
    assert.equal(disk.accounts[0]?.enabled, false, 'disk must end up with v2 enabled=false')
    store.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
