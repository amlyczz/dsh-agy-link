import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../../src/common/config.ts'
import {
  AGY_GATEWAY_ENV_KEYS,
  isGatewayCompatibleModel,
  resolveGatewayConfig,
  stripGatewayEnv,
} from '../../src/common/gateway.ts'
import { redactSecretsInText } from '../../src/common/proxy-validate.ts'
import { defaultPoolData, LLM_GATEWAY_ACCOUNT_ID, type ManagedAccount } from '../../src/common/pool-types.ts'
import {
  defaultConfig,
  Err,
  isAgyFailureBanner,
  looksLikeGatewayAuthError,
  looksLikeHardRateLimit,
  routingPoolSharesSingleEgress,
} from '../../src/common/types.ts'
import { resolveWaterfallRoute } from '../../src/domain/accounts/waterfall.ts'
import { defaultGatewayState } from '../../src/domain/gateway/selection.ts'
import { LlmGatewayManager, gatewaySecretPath } from '../../src/host/gateway-store.ts'
import { runAgyOnce } from '../../src/host/oneshot.ts'
import { SessionStore } from '../../src/host/sessions.ts'
import { selectSessionAccount, stickyAccount } from '../../src/provider/account-selection.ts'
import { classifyFailure } from '../../src/provider/failure.ts'
import { finalizeAttempt } from '../../src/provider/finalize.ts'
import { countRoutingSlots, providerRetryPolicyFor } from '../../src/provider/retry-policy.ts'
import { buildAgyEnv, buildAgyEnvWithProxy, setGatewayCredentialsReader } from '../../src/runtime/net/account-env.ts'
import { resolveConsoleHealth } from '../../src/client/health.ts'
import { fakeReq, setup } from '../transport/http-contract-helpers.ts'

function mkTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeOAuthAccount(id: string, overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id,
    alias: id,
    email: `${id}@example.com`,
    dir: `/tmp/${id}`,
    enabled: true,
    systemHome: id === 'acc_primary',
    quotas: {},
    cooldowns: {},
    createdAt: 1,
    ...overrides,
  }
}

test('resolveConfig keeps authMode=google_pool when AGY_LLM_GATEWAY_URL is exported unless explicitly opted in', () => {
  const plain = resolveConfig({}, {}, {})
  assert.equal(plain.authMode, 'google_pool')

  // Exporting AGY_LLM_GATEWAY_URL alone must NEVER silently rewrite authMode.
  const exportedOnly = resolveConfig({}, { AGY_LLM_GATEWAY_URL: 'https://llm-gateway.example.com' }, {})
  assert.equal(exportedOnly.authMode, 'google_pool')

  // Explicit override / env opt-in activates gateway_fallback or llm_gateway.
  const explicitFallback = resolveConfig({}, { AGY_LLM_GATEWAY_URL: 'https://llm-gateway.example.com' }, { authMode: 'gateway_fallback' })
  assert.equal(explicitFallback.authMode, 'gateway_fallback')

  const explicitGwOnly = resolveConfig({}, {
    AGY_LLM_GATEWAY_URL: 'https://llm-gateway.example.com',
    DSH_AGY_AUTH_MODE: 'llm_gateway',
  }, {})
  assert.equal(explicitGwOnly.authMode, 'llm_gateway')
})

test('buildAgyEnv cleanly isolates gateway env vs Google OAuth env (and preserves standalone CLOUD_CODE_URL)', () => {
  const shellEnv: NodeJS.ProcessEnv = {
    AGY_LLM_GATEWAY_URL: 'https://llm-gateway.corp.example.com',
    CLOUD_CODE_URL: 'https://llm-gateway.corp.example.com/',
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai',
    AGY_LLM_GATEWAY_API_KEY: 'sk-secret-gw-token-1234',
    AGY_LLM_GATEWAY_MODELS: 'gemini-4-neon,claude-opus-5-5',
    AGY_LLM_GATEWAY_HEADERS: 'X-Custom: abc',
    GEMINI_API_KEY: 'test-gemini-key-should-be-stripped',
  }
  const cfg = { ...defaultConfig(), authMode: 'gateway_fallback' as const, proxyUrl: 'http://127.0.0.1:7890' }

  // 1. Gateway attempt keeps all AGY_LLM_GATEWAY_* vars, strips GEMINI_API_KEY, and does NOT force Google proxyUrl.
  const gwEnv = buildAgyEnv({
    account: { id: LLM_GATEWAY_ACCOUNT_ID, dir: '/tmp/gw-home' },
    cfg,
    base: shellEnv,
  })
  assert.equal(gwEnv.AGY_LLM_GATEWAY_URL, 'https://llm-gateway.corp.example.com')
  assert.equal(gwEnv.AGY_LLM_GATEWAY_API_KEY, 'sk-secret-gw-token-1234')
  assert.equal(gwEnv.AGY_LLM_GATEWAY_WIRE_PROTOCOL, 'openai')
  assert.equal(gwEnv.AGY_LLM_GATEWAY_MODELS, 'gemini-4-neon,claude-opus-5-5')
  assert.equal(gwEnv.AGY_LLM_GATEWAY_HEADERS, 'X-Custom: abc')
  assert.equal(gwEnv.GEMINI_API_KEY, undefined)
  assert.equal(gwEnv.HTTPS_PROXY, undefined)

  // 2. Google OAuth attempt strips all AGY_LLM_GATEWAY_* AND matching CLOUD_CODE_URL, while keeping Google proxyUrl.
  const oauthEnv = buildAgyEnv({
    account: { id: 'acc_primary' },
    cfg,
    base: shellEnv,
  })
  for (const key of AGY_GATEWAY_ENV_KEYS) {
    assert.equal(oauthEnv[key], undefined, `Google OAuth env must not inherit ${key}`)
  }
  assert.equal(oauthEnv.CLOUD_CODE_URL, undefined)
  assert.equal(oauthEnv.HTTPS_PROXY, 'http://127.0.0.1:7890')

  // 3. Standalone CLOUD_CODE_URL (issue #265) without matching gateway URL is preserved.
  const standaloneCc = buildAgyEnvWithProxy({
    base: { CLOUD_CODE_URL: 'https://bili.example.com/bili' },
    cloudCodeUrl: '',
  })
  assert.equal(standaloneCc.CLOUD_CODE_URL, 'https://bili.example.com/bili')

  // 4. stripGatewayEnv preserves non-matching CLOUD_CODE_URL even when gateway URL differs.
  const diffCc = stripGatewayEnv({
    AGY_LLM_GATEWAY_URL: 'https://gw.corp.local',
    CLOUD_CODE_URL: 'https://custom-cloudcode.example.com',
  })
  assert.equal(diffCc.AGY_LLM_GATEWAY_URL, undefined)
  assert.equal(diffCc.CLOUD_CODE_URL, 'https://custom-cloudcode.example.com')
})

test('waterfall routing: llm_gateway only, gateway_fallback priority, auto-fallback on quota/model/auth, and recovery', () => {
  const now = 1_700_000_000_000
  const oauthAcc = makeOAuthAccount('acc_google')
  const deadOAuth = makeOAuthAccount('acc_dead', { authRequired: true, enabled: false })
  const gwCfg = resolveGatewayConfig({}, '', {
    AGY_LLM_GATEWAY_URL: 'https://gw.corp.local',
    AGY_LLM_GATEWAY_API_KEY: 'sk-gw-1234567890',
    AGY_LLM_GATEWAY_MODELS: 'gemini-4-neon,gemini-4-neon-high,claude-opus-5-5',
  })

  // 1. llm_gateway works even when all Google OAuth accounts are dead/disabled.
  const gwOnly = resolveWaterfallRoute({
    cfg: { ...defaultConfig(), authMode: 'llm_gateway' },
    poolData: { ...defaultPoolData(), accounts: [deadOAuth] },
    gatewayState: defaultGatewayState(),
    gatewayConfig: gwCfg,
    family: 'google',
    model: 'gemini-4-neon',
    now,
  })
  assert.equal(gwOnly.kind, 'selected')
  assert.equal(gwOnly.tier, 'llm_gateway')
  assert.equal(gwOnly.fallback, false)

  // 2. gateway_fallback prefers gateway when healthy even if Google OAuth is also healthy.
  const hybridPref = resolveWaterfallRoute({
    cfg: { ...defaultConfig(), authMode: 'gateway_fallback' },
    poolData: { ...defaultPoolData(), accounts: [oauthAcc] },
    gatewayState: defaultGatewayState(),
    gatewayConfig: gwCfg,
    family: 'google',
    model: 'gemini-4-neon',
    now,
  })
  assert.equal(hybridPref.kind, 'selected')
  assert.equal(hybridPref.tier, 'llm_gateway')
  assert.equal(hybridPref.fallback, false)

  // 3. When gateway is cooling down (quota exhausted), automatically falls back to Google OAuth!
  const hybridCooling = resolveWaterfallRoute({
    cfg: { ...defaultConfig(), authMode: 'gateway_fallback' },
    poolData: { ...defaultPoolData(), accounts: [oauthAcc] },
    gatewayState: { ...defaultGatewayState(), cooldownUntil: now + 120_000, cooldownReason: '429 rpm cap reached' },
    gatewayConfig: gwCfg,
    family: 'google',
    model: 'gemini-4-neon',
    now,
  })
  assert.equal(hybridCooling.kind, 'selected')
  assert.equal(hybridCooling.tier, 'pool_free')
  assert.equal(hybridCooling.account.id, 'acc_google')
  assert.equal(hybridCooling.fallback, true)

  // 4. When requested model is NOT in AGY_LLM_GATEWAY_MODELS, seamlessly routes to Google OAuth!
  assert.equal(isGatewayCompatibleModel('gemini-4-argon', gwCfg.models), false)
  assert.equal(isGatewayCompatibleModel('gemini-4-neon', gwCfg.models), true)
  const hybridModelFallback = resolveWaterfallRoute({
    cfg: { ...defaultConfig(), authMode: 'gateway_fallback' },
    poolData: { ...defaultPoolData(), accounts: [oauthAcc] },
    gatewayState: defaultGatewayState(),
    gatewayConfig: gwCfg,
    family: 'google',
    model: 'gemini-4-argon',
    now,
  })
  assert.equal(hybridModelFallback.kind, 'selected')
  assert.equal(hybridModelFallback.tier, 'pool_free')
  assert.equal(hybridModelFallback.fallback, true)

  // 5. Once gateway cooldown expires, automatically recovers back to llm_gateway!
  const hybridRecovered = resolveWaterfallRoute({
    cfg: { ...defaultConfig(), authMode: 'gateway_fallback' },
    poolData: { ...defaultPoolData(), accounts: [oauthAcc] },
    gatewayState: { ...defaultGatewayState(), cooldownUntil: now - 1_000 },
    gatewayConfig: gwCfg,
    family: 'google',
    model: 'gemini-4-neon',
    now,
  })
  assert.equal(hybridRecovered.kind, 'selected')
  assert.equal(hybridRecovered.tier, 'llm_gateway')
  assert.equal(hybridRecovered.fallback, false)
})

test('gateway 429 / quota / auth failure classification & finalizeAttempt failover to Google OAuth', async (t) => {
  const dir = mkTempDir('agy-gw-failover-')
  t.after(() => {
    setGatewayCredentialsReader(null)
    rmSync(dir, { recursive: true, force: true })
  })

  // Real-world New-API / OpenAI gateway errors are classified accurately.
  const rpmErr = "request failed (code 429): Error code: 429 - {'error': {'message': 'antigravity channel concurrency/rpm cap reached', 'type': 'new_api_error'}}"
  assert.equal(looksLikeHardRateLimit(rpmErr), true)
  assert.equal(looksLikeHardRateLimit('insufficient_user_quota: 余额不足'), true)
  assert.equal(looksLikeGatewayAuthError('Missing Authorization header. Please provide your API key.'), true)

  const gwMgr = new LlmGatewayManager(dir)
  const cfg = { ...defaultConfig(), authMode: 'gateway_fallback' as const, gatewayUrl: 'https://gw.corp.local' }
  const oauthAcc = makeOAuthAccount('acc_google')
  const fakePool = {
    getAccounts: () => [oauthAcc],
    getAccount: (id: string) => (id === oauthAcc.id ? oauthAcc : undefined),
    getPoolData: () => ({ version: 1 as const, accounts: [oauthAcc], activeAccountIds: {} }),
    selectAccount: () => oauthAcc,
    findAccount: () => oauthAcc,
    isAccountEligible: () => true,
    markAccountActive: () => undefined,
    setActiveAccount: () => undefined,
    markAuthRequired: () => { throw new Error('Google OAuth account must NOT be marked authRequired on gateway failure') },
  }
  const store = new SessionStore(join(dir, 'sessions.json'))

  // Retry policy sees 2 slots (gateway + Google OAuth) and allows Err.AUTH failover.
  assert.equal(countRoutingSlots(fakePool as never, undefined, cfg, gwMgr), 2)
  const retryPolicy = providerRetryPolicyFor(fakePool as never, undefined, cfg, gwMgr)
  assert.ok(retryPolicy.retryableCodes.includes(Err.RATE_LIMIT))
  assert.ok(retryPolicy.retryableCodes.includes(Err.AUTH))
  assert.equal(routingPoolSharesSingleEgress({
    authMode: 'gateway_fallback',
    accounts: [oauthAcc],
    gateway: { enabled: true, url: cfg.gatewayUrl },
  }), false)

  // Turn 1 selects gateway.
  const sel1 = await selectSessionAccount({
    deps: { pool: fakePool as never, gateway: gwMgr, store, getConfig: () => cfg },
    cfg,
    model: 'gemini-4-neon',
    isAux: false,
    sessionKey: 'sess-1',
  })
  assert.equal(sel1.routeTier, 'llm_gateway')
  assert.equal(sel1.account?.id, LLM_GATEWAY_ACCOUNT_ID)

  // Simulate gateway 429 quota exhaustion -> finalizeAttempt cools down gateway (never touches OAuth pool).
  const failure = classifyFailure({
    cfg,
    outcome: { aborted: false, capped: false, timedOut: false, code: 1, stderrTail: rpmErr },
    parser: { stats: { sawAuthFailure: false, lastResultError: rpmErr, garbage: 0 } },
    sawAuthFailure: false,
    consumable: false,
    transportFailure: false,
    keyringJitter: false,
    rawErrText: rpmErr,
    isRateLimit: true,
    silentTimeout: false,
  })
  assert.equal(failure?.code, Err.RATE_LIMIT)

  await finalizeAttempt({
    rec: { length: 0, eventAt: () => undefined, getResultEvent: () => null, toolErrors: () => [], speedStats: () => ({ lastTps: null, avgTps: null, outputTokens: 0, measuredSteps: 0, generatingMs: 0 }) } as never,
    outcome: { aborted: false, capped: false, timedOut: false, code: 1, stdout: '', stderrTail: rpmErr, durationMs: 500, signal: null },
    failure,
    store,
    pool: fakePool as never,
    gateway: gwMgr,
    account: sel1.account,
    family: 'google',
    routeTier: 'llm_gateway',
    persistBinding: true,
    sessionAccountKey: 'sess-1:llm_gateway',
    conversationId: null,
    messages: [],
    model: 'gemini-4-neon',
    activeModel: 'gemini-4-neon',
    superseded: false,
    newlySentImageIds: [],
    rawErrText: rpmErr,
    runLogText: '',
    silentTimeout: false,
    sessionKey: 'sess-1',
    clearNetworkStreak: () => undefined,
    dropFailoverBudget: () => undefined,
    clearRateLimitFailover: () => undefined,
    sharesSingleEgress: () => false,
  })

  assert.ok((gwMgr.getState().cooldownUntil ?? 0) > Date.now())

  // Turn 1 retry immediately selects Google OAuth!
  const sel2 = await selectSessionAccount({
    deps: { pool: fakePool as never, gateway: gwMgr, store, getConfig: () => cfg },
    cfg,
    model: 'gemini-4-neon',
    isAux: false,
    sessionKey: 'sess-1',
  })
  assert.equal(sel2.routeTier, 'pool_free')
  assert.equal(sel2.account?.id, 'acc_google')
  assert.equal(sel2.routeFallback, true)
})

test('POST /plugins/agy-link/config/gateway persists secret 0600, masks responses, and updates health', async (t) => {
  const dir = mkTempDir('agy-gw-route-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const gwMgr = new LlmGatewayManager(dir)
  const overrides: Record<string, unknown> = {}
  const cfgObj = { ...defaultConfig() }
  const s = setup({
    gateway: gwMgr,
    getConfig: () => ({ ...cfgObj, ...(overrides as Partial<typeof cfgObj>) }),
    setOverride: (k: string, v: unknown) => { overrides[k] = v },
  })
  const services = s.services

  const secretKey = 'sk-gateway-supersecret9876543210'
  const saved = await s.call('/plugins/agy-link/config/gateway', fakeReq('POST', '/', {
    action: 'save',
    url: 'https://user:pass@gw.corp.local/v1',
    apiKey: secretKey,
    wireProtocol: 'openai',
    models: 'gemini-4-neon,claude-opus-5-5',
    authMode: 'gateway_fallback',
  }))
  assert.equal(saved.status(), 200)
  assert.equal(saved.text().includes(secretKey), false, 'raw gateway API key must never echo')
  assert.equal(saved.text().includes('user:pass'), false, 'URL credentials must be masked')
  assert.equal(existsSync(gatewaySecretPath(dir)), true)
  if (process.platform !== 'win32') {
    assert.equal(statSync(gatewaySecretPath(dir)).mode & 0o777, 0o600)
  }

  const body = saved.json() as { ok: boolean; authMode: string; llmGateway: { configured: boolean; maskedApiKey: string; wireProtocol: string } }
  assert.equal(body.ok, true)
  assert.equal(body.authMode, 'gateway_fallback')
  assert.equal(body.llmGateway.configured, true)
  assert.equal(body.llmGateway.maskedApiKey, 'sk-g…3210')
  assert.equal(body.llmGateway.wireProtocol, 'openai')

  // Secret redaction in logs covers AGY_LLM_GATEWAY_API_KEY and AGY_LLM_GATEWAY_HEADERS.
  const redacted = redactSecretsInText(`AGY_LLM_GATEWAY_API_KEY=${secretKey} AGY_LLM_GATEWAY_HEADERS=Authorization:Bearer`)
  assert.equal(redacted.includes(secretKey), false)
  assert.ok(redacted.includes('AGY_LLM_GATEWAY_API_KEY=<redacted>'))

  // Health reports ready in llm_gateway mode with 0 OAuth accounts.
  const health = resolveConsoleHealth({
    authMode: 'llm_gateway',
    llmGateway: gwMgr.getPublicView(services.getConfig()),
    pool: { ...defaultPoolData(), accounts: [] },
  })
  assert.equal(health.state, 'ready')
  assert.equal(health.isReady, true)

  // Cooldown clear route works cleanly.
  gwMgr.recordFailure('429 limit reached')
  assert.ok((gwMgr.getState().cooldownUntil ?? 0) > Date.now())
  const cleared = await s.call('/plugins/agy-link/config/gateway', fakeReq('POST', '/', { action: 'clear-cooldown' }))
  assert.equal(cleared.status(), 200)
  assert.equal(gwMgr.getState().cooldownUntil, undefined)
})

test('runAgyOnce end-to-end: gateway_fallback tries gateway first, fails over on 429 to Google OAuth with gateway env stripped', async (t) => {
  const dir = mkTempDir('agy-gw-oneshot-')
  const savedEnv = {
    AGY_LLM_GATEWAY_URL: process.env.AGY_LLM_GATEWAY_URL,
    AGY_LLM_GATEWAY_API_KEY: process.env.AGY_LLM_GATEWAY_API_KEY,
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: process.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL,
    CLOUD_CODE_URL: process.env.CLOUD_CODE_URL,
  }
  t.after(() => {
    setGatewayCredentialsReader(null)
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(dir, { recursive: true, force: true })
  })

  // Fake agy CLI script: when AGY_LLM_GATEWAY_URL is present -> emit gateway 429 quota error;
  // when stripped (Google OAuth fallback) -> assert CLOUD_CODE_URL is also stripped and succeed!
  const fakeAgy = join(dir, 'fake-agy.mjs')
  writeFileSync(fakeAgy, `#!/usr/bin/env node
const gwUrl = process.env.AGY_LLM_GATEWAY_URL || ''
const ccUrl = process.env.CLOUD_CODE_URL || ''
if (gwUrl) {
  console.log(JSON.stringify({
    type: 'result',
    conversation_id: 'cid-gw-1',
    ok: false,
    error: "request failed (code 429): Error code: 429 - {'error': {'message': 'insufficient_user_quota'}}",
    response: '',
  }))
  process.exit(1)
}
if (ccUrl === 'https://llm-gateway.corp.local') {
  console.error('LEAKED_CLOUD_CODE_URL')
  process.exit(2)
}
console.log(JSON.stringify({
  type: 'result',
  conversation_id: 'cid-google-1',
  ok: true,
  response: 'GOOGLE_FALLBACK_OK',
}))
`, 'utf8')
  chmodSync(fakeAgy, 0o755)

  process.env.AGY_LLM_GATEWAY_URL = 'https://llm-gateway.corp.local'
  process.env.AGY_LLM_GATEWAY_API_KEY = 'sk-test-key-123456'
  process.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = 'openai'
  process.env.CLOUD_CODE_URL = 'https://llm-gateway.corp.local'

  const gwMgr = new LlmGatewayManager(dir)
  setGatewayCredentialsReader((cfgArg, baseEnv) => gwMgr.resolveConfig(cfgArg ?? {}, baseEnv))
  const oauthAcc = makeOAuthAccount('acc_google', { dir: join(dir, 'google-home'), systemHome: false })
  const cfg = { ...defaultConfig(), authMode: 'gateway_fallback' as const }
  let oauthSucceeded = false
  const fakePool = {
    dir,
    getAccounts: () => [oauthAcc],
    getAccount: (id: string) => (id === oauthAcc.id ? oauthAcc : undefined),
    getPoolData: () => ({ version: 1 as const, accounts: [oauthAcc], activeAccountIds: {} }),
    selectAccount: () => oauthAcc,
    findAccount: () => oauthAcc,
    isAccountEligible: () => true,
    recordSuccess: () => { oauthSucceeded = true },
    recordFailure: () => undefined,
    advanceAccount: () => undefined,
    markAuthRequired: () => { throw new Error('OAuth account must not be marked authRequired') },
    noteAuthFailure: () => undefined,
  }

  const res = await runAgyOnce({
    cfg: () => cfg,
    bin: () => fakeAgy,
    pool: () => fakePool as never,
    gateway: () => gwMgr,
  }, { prompt: 'hello', model: 'gemini-4-neon', cwd: dir })

  assert.equal(res.ok, true, res.error)
  assert.equal(res.text, 'GOOGLE_FALLBACK_OK')
  assert.equal(res.accountId, 'acc_google')
  assert.equal(oauthSucceeded, true)
  assert.ok((gwMgr.getState().cooldownUntil ?? 0) > Date.now(), 'gateway must enter cooldown after 429')
})

test('regressions: stickyAccount preserves llm_gateway bindings and invalid API key banner triggers AUTH failover', (t) => {
  const dir = mkTempDir('agy-gw-reg-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionStore(join(dir, 'sessions.json'))
  store.set('sess-gw:llm_gateway', { conversationId: 'conv-gw', lastMessageCount: 2, updatedAt: Date.now(), model: 'gemini-4-neon' })
  const oauthAcc = makeOAuthAccount('acc_primary')
  const fakePool = {
    getPoolData: () => ({ ...defaultPoolData(), accounts: [oauthAcc] }),
    getAccount: (id: string) => (id === oauthAcc.id ? oauthAcc : undefined),
    getAccounts: () => [oauthAcc],
  }
  // Calling stickyAccount must NOT delete the virtual llm_gateway binding!
  stickyAccount({ pool: fakePool as never, store }, 'google', 'sess-gw', 'gemini-4-neon')
  assert.equal(store.get('sess-gw:llm_gateway')?.conversationId, 'conv-gw')

  // agy's standalone `⚠ Invalid or inactive API key.` banner must be detected and classified as AUTH on gateway tier.
  const banner = '⚠ Invalid or inactive API key.'
  assert.equal(isAgyFailureBanner(banner), true)
  assert.equal(looksLikeGatewayAuthError(banner), true)
  const errText = `ACP prompt ended with upstream error banner: ${banner}`
  const classified = classifyFailure({
    cfg: { ...defaultConfig(), authMode: 'gateway_fallback' as const },
    outcome: { aborted: false, capped: false, timedOut: false, code: 1, stderrTail: errText },
    parser: { stats: { sawAuthFailure: false, lastResultError: errText, garbage: 0 } },
    sawAuthFailure: false,
    consumable: false,
    transportFailure: false,
    keyringJitter: false,
    rawErrText: errText,
    isRateLimit: false,
    silentTimeout: false,
    routeTier: 'llm_gateway',
  })
  assert.equal(classified?.code, Err.AUTH)
})
