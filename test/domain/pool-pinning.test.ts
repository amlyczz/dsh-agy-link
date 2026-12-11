import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { modelFamilyOf, needsAuthReverify, shouldPollAccount } from '../../src/common/pool-types.ts'
import { AccountPoolManager, defaultPoolDir } from '../../src/host/pool.ts'

test('selectAccount for family=argon routes only to Argon-capable accounts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-argon-'))
  const pool = new AccountPoolManager(dir)
  const primary = pool.getAccounts()[0]!
  pool.updateAccountQuotas(primary.id, { google: { remainingFraction: 1 } })

  const secondary = pool.createAccountSlot('Pro Account')
  pool.updateAccountQuotas(secondary.id, { argon: { remainingFraction: 1 } })

  assert.equal(pool.selectAccount('argon')?.id, secondary.id, 'must select secondary account with Argon')
  assert.equal(pool.selectAccount('google')?.id, primary.id, 'google requests can still use primary')
})

test('defaultPoolDir recovers when home directory is inside an isolated account path', () => {
  const savedStateDir = process.env.DSH_STATE_DIR
  try {
    // An explicit home always wins: accounts spawned inside an isolated
    // HOME must resolve to that home, not the parent process's state dir.
    process.env.DSH_STATE_DIR = '/tmp/some-other-state'
    assert.equal(
      defaultPoolDir('C:\\Users\\kybco\\.dsh\\agy-accounts\\acc_1793341113485_51ytc'),
      join('C:\\Users\\kybco', '.dsh', 'agy-accounts'),
    )
    assert.equal(
      defaultPoolDir('/home/user/.dsh/agy-accounts/acc_1793341113485_51ytc'),
      join('/home/user', '.dsh', 'agy-accounts'),
    )
    assert.equal(
      defaultPoolDir('C:\\Users\\kybco'),
      join('C:\\Users\\kybco', '.dsh', 'agy-accounts'),
    )
    // With no explicit home the host's state dir is authoritative.
    assert.equal(defaultPoolDir(), join('/tmp/some-other-state', 'agy-accounts'))
  } finally {
    if (savedStateDir === undefined) delete process.env.DSH_STATE_DIR
    else process.env.DSH_STATE_DIR = savedStateDir
  }
})

test('selectAccount routes to account supporting requested model (Opus 4.6 vs Opus 5.5)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-models-'))
  const pool = new AccountPoolManager(dir)
  const primary = pool.getAccounts()[0]!
  // Primary has Claude 5.5 only
  pool.updateAccountQuotas(primary.id, {
    anthropic: {
      remainingFraction: 1,
      models: [
        { modelId: 'claude-opus-5-5-low' },
        { modelId: 'claude-opus-5-5-medium' },
        { modelId: 'claude-opus-5-5-high' },
      ],
    },
  })

  // Secondary has Claude 4.6
  const secondary = pool.createAccountSlot('Legacy Opus Account')
  pool.updateAccountQuotas(secondary.id, {
    anthropic: {
      remainingFraction: 1,
      models: [
        { modelId: 'claude-opus-4-6-thinking' },
        { modelId: 'claude-sonnet-4-6' },
      ],
    },
  })

  assert.equal(
    pool.selectAccount('anthropic', 'claude-opus-4-6-thinking')?.id,
    secondary.id,
    'must route claude-opus-4-6-thinking to secondary account supporting it',
  )
  assert.equal(
    pool.selectAccount('anthropic', 'claude-opus-5-5')?.id,
    primary.id,
    'must route claude-opus-5-5 to primary account supporting it',
  )
  assert.equal(
    pool.getActiveAccountId('anthropic', 'claude-opus-4-6-thinking'),
    secondary.id,
    'getActiveAccountId must reflect model-scoped account',
  )
})

test('markModelUnsupported excludes failed model from account and rotates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-unsupported-'))
  const pool = new AccountPoolManager(dir)
  const primary = pool.getAccounts()[0]!
  const secondary = pool.createAccountSlot('Backup Account')
  pool.updateAccountQuotas(primary.id, { anthropic: { remainingFraction: 1 } })
  pool.updateAccountQuotas(secondary.id, { anthropic: { remainingFraction: 1 } })

  assert.equal(pool.selectAccount('anthropic', 'claude-opus-4-6')?.id, primary.id)
  pool.markModelUnsupported(primary.id, 'claude-opus-4-6')
  assert.equal(
    pool.selectAccount('anthropic', 'claude-opus-4-6')?.id,
    secondary.id,
    'must rotate away from account marked unsupported for that model',
  )
})

test('onAccountSwitch callback is invoked when active, primary, or advanced account changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-switch-'))
  const pool = new AccountPoolManager(dir)
  const primary = pool.getAccounts()[0]!
  const secondary = pool.createAccountSlot('Secondary Account')

  const switches: string[] = []
  pool.onAccountSwitch = (id) => switches.push(id)

  pool.setActiveAccount(secondary.id)
  assert.deepEqual(switches, [secondary.id])

  pool.setPrimaryAccount(primary.id)
  assert.equal(switches.length, 1, 'setting primary to current primary should not fire extra switch')

  pool.advanceAccount(secondary.id, 'google')
  assert.ok(switches.length >= 2)
})

test('setActiveAccount clears activeAccountIds.argon when target account has no argon', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-argon-'))
  const pool = new AccountPoolManager(dir)
  const accWithArgon = pool.createAccountSlot('Argon User')
  const accWithoutArgon = pool.createAccountSlot('Standard User')

  // accWithArgon has argon quota
  pool.updateAccountQuotas(accWithArgon.id, {
    google: { remainingFraction: 1 },
    argon: { remainingFraction: 1 },
  })
  // accWithoutArgon only has google quota
  pool.updateAccountQuotas(accWithoutArgon.id, {
    google: { remainingFraction: 1 },
    anthropic: { remainingFraction: 1 },
  })

  // Activating accWithArgon sets both google and argon
  pool.setActiveAccount(accWithArgon.id)
  assert.equal(pool.getActiveAccountId('argon'), accWithArgon.id)
  assert.equal(pool.getActiveAccountId('google'), accWithArgon.id)

  // Switching active account to accWithoutArgon removes argon pin
  pool.setActiveAccount(accWithoutArgon.id)
  assert.equal(pool.getActiveAccountId('google'), accWithoutArgon.id)
  // Since accWithoutArgon lacks argon, argon pin was removed and selectAccount routes to accWithArgon for argon requests
  assert.equal(pool.getActiveAccountId('argon'), accWithArgon.id)
  // And pool data activeAccountIds does not falsely point argon to accWithoutArgon
  const data = pool.getPoolData()
  assert.notEqual(data.activeAccountIds?.argon, accWithoutArgon.id)
})

test('recordFailure (429 auto-failover) fires pool.onAccountSwitch so model picker updates immediately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-429-switch-'))
  const pool = new AccountPoolManager(dir)
  const primary = pool.getAccounts()[0]!
  const secondary = pool.createAccountSlot('Backup Pro')
  pool.setActiveAccount(primary.id, 'google')

  const switched: string[] = []
  pool.onAccountSwitch = (nextId) => { switched.push(nextId) }

  pool.recordFailure(primary.id, 'google', 'RESOURCE_EXHAUSTED: code 429')
  assert.deepEqual(switched, [secondary.id], '429 failover must notify onAccountSwitch')
})

test('manual setActiveAccount overrides stale session stickyAccount and never flips activeAccount back', async () => {
  const { selectSessionAccount } = await import('../../src/provider/account-selection.ts')
  const { SessionStore } = await import('../../src/host/sessions.ts')
  const { defaultConfig } = await import('../../src/common/types.ts')
  const dir = mkdtempSync(join(tmpdir(), 'agy-manual-pin-'))
  const pool = new AccountPoolManager(dir)
  const acc1 = pool.getAccounts()[0]!
  const acc2 = pool.createAccountSlot('Account 2')
  pool.setActiveAccount(acc1.id, 'google')

  const store = new SessionStore(join(dir, 'sessions.json'))
  // Session s1 previously bound to acc1 5 seconds ago
  store.set(`s1:${acc1.id}`, {
    conversationId: 'conv-1',
    lastMessageCount: 2,
    updatedAt: Date.now() - 5_000,
    model: 'gemini-3.8-flash',
  })

  // User explicitly clicks "设为当前使用" on acc2 in UI
  pool.setActiveAccount(acc2.id, 'google')
  assert.equal(pool.getActiveAccountId('google'), acc2.id)

  const res = await selectSessionAccount({
    deps: { pool, store },
    cfg: { ...defaultConfig(), parallelSameAccount: false },
    model: 'gemini-3.8-flash',
    isAux: false,
    sessionKey: 's1',
  })

  assert.equal(res.account?.id, acc2.id, 'manual account switch must override older session sticky binding')
  assert.equal(pool.getActiveAccountId('google'), acc2.id, 'active account must remain acc2')
})

test('concurrent sessions isolate google (Neon) vs argon rotation, cooling, and manualPinAtByFamily', async () => {
  const { selectSessionAccount } = await import('../../src/provider/account-selection.ts')
  const { SessionStore } = await import('../../src/host/sessions.ts')
  const { defaultConfig } = await import('../../src/common/types.ts')
  const dir = mkdtempSync(join(tmpdir(), 'agy-session-family-iso-'))
  const pool = new AccountPoolManager(dir)
  const acc1 = pool.getAccounts()[0]!
  const acc2 = pool.createAccountSlot('Account 2')
  const now = Date.now()
  const future5h = new Date(now + 4 * 3_600_000).toISOString()
  const future7d = new Date(now + 6 * 86_400_000).toISOString()
  for (const id of [acc1.id, acc2.id]) {
    pool.updateAccountQuotas(id, {
      google: { remainingFraction: 1, weeklyFraction: 1, resetTime: future5h, weeklyResetTime: future7d, updatedAt: now },
      argon: { weeklyFraction: 1, weeklyResetTime: future7d, updatedAt: now },
    })
  }
  pool.setActiveAccount(acc1.id, 'google')
  pool.setActiveAccount(acc1.id, 'argon')
  const initialData = pool.getPoolData()
  const googlePinAt = initialData.manualPinAtByFamily?.google ?? 0

  await new Promise((r) => setTimeout(r, 10))
  const sessionBindTs = Date.now()
  const store = new SessionStore(join(dir, 'sessions.json'))
  // Session A (Neon / google) has a sticky binding to acc2 newer than googlePinAt.
  store.set(`sessionA:${acc2.id}`, {
    conversationId: 'conv-a',
    lastMessageCount: 1,
    updatedAt: sessionBindTs,
    model: 'gemini-pro-orchestrator-neon',
  })
  // Session B (Argon) has a sticky binding to acc1 at the same timestamp.
  store.set(`sessionB:${acc1.id}`, {
    conversationId: 'conv-b',
    lastMessageCount: 1,
    updatedAt: sessionBindTs,
    model: 'gemini-4-argon',
  })

  await new Promise((r) => setTimeout(r, 15))
  // Pinning Argon to acc2 happens AFTER sessionBindTs, but must NOT disturb google's pointer or Session A's Neon stickiness.
  assert.equal(pool.setActiveAccount(acc2.id, 'argon'), true)
  const afterArgonPin = pool.getPoolData()
  assert.equal(afterArgonPin.activeAccountIds?.google, acc1.id)
  assert.equal(afterArgonPin.activeAccountIds?.argon, acc2.id)
  assert.ok((afterArgonPin.manualPinAtByFamily?.argon ?? 0) > sessionBindTs)
  assert.equal(afterArgonPin.manualPinAtByFamily?.google, googlePinAt)

  const cfg = { ...defaultConfig(), parallelSameAccount: false }
  const resB = await selectSessionAccount({
    deps: { pool, store },
    cfg,
    model: 'gemini-4-argon',
    isAux: false,
    sessionKey: 'sessionB',
  })
  assert.equal(resB.family, 'argon')
  assert.equal(resB.account?.id, acc2.id, 'Session B (Argon) follows manual argon pin')

  const resA = await selectSessionAccount({
    deps: { pool, store },
    cfg,
    model: 'gemini-pro-orchestrator-neon',
    isAux: false,
    sessionKey: 'sessionA',
  })
  assert.equal(resA.family, 'google')
  assert.equal(resA.account?.id, acc1.id, 'Session A (Neon/google) follows activeAccountIds.google (acc1) even with stale acc2 binding and argon pinned to acc2')

  // Move argon active pointer back to acc1; Session A requesting Argon ignores its google binding on acc2.
  assert.equal(pool.setActiveAccount(acc1.id, 'argon'), true)
  const resACross = await selectSessionAccount({
    deps: { pool, store },
    cfg,
    model: 'gemini-4-argon',
    isAux: false,
    sessionKey: 'sessionA',
  })
  assert.equal(resACross.family, 'argon')
  assert.equal(resACross.account?.id, acc1.id, 'google session binding must not leak into argon selection')

  // Move argon pointer back to acc2 before testing google cooldown isolation.
  assert.equal(pool.setActiveAccount(acc2.id, 'argon'), true)

  // Cooling acc1 only on google advances google to acc2, while acc1 remains eligible and pinnable for argon.
  pool.recordFailure(acc1.id, 'google', '429 Rate Limit', new Date(now + 60_000).toISOString())
  assert.equal(pool.getActiveAccountId('google'), acc2.id)
  assert.equal(pool.setActiveAccount(acc1.id, 'argon'), true, 'google cooldown must not block argon family pin')
  assert.equal(pool.getActiveAccountId('argon'), acc1.id)
  assert.equal(pool.getActiveAccountId('google'), acc2.id, 'pinning argon back to acc1 must not clobber google')

  // Quota exhaustion reported on google leaves argon active pointer intact.
  pool.updateAccountQuotas(acc1.id, {
    google: { remainingFraction: 0, resetTime: future5h, weeklyFraction: 0.5, weeklyResetTime: future7d, updatedAt: now + 50 },
    argon: { weeklyFraction: 1, weeklyResetTime: future7d, updatedAt: now + 50 },
  })
  assert.equal(pool.getActiveAccountId('argon'), acc1.id)
})

test('shouldPollAccount polls until ALL known quota families are in active cooldown', () => {
  const now = Date.now()
  const base = {
    id: 'acc-poll',
    alias: 'poll',
    dir: '',
    enabled: true,
    createdAt: 1,
  }

  // Only Google is cooling, while Argon is healthy -> keep polling so healthy families refresh.
  assert.equal(shouldPollAccount({
    ...base,
    cooldowns: { google: { cooldownUntil: now + 60_000, reason: '429', consecutiveFailures: 1 } },
    quotas: {
      google: { remainingFraction: 0, updatedAt: now },
      argon: { weeklyFraction: 1, updatedAt: now },
    },
  }), true)

  // Every known family is in active cooldown -> skip unattended poll.
  assert.equal(shouldPollAccount({
    ...base,
    cooldowns: {
      google: { cooldownUntil: now + 60_000, reason: '429', consecutiveFailures: 1 },
      argon: { cooldownUntil: now + 60_000, reason: '429', consecutiveFailures: 1 },
    },
    quotas: {
      google: { remainingFraction: 0, updatedAt: now },
      argon: { weeklyFraction: 0, updatedAt: now },
    },
  }), false)

  // Empty quotas fallback: any active cooldown stops unattended polling.
  assert.equal(shouldPollAccount({
    ...base,
    cooldowns: { google: { cooldownUntil: now + 60_000, reason: '429', consecutiveFailures: 1 } },
    quotas: {},
  }), false)
})

test('deleting acc_primary sets primaryDismissed, removes stale primary files, and stays deleted across reloads and cross-process persists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-primary-dismiss-'))
  const pool = new AccountPoolManager(dir)
  const iso = pool.createAccountSlot('q98')
  writeFileSync(join(dir, '.primary-credential.json'), JSON.stringify({ raw: '{"token":{"refresh_token":"1//OLD"}}', email: 'old@gmail.com', savedAt: 1 }))
  writeFileSync(join(dir, '.last-installed-fingerprint.json'), JSON.stringify({ hash: 'a'.repeat(64), updatedAt: 1 }))

  // Two processes loaded before the deletion: poolStale simulates an older web/CLI process.
  const poolStale = new AccountPoolManager(dir)

  assert.equal(pool.deleteAccount('acc_primary'), true)
  assert.deepEqual(pool.getAccounts().map((a) => a.id), [iso.id])
  assert.equal(pool.getPoolData().primaryAccountId, undefined)
  assert.equal(pool.getPoolData().primaryDismissed, true)
  assert.equal(existsSync(join(dir, '.primary-credential.json')), false)
  assert.equal(existsSync(join(dir, '.last-installed-fingerprint.json')), false)

  // Fresh reload must NOT resurrect acc_primary while primaryDismissed is true.
  const reloaded = new AccountPoolManager(dir)
  assert.deepEqual(reloaded.getAccounts().map((a) => a.id), [iso.id])
  assert.equal(reloaded.getPoolData().primaryDismissed, true)
  assert.equal(reloaded.getPoolData().primaryAccountId, undefined)

  // Stale concurrent process mutating quota and persisting must NOT resurrect acc_primary.
  poolStale.updateAccountQuotas(iso.id, { google: { remainingFraction: 0.77, updatedAt: Date.now() } }, 'q98@gmail.com')
  assert.deepEqual(poolStale.getAccounts().map((a) => a.id), [iso.id])
  const afterStaleWrite = new AccountPoolManager(dir)
  assert.deepEqual(afterStaleWrite.getAccounts().map((a) => a.id), [iso.id])
  assert.equal(afterStaleWrite.getAccount(iso.id)?.quotas.google?.remainingFraction, 0.77)
  assert.equal(afterStaleWrite.getPoolData().primaryDismissed, true)

  // Explicit ensurePrimaryAccount restores acc_primary, clears primaryDismissed, and syncs across concurrent processes.
  const poolWhileDismissed = new AccountPoolManager(dir)
  const ensured = afterStaleWrite.ensurePrimaryAccount()
  assert.equal(ensured.id, 'acc_primary')
  assert.equal(ensured.systemHome, true)
  assert.equal(afterStaleWrite.getPoolData().primaryDismissed, undefined)
  assert.deepEqual(afterStaleWrite.getAccounts().map((a) => a.id), ['acc_primary', iso.id])
  poolWhileDismissed.updateAccountQuotas(iso.id, { google: { remainingFraction: 0.85, updatedAt: Date.now() + 1000 } })
  const afterConcurrentClear = new AccountPoolManager(dir)
  assert.deepEqual(afterConcurrentClear.getAccounts().map((a) => a.id), ['acc_primary', iso.id])
  assert.equal(afterConcurrentClear.getPoolData().primaryAccountId, 'acc_primary')
  assert.equal(afterConcurrentClear.getPoolData().primaryDismissed, undefined)

  // Deleting ALL accounts leaves an empty pool empty: the seed is a first
  // install's business only, and this install already happened. A reload must
  // not resurrect a row the user removed twice.
  assert.equal(afterStaleWrite.deleteAccount('acc_primary'), true)
  assert.equal(afterStaleWrite.deleteAccount(iso.id), true)
  assert.equal(afterStaleWrite.getPoolData().primaryDismissed, undefined)
  assert.deepEqual(new AccountPoolManager(dir).getAccounts().map((a) => a.id), [])
})
