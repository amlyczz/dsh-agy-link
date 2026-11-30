import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { describe, it } from 'node:test'
import { resolve } from 'node:path'
import { resolveConfig } from '../../src/common/config.ts'
import { BridgeSteps } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { estimateToolWireBytes, prepareMcpTools, type McpToolDef } from '../../src/host/mcp-schema.ts'
import { validateConfigValue } from '../../src/transport/http/routes/config.ts'

describe('mcpAlwaysLoadMaxBytes opt-in cap', () => {
  it('defaults to 0 (disabled) and resolves from overrides and env', () => {
    const base = resolveConfig({}, {}, {})
    assert.equal(base.mcpAlwaysLoadMaxBytes, 0)

    const fromOverride = resolveConfig({}, {}, { mcpAlwaysLoadMaxBytes: 600 })
    assert.equal(fromOverride.mcpAlwaysLoadMaxBytes, 600)

    const fromEnv = resolveConfig({}, { DSH_AGY_MCP_ALWAYS_LOAD_MAX_BYTES: '800' }, { mcpAlwaysLoadMaxBytes: 600 })
    assert.equal(fromEnv.mcpAlwaysLoadMaxBytes, 800)

    const invalid = resolveConfig({}, {}, { mcpAlwaysLoadMaxBytes: -10 })
    assert.equal(invalid.mcpAlwaysLoadMaxBytes, 0)

    assert.equal(validateConfigValue('mcpAlwaysLoadMaxBytes', 0), null)
    assert.equal(validateConfigValue('mcpAlwaysLoadMaxBytes', 600), null)
    assert.notEqual(validateConfigValue('mcpAlwaysLoadMaxBytes', -1), null)
    assert.notEqual(validateConfigValue('mcpAlwaysLoadMaxBytes', 12.5), null)
    assert.notEqual(validateConfigValue('mcpAlwaysLoadMaxBytes', '600'), null)
  })

  it('keeps alwaysLoad on every tool when disabled (0), and omits it only above the cap when set', () => {
    const small: McpToolDef = {
      name: 'working_directory',
      dshName: 'working_directory',
      description: 'Read working directory',
      inputSchema: { type: 'object', properties: {} },
    }
    const oversized: McpToolDef = {
      name: 'run_code',
      dshName: 'run_code',
      description: 'Execute a TypeScript program. ' + 'x'.repeat(2400),
      inputSchema: {
        type: 'object',
        properties: { code: { type: 'string', description: 'TS source to run' } },
        required: ['code'],
      },
      _meta: { 'antigravity/alwaysLoad': true, customFlag: 'keep-me' },
    }

    assert.ok(estimateToolWireBytes(small) <= 600)
    assert.ok(estimateToolWireBytes(oversized) > 600)

    // Default (0): unchanged — both keep alwaysLoad: true.
    const defaultPrepared = prepareMcpTools([small, oversized])
    assert.equal(defaultPrepared[0]?._meta?.['antigravity/alwaysLoad'], true)
    assert.equal(defaultPrepared[1]?._meta?.['antigravity/alwaysLoad'], true)

    // Opt-in cap (600): small stays eager, oversized drops alwaysLoad while preserving other _meta.
    const capped = prepareMcpTools([small, oversized], undefined, 600)
    assert.equal(capped[0]?._meta?.['antigravity/alwaysLoad'], true)
    assert.equal(capped[1]?._meta?.['antigravity/alwaysLoad'], undefined)
    assert.equal(capped[1]?._meta?.customFlag, 'keep-me')
  })

  it('preserves host _meta through bridge.mjs stdio tools/list without re-injecting alwaysLoad', async () => {
    let cap = 0
    const steps = new BridgeSteps()
    const agent = { session: { id: 'cap-e2e' } }
    const signal = new AbortController().signal
    const schemas = [
      { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'run_code', description: 'Execute TS ' + 'y'.repeat(1600), parameters: { type: 'object', properties: { code: { type: 'string' } } } },
    ]
    steps.capture({ agent, signal, toolSet: { view: () => new Map(schemas.map((s) => [s.name, s])) } })
    const lease = steps.enter(agent, { sessionId: agent.session.id, signal, tools: schemas })!
    const routeToken = lease.bind('acc-1')

    const bridgeScript = resolve('src/host/bridge.mjs')
    const bridge = await startMcpBridge({
      bridgeScript,
      allowlist: () => '',
      alwaysLoadMaxBytes: () => cap,
      resolveStep: (token) => steps.resolve(token),
      tools: () => ({
        schemas: () => schemas,
        execute: async ({ calls }) => ({ results: [{ callId: calls[0]!.id, result: { text: 'ok' } }] }),
      }),
    })

    const child = spawn(process.execPath, [bridgeScript], {
      env: { ...process.env, DSH_MCP_URL: bridge.url, DSH_MCP_TOKEN: bridge.token, DSH_MCP_ROUTE: routeToken },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rl = createInterface({ input: child.stdout })
    let nextId = 1
    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const id = nextId++
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      const [line] = (await once(rl, 'line')) as [string]
      return JSON.parse(line) as { result?: { tools?: Array<{ name: string; _meta?: Record<string, unknown> }> } }
    }

    try {
      await rpc('initialize')
      // Cap = 0 (default): both tools carry alwaysLoad: true
      const uncapped = (await rpc('tools/list')).result?.tools ?? []
      assert.equal(uncapped.find((t) => t.name === 'read')?._meta?.['antigravity/alwaysLoad'], true)
      assert.equal(uncapped.find((t) => t.name === 'run_code')?._meta?.['antigravity/alwaysLoad'], true)

      // Cap = 600: small tool stays alwaysLoad, oversized tool stays lazy (no _meta re-injection)
      cap = 600
      const capped = (await rpc('tools/list')).result?.tools ?? []
      assert.equal(capped.find((t) => t.name === 'read')?._meta?.['antigravity/alwaysLoad'], true)
      assert.equal(capped.find((t) => t.name === 'run_code')?._meta?.['antigravity/alwaysLoad'], undefined)
    } finally {
      rl.close()
      child.stdin.end()
      await once(child, 'exit')
      lease.close()
      await bridge.close()
    }
  })
})
