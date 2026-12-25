import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, Err, type PluginConfig } from '../../src/common/types.ts'
import { defaultPoolData, GEMINI_KEY_ACCOUNT_ID, type ManagedAccount } from '../../src/common/pool-types.ts'
import { RoutingChangeBus } from '../../src/common/routing-bus.ts'
import { selectSessionAccount } from '../../src/provider/account-selection.ts'
import { buildKeyOnlyUnavailableError, buildPoolUnavailableError } from '../../src/provider/waterfall-diagnostics.ts'
import { resolveEffectiveAgySettings } from '../../src/provider/attempt-settings.ts'
import { finalizeAttempt } from '../../src/provider/finalize.ts'
import { prepareOrchestratorSettingsForAcp } from '../../src/features/acp/orchestrator-prep.ts'
import { GeminiKeyPoolManager } from '../../src/host/gemini-key-pool.ts'
import { handleRoutingConfigChange } from '../../src/host/routing-sync.ts'
import { RunRecording } from '../../src/host/recording.ts'
import { resolveSessionView } from '../../src/host/session-view.ts'
import { setGeminiKeyCredentialsReader } from '../../src/runtime/net/account-env.ts'
import type { HostServices } from '../../src/host/services.ts'

test('RoutingChangeBus wakes waitForPoolReset immediately on live authMode switch and returns live config', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bus-wake-'))
  try {
    const keyMgr = new GeminiKeyPoolManager(dir)
    keyMgr.addKey({ alias: 'Backup', apiKey: 'AIzaSyWakeupKey123456' })
    const bus = new RoutingChangeBus()

    const futureReset = new Date(Date.now() + 300_000).toISOString()
    const cooledAcc: ManagedAccount = {
      id: 'acc-1',
      alias: 'Primary',
      dir: '',
      enabled: true,
      createdAt: 1,
      cooldowns: { google: { cooldownUntil: Date.now() + 60_000, reason: 'quota', consecutiveFailures: 1 } },
      quotas: { google: { remainingFraction: 0.0, resetTime: futureReset, updatedAt: Date.now() } },
    }
    const pool = {
      getPoolData: () => ({ ...defaultPoolData(), accounts: [cooledAcc] }),
      getAccounts: () => [cooledAcc],
      getAccount: (id: string) => (id === 'acc-1' ? cooledAcc : undefined),
      isAccountEligible: () => false,
      isAccountEligibleForModel: () => false,
      explainIneligibility: () => 'cooldown' as const,
      selectAccount: () => null,
      getEarliestAvailableCountdown: () => 50_000,
      getEarliestResetCountdown: () => 50_000,
      markAccountActive: () => undefined,
      setActiveAccount: () => undefined,
    }
    let liveCfg: PluginConfig = {
      ...defaultConfig(),
      authMode: 'google_pool',
      poolResetWaitMs: 600_000,
      autoFallbackModel: false,
    }
    const store = { all: () => ({}), get: () => undefined, set: () => undefined, delete: () => undefined } as never

    // Switch live mode to pool_fallback after 30ms -> must wake before the 50s cooldown expires!
    setTimeout(() => {
      liveCfg = { ...liveCfg, authMode: 'pool_fallback', poolFallbackOrder: 'credits_then_key' }
      bus.notify()
    }, 30)

    const started = Date.now()
    const picked = await selectSessionAccount({
      deps: {
        pool: pool as never,
        geminiKeys: keyMgr,
        routingBus: bus,
        getConfig: () => liveCfg,
        store,
      },
      cfg: liveCfg,
      model: 'gemini-4-hydrogen',
      isAux: false,
      sessionKey: 'sess-wake',
    })
    const elapsed = Date.now() - started
    assert.ok(elapsed < 1000, `expected fast wakeup, took ${elapsed}ms`)
    assert.equal(picked.routeTier, 'gemini_api_key')
    assert.equal(picked.effectiveCfg?.authMode, 'pool_fallback')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveEffectiveAgySettings & prepareOrchestratorSettingsForAcp enforce L1/L2/L3 useG1Credits & settingsTag isolation', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tier-prep-'))
  const keyMgr = new GeminiKeyPoolManager(dir)
  setGeminiKeyCredentialsReader((id) => keyMgr.resolveCredentials(id, ''))
  t.after(() => {
    setGeminiKeyCredentialsReader(null)
    rmSync(dir, { recursive: true, force: true })
  })

  const cfg: PluginConfig = { ...defaultConfig(), useG1Credits: true, geminiBaseUrl: '' }
  // L1 free tier overrides global useG1Credits=true with explicit useG1Credits=false
  const l1Settings = JSON.parse(
    resolveEffectiveAgySettings({ activeModel: 'gemini-4-hydrogen', cfg, routeTier: 'pool_free', account: {} })!,
  ) as Record<string, unknown>
  assert.equal(l1Settings.useG1Credits, false)

  // L2 credits tier injects useG1Credits=true even if account or global defaults differ
  const l2Settings = JSON.parse(
    resolveEffectiveAgySettings({ activeModel: 'gemini-4-hydrogen', cfg: { ...cfg, useG1Credits: false }, routeTier: 'pool_credits', account: { useG1Credits: false } })!,
  ) as Record<string, unknown>
  assert.equal(l2Settings.useG1Credits, true)

  // ACP prep syncs settings.json for L1 (`useG1Credits: false`) and L2 (`useG1Credits: true`), and hashes L3 keys
  const oauthHome = join(dir, 'acc-oauth')
  mkdirSync(join(oauthHome, '.gemini', 'antigravity-cli'), { recursive: true })
  writeFileSync(join(oauthHome, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ useG1Credits: true }), 'utf8')

  const prepL1 = prepareOrchestratorSettingsForAcp({
    cfg,
    activeModel: 'gemini-4-hydrogen',
    account: { id: 'acc-oauth', dir: oauthHome, useG1Credits: true },
    routeTier: 'pool_free',
  })
  assert.equal(prepL1.ok, true)
  const diskAfterL1 = JSON.parse(readFileSync(join(oauthHome, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')) as Record<string, unknown>
  assert.equal(diskAfterL1.useG1Credits, undefined)
  assert.equal('useG1Credits' in diskAfterL1, false)

  const key = keyMgr.addKey({ alias: 'Key1', apiKey: 'AIzaSecretTagTest001', baseUrl: 'https://one.example.com' })
  const keyAcc = keyMgr.buildAccountForKey(key)
  const prepL3 = prepareOrchestratorSettingsForAcp({ cfg, activeModel: 'gemini-4-hydrogen', account: keyAcc, routeTier: 'gemini_api_key' })
  assert.equal(prepL3.ok, true)
  if (prepL3.ok) {
    assert.match(prepL3.settingsTag ?? '', /^gkey:[0-9a-f]{8}$/)
    assert.equal((prepL3.settingsTag ?? '').includes('AIzaSecretTagTest001'), false)
  }
})

test('finalizeAttempt routes L2 credits success/depletion and L3 invalid-key without corrupting L1 cooldowns', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-finalize-tiers-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const keyMgr = new GeminiKeyPoolManager(dir)
  const k1 = keyMgr.addKey({ id: GEMINI_KEY_ACCOUNT_ID, alias: 'K1', apiKey: 'AIzaFailTest1111' })
  const k2 = keyMgr.addKey({ alias: 'K2', apiKey: 'AIzaGoodBackup2222' })

  const poolCalls: Array<[string, unknown[]]> = []
  const fakePool = {
    recordSuccess: (...a: unknown[]) => poolCalls.push(['recordSuccess', a]),
    recordCreditsSuccess: (...a: unknown[]) => poolCalls.push(['recordCreditsSuccess', a]),
    recordCreditsFailure: (...a: unknown[]) => poolCalls.push(['recordCreditsFailure', a]),
  } as never
  const store = { all: () => ({}), get: () => undefined, set: () => undefined, delete: () => undefined } as never
  const acc: ManagedAccount = { id: 'acc-1', alias: 'Main', dir: '', enabled: true, createdAt: 1, quotas: {}, cooldowns: {} }

  // L2 success -> calls recordCreditsSuccess, never recordSuccess
  await finalizeAttempt({
    rec: new RunRecording('r1'),
    outcome: { code: 0, signal: null, timedOut: false, aborted: false, capped: false, stdout: '', stderrTail: '', durationMs: 10 },
    failure: null,
    store,
    pool: fakePool,
    geminiKeys: keyMgr,
    account: acc,
    family: 'google',
    routeTier: 'pool_credits',
    persistBinding: false,
    sessionAccountKey: '',
    conversationId: null,
    messages: [],
    model: 'gemini-4-hydrogen',
    activeModel: 'gemini-4-hydrogen',
    superseded: false,
    newlySentImageIds: [],
    rawErrText: '',
    runLogText: '',
    silentTimeout: false,
    sessionKey: 's1',
    clearNetworkStreak: () => undefined,
    dropFailoverBudget: () => undefined,
    clearRateLimitFailover: () => undefined,
    sharesSingleEgress: () => false,
  })
  assert.equal(poolCalls.some(([n]) => n === 'recordCreditsSuccess'), true)
  assert.equal(poolCalls.some(([n]) => n === 'recordSuccess'), false)

  // L2 depleted -> recordCreditsFailure with depleted: true
  await finalizeAttempt({
    rec: new RunRecording('r2'),
    outcome: { code: 1, signal: null, timedOut: false, aborted: false, capped: false, stdout: '', stderrTail: '', durationMs: 10 },
    failure: { kind: 'error', code: Err.QUOTA, message: 'Your AI credits balance is too low' },
    store,
    pool: fakePool,
    geminiKeys: keyMgr,
    account: acc,
    family: 'google',
    routeTier: 'pool_credits',
    persistBinding: false,
    sessionAccountKey: '',
    conversationId: null,
    messages: [],
    model: 'gemini-4-hydrogen',
    activeModel: 'gemini-4-hydrogen',
    superseded: false,
    newlySentImageIds: [],
    rawErrText: 'Your AI credits balance is too low',
    runLogText: '',
    silentTimeout: false,
    sessionKey: 's1',
    clearNetworkStreak: () => undefined,
    dropFailoverBudget: () => undefined,
    clearRateLimitFailover: () => undefined,
    sharesSingleEgress: () => false,
  })
  const credFail = poolCalls.find(([n]) => n === 'recordCreditsFailure')
  assert.ok(credFail)
  assert.equal((credFail[1][2] as { depleted?: boolean }).depleted, true)

  // L3 invalid API key -> marks k1 invalid & rotates to k2
  await finalizeAttempt({
    rec: new RunRecording('r3'),
    outcome: { code: 1, signal: null, timedOut: false, aborted: false, capped: false, stdout: '', stderrTail: '', durationMs: 10 },
    failure: { kind: 'error', code: Err.AUTH, message: 'API_KEY_INVALID' },
    store,
    pool: fakePool,
    geminiKeys: keyMgr,
    account: keyMgr.buildAccountForKey(k1),
    family: 'google',
    routeTier: 'gemini_api_key',
    persistBinding: false,
    sessionAccountKey: '',
    conversationId: null,
    messages: [],
    model: 'gemini-4-hydrogen',
    activeModel: 'gemini-4-hydrogen',
    superseded: false,
    newlySentImageIds: [],
    rawErrText: 'API_KEY_INVALID',
    runLogText: '',
    silentTimeout: false,
    sessionKey: 's1',
    clearNetworkStreak: () => undefined,
    dropFailoverBudget: () => undefined,
    clearRateLimitFailover: () => undefined,
    sharesSingleEgress: () => false,
  })
  assert.equal(keyMgr.getKey(k1.id)?.authInvalid, true)
  assert.equal(keyMgr.getPool().activeKeyId, k2.id)
})

test('resolveSessionView reflects live pool_credits and pool_fallback key routes accurately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-view-tiers-'))
  try {
    const keyMgr = new GeminiKeyPoolManager(dir)
    const k1 = keyMgr.addKey({ alias: 'My Backup Key', apiKey: 'AIzaViewTest999' })
    const now = Date.now()
    const cooledAcc: ManagedAccount = {
      id: 'acc-1',
      alias: 'Main',
      dir: '',
      enabled: true,
      createdAt: 1,
      useG1Credits: true,
      aiCreditsBalance: 350,
      cooldowns: { google: { cooldownUntil: now + 600_000, reason: 'quota', consecutiveFailures: 1 } },
      quotas: { google: { remainingFraction: 0.0, resetTime: new Date(now + 600_000).toISOString(), updatedAt: now } },
    }
    const pool = {
      getPoolData: () => ({ ...defaultPoolData(), accounts: [cooledAcc] }),
      getAccounts: () => [cooledAcc],
      getAccount: (id: string) => (id === 'acc-1' ? cooledAcc : undefined),
      isAccountEligible: () => false,
      isAccountEligibleForModel: () => false,
    }
    const store = { all: () => ({}), get: () => undefined, set: () => undefined, delete: () => undefined } as never

    // Predicted L2 pool_credits when L1 exhausted & credits available
    const servicesCredits = {
      getConfig: () => ({ ...defaultConfig(), authMode: 'pool_fallback', poolFallbackOrder: 'credits_then_key', useG1Credits: true, defaultModel: 'gemini-4-hydrogen' }),
      pool,
      geminiKeys: keyMgr,
      store,
      sessionsSvc: () => ({ get: () => ({ log: [{ type: 'model/selection', data: { provider: 'antigravity', model: 'gemini-4-hydrogen' } }] }) }),
      lastRun: null,
    } as unknown as HostServices
    const creditsView = resolveSessionView(servicesCredits, 'sess-c')
    assert.equal(creditsView.routeTier, 'pool_credits')
    assert.equal(creditsView.fallback, true)
    assert.equal(creditsView.creditsBalance, 350)
    assert.equal(creditsView.eligible, true)

    // Predicted L3 gemini_api_key when key_then_credits
    const servicesKey = {
      ...servicesCredits,
      getConfig: () => ({ ...defaultConfig(), authMode: 'pool_fallback', poolFallbackOrder: 'key_then_credits', useG1Credits: true, defaultModel: 'gemini-4-hydrogen' }),
    } as unknown as HostServices
    const keyView = resolveSessionView(servicesKey, 'sess-k')
    assert.equal(keyView.routeTier, 'gemini_api_key')
    assert.equal(keyView.alias, k1.alias)
    assert.equal(keyView.fallback, true)
    assert.equal(keyView.eligible, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unified pool_fallback + manual_order selects #1 Key for Gemini, #2 OAuth for Claude, and syncs credentialOrder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-unified-order-'))
  try {
    const keyMgr = new GeminiKeyPoolManager(dir)
    const k1 = keyMgr.addKey({ alias: 'Free Studio Key', apiKey: 'AIzaUnifiedKey1111' })
    const k2 = keyMgr.addKey({ alias: 'Backup Key', apiKey: 'AIzaUnifiedKey2222' })
    const acc1: ManagedAccount = {
      id: 'acc-1',
      alias: 'OAuth 1',
      dir: '',
      enabled: true,
      createdAt: 1,
      quotas: {
        google: { remainingFraction: 0.9, updatedAt: Date.now() },
        anthropic: { remainingFraction: 0.9, updatedAt: Date.now() },
      },
      cooldowns: {},
    }
    const acc2: ManagedAccount = { ...acc1, id: 'acc-2', alias: 'OAuth 2' }
    const poolCalls: Array<[string, unknown[]]> = []
    const bus = new RoutingChangeBus()
    const pickerCalls: number[] = []
    const pool = {
      getPoolData: () => ({ ...defaultPoolData(), accounts: [acc1, acc2] }),
      getAccounts: () => [acc1, acc2],
      getAccount: (id: string) => (id === 'acc-1' ? acc1 : id === 'acc-2' ? acc2 : undefined),
      isAccountEligible: () => true,
      isAccountEligibleForModel: () => true,
      selectAccount: () => acc1,
      reorderAccounts: (ids: string[]) => { poolCalls.push(['reorderAccounts', ids]); return true },
      resetActivePointersForPolicyChange: () => { poolCalls.push(['resetActivePointersForPolicyChange', []]) },
      markAccountActive: () => undefined,
      setActiveAccount: () => undefined,
    }
    const store = { all: () => ({}), get: () => undefined, set: () => undefined, delete: () => undefined } as never
    const cfg: PluginConfig = {
      ...defaultConfig(),
      authMode: 'pool_fallback',
      poolSelectionPolicy: 'manual_order',
      credentialOrder: [`gemini_key:${k1.id}`, 'acc-2', `gemini_key:${k2.id}`, 'acc-1'],
    }

    // Live selectSessionAccount picks #1 Key (routeFallback: false) even when OAuth accounts are healthy
    const gemPicked = await selectSessionAccount({
      deps: { pool: pool as never, geminiKeys: keyMgr, routingBus: bus, getConfig: () => cfg, store },
      cfg,
      model: 'gemini-4-hydrogen',
      isAux: false,
      sessionKey: 'sess-u-gem',
    })
    assert.equal(gemPicked.routeTier, 'gemini_api_key')
    assert.equal(gemPicked.geminiKeyId, k1.id)
    assert.equal(gemPicked.routeFallback, false)

    // Non-Gemini skips #1 Key cleanly onto #2 OAuth
    const claudePicked = await selectSessionAccount({
      deps: { pool: pool as never, geminiKeys: keyMgr, routingBus: bus, getConfig: () => cfg, store },
      cfg,
      model: 'claude-opus-4-6-thinking',
      isAux: false,
      sessionKey: 'sess-u-claude',
    })
    assert.equal(claudePicked.routeTier, 'pool_free')
    assert.equal(claudePicked.account?.id, 'acc-2')

    // resolveSessionView predicts #1 Key for Gemini and #2 OAuth for Claude
    const services = {
      getConfig: () => cfg,
      pool,
      geminiKeys: keyMgr,
      routingBus: bus,
      notifyPicker: () => pickerCalls.push(1),
      store,
      sessionsSvc: () => ({
        get: (sid: string) => ({
          log: [{
            type: 'model/selection',
            data: { provider: 'antigravity', model: sid === 'sess-vc' ? 'claude-opus-4-6-thinking' : 'gemini-4-hydrogen' },
          }],
        }),
      }),
      lastRun: null,
    } as unknown as HostServices

    const gemView = resolveSessionView(services, 'sess-vg')
    assert.equal(gemView.routeTier, 'gemini_api_key')
    assert.equal(gemView.alias, 'Free Studio Key')
    assert.equal(gemView.fallback, false)

    const claudeView = resolveSessionView(services, 'sess-vc')
    assert.equal(claudeView.routeTier, 'pool_free')
    assert.equal(claudeView.accountId, 'acc-2')

    // handleRoutingConfigChange('credentialOrder', ...) syncs OAuth + Key relative orders, clears pins, and wakes bus
    keyMgr.setActiveKey(k2.id)
    assert.ok(keyMgr.getPool().manualPinAt)
    const beforeBus = bus.currentVersion
    handleRoutingConfigChange(services, 'credentialOrder', [`gemini_key:${k2.id}`, 'acc-2', `gemini_key:${k1.id}`, 'acc-1'])
    assert.deepEqual(poolCalls.find(([n]) => n === 'reorderAccounts')?.[1], ['acc-2', 'acc-1'])
    assert.ok(poolCalls.some(([n]) => n === 'resetActivePointersForPolicyChange'))
    assert.deepEqual(keyMgr.getPool().keys.map((k) => k.id), [k2.id, k1.id])
    assert.equal(keyMgr.getPool().activeKeyId, undefined)
    assert.equal(keyMgr.getPool().manualPinAt, undefined)
    assert.ok(pickerCalls.length > 0)
    assert.ok(bus.currentVersion > beforeBus)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waterfall-diagnostics formats actionable L1/L2/L3 unavailability reasons without masking hints', () => {
  const cfg: PluginConfig = { ...defaultConfig(), authMode: 'pool_fallback', poolResetWaitMs: 60_000 }
  const baseUnavailable = {
    kind: 'unavailable' as const,
    l1Reasons: [] as Array<string | null>,
    l2Reasons: [],
    l3Blocked: false,
    l3SkippedIncompatibleModel: false,
    l3Empty: false,
    earliestUnblockMs: null as number | null,
    resetCanUnblock: false,
    bankedResetHints: [],
  }

  // Key-only diagnostics
  assert.match(
    buildKeyOnlyUnavailableError('claude-opus-4-6-thinking', { ...baseUnavailable, l3SkippedIncompatibleModel: true }, 60_000).message,
    /no silent downgrade/,
  )
  const emptyKeyErr = buildKeyOnlyUnavailableError('gemini-4-hydrogen', { ...baseUnavailable, l3Empty: true }, 60_000)
  assert.equal(emptyKeyErr.code, Err.AUTH)
  const disabledErr = buildKeyOnlyUnavailableError('gemini-4-hydrogen', baseUnavailable, 60_000)
  assert.equal(disabledErr.code, Err.AUTH)
  assert.match(disabledErr.message, /disabled or invalid/)
  const coolingCapErr = buildKeyOnlyUnavailableError('gemini-4-hydrogen', {
    ...baseUnavailable,
    l3Blocked: true,
    earliestUnblockMs: 180_000,
    resetCanUnblock: true,
  }, 60_000)
  assert.match(coolingCapErr.message, /earliest key reset in 180s/)
  assert.match(coolingCapErr.message, /poolResetWaitMs/)

  // Pool diagnostics across disabled, signedOut, mixed reasons, L2/L3 notes, and bankedResetHints
  const mkAcc = (id: string, over: Partial<ManagedAccount> = {}): ManagedAccount => ({
    id, alias: id, dir: '', enabled: true, createdAt: 1, quotas: {}, cooldowns: {}, ...over,
  })
  const makePool = (accounts: ManagedAccount[]) => ({ getAccounts: () => accounts }) as never

  assert.match(
    buildPoolUnavailableError(makePool([mkAcc('a1', { enabled: false })]), 'google', 'gemini-4-hydrogen', cfg, baseUnavailable).message,
    /all accounts are disabled/,
  )
  assert.match(
    buildPoolUnavailableError(makePool([mkAcc('a1', { authRequired: true })]), 'google', 'gemini-4-hydrogen', cfg, baseUnavailable).message,
    /every account needs a re-login/,
  )
  const modelUnsupportedMsg = buildPoolUnavailableError(
    makePool([mkAcc('a1')]),
    'google',
    'gemini-future',
    cfg,
    { ...baseUnavailable, l1Reasons: ['model-unsupported'], l3Empty: true },
  ).message
  assert.match(modelUnsupportedMsg, /lack model "gemini-future"/)
  assert.match(modelUnsupportedMsg, /Gemini API Key fallback has no configured keys/)

  const unsupportedMsg = buildPoolUnavailableError(
    makePool([mkAcc('a1')]),
    'anthropic',
    'claude-sonnet-5-5',
    cfg,
    { ...baseUnavailable, l1Reasons: ['unsupported'], l3SkippedIncompatibleModel: true },
  ).message
  assert.match(unsupportedMsg, /requires a plan with anthropic/)
  assert.match(unsupportedMsg, /no silent downgrade/)

  const richMsg = buildPoolUnavailableError(
    makePool([mkAcc('a1', { authRequired: true }), mkAcc('a2'), mkAcc('a3', { enabled: false })]),
    'google',
    'gemini-4-hydrogen',
    cfg,
    {
      kind: 'unavailable',
      l1Reasons: ['cooldown', 'quota', 'unsupported', 'model-unsupported'],
      l2Reasons: ['credits-empty', 'credits-cooldown'],
      l3Blocked: true,
      l3SkippedIncompatibleModel: false,
      l3Empty: false,
      earliestUnblockMs: 120_000,
      resetCanUnblock: true,
      bankedResetHints: [{ accountId: 'a2', alias: 'Backup', count: 2 }],
    },
  ).message
  assert.match(richMsg, /1 in cooldown, 1 quota-exhausted/)
  assert.match(richMsg, /earliest reset in 120s/)
  assert.match(richMsg, /poolResetWaitMs/)
  assert.match(richMsg, /1 AI Credits depleted, 1 AI Credits cooling/)
  assert.match(richMsg, /All Gemini API Keys are cooling, disabled, or invalid/)
  assert.match(richMsg, /Backup ×2/)
})
