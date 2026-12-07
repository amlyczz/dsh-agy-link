import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BASE_CONFIG, fakeReq, poolDouble, setup, spy } from './http-contract-helpers.ts'
import { GEMINI_KEY_ACCOUNT_ID } from '../../src/common/pool-types.ts'
import { GeminiKeyPoolManager } from '../../src/host/gemini-key-pool.ts'
import { readGeminiApiKey, writeGeminiApiKey } from '../../src/host/gemini-key-store.ts'

test('POST /plugins/agy-link/pool/credits validates input, toggles per-account override, refreshes credits, and evicts ACP', async () => {
  const acc = { id: 'acc-1', alias: 'Main', dir: '', enabled: true, createdAt: 1, quotas: {}, cooldowns: {} }
  const { pool, callsTo } = poolDouble({
    getAccount: (id: string) => (id === 'acc-1' ? acc : undefined),
    getPoolData: () => ({ accounts: [acc], mode: 'sequential', primaryAccountId: 'acc-1' }),
  })
  const evicted: string[] = []
  const s = setup({
    pool,
    acpPool: { status: () => ({ activeProcesses: 0, sessions: 0, keys: [] }), evictAccount: (id: string) => { evicted.push(id) } },
    quota: { refreshAccountCredits: async () => 512 },
  })

  const missing = await s.call('/plugins/agy-link/pool/credits', fakeReq('POST', '/', { id: 'nope', useG1Credits: true }))
  assert.equal(missing.status(), 404)

  const badType = await s.call('/plugins/agy-link/pool/credits', fakeReq('POST', '/', { id: 'acc-1', useG1Credits: 'yes' }))
  assert.equal(badType.status(), 400)

  const okSet = await s.call('/plugins/agy-link/pool/credits', fakeReq('POST', '/', { id: 'acc-1', useG1Credits: false, refresh: true }))
  assert.equal(okSet.status(), 200)
  assert.deepEqual(callsTo('setAccountUseG1Credits'), [['acc-1', false]])
  assert.deepEqual(evicted, ['acc-1'])
  const body = okSet.json() as { ok: boolean; balance?: number }
  assert.equal(body.ok, true)
  assert.equal(body.balance, 512)

  const okClear = await s.call('/plugins/agy-link/pool/credits', fakeReq('POST', '/', { id: 'acc-1', useG1Credits: null }))
  assert.equal(okClear.status(), 200)
  assert.deepEqual(callsTo('setAccountUseG1Credits').slice(-1), [['acc-1', undefined]])
})

test('POST /plugins/agy-link/pool/claim-reset validates payload and delegates to quota.claimBankedReset', async () => {
  const acc = { id: 'acc-1', alias: 'Main', dir: '', enabled: true, createdAt: 1, quotas: {}, cooldowns: {} }
  const { pool } = poolDouble({
    getAccount: (id: string) => (id === 'acc-1' ? acc : undefined),
    getPoolData: () => ({ accounts: [acc], mode: 'sequential', primaryAccountId: 'acc-1' }),
  })
  const claimCalls: Array<[string, string]> = []
  const s = setup({
    pool,
    quota: {
      claimBankedReset: async (a: { id: string }, resetId: string) => {
        claimCalls.push([a.id, resetId])
        return { ok: true }
      },
    },
  })

  const missingAcc = await s.call('/plugins/agy-link/pool/claim-reset', fakeReq('POST', '/', { id: 'unknown', resetId: 'r1' }))
  assert.equal(missingAcc.status(), 404)

  const missingReset = await s.call('/plugins/agy-link/pool/claim-reset', fakeReq('POST', '/', { id: 'acc-1', resetId: '  ' }))
  assert.equal(missingReset.status(), 400)

  const okClaim = await s.call('/plugins/agy-link/pool/claim-reset', fakeReq('POST', '/', { id: 'acc-1', resetId: 'pass-99' }))
  assert.equal(okClaim.status(), 200)
  assert.deepEqual(claimCalls, [['acc-1', 'pass-99']])
})

test('POST /plugins/agy-link/config/gemini-key and GET /status mask secrets, validate URLs/compact, and never leak raw key', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'agy-http-gkey-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = tmpHome
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(tmpHome, { recursive: true, force: true })
  })

  const cfg = { ...BASE_CONFIG }
  const setOverride = spy(undefined as unknown)
  const onConfigWritten = spy(undefined as unknown)
  const notifyPicker = spy(undefined as unknown)
  const s = setup({
    getConfig: () => cfg,
    setOverride: (k: string, v: unknown) => {
      cfg[k] = v
      setOverride(k, v)
    },
    onConfigWritten: (k: string, v: unknown) => onConfigWritten(k, v),
    notifyPicker,
  })

  const rawKey = 'AIzaSyHttpRouteSecret123456'
  const saved = await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', {
    apiKey: rawKey,
    baseUrl: 'https://gemini.proxy.local',
    authMode: 'gemini_api_key',
  }))
  assert.equal(saved.status(), 200)
  assert.equal(saved.text().includes(rawKey), false, 'HTTP response must never echo raw apiKey')
  const savedJson = saved.json() as { ok: boolean; authMode: string; geminiApiKey: { configured: boolean; masked: string } }
  assert.equal(savedJson.ok, true)
  assert.equal(savedJson.authMode, 'gemini_api_key')
  assert.equal(savedJson.geminiApiKey.configured, true)
  assert.equal(readGeminiApiKey(), rawKey)

  const statusRes = await s.call('/plugins/agy-link/status', fakeReq('GET', '/'))
  assert.equal(statusRes.status(), 200)
  assert.equal(statusRes.text().includes(rawKey), false, 'status route must never leak raw apiKey')
  const statusJson = statusRes.json() as { authMode: string; geminiApiKey: { configured: boolean; masked: string } }
  assert.equal(statusJson.authMode, 'gemini_api_key')
  assert.equal(statusJson.geminiApiKey.configured, true)

  // /config validates autoCompactOverride & geminiBaseUrl
  const badCompact = await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'autoCompactOverride', value: 'bad-pct' }))
  assert.equal(badCompact.status(), 400)
  const okCompact = await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'autoCompactOverride', value: '80%' }))
  assert.equal(okCompact.status(), 200)
  assert.equal(cfg.autoCompactOverride, '80%')

  const badUrl = await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'geminiBaseUrl', value: 'ftp://invalid' }))
  assert.equal(badUrl.status(), 400)

  // clear removes stored key cleanly
  writeGeminiApiKey(rawKey)
  const cleared = await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { clear: true, authMode: 'google_pool' }))
  assert.equal(cleared.status(), 200)
  assert.equal(readGeminiApiKey(), '')
})

test('POST /config validates 3-state authMode, poolFallbackOrder, poolSelectionPolicy, and multi-key actions mask secrets', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'agy-http-multikey-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = tmpHome
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(tmpHome, { recursive: true, force: true })
  })

  const cfg = { ...BASE_CONFIG }
  const geminiKeys = new GeminiKeyPoolManager(tmpHome)
  const s = setup({
    geminiKeys,
    getConfig: () => cfg,
    setOverride: (k: string, v: unknown) => { cfg[k] = v },
  })

  assert.equal((await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'authMode', value: 'pool_fallback' }))).status(), 200)
  assert.equal((await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'authMode', value: 'bad_mode' }))).status(), 400)
  assert.equal((await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'poolFallbackOrder', value: 'key_then_credits' }))).status(), 200)
  assert.equal((await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'poolFallbackOrder', value: 'invalid' }))).status(), 400)
  assert.equal((await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'poolSelectionPolicy', value: 'manual_order' }))).status(), 200)
  assert.equal((await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'poolSelectionPolicy', value: 'round_robin' }))).status(), 400)
  assert.equal((await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'credentialOrder', value: 'not-an-array' }))).status(), 400)
  assert.equal((await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'credentialOrder', value: ['bad\nline'] }))).status(), 400)
  assert.equal((await s.call('/plugins/agy-link/config', fakeReq('POST', '/', { key: 'credentialOrder', value: ['gemini_api_key', 'acc-1'] }))).status(), 200)

  const secretA = 'AIzaMultiKeyAlpha11112222'
  const secretB = 'AIzaMultiKeyBeta33334444'
  const addA = await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { action: 'add', alias: 'Alpha', apiKey: secretA }))
  const addB = await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { action: 'add', alias: 'Beta', apiKey: secretB }))
  assert.equal(addA.status(), 200)
  assert.equal(addB.status(), 200)
  assert.equal(addB.text().includes(secretA) || addB.text().includes(secretB), false)

  const bJson = addB.json() as { geminiKeyPool: { keys: Array<{ id: string; alias: string }> } }
  const idA = bJson.geminiKeyPool.keys.find((k) => k.alias === 'Alpha')!.id
  const idB = bJson.geminiKeyPool.keys.find((k) => k.alias === 'Beta')!.id
  const activated = await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { action: 'set-active', id: idB }))
  assert.equal(activated.status(), 200)
  assert.equal((activated.json() as { geminiKeyPool: { activeKeyId: string } }).geminiKeyPool.activeKeyId, idB)

  const statusRes = await s.call('/plugins/agy-link/status', fakeReq('GET', '/'))
  assert.equal(statusRes.status(), 200)
  assert.equal(statusRes.text().includes(secretA) || statusRes.text().includes(secretB), false)
  const statusJson = statusRes.json() as { poolFallbackOrder: string; poolSelectionPolicy: string; credentialOrder: string[]; geminiKeyPool: { keys: unknown[] } }
  assert.equal(statusJson.poolFallbackOrder, 'key_then_credits')
  assert.equal(statusJson.poolSelectionPolicy, 'manual_order')
  assert.deepEqual(statusJson.credentialOrder, ['gemini_api_key', 'acc-1'])
  assert.equal(statusJson.geminiKeyPool.keys.length, 2)

  const removed = await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { action: 'remove', id: idA }))
  assert.equal(removed.status(), 200)
  assert.equal((removed.json() as { geminiKeyPool: { keys: unknown[] } }).geminiKeyPool.keys.length, 1)
})

test('HTTP routes cover method guards, key field validation, masked preservation, reorder sync, and claim-reset errors', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'agy-http-extras-branches-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = tmpHome
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(tmpHome, { recursive: true, force: true })
  })

  const acc = { id: 'acc-1', alias: 'Main', dir: '', enabled: true, createdAt: 1, quotas: {}, cooldowns: {} }
  const cfg: Record<string, unknown> = { ...BASE_CONFIG, credentialOrder: ['acc-1'] }
  const { pool } = poolDouble({
    getAccount: (id: string) => (id === 'acc-1' ? acc : undefined),
    getPoolData: () => ({ accounts: [acc], mode: 'sequential', primaryAccountId: 'acc-1' }),
  })
  const geminiKeys = new GeminiKeyPoolManager(tmpHome)

  // Method guards (405) + 501 when geminiKeys unavailable
  const noKeyMgr = setup({ pool, getConfig: () => cfg, quota: { claimBankedReset: async () => ({ ok: false, error: 'ineligible' }) } })
  assert.equal((await noKeyMgr.call('/plugins/agy-link/pool/credits', fakeReq('GET', '/'))).status(), 405)
  assert.equal((await noKeyMgr.call('/plugins/agy-link/pool/claim-reset', fakeReq('GET', '/'))).status(), 405)
  assert.equal((await noKeyMgr.call('/plugins/agy-link/config/gemini-key', fakeReq('GET', '/'))).status(), 405)
  assert.equal((await noKeyMgr.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { action: 'list' }))).status(), 501)
  const failedClaim = await noKeyMgr.call('/plugins/agy-link/pool/claim-reset', fakeReq('POST', '/', { id: 'acc-1', resetId: 'r1' }))
  assert.equal(failedClaim.status(), 400)
  assert.equal((failedClaim.json() as { error?: string }).error, 'ineligible')

  const s = setup({
    pool,
    geminiKeys,
    getConfig: () => cfg,
    setOverride: (k: string, v: unknown) => { cfg[k] = v },
  })

  // Field validation rejections (400 vs 404)
  for (const [badBody, expectedStatus] of [
    [{ authMode: 'invalid' }, 400],
    [{ baseUrl: 'ftp://bad.local' }, 400],
    [{ proxyUrl: 'ftp://bad.proxy' }, 400],
    [{ apiKey: 'line1\nline2' }, 400],
    [{ alias: 'bad\nalias' }, 400],
    [{ action: 'add', apiKey: '  ' }, 400],
    [{ action: 'update', id: '' }, 400],
    [{ action: 'update', id: 'missing-id', alias: 'X' }, 404],
    [{ action: 'remove', id: '' }, 400],
    [{ action: 'remove', id: 'missing-id' }, 404],
    [{ action: 'enable', id: '', enabled: true }, 400],
    [{ action: 'enable', id: 'missing-id', enabled: 'yes' }, 400],
    [{ action: 'enable', id: 'missing-id', enabled: true }, 404],
    [{ action: 'set-active', id: '' }, 400],
    [{ action: 'reorder', orderedIds: [123] }, 400],
    [{ action: 'bogus' }, 400],
  ] as const) {
    const r = await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', badBody as Record<string, unknown>))
    assert.equal(r.status(), expectedStatus, `expected ${expectedStatus} for ${JSON.stringify(badBody)}, got ${r.status()}`)
  }

  // Add keys with proxy + baseUrl containing credentials, then update preserving masked URLs
  const added1 = await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', {
    action: 'add',
    alias: 'ProxyKey',
    apiKey: 'AIzaSecretMaskTest1111',
    baseUrl: 'https://user:secret@relay.example.com/v1',
    proxyUrl: 'http://proxyuser:proxypass@127.0.0.1:8080',
  }))
  assert.equal(added1.status(), 200)
  const k1View = (added1.json() as { geminiKeyPool: { keys: Array<{ id: string; baseUrl?: string; proxyUrl?: string }> } }).geminiKeyPool.keys[0]!
  assert.ok(!k1View.proxyUrl?.includes('proxypass'))
  assert.ok(!k1View.baseUrl?.includes('secret'))

  // Updating alias while echoing masked baseUrl/proxyUrl preserves original raw URLs on disk
  const updMasked = await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', {
    action: 'update',
    id: k1View.id,
    alias: 'RenamedKey',
    baseUrl: k1View.baseUrl,
    proxyUrl: k1View.proxyUrl,
  }))
  assert.equal(updMasked.status(), 200)
  const stored = geminiKeys.getKey(k1View.id)!
  assert.equal(stored.alias, 'RenamedKey')
  assert.equal(stored.proxyUrl, 'http://proxyuser:proxypass@127.0.0.1:8080')
  assert.equal(stored.baseUrl, 'https://user:secret@relay.example.com/v1')

  // enable=false blocks set-active; clear-cooldown & reorder sync credentialOrder
  const added2 = await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', {
    action: 'add',
    alias: 'Key2',
    apiKey: 'AIzaSecretSecond2222',
  }))
  const k2Id = (added2.json() as { geminiKeyPool: { keys: Array<{ id: string; alias: string }> } }).geminiKeyPool.keys.find((k) => k.alias === 'Key2')!.id
  assert.equal((await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { action: 'enable', id: k2Id, enabled: false }))).status(), 200)
  assert.equal((await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { action: 'set-active', id: k2Id }))).status(), 400)
  assert.equal((await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { action: 'enable', id: k2Id, enabled: true }))).status(), 200)
  assert.equal((await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { action: 'clear-cooldown', id: k2Id }))).status(), 200)
  assert.equal((await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { action: 'clear-cooldown' }))).status(), 200)

  const reordered = await s.call('/plugins/agy-link/config/gemini-key', fakeReq('POST', '/', { action: 'reorder', orderedIds: [k2Id, k1View.id] }))
  assert.equal(reordered.status(), 200)
  assert.deepEqual(cfg.credentialOrder, ['acc-1', `gemini_key:${k2Id}`, GEMINI_KEY_ACCOUNT_ID])
})
