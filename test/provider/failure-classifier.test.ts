import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RunRecording } from '../../src/host/recording.ts'
import { finalizeAttempt, type FinalizeInput } from '../../src/provider/finalize.ts'
import { classifyFailure, type FailureContext } from '../../src/provider/failure.ts'
import { defaultConfig, Err } from '../../src/common/types.ts'

function c(over: Partial<FailureContext> = {}, outcome: Partial<FailureContext['outcome']> = {}, stats: Partial<FailureContext['parser']['stats']> = {}): FailureContext {
  return {
    cfg: { ...defaultConfig(), maxTurnMinutes: 30, timeoutMs: 600_000 },
    outcome: { aborted: false, capped: false, timedOut: false, code: 0, stderrTail: '', ...outcome },
    parser: { stats: { sawAuthFailure: false, lastResultError: undefined, garbage: 0, ...stats } },
    sawAuthFailure: false,
    consumable: true,
    transportFailure: false,
    keyringJitter: false,
    rawErrText: '',
    isRateLimit: false,
    silentTimeout: false,
    ...over,
  }
}

test('aborted and capped map to stable codes', () => {
  assert.equal(classifyFailure(c({}, { aborted: true }))?.code, 'ABORTED')
  assert.equal(classifyFailure(c({}, { capped: true }))?.code, Err.TIMEOUT)
  assert.match(classifyFailure(c({}, { capped: true }))!.message, /maxTurnMinutes/)
})

test('a silent idle timeout says Google is unreachable', () => {
  const f = classifyFailure(c({ silentTimeout: true }, { timedOut: true }))!
  assert.equal(f.code, Err.TIMEOUT)
  assert.match(f.message, /never emitted a single event/)
})

test('consumable output has no failure', () => {
  assert.equal(classifyFailure(c()), null)
})

test('auth failure over a transport error is NETWORK, otherwise AUTH', () => {
  const net = classifyFailure(c({ sawAuthFailure: true, transportFailure: true, keyringJitter: true, consumable: false }))!
  assert.equal(net.code, Err.NETWORK)
  assert.match(net.message, /keyring auth timing out/)
  const auth = classifyFailure(c({ sawAuthFailure: true, consumable: false }))!
  assert.equal(auth.code, Err.AUTH)
})

test('hard rate limit cools the account; soft overload does not', () => {
  assert.equal(classifyFailure(c({ isRateLimit: true, consumable: false, rawErrText: '429 quota exceeded' }))?.code, Err.RATE_LIMIT)
  assert.equal(classifyFailure(c({ isRateLimit: true, consumable: false, rawErrText: 'model overloaded, high traffic' }))?.code, Err.OVERLOADED)
})

test('context window, eligibility, exit code, network, envelope and invalid output', () => {
  assert.equal(classifyFailure(c({ consumable: false, rawErrText: 'context window exceeded' }))?.code, Err.CONTEXT_WINDOW_EXCEEDED)
  assert.equal(classifyFailure(c({ consumable: false, rawErrText: 'User location is not supported' }))?.code, Err.ELIGIBILITY)
  assert.equal(classifyFailure(c({ consumable: false }, { code: 1, stderrTail: 'boom' }))?.code, Err.PROCESS_EXIT)
  // The ACP path's own exception must survive into the message; the old code
  // dropped it and showed only "agy exited with code 1".
  const acpEmpty = classifyFailure(c({ consumable: false, rawErrText: 'ACP prompt returned an empty turn: agy produced no output' }, { code: 1 }))!
  assert.equal(acpEmpty.code, Err.PROCESS_EXIT)
  assert.match(acpEmpty.message, /empty turn/)
  assert.equal(classifyFailure(c({ consumable: false, transportFailure: true, rawErrText: 'EOF' }))?.code, Err.NETWORK)
  assert.equal(classifyFailure(c({ consumable: false }, { code: 0 }, { lastResultError: 'model said no' }))?.code, Err.AGY_ERROR)
  assert.equal(classifyFailure(c({ consumable: false }, { code: 0 }))?.code, Err.INVALID_OUTPUT)
})

test('eligibility loses to transport evidence (TLS timeout is not a region refusal)', () => {
  const f = classifyFailure(c({ consumable: false, transportFailure: true, rawErrText: 'Eligibility check failed: TLS handshake timeout' }))!
  assert.equal(f.code, Err.NETWORK)
})

test('TOS_VIOLATION classifies as terminal non-rotatable AGY_ERROR preserving appeal URL (anti-ban-sweep)', () => {
  const tosText = 'PERMISSION_DENIED: TOS_VIOLATION — violation of Terms of Service. Appeal at https://support.google.com/legal/contact/tos'
  const f = classifyFailure(c({ consumable: false, rawErrText: tosText }, { code: 1, stderrTail: tosText }))!
  assert.equal(f.code, Err.AGY_ERROR)
  assert.match(f.message, /TOS_VIOLATION/)
  assert.match(f.message, /https:\/\/support\.google\.com\/legal\/contact\/tos/)
})

test('headless permission denial (#121) includes actionable permissionMode guidance', () => {
  const denial = 'Tool execution denied: approval required in non-interactive print mode'
  const f = classifyFailure(c({ consumable: false, rawErrText: denial }, { code: 1, stderrTail: denial }))!
  assert.equal(f.code, Err.AGY_ERROR)
  assert.match(f.message, /permissionMode|\/agy/i)
})

test('exit-0 agy failure banners classify as NETWORK, OVERLOADED, PROCESS_EXIT (transient), or AGY_ERROR (policy)', () => {
  const net = classifyFailure(c({
    consumable: false,
    transportFailure: true,
    rawErrText: '⚠ There was a network issue connecting to the server, please try again.',
    failureBanner: '⚠ There was a network issue connecting to the server, please try again.',
  }))!
  assert.equal(net.code, Err.NETWORK)

  const overloaded = classifyFailure(c({
    consumable: false,
    isRateLimit: true,
    rawErrText: '⚠ Our servers are experiencing high traffic right now, please try again in a minute.',
    failureBanner: '⚠ Our servers are experiencing high traffic right now, please try again in a minute.',
  }))!
  assert.equal(overloaded.code, Err.OVERLOADED)

  const invalidOut = classifyFailure(c({
    consumable: false,
    rawErrText: '⚠ Model produced invalid output.',
    failureBanner: '⚠ Model produced invalid output.',
  }))!
  assert.equal(invalidOut.code, Err.PROCESS_EXIT)
  assert.match(invalidOut.message, /Model produced invalid output/)

  const license = classifyFailure(c({
    consumable: false,
    rawErrText: '⚠ You do not have a valid license of this product. (#3501)',
    failureBanner: '⚠ You do not have a valid license of this product. (#3501)',
  }))!
  assert.equal(license.code, Err.AGY_ERROR)
  assert.match(license.message, /#3501/)
})

test('VALIDATION_REQUIRED preserves full validation_url even when stderr preamble exceeds 300 chars', () => {
  const fullUrl = 'https://accounts.google.com/v3/signin/continue?plt=AKgnsbtVEATK8I4HV-XyYN3svwoCk9j6-9D-XYoWQ3sGi5gIEfm4t3FIDZPYIRXsmcC-rKpNDTMbwMq2TVrmvHMdsfZTj89g9r5mH3MfvYfhiPsuAalIa1O570z0ecyoN59P0CxZ0rWE&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser'
  const rawErr = [
    'Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.',
    '',
    'Alternatively, try signing in with another personal Google account.',
    '',
    'Please verify your account in your browser to continue:',
    fullUrl,
  ].join('\n')
  const f = classifyFailure(c({ consumable: false, rawErrText: rawErr }, { code: 1, stderrTail: rawErr }))!
  assert.equal(f.code, Err.AGY_ERROR)
  assert.ok(f.message.includes(fullUrl), `full validation_url must survive 300-char brief truncation: ${f.message}`)
})

test('provider classification and finalization honor the winning banner without reinterpreting losing evidence', async () => {
  const verification = 'https://accounts.google.com/signin/continue?plt=' + 'v'.repeat(400)
  const appeal = 'https://support.google.com/legal/contact/tos?case=' + 'a'.repeat(400)
  const cases = [
    ['⚠ agent executor error: fatal schema violation; upstream 502 Bad Gateway', Err.AGY_ERROR, [], undefined],
    ['⚠ agent executor error: invalid request; connection reset or broken pipe (503)', Err.AGY_ERROR, [], undefined],
    ['⚠ agent executor error: RESOURCE_EXHAUSTED; token_revoked; upstream broken pipe', Err.AUTH, ['quarantine', 'advance'], undefined],
    ['⚠ agent executor error: invalid_grant; proxyconnect failed', Err.AUTH, ['quarantine', 'advance'], undefined],
    ['⚠ agent executor error: invalid_client; upstream connection reset', Err.AUTH, ['quarantine', 'advance'], undefined],
    ['⚠ agent executor error: HTTP error 401; upstream 502', Err.AUTH, ['strike', 'advance'], undefined],
    ['⚠ agent executor error: HTTP error 429', Err.RATE_LIMIT, ['cooldown'], undefined],
    ['⚠ agent executor error: invalid license; invalid_grant; quota exhausted', Err.AGY_ERROR, [], undefined],
    ['⚠ agent executor error: invalid request; VALIDATION_REQUIRED; broken pipe ' + verification, Err.AGY_ERROR, ['quarantine'], verification],
    ['⚠ agent executor error: TOS_VIOLATION; connection reset ' + appeal, Err.AGY_ERROR, ['quarantine'], appeal],
  ] as const
  for (const [banner, code, methods, actionUrl] of cases) {
    const rawErrText = 'unrelated result quota: RESOURCE_EXHAUSTED; ' + banner
    const failure = classifyFailure(c({ consumable: false, transportFailure: true, isRateLimit: true, rawErrText, failureBanner: banner }, { code: 1 }))
    assert.equal(failure?.code, code, banner)
    if (actionUrl) {
      assert.match(failure!.message, actionUrl === verification ? /^Google Antigravity account requires verification \(VALIDATION_REQUIRED\)/ : /^Google Antigravity account suspended \(TOS_VIOLATION\)/)
      assert.ok(failure!.message.includes(actionUrl))
    }
    const calls: Array<[string, string?]> = []
    const pool = {
      markAuthRequired: (_id: string, reason: string) => { calls.push(['quarantine', reason]) },
      noteAuthFailure: () => { calls.push(['strike']) },
      advanceAccount: () => { calls.push(['advance']) },
      recordFailure: () => { calls.push(['cooldown']) },
    } as unknown as FinalizeInput['pool']
    await finalizeAttempt({
      rec: new RunRecording('banner'),
      outcome: { code: 1, signal: null, timedOut: false, aborted: false, capped: false, stdout: '', stderrTail: '', durationMs: 0 },
      failure, store: {} as FinalizeInput['store'], pool,
      account: { id: 'one', alias: 'one', dir: '', enabled: true, createdAt: 0, cooldowns: {}, quotas: {} },
      family: 'google', persistBinding: false, sessionAccountKey: '', conversationId: null,
      messages: [], model: 'g', activeModel: 'g', superseded: false, newlySentImageIds: [],
      rawErrText, runLogText: '', silentTimeout: false, sessionKey: 'one',
      clearNetworkStreak() {}, dropFailoverBudget() {}, clearRateLimitFailover() {}, sharesSingleEgress: () => false,
    })
    assert.deepEqual(calls.map(([method]) => method), methods, banner)
    if (actionUrl) assert.ok(calls[0]?.[1]?.includes(actionUrl))
  }
})
