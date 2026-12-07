import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig } from '../../src/common/types.ts'
import { GEMINI_KEY_ACCOUNT_ID, geminiKeyAccountId } from '../../src/common/pool-types.ts'
import { GeminiKeyPoolManager, geminiKeyPoolPath } from '../../src/host/gemini-key-pool.ts'
import { readGeminiApiKey, writeGeminiApiKey } from '../../src/host/gemini-key-store.ts'
import { buildAgyEnv, setGeminiKeyCredentialsReader } from '../../src/runtime/net/account-env.ts'

test('GeminiKeyPoolManager handles CRUD, legacy migration, masking, backoff, and callbacks', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-gkey-pool-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Legacy single-key migration
  const legacySecret = 'AIzaSyLegacySecretKey00001111'
  writeGeminiApiKey(legacySecret, dir)

  const changedKeys: string[] = []
  const removedKeys: string[] = []
  let changeCount = 0
  const mgr = new GeminiKeyPoolManager(dir)
  mgr.onChange = () => { changeCount += 1 }
  mgr.onKeyChanged = (id) => changedKeys.push(id)
  mgr.onKeyRemoved = (id) => removedKeys.push(id)

  const initial = mgr.getPublicView()
  assert.equal(initial.keys.length, 1)
  assert.equal(initial.keys[0]?.id, GEMINI_KEY_ACCOUNT_ID)
  assert.equal(JSON.stringify(initial).includes(legacySecret), false, 'public view must never expose raw key')

  // Add second key with custom baseUrl & proxyUrl
  const secret2 = 'AIzaSySecondBackupKey99998888'
  const k2 = mgr.addKey({
    alias: 'Relay Key 2',
    apiKey: secret2,
    baseUrl: 'https://relay2.example.com',
    proxyUrl: 'http://127.0.0.1:7890',
  })
  assert.ok(k2.id !== GEMINI_KEY_ACCOUNT_ID)
  assert.equal(existsSync(geminiKeyPoolPath(dir)), true)
  if (process.platform !== 'win32') {
    const mode = statSync(geminiKeyPoolPath(dir)).mode & 0o777
    assert.equal(mode, 0o600)
  }

  // Verify JSON dump on disk persisted both keys while public view masks both
  const pub2 = mgr.getPublicView()
  assert.equal(pub2.keys.length, 2)
  assert.equal(JSON.stringify(pub2).includes(secret2), false)
  assert.equal(mgr.resolveCredentials(geminiKeyAccountId(k2.id))?.baseUrl, 'https://relay2.example.com')

  // Exponential backoff + auto-advance past failed active key + concurrent pin guard
  const nextAfterFail = mgr.recordFailure(GEMINI_KEY_ACCOUNT_ID, 'RESOURCE_EXHAUSTED')
  assert.equal(nextAfterFail, k2.id)
  assert.equal(mgr.getPool().activeKeyId, k2.id)

  // Concurrent manual-pin guard: while running k2, user manually clears/activates k1, then k2 fails -> sticks on eligible k1
  mgr.clearCooldown(GEMINI_KEY_ACCOUNT_ID)
  assert.equal(mgr.setActiveKey(GEMINI_KEY_ACCOUNT_ID), true)
  const k1Raw = mgr.getKey(GEMINI_KEY_ACCOUNT_ID)
  assert.ok(k1Raw && !k1Raw.cooldownUntil)
  mgr.markAuthInvalid(k2.id, 'API_KEY_INVALID')
  assert.equal(mgr.getPool().activeKeyId, GEMINI_KEY_ACCOUNT_ID)

  // Clear cooldown restores invalid key & update/reorder/remove trigger hooks
  mgr.clearCooldown(k2.id)
  assert.equal(mgr.getKey(k2.id)?.authInvalid, undefined)
  assert.equal(mgr.reorderKeys([k2.id, GEMINI_KEY_ACCOUNT_ID]), true)
  assert.equal(mgr.getPublicView().keys[0]?.id, k2.id)

  mgr.updateKey(k2.id, { baseUrl: 'https://relay2b.example.com' })
  assert.ok(changedKeys.includes(geminiKeyAccountId(k2.id)))
  mgr.removeKey(k2.id)
  assert.ok(removedKeys.includes(geminiKeyAccountId(k2.id)))
  assert.ok(changeCount >= 4)

  // Clearing all removes legacy .secret too
  mgr.clearAllKeys()
  assert.equal(readGeminiApiKey(dir), '')
  const rawDisk = JSON.parse(readFileSync(geminiKeyPoolPath(dir), 'utf8')) as { keys: unknown[] }
  assert.equal(rawDisk.keys.length, 0)
})

test('buildAgyEnv enforces strict key isolation: strips key vars from OAuth runs even in pool_fallback', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-gkey-env-'))
  const mgr = new GeminiKeyPoolManager(dir)
  setGeminiKeyCredentialsReader((accountId) => mgr.resolveCredentials(accountId))
  t.after(() => {
    setGeminiKeyCredentialsReader(null)
    rmSync(dir, { recursive: true, force: true })
  })

  const key = mgr.addKey({
    alias: 'Key A',
    apiKey: 'AIzaSyKeyA000111222',
    baseUrl: 'https://key-a.example.com',
  })

  const cfg = { ...defaultConfig(), authMode: 'pool_fallback' as const, geminiBaseUrl: 'https://global-fallback.example.com' }
  const oauthAccount = { id: 'acc-oauth', dir: join(dir, 'oauth-home'), alias: 'OAuth', enabled: true, createdAt: 1, quotas: {}, cooldowns: {} }

  const oauthEnv = buildAgyEnv({
    account: oauthAccount,
    cfg,
    base: { GEMINI_API_KEY: 'ambient-leak', GOOGLE_API_KEY: 'ambient-leak', GOOGLE_GEMINI_BASE_URL: 'https://leak.example.com' },
  })
  assert.equal(oauthEnv.GEMINI_API_KEY, undefined)
  assert.equal(oauthEnv.GOOGLE_API_KEY, undefined)
  assert.equal(oauthEnv.GOOGLE_GEMINI_BASE_URL, undefined)

  const keyAcc = mgr.buildAccountForKey(key)
  const keyEnv = buildAgyEnv({ account: keyAcc, cfg, base: {} })
  assert.equal(keyEnv.GEMINI_API_KEY, 'AIzaSyKeyA000111222')
  assert.equal(keyEnv.GOOGLE_GEMINI_BASE_URL, 'https://key-a.example.com')
})
