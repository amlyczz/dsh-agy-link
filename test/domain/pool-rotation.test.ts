import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { modelFamilyOf, needsAuthReverify, shouldPollAccount } from '../../src/common/pool-types.ts'
import { AccountPoolManager, defaultPoolDir } from '../../src/host/pool.ts'

test('getActiveAccountId and proactive rotation when account enters cooldown or exhausts quota', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-active-rotate-'))
  const pool = new AccountPoolManager(dir)
  const accA = pool.getAccounts()[0]!
  const accB = pool.createAccountSlot('Account B')

  // Initially getActiveAccountId picks Account A
  assert.equal(pool.getActiveAccountId('google'), accA.id)
  assert.equal(pool.getPoolData().lastActiveAccountId, accA.id)

  // When A fails and hits 429, pool proactively rotates to Account B immediately
  pool.recordFailure(accA.id, 'google', '429 Rate Limit')
  assert.equal(pool.getPoolData().lastActiveAccountId, accB.id)
  assert.equal(pool.getActiveAccountId('google'), accB.id)

  // When B quota is exhausted via updateAccountQuotas, and A is still in cooldown:
  // getActiveAccountId returns primaryAccountId / first account fallback
  const futureReset = new Date(Date.now() + 300_000).toISOString()
  pool.updateAccountQuotas(accB.id, {
    google: {
      remainingFraction: 0.01,
      resetTime: futureReset,
      models: [],
    },
  })
  // Both are exhausted, but getActiveAccountId doesn't throw and falls back gracefully
  assert.equal(pool.getActiveAccountId('google'), accA.id)
})

test('proactive rotation benches a 4% account before it dies (2026-10-17 incident)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-lowquota-'))
  const pool = new AccountPoolManager(dir)
  const accA = pool.getAccounts()[0]!
  const accB = pool.createAccountSlot('Account B')

  // Primary is pinned (active) and reported 4.07% remaining with a future
  // reset. The old 2% gate called this "still eligible", so the sticky
  // affinity kept every session pinned to it while three parallel turns
  // slammed into the wall together — q98 sat idle at 100% the whole time.
  const futureReset = new Date(Date.now() + 13.5 * 3600_000).toISOString()
  // Production order: the account was IN USE (pinned active), then its quota
  // refresh reported 4.07% — the refresh itself must rotate away from it.
  pool.markAccountActive(accA.id)
  pool.updateAccountQuotas(accA.id, {
    google: {
      remainingFraction: 0.040659066,
      resetTime: futureReset,
      weeklyFraction: 0.040659066,
      weeklyResetTime: futureReset,
      models: [],
    },
  })

  // The quota refresh itself must rotate away from the drying account...
  assert.equal(
    pool.getPoolData().lastActiveAccountId,
    accB.id,
    'updateAccountQuotas must advance off an account below the rotation threshold',
  )
  // ...and the benched account stays out of sticky affinity and selection.
  assert.equal(pool.isAccountEligible(pool.getAccount(accA.id)!, 'google'), false, '4% must be benched proactively, not served until it dies')
  assert.equal(pool.getActiveAccountId('google'), accB.id)
  assert.equal(pool.selectAccount('google')?.id, accB.id)
})

test('explainIneligibility separates quota rotation from cooldown, and clear-cooldown can lift it', () => {
  // Regression: every ineligible account used to be reported as "in cooldown",
  // and the advertised remedy `/agy clear-cooldown` only deleted cooldowns — so
  // a quota-benched account produced the same error forever.
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-quota-bench-'))
  const pool = new AccountPoolManager(dir)
  const acc = pool.getAccounts()[0]!
  const reset = new Date(Date.now() + 2 * 3600_000).toISOString()

  pool.updateAccountQuotas(acc.id, {
    google: {
      remainingFraction: 0.093,
      resetTime: reset,
      weeklyFraction: 0.5,
      weeklyResetTime: reset,
      updatedAt: Date.now(),
    },
  })

  const benched = pool.getAccount(acc.id)!
  assert.equal(pool.explainIneligibility(benched, 'google'), 'quota', 'a low-quota bench is not a cooldown')
  assert.equal(pool.isAccountEligible(benched, 'google'), false)
  const countdown = pool.getEarliestAvailableCountdown('google')
  assert.ok(countdown !== null && countdown > 1.9 * 3600_000 && countdown <= 2 * 3600_000)

  // A real 429 is a different reason, so the adapter can word its hint correctly.
  pool.recordFailure(acc.id, 'anthropic', '429 Rate Limit', reset)
  assert.equal(pool.explainIneligibility(pool.getAccount(acc.id)!, 'anthropic'), 'cooldown')

  // An account without Claude access reports 'unsupported', never 'quota' or 'cooldown'
  const freeAcc = pool.createAccountSlot('FreeOnly')
  pool.updateAccountQuotas(freeAcc.id, { google: { remainingFraction: 1, resetTime: reset, updatedAt: Date.now() } })
  assert.equal(pool.explainIneligibility(pool.getAccount(freeAcc.id)!, 'anthropic'), 'unsupported')

  // The user-facing clear also lifts the low-quota bench for the cached snapshot.
  pool.clearCooldown(acc.id, 'google', true)
  assert.equal(pool.isAccountEligible(pool.getAccount(acc.id)!, 'google'), true)
  assert.equal(pool.getEarliestAvailableCountdown('google'), null)

  // It only bridges the snapshot it overrode: fresh data re-arms the gate.
  pool.updateAccountQuotas(acc.id, {
    google: {
      remainingFraction: 0.093,
      resetTime: reset,
      weeklyFraction: 0.5,
      weeklyResetTime: reset,
      updatedAt: Date.now() + 1,
    },
  })
  assert.equal(pool.isAccountEligible(pool.getAccount(acc.id)!, 'google'), false)

  // Internal callers (orphan release, CLI quota cleanup) must not disable the gate.
  pool.clearCooldown(acc.id, 'google')
  assert.equal(pool.isAccountEligible(pool.getAccount(acc.id)!, 'google'), false)
})

test('lastActiveAccountId is cleared when the active account is deleted, disabled or requires auth', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-cleanup-active-'))
  const pool = new AccountPoolManager(dir)
  const accB = pool.createAccountSlot('Account B')

  pool.markAccountActive(accB.id)
  assert.equal(pool.getPoolData().lastActiveAccountId, accB.id)

  // Disable B -> lastActiveAccountId cleared
  pool.setAccountEnabled(accB.id, false)
  assert.equal(pool.getPoolData().lastActiveAccountId, undefined)

  // Re-enable and mark active, then markAuthRequired -> cleared
  pool.setAccountEnabled(accB.id, true)
  pool.markAccountActive(accB.id)
  pool.markAuthRequired(accB.id, 'revoked')
  assert.equal(pool.getPoolData().lastActiveAccountId, undefined)

  // Clear auth and mark active, then delete -> cleared
  pool.clearAuthRequired(accB.id)
  pool.markAccountActive(accB.id)
  pool.deleteAccount(accB.id)
  assert.equal(pool.getPoolData().lastActiveAccountId, undefined)
})

test('getPoolData exposes authoritative activeAccountId and purges ghost abort cooldowns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-ghost-cd-'))
  const rawPool = {
    version: 1,
    accounts: [
      {
        id: 'acc_primary',
        alias: 'Primary',
        systemHome: true,
        dir: '',
        enabled: true,
        cooldowns: {
          google: {
            cooldownUntil: Date.now() + 600_000,
            reason: 'agy run aborted by caller',
          },
        },
        quotas: {},
      },
      {
        id: 'acc_sec',
        alias: 'Secondary',
        systemHome: false,
        dir: join(dir, 'acc_sec'),
        enabled: true,
        cooldowns: {},
        quotas: {},
      },
    ],
  }
  writeFileSync(join(dir, 'pool.json'), JSON.stringify(rawPool), 'utf8')

  const pool = new AccountPoolManager(dir)
  // Ghost cooldown on primary was purged
  assert.equal(pool.getAccount('acc_primary')?.cooldowns.google, undefined)
  // getPoolData exposes activeAccountId
  const data = pool.getPoolData()
  assert.equal(data.activeAccountId, 'acc_primary')
})

test('advanceAccount rotates to the next eligible account without a cooldown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-advance-'))
  const pool = new AccountPoolManager(dir)
  const a = pool.getAccounts()[0]!
  const b = pool.createAccountSlot('Second')
  const c = pool.createAccountSlot('Third')
  pool.markAccountActive(a.id)

  // Second is unavailable (disabled): the pointer must skip it.
  pool.setAccountEnabled(b.id, false)
  assert.equal(pool.advanceAccount(a.id, 'google'), c.id)
  assert.equal(pool.getPoolData().lastActiveAccountId, c.id)
  // No cooldown penalty is applied to the account we rotated away from.
  assert.equal(pool.getAccount(a.id)?.cooldowns.google, undefined)
  assert.equal(pool.getAccount(c.id)?.cooldowns.google, undefined)

})

test('advanceAccount returns null when no other account is eligible', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-advance-none-'))
  const pool = new AccountPoolManager(dir)
  const a = pool.getAccounts()[0]!
  pool.markAccountActive(a.id)
  // Only the account we are rotating away from exists: no move, no throw.
  assert.equal(pool.advanceAccount(a.id, 'google'), null)
  assert.equal(pool.getPoolData().lastActiveAccountId, a.id)
})

test('rotation drains the account whose quota expires soonest (use it or lose it)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-expiry-'))
  const pool = new AccountPoolManager(dir)
  const a = pool.getAccounts()[0]!
  const later = pool.createAccountSlot('Later')
  const sooner = pool.createAccountSlot('Sooner')
  const iso = (ms: number): string => new Date(ms).toISOString()
  const now = Date.now()
  // "later" sits next in pool order and is full; "sooner" has less quota but
  // its window refreshes in 20 minutes, so its residual is about to be lost.
  pool.updateAccountQuotas(later.id, { google: { remainingFraction: 1, resetTime: iso(now + 4 * 3600_000) } })
  pool.updateAccountQuotas(sooner.id, { google: { remainingFraction: 0.6, resetTime: iso(now + 20 * 60_000) } })
  pool.markAccountActive(a.id)

  // a is drained -> rotation must pick "sooner", not the next slot in order.
  pool.recordFailure(a.id, 'google', '429 Rate Limit')
  assert.equal(pool.getPoolData().lastActiveAccountId, sooner.id, 'soonest expiry wins over pool order')

  // And the no-cooldown timeout rotation follows the same policy.
  pool.markAccountActive(a.id)
  assert.equal(pool.advanceAccount(a.id, 'google'), sooner.id)
  assert.equal(pool.getAccount(sooner.id)?.cooldowns.google, undefined, 'rotation must not cool it down')
})

test('rotation falls back to pool order when no quota metadata exists yet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-expiry-none-'))
  const pool = new AccountPoolManager(dir)
  const a = pool.getAccounts()[0]!
  const b = pool.createAccountSlot('Second')
  pool.createAccountSlot('Third')
  pool.markAccountActive(a.id)
  // No resetTime anywhere: keep the legacy cyclic advance (next slot over,
  // never a bounce back to the drained primary).
  pool.recordFailure(a.id, 'google', '429 Rate Limit')
  assert.equal(pool.getPoolData().lastActiveAccountId, b.id)
})

test('rotation prioritizes weekly quota expiring soonest over 5h quota window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-weekly-prio-'))
  const pool = new AccountPoolManager(dir)
  const a = pool.getAccounts()[0]!
  const weeklySooner = pool.createAccountSlot('WeeklySooner')
  const fiveHourSooner = pool.createAccountSlot('FiveHourSooner')
  const iso = (ms: number): string => new Date(ms).toISOString()
  const now = Date.now()

  // weeklySooner: weekly quota resets in 1 day, 5h window resets in 4 hours
  pool.updateAccountQuotas(weeklySooner.id, {
    google: {
      weeklyFraction: 0.7,
      weeklyResetTime: iso(now + 86_400_000), // 1 day
      remainingFraction: 0.8,
      resetTime: iso(now + 4 * 3600_000), // 4 hours
    },
  })
  // fiveHourSooner: weekly quota resets in 6 days, 5h window resets in 15 minutes
  pool.updateAccountQuotas(fiveHourSooner.id, {
    google: {
      weeklyFraction: 0.9,
      weeklyResetTime: iso(now + 6 * 86_400_000), // 6 days
      remainingFraction: 0.5,
      resetTime: iso(now + 15 * 60_000), // 15 mins
    },
  })
  pool.markAccountActive(a.id)

  // a is drained -> rotation must pick weeklySooner because weekly quota is expiring sooner
  pool.recordFailure(a.id, 'google', '429 Rate Limit')
  assert.equal(pool.getPoolData().lastActiveAccountId, weeklySooner.id, 'weekly expiry must take precedence over 5h window')
})

test('rotation compares 5h quota window when weekly quota expiry is equal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-5h-tie-'))
  const pool = new AccountPoolManager(dir)
  const a = pool.getAccounts()[0]!
  const acc1 = pool.createAccountSlot('Acc1')
  const acc2 = pool.createAccountSlot('Acc2')
  const iso = (ms: number): string => new Date(ms).toISOString()
  const now = Date.now()

  // Both have identical weekly reset (2 days), but acc2 has 5h reset sooner (30 mins vs 3 hours)
  pool.updateAccountQuotas(acc1.id, {
    google: {
      weeklyFraction: 0.6,
      weeklyResetTime: iso(now + 2 * 86_400_000),
      remainingFraction: 0.8,
      resetTime: iso(now + 3 * 3600_000),
    },
  })
  pool.updateAccountQuotas(acc2.id, {
    google: {
      weeklyFraction: 0.6,
      weeklyResetTime: iso(now + 2 * 86_400_000),
      remainingFraction: 0.5,
      resetTime: iso(now + 30 * 60_000),
    },
  })
  pool.markAccountActive(a.id)

  pool.recordFailure(a.id, 'google', '429 Rate Limit')
  assert.equal(pool.getPoolData().lastActiveAccountId, acc2.id, 'sooner 5h reset wins when weekly reset is tied')
})

test('rotation remains sticky to active account while 5h and weekly quota remain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-sticky-drain-'))
  const pool = new AccountPoolManager(dir)
  const active = pool.getAccounts()[0]!
  const other = pool.createAccountSlot('OtherSooner')
  const iso = (ms: number): string => new Date(ms).toISOString()
  const now = Date.now()

  // active account has plenty of quota left
  pool.updateAccountQuotas(active.id, {
    google: {
      weeklyFraction: 0.6,
      weeklyResetTime: iso(now + 5 * 86_400_000),
      remainingFraction: 0.5,
      resetTime: iso(now + 3 * 3600_000),
    },
  })
  // other account has quota expiring much sooner
  pool.updateAccountQuotas(other.id, {
    google: {
      weeklyFraction: 0.3,
      weeklyResetTime: iso(now + 86_400_000),
      remainingFraction: 0.2,
      resetTime: iso(now + 20 * 60_000),
    },
  })
  pool.setActiveAccount(active.id, 'google')

  // selectAccount must stay sticky to active account as long as its quota is not exhausted
  const selected = pool.selectAccount('google')
  assert.equal(selected?.id, active.id, 'must not switch away from active account while quota remains')

  // Now active account exhausts its 5h quota (<= 2%)
  pool.updateAccountQuotas(active.id, {
    google: {
      weeklyFraction: 0.6,
      weeklyResetTime: iso(now + 5 * 86_400_000),
      remainingFraction: 0.01,
      resetTime: iso(now + 2 * 3600_000),
    },
  })
  const rotated = pool.selectAccount('google')
  assert.equal(rotated?.id, other.id, 'must automatically advance to next account once active account is exhausted')
})

test('getEarliestAvailableCountdown reports quota-window resets, not just cooldowns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-eta-'))
  const pool = new AccountPoolManager(dir)
  const iso = (ms: number): string => new Date(ms).toISOString()
  const now = Date.now()
  // A fully quota-drained pool knows exactly when it comes back; the old
  // cooldown-only countdown reported "no ETA" for it.
  pool.updateAccountQuotas(pool.getAccounts()[0]!.id, {
    google: { remainingFraction: 0, resetTime: iso(now + 30 * 60_000), weeklyFraction: 0.5, weeklyResetTime: iso(now + 5 * 86_400_000) },
  })
  const eta = pool.getEarliestAvailableCountdown('google')
  assert.ok(eta !== null && eta > 25 * 60_000 && eta <= 31 * 60_000, `expected ~30m ETA, got ${String(eta)}`)
  assert.equal(pool.getEarliestResetCountdown('google'), null, 'the cooldown-only view still sees nothing')
  // A cooling account with a nearer reset wins over a far quota reset.
  const other = pool.createAccountSlot('Second')
  pool.recordFailure(other.id, 'google', 'RESOURCE_EXHAUSTED (code 429). Resets in 2m0s.')
  const eta2 = pool.getEarliestAvailableCountdown('google')
  assert.ok(eta2 !== null && eta2 <= 3 * 60_000, `expected the cooldown to win, got ${String(eta2)}`)
})

test('a partial pool.json (missing cooldowns/quotas) is normalized instead of throwing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-partial-'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'pool.json'), JSON.stringify({
    version: 1,
    accounts: [
      { id: 'acc_primary', alias: 'Primary', dir: '', systemHome: true, enabled: true, createdAt: Date.now() },
      { id: 'acc_partial', alias: 'Partial', dir: '/tmp/partial', createdAt: Date.now() },
    ],
  }), 'utf8')
  const pool = new AccountPoolManager(dir)
  // Before normalization `acc.cooldowns[family]` threw a TypeError inside
  // selectAccount, so EVERY turn failed with an opaque internal error.
  const picked = pool.selectAccount('google')
  assert.ok(picked !== null, 'a partial record must still be selectable')
  assert.equal(pool.isAccountEligible(pool.getAccount('acc_partial')!, 'google'), true, 'enabled defaults to true')
  assert.deepEqual(pool.getAccount('acc_partial')?.cooldowns, {})
  assert.deepEqual(pool.getAccount('acc_partial')?.quotas, {})
})

test('disabled account handling: needsAuthReverify skips disabled, getActiveAccountId never falls back to disabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-disabled-'))
  const pool = new AccountPoolManager(dir)
  const primary = pool.getAccounts()[0]!
  const secondary = pool.createAccountSlot('Secondary')

  // needsAuthReverify returns false when account is disabled
  primary.authRequired = true
  primary.authMarkedAt = Date.now() - 20 * 60_000
  primary.enabled = false
  assert.equal(needsAuthReverify(primary), false, 'disabled account must never be polled for reverification')
  primary.enabled = true
  assert.equal(needsAuthReverify(primary), true, 'enabled account is eligible for reverification')

  // Primary disabled -> getActiveAccountId falls back to secondary (enabled)
  pool.setAccountEnabled(primary.id, false)
  assert.equal(pool.getActiveAccountId('google'), secondary.id)

  // Both disabled -> getActiveAccountId returns undefined, does not throw or return disabled account
  pool.setAccountEnabled(secondary.id, false)
  assert.equal(pool.getActiveAccountId('google'), undefined)
  assert.equal(pool.selectAccount('google'), null)
  assert.equal(pool.advanceAccount(primary.id, 'google'), null)

  // setPrimaryAccount re-enables a disabled account
  pool.setPrimaryAccount(secondary.id)
  assert.equal(pool.getAccount(secondary.id)?.enabled, true)
  assert.equal(pool.getActiveAccountId('google'), secondary.id)
})

test('getPoolData exposes systemProxy when defaultProxy is provided or system proxy is detected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-system-proxy-'))
  const pool = new AccountPoolManager(dir)
  const poolData = pool.getPoolData('http://127.0.0.1:17891')
  assert.equal(poolData.systemProxy, 'http://127.0.0.1:17891')
})

