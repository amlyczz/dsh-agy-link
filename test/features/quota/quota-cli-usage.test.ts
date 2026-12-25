// CLI usage scraping guards: when the `agy` CLI is allowed to answer for a
// credential slot, the credential-slot mutex, and the REST fallback when it
// is refused.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { QuotaService } from '../../../src/host/quota.ts'
import { credentialSlotMutex } from '../../../src/host/credential-slot.ts'
import { makeTempPool, writeAccountToken } from './quota-fixtures.ts'

test('REGRESSION: isolated pool accounts never consult the CLI nor pay a keystore read', async () => {
  // 2026-10-26: every pool row displayed the slot owner's numbers with identical
  // reset instants. gy reads the OS keystore before the per-HOME token file,
  // so the CLI can only ever answer for the account that owns that store — the
  // system login. Isolated accounts must therefore never spawn it, and the
  // rejection must not even read the keystore (four PowerShell cold starts per
  // poll would make the pool needlessly slow).
  const { dir, pool } = makeTempPool('agy-quota-cliiso-')
  const acc = pool.createAccountSlot('isolated')
  let keystoreReads = 0
  class CountingService extends QuotaService {
    override async readSystemKeychainToken() {
      keystoreReads++
      return { accessToken: 'ya29.owner', refreshToken: '1//OWNER' }
    }
  }
  const svc = new CountingService(pool, () => '', () => null, { bin: () => 'agy' })
  const read = (
    svc as unknown as { readCliUsageFamilies(a: unknown): Promise<unknown> }
  ).readCliUsageFamilies.bind(svc)
  assert.equal(await read(acc), null, 'an isolated account must fall back to the REST path')
  assert.equal(keystoreReads, 0, 'the fast reject must not touch the keystore')
})

test('the CLI is refused for the primary while the slot carries another grant', async () => {
  const { dir, pool } = makeTempPool('agy-quota-cliguard-')
  const primary = pool.getAccounts().find((a) => a.systemHome)
  assert.ok(primary, 'bootstrap default primary exists')

  const build = (slot: { refreshToken: string }, own: { refreshToken: string }) => {
    class Guarded extends QuotaService {
      override async readSystemKeychainToken() {
        return { accessToken: 'ya29.' + slot.refreshToken, ...slot }
      }
      override async getStoredToken() {
        return { accessToken: 'ya29.' + own.refreshToken, ...own }
      }
    }
    return new Guarded(pool, () => '', () => null, { bin: () => 'agy' }) as unknown as {
      cliSlotHoldsAccount(a: unknown): Promise<boolean>
    }
  }

  assert.equal(
    await build({ refreshToken: '1//OTHER' }, { refreshToken: '1//PRIMARY' }).cliSlotHoldsAccount(primary),
    false,
    'a handed-over slot belongs to a secondary; its numbers must not land on the primary',
  )
  assert.equal(
    await build({ refreshToken: '1//PRIMARY' }, { refreshToken: '1//PRIMARY' }).cliSlotHoldsAccount(primary),
    true,
    'the owner is allowed to read CLI usage',
  )
})

test('cliSlotHoldsAccount refuses when neither durable primary credential nor disk token exists', async () => {
  const { dir, pool } = makeTempPool('agy-quota-noselfmatch-')
  const primary = pool.getAccounts().find((a) => a.systemHome)
  assert.ok(primary)

  class ServiceWithoutAuthoritativeStore extends QuotaService {
    override async readSystemKeychainToken() {
      // The slot holds some token (e.g. secondary account's token)
      return { accessToken: 'ya29.slot', refreshToken: '1//SLOT' }
    }
    // The contract under test is "no durable primary AND no disk token". Without
    // this stub the test reads the DEVELOPER's real ~/.gemini token file: on a
    // machine where agy has signed in it takes the `stored !== null` branch and
    // fails, while a clean CI runner passes. Pin the environment instead.
    override async getStoredToken(): Promise<null> {
      return null
    }
  }

  const svc = new ServiceWithoutAuthoritativeStore(pool, () => '', () => null, { bin: () => 'agy' }) as unknown as {
    cliSlotHoldsAccount(a: unknown): Promise<boolean>
  }

  // The refusal contract differs per platform because only Windows swaps the
  // shared credential slot between accounts:
  //  - Windows: no durable primary credential and no disk token means we cannot
  //    prove the slot is ours, so it must refuse (never self-match).
  //  - Linux/macOS: `agy` keeps the primary credential in the OS keyring only
  //    (#143), so a pool with no sibling can safely claim the slot; refusing
  //    here would kill CLI-based quota for every keyring-only primary.
  const expected = process.platform === "win32" ? false : true
  assert.equal(await svc.cliSlotHoldsAccount(primary), expected)
})

test('readCliUsageFamilies acquires credentialSlotMutex and degrades to REST on contention', async () => {
  if (process.platform !== 'win32') return
  const { dir, pool } = makeTempPool('agy-quota-mutex-')
  const primary = pool.getAccounts().find((a) => a.systemHome)
  assert.ok(primary)

  class MutexAwareService extends QuotaService {
    override async readSystemKeychainToken() {
      return { accessToken: 'ya29.primary', refreshToken: '1//PRIMARY' }
    }
    override async getStoredToken() {
      return { accessToken: 'ya29.primary', refreshToken: '1//PRIMARY' }
    }
  }

  const svc = new MutexAwareService(pool, () => '', () => null, { bin: () => 'agy' })
  const read = (
    svc as unknown as { readCliUsageFamilies(a: unknown): Promise<unknown> }
  ).readCliUsageFamilies.bind(svc)

  // Hold the mutex externally (simulating a secondary account's in-flight turn)
  const release = await credentialSlotMutex.acquire({ timeoutMs: 10_000 })
  try {
    // With mutex held by another turn, readCliUsageFamilies must time out on the mutex
    // and safely return null (triggering REST fallback) instead of reading the secondary's slot
    const result = await read(primary)
    assert.equal(result, null, 'must degrade to REST when credential slot is busy')
  } finally {
    release()
  }
})

test("cliSlotHoldsAccount refuses a slot that belongs to a sibling isolated account", async () => {
  const { dir, pool } = makeTempPool('agy-quota-sibling-slot-')
  pool.setAccountEnabled("acc_primary", false)
  const secondary = pool.createAccountSlot("sib")
  const primary = pool.getAccounts().find((a) => a.systemHome)
  assert.ok(primary)
  assert.ok(secondary.dir)
  const token = { accessToken: "a-sib", refreshToken: "1//SIBLING" }
  class SiblingSlotService extends QuotaService {
    override async readSystemKeychainToken() {
      return token
    }
    override async getStoredToken(a: { id?: string }) {
      return a.id === secondary.id ? token : null
    }
  }
  const svc = new SiblingSlotService(pool, () => "", () => null, { bin: () => "agy" }) as unknown as {
    cliSlotHoldsAccount(a: unknown): Promise<boolean>
  }
  assert.equal(await svc.cliSlotHoldsAccount(primary), false)
})
