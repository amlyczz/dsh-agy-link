// Regression tests for the Windows credential-slot handoff.
//
// These encode the exact failure that destroyed a real pool (2026-10-03):
// every account ended up holding the primary's refresh token and each quota
// row reported the same identity. The guards below make that impossible.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  AbortedWaitError,
  AsyncMutex,
  SlotUnavailableError,
  WaitTimeoutError,
  acquireCredentialSlot,
  acquireCrossProcessSlotLock,
  armSlotHandoff,
  credentialFingerprint,
  credentialSlotMutex,
  fastPathRunCount,
  findDuplicateCredentialIdentities,
  isProcessAlive,
  isSlotSwitchPending,
  parseCredentialDoc,
  readPrimaryCredential,
  resolvePrimaryCredential,
  slotLockFilePath,
  writePrimaryCredential,
  type SlotIo,
  type SlotLease,
} from '../../src/host/credential-slot.ts'
import { invalidateWindowsCredentialCache, readWindowsCredentialRaw } from '../../src/host/wincred.ts'
import { buildAgyCredentialDoc } from '../../src/host/oauth.ts'
import { normalizeStoredToken } from '../../src/domain/quota/identity.ts'
import { wrapGoKeyringPayload } from '../../src/common/go-keyring.ts'
import { extractRefreshToken } from '../../src/domain/credentials/docs.ts'
import { isExternalSlotSignIn } from '../../src/domain/credentials/external-guard.ts'

test('issue #112: an imported credential document always carries a parseable expiry', () => {
  // `/agy import` on a Windows primary account wrote a token doc WITHOUT
  // `expiry`; normalizeStoredToken then returned expiryMs === undefined and
  // getValidAccessTokenUncached treated it as valid forever -> permanent 401.
  const withExpiry = buildAgyCredentialDoc({
    access_token: 'A', refresh_token: 'R', expiryMs: Date.now() + 3_600_000,
  })
  const parsed = normalizeStoredToken(JSON.parse(withExpiry))
  assert.ok(parsed?.expiryMs && parsed.expiryMs > Date.now(), 'expiry must survive round-trip')

  // Even when the OAuth response omits expires_in, the doc gets a bounded
  // fallback — never an open-ended "永久有效" credential.
  const fallback = normalizeStoredToken(JSON.parse(buildAgyCredentialDoc({ access_token: 'A', refresh_token: 'R' })))
  assert.ok(fallback?.expiryMs && fallback.expiryMs > Date.now(), 'missing expiryMs gets a bounded fallback')
})

import { account, fakePool, memoryIo, primaryPool, tmp, tokenDoc, writeAccountToken } from "../helpers/credential-slot-harness.ts";

// ---- document helpers ------------------------------------------------------

test('parseCredentialDoc reads agy nested shape, flat shape, and rejects garbage', () => {
  const nested = parseCredentialDoc(tokenDoc('R1', 'A1'))
  assert.equal(nested?.refreshToken, 'R1')
  assert.equal(nested?.accessToken, 'A1')
  assert.ok(nested?.expiryMs)

  const flat = parseCredentialDoc(JSON.stringify({ access_token: 'A2', refresh_token: 'R2', expiry: 1_800_000_000_000 }))
  assert.equal(flat?.refreshToken, 'R2')
  assert.equal(flat?.expiryMs, 1_800_000_000_000)

  assert.equal(parseCredentialDoc('not json'), null)
  assert.equal(parseCredentialDoc(''), null)
  assert.equal(parseCredentialDoc(null), null)
  assert.equal(parseCredentialDoc('[]'), null)
})

// Issue #203: the AGY desktop build stores its document through Go's
// `go-keyring`, i.e. `go-keyring-base64:<base64(JSON)>`. Parsing the envelope
// as JSON made the Windows slot look unreadable, which silently disabled the
// `respectExternalSignIn` guard (sameCredentialGrant / isExternalSlotSignIn
// both start from `parseCredentialDoc`).
test('parseCredentialDoc unwraps the go-keyring envelope (issue #203)', () => {
  const plain = tokenDoc('R-keyring', 'A-keyring')
  const wrapped = wrapGoKeyringPayload(plain)
  assert.ok(wrapped.startsWith('go-keyring-base64:'))

  const doc = parseCredentialDoc(wrapped)
  assert.equal(doc?.refreshToken, 'R-keyring')
  assert.equal(doc?.accessToken, 'A-keyring')
  assert.ok(doc?.expiryMs)
  // Same identity as the plain document: the guard must see ONE account.
  assert.equal(credentialFingerprint(wrapped), credentialFingerprint(plain))

  // Legacy plain JSON still parses (older writers / hand-edited files).
  assert.equal(parseCredentialDoc(plain)?.refreshToken, 'R-keyring')
  // Whitespace around the envelope is tolerated (keyring stores often pad).
  assert.equal(parseCredentialDoc('\n  ' + wrapped + '  \n')?.refreshToken, 'R-keyring')
  // A corrupted envelope must stay null — no half-parsed document may leak.
  assert.equal(parseCredentialDoc('go-keyring-base64:not-base64-at-all'), null)
  assert.equal(parseCredentialDoc(wrapGoKeyringPayload('not json')), null)
  // A bare prefix is not a credential.
  assert.equal(parseCredentialDoc('go-keyring-base64:'), null)
})

test('extractRefreshToken unwraps the go-keyring envelope instead of returning base64', () => {
  const plain = tokenDoc('R-extract')
  assert.equal(extractRefreshToken(wrapGoKeyringPayload(plain)), 'R-extract')
  assert.equal(extractRefreshToken(plain), 'R-extract')
})

test('isExternalSlotSignIn recognises a keyring-wrapped external sign-in (issue #203 symptom)', () => {
  const dir = tmp('agy-keyring-guard-')
  try {
    const primary = tokenDoc('R-primary')
    const external = tokenDoc('R-external')
    // Before #203 the wrapped blob parsed to null -> hash null -> `false`, so
    // respectExternalSignIn never fired and the primary was written over it.
    assert.equal(isExternalSlotSignIn(wrapGoKeyringPayload(external), primary, dir), true)
    // A wrapped copy of our OWN grant is still recognised as ours.
    assert.equal(isExternalSlotSignIn(wrapGoKeyringPayload(primary), primary, dir), false)
    // A plain external blob keeps working (older agy writers).
    assert.equal(isExternalSlotSignIn(external, primary, dir), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('credentialFingerprint is anchored on the refresh token, not the access token', () => {
  // agy rotates the access token on every refresh; the grant identity does not.
  const before = tokenDoc('STABLE-REFRESH', 'access-old')
  const after = tokenDoc('STABLE-REFRESH', 'access-new')
  assert.equal(credentialFingerprint(before), credentialFingerprint(after))
  assert.notEqual(credentialFingerprint(before), credentialFingerprint(tokenDoc('OTHER-REFRESH', 'access-old')))
  assert.equal(credentialFingerprint('garbage'), null)
})

test('AsyncMutex serializes holders and returns to zero', async () => {
  const mutex = new AsyncMutex()
  const events: string[] = []
  const first = await mutex.acquire()
  assert.equal(mutex.pending, 1)

  const second = mutex.acquire().then((release) => {
    events.push('second-acquired')
    release()
  })

  let secondRan = false
  void second.then(() => {
    secondRan = true
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(secondRan, false, 'second holder must wait for the first release')
  events.push('first-done')
  first()
  await second
  assert.deepEqual(events, ['first-done', 'second-acquired'])
  assert.equal(mutex.pending, 0)
})

test('AsyncMutex prevents line-barging and ensures single holder when release races with acquire', async () => {
  const mutex = new AsyncMutex()
  const rel1 = await mutex.acquire()

  let waiterAcquired = false
  const p2 = mutex.acquire().then((rel) => {
    waiterAcquired = true
    return rel
  })

  // rel1 releases. Synchronously before microtask runs, caller 3 calls acquire().
  rel1()
  let caller3Acquired = false
  const p3 = mutex.acquire().then((rel) => {
    caller3Acquired = true
    return rel
  })

  // Synchronously caller3 must NOT barge ahead of the queued waiter!
  assert.equal(caller3Acquired, false, 'caller 3 must not barge ahead of queued waiter')
  assert.equal(waiterAcquired, false, 'waiter is queued for next microtask')

  // Run microtask
  await new Promise((r) => setImmediate(r))
  assert.equal(waiterAcquired, true, 'waiter must be granted next in FIFO order')
  assert.equal(caller3Acquired, false, 'caller 3 still waits behind waiter')

  const rel2 = await p2
  rel2()

  await new Promise((r) => setImmediate(r))
  assert.equal(caller3Acquired, true, 'caller 3 is granted only after waiter releases')
  const rel3 = await p3
  rel3()
  assert.equal(mutex.pending, 0)
})

// ---- cancellation & lost-wakeup defenses (2026-10-16 zombie-turn incident) --
//
// A turn queued on the credential slot while another session's run held it.
// The old promise-chain mutex could neither remove an abandoned waiter nor
// observe an abort, so the turn pended forever and Stop did nothing. These
// tests pin the three defenses: cancel-removes-and-wakes-next, bounded wait,
// and the liveness poll that heals a lost wake-up.

test('AsyncMutex removes an aborted waiter and wakes the next one in its place', async () => {
  const mutex = new AsyncMutex()
  const releaseFirst = await mutex.acquire()

  const abort = new AbortController()
  const queued = mutex.acquire({ signal: abort.signal })
  const behind = mutex.acquire().then((release) => {
    release()
    return 'behind-granted'
  })

  await new Promise((r) => setTimeout(r, 10))
  assert.equal(mutex.waiting, 2, 'both waiters must be queued')

  abort.abort()
  await assert.rejects(() => queued, (err: unknown) => err instanceof AbortedWaitError)
  assert.equal(mutex.waiting, 1, 'the aborted waiter must leave the queue')

  releaseFirst()
  assert.equal(await behind, 'behind-granted', 'the waiter behind the aborted one must NOT be swallowed')
  assert.equal(mutex.pending, 0)
})

test('AsyncMutex keeps the queue flowing when a bounded wait times out', async () => {
  const mutex = new AsyncMutex()
  const releaseFirst = await mutex.acquire()

  const timedOut = mutex.acquire({ timeoutMs: 25 })
  const behind = mutex.acquire().then((release) => {
    release()
    return 'behind-granted'
  })

  await assert.rejects(() => timedOut, (err: unknown) => err instanceof WaitTimeoutError)
  releaseFirst()
  assert.equal(await behind, 'behind-granted')
  assert.equal(mutex.pending, 0)
})

test('AsyncMutex poll grants a queued waiter when a wake-up is lost', async () => {
  const mutex = new AsyncMutex()
  const releaseFirst = await mutex.acquire()
  void releaseFirst

  const healed = mutex.acquire({ pollMs: 15, shouldProceed: () => true })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(mutex.waiting, 1)

  // Simulate the historical defect: the slot became free but the wake-up call
  // never reached the waiter (holders bookkeeping says free, queue stuck).
  ;(mutex as unknown as { holders: number }).holders = 0

  const granted = await healed
  assert.equal(typeof granted, 'function', 'the poll must take the mutex directly on a lost wake-up')
  granted()
  assert.equal(mutex.pending, 0)
})

test('acquireCredentialSlot rejects immediately when the signal is already aborted', async () => {
  const baseDir = tmp('agy-abort-pre-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const accDir = tmp('agy-abort-pre-acc-')
    const io = memoryIo(tokenDoc('PRIMARY'))
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      () =>
        acquireCredentialSlot(account('q98', accDir, { email: 'q98@example.com' }), pool, {
          baseDir,
          homeDir: baseDir,
          io,
          log: () => {},
          signal: controller.signal,
        }),
      (err: unknown) => err instanceof AbortedWaitError,
    )
    assert.equal(credentialSlotMutex.pending, 0)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('acquireCredentialSlot honors Stop while queued on the slot', async () => {
  const baseDir = tmp('agy-abort-queued-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const accDir = tmp('agy-abort-queued-acc-')
    const io = memoryIo(tokenDoc('PRIMARY'))
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])

    // Someone else holds the slot for a long run.
    const holderRelease = await credentialSlotMutex.acquire()
    const controller = new AbortController()
    const queued = acquireCredentialSlot(account('q98', accDir, { email: 'q98@example.com' }), pool, {
      baseDir,
      homeDir: baseDir,
      io,
      log: () => {},
      signal: controller.signal,
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(credentialSlotMutex.waiting >= 1, 'the dispatch must be queued on the slot')

    // Stop arrives — the wait must end PROMPTLY, not when the holder releases.
    controller.abort()
    await assert.rejects(() => queued, (err: unknown) => err instanceof AbortedWaitError)
    assert.equal(credentialSlotMutex.waiting, 0, 'the cancelled waiter must leave the queue')

    holderRelease()
    assert.equal(credentialSlotMutex.pending, 0)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('acquireCredentialSlot bounded wait fails visibly instead of parking forever', async () => {
  const baseDir = tmp('agy-slot-timeout-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const accDir = tmp('agy-slot-timeout-acc-')
    const io = memoryIo(tokenDoc('PRIMARY'))
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])

    const holderRelease = await credentialSlotMutex.acquire()
    try {
      await assert.rejects(
        () =>
          acquireCredentialSlot(account('q98', accDir, { email: 'q98@example.com' }), pool, {
            baseDir,
            homeDir: baseDir,
            io,
            log: () => {},
            dispatchTimeoutMs: 25,
          }),
        (err: unknown) => err instanceof WaitTimeoutError,
      )
    } finally {
      holderRelease()
    }
    assert.equal(credentialSlotMutex.pending, 0)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---- same-account concurrency (native agy parallelism) ----------------------
//
// agy is a stateless CLI and runs concurrent processes natively. The slot must
// only serialize IDENTITY SWITCHES, not same-account runs.

test('same-account primary runs bypass the mutex and run truly in parallel', async () => {
  const baseDir = tmp('agy-fastpath-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const io = memoryIo(tokenDoc('PRIMARY'))

    // Someone else holds the mutex — the fast path must NOT care.
    const holderRelease = await credentialSlotMutex.acquire()
    try {
      const lease1 = await acquireCredentialSlot(
        account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' }),
        primaryPool(),
        { baseDir, homeDir: baseDir, io, log: () => {} },
      )
      assert.ok(lease1, 'fast path grants immediately even while the mutex is held elsewhere')
      const lease2 = await acquireCredentialSlot(
        account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' }),
        primaryPool(),
        { baseDir, homeDir: baseDir, io, log: () => {} },
      )
      assert.ok(lease2, 'a second same-account run is granted concurrently')
      assert.equal(fastPathRunCount(), 2, 'both fast-path runs are tracked as active')

      lease1.release()
      lease2.release()
      assert.equal(fastPathRunCount(), 0)
      assert.equal(credentialSlotMutex.pending, 1, 'the unrelated mutex holder is untouched')
    } finally {
      holderRelease()
    }
    assert.equal(credentialSlotMutex.pending, 0)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('a secondary account waits for same-account runs to drain before switching the slot', async () => {
  const baseDir = tmp('agy-drain-')
  const accDir = tmp('agy-drain-acc-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    writeAccountToken(accDir, tokenDoc('SECOND'))
    const io = memoryIo(tokenDoc('PRIMARY'))

    // Live same-account primary run (fast path).
    const primaryLease = await acquireCredentialSlot(
      account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' }),
      primaryPool(),
      { baseDir, homeDir: baseDir, io, log: () => {} },
    )
    assert.ok(primaryLease)

    // A secondary account must NOT swap the slot under the live primary run.
    const secondary = acquireCredentialSlot(
      account('q98', accDir, { email: 'q98@example.com' }),
      primaryPool(),
      { baseDir, homeDir: baseDir, io, log: () => {} },
    )
    await new Promise((r) => setTimeout(r, 80))
    let settled = false
    void secondary.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    assert.equal(settled, false, 'the identity switch must wait for the live same-account run')
    assert.equal(io.readSlot() && credentialFingerprint(io.readSlot()), 'r:PRIMARY', 'slot still holds the primary while waiting')

    // The primary run exits — the switch proceeds.
    primaryLease.release()
    const lease = await Promise.race([
      secondary,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('drain deadline passed')), 2_000)),
    ])
    assert.ok(lease)
    assert.equal(credentialFingerprint(io.readSlot()), 'r:SECOND', 'the secondary owns the slot after the drain')

    lease.release()
    assert.equal(credentialFingerprint(io.readSlot()), 'r:PRIMARY', 'the primary is restored after the switch')
    assert.equal(fastPathRunCount(), 0)
    assert.equal(credentialSlotMutex.pending, 0)
  } finally {
    for (const d of [baseDir, accDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('new same-account runs queue behind a pending slot switch instead of starving it', async () => {
  const baseDir = tmp('agy-starve-')
  const accDir = tmp('agy-starve-acc-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    writeAccountToken(accDir, tokenDoc('SECOND'))
    const io = memoryIo(tokenDoc('PRIMARY'))

    const primaryLease = await acquireCredentialSlot(
      account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' }),
      primaryPool(),
      { baseDir, homeDir: baseDir, io, log: () => {} },
    )
    assert.ok(primaryLease)

    // The switcher registers its intent (fast paths now refused).
    const secondary = acquireCredentialSlot(
      account('q98', accDir, { email: 'q98@example.com' }),
      primaryPool(),
      { baseDir, homeDir: baseDir, io, log: () => {} },
    )
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(isSlotSwitchPending(), true, 'the pending switch must be visible')

    // A NEW same-account run arrives while the switch pends: it must NOT take
    // the fast path (which would postpone the switch forever). The switcher
    // holds the mutex while draining, so the latecomer queues behind it.
    let latecomerSettled = false
    const latecomerP = acquireCredentialSlot(
      account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' }),
      primaryPool(),
      { baseDir, homeDir: baseDir, io, log: () => {} },
    ).then((l) => {
      latecomerSettled = true
      return l
    })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(latecomerSettled, false, 'the latecomer must queue behind the pending switch, not fast-path past it')

    // Drain: the switcher proceeds once the ORIGINAL fast run exits. The
    // latecomer holds the mutex queue position, so the switcher's OWN lease
    // resolves first, but the slot stays swapped until the switcher releases.
    let switchDone = false
    void secondary.then((l) => {
      switchDone = true
      return l
    })
    primaryLease.release()
    const secLease = await Promise.race([
      secondary,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('drain deadline passed')), 2_000)),
    ])
    assert.ok(secLease)
    assert.equal(switchDone, true)
    assert.equal(credentialFingerprint(io.readSlot()), 'r:SECOND', 'the secondary owns the slot after the drain')

    // The latecomer is still behind the switcher's held mutex.
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(latecomerSettled, false, 'the latecomer waits for the switcher to release the mutex')

    secLease.release()
    assert.equal(credentialFingerprint(io.readSlot()), 'r:PRIMARY', 'the primary is restored after the switch')

    const lateLease = await Promise.race([
      latecomerP,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('latecomer deadline passed')), 2_000)),
    ])
    assert.ok(lateLease)
    lateLease.release()
    assert.equal(isSlotSwitchPending(), false)
    assert.equal(credentialSlotMutex.pending, 0)
  } finally {
    for (const d of [baseDir, accDir]) rmSync(d, { recursive: true, force: true })
  }
})

