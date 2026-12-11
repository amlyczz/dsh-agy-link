import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  classifyAgyTerminalBanner, extractAgyFailureBanner, isAgyFailureBanner,
  isNonConsumableResultError, isTransientUpstreamBanner, TrailingBannerTracker,
} from '../../src/common/types.ts'

const transient = [
  '⚠ agent executor error: unexpected status from upstream: Service Unavailable',
  '⚠ broken pipe', '⚠ connection reset by peer', '⚠ TLS handshake timeout',
  '⚠ unexpected EOF', '⚠ EOF', '⚠ 502 Bad Gateway', '⚠ 504 Gateway Timeout',
  '⚠ i/o timeout', '⚠ http2: client connection lost', '⚠ proxyconnect tcp: connection refused',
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
    ['⚠ agent executor error: HTTP 401 Unauthorized (token refresh: invalid_grant)', 'auth'],
    ['⚠ agent executor error: invalid_grant; proxyconnect failed', 'auth'],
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
