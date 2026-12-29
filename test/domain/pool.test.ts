import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { modelFamilyOf, needsAuthReverify, shouldPollAccount } from '../../src/common/pool-types.ts'
import { AccountPoolManager, defaultPoolDir } from '../../src/host/pool.ts'

test('modelFamilyOf correctly categorizes models', () => {
  assert.equal(modelFamilyOf('gemini-3.7-flash'), 'google')
  assert.equal(modelFamilyOf('gemini-3.6-flash'), 'google')
  assert.equal(modelFamilyOf('gemini-3.1-pro'), 'google')
  assert.equal(modelFamilyOf('gemma-2-9b'), 'google')
  assert.equal(modelFamilyOf('gemini-4-neon'), 'google')
  assert.equal(modelFamilyOf('claude-sonnet-4-6'), 'anthropic')
  assert.equal(modelFamilyOf('claude-3-7-sonnet'), 'anthropic')
  assert.equal(modelFamilyOf('claude-opus-4-6-thinking'), 'anthropic')
  assert.equal(modelFamilyOf('gpt-oss-120b-medium'), 'unknown')
  assert.equal(modelFamilyOf('custom-other-model'), 'unknown')
  assert.equal(modelFamilyOf(undefined), 'unknown')
})

test('load() falls back to the last-good snapshot when pool.json is torn', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-lastgood-'))
  const pool = new AccountPoolManager(dir)
  const ids = pool.getAccounts().map((a) => a.id)
  pool.markAccountActive(ids[0]!) // force a persist so pool.json.last-good exists
  // A concurrent host process truncating the file used to leave the user with
  // an empty account pool; the last good snapshot must win instead.
  writeFileSync(join(dir, 'pool.json'), '{"accounts":[{"id":"a1')
  const reloaded = new AccountPoolManager(dir)
  assert.deepEqual(reloaded.getAccounts().map((a) => a.id), ids)
  assert.ok(existsSync(join(dir, 'pool.json.last-good')), 'a last-good snapshot is kept next to pool.json')
  // Subsequent writes after last-good recovery must heal pool.json cleanly while retaining the forensic copy.
  const added = reloaded.createAccountSlot('AfterRecovery')
  assert.ok(JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8')).accounts.some((a: { id: string }) => a.id === added.id))
  assert.ok(readdirSync(dir).some((f) => f.startsWith('pool.json.corrupt-')), 'forensic copy of corrupt pool.json is preserved')
})

test('persist never reuses the fixed .pool.json.tmp name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-tmp-'))
  const pool = new AccountPoolManager(dir)
  writeFileSync(join(dir, '.pool.json.tmp'), 'sentinel')
  pool.markAccountActive(pool.getAccounts()[0]!.id)
  assert.equal(readFileSync(join(dir, '.pool.json.tmp'), 'utf8'), 'sentinel', 'a foreign fixed-name tmp is never written')
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), ['.pool.json.tmp'], 'no tmp litter is left behind')
})

test('markAccountActive records exactly one in-use account and persists it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-active-'))
  const pool = new AccountPoolManager(dir)
  const a = pool.getAccounts()[0]!
  assert.equal(pool.getPoolData().lastActiveAccountId, undefined, 'nothing in use before the first spawn')

  pool.markAccountActive(a.id)
  assert.equal(pool.getPoolData().lastActiveAccountId, a.id)

  // A reload from disk must see the same single pointer.
  const reloaded = new AccountPoolManager(dir)
  assert.equal(reloaded.getPoolData().lastActiveAccountId, a.id)

  // Moving to another account leaves exactly one active account (no per-family fan-out).
  const b = reloaded.createAccountSlot('Second')
  reloaded.markAccountActive(b.id)
  assert.equal(reloaded.getPoolData().lastActiveAccountId, b.id)
  const data = reloaded.getPoolData()
  const activeIds = [data.lastActiveAccountId, ...Object.values(data.activeAccountIds ?? {})].filter(
    (id): id is string => typeof id === 'string',
  )
  assert.equal(activeIds.includes(b.id), true)
})

test('AccountPoolManager bootstraps and manages isolated account slots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-test-'))
  const pool = new AccountPoolManager(dir)

  const accounts = pool.getAccounts()
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0]?.id, 'acc_primary')
  // Primary rides the real system HOME: no isolated dir, Keychain keeps
  // agy signed in. Only secondary accounts get isolated directories.
  assert.equal(accounts[0]?.systemHome, true)
  assert.equal(accounts[0]?.dir, '')
  assert.ok(existsSync(join(dir, 'pool.json')))

  // Create new account slot
  const acc2 = pool.createAccountSlot('Account B')
  assert.equal(pool.getAccounts().length, 2)
  assert.equal(acc2.alias, 'Account B')
  assert.ok(existsSync(acc2.dir))

  // Set proxy override
  pool.setAccountProxy(acc2.id, 'http://127.0.0.1:7890')
  assert.equal(pool.getAccount(acc2.id)?.proxyUrl, 'http://127.0.0.1:7890')

  // Set primary
  pool.setPrimaryAccount(acc2.id)
  assert.equal(pool.getPoolData().primaryAccountId, acc2.id)
  assert.equal(pool.getAccounts()[0]?.id, acc2.id)

  // Persistence across manager instances
  const pool2 = new AccountPoolManager(dir)
  assert.equal(pool2.getAccounts().length, 2)
  assert.equal(pool2.getPoolData().primaryAccountId, acc2.id)

  // Delete account
  pool2.deleteAccount(acc2.id)
  assert.equal(pool2.getAccounts().length, 1)
  assert.ok(!existsSync(acc2.dir))
})

test('blank aliases persist only canonical server defaults and carry a display-only marker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-default-alias-'))
  const pool = new AccountPoolManager(dir)
  const staged = pool.createStagingSlot()
  const account = pool.commitStagingAccount(staged.id, staged.dir)
  assert.equal(account.alias, 'Backup Google account 2')
  assert.equal(account.defaultAlias, true)
  const persisted = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8'))
  assert.equal(persisted.accounts[1].alias, 'Backup Google account 2')
  assert.equal(persisted.accounts[1].defaultAlias, true)
  assert.doesNotMatch(persisted.accounts[1].alias, /Conta Google reserva|Cuenta de Google de respaldo|备用 Google/)
})

test('loading legacy primary aliases never rewrites account data for localization', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-primary-alias-'))
  writeFileSync(join(dir, 'pool.json'), JSON.stringify({
    version: 1, mode: 'sequential', defaultCooldownMs: 900000, maxCooldownMs: 3600000,
    primaryAccountId: 'acc_primary', accounts: [{ id: 'acc_primary', alias: '主账号 (系统登录)', dir: '', systemHome: true, enabled: true, createdAt: 1, cooldowns: {}, quotas: {} }],
  }), 'utf8')
  const before = readFileSync(join(dir, 'pool.json'), 'utf8')
  const pool = new AccountPoolManager(dir)
  const primary = pool.getAccount('acc_primary')!
  assert.equal(primary.alias, '主账号 (系统登录)')
  assert.equal(primary.defaultAlias, undefined)
  assert.equal(readFileSync(join(dir, 'pool.json'), 'utf8'), before)
  pool.setAccountAlias('acc_primary', 'Primary account (system sign-in)')
  const reloaded = new AccountPoolManager(dir).getAccount('acc_primary')!
  assert.equal(reloaded.alias, 'Primary account (system sign-in)')
  assert.equal(reloaded.defaultAlias, false)
})

test('Sequential Drain: family-scoped rate limit fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-drain-'))
  const pool = new AccountPoolManager(dir)
  const accA = pool.getAccounts()[0]!
  const accB = pool.createAccountSlot('Account B')
  const accC = pool.createAccountSlot('Account C')

  // Both Gemini and Claude initially pick Account A
  assert.equal(pool.selectAccount('anthropic')?.id, accA.id)
  assert.equal(pool.selectAccount('google')?.id, accA.id)

  // Account A hits 429 on Claude
  pool.recordFailure(accA.id, 'anthropic', '429 Rate Limit')

  // Claude requests fail over to Account B!
  assert.equal(pool.selectAccount('anthropic')?.id, accB.id)

  // Gemini requests still use Account A (family isolation!)
  assert.equal(pool.selectAccount('google')?.id, accA.id)

  // Account B hits 429 on Claude with a future reset time
  const futureReset = new Date(Date.now() + 300_000).toISOString()
  pool.recordFailure(accB.id, 'anthropic', '429 Rate Limit', futureReset)

  // Claude requests fail over to Account C!
  assert.equal(pool.selectAccount('anthropic')?.id, accC.id)

  // Account C hits 429 on Claude
  pool.recordFailure(accC.id, 'anthropic', '429 Rate Limit')

  // All accounts are in cooldown for Claude
  assert.equal(pool.selectAccount('anthropic'), null)
  const countdown = pool.getEarliestResetCountdown('anthropic')
  assert.ok(typeof countdown === 'number' && countdown > 0)

  // Clearing cooldown on Account A restores it
  pool.clearCooldown(accA.id, 'anthropic')
  assert.equal(pool.selectAccount('anthropic')?.id, accA.id)
})

test('Sticky Sequential Drain: stays on current active account until it runs out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-sticky-'))
  const pool = new AccountPoolManager(dir)
  const accA = pool.getAccounts()[0]!
  const accB = pool.createAccountSlot('Account B')
  const accC = pool.createAccountSlot('Account C')

  // 1. Initial request picks Account A
  assert.equal(pool.selectAccount('google')?.id, accA.id)

  // 2. Account A runs out of quota (hits 429) -> failover to Account B
  pool.recordFailure(accA.id, 'google', '429 Rate Limit')
  assert.equal(pool.selectAccount('google')?.id, accB.id)

  // 3. User continues chatting with Account B
  assert.equal(pool.selectAccount('google')?.id, accB.id)

  // 4. Now Account A recovers its quota / cooldown expires!
  pool.clearCooldown(accA.id, 'google')

  // 5. CRITICAL: Account B is still healthy and in-use, so it MUST stay on Account B!
  assert.equal(pool.selectAccount('google')?.id, accB.id)

  // 6. Only when Account B runs out of quota does it move to Account C
  pool.recordFailure(accB.id, 'google', '429 Rate Limit')
  assert.equal(pool.selectAccount('google')?.id, accC.id)

  // 7. When Account C also runs out, and A is recovered, it wraps back to Account A
  pool.recordFailure(accC.id, 'google', '429 Rate Limit')
  assert.equal(pool.selectAccount('google')?.id, accA.id)
})

test('Corrupt pool.json recovers gracefully', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-corrupt-'))
  writeFileSync(join(dir, 'pool.json'), '{ broken json', 'utf8')
  // A corrupt file is NOT a first install (the file exists), so boot does not
  // resurrect the primary: the pool comes up empty and the user re-adds an
  // account explicitly. Nothing throws, and the torn file is kept for forensics.
  const pool = new AccountPoolManager(dir)
  assert.deepEqual(pool.getAccounts().map((a) => a.id), [])
  assert.equal(pool.selectAccount('google'), null)
  assert.ok(readdirSync(dir).some((f) => f.startsWith('pool.json.corrupt-')), 'the torn file is kept for forensics')
})

import { parseResetDurationMs } from '../../src/common/types.ts'

test('parseResetDurationMs parses various rate limit durations', () => {
  // Compact durations
  assert.equal(parseResetDurationMs('RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 21m25s.'), 1285000)
  assert.equal(parseResetDurationMs('Rate limited. Resets in 2h26m6s.'), 8766000)
  assert.equal(parseResetDurationMs('Resets in 3m30s'), 210000)
  assert.equal(parseResetDurationMs('resets in 45s'), 45000)
  assert.equal(parseResetDurationMs('Resets in 1h'), 3600000)

  // Word-based durations
  assert.equal(parseResetDurationMs('Resets in 15 minutes'), 900000)
  assert.equal(parseResetDurationMs('retry after 30 seconds'), 30000)
  assert.equal(parseResetDurationMs('resets in 2 hours'), 7200000)

  // Invalid / empty
  assert.equal(parseResetDurationMs(undefined), undefined)
  assert.equal(parseResetDurationMs(''), undefined)
  assert.equal(parseResetDurationMs('regular error message without reset info'), undefined)
})

test('recordFailure parses reset duration from error text and sets safety buffer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-reset-'))
  const pool = new AccountPoolManager(dir)
  const accA = pool.getAccounts()[0]!

  // Record failure with reset text
  const errText = 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 21m25s.'
  const t0 = Date.now()
  pool.recordFailure(accA.id, 'google', errText)

  const cd = pool.getAccount(accA.id)?.cooldowns.google
  assert.ok(cd)
  // Expected cooldown = now + 1285s + 10s buffer
  const expectedMin = t0 + 1295 * 1000 - 500
  const expectedMax = t0 + 1295 * 1000 + 5000
  assert.ok(cd.cooldownUntil >= expectedMin && cd.cooldownUntil <= expectedMax)
})

import { getAccountHealth } from '../../src/common/pool-types.ts'

test('an explicit sign-in re-creates a deleted primary and never hijacks a backup slot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-primary-restore-'))
  const pool = new AccountPoolManager(dir)
  const backup = pool.createAccountSlot('backup')
  pool.updateAccountQuotas(backup.id, {}, 'backup@example.com')
  assert.equal(pool.deleteAccount('acc_primary'), true)
  assert.deepEqual(pool.getAccounts().map((a) => a.id), [backup.id])

  // `/agy auth` on the system login asks for the primary row back.
  const primary = pool.ensurePrimaryAccount('http://127.0.0.1:7890')
  assert.equal(primary.id, 'acc_primary')
  assert.equal(primary.systemHome, true)
  assert.equal(primary.dir, '')
  assert.equal(primary.proxyUrl, 'http://127.0.0.1:7890')
  assert.equal(pool.getAccounts()[0]?.id, 'acc_primary', 'the primary slot sits at the front')
  assert.equal(pool.getPoolData().primaryAccountId, 'acc_primary')
  // The backup account keeps its own identity: no relabel, no dir swap.
  const kept = pool.getAccount(backup.id)!
  assert.equal(kept.email, 'backup@example.com')
  assert.equal(kept.systemHome, undefined)
  assert.equal(kept.dir, backup.dir)
  // The decision survives the next start.
  const reloaded = new AccountPoolManager(dir)
  assert.equal(reloaded.getAccount('acc_primary')?.systemHome, true)
  assert.equal(reloaded.getAccounts().length, 2)
})

test('the primary slot is seeded on a first install only, so deleting it sticks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-primary-reboot-'))
  // First install: an empty data dir gets the system-HOME primary exactly once.
  const first = new AccountPoolManager(dir)
  assert.deepEqual(first.getAccounts().map((a) => a.id), ['acc_primary'])
  const seeded = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8')) as { primarySeeded?: boolean }
  assert.equal(seeded.primarySeeded, true, 'the one-time seed is recorded in pool.json')

  const orphan = first.createAccountSlot('orphan')
  // The user deletes the primary on purpose — that decision must survive a restart.
  assert.equal(first.deleteAccount('acc_primary'), true)
  assert.deepEqual(first.getAccounts().map((a) => a.id), [orphan.id])

  const reloaded = new AccountPoolManager(dir)
  assert.deepEqual(reloaded.getAccounts().map((a) => a.id), [orphan.id])
  assert.equal(reloaded.getAccount('acc_primary'), undefined)
  assert.equal(reloaded.getPoolData().primaryAccountId, undefined)
  assert.equal(reloaded.getAccount(orphan.id)?.alias, 'orphan', 'the isolated account is untouched')
})

test('a pre-marker pool file without the primary slot is adopted, never re-seeded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-primary-legacy-'))
  // An install that predates the `primarySeeded` marker and whose primary slot
  // was already deleted: adopting the missing slot is the user's intent.
  const orphan = {
    id: 'acc_1787000000000_xx',
    alias: 'orphan',
    dir: join(dir, 'acc_1787000000000_xx'),
    enabled: true,
    createdAt: 1787000000000,
    cooldowns: {},
    quotas: {},
    email: 'old.pool.account@gmail.com',
  }
  writeFileSync(
    join(dir, 'pool.json'),
    JSON.stringify({ version: 1, mode: 'sequential', defaultCooldownMs: 900000, maxCooldownMs: 3600000, accounts: [orphan], primaryAccountId: orphan.id }),
    'utf8',
  )

  const pool = new AccountPoolManager(dir)
  assert.deepEqual(pool.getAccounts().map((a) => a.id), [orphan.id])
  assert.equal(pool.getAccount('acc_primary'), undefined)
  // The decision is back-filled so every later boot keeps it.
  const persisted = JSON.parse(readFileSync(join(dir, 'pool.json'), 'utf8')) as { primarySeeded?: boolean }
  assert.equal(persisted.primarySeeded, true)
  assert.equal(pool.getAccounts()[0]?.email, 'old.pool.account@gmail.com')
})

test('resetAccountIdentity clears identity-bound state on external re-login', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-identity-reset-'))
  const pool = new AccountPoolManager(dir)
  const acc = pool.createAccountSlot('switched')

  // Simulate the old account going down hard before the user re-logged in:
  pool.recordFailure(acc.id, 'google', 'RESOURCE_EXHAUSTED (code 429): quota reached. Resets in 2h26m6s.')
  pool.markAuthRequired(acc.id, 'invalid_grant')
  pool.updateAccountQuotas(acc.id, { google: { remainingFraction: 0, updatedAt: Date.now() } }, 'old.account@gmail.com')
  const flagged = pool.getAccount(acc.id)!
  assert.equal(flagged.email, 'old.account@gmail.com')
  assert.equal(flagged.authRequired, true)
  assert.ok(flagged.cooldowns.google)
  assert.ok(flagged.quotas.google)
  assert.equal(shouldPollAccount(flagged), false)

  // External re-login detected from logs → full identity reset.
  pool.resetAccountIdentity(acc.id, 'new.account@gmail.com')
  const fresh = pool.getAccount(acc.id)!
  assert.equal(fresh.email, 'new.account@gmail.com')
  assert.equal(fresh.authRequired, undefined)
  assert.equal(fresh.authError, undefined)
  assert.deepEqual(fresh.cooldowns, {})
  assert.deepEqual(fresh.quotas, {})
  // Slot config survives the switch.
  assert.equal(fresh.id, acc.id)
  assert.equal(fresh.enabled, true)
  // And the slot is pollable/selectable again immediately.
  assert.equal(shouldPollAccount(fresh), true)
  // (silence the bootstrapped primary so our slot is the sole candidate)
  pool.setAccountEnabled('acc_primary', false)
  const picked = pool.selectAccount('google')
  assert.equal(picked?.id, acc.id)
})

test('issue #114: a terminal TOS quarantine survives automatic clearAuthRequired', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tos-quarantine-'))
  const pool = new AccountPoolManager(dir)
  const acc = pool.getAccounts()[0]!
  const tos = 'HTTP 403: TOS_VIOLATION This service has been disabled. Appeal: https://forms.gle/x'
  pool.markAuthRequired(acc.id, tos)
  assert.equal(pool.getAccount(acc.id)?.authRequired, true)

  // The quota pipeline (and boot hygiene) clear the flag after any successful
  // OAuth refresh. A TOS-banned account still has a VALID refresh token, so
  // that success must NOT resurrect it.
  pool.clearAuthRequired(acc.id)
  assert.equal(pool.getAccount(acc.id)?.authRequired, true, 'terminal ban must be sticky')
  assert.equal(pool.getAccount(acc.id)?.authError, tos, 'appeal reason stays visible')

  // Only an explicit user action (re-login / import) may lift it.
  pool.clearAuthRequired(acc.id, true)
  assert.equal(pool.getAccount(acc.id)?.authRequired, undefined)

  pool.markAuthRequired(acc.id, 'invalid_grant: token expired')
  pool.clearAuthRequired(acc.id)
  assert.equal(pool.getAccount(acc.id)?.authRequired, undefined, 'ordinary auth failures still self-heal')
})

test('markAuthRequired quarantines broken accounts from selectAccount', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-auth-'))
  const pool = new AccountPoolManager(dir)
  const accA = pool.getAccounts()[0]!
  const accB = pool.createAccountSlot('Account B')

  assert.equal(pool.selectAccount('google')?.id, accA.id)

  // Mark A as auth required (token revoked/invalid_grant)
  pool.markAuthRequired(accA.id, 'invalid_grant: Token expired')
  const accAUpdated = pool.getAccount(accA.id)!
  assert.equal(accAUpdated.authRequired, true)

  const healthA = getAccountHealth(accAUpdated, 'google')
  assert.equal(healthA.status, 'auth_required')

  // Pool automatically bypasses account A and selects account B
  assert.equal(pool.selectAccount('google')?.id, accB.id)

  // When A is re-authenticated or cleared, it recovers
  pool.clearAuthRequired(accA.id)
  assert.equal(pool.getAccount(accA.id)?.authRequired, undefined)
})

test('sweepOldLogs sweeps log files older than retention days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-logs-'))
  const pool = new AccountPoolManager(dir)
  const accB = pool.createAccountSlot('Account B')

  const logDir = join(accB.dir, '.gemini', 'antigravity-cli', 'log')
  mkdirSync(logDir, { recursive: true })

  const oldLog = join(logDir, 'cli-old.log')
  const freshLog = join(logDir, 'cli-fresh.log')
  writeFileSync(oldLog, 'old log data', 'utf8')
  writeFileSync(freshLog, 'fresh log data', 'utf8')

  // Set old log mtime to 10 days ago
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000)
  utimesSync(oldLog, tenDaysAgo, tenDaysAgo)

  const swept = pool.sweepOldLogs(7)
  assert.ok(swept >= 1)
  assert.equal(existsSync(oldLog), false)
  assert.equal(existsSync(freshLog), true)
})

