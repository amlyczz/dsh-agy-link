import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { Err, defaultConfig } from '../../src/common/types.ts'
import { GEMINI_KEY_ACCOUNT_ID, isGeminiKeyAccountId } from '../../src/common/pool-types.ts'
import {
  clearGeminiApiKey,
  ensureGeminiKeyHome,
  geminiKeyHomeDir,
  hasGeminiApiKey,
  maskGeminiApiKey,
  readGeminiApiKey,
  writeGeminiApiKey,
} from '../../src/host/gemini-key-store.ts'
import { buildAgyEnv, setGeminiApiKeyReader } from '../../src/runtime/net/account-env.ts'
import { selectSessionAccount } from '../../src/provider/account-selection.ts'

test('gemini-key-store persists 0600 key, masks secrets, and sets modelProvider=gemini in isolated home', (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'agy-gkey-store-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = tmpHome
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(tmpHome, { recursive: true, force: true })
  })

  assert.equal(hasGeminiApiKey(), false)
  assert.equal(readGeminiApiKey(), '')
  assert.equal(maskGeminiApiKey(''), '')

  const rawSecret = 'AIzaSyTestSecretKey1234567890'
  writeGeminiApiKey(rawSecret)
  assert.equal(hasGeminiApiKey(), true)
  assert.equal(readGeminiApiKey(), rawSecret)
  const masked = maskGeminiApiKey(rawSecret)
  assert.equal(masked.includes('TestSecret'), false)
  assert.ok(masked.startsWith('AIza') && masked.endsWith('7890'))

  const home = ensureGeminiKeyHome()
  assert.equal(home, geminiKeyHomeDir())
  const settingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json')
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
  writeFileSync(settingsFile, JSON.stringify({ modelProvider: 'other', customFlag: 42 }), 'utf8')
  ensureGeminiKeyHome()
  const settingsDoc = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>
  assert.equal(settingsDoc.modelProvider, 'gemini')
  assert.equal(settingsDoc.customFlag, 42)

  clearGeminiApiKey()
  assert.equal(hasGeminiApiKey(), false)
  assert.equal(existsSync(settingsFile), true)
})

test('buildAgyEnv injects GEMINI_API_KEY, GOOGLE_GEMINI_BASE_URL, and AGY_CLI_AUTO_COMPACT_OVERRIDE cleanly', (t) => {
  setGeminiApiKeyReader(() => 'AIzaEnvSecretKey999')
  t.after(() => setGeminiApiKeyReader(null))

  const baseCfg = {
    ...defaultConfig(),
    authMode: 'google_pool' as const,
    geminiBaseUrl: 'https://relay.example.com',
    autoCompactOverride: '80%',
  }
  const poolEnv = buildAgyEnv({ cfg: baseCfg, base: {} })
  assert.equal(poolEnv.GEMINI_API_KEY, undefined)
  assert.equal(poolEnv.GOOGLE_GEMINI_BASE_URL, undefined)
  assert.equal(poolEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE, '80%')

  const keyCfg = { ...baseCfg, authMode: 'gemini_api_key' as const }
  const keyEnv = buildAgyEnv({ cfg: keyCfg, base: {} })
  assert.equal(keyEnv.GEMINI_API_KEY, 'AIzaEnvSecretKey999')
  assert.equal(keyEnv.GOOGLE_GEMINI_BASE_URL, 'https://relay.example.com')
  assert.equal(keyEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE, '80%')

  const noBaseEnv = buildAgyEnv({ cfg: { ...keyCfg, geminiBaseUrl: '   ' }, base: {} })
  assert.equal(noBaseEnv.GEMINI_API_KEY, 'AIzaEnvSecretKey999')
  assert.equal(noBaseEnv.GOOGLE_GEMINI_BASE_URL, undefined)
})

test('selectSessionAccount routes gemini_api_key mode directly and rejects missing key with Err.AUTH', async (t) => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'agy-gkey-select-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = tmpHome
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(tmpHome, { recursive: true, force: true })
  })

  const store = {
    all: () => ({}),
    get: () => undefined,
    set: () => undefined,
    delete: () => undefined,
    clear: () => undefined,
  } as never

  const cfg = { ...defaultConfig(), authMode: 'gemini_api_key' as const, defaultModel: 'gemini-3-flash' }
  await assert.rejects(
    () => selectSessionAccount({ deps: { store }, cfg, model: 'gemini-3-flash', isAux: false, sessionKey: 's1' }),
    (err: unknown) => err instanceof LlmError && err.code === Err.AUTH,
  )

  writeGeminiApiKey('AIzaSelectModeSecret0001')
  const picked = await selectSessionAccount({ deps: { store }, cfg, model: 'gemini-3-flash', isAux: false, sessionKey: 's1' })
  assert.ok(picked.account)
  assert.equal(picked.account.id, GEMINI_KEY_ACCOUNT_ID)
  assert.equal(isGeminiKeyAccountId(picked.account.id), true)
})
