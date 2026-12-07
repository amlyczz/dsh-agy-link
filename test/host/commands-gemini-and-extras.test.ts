import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, type PluginConfig } from '../../src/common/types.ts'
import { GEMINI_KEY_ACCOUNT_ID, geminiKeyAccountId, type ManagedAccount } from '../../src/common/pool-types.ts'
import { RoutingChangeBus } from '../../src/common/routing-bus.ts'
import { agyCommandDefinition } from '../../src/host/commands.ts'
import { GeminiKeyPoolManager } from '../../src/host/gemini-key-pool.ts'
import { AccountPoolManager } from '../../src/host/pool.ts'
import { readGeminiApiKey } from '../../src/host/gemini-key-store.ts'

test('/agy auth-mode, fallback-order, pool-policy, and gemini-key manage keys and fire runtime side effects', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'agy-cmd-gkey-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = tmpHome
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(tmpHome, { recursive: true, force: true })
  })

  const cfg: PluginConfig = { ...defaultConfig() }
  const geminiKeys = new GeminiKeyPoolManager(tmpHome)
  const bus = new RoutingChangeBus()
  const overrides: Array<[string, unknown]> = []
  const configWrites: Array<[string, unknown]> = []
  const pickerCalls: number[] = []
  const catalogRefreshes: Array<string | undefined> = []
  const evictedAccounts: string[] = []
  let evictedKeys = 0

  const def = agyCommandDefinition({
    cfg: () => cfg,
    bin: () => null,
    version: () => '1.5.18',
    auth: () => null,
    catalog: () => ({
      get: () => ({ source: 'fallback', models: [] }),
      forceRefreshAndNotify: async (id?: string) => { catalogRefreshes.push(id) },
    }) as never,
    store: () => ({ all: () => ({}) }) as never,
    geminiKeys: () => geminiKeys,
    routingBus: () => bus,
    setOverride: (k, v) => {
      ;(cfg as unknown as Record<string, unknown>)[k] = v
      overrides.push([k, v])
    },
    onConfigWritten: (k, v) => { configWrites.push([k, v]) },
    notifyPicker: () => { pickerCalls.push(1) },
    evictAcpAccount: (id) => { evictedAccounts.push(id) },
    evictAcpGeminiKeys: () => { evictedKeys++ },
    lastRun: () => null,
    runDoctor: async () => '',
  })

  // auth-mode inspect, invalid, and transitions
  const curMode = await def.handler({ rawInput: 'auth-mode' } as never)
  assert.equal(curMode.kind, 'success')
  assert.ok(curMode.text?.includes('google_pool'))
  assert.equal((await def.handler({ rawInput: 'auth-mode invalid' } as never)).kind, 'error')
  const switched = await def.handler({ rawInput: 'auth-mode pool_fallback' } as never)
  assert.equal(switched.kind, 'success')
  assert.equal(cfg.authMode, 'pool_fallback')
  assert.deepEqual(configWrites.at(-1), ['authMode', 'pool_fallback'])

  // fallback-order and pool-policy
  assert.ok((await def.handler({ rawInput: 'fallback-order' } as never)).text?.includes('credits_then_key'))
  assert.equal((await def.handler({ rawInput: 'fallback-order bogus' } as never)).kind, 'error')
  assert.equal((await def.handler({ rawInput: 'fallback-order key_then_credits' } as never)).kind, 'success')
  assert.equal(cfg.poolFallbackOrder, 'key_then_credits')

  assert.ok((await def.handler({ rawInput: 'pool-policy' } as never)).text?.includes('expiry_first'))
  assert.equal((await def.handler({ rawInput: 'pool-policy bogus' } as never)).kind, 'error')
  assert.equal((await def.handler({ rawInput: 'pool-policy manual_order' } as never)).kind, 'success')
  assert.equal(cfg.poolSelectionPolicy, 'manual_order')

  // gemini-key empty list + missing arg + invalid multiline input
  const emptyList = await def.handler({ rawInput: 'gemini-key list' } as never)
  assert.ok(emptyList.text?.includes('(not configured)'))
  assert.equal((await def.handler({ rawInput: 'gemini-key add' } as never)).kind, 'error')
  assert.equal((await def.handler({ rawInput: 'gemini-key set bad\0key' } as never)).kind, 'error')

  // set, add, list, use, disable, enable, clear-cooldown, remove, clear
  const setRes = await def.handler({ rawInput: 'gemini-key set AIzaSyPrimaryKey33334444 Main' } as never)
  assert.equal(setRes.kind, 'success')
  assert.ok(evictedKeys >= 1)

  const addRes = await def.handler({ rawInput: 'gemini-key add AIzaSyAlphaKey11112222 Alpha Key' } as never)
  assert.equal(addRes.kind, 'success')
  const alphaId = geminiKeys.getPool().keys.find((k) => k.alias === 'Alpha Key')!.id
  assert.ok(catalogRefreshes.includes(geminiKeyAccountId(alphaId)))

  geminiKeys.recordFailure(alphaId, 'rate_limit')
  const listPop = await def.handler({ rawInput: 'gemini-key status' } as never)
  assert.ok(listPop.text?.includes('Alpha Key'))
  assert.ok(listPop.text?.includes('cooling'))

  assert.equal((await def.handler({ rawInput: 'gemini-key clear-cooldown nonexistent' } as never)).kind, 'error')
  const busBeforeClear = bus.currentVersion
  assert.equal((await def.handler({ rawInput: `gemini-key clear-cooldown ${alphaId}` } as never)).kind, 'success')
  assert.ok(bus.currentVersion > busBeforeClear)
  assert.equal((await def.handler({ rawInput: 'gemini-key clear-cooldown' } as never)).kind, 'success')

  assert.equal((await def.handler({ rawInput: 'gemini-key use missing' } as never)).kind, 'error')
  const busBeforeUse = bus.currentVersion
  const useRes = await def.handler({ rawInput: 'gemini-key use Alpha Key' } as never)
  assert.equal(useRes.kind, 'success')
  assert.ok(bus.currentVersion > busBeforeUse)

  assert.equal((await def.handler({ rawInput: 'gemini-key disable Alpha Key' } as never)).kind, 'success')
  assert.ok(evictedAccounts.includes(geminiKeyAccountId(alphaId)))
  // Disabled key cannot be activated
  assert.equal((await def.handler({ rawInput: `gemini-key use ${alphaId}` } as never)).kind, 'error')
  assert.equal((await def.handler({ rawInput: `gemini-key enable ${alphaId}` } as never)).kind, 'success')

  assert.equal((await def.handler({ rawInput: 'gemini-key unknown' } as never)).kind, 'error')
  assert.equal((await def.handler({ rawInput: `gemini-key rm ${alphaId}` } as never)).kind, 'success')
  assert.ok(evictedAccounts.filter((id) => id === geminiKeyAccountId(alphaId)).length >= 2)

  // Switch to gemini_api_key mode triggers catalog refresh when configured
  const beforeSwitchRefresh = catalogRefreshes.length
  const modeKeyRes = await def.handler({ rawInput: 'auth-mode gemini_api_key' } as never)
  assert.equal(modeKeyRes.kind, 'success')
  assert.ok(catalogRefreshes.length > beforeSwitchRefresh)

  const cleared = await def.handler({ rawInput: 'gemini-key clear' } as never)
  assert.equal(cleared.kind, 'success')
  assert.equal(geminiKeys.getPool().keys.length, 0)

  // Legacy single-key fallback when multi-key manager is absent
  const legacyDef = agyCommandDefinition({
    cfg: () => ({ ...cfg, authMode: 'gemini_api_key' }),
    bin: () => null,
    version: () => '1.5.18',
    auth: () => null,
    catalog: () => ({
      get: () => ({ source: 'fallback', models: [] }),
      forceRefreshAndNotify: async (id?: string) => { catalogRefreshes.push(id) },
    }) as never,
    store: () => ({ all: () => ({}) }) as never,
    routingBus: () => bus,
    setOverride: () => {},
    lastRun: () => null,
    runDoctor: async () => '',
  })
  assert.equal((await legacyDef.handler({ rawInput: 'gemini-key set AIzaSyLegacyOnly9999' } as never)).kind, 'success')
  assert.equal(readGeminiApiKey(), 'AIzaSyLegacyOnly9999')
  assert.equal((await legacyDef.handler({ rawInput: 'gemini-key use foo' } as never)).kind, 'error')
  assert.equal((await legacyDef.handler({ rawInput: 'gemini-key clear' } as never)).kind, 'success')
  assert.equal(readGeminiApiKey(), '')
})

test('/agy credits and /agy reset-card cover global/account toggles, credit balance check, ACP eviction, and banked reset claiming', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'agy-cmd-extras-'))
  t.after(() => rmSync(tmpHome, { recursive: true, force: true }))

  const pool = new AccountPoolManager(tmpHome)
  const acc = pool.createAccountSlot('Primary')
  const bus = new RoutingChangeBus()
  const cfg: PluginConfig = { ...defaultConfig() }
  const configWrites: Array<[string, unknown]> = []
  const evicted: string[] = []
  let pickerCalls = 0
  let nextBalance: number | null = 420
  let claimOutcome: { ok: boolean; error?: string } = { ok: true }

  const quotaStub = {
    refreshAccountCredits: async (a: ManagedAccount) => {
      if (nextBalance !== null) a.aiCreditsBalance = nextBalance
      return nextBalance
    },
    claimBankedReset: async (_a: ManagedAccount, _resetId: string) => claimOutcome,
  }

  const def = agyCommandDefinition({
    cfg: () => cfg,
    bin: () => null,
    version: () => '1.5.18',
    auth: () => null,
    catalog: () => ({ get: () => ({ source: 'fallback', models: [] }) }) as never,
    store: () => ({ all: () => ({}) }) as never,
    pool: () => pool,
    quota: () => quotaStub as never,
    routingBus: () => bus,
    setOverride: (k, v) => { (cfg as unknown as Record<string, unknown>)[k] = v },
    onConfigWritten: (k, v) => { configWrites.push([k, v]) },
    notifyPicker: () => { pickerCalls++ },
    evictAcpAccount: (id) => { evicted.push(id) },
    lastRun: () => null,
    runDoctor: async () => '',
  })

  // /agy credits overview + global on/off
  assert.ok((await def.handler({ rawInput: 'credits' } as never)).text?.includes('Primary'))
  assert.equal((await def.handler({ rawInput: 'credits on' } as never)).kind, 'success')
  assert.equal(cfg.useG1Credits, true)
  assert.deepEqual(configWrites.at(-1), ['useG1Credits', true])

  // per-account inspect + override + eviction + balance check
  assert.ok((await def.handler({ rawInput: `credits ${acc.id}` } as never)).text?.includes('inherit global'))
  assert.equal((await def.handler({ rawInput: `credits ${acc.id} off` } as never)).kind, 'success')
  assert.equal(pool.getAccount(acc.id)?.useG1Credits, false)
  assert.ok(evicted.includes(acc.id))

  assert.equal((await def.handler({ rawInput: `credits ${acc.id} default` } as never)).kind, 'success')
  assert.equal(pool.getAccount(acc.id)?.useG1Credits, undefined)

  const busBeforeBal = bus.currentVersion
  const balRes = await def.handler({ rawInput: `credits ${acc.id} balance` } as never)
  assert.equal(balRes.kind, 'success')
  assert.ok(balRes.text?.includes('420'))
  assert.ok(bus.currentVersion > busBeforeBal)

  nextBalance = null
  assert.equal((await def.handler({ rawInput: `credits ${acc.id} check` } as never)).kind, 'error')
  assert.equal((await def.handler({ rawInput: 'credits unknown on' } as never)).kind, 'error')

  // /agy reset-card list + claim
  assert.ok((await def.handler({ rawInput: `reset-card ${acc.id}` } as never)).text?.includes('No banked quota reset cards'))
  pool.getAccount(acc.id)!.bankedResets = [
    { resetId: 'rc-1', displayLabel: 'Bonus Reset', remainingCount: 2, claimable: true },
    { resetId: 'rc-2', displayLabel: 'Locked', ineligibleReason: 'cooldown active' },
  ]
  const listRes = await def.handler({ rawInput: `reset-card ${acc.id}` } as never)
  assert.ok(listRes.text?.includes('rc-1'))
  assert.ok(listRes.text?.includes('cooldown active'))

  assert.equal((await def.handler({ rawInput: 'reset-card claim' } as never)).kind, 'error')
  const busBeforeClaim = bus.currentVersion
  const claimOk = await def.handler({ rawInput: `reset-card ${acc.id} claim rc-1` } as never)
  assert.equal(claimOk.kind, 'success')
  assert.ok(bus.currentVersion > busBeforeClaim)
  assert.ok(pickerCalls > 0)

  claimOutcome = { ok: false, error: 'backend denied' }
  assert.equal((await def.handler({ rawInput: `reset-card ${acc.id} claim rc-2` } as never)).kind, 'error')

  // No-pool / no-quota error paths
  const bareDef = agyCommandDefinition({
    cfg: () => cfg,
    bin: () => null,
    version: () => null,
    auth: () => null,
    catalog: () => ({ get: () => ({ source: 'fallback', models: [] }) }) as never,
    store: () => ({ all: () => ({}) }) as never,
    setOverride: () => {},
    lastRun: () => null,
    runDoctor: async () => '',
  })
  assert.equal((await bareDef.handler({ rawInput: 'credits acc-1 off' } as never)).kind, 'error')
  assert.equal((await bareDef.handler({ rawInput: 'reset-card claim rc-1' } as never)).kind, 'error')
})
