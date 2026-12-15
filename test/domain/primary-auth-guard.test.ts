import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sandboxEnv } from '../helpers/sandbox-env.ts'
import type { ManagedAccount } from '../../src/common/pool-types.ts'
import { canUseStoredPrimaryCredential, readPrimaryGrantHashesAt, resolvePrimaryCredentialAt } from '../../src/domain/credentials/resolve.ts'
import { slotLockFilePath } from '../../src/domain/credentials/lock.ts'
import { hashCredentialFingerprint, lastInstalledFingerprintPath, writeLastInstalledFingerprintAt, writePrimaryCredentialAt, readPrimaryCredentialAt, readLastInstalledFingerprintAt } from '../../src/domain/credentials/docs.ts'
import { restorePrimarySlotRespectingExternal } from '../../src/domain/credentials/external-guard.ts'
import { acquireCredentialSlotAt } from '../../src/domain/credentials/slot.ts'
import { recoverPrimarySlotAt } from '../../src/domain/credentials/guards.ts'
import type { CredentialPlatform } from '../../src/domain/credentials/platform.ts'
import { syncPrimarySlotFromStore } from '../../src/host/quota-cli-deps.ts'
import { prepareAccountTokenForSpawn, reinstallCredential } from '../../src/host/credential-slot.ts'

const token = (grant: string, email: string) => JSON.stringify({ token: { refresh_token: grant, access_token: 'access', expiry: new Date(Date.now() + 3600000).toISOString() }, email, auth_method: 'consumer' })
function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-primary-auth-'))
  const restoreEnv = sandboxEnv(dir)
  t.after(() => { restoreEnv(); rmSync(dir, { recursive: true, force: true }) })
  const primary: ManagedAccount = { id: 'acc_primary', alias: 'primary', email: 'primary@example.test', dir: '', systemHome: true, enabled: true, createdAt: 1, cooldowns: {}, quotas: {}, authRequired: true, authError: 'invalid_grant' }
  const secondary: ManagedAccount = { id: 'secondary', alias: 'secondary', email: 'secondary@example.test', dir: join(dir, 'secondary'), enabled: true, createdAt: 1, cooldowns: {}, quotas: {} }
  const pool = { getAccounts: () => [primary, secondary] }
  const raw = token('primary-grant', primary.email!)
  let live: string | null = raw
  let writes = 0
  let identify = 0
  const io: CredentialPlatform = { platform: 'win32', readSlot: () => live, writeSlot: v => { writes++; live = v; return true }, identify: async v => { identify++; return v ? JSON.parse(v).email : undefined } }
  writePrimaryCredentialAt({ raw, email: primary.email!, savedAt: 1 }, dir)
  return { dir, primary, secondary, pool, raw, io, writes: () => writes, identifies: () => identify, live: () => live, setLive: (v: string) => { live = v } }
}
test('rejects flagged/auth-rejected primary cache but permits forced verified recovery', async t => {
  const f = fixture(t)
  assert.equal(canUseStoredPrimaryCredential(f.pool), false)
  const input = { baseDir: f.dir, homeDir: f.dir, platform: f.io }
  assert.equal(await resolvePrimaryCredentialAt(f.pool, input), null)
  assert.equal(f.identifies(), 0)
  assert.equal((await resolvePrimaryCredentialAt(f.pool, { ...input, force: true }))?.email, f.primary.email)
  assert.equal(f.identifies(), 1)
  f.primary.authRequired = false
  assert.equal(canUseStoredPrimaryCredential(f.pool), false)
  delete f.primary.authError
  assert.equal(canUseStoredPrimaryCredential(f.pool), true)
  f.primary.quotaUnavailable = { reason: 'auth', since: 1, retryAfter: 2 }
  assert.equal(canUseStoredPrimaryCredential(f.pool), false)
})
test('restore and quota sync never reinstall a rejected primary', t => {
  const f = fixture(t)
  f.setLive(token('secondary', f.secondary.email!))
  assert.equal(restorePrimarySlotRespectingExternal({ pool: f.pool, io: f.io, primaryRaw: f.raw, baseDir: f.dir, log: () => {}, respectExternalSignIn: false, contextLabel: 'test' }), false)
  assert.equal(syncPrimarySlotFromStore(f.io, f.dir, { pool: f.pool, log: () => {} }), false)
  assert.equal(f.writes(), 0)
})
test('failed restore does not record success or an installed fingerprint', t => {
  const f = fixture(t)
  f.primary.authRequired = false; delete f.primary.authError
  f.setLive(token('secondary', f.secondary.email!))
  f.io.writeSlot = () => false
  assert.equal(restorePrimarySlotRespectingExternal({ pool: f.pool, io: f.io, primaryRaw: f.raw, baseDir: f.dir, log: () => {}, respectExternalSignIn: false, contextLabel: 'test' }), false)
  assert.equal(readLastInstalledFingerprintAt(f.dir), null)
})
test('primary cannot fast-path or recover with a rejected cache', async t => {
  const f = fixture(t)
  const input = { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {} }
  await assert.rejects(acquireCredentialSlotAt(f.primary, f.pool, input), /Cannot verify/)
  assert.deepEqual(await recoverPrimarySlotAt(f.pool, input), { restored: false, reason: 'unverifiable' })
  assert.equal(f.writes(), 0)
})
test('secondary works without a valid primary and never restores it', async t => {
  const f = fixture(t)
  const file = join(f.secondary.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  mkdirSync(join(f.secondary.dir, '.gemini', 'antigravity-cli'), { recursive: true })
  const raw = token('secondary-grant', f.secondary.email!)
  writeFileSync(file, raw)
  const lease = await acquireCredentialSlotAt(f.secondary, f.pool, { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {} })
  assert.equal(f.live(), raw)
  lease!.release()
  assert.equal(f.writes(), 1)
  assert.equal(f.live(), raw)
  assert.equal(readFileSync(file, 'utf8'), raw)
})
test('auth failure during a primary lease prevents token writeback', async t => {
  const f = fixture(t)
  f.primary.authRequired = false; delete f.primary.authError
  const lease = await acquireCredentialSlotAt(f.primary, f.pool, { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {} })
  f.setLive(token('primary-grant', f.primary.email!))
  const rotated = JSON.parse(f.live()!); rotated.token.access_token = 'rotated'; f.setLive(JSON.stringify(rotated))
  f.primary.authRequired = true
  lease!.release()
  assert.equal(readPrimaryCredentialAt(f.dir)?.raw, f.raw)
})
test('spawn preparation and reinstall reject failed primary refresh', async t => {
  const f = fixture(t)
  assert.equal(await prepareAccountTokenForSpawn({ pool: f.pool, account: f.primary, quota: { getValidAccessToken: async () => null }, poolDir: f.dir, homeDir: f.dir }), false)
  assert.equal(reinstallCredential(f.raw, { pool: f.pool, baseDir: f.dir, homeDir: f.dir, io: f.io }), false)
  assert.equal(f.writes(), 0)
})

for (const parallel of [false, true]) {
  test(`rejects duplicate legacy grant from rejected primary (parallel=${parallel})`, async t => {
    const f = fixture(t)
    const raw = JSON.stringify({ token: { refresh_token: 'primary-grant', access_token: 'legacy-access' } })
    writePrimaryCredentialAt({ raw, email: f.primary.email!, savedAt: 1 }, f.dir)
    const file = join(f.secondary.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    mkdirSync(join(f.secondary.dir, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(file, raw)
    const input = { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {}, parallel }
    assert.equal(await resolvePrimaryCredentialAt(f.pool, input), null)
    await assert.rejects(async () => {
      const lease = await acquireCredentialSlotAt(f.secondary, f.pool, input)
      lease?.release()
    }, /SAME credential/)
    assert.equal(f.writes(), 0)
  })
}

test('rejects duplicate legacy grant known only from the rejected primary token file', async t => {
  const f = fixture(t)
  const raw = JSON.stringify({ token: { refresh_token: 'primary-grant', access_token: 'legacy-access' } })
  rmSync(join(f.dir, '.primary-credential.json'))
  for (const dir of [f.dir, f.secondary.dir]) {
    mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), raw)
  }
  await assert.rejects(async () => {
    const lease = await acquireCredentialSlotAt(f.secondary, f.pool, { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {} })
    lease?.release()
  }, /SAME credential/)
  assert.equal(f.writes(), 0)
  assert.equal(existsSync(join(f.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token.bak')), false)
})

test('rejects a duplicate legacy grant before joining an installed secondary', async t => {
  const f = fixture(t)
  const raw = JSON.stringify({ token: { refresh_token: 'secondary-grant', access_token: 'legacy-access' } })
  mkdirSync(join(f.secondary.dir, '.gemini', 'antigravity-cli'), { recursive: true })
  writeFileSync(join(f.secondary.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), raw)
  const input = { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {}, dispatchTimeoutMs: 100 }
  const first = await acquireCredentialSlotAt(f.secondary, f.pool, input)
  try {
    writePrimaryCredentialAt({ raw, email: f.primary.email!, savedAt: 2 }, f.dir)
    await assert.rejects(async () => {
      const lease = await acquireCredentialSlotAt(f.secondary, f.pool, input)
      lease?.release()
    }, /SAME credential/)
    assert.equal(f.writes(), 1)
  } finally { first?.release() }
})

test('accepts a distinct legacy grant while the primary requires authentication', async t => {
  const f = fixture(t)
  const raw = JSON.stringify({ token: { refresh_token: 'secondary-grant', access_token: 'legacy-access' } })
  mkdirSync(join(f.secondary.dir, '.gemini', 'antigravity-cli'), { recursive: true })
  writeFileSync(join(f.secondary.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), raw)
  const lease = await acquireCredentialSlotAt(f.secondary, f.pool, { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {} })
  assert.equal(f.live(), raw)
  lease?.release()
  assert.equal(f.writes(), 1)
})

function activeLegacyFixture(t: test.TestContext, durable: boolean) {
  const f = fixture(t)
  const raw = JSON.stringify({ token: { refresh_token: 'secondary-grant', access_token: 'legacy-access' } })
  const activeFile = join(f.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  for (const [dir, value] of [[f.dir, f.raw], [f.secondary.dir, raw]] as const) {
    mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), value)
  }
  if (!durable) rmSync(join(f.dir, '.primary-credential.json'))
  const input = { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {}, dispatchTimeoutMs: 1000 }
  return { ...f, raw, activeFile, input }
}

for (const durable of [true, false]) {
  test(`distinct legacy secondary allows second and third joins with active-file residue (durable=${durable})`, async t => {
    const f = activeLegacyFixture(t, durable)
    const leases = [await acquireCredentialSlotAt(f.secondary, f.pool, f.input)]
    try {
      // The running CLI can leave the installed secondary grant in shared HOME.
      writeFileSync(f.activeFile, f.raw)
      leases.push(await acquireCredentialSlotAt(f.secondary, f.pool, f.input))
      leases.push(await acquireCredentialSlotAt(f.secondary, f.pool, f.input))
      assert.equal(leases.length, 3)
      assert.equal(f.writes(), 1)
      assert.equal(f.live(), f.raw)
    } finally { for (const lease of leases.reverse()) lease?.release() }
  })

  test(`distinct legacy secondary reacquires after release with active-file residue (durable=${durable})`, async t => {
    const f = activeLegacyFixture(t, durable)
    const first = await acquireCredentialSlotAt(f.secondary, f.pool, f.input)
    writeFileSync(f.activeFile, f.raw)
    first?.release()
    const next = await acquireCredentialSlotAt(f.secondary, f.pool, f.input)
    try {
      assert.equal(f.live(), f.raw)
      assert.equal(f.writes(), 2)
    } finally { next?.release() }
  })

  test(`another secondary queues and installs after an active-file legacy secondary (durable=${durable})`, async t => {
    const f = activeLegacyFixture(t, durable)
    const third: ManagedAccount = { ...f.secondary, id: 'third', alias: 'third', email: 'third@example.test', dir: join(f.dir, 'third') }
    const thirdRaw = JSON.stringify({ token: { refresh_token: 'third-grant', access_token: 'legacy-access' } })
    mkdirSync(join(third.dir, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(third.dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), thirdRaw)
    const pool = { getAccounts: () => [f.primary, f.secondary, third] }
    const first = await acquireCredentialSlotAt(f.secondary, pool, f.input)
    writeFileSync(f.activeFile, f.raw)
    const pending = acquireCredentialSlotAt(third, pool, f.input)
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(settled, false, 'T must wait for S to release')
    } finally { first?.release() }
    const next = await pending
    try {
      assert.equal(f.live(), thirdRaw)
      assert.equal(f.writes(), 2)
    } finally { next?.release() }
  })

}

// ---- review follow-ups (#337): each case failed on the earlier revision ----

function tokenFile(dir: string): string {
  mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
  return join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
}

for (const record of ['primary install', 'legacy record'] as const) {
  test(`without a durable store, a last-installed primary grant still counts as primary evidence (${record})`, async t => {
    const f = fixture(t)
    rmSync(join(f.dir, '.primary-credential.json'))
    writeFileSync(tokenFile(f.dir), f.raw)
    if (record === 'primary install') writeLastInstalledFingerprintAt(f.raw, f.dir, 'primary')
    else writeFileSync(lastInstalledFingerprintPath(f.dir), JSON.stringify({ hash: hashCredentialFingerprint(f.raw), updatedAt: 1 }))
    // An overwritten secondary login: the primary's grant without an email.
    writeFileSync(tokenFile(f.secondary.dir), JSON.stringify({ token: { refresh_token: 'primary-grant', access_token: 'legacy-access' } }))
    f.setLive(token('other-grant', 'other@example.test'))
    await assert.rejects(async () => {
      const lease = await acquireCredentialSlotAt(f.secondary, f.pool, { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {} })
      lease?.release()
    }, /SAME credential/)
    assert.equal(f.writes(), 0)
  })
}

test('primary grant evidence is kept as irreversible hashes', t => {
  const f = fixture(t)
  rmSync(join(f.dir, '.primary-credential.json'))
  writeFileSync(tokenFile(f.dir), f.raw)
  const hashes = readPrimaryGrantHashesAt(f.pool, f.dir, f.dir)
  assert.equal(hashes.length, 1)
  assert.match(hashes[0]!, /^[0-9a-f]{64}$/)
  assert.doesNotMatch(JSON.stringify(hashes), /primary-grant/)
})

/** Hold the cross-process slot lock; while it is held, reject the primary, then let go. */
function rejectPrimaryDuringLockWait(f: ReturnType<typeof fixture>): void {
  writeFileSync(slotLockFilePath(f.dir), JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), holder: 'test' }))
  setTimeout(() => {
    f.primary.authRequired = true
    f.primary.authError = 'invalid_grant'
    unlinkSync(slotLockFilePath(f.dir))
  }, 150)
}

test('a primary rejected while a primary run waits for the slot lock is not installed', async t => {
  const f = fixture(t)
  f.primary.authRequired = false; delete f.primary.authError
  f.setLive(token('secondary-grant', f.secondary.email!))
  rejectPrimaryDuringLockWait(f)
  await assert.rejects(async () => {
    const lease = await acquireCredentialSlotAt(f.primary, f.pool, { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {}, dispatchTimeoutMs: 5000 })
    lease?.release()
  }, /rejected while this run waited/)
  assert.equal(f.writes(), 0)
  assert.equal(existsSync(slotLockFilePath(f.dir)), false, 'the lock is released on refusal')
})

test('a primary rejected while recovery waits for the slot lock is not restored', async t => {
  const f = fixture(t)
  f.primary.authRequired = false; delete f.primary.authError
  const leftover = token('secondary-grant', f.secondary.email!)
  writeFileSync(tokenFile(f.secondary.dir), leftover)
  f.setLive(leftover)
  rejectPrimaryDuringLockWait(f)
  assert.deepEqual(await recoverPrimarySlotAt(f.pool, { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {} }), { restored: false, reason: 'unverifiable' })
  assert.equal(f.writes(), 0)
  assert.equal(f.live(), leftover)
})

for (const durable of [true, false]) {
  test(`respectExternalSignIn: a secondary may replace the rejected primary's own grant (durable=${durable})`, async t => {
    const f = fixture(t)
    if (!durable) {
      rmSync(join(f.dir, '.primary-credential.json'))
      writeFileSync(tokenFile(f.dir), f.raw)
    }
    writeFileSync(lastInstalledFingerprintPath(f.dir), JSON.stringify({ hash: 'f'.repeat(64), updatedAt: 1 }))
    const raw = token('secondary-grant', f.secondary.email!)
    writeFileSync(tokenFile(f.secondary.dir), raw)
    const lease = await acquireCredentialSlotAt(f.secondary, f.pool, { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {}, respectExternalSignIn: true })
    try {
      assert.equal(f.live(), raw)
    } finally { lease?.release() }
  })
}

test('respectExternalSignIn: a slot grant this plugin last installed is not external', async t => {
  const f = fixture(t)
  const left = token('departed-grant', 'departed@example.test')
  f.setLive(left)
  writeLastInstalledFingerprintAt(left, f.dir, 'secondary')
  const raw = token('secondary-grant', f.secondary.email!)
  writeFileSync(tokenFile(f.secondary.dir), raw)
  const lease = await acquireCredentialSlotAt(f.secondary, f.pool, { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {}, respectExternalSignIn: true })
  try {
    assert.equal(f.live(), raw)
  } finally { lease?.release() }
})

test('respectExternalSignIn: with the primary dismissed, the grant this plugin last installed is not external', async t => {
  const f = fixture(t)
  const pool = { getAccounts: () => [f.secondary] }
  const left = token('departed-grant', 'departed@example.test')
  f.setLive(left)
  writeLastInstalledFingerprintAt(left, f.dir, 'secondary')
  const raw = token('secondary-grant', f.secondary.email!)
  writeFileSync(tokenFile(f.secondary.dir), raw)
  const lease = await acquireCredentialSlotAt(f.secondary, pool, { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {}, respectExternalSignIn: true })
  try {
    assert.equal(f.live(), raw)
  } finally { lease?.release() }
})

test('respectExternalSignIn still preserves an unknown sign-in while the primary is rejected', async t => {
  const f = fixture(t)
  const external = token('external-grant', 'someone@example.test')
  f.setLive(external)
  writeFileSync(tokenFile(f.secondary.dir), token('secondary-grant', f.secondary.email!))
  await assert.rejects(async () => {
    const lease = await acquireCredentialSlotAt(f.secondary, f.pool, { baseDir: f.dir, homeDir: f.dir, platform: f.io, log: () => {}, respectExternalSignIn: true })
    lease?.release()
  }, /external standalone AGY sign-in/)
  assert.equal(f.live(), external)
  assert.equal(f.writes(), 0)
})

test('reinstall gates on the primary identity, not on the disk-mirror flag', t => {
  const f = fixture(t)
  f.setLive(token('other-grant', 'other@example.test'))
  assert.equal(reinstallCredential(f.raw, { pool: f.pool, baseDir: f.dir, homeDir: f.dir, io: f.io, primary: true, syncPrimaryDisk: false }, 'primary alias'), false)
  assert.equal(f.writes(), 0)
  const raw = token('secondary-grant', f.secondary.email!)
  assert.equal(reinstallCredential(raw, { pool: f.pool, baseDir: f.dir, homeDir: f.dir, io: f.io, primary: false, syncPrimaryDisk: true }, 'secondary'), true)
  assert.equal(f.live(), raw)
})
