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
import { account, fakePool, memoryIo, primaryPool, secondaryPool, tmp, tokenDoc, writeAccountToken } from "../helpers/credential-slot-harness.ts";

// ---- reference-counted secondary identity (2026-10-17 starvation) ----------
//
// Until 2026-10-17 only the PRIMARY account had a fast path: every secondary
// run held the slot exclusively, so one long agy run on the active pool account
// starved every other session (three cardboard-empire turns parked ~9 minutes
// behind a single run). Same-grant secondary runs now share one installed
// identity; only identity SWITCHES serialize.

test('same-account SECONDARY runs share one installed identity and run in parallel', async () => {
  const baseDir = tmp('agy-sec-par-')
  const homeDir = tmp('agy-sec-par-home-')
  const accDir = tmp('agy-sec-par-acc-')
  const accountFile = join(accDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  let owner: SlotLease | undefined
  let joined: SlotLease | undefined
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    writeAccountToken(accDir, tokenDoc('SECOND', 'access-second'))
    const io = memoryIo(tokenDoc('PRIMARY'))
    const q98 = account('q98', accDir, { email: 'q98@example.com' })

    owner = await acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} })
    assert.ok(owner)
    assert.equal(credentialFingerprint(io.readSlot()), 'r:SECOND', 'the first run installs its identity')

    // The second run on the same grant must join immediately instead of queueing
    // behind the whole first run — that queueing was the starvation.
    joined = await Promise.race([
      acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('same-identity join waited')), 1_000)),
    ])
    assert.ok(joined)
    assert.equal(fastPathRunCount(), 2, 'both same-identity runs are tracked as live')
    assert.equal(credentialFingerprint(io.readSlot()), 'r:SECOND', 'the identity stays installed')

    // agy rotates the access token in place; the grant identity is unchanged.
    io.writeSlot(tokenDoc('SECOND', 'access-rotated'))

    owner.release()
    assert.equal(credentialFingerprint(io.readSlot()), 'r:SECOND', 'the primary is NOT restored while a peer is live')
    assert.equal(credentialSlotMutex.pending, 1, 'the handoff mutex stays held by the live peer')
    assert.equal(isSlotSwitchPending(), false)

    // The LAST holder persists the rotated token and restores the primary.
    joined.release()
    assert.equal(credentialFingerprint(io.readSlot()), 'r:PRIMARY', 'the last holder restores the primary')
    assert.equal(parseCredentialDoc(readFileSync(accountFile, 'utf8'))?.accessToken, 'access-rotated')
    assert.equal(credentialSlotMutex.pending, 0)
    assert.equal(fastPathRunCount(), 0)
  } finally {
    joined?.release()
    owner?.release()
    for (const d of [baseDir, homeDir, accDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('an identity switch waits for every same-identity peer before swapping the slot', async () => {
  const baseDir = tmp('agy-sec-drain-')
  const homeDir = tmp('agy-sec-drain-home-')
  const accDir = tmp('agy-sec-drain-acc-')
  const daoDir = tmp('agy-sec-drain-dao-')
  let owner: SlotLease | undefined
  let joined: SlotLease | undefined
  let daoLease: SlotLease | undefined
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    writeAccountToken(accDir, tokenDoc('SECOND'))
    writeAccountToken(daoDir, tokenDoc('THIRD'))
    const io = memoryIo(tokenDoc('PRIMARY'))
    const q98 = account('q98', accDir, { email: 'q98@example.com' })
    const dao = account('dao', daoDir, { email: 'dao@example.com' })

    owner = await acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} })
    assert.ok(owner)
    joined = await acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} })
    assert.ok(joined)

    let daoDone = false
    const daoP = acquireCredentialSlot(dao, secondaryPool(), { baseDir, homeDir, io, log: () => {} }).then((l) => {
      daoLease = l
      daoDone = true
      return l
    })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(isSlotSwitchPending(), true, 'the pending switch is visible')
    assert.equal(daoDone, false, 'the switch waits for the live peers')
    assert.equal(credentialFingerprint(io.readSlot()), 'r:SECOND', 'no swap while peers are live')

    owner.release()
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(daoDone, false, 'one peer exiting is not enough')
    assert.equal(credentialFingerprint(io.readSlot()), 'r:SECOND')

    joined.release()
    const lease = await Promise.race([
      daoP,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('drain deadline passed')), 2_000)),
    ])
    assert.ok(lease)
    assert.equal(credentialFingerprint(io.readSlot()), 'r:THIRD', 'the switcher owns the slot after the drain')

    lease.release()
    assert.equal(credentialFingerprint(io.readSlot()), 'r:PRIMARY', 'the primary is restored after the switch')
    assert.equal(credentialSlotMutex.pending, 0)
    assert.equal(isSlotSwitchPending(), false)
    assert.equal(fastPathRunCount(), 0)
  } finally {
    daoLease?.release()
    joined?.release()
    owner?.release()
    for (const d of [baseDir, homeDir, accDir, daoDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('a pending identity switch refuses new same-identity peers (no starvation)', async () => {
  const baseDir = tmp('agy-sec-starve-')
  const homeDir = tmp('agy-sec-starve-home-')
  const accDir = tmp('agy-sec-starve-acc-')
  const daoDir = tmp('agy-sec-starve-dao-')
  let owner: SlotLease | undefined
  let joined: SlotLease | undefined
  let daoLease: SlotLease | undefined
  let lateLease: SlotLease | undefined
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    writeAccountToken(accDir, tokenDoc('SECOND'))
    writeAccountToken(daoDir, tokenDoc('THIRD'))
    const io = memoryIo(tokenDoc('PRIMARY'))
    const q98 = account('q98', accDir, { email: 'q98@example.com' })
    const dao = account('dao', daoDir, { email: 'dao@example.com' })

    owner = await acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} })
    joined = await acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} })
    assert.ok(owner)
    assert.ok(joined)

    // A different identity wants the slot: it registers a switch claim and
    // queues on the mutex held by the live peers.
    const daoP = acquireCredentialSlot(dao, secondaryPool(), { baseDir, homeDir, io, log: () => {} })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(isSlotSwitchPending(), true)

    // A late same-identity peer must NOT join (that would postpone the switch
    // forever); it queues behind the pending switch instead.
    let lateSettled = false
    const lateP = acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} }).then((l) => {
      lateLease = l
      lateSettled = true
      return l
    })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(lateSettled, false, 'the peer queues behind the pending switch')

    // Drain the peers: the switcher finally proceeds.
    owner.release()
    joined.release()
    const switchLease = await Promise.race([
      daoP,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('switch deadline passed')), 2_000)),
    ])
    assert.ok(switchLease)
    daoLease = switchLease
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(lateSettled, false, 'the peer still waits behind the switcher lease')

    switchLease.release()
    const late = await Promise.race([
      lateP,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('latecomer deadline passed')), 2_000)),
    ])
    assert.ok(late)
    assert.equal(credentialFingerprint(io.readSlot()), 'r:SECOND', 'the peer reinstalls its own identity')
    late.release()
    assert.equal(credentialFingerprint(io.readSlot()), 'r:PRIMARY')
    assert.equal(credentialSlotMutex.pending, 0)
    assert.equal(isSlotSwitchPending(), false)
    assert.equal(fastPathRunCount(), 0)
  } finally {
    lateLease?.release()
    daoLease?.release()
    joined?.release()
    owner?.release()
    for (const d of [baseDir, homeDir, accDir, daoDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('a peer does not join an installed identity the slot no longer carries', async () => {
  const baseDir = tmp('agy-sec-stale-')
  const homeDir = tmp('agy-sec-stale-home-')
  const accDir = tmp('agy-sec-stale-acc-')
  const accountFile = join(accDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  let owner: SlotLease | undefined
  let lateLease: SlotLease | undefined
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    writeAccountToken(accDir, tokenDoc('SECOND', 'access-second'))
    const io = memoryIo(tokenDoc('PRIMARY'))
    const q98 = account('q98', accDir, { email: 'q98@example.com' })

    owner = await acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} })
    assert.ok(owner)

    // Another DSH host (or any external writer) replaces the slot mid-run.
    io.writeSlot(tokenDoc('INTRUDER'))

    let lateSettled = false
    const lateP = acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} }).then((l) => {
      lateLease = l
      lateSettled = true
      return l
    })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(lateSettled, false, 'a peer must not join an identity the slot no longer carries')

    // The owner exits: the foreign credential is never copied into the account
    // file, the primary is restored, and the queued peer reinstalls its own.
    owner.release()
    const lease = await Promise.race([
      lateP,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('latecomer deadline passed')), 2_000)),
    ])
    assert.ok(lease)
    assert.equal(parseCredentialDoc(readFileSync(accountFile, 'utf8'))?.accessToken, 'access-second')
    assert.equal(credentialFingerprint(io.readSlot()), 'r:SECOND', 'the peer reinstalls its own identity')
    lease.release()
    assert.equal(credentialFingerprint(io.readSlot()), 'r:PRIMARY')
    assert.equal(credentialSlotMutex.pending, 0)
  } finally {
    lateLease?.release()
    owner?.release()
    for (const d of [baseDir, homeDir, accDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('a backlog of same-account runs joins the installer instead of serializing', async () => {
  // The 2026-10-17 shape: several turns were already queued for the slot when
  // the previous long run ended. The first queued run installs the identity and
  // the REST must join it while queued — otherwise they still run one whole run
  // at a time (every step waits for the previous agy process to exit).
  const baseDir = tmp('agy-backlog-')
  const homeDir = tmp('agy-backlog-home-')
  const accDir = tmp('agy-backlog-acc-')
  const leases: SlotLease[] = []
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    writeAccountToken(accDir, tokenDoc('SECOND'))
    const io = memoryIo(tokenDoc('PRIMARY'))
    const q98 = account('q98', accDir, { email: 'q98@example.com' })

    const all = await Promise.race([
      Promise.all([
        acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} }),
        acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} }),
        acquireCredentialSlot(q98, secondaryPool(), { baseDir, homeDir, io, log: () => {} }),
      ]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('backlog did not converge')), 2_000)),
    ])
    for (const lease of all) {
      assert.ok(lease)
      leases.push(lease)
    }
    assert.equal(fastPathRunCount(), 3, 'all three queued runs are live in parallel')
    assert.equal(credentialFingerprint(io.readSlot()), 'r:SECOND', 'one handoff serves the whole backlog')

    leases[0]?.release()
    assert.equal(credentialFingerprint(io.readSlot()), 'r:SECOND', 'the primary is not restored while peers run')
    assert.equal(credentialSlotMutex.pending, 1, 'the handoff mutex is still held by the remaining peers')

    leases[1]?.release()
    leases[2]?.release()
    assert.equal(credentialFingerprint(io.readSlot()), 'r:PRIMARY', 'the last holder restores the primary')
    assert.equal(credentialSlotMutex.pending, 0)
    assert.equal(fastPathRunCount(), 0)
    assert.equal(isSlotSwitchPending(), false)
  } finally {
    for (const lease of leases) lease.release()
    for (const d of [baseDir, homeDir, accDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('parallel: false restores full-run exclusivity (one agy process at a time)', async () => {
  const baseDir = tmp('agy-noparallel-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const io = memoryIo(tokenDoc('PRIMARY'))

    const holderRelease = await credentialSlotMutex.acquire()
    let holderDone = false
    const releaseHolder = (): void => {
      if (holderDone) return
      holderDone = true
      holderRelease()
    }
    try {
      let settled = false
      const queued = acquireCredentialSlot(
        account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' }),
        primaryPool(),
        { baseDir, homeDir: baseDir, io, log: () => {}, parallel: false },
      ).then((l) => {
        settled = true
        return l
      })
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(settled, false, 'without the fast path the run queues on the mutex like before')
      releaseHolder()
      const lease = await queued
      assert.ok(lease)
      lease.release()
    } finally {
      releaseHolder()
    }
    assert.equal(credentialSlotMutex.pending, 0)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---- durable primary store -------------------------------------------------

test('primary credential store round-trips and rejects corrupted content', () => {
  const baseDir = tmp('agy-primary-')
  try {
    assert.equal(readPrimaryCredential(baseDir), null)
    assert.equal(writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'p@x.com', savedAt: 7 }, baseDir), true)

    const read = readPrimaryCredential(baseDir)
    assert.equal(read?.email, 'p@x.com')
    assert.equal(credentialFingerprint(read?.raw), 'r:PRIMARY')

    writeFileSync(join(baseDir, '.primary-credential.json'), 'not json', 'utf8')
    assert.equal(readPrimaryCredential(baseDir), null)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('resolvePrimaryCredential refuses a slot that provably belongs to another account', async () => {
  const baseDir = tmp('agy-resolve-')
  try {
    const io = memoryIo(tokenDoc('SOMEONE-ELSE'), {
      identify: async () => 'someone-else@example.com',
    })
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])
    const resolved = await resolvePrimaryCredential(pool, {
      baseDir,
      homeDir: baseDir,
      io,
      log: () => {},
    })
    assert.equal(resolved, null, 'an unverifiable primary must never be adopted')
    assert.equal(readPrimaryCredential(baseDir), null, 'nothing may be persisted from an unverified slot')
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('resolvePrimaryCredential adopts a matching slot and persists it durably', async () => {
  const baseDir = tmp('agy-resolve-ok-')
  try {
    const io = memoryIo(tokenDoc('PRIMARY'), { identify: async () => 'me@example.com' })
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])
    const resolved = await resolvePrimaryCredential(pool, { baseDir, homeDir: baseDir, io, log: () => {} })
    assert.equal(resolved?.email, 'me@example.com')
    assert.equal(credentialFingerprint(readPrimaryCredential(baseDir)?.raw), 'r:PRIMARY')
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

// ---- the corruption guards -------------------------------------------------

test('a secondary whose credential was overwritten is refused, not run', async () => {
  const baseDir = tmp('agy-dup-')
  const homeDir = tmp('agy-dup-home-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    // The historical corruption: the secondary's file holds the PRIMARY token.
    const accDir = tmp('agy-dup-acc-')
    const file = writeAccountToken(accDir, tokenDoc('PRIMARY'))
    const before = readFileSync(file, 'utf8')

    const io = memoryIo(tokenDoc('PRIMARY'))
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])

    await assert.rejects(
      () =>
        acquireCredentialSlot(account('q98', accDir, { email: 'q98@example.com' }), pool, {
          baseDir,
          homeDir,
          io,
          log: () => {},
        }),
      (err: unknown) => err instanceof SlotUnavailableError && /SAME credential as the primary/.test(String(err)),
    )

    assert.equal(readFileSync(file, 'utf8'), before, 'the account file must be left untouched')
    assert.equal(credentialFingerprint(io.current), 'r:PRIMARY', 'the primary must still own the slot')
    assert.equal(credentialSlotMutex.pending, 0, 'a refused handoff must not leak the mutex')
  } finally {
    for (const d of [baseDir, homeDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('a foreign slot takeover is never written back into the account file', async () => {
  const baseDir = tmp('agy-takeover-')
  const homeDir = tmp('agy-takeover-home-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const accDir = tmp('agy-takeover-acc-')
    const file = writeAccountToken(accDir, tokenDoc('SECOND', 'access-second'))
    const before = readFileSync(file, 'utf8')

    const io = memoryIo(tokenDoc('PRIMARY'))
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])

    const lease = await acquireCredentialSlot(account('q98', accDir, { email: 'q98@example.com' }), pool, {
      baseDir,
      homeDir,
      io,
      log: () => {},
    })
    assert.ok(lease)
    assert.equal(credentialFingerprint(io.current), 'r:SECOND', 'the secondary owns the slot during its run')

    // Another account grabs the slot while this run is still live.
    io.writeSlot(tokenDoc('INTRUDER'))
    lease.release()

    assert.equal(
      readFileSync(file, 'utf8'),
      before,
      'a foreign credential must never be copied into the account file',
    )
    assert.equal(credentialFingerprint(io.current), 'r:PRIMARY', 'the primary is restored afterwards')
    assert.equal(credentialSlotMutex.pending, 0)
  } finally {
    for (const d of [baseDir, homeDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('a refreshed token from the same grant is persisted back and the primary restored', async () => {
  const baseDir = tmp('agy-refresh-')
  const homeDir = tmp('agy-refresh-home-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const accDir = tmp('agy-refresh-acc-')
    const file = writeAccountToken(accDir, tokenDoc('SECOND', 'access-old'))

    const io = memoryIo(tokenDoc('PRIMARY'))
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])

    const lease = await acquireCredentialSlot(account('q98', accDir, { email: 'q98@example.com' }), pool, {
      baseDir,
      homeDir,
      io,
      log: () => {},
    })

    assert.ok(lease)
    // agy rotated the access token in place; the grant identity is unchanged.
    io.writeSlot(tokenDoc('SECOND', 'access-new'))
    lease.release()

    const persisted = parseCredentialDoc(readFileSync(file, 'utf8'))
    assert.equal(persisted?.refreshToken, 'SECOND')
    assert.equal(persisted?.accessToken, 'access-new', 'the refreshed access token is written back')
    assert.equal(credentialFingerprint(io.current), 'r:PRIMARY', 'the primary is restored afterwards')
    assert.equal(credentialSlotMutex.pending, 0)
  } finally {
    for (const d of [baseDir, homeDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('a running lease does not overwrite a newly reauthenticated account', async () => {
  const baseDir = tmp('agy-reauth-')
  const homeDir = tmp('agy-reauth-home-')
  const accDir = tmp('agy-reauth-acc-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const file = writeAccountToken(accDir, tokenDoc('OLD'))
    const io = memoryIo(tokenDoc('PRIMARY'))
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])
    const lease = await acquireCredentialSlot(account('backup', accDir), pool, { baseDir, homeDir, io, log: () => {} })
    const replacement = tokenDoc('NEW')
    writeFileSync(file, replacement)
    io.writeSlot(tokenDoc('OLD', 'refreshed-old'))
    lease!.release()
    assert.equal(readFileSync(file, 'utf8'), replacement)
  } finally {
    for (const d of [baseDir, homeDir, accDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('a secondary with no credential file is refused instead of running as the primary', async () => {
  const baseDir = tmp('agy-nocred-')
  const homeDir = tmp('agy-nocred-home-')
  try {
    writePrimaryCredential({ raw: tokenDoc('PRIMARY'), email: 'me@example.com', savedAt: 1 }, baseDir)
    const accDir = tmp('agy-nocred-acc-')
    const io = memoryIo(tokenDoc('PRIMARY'))
    const pool = fakePool([account('acc_primary', undefined, { systemHome: true, email: 'me@example.com' })])

    await assert.rejects(
      () =>
        acquireCredentialSlot(account('dao', accDir, { email: 'dao@example.com' }), pool, {
          baseDir,
          homeDir,
          io,
          log: () => {},
        }),
      (err: unknown) => err instanceof SlotUnavailableError && /no stored credential/.test(String(err)),
    )
    assert.equal(credentialFingerprint(io.current), 'r:PRIMARY')
    assert.equal(credentialSlotMutex.pending, 0)
  } finally {
    for (const d of [baseDir, homeDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('findDuplicateCredentialIdentities reports accounts sharing one login', () => {
  const homeDir = tmp('agy-finddup-home-')
  try {
    const a = tmp('agy-finddup-a-')
    const b = tmp('agy-finddup-b-')
    const c = tmp('agy-finddup-c-')
    writeAccountToken(a, tokenDoc('SHARED'))
    writeAccountToken(b, tokenDoc('SHARED'))
    writeAccountToken(c, tokenDoc('UNIQUE'))

    const reports = findDuplicateCredentialIdentities(
      [account('q98', a), account('ele', b), account('dao', c)],
      homeDir,
    )
    assert.equal(reports.length, 1)
    assert.deepEqual(reports[0]?.locations.sort(), ['ele', 'q98'])
    assert.equal(reports[0]?.fingerprint, 'r:SHARED')
  } finally {
    rmSync(homeDir, { recursive: true, force: true })
  }
})

