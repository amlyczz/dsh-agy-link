// Branch-coverage additions for low-branch host/domain units.
//
// Everything here uses fakes/stubs: no agy spawn, no external network. Platform
// branches (win32/darwin) are simulated by temporarily redefining
// `process.platform` and restored in a finally block.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { SessionStore, SENT_IMAGE_IDS_MAX } from '../../src/host/sessions.ts'
import { mergeSentImageIds } from '../../src/provider/finalize.ts'
import { runBootHygiene } from '../../src/host/boot-hygiene.ts'
import { runMaintenancePass } from '../../src/host/boot-maintenance.ts'
import type { HostServices } from '../../src/host/services.ts'
import { selectSessionAccount } from '../../src/provider/account-selection.ts'
import type { AccountPoolManager } from '../../src/host/pool.ts'
import { agyFetch } from '../../src/host/net.ts'
import { defineAgyAskTool, resolveAskModel } from '../../src/host/ask-tool.ts'
import { resolveTranslateTarget } from '../../src/features/translation/target.ts'
import { defaultConfig, type PluginConfig } from '../../src/common/types.ts'
import type { ManagedAccount } from '../../src/common/pool-types.ts'
import type { Catalog } from '../../src/host/models.ts'
import {
  getStoredToken,
  getValidAccessToken,
  isAccessTokenFresh,
  isCurrentAccountGrant,
  persistRefreshedToken,
  quotaTokenFilePath,
  readLinuxSecretToken,
  readMacKeychainToken,
  readSystemKeychainToken,
  readWindowsCredentialToken,
  type QuotaTokenDeps,
} from '../../src/features/quota/token.ts'
import { extractStepThoughts, extractToolInfo } from '../../src/runtime/agy/db/extract.ts'
import { fetchQuotaSummary, fetchUserQuota, type QuotaHttpDeps } from '../../src/features/quota/http.ts'
import { AGY_ENDPOINTS } from '../../src/host/oauth.ts'
import { handleGoal, handleSession, handleClear } from '../../src/host/commands/session.ts'
import type { CommandDeps, CommandContext } from '../../src/host/commands/command-context.ts'
import { ensureIsolatedKeychain, purgeStaleIsolatedKeychain } from '../../src/runtime/agy/keychain.ts'

// ---- small helpers --------------------------------------------------------

function setPlatform(platform: NodeJS.Platform): () => void {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  return () => Object.defineProperty(process, 'platform', { value: original, configurable: true })
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * Redirect the "system HOME" for one test and return a restore callback.
 *
 * `os.homedir()` reads USERPROFILE on Windows and HOME on POSIX, so a test that
 * only sets HOME silently keeps reading the developer's real home on Windows —
 * which both failed the assertion and risked touching the live token file.
 */
function setSystemHome(home: string): () => void {
  const keys = ['HOME', 'USERPROFILE'] as const
  const saved = keys.map((key) => process.env[key])
  for (const key of keys) process.env[key] = home
  return () => {
    keys.forEach((key, index) => {
      const previous = saved[index]
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
}

function account(id: string, over: Partial<ManagedAccount> = {}): ManagedAccount {
  return { id, alias: id, dir: '', enabled: true, createdAt: 0, cooldowns: {}, quotas: {}, ...over }
}

// ===== 1. SessionStore =====================================================

test('SessionStore: clear() empties every binding and persists the empty store', () => {
  const dir = tempDir('hb-sessions-clear-')
  try {
    const file = join(dir, 'sessions.json')
    const store = new SessionStore(file)
    store.set('a', { conversationId: 'ca', lastMessageCount: 1, updatedAt: 1 })
    store.set('b', { conversationId: 'cb', lastMessageCount: 2, updatedAt: 2 })
    store.clear()
    assert.deepEqual(Object.keys(store.all()), [])
    assert.equal(store.get('a'), undefined)
    assert.deepEqual(Object.keys(new SessionStore(file).all()), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionStore: get/delete of an unknown key are safe', () => {
  const dir = tempDir('hb-sessions-unknown-')
  try {
    const store = new SessionStore(join(dir, 'sessions.json'))
    assert.equal(store.get('nope'), undefined)
    store.delete('nope') // removed set; merge writes an empty object
    assert.deepEqual(Object.keys(store.all()), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionStore: sentImageIds and interrupted survive a reload', () => {
  const dir = tempDir('hb-sessions-fields-')
  try {
    const file = join(dir, 'sessions.json')
    const store = new SessionStore(file)
    store.set('s', {
      conversationId: 'c',
      lastMessageCount: 3,
      updatedAt: 9,
      sentImageIds: ['img-1', 'img-2'],
      interrupted: true,
      lastInputTokens: 42,
    })
    const reloaded = new SessionStore(file)
    assert.deepEqual(reloaded.get('s')?.sentImageIds, ['img-1', 'img-2'])
    assert.equal(reloaded.get('s')?.interrupted, true)
    assert.equal(reloaded.get('s')?.lastInputTokens, 42)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionStore: cleanupStaleAccounts leaves non-account keys and unknown shapes alone', () => {
  const dir = tempDir('hb-sessions-cleanup-')
  try {
    const store = new SessionStore(join(dir, 'sessions.json'))
    store.set('no-colon-key', { conversationId: 'c1', lastMessageCount: 0, updatedAt: 1 })
    store.set('sess:notanacc', { conversationId: 'c2', lastMessageCount: 0, updatedAt: 2 })
    // No matching account ids: the "changed" flag stays false (no persist branch).
    store.cleanupStaleAccounts(new Set(['acc_live']))
    assert.ok(store.get('no-colon-key'))
    assert.ok(store.get('sess:notanacc'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mergeSentImageIds: dedupes, skips junk, caps to the newest ids', () => {
  assert.deepEqual(mergeSentImageIds(undefined, ['a', 'b', 'b', '', 'c']), ['a', 'b', 'c'])
  const many = Array.from({ length: SENT_IMAGE_IDS_MAX + 5 }, (_, i) => 'id-' + i)
  const capped = mergeSentImageIds(undefined, many)
  assert.equal(capped.length, SENT_IMAGE_IDS_MAX)
  assert.equal(capped[0], 'id-5')
  // custom cap keeps the tail
  assert.deepEqual(mergeSentImageIds(['1', '2', '3'], ['4'], 2), ['3', '4'])
})

// ===== 2. boot-hygiene =====================================================

function hygieneServices(over: {
  accounts?: ManagedAccount[]
  swept?: number
  logsSwept?: number
  cleanupThrows?: boolean
  logs: string[]
  retention?: number
}): HostServices {
  const accounts = over.accounts ?? []
  const store = {
    cleanupStaleAccounts: (ids: Set<string>) => {
      if (over.cleanupThrows) throw new Error('cleanup boom')
      void ids
    },
  }
  const pool = {
    dir: '/tmp/pool',
    getAccounts: () => accounts,
    sweepStaleStaging: () => over.swept ?? 0,
    sweepOldLogs: () => over.logsSwept ?? 0,
    markAuthRequired: () => {},
  }
  return {
    pool,
    store,
    log: (m: string) => over.logs.push(m),
    getConfig: () => ({ ...defaultConfig(), logRetentionDays: over.retention ?? 7 }),
  } as unknown as HostServices
}

test('boot-hygiene: staging/log sweeps are deferred, not run on the plugin-load path', () => {
  const restore = setPlatform('linux')
  const logs: string[] = []
  try {
    const services = hygieneServices({
      accounts: [account('acc_a', { dir: '' }), account('acc_b', { dir: '/tmp/acc_b' })],
      swept: 2,
      logsSwept: 3,
      logs,
    })
    runBootHygiene(services)
    // Startup must stay cheap: a pool of N accounts no longer pays N staging
    // walks plus the ecosystem mirror before the first frame.
    assert.equal(logs.some((l) => l.includes('stale staging')), false)
    assert.equal(logs.some((l) => l.includes('old log file')), false)

    // The deferred pass owns them now, and reports one summary line.
    const result = runMaintenancePass({
      accounts: () => [],
      sweepStaging: () => 2,
      sweepLogs: () => 3,
      log: (m) => logs.push(m),
      reapOrphans: false,
    })
    assert.equal(result.staging, 2)
    assert.equal(result.logs, 3)
    assert.ok(logs.some((l) => l.includes('maintenance: swept') && l.includes('2 staging dir(s)') && l.includes('3 old log(s)')))
  } finally {
    restore()
  }
})

test('boot-hygiene: zero sweeps emit no log, and a throwing cleanup is swallowed', () => {
  const restore = setPlatform('linux')
  const logs: string[] = []
  try {
    runBootHygiene(hygieneServices({ swept: 0, logsSwept: 0, cleanupThrows: true, logs }))
    assert.deepEqual(logs, [])
  } finally {
    restore()
  }
})

// ===== 3. account-selection ================================================

type SelPoolOpts = {
  accounts?: ManagedAccount[]
  eligible?: (a: ManagedAccount, f: string) => boolean
  select?: (f: string) => ManagedAccount | null
  explain?: (a: ManagedAccount, f: string) => 'disabled' | 'auth' | 'cooldown' | 'quota' | 'unsupported' | 'model-unsupported' | null
  lastActive?: string
  countdown?: number | null
  resetCountdown?: number | null
  withExplain?: boolean
  withAvailable?: boolean
}

function selPool(opts: SelPoolOpts) {
  const accounts = opts.accounts ?? []
  const calls = { setActive: [] as Array<[string, string]>, select: [] as string[] }
  const pool: Record<string, unknown> = {
    getAccounts: () => accounts,
    getAccount: (id: string) => accounts.find((a) => a.id === id),
    isAccountEligible: (a: ManagedAccount, f: string) => (opts.eligible ? opts.eligible(a, f) : true),
    selectAccount: (f: string) => {
      calls.select.push(f)
      return opts.select ? opts.select(f) : null
    },
    setActiveAccount: (id: string, f: string) => calls.setActive.push([id, f]),
    getPoolData: () => ({ lastActiveAccountId: opts.lastActive }),
    getEarliestResetCountdown: () => opts.resetCountdown ?? null,
  }
  if (opts.withExplain !== false) {
    pool.explainIneligibility = (a: ManagedAccount, f: string) => (opts.explain ? opts.explain(a, f) : null)
  }
  if (opts.withAvailable !== false) {
    pool.getEarliestAvailableCountdown = () => (opts.countdown === undefined ? null : opts.countdown)
  }
  return { pool: pool as unknown as AccountPoolManager, calls }
}

function selectionDeps(pool: AccountPoolManager | undefined, bindings: Record<string, unknown> = {}) {
  const deleted: string[] = []
  const synced: Array<[string, string, string | undefined]> = []
  return {
    deps: {
      pool,
      store: {
        all: () => bindings,
        delete: (k: string) => { deleted.push(k) },
      } as never,
      syncSessionModel: (s: string, m: string, e?: string) => synced.push([s, m, e]),
    },
    deleted,
    synced,
  }
}

const cfgSelect = (over: Partial<PluginConfig> = {}): PluginConfig => ({ ...defaultConfig(), parallelSameAccount: false, autoFallbackModel: false, ...over })

test('account-selection: no pool returns an undefined account but a resolved family/model', async () => {
  const { deps } = selectionDeps(undefined)
  const out = await selectSessionAccount({ deps, cfg: cfgSelect(), model: 'gemini-3.8-flash', isAux: false, sessionKey: 's' })
  assert.equal(out.account, undefined)
  assert.equal(out.family, 'google')
  assert.equal(out.activeModel, 'gemini-3.8-flash')
})

test('account-selection: selects the pool account and marks it active', async () => {
  const a = account('acc_x')
  const { pool, calls } = selPool({ accounts: [a], select: () => a, lastActive: undefined })
  const { deps } = selectionDeps(pool, { 's1:acc_x': { conversationId: 'c', lastMessageCount: 0, updatedAt: 5 } })
  const out = await selectSessionAccount({ deps, cfg: cfgSelect(), model: 'gemini-3.8-flash', isAux: false, sessionKey: 's1' })
  assert.equal(out.account?.id, 'acc_x')
  assert.deepEqual(calls.setActive, [['acc_x', 'google']])
  assert.deepEqual(calls.select, ['google'])
})

test('account-selection: a stale binding to a deleted account is dropped', async () => {
  const live = account('acc_live')
  const { pool } = selPool({ accounts: [live], select: () => live })
  const { deps, deleted } = selectionDeps(pool, { 's1:acc_gone': { conversationId: 'c', lastMessageCount: 0, updatedAt: 5 } })
  const out = await selectSessionAccount({ deps, cfg: cfgSelect(), model: 'gemini-3.8-flash', isAux: false, sessionKey: 's1' })
  assert.ok(deleted.includes('s1:acc_gone'))
  assert.equal(out.account?.id, 'acc_live')
})

test('account-selection: ineligible sticky account falls through to selectAccount', async () => {
  const a = account('acc_x')
  const { pool } = selPool({ accounts: [a], eligible: () => false, select: () => a })
  const { deps } = selectionDeps(pool, { 's1:acc_x': { conversationId: 'c', lastMessageCount: 0, updatedAt: 5 } })
  const out = await selectSessionAccount({ deps, cfg: cfgSelect(), model: 'gemini-3.8-flash', isAux: false, sessionKey: 's1' })
  assert.equal(out.account?.id, 'acc_x')
})

test('account-selection: win32 + parallelSameAccount converges a stale bound session onto the pool pointer', async () => {
  const stickyAcc = account('acc_sticky')
  const poolAcc = account('acc_pool')
  const { pool, calls } = selPool({ accounts: [stickyAcc, poolAcc], select: () => poolAcc, lastActive: 'acc_pool' })
  const { deps } = selectionDeps(pool, { 's1:acc_sticky': { conversationId: 'c', lastMessageCount: 0, updatedAt: 5 } })
  const restore = setPlatform('win32')
  try {
    const out = await selectSessionAccount({
      deps,
      cfg: cfgSelect({ parallelSameAccount: true }),
      model: 'gemini-3.8-flash',
      isAux: false,
      sessionKey: 's1',
    })
    assert.equal(out.account?.id, 'acc_pool', 'stale session binding must converge onto the active family account')
    assert.deepEqual(calls.select, ['google'])
  } finally {
    restore()
  }
})

test('account-selection: win32 + parallelSameAccount pins the pool candidate directly', async () => {
  const a = account('acc_w')
  const { pool } = selPool({ accounts: [a], select: () => a })
  const { deps } = selectionDeps(pool)
  const restore = setPlatform('win32')
  try {
    const out = await selectSessionAccount({
      deps,
      cfg: cfgSelect({ parallelSameAccount: true }),
      model: 'gemini-3.8-flash',
      isAux: false,
      sessionKey: 's1',
    })
    assert.equal(out.account?.id, 'acc_w')
  } finally {
    restore()
  }
})

test('issue #207: win32 + parallelSameAccount enforces quotaModel findAccount and quotaClear', async () => {
  const cooled = account('acc_cooled', {
    modelCooldowns: { 'gemini-3-pro-image': { reason: 'quota', consecutiveFailures: 1, cooldownUntil: Date.now() + 60_000 } },
  })
  const clear = account('acc_clear')
  const findCalls: unknown[][] = []
  const { pool, calls } = selPool({ accounts: [cooled, clear], select: () => cooled })
  ;(pool as unknown as Record<string, unknown>).findAccount = (...args: unknown[]) => {
    findCalls.push(args)
    return clear
  }
  const { deps } = selectionDeps(pool)
  const restore = setPlatform('win32')
  try {
    const out = await selectSessionAccount({
      deps,
      cfg: cfgSelect({ parallelSameAccount: true }),
      model: 'gemini-3.8-flash',
      quotaModel: 'gemini-3-pro-image',
      avoidAccountIds: ['acc_skip'],
      isAux: false,
      sessionKey: 's1',
    })
    assert.equal(out.account?.id, 'acc_clear', 'must prefer findAccount with quotaModel/avoidAccountIds over raw selectAccount')
    assert.equal(findCalls.length, 1)
    assert.deepEqual(findCalls[0], ['google', 'gemini-3.8-flash', 'gemini-3-pro-image', ['acc_skip']])
    assert.deepEqual(calls.select, [])

    delete (pool as unknown as Record<string, unknown>).findAccount
    await assert.rejects(
      selectSessionAccount({
        deps,
        cfg: cfgSelect({ parallelSameAccount: true }),
        model: 'gemini-3.8-flash',
        quotaModel: 'gemini-3-pro-image',
        isAux: false,
        sessionKey: 's2',
      }),
      /unavailable/i,
      'cooled account returned by selectAccount must be rejected by quotaClear',
    )
  } finally {
    restore()
  }
})

test('account-selection: model=="" syncs the default model into the session', async () => {
  const a = account('acc_s')
  const { pool } = selPool({ accounts: [a], select: () => a })
  const { deps, synced } = selectionDeps(pool)
  await selectSessionAccount({ deps, cfg: cfgSelect({ defaultModel: 'gemini-3.8-flash' }), model: '', isAux: false, sessionKey: 's1' })
  assert.deepEqual(synced[0], ['s1', 'gemini-3.8-flash', undefined])
})

test('account-selection: cross-family fallback picks anthropic when google is exhausted', async () => {
  const fb = account('acc_claude')
  const { pool } = selPool({
    accounts: [fb],
    select: (f) => (f === 'anthropic' ? fb : null),
  })
  const { deps, synced } = selectionDeps(pool)
  const out = await selectSessionAccount({
    deps,
    cfg: cfgSelect({ autoFallbackModel: true }),
    model: 'gemini-3.8-flash',
    isAux: false,
    sessionKey: 's1',
  })
  assert.equal(out.account?.id, 'acc_claude')
  assert.equal(out.family, 'anthropic')
  assert.equal(out.activeModel, 'claude-sonnet-5-5')
  assert.deepEqual(synced.at(-1), ['s1', 'claude-sonnet-5-5', undefined])
})

test('account-selection: cross-family fallback to Gemini prefers Helium and uses Hydrogen where no account offers it', async () => {
  const fb = account('acc_gemini')
  for (const heliumOffered of [true, false]) {
    const { pool } = selPool({ accounts: [fb] })
    const select = (f: string, model?: string) =>
      f === 'google' && (model !== 'gemini-helium' || heliumOffered) ? fb : null
    ;(pool as unknown as { selectAccount: typeof select }).selectAccount = select
    const { deps } = selectionDeps(pool)
    const out = await selectSessionAccount({
      deps,
      cfg: cfgSelect({ autoFallbackModel: true }),
      model: 'claude-sonnet-5-5',
      isAux: false,
      sessionKey: 's1',
    })
    assert.equal(out.account?.id, 'acc_gemini')
    assert.equal(out.activeModel, heliumOffered ? 'gemini-helium' : 'gemini-4-hydrogen')
  }
})

test('account-selection: a short reset is waited out, then the account is re-picked', async () => {
  const a = account('acc_late')
  let n = 0
  const { pool } = selPool({
    accounts: [a],
    countdown: 1,
    select: () => {
      n += 1
      return n === 1 ? null : a // first pick misses, the post-wait re-pick hits
    },
  })
  const { deps } = selectionDeps(pool)
  const out = await selectSessionAccount({ deps, cfg: cfgSelect(), model: 'gemini-3.8-flash', isAux: false, sessionKey: 's1' })
  assert.equal(out.account?.id, 'acc_late')
})

async function expectUnavailable(pool: AccountPoolManager, cfg: PluginConfig = cfgSelect()): Promise<{ message: string; code: unknown }> {
  const { deps } = selectionDeps(pool)
  try {
    await selectSessionAccount({ deps, cfg, model: 'gemini-3.8-flash', isAux: false, sessionKey: 's1' })
  } catch (e) {
    const err = e as { message: string; code: unknown }
    return { message: err.message, code: err.code }
  }
  assert.fail('expected selectSessionAccount to throw')
}

test('account-selection: error reasons — all disabled', async () => {
  const { pool } = selPool({ accounts: [account('acc_a', { enabled: false })], select: () => null })
  const { message } = await expectUnavailable(pool)
  assert.match(message, /all accounts are disabled/)
})

test('account-selection: error reasons — every enabled account needs re-login', async () => {
  const { pool } = selPool({
    accounts: [account('acc_a', { authRequired: true }), account('acc_b', { authRequired: true })],
    select: () => null,
  })
  const { message } = await expectUnavailable(pool)
  assert.match(message, /every account needs a re-login/)
})

test('account-selection: error reasons — all detail counters + wait string', async () => {
  const reasons: Record<string, 'cooldown' | 'quota' | 'unsupported'> = {
    acc_cd: 'cooldown',
    acc_q: 'quota',
    acc_u: 'unsupported',
  }
  const { pool } = selPool({
    accounts: [
      account('acc_cd'),
      account('acc_q'),
      account('acc_u'),
      account('acc_out', { authRequired: true }),
      account('acc_off', { enabled: false }),
    ],
    select: () => null,
    countdown: 25_000,
    explain: (a) => reasons[a.id] ?? null,
  })
  // cap 0: this test pins the message shape, not the (now bounded) reset wait.
  const { message, code } = await expectUnavailable(pool, cfgSelect({ poolResetWaitMs: 0 }))
  assert.equal(code, 'AGY_ERROR')
  assert.match(message, /1 in cooldown/)
  assert.match(message, /1 quota-exhausted/)
  assert.match(message, /1 lack google access/)
  assert.match(message, /1 signed out/)
  assert.match(message, /1 disabled/)
  assert.match(message, /earliest reset in 25s/)
})

test('account-selection: error reasons — unsupported-only hint', async () => {
  const { pool } = selPool({
    accounts: [account('acc_u')],
    select: () => null,
    explain: () => 'unsupported',
  })
  const { message } = await expectUnavailable(pool)
  assert.match(message, /No enabled account has access to google/)
})

test('account-selection: model-unsupported hint does not blame the plan', async () => {
  const { pool } = selPool({
    accounts: [account('acc_m')],
    select: () => null,
    explain: () => 'model-unsupported',
  })
  const { message } = await expectUnavailable(pool)
  assert.match(message, /model.*not in any enabled account/i)
  assert.doesNotMatch(message, /requires a plan with google enabled/)
})

test('account-selection: error reasons — quota-only hint', async () => {
  const { pool } = selPool({
    accounts: [account('acc_q')],
    select: () => null,
    explain: () => 'quota',
  })
  const { message } = await expectUnavailable(pool)
  assert.match(message, /wait for the quota reset/)
})

test('account-selection: error reasons — explainIneligibility fallback and long reset', async () => {
  // No explainIneligibility: unavailableError falls back to isAccountEligible.
  const { pool } = selPool({
    accounts: [account('acc_x')],
    select: () => null,
    eligible: () => false,
    withExplain: false,
    countdown: 30_000, // > the 5s cap below: the wait bails immediately
    withAvailable: false, // forces the getEarliestResetCountdown fallback
    resetCountdown: null,
  })
  const { message } = await expectUnavailable(pool, cfgSelect({ poolResetWaitMs: 5_000 }))
  assert.match(message, /1 in cooldown/)
  assert.doesNotMatch(message, /earliest reset/)
})

