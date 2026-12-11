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
import { account, fakePool, memoryIo, secondaryPool, tmp, tokenDoc, writeAccountToken } from "../helpers/credential-slot-harness.ts";

test('non-Windows platforms do not take the slot mutex', async () => {
  const io = { platform: 'darwin' as NodeJS.Platform }
  const lease = await acquireCredentialSlot(account('q98', '/tmp/x'), undefined, { io })
  assert.equal(lease, undefined)
  assert.equal(credentialSlotMutex.pending, 0)
})

test('isProcessAlive accurately detects live process and dead PID', () => {
  assert.equal(isProcessAlive(process.pid), true, 'current process must be alive')
  assert.equal(isProcessAlive(0), false, 'pid 0 is not a valid positive pid')
  assert.equal(isProcessAlive(-1), false, 'negative pid must return false')
  assert.equal(isProcessAlive(null), false, 'null pid must return false')
  assert.equal(isProcessAlive(undefined), false, 'undefined pid must return false')
  // PID 99999999 almost certainly does not exist on this machine
  assert.equal(isProcessAlive(99999999), false, 'non-existent pid must return false')
})

test('acquireCrossProcessSlotLock acquires, releases, and instantly recovers from dead holder pid', async () => {
  const baseDir = tmp('agy-crosslock-')
  const lockFile = slotLockFilePath(baseDir)
  try {
    // 1. Acquire and release normally
    const release1 = await acquireCrossProcessSlotLock(baseDir, { timeoutMs: 2000 })
    assert.equal(existsSync(lockFile), true, 'lock file must exist while held')
    release1()
    assert.equal(existsSync(lockFile), false, 'lock file must be cleaned up on release')

    // 2. Simulate a stale lock from a dead process (e.g. pid 99999999)
    mkdirSync(baseDir, { recursive: true })
    writeFileSync(
      lockFile,
      JSON.stringify({ pid: 99999999, acquiredAt: Date.now() - 5000, holder: 'dead-agent' }),
      'utf8',
    )
    assert.equal(existsSync(lockFile), true)

    // 3. New acquire should instantly detect the dead PID and self-heal without timeout
    let logged = ''
    const t0 = Date.now()
    const release2 = await acquireCrossProcessSlotLock(baseDir, {
      timeoutMs: 3000,
      log: (msg: string) => { logged += msg },
    })
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 1000, `expected instant recovery under 1s, got ${elapsed}ms`)
    assert.ok(logged.includes('dead process 99999999'), 'should log dead process removal')
    assert.equal(existsSync(lockFile), true)
    const lockContent = JSON.parse(readFileSync(lockFile, 'utf8'))
    assert.equal(lockContent.pid, process.pid, 'new lock must belong to current process')
    release2()
    assert.equal(existsSync(lockFile), false)

    // 4. Live non-stale lock held by a live PID must block (never be overwritten) until released
    const holder = await acquireCrossProcessSlotLock(baseDir, { timeoutMs: 2000, holder: 'first' })
    await assert.rejects(
      () => acquireCrossProcessSlotLock(baseDir, { timeoutMs: 120, pollIntervalMs: 25, holder: 'second' }),
      /timed out waiting for cross-process slot lock/,
    )
    const stillFirst = JSON.parse(readFileSync(lockFile, 'utf8')) as { holder?: string }
    assert.equal(stillFirst.holder, 'first', 'live lock holder must never be overwritten')
    holder()
    assert.equal(existsSync(lockFile), false)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('readWindowsCredentialRaw uses short-lived in-memory cache and avoids redundant reads', () => {
  invalidateWindowsCredentialCache()
  if (process.platform !== 'win32') {
    assert.equal(readWindowsCredentialRaw(), null)
    return
  }
  const t0 = Date.now()
  const val1 = readWindowsCredentialRaw()
  const d1 = Date.now() - t0

  const t1 = Date.now()
  const val2 = readWindowsCredentialRaw()
  const d2 = Date.now() - t1

  assert.equal(val1, val2)
  assert.ok(d2 < 50, `cached read must be practically instant (<50ms), took ${d2}ms (first read was ${d1}ms)`)
})

test('acquireCredentialSlot releases cross-process file lock immediately after slot write so peers are not blocked by disk lock', async () => {
  const baseDir = tmp('agy-lockfree-')
  const homeDir = tmp('agy-lockfree-home-')
  const accDir = tmp('agy-lockfree-acc-')
  const lockFile = slotLockFilePath(baseDir)
  let lease: SlotLease | undefined
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    writeAccountToken(accDir, tokenDoc('SECOND'))
    const io = memoryIo(tokenDoc('PRIMARY'))
    const q98 = account('q98', accDir, { email: 'q98@example.com' })

    lease = await acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} })
    assert.ok(lease)
    // Even though lease is still active (the turn is running!), the disk lock file must NOT linger
    assert.equal(existsSync(lockFile), false, 'cross-process file lock must be released immediately after slot write')
  } finally {
    lease?.release()
    for (const d of [baseDir, homeDir, accDir]) rmSync(d, { recursive: true, force: true })
  }
})



// ---- narrow exclusive window: hand the slot back after the startup read ----

test('armSlotHandoff releases the lease on the first event', () => {
  let released = 0
  const handoff = armSlotHandoff({ release: () => { released += 1 } })
  assert.equal(handoff.released(), false)
  handoff.onFirstEvent()
  assert.equal(released, 1, 'first output means agy already read the credential')
  assert.equal(handoff.released(), true)
  // Idempotent: later events / run end must not release again.
  handoff.onFirstEvent()
  handoff.dispose()
  assert.equal(released, 1)
})

test('armSlotHandoff hands the slot back on timeout when no event arrives', async () => {
  let released = 0
  const handoff = armSlotHandoff({ release: () => { released += 1 }, timeoutMs: 10 })
  assert.equal(handoff.timedOut(), false)
  await new Promise<void>((resolve) => setTimeout(resolve, 40))
  assert.equal(released, 1, 'a wedged startup must not hold the machine-wide slot')
  assert.equal(handoff.timedOut(), true)
  handoff.onFirstEvent()
  assert.equal(released, 1, 'no double release after the timeout fired')
})

test('armSlotHandoff releases on run end when the child produced nothing', () => {
  let released = 0
  const handoff = armSlotHandoff({ release: () => { released += 1 }, timeoutMs: 60_000 })
  handoff.dispose()
  assert.equal(released, 1, 'a run that ended before its first event still returns the slot')
  assert.equal(handoff.timedOut(), false)
})

test('armSlotHandoff survives a throwing release and still marks itself done', () => {
  const handoff = armSlotHandoff({
    release: () => {
      throw new Error('lease exploded')
    },
    timeoutMs: 60_000,
  })
  assert.doesNotThrow(() => handoff.onFirstEvent())
  assert.equal(handoff.released(), true)
})

// ---- install failures must refuse the run, never fall through --------------

test('a rejected slot write refuses the run instead of spending the installed account', async () => {
  const baseDir = tmp('agy-writefail-')
  const homeDir = tmp('agy-writefail-home-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const accDir = tmp('agy-writefail-acc-')
    writeAccountToken(accDir, tokenDoc('SECONDARY'))

    // Windows CredWrite can time out on a loaded machine and report false
    // WITHOUT changing the slot (reproduced 2026-10-23). The old code ignored
    // that boolean, spawned agy and billed whichever account was installed.
    let writeAttempts = 0
    const io = memoryIo(tokenDoc('PRIMARY'), {
      writeSlot: (): boolean => {
        writeAttempts += 1
        return false
      },
    })
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])

    await assert.rejects(
      () =>
        acquireCredentialSlot(account('sec', accDir, { email: 'sec@example.com' }), pool, {
          baseDir,
          homeDir,
          io,
          log: () => {},
        }),
      (err: unknown) => err instanceof SlotUnavailableError && /could not install/.test(String(err)),
    )
    assert.ok(writeAttempts >= 2, 'a rejected write is retried once before giving up (got ' + writeAttempts + ')')
    assert.equal(credentialFingerprint(io.current), 'r:PRIMARY', 'the slot must be left as it was')
    assert.equal(credentialSlotMutex.pending, 0, 'a refused install must not leak the mutex')
  } finally {
    for (const d of [baseDir, homeDir]) rmSync(d, { recursive: true, force: true })
  }
})

// ---- gate 1: the slot document must NAME the account we are about to run ----
//
// agy writes the identity it loaded next to the token (id_token_email), so the
// slot can be identified WITHOUT a network call. A matching refresh grant is
// not proof of identity: signing the same account in again mints a new grant,
// and a foreign document can keep the old shape.

function tokenDocWithEmail(refreshToken: string, email: string): string {
  return JSON.stringify({
    token: {
      access_token: 'access-' + refreshToken,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: new Date(Date.now() + 3600_000).toISOString(),
    },
    auth_method: 'consumer',
    id_token_email: email,
  })
}

test('parseCredentialDoc reads the identity agy records in the slot document', () => {
  assert.equal(parseCredentialDoc(tokenDocWithEmail('R1', 'me@example.com'))?.email, 'me@example.com')
  assert.equal(parseCredentialDoc(tokenDoc('R2'))?.email, undefined, 'a document without the field reports no identity')
  assert.equal(parseCredentialDoc('not json'), null)
})

test('a slot that names another account is not trusted as the primary fast path', async () => {
  const baseDir = tmp('agy-email-fast-')
  const homeDir = tmp('agy-email-fast-home-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    // SAME grant, different identity: the slot was refreshed by another
    // account's agy process, so running here would spend its quota.
    const io = memoryIo(tokenDocWithEmail('PRIMARY', 'other@example.com'))
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])
    const logs: string[] = []
    const lease = await acquireCredentialSlot(account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' }), pool, {
      baseDir,
      homeDir,
      io,
      log: (m: string) => logs.push(m),
    })
    try {
      assert.equal(fastPathRunCount(), 0, 'a mislabelled slot must not take the parallel fast path')
      assert.ok(
        logs.some((m) => m.includes('holds other@example.com but me@example.com was requested')),
        'the mismatch is reported, not swallowed: ' + logs.join(' | '),
      )
      assert.equal(credentialFingerprint(io.current), 'r:PRIMARY', 'the slot is re-asserted from the durable store')
      assert.equal(parseCredentialDoc(io.current)?.email, undefined, 'the re-asserted document is the stored one')
    } finally {
      lease?.release()
    }
  } finally {
    for (const d of [baseDir, homeDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('a secondary install is verified after the write and refuses to run on the wrong account', async () => {
  const baseDir = tmp('agy-email-sec-')
  const homeDir = tmp('agy-email-sec-home-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const accDir = tmp('agy-email-sec-acc-')
    writeAccountToken(accDir, tokenDocWithEmail('SECONDARY', 'sec@example.com'))
    // CredWrite reports success while the previous value is still cached
    // (reproduced 2026-10-23): the slot keeps naming the primary.
    let writeAttempts = 0
    const io = memoryIo(tokenDocWithEmail('PRIMARY', 'me@example.com'), {
      writeSlot: (): boolean => {
        writeAttempts += 1
        return true
      },
    })
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])
    await assert.rejects(
      () =>
        acquireCredentialSlot(account('sec', accDir, { email: 'sec@example.com' }), pool, {
          baseDir,
          homeDir,
          io,
          log: () => {},
        }),
      (err: unknown) => err instanceof SlotUnavailableError && /still holds a different account/.test(String(err)),
    )
    assert.ok(writeAttempts >= 2, 'the install is retried with a fresh read before giving up (got ' + writeAttempts + ')')
    assert.equal(credentialSlotMutex.pending, 0, 'a refused install must not leak the mutex')
    assert.equal(fastPathRunCount(), 0)
  } finally {
    for (const d of [baseDir, homeDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('a peer refuses to join an installed identity the slot no longer names', async () => {
  const baseDir = tmp('agy-email-join-')
  const homeDir = tmp('agy-email-join-home-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const accDir = tmp('agy-email-join-acc-')
    writeAccountToken(accDir, tokenDocWithEmail('SECONDARY', 'sec@example.com'))
    const io = memoryIo(tokenDoc('PRIMARY'))
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])
    const opts = { baseDir, homeDir, io, log: () => {} }
    const first = await acquireCredentialSlot(account('sec', accDir, { email: 'sec@example.com' }), pool, opts)
    assert.equal(parseCredentialDoc(io.current)?.email, 'sec@example.com')
    // Another process refreshed the slot for a DIFFERENT account while keeping
    // this account's grant; a peer must not silently join it.
    io.current = tokenDocWithEmail('SECONDARY', 'intruder@example.com')
    let second: SlotLease | undefined
    let settled = false
    const pending = acquireCredentialSlot(account('sec', accDir, { email: 'sec@example.com' }), pool, opts).then((lease) => {
      second = lease
      settled = true
    })
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(settled, false, 'a mislabelled slot must not be joined')
    first?.release()
    await pending
    assert.equal(second?.identity, 'sec@example.com')
    assert.equal(parseCredentialDoc(io.current)?.email, 'sec@example.com', 'the peer reinstalled its own credential')
    second?.release()
  } finally {
    for (const d of [baseDir, homeDir]) rmSync(d, { recursive: true, force: true })
  }
})

// issue #203: the Windows desktop app writes the Credential Manager entry with
// a `go-keyring-base64:` prefix. parseCredentialDoc must unwrap it before
// JSON.parse, otherwise respectExternalSignIn cannot see the desktop sign-in
// and the slot gets overwritten anyway.
test('issue #203: parseCredentialDoc unwraps a go-keyring-base64 payload', () => {
  const doc = { token: { access_token: 'at-1', refresh_token: 'rt-1', expiry: '2026-12-01T00:00:00Z' } }
  const prefixed = 'go-keyring-base64:' + Buffer.from(JSON.stringify(doc)).toString('base64')
  const fromPrefixed = parseCredentialDoc(prefixed)
  assert.equal(fromPrefixed?.accessToken, 'at-1', 'prefixed payload must parse')
  assert.equal(fromPrefixed?.refreshToken, 'rt-1')

  // A plain JSON document (older writers) must still parse unchanged.
  const plain = parseCredentialDoc(JSON.stringify(doc))
  assert.equal(plain?.accessToken, 'at-1')

  // Whitespace around the prefix is tolerated.
  assert.equal(parseCredentialDoc('  ' + prefixed + '  ')?.accessToken, 'at-1')
  // Garbage stays null.
  assert.equal(parseCredentialDoc('go-keyring-base64:not-base64!!'), null)
})
