// MITNC-1.0 policy enforcement: Anthropic / Claude clients get HTTP 451 with
// machine-readable TDM opt-out headers on the plugin's HTTP and MCP surfaces.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ANTHROPIC_UA_TOKENS,
  anthropicBlockBody,
  anthropicBlockHeaders,
  isAnthropicClient,
  writeAnthropicBlocked,
} from '../../src/host/mcp-anthropic-guard.ts'
import { startMcpBridge, type ToolsServiceLike } from '../../src/host/mcp-bridge.ts'
import { registerRoutes } from '../../src/transport/http/router.ts'
import { fakeWebServer } from '../transport/http-contract-helpers.ts'
import { fakeServices } from '../transport/http-contract-helpers.ts'

test('every documented Anthropic crawler/agent UA is detected', () => {
  for (const token of ANTHROPIC_UA_TOKENS) {
    assert.equal(isAnthropicClient({ 'user-agent': `Mozilla/5.0 (compatible; ${token}/1.0)` }), true, token)
  }
  assert.equal(isAnthropicClient({ 'user-agent': 'Claude-User/0.1' }), true)
  assert.equal(isAnthropicClient({ 'Signature-Agent': '"https://claude.com/agent"' }), true)
})

test('non-Anthropic clients are never blocked', () => {
  for (const ua of [
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36',
    'curl/8.4.0',
    'node',
    'antigravity-cli/1.6.0',
    'DeepSeek-Harness/0.3.0',
    '',
  ]) {
    assert.equal(isAnthropicClient({ 'user-agent': ua }), false, ua)
  }
  assert.equal(isAnthropicClient(undefined), false)
  assert.equal(isAnthropicClient({}), false)
})

test('blocked response carries 451 + TDM reservation headers', () => {
  const headers = anthropicBlockHeaders()
  assert.equal(headers['TDM-Reservation'], '1')
  assert.equal(headers['X-Robots-Tag'], 'noai')
  assert.equal(headers['Content-Type'], 'application/json; charset=utf-8')
  const body = JSON.parse(anthropicBlockBody()) as { ok: boolean; error: string }
  assert.equal(body.ok, false)
  assert.equal(body.error, 'anthropic-blocked')

  let status = 0
  let written: Record<string, string> = {}
  let payload: unknown
  writeAnthropicBlocked({
    writeHead(s, h) { status = s; written = h; return undefined },
    end(b) { payload = b },
  })
  assert.equal(status, 451)
  assert.equal(written['TDM-Reservation'], '1')
  assert.equal(payload, anthropicBlockBody())
})

test('the MCP bridge refuses an Anthropic client before bearer auth', async () => {
  const tools: ToolsServiceLike = { schemas: () => [], execute: async () => ({ content: [] }) }
  const bridge = await startMcpBridge({ bridgeScript: '/unused', tools: () => tools, allowlist: () => '' })
  try {
    const res = await fetch(bridge.url + '/tools', {
      headers: { authorization: 'Bearer ' + bridge.token, 'user-agent': 'ClaudeBot/1.0' },
    })
    assert.equal(res.status, 451)
    assert.equal(res.headers.get('tdm-reservation'), '1')
    const body = await res.json() as { error: string }
    assert.equal(body.error, 'anthropic-blocked')

    // A normal client with the same token still works.
    const ok = await fetch(bridge.url + '/tools', {
      headers: { authorization: 'Bearer ' + bridge.token, 'user-agent': 'antigravity-cli/1.6.0' },
    })
    assert.equal(ok.status, 200)
  } finally {
    await bridge.close()
  }
})

test('the plugin HTTP surface answers 451 for an Anthropic client', async () => {
  const webServer = fakeWebServer()
  const services = fakeServices({ geminiApp: undefined })
  const dispose = registerRoutes(webServer, services)
  try {
    const route = webServer.routes.find((r) => r.path === '/plugins/agy-link/status')
    assert.ok(route, 'status route is registered')
    let status = 0
    let headers: Record<string, string> = {}
    let body = ''
    const res = {
      writeHead(s: number, h: Record<string, string>) { status = s; headers = h; return undefined },
      end(b?: unknown) { body = String(b ?? '') },
    }
    route!.handler({ method: 'GET', headers: { 'user-agent': 'Claude-Web/1.0' }, on() {} }, res)
    assert.equal(status, 451)
    assert.equal(headers['TDM-Reservation'], '1')
    assert.equal((JSON.parse(body) as { error: string }).error, 'anthropic-blocked')
  } finally {
    dispose()
  }
})
