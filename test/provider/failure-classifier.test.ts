import { test } from 'node:test'
import assert from 'node:assert/strict'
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
