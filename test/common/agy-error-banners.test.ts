import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  classifyAgyTerminalBanner, extractAgyFailureBanner, isAgyFailureBanner,
  isNonConsumableResultError, isTransientUpstreamBanner, selectAgyFailureBanner, TrailingBannerTracker,
} from '../../src/common/types.ts'

const transient = [
  '⚠ agent executor error: unexpected status from upstream: Service Unavailable',
  '⚠ broken pipe', '⚠ connection reset by peer', '⚠ TLS handshake timeout',
  '⚠ unexpected EOF', '⚠ EOF', '⚠ 502 Bad Gateway', '⚠ 504 Gateway Timeout',
  '⚠ i/o timeout', '⚠ http2: client connection lost', '⚠ HTTP/2 stream error',
  '⚠ Error: TLS handshake timeout', '⚠ rpc error: code = ABORTED desc = upstream rolled back',
  '⚠ proxyconnect tcp: connection refused', '⚠ upstream error: connection reset',
  '⚠ NOT_FOUND (code 404):\nRequested entity was not found.',
  '⚠ NOT_FOUND (code 404)\nRequested entity was not found.',
  '⚠ UNAUTHENTICATED (code 401):\nRequest had invalid authentication credentials.',
  '⚠ HTTP error 503: unavailable', '⚠ INTERNAL (code 500):\nThe service failed.',
  '⚠ connection refused localhost:443',
  '⚠ network is unreachable', '⚠ no such host', '⚠ ECONNRESET', '⚠ write tcp: EPIPE',
  '⚠ ETIMEDOUT', '⚠ ECONNREFUSED', '⚠ EAI_AGAIN', '⚠ socket hang up',
  '⚠ context deadline exceeded', '⚠ remote error: tls: certificate handshake failure',
  '⚠ dial tcp: stream error: stream ID 1; REFUSED_STREAM', '⚠ UNAVAILABLE',
  '⚠ INTERNAL', '⚠ DEADLINE_EXCEEDED', '⚠ ABORTED',
]

test('AGY recognizes standalone or final transient diagnostics at the warning boundary', () => {
  for (const banner of transient) {
    const reply = 'Completed the first tool call.\n' + banner
    assert.equal(isAgyFailureBanner(banner), true, banner)
    assert.equal(isAgyFailureBanner(reply), false, reply)
    assert.equal(extractAgyFailureBanner(reply), banner)
    assert.equal(isTransientUpstreamBanner(reply), true, banner)
    assert.equal(isNonConsumableResultError(true, undefined, reply), true, banner)
  }
})

test('up to four wrapped lines keep a diagnostic intact across stream fragments', () => {
  const banner = [
    '⚠ agent executor error:', '  upstream proxy request failed:',
    '  proxyconnect tcp:', '  TLS handshake timeout',
  ].join('\n')
  const tracker = new TrailingBannerTracker()
  for (const text of ['Valid output.\n⚠ agent ', 'executor error:\n  upstream proxy request failed:\n',
    '  proxyconnect tcp:\n  TLS handshake', ' timeout']) {
    tracker.note({ kind: 'step', stepKind: 'text', fragment: true, text })
  }
  assert.equal(tracker.current, banner)
  assert.equal(extractAgyFailureBanner('Progress report\n' + banner), banner)
  assert.equal(isTransientUpstreamBanner(banner), true)
})

test('prose, inline warnings and fenced or quoted examples remain consumable', () => {
  for (const prose of [
    'The proxy returned 502 Bad Gateway and the client hit broken pipe.',
    'Read this example: ⚠ connection reset by peer',
    '⚠ This guide covers HTTP2 stream error and proxyconnect.',
    '⚠ HTTP/2 is enabled in this example.',
    '⚠ broken pipe is an error name described in this tutorial.',
    '⚠ Error: broken pipe is an example phrase.',
    '⚠ malformed input is a common validation error in this tutorial.',
    '⚠ unsupported features are documented below.',
    '⚠ upstream error: connection reset is an example phrase.',
    '⚠ NOT_FOUND (code 404):\n- An example list entry.',
    '⚠ HTTP error 503 is discussed in the tutorial.',
    '⚠ TLS is enabled in this example.',
    '⚠ Error: this sample mentions a broken pipe and status 503.',
    '⚠ broken pipe\nThis was only an example.',
    'Instructions for troubleshooting:\n> ⚠ agent executor error: TLS handshake timeout',
    'Example from the log:\n```text\n⚠ broken pipe\n```',
    'The earlier error was:\n⚠ broken pipe.\nAll recovered and the upload finished.',
  ]) {
    assert.equal(extractAgyFailureBanner(prose), undefined, prose)
    assert.equal(isNonConsumableResultError(true, undefined, prose), false, prose)
    assert.equal(isTransientUpstreamBanner(prose), false, prose)
  }
})

test('executor policy, auth and quota stay failures without transient retries', () => {
  const cases = [
    ['⚠ agent executor error: RESOURCE_EXHAUSTED (code 429): upstream Service Unavailable', 'quota'],
    ['⚠ agent executor error: code 429', 'quota'],
    ['⚠ agent executor error: HTTP error 429', 'quota'],
    ['⚠ agent executor error: status = 429', 'quota'],
    ['⚠ agent executor error: HTTP 401 Unauthorized (token refresh: invalid_grant)', 'auth'],
    ['⚠ agent executor error: invalid_grant; proxyconnect failed', 'auth'],
    ['⚠ agent executor error: unauthorized', 'auth'],
    ['⚠ agent executor error: token expired', 'auth'],
    ['⚠ agent executor error: HTTP error 401', 'auth'],
    ['⚠ agent executor error: TOS_VIOLATION; QUOTA_EXHAUSTED; upstream ABORTED', 'policy'],
    ['⚠ agent executor error: invalid license; upstream Service Unavailable', 'policy'],
    ['⚠ agent executor error: fatal internal schema violation', undefined],
  ] as const
  for (const [banner, reason] of cases) {
    assert.equal(isAgyFailureBanner(banner), true, banner)
    assert.equal(classifyAgyTerminalBanner(banner), reason, banner)
    assert.equal(isTransientUpstreamBanner(banner), false, banner)
    assert.equal(isNonConsumableResultError(true, undefined, banner), true)
  }
})

test('the tracking position follows the last cumulative snapshot before deltas', () => {
  const tracker = new TrailingBannerTracker()
  const note = (text: string, fragment: boolean) => tracker.note({ kind: 'step', stepKind: 'text', text, fragment })
  const banner = '⚠ broken pipe'
  note('Example: ', false)
  assert.equal(note(banner, true), false)
  note('Example:\n', false)
  assert.equal(note(banner, true), true)
  assert.equal(tracker.current, banner)
  assert.equal(note('\nThis was only an example.', true), false)
  assert.equal(tracker.current, null)
  assert.equal(note(banner + '\n', false), true)
  assert.equal(note('caused by: a closed socket', true), true)
  assert.equal(tracker.current, banner + '\ncaused by: a closed socket')
  assert.equal(note(banner + '\n', false), true)
  assert.equal(note('This was only an example.', true), false)
})

test('deterministic request failures veto incidental upstream status and transport words', () => {
  for (const error of [
    'fatal schema violation; upstream 502 Bad Gateway',
    'schema violation; upstream returned 503',
    'invalid_argument: connection reset by peer',
    'invalid request: broken pipe',
    'invalid parameter; 502', 'bad request; 503', 'malformed tool call: broken pipe',
    'validation error: 503', 'failed precondition: broken pipe', 'unparseable format: 502',
    'unsupported tool call: connection reset', 'HTTP 400: 503', 'HTTP error 400: broken pipe', 'code 400: broken pipe',
  ]) {
    const banner = '⚠ agent executor error: ' + error
    assert.equal(isAgyFailureBanner(banner), true, banner)
    assert.equal(isTransientUpstreamBanner(banner), false, banner)
  }
})

test('policy, auth and quota resolve in the same order within and across banners', () => {
  const quota = '⚠ agent executor error: RESOURCE_EXHAUSTED'
  const auth = '⚠ agent executor error: token_revoked'
  const policy = '⚠ agent executor error: invalid license'
  assert.equal(classifyAgyTerminalBanner(quota + '; invalid_client'), 'auth')
  assert.equal(classifyAgyTerminalBanner(quota + '; invalid_client; invalid license'), 'policy')
  assert.equal(classifyAgyTerminalBanner('⚠ agent executor error: VALIDATION_REQUIRED; invalid request; HTTP 400'), 'policy')
  for (const candidates of [[quota, auth, policy], [policy, auth, quota], [auth, quota, policy]]) {
    assert.equal(selectAgyFailureBanner(candidates), policy)
  }
  assert.equal(selectAgyFailureBanner([quota, auth]), auth)
})
