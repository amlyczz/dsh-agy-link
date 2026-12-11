// Keyed in-flight de-duplication for fire-and-forget jobs.
//
// The three copies this class replaced lived as module-level bookkeeping in
// transport/http/routes/pool.ts. Two of their properties are load-bearing and
// easy to lose in a refactor, so they are pinned here: the entry belongs to the
// REAL work (not to a short race), and a stale job that settles late must never
// evict the newer entry that replaced it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { IN_FLIGHT_ALL, InFlightRegistry, SingleFlight } from '../../src/common/in-flight.ts'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => { resolve = res })
  return { promise, resolve }
}

test('a per-account job and the whole-pool sweep are exclusive in both directions', async () => {
  const reg = new InFlightRegistry(10_000)
  const account = deferred()
  const sweep = deferred()

  assert.equal(reg.run('acc_a', () => account.promise), true)
  assert.equal(reg.isBusy('acc_a'), true)
  assert.equal(reg.isBusy('acc_b'), false, 'a different account is independent')
  assert.equal(reg.isBusy(IN_FLIGHT_ALL), true, 'a sweep must not start over a running account job')
  assert.equal(reg.run(IN_FLIGHT_ALL, () => sweep.promise), false)

  account.resolve()
  await sleep(0)
  assert.equal(reg.isBusy('acc_a'), false)
  assert.equal(reg.run(IN_FLIGHT_ALL, () => sweep.promise), true)
  assert.equal(reg.isBusy('acc_b'), true, 'no account job may start during a sweep')
  assert.equal(reg.run('acc_b', async () => undefined), false)

  sweep.resolve()
  await sleep(0)
  assert.equal(reg.size, 0)
})

test('the entry is owned by the real work and released when it settles', async () => {
  const reg = new InFlightRegistry(10_000)
  const work = deferred()
  let ran = 0

  assert.equal(reg.run('k', () => work.promise.then(() => { ran++ })), true)
  assert.equal(reg.run('k', async () => { ran += 100 }), false, 'a rapid second click must not stack a duplicate pipeline')
  assert.equal(ran, 0, 'the work itself decides when it is done, not the caller')

  work.resolve()
  await sleep(0)
  assert.equal(ran, 1)
  assert.equal(reg.get('k'), undefined)
  assert.equal(reg.run('k', async () => { ran += 10 }), true, 'a new run is allowed after the previous one settles')
  await sleep(0)
  assert.equal(ran, 11)
})

test('a wedged job stops blocking after dedupMs, and its late settle cannot evict the newer entry', async () => {
  const reg = new InFlightRegistry(25)
  const wedged = deferred()
  assert.equal(reg.run('k', () => wedged.promise), true)
  assert.equal(reg.isBusy('k'), true)

  await sleep(45)
  assert.equal(reg.isBusy('k'), false, 'a genuinely wedged dependency must not block future clicks forever')

  const fresh = deferred()
  assert.equal(reg.run('k', () => fresh.promise), true)
  wedged.resolve() // the stale job settles late
  await sleep(0)
  assert.equal(reg.isBusy('k'), true, 'a stale job settling late must not delete the newer entry')

  fresh.resolve()
  await sleep(0)
  assert.equal(reg.isBusy('k'), false)
})

test('a rejecting job releases its entry without rejecting the caller', async () => {
  const reg = new InFlightRegistry(10_000)
  assert.equal(reg.run('k', async () => { throw new Error('agy /usage exploded') }), true)
  assert.equal(reg.isBusy('k'), true)
  await sleep(0)
  assert.equal(reg.isBusy('k'), false)
})

test('SingleFlight drops a second start while busy and frees the slot on settle or failure', async () => {
  const sf = new SingleFlight()
  const work = deferred()
  assert.equal(sf.busy, false)
  assert.equal(sf.start(() => work.promise), true)
  assert.equal(sf.start(async () => { throw new Error('must not run') }), false)
  assert.equal(sf.busy, true)

  work.resolve()
  await sleep(0)
  assert.equal(sf.busy, false)

  assert.equal(sf.start(async () => { throw new Error('boom') }), true, 'a failing job still owns the slot while running')
  assert.equal(sf.busy, true)
  await sleep(0)
  assert.equal(sf.busy, false, '…and releases it on failure')
})
