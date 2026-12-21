// Issue #403: an unbound `/tools` answer stays byte-compatible for agy but
// carries a read-only registry diagnostic instead of being unverifiable.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startMcpBridge, type ToolsServiceLike } from '../../src/host/mcp-bridge.ts'
import { buildToolsDiagnostic, MCP_TOOLS_DIAGNOSTIC_MAX_BYTES } from '../../src/host/mcp-tools-diagnostic.ts'

function headers(bridge: { token: string }, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: 'Bearer ' + bridge.token, ...extra }
}

function toolsWithSchemas(schemas: Array<{ name: string; description?: string; parameters?: unknown }>): ToolsServiceLike {
  return {
    schemas: () => schemas.map((s) => ({
      name: s.name,
      description: s.description ?? '',
      parameters: (s.parameters ?? { type: 'object' }) as Record<string, unknown>,
    })),
    execute: async () => ({ content: [] }),
  }
}

test('#403: an unbound /tools answers reason + read-only registry diagnostic', async () => {
  const bridge = await startMcpBridge({
    bridgeScript: '/unused',
    tools: () => toolsWithSchemas([
      { name: 'bash', description: 'run', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
      { name: 'read', description: 'read a file' },
    ]),
    allowlist: () => '',
    resolveStep: () => undefined,
  })
  try {
    const res = await fetch(bridge.url + '/tools', { headers: headers(bridge) })
    assert.equal(res.status, 200)
    const body = await res.json() as {
      tools: unknown[]
      reason?: string
      diagnostic?: {
        session: string | null
        scope: string
        allowlist: string
        registry: { count: number; tools: Array<{ name: string; description: string; inputSchema?: unknown }> }
      }
    }
    assert.deepEqual(body.tools, [], 'the agy-facing list stays empty without a step')
    assert.equal(body.reason, 'no-step-binding')
    assert.ok(body.diagnostic, 'an unbound bridge must be inspectable')
    assert.equal(body.diagnostic!.session, null)
    assert.equal(body.diagnostic!.scope, 'all')
    assert.equal(body.diagnostic!.allowlist, '')
    assert.equal(body.diagnostic!.registry.count, 2)
    assert.deepEqual(body.diagnostic!.registry.tools.map((t) => t.name), ['bash', 'read'])
    assert.deepEqual(body.diagnostic!.registry.tools[0]!.inputSchema, {
      type: 'object',
      properties: { command: { type: 'string' } },
    })
    assert.equal(body.diagnostic!.registry.tools[1]!.description, 'read a file')
  } finally {
    await bridge.close()
  }
})

test('#403: a session header and scope/allowlist are echoed as resolved facts', async () => {
  const bridge = await startMcpBridge({
    bridgeScript: '/unused',
    tools: () => toolsWithSchemas([{ name: 'bash', description: 'run' }]),
    scope: () => 'host-only',
    allowlist: () => 'bash',
    resolveAgent: (id) => ({ id, session: { id } }),
    resolveStep: () => undefined,
  })
  try {
    const res = await fetch(bridge.url + '/tools', { headers: headers(bridge, { 'x-dsh-session': 'session-abc' }) })
    const body = await res.json() as { diagnostic?: { session: string | null; scope: string; allowlist: string } }
    assert.equal(body.diagnostic?.session, 'session-abc')
    assert.equal(body.diagnostic?.scope, 'host-only')
    assert.equal(body.diagnostic?.allowlist, 'bash')
  } finally {
    await bridge.close()
  }
})

test('#403: a bound route keeps the legacy response without a diagnostic', async () => {
  const step = {
    agent: { session: { id: 's1' } },
    schemas: [{ name: 'bash', description: 'run', parameters: { type: 'object' } }],
    toolSet: { view: () => new Map([['bash', { name: 'bash' }]]) },
  }
  const bridge = await startMcpBridge({
    bridgeScript: '/unused',
    tools: () => toolsWithSchemas([{ name: 'bash', description: 'run' }]),
    allowlist: () => '',
    resolveStep: (route) => (route === 'route-1' ? step as never : undefined),
  })
  try {
    const res = await fetch(bridge.url + '/tools', { headers: headers(bridge, { 'x-dsh-route': 'route-1' }) })
    const body = await res.json() as { diagnostic?: unknown; reason?: string }
    assert.equal(body.diagnostic, undefined, 'bound calls must not pay for the diagnostic')
    assert.equal(body.reason, undefined)
  } finally {
    await bridge.close()
  }
})

test('#403: the diagnostic payload is capped without breaking its shape', () => {
  const entries = Array.from({ length: 4000 }, (_, i) => ({
    name: `tool-${i}`,
    description: 'x'.repeat(200),
    parameters: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } },
  }))
  const diagnostic = buildToolsDiagnostic({
    svc: { getAll: () => entries },
    session: 'session-abc',
    scope: 'all',
    allowlist: '',
  })
  assert.equal(diagnostic.registry.count, entries.length)
  assert.equal(diagnostic.registry.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(diagnostic), 'utf8') <= MCP_TOOLS_DIAGNOSTIC_MAX_BYTES)
  assert.ok(diagnostic.registry.tools.length > 0 && diagnostic.registry.tools.length < entries.length)
})
