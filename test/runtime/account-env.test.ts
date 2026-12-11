import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sandboxEnv } from '../helpers/sandbox-env.ts'
import { accountHome, buildAgyEnv, buildAgyEnvWithProxy, pickProxy, resolveProxy } from '../../src/runtime/net/account-env.ts'
import { defaultConfig } from '../../src/common/types.ts'

test('pickProxy: account proxy wins over global, empty strings fall through', () => {
  assert.equal(pickProxy('http://account:1', 'http://global:2'), 'http://account:1')
  assert.equal(pickProxy('  ', 'http://global:2'), 'http://global:2')
  assert.equal(pickProxy(undefined, '  '), pickProxy(undefined, undefined))
})

test('resolveProxy uses the config proxy and trims it', () => {
  const cfg = { ...defaultConfig(), proxyUrl: ' http://global:7890 ' }
  assert.equal(resolveProxy(undefined, cfg), 'http://global:7890')
  assert.equal(resolveProxy({ proxyUrl: 'http://acc:1' }, cfg), 'http://acc:1')
})

test('accountHome follows the isolated dir, else HOME', () => {
  assert.equal(accountHome({ dir: '/tmp/acc' }), '/tmp/acc')
  const dir = mkdtempSync(join(tmpdir(), 'agy-home-'))
  const restore = sandboxEnv(dir)
  try {
    assert.equal(accountHome({ dir: '' }), dir)
    assert.equal(accountHome(undefined), dir)
  } finally {
    restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildAgyEnv isolates HOME and applies the proxy to every variable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-env-'))
  try {
    const cfg = { ...defaultConfig(), proxyUrl: 'http://global:7890' }
    const env = buildAgyEnv({ account: { dir }, cfg, sessionId: 'sess-1' })
    assert.equal(env.HOME, dir)
    assert.equal(env.GEMINI_CLI_HOME, join(dir, '.gemini'))
    assert.equal(env.DSH_MCP_SESSION, 'sess-1')
    assert.equal(env.HTTPS_PROXY, 'http://global:7890')
    if (process.platform === 'win32') {
      // Windows env blocks are case-insensitive: only the uppercase spelling may
      // exist, otherwise PowerShell's env: provider and Start-Process break in
      // every child we spawn.
      assert.equal(env.https_proxy, undefined, 'no lowercase duplicate on Windows')
    } else {
      assert.equal(env.https_proxy, 'http://global:7890')
    }
    // Our own loopback bridge must never be sent through the proxy.
    assert.match(String(env.NO_PROXY ?? env.no_proxy), /127\.0\.0\.1/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildAgyEnv telemetry flags are opt-in', () => {
  const cfg = { ...defaultConfig(), disableTelemetry: true }
  const withFlags = buildAgyEnv({ cfg, telemetryFlags: true })
  assert.equal(withFlags.DO_NOT_TRACK, '1')
  assert.equal(withFlags.ANTIGRAVITY_DISABLE_TELEMETRY, '1')
  const without = buildAgyEnv({ cfg })
  assert.equal(without.DO_NOT_TRACK, undefined)
})

test('buildAgyEnvWithProxy accepts an already resolved proxy', () => {
  const env = buildAgyEnvWithProxy({ proxy: 'socks5://127.0.0.1:1080' })
  assert.equal(env.ALL_PROXY, 'socks5://127.0.0.1:1080')
  assert.equal(env.HOME, process.env.HOME)
})

test('issue #265: cloudCodeUrl becomes CLOUD_CODE_URL and an empty value keeps the inherited one', () => {
  const cfg = { ...defaultConfig(), cloudCodeUrl: ' https://bili.example/bili ' }
  assert.equal(buildAgyEnv({ cfg }).CLOUD_CODE_URL, 'https://bili.example/bili')

  // Empty config must NOT delete a CLOUD_CODE_URL exported by the launcher:
  // that is the documented passthrough the issue relies on.
  const inherited = buildAgyEnvWithProxy({ base: { CLOUD_CODE_URL: 'https://env.example/bili' }, cloudCodeUrl: '' })
  assert.equal(inherited.CLOUD_CODE_URL, 'https://env.example/bili')
  // Config wins over the inherited value when set.
  const overridden = buildAgyEnvWithProxy({ base: { CLOUD_CODE_URL: 'https://env.example/bili' }, cloudCodeUrl: 'https://cfg.example/bili' })
  assert.equal(overridden.CLOUD_CODE_URL, 'https://cfg.example/bili')
})
