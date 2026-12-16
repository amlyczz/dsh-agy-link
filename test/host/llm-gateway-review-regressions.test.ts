// Review-driven regression coverage for LLM Gateway endpoint secret isolation,
// CLOUD_CODE_URL stripping across env/panel/AuthHelper/GeminiKey, bounded TTLs,
// generic /config masking, credentialOrder preservation, and session-view accuracy.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveUnifiedCredentialOrder } from '../../src/common/credential-order.ts'
import { resolveGatewayConfig, stripGatewayEnv } from '../../src/common/gateway.ts'
import { GEMINI_KEY_ACCOUNT_ID, LLM_GATEWAY_ACCOUNT_ID } from '../../src/common/pool-types.ts'
import { defaultConfig, Err, looksLikeGatewayAuthError } from '../../src/common/types.ts'
import {
  explainGatewayIneligibility,
  GATEWAY_AUTH_COOLDOWN_MS,
  GATEWAY_UNSUPPORTED_MODEL_TTL_MS,
} from '../../src/domain/gateway/selection.ts'
import { AuthHelper } from '../../src/host/auth.ts'
import { LlmGatewayManager } from '../../src/host/gateway-store.ts'
import { resolveSessionView } from '../../src/host/session-view.ts'
import { finalizeAttempt } from '../../src/provider/finalize.ts'
import { buildAgyEnv, setGatewayCredentialsReader } from '../../src/runtime/net/account-env.ts'
import { fakeReq, setup } from '../transport/http-contract-helpers.ts'

function mkTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('endpoint-scoped secret isolation: panel endpoint B never inherits env endpoint A secrets/headers/certs or leaks B key to A', (t) => {
  const dir = mkTempDir('agy-gw-iso-ep-')
  t.after(() => {
    setGatewayCredentialsReader(null)
    rmSync(dir, { recursive: true, force: true })
  })

  const shellEnv: NodeJS.ProcessEnv = {
    AGY_LLM_GATEWAY_URL: 'https://gw-a.example.com/v1',
    AGY_LLM_GATEWAY_API_KEY: 'sk-endpoint-a-secret-1111',
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai',
    AGY_LLM_GATEWAY_MODELS: 'model-a',
    AGY_LLM_GATEWAY_HEADERS: 'X-Corp-Auth: secret-a',
    AGY_LLM_GATEWAY_CLIENT_CERT: '/etc/certs/a.crt',
    AGY_LLM_GATEWAY_CLIENT_KEY: '/etc/certs/a.key',
    AGY_LLM_GATEWAY_CA_CERT: '/etc/certs/ca-a.pem',
  }

  // Panel configures endpoint B without a key yet: must NOT inherit endpoint A's key/headers/certs/models!
  const cfgB = { ...defaultConfig(), authMode: 'llm_gateway' as const, gatewayUrl: 'https://gw-b.example.com/v1' }
  const gwMgr = new LlmGatewayManager(dir)
  setGatewayCredentialsReader((cfgArg, baseEnv) => gwMgr.resolveConfig(cfgArg ?? {}, baseEnv))

  const envBNoKey = buildAgyEnv({ account: { id: LLM_GATEWAY_ACCOUNT_ID, dir }, cfg: cfgB, base: shellEnv })
  assert.equal(envBNoKey.AGY_LLM_GATEWAY_URL, 'https://gw-b.example.com/v1')
  assert.equal(envBNoKey.AGY_LLM_GATEWAY_API_KEY, undefined)
  assert.equal(envBNoKey.AGY_LLM_GATEWAY_HEADERS, undefined)
  assert.equal(envBNoKey.AGY_LLM_GATEWAY_CLIENT_CERT, undefined)
  assert.equal(envBNoKey.AGY_LLM_GATEWAY_CLIENT_KEY, undefined)
  assert.equal(envBNoKey.AGY_LLM_GATEWAY_CA_CERT, undefined)
  assert.equal(envBNoKey.AGY_LLM_GATEWAY_MODELS, undefined)

  // Save key bound to endpoint B -> sent to B, NEVER sent if URL switches back to A or to C!
  gwMgr.setApiKey('sk-endpoint-b-secret-2222', 'https://gw-b.example.com/v1')
  const envBWithKey = buildAgyEnv({ account: { id: LLM_GATEWAY_ACCOUNT_ID, dir }, cfg: cfgB, base: shellEnv })
  assert.equal(envBWithKey.AGY_LLM_GATEWAY_API_KEY, 'sk-endpoint-b-secret-2222')
  assert.equal(envBWithKey.AGY_LLM_GATEWAY_HEADERS, undefined)

  // Fall back to env endpoint A (empty panel gatewayUrl) without clearing key: B's bound key must NOT be sent to A!
  const cfgEnvA = { ...defaultConfig(), authMode: 'llm_gateway' as const, gatewayUrl: '' }
  const resolvedA = gwMgr.resolveConfig(cfgEnvA, shellEnv)
  assert.equal(resolvedA.url, 'https://gw-a.example.com/v1')
  assert.equal(resolvedA.apiKey, 'sk-endpoint-a-secret-1111')
  assert.equal(resolvedA.extraEnv.AGY_LLM_GATEWAY_HEADERS, 'X-Corp-Auth: secret-a')

  // Switch panel endpoint B -> C: onEndpointConfigChanged drops B's bound key.
  gwMgr.onEndpointConfigChanged('https://gw-c.example.com/v1')
  const resolvedC = gwMgr.resolveConfig({ ...cfgB, gatewayUrl: 'https://gw-c.example.com/v1' }, shellEnv)
  assert.equal(resolvedC.apiKey, '')
  assert.equal(resolvedC.source, 'config')

  // Direct resolveGatewayConfig check for same-endpoint mixed override preserves extraEnv safely.
  const sameEp = resolveGatewayConfig({ gatewayUrl: 'https://gw-a.example.com/v1/' }, '', shellEnv)
  assert.equal(sameEp.source, 'mixed')
  assert.equal(sameEp.extraEnv.AGY_LLM_GATEWAY_HEADERS, 'X-Corp-Auth: secret-a')
})

test('CLOUD_CODE_URL stripping handles env+panel URL mismatch, Gemini Key isolation, and AuthHelper login probes', async (t) => {
  const dir = mkTempDir('agy-gw-ccstrip-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Env has gateway A + matching CLOUD_CODE_URL=A, panel overrides gatewayUrl=B.
  // OAuth spawn must STILL strip CLOUD_CODE_URL=A!
  const shellEnv: NodeJS.ProcessEnv = {
    AGY_LLM_GATEWAY_URL: 'https://gw-a.example.com',
    AGY_LLM_GATEWAY_API_KEY: 'sk-gw-a-1234',
    CLOUD_CODE_URL: 'https://gw-a.example.com/',
  }
  const cfgPanelB = { ...defaultConfig(), authMode: 'google_pool' as const, gatewayUrl: 'https://gw-b.example.com' }
  const oauthEnv = buildAgyEnv({ account: { id: 'acc_primary' }, cfg: cfgPanelB, base: shellEnv })
  assert.equal(oauthEnv.AGY_LLM_GATEWAY_URL, undefined)
  assert.equal(oauthEnv.AGY_LLM_GATEWAY_API_KEY, undefined)
  assert.equal(oauthEnv.CLOUD_CODE_URL, undefined)

  // Gemini API Key spawn also strips gateway vars and matching CLOUD_CODE_URL.
  const keyEnv = buildAgyEnv({
    account: { id: GEMINI_KEY_ACCOUNT_ID, dir },
    cfg: { ...defaultConfig(), authMode: 'gemini_api_key' as const, gatewayUrl: 'https://gw-b.example.com' },
    base: shellEnv,
    geminiApiKey: 'test-gemini-direct-key',
  })
  assert.equal(keyEnv.AGY_LLM_GATEWAY_URL, undefined)
  assert.equal(keyEnv.CLOUD_CODE_URL, undefined)
  assert.equal(keyEnv.GEMINI_API_KEY, 'test-gemini-direct-key')

  // Standalone CLOUD_CODE_URL pointing to C (neither env A nor panel B) is preserved.
  const standalone = stripGatewayEnv(
    { AGY_LLM_GATEWAY_URL: 'https://gw-a.example.com', CLOUD_CODE_URL: 'https://custom-cloudcode.example.com' },
    { gatewayUrl: 'https://gw-b.example.com' },
  )
  assert.equal(standalone.CLOUD_CODE_URL, 'https://custom-cloudcode.example.com')

  // AuthHelper.probeSignedIn strips both env gateway vars and panel-configured CLOUD_CODE_URL.
  const fakeAgy = join(dir, 'fake-agy.mjs')
  writeFileSync(fakeAgy, `#!/usr/bin/env node
if (process.env.AGY_LLM_GATEWAY_URL || process.env.CLOUD_CODE_URL === 'https://gw-panel-auth.example.com') {
  console.error('LEAKED_GATEWAY_ENV_TO_AUTH_HELPER')
  process.exit(1)
}
console.log('gemini-4-neon Gemini 4 Neon')
`, 'utf8')
  chmodSync(fakeAgy, 0o755)

  const prevGw = process.env.AGY_LLM_GATEWAY_URL
  const prevCc = process.env.CLOUD_CODE_URL
  t.after(() => {
    if (prevGw === undefined) delete process.env.AGY_LLM_GATEWAY_URL
    else process.env.AGY_LLM_GATEWAY_URL = prevGw
    if (prevCc === undefined) delete process.env.CLOUD_CODE_URL
    else process.env.CLOUD_CODE_URL = prevCc
  })
  process.env.AGY_LLM_GATEWAY_URL = 'https://gw-env-auth.example.com'
  process.env.CLOUD_CODE_URL = 'https://gw-panel-auth.example.com'

  const helper = new AuthHelper(() => fakeAgy, () => false, () => 'https://gw-panel-auth.example.com')
  const signedIn = await helper.probeSignedIn(true)
  assert.equal(signedIn, true)
})

test('transient channel errors cool down instead of banning model; unsupportedModels and authInvalid expire via TTL and clear on key change', async (t) => {
  const dir = mkTempDir('agy-gw-ttl-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const gwMgr = new LlmGatewayManager(dir)
  const cfg = { ...defaultConfig(), authMode: 'gateway_fallback' as const, gatewayUrl: 'https://gw.example.com' }
  const resolved = gwMgr.resolveConfig(cfg, {})

  // 1. Bare "unauthorized" prose without 401/API-key context must NOT trigger gateway authInvalid.
  assert.equal(looksLikeGatewayAuthError('Tool returned unauthorized file access'), false)
  assert.equal(looksLikeGatewayAuthError('⚠ Invalid or inactive API key.'), true)

  // 2. Transient "no available channel for model" must record short cooldown, NOT unsupportedModelUntil.
  await finalizeAttempt({
    rec: { conversationId: null, hadOutput: false, hadVisibleOutput: false, hadTextOutput: false, hadToolActivity: false, hadError: true, hadUserAnswer: false, model: 'gemini-4-neon', usage: null, firstVisibleAt: null, finishReason: null } as never,
    outcome: { aborted: false, capped: false, timedOut: false, code: 1, signal: null, stdout: '', stderrTail: '', durationMs: 50 },
    failure: { kind: 'error', code: Err.RATE_LIMIT, message: 'Error code: 503 - no available channel for model gemini-4-neon' },
    store: { set: () => undefined, delete: () => undefined } as never,
    gateway: gwMgr,
    account: gwMgr.buildAccount(cfg, {}),
    family: 'google',
    routeTier: 'llm_gateway',
    persistBinding: false,
    sessionAccountKey: 's1:llm_gateway',
    conversationId: null,
    cwd: dir,
    messages: [],
    model: 'gemini-4-neon',
    activeModel: 'gemini-4-neon',
    superseded: false,
    newlySentImageIds: [],
    rawErrText: 'no available channel for model gemini-4-neon',
    runLogText: '',
    silentTimeout: false,
    sessionKey: 's1',
    quotaFailover: null,
    useG1CreditsGlobal: false,
    cooledInLiveFamilies: new Set(),
    clearNetworkStreak: () => undefined,
    dropFailoverBudget: () => undefined,
    clearRateLimitFailover: () => undefined,
    sharesSingleEgress: () => false,
    log: () => undefined,
  })
  assert.equal(gwMgr.getState().unsupportedModelUntil, undefined)
  assert.ok((gwMgr.getState().cooldownUntil ?? 0) > Date.now())
  gwMgr.clearCooldown()

  // 3. True model_not_found sets bounded TTL, expires automatically, and clears on setApiKey.
  const t0 = Date.now()
  gwMgr.recordModelUnsupported('bad-model-x')
  assert.equal(explainGatewayIneligibility(gwMgr.getState(), resolved, 'bad-model-x', t0 + 1000), 'model-unsupported')
  assert.equal(explainGatewayIneligibility(gwMgr.getState(), resolved, 'bad-model-x', t0 + GATEWAY_UNSUPPORTED_MODEL_TTL_MS + 1000), null)

  gwMgr.setApiKey('sk-fresh-key-9999', 'https://gw.example.com')
  assert.equal(gwMgr.getState().unsupportedModelUntil, undefined)

  // 4. markAuthInvalid sets bounded auto-recovery TTL.
  const t1 = Date.now()
  gwMgr.markAuthInvalid('HTTP 401 Invalid API key')
  assert.equal(explainGatewayIneligibility(gwMgr.getState(), resolved, 'gemini-4-neon', t1 + 1000), 'auth')
  assert.equal(explainGatewayIneligibility(gwMgr.getState(), resolved, 'gemini-4-neon', t1 + GATEWAY_AUTH_COOLDOWN_MS + 1000), null)
})

test('generic POST /config masks gatewayUrl & gatewayProxyUrl, session-view reports accurate fallback, and credentialOrder keeps llm_gateway', async (t) => {
  const ctx = setup()

  const r1 = await ctx.call('/plugins/agy-link/config', fakeReq('POST', '/', {
    key: 'gatewayUrl',
    value: 'https://user:topsecret@gw.example.com/v1?api_key=leakme',
  }))
  assert.equal(r1.status(), 200)
  const b1 = r1.json() as { ok: boolean; value: string }
  assert.equal(b1.ok, true)
  assert.equal(b1.value.includes('topsecret'), false)
  assert.equal(b1.value.includes('leakme'), false)

  const r2 = await ctx.call('/plugins/agy-link/config', fakeReq('POST', '/', {
    key: 'gatewayProxyUrl',
    value: 'http://alice:proxysecret@127.0.0.1:8080',
  }))
  assert.equal(r2.status(), 200)
  const b2 = r2.json() as { ok: boolean; value: string }
  assert.equal(b2.value.includes('proxysecret'), false)

  // credentialOrder with includeGateway=true preserves llm_gateway token across reorders.
  const ordered = resolveUnifiedCredentialOrder(['acc_a', 'acc_b'], ['k1'], ['acc_a', 'llm_gateway', 'k1', 'acc_b'], true)
  assert.deepEqual(ordered.map((x) => x.token), ['acc_a', 'llm_gateway', 'gemini_key:k1', 'acc_b'])

  // session-view for live gateway run in gateway_fallback sets fallback=false and reflects real eligibility.
  const gwDir = mkTempDir('agy-gw-sv-')
  t.after(() => rmSync(gwDir, { recursive: true, force: true }))
  const gwMgr = new LlmGatewayManager(gwDir)
  const fakeServices = {
    getConfig: () => ({ ...defaultConfig(), authMode: 'gateway_fallback' as const, defaultModel: 'gemini-4-neon', gatewayUrl: 'https://gw.example.com' }),
    gateway: gwMgr,
    pool: { getAccounts: () => [], getPoolData: () => ({ version: 1, accounts: [], activeAccountIds: {} }) },
    store: { all: () => ({}) },
    adapter: { activeAccountForSession: () => ({ accountId: LLM_GATEWAY_ACCOUNT_ID, family: 'google', routeTier: 'llm_gateway' }) },
    sessionsSvc: () => undefined,
  }
  const viewHealthy = resolveSessionView(fakeServices as never, 'sess-live-1')
  assert.equal(viewHealthy.routeTier, 'llm_gateway')
  assert.equal(viewHealthy.eligible, true)
  assert.equal(viewHealthy.fallback, false)

  gwMgr.recordFailure('429 rate limited')
  const viewCooling = resolveSessionView(fakeServices as never, 'sess-live-1')
  assert.equal(viewCooling.cooling, true)
  assert.equal(viewCooling.eligible, false)
})
