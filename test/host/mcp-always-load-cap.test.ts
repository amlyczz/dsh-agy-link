import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { describe, it } from 'node:test'
import { resolve } from 'node:path'
import { resolveConfig } from '../../src/common/config.ts'
import { BridgeSteps } from '../../src/host/bridge-steps.ts'
import { acpMcpServer, mcpServerKey, startMcpBridge, type McpBridge } from '../../src/host/mcp-bridge.ts'
import { AGY_MCP_EAGER_TOKEN_BUDGET, estimateMcpToolsTokens, estimateToolWireBytes, prepareMcpTools, type McpToolDef } from '../../src/host/mcp-schema.ts'
import { createLazyMcpCapability, supportsLazyMcpTools } from '../../src/host/mcp-toolbox.ts'
import { handleRoutingConfigChange } from '../../src/host/routing-sync.ts'
import { validateConfigValue } from '../../src/transport/http/routes/config.ts'

const bridgeScript = resolve('src/host/bridge.mjs')
const alwaysLoad = (tool: McpToolDef) => tool._meta?.['antigravity/alwaysLoad'] === true
const schema = (name: string, description = name, prose = '') => ({
  name, description,
  parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['fast', 'slow'], description: prose } }, required: ['mode'] },
})
const schemaWithLargeEnum = (name: string, bytes = 60_000) => ({
  name, description: name,
  parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['x'.repeat(bytes)] } } },
})

function deferredVersion() {
  let resolve!: (version: string) => void
  const promise = new Promise<string>(done => { resolve = done })
  return { promise, resolve }
}

async function withBridgeStdio(bridge: McpBridge, route: string, run: (rpc: (
  method: string, params?: Record<string, unknown>,
) => Promise<{ result?: { tools?: McpToolDef[]; content?: Array<{ type: string; text: string }> }; error?: { code: number } }>) => Promise<void>, serverKey?: string) {
  const child = spawn(process.execPath, [bridgeScript], {
    env: { ...process.env, DSH_MCP_URL: bridge.url, DSH_MCP_TOKEN: bridge.token, DSH_MCP_ROUTE: route, DSH_MCP_SERVER_KEY: serverKey },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const closed = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let nextId = 1
  try {
    await run(async (method, params = {}) => {
      const id = nextId++
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      const line = await lines.next()
      assert.equal(line.done, false, 'bridge exited before replying')
      const response = JSON.parse(line.value)
      assert.equal(response.id, id)
      return response
    })
  } finally {
    child.stdin.end()
    await closed
  }
}

describe('mcpAlwaysLoadMaxBytes opt-in cap', { concurrency: true }, () => {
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

  it('keeps opted-in and frequently used tools eager when the per-tool cap is off and defers oversized tools when it is on', () => {
    const small: McpToolDef = {
      name: 'grep',
      dshName: 'grep',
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
    const capped = prepareMcpTools([small, oversized], 300, 600, undefined, true)
    assert.equal(capped[0]?._meta?.['antigravity/alwaysLoad'], true)
    assert.equal(capped[1]?._meta?.['antigravity/alwaysLoad'], undefined)
    assert.equal(capped[1]?._meta?.customFlag, 'keep-me')
  })

  it('lists the complete large catalog and calls deferred tools through stdio', async () => {
    let cap = 0
    const steps = new BridgeSteps()
    const agent = { session: { id: 'cap-e2e' } }
    const signal = new AbortController().signal
    const properties = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
      'parameter_' + i, { type: 'string', description: 'Value for parameter ' + i },
    ]))
    const schemas = [
      { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'run_code', description: 'Execute TS ' + 'y'.repeat(1600), parameters: { type: 'object', properties: { code: { type: 'string' } } } },
      { name: 'bash', description: 'Run a shell command', parameters: { type: 'object', properties: {} } },
      { name: 'write', description: 'Write a file', parameters: {
        type: 'object', properties: { path: { type: 'string', description: 'Workspace path' } }, required: ['path'],
      } },
      { name: 'send_message', description: 'Send a message', parameters: { type: 'object', properties: {} } },
      ...Array.from({ length: 233 }, (_, i) => ({
        name: 'plugin_tool_' + i,
        description: 'Plugin tool ' + i,
        parameters: { type: 'object', properties },
      })),
      {
        name: 'update_team_brief',
        description: 'Update the team brief',
        parameters: { type: 'object', properties: { ...properties, brief: { type: 'string' } }, required: ['brief'] },
      },
    ]
    steps.capture({ agent, signal, toolSet: { view: () => new Map(schemas.map((s) => [s.name, s])) } })
    const lease = steps.enter(agent, { sessionId: agent.session.id, signal, tools: schemas })!
    const routeToken = lease.bind('acc-1')

    const bridge = await startMcpBridge({
      bridgeScript,
      allowlist: () => '',
      alwaysLoadMaxBytes: () => cap,
      resolveStep: (token) => steps.resolve(token),
      tools: () => ({
        schemas: () => schemas,
        execute: async ({ calls }) => ({ results: [{ callId: calls[0]!.id, result: { text: calls[0]!.name } }] }),
      }),
    })

    try {
      await withBridgeStdio(bridge, routeToken, async rpc => {
        await rpc('initialize')
        const uncapped = (await rpc('tools/list')).result?.tools ?? []
        assert.deepEqual(uncapped.map(t => t.name), schemas.map(t => t.name))
        const eager = uncapped.filter(alwaysLoad)
        assert.deepEqual(eager.map(t => t.name), ['read', 'run_code', 'send_message'])
        assert.deepEqual(uncapped.map(t => t.inputSchema), schemas.map(s => s.parameters))
        assert.ok(estimateMcpToolsTokens(eager) <= AGY_MCP_EAGER_TOKEN_BUDGET)
        const brief = uncapped.find(t => t.name === 'update_team_brief')!
        assert.equal(brief.description, 'Update the team brief')
        assert.deepEqual(brief.inputSchema, schemas.at(-1)!.parameters)
        for (const [name, args] of [['bash', {}], ['write', { path: 'note.txt' }], ['send_message', { message: 'hello' }], ['update_team_brief', { brief: 'done' }]]) {
          const response = await rpc('tools/call', { name, arguments: args })
          assert.deepEqual(response.result?.content, [{ type: 'text', text: name }])
        }
        assert.equal((await rpc('tools/call', { name: 'unadmitted_tool' })).error?.code, -32602)

        cap = 600
        const capped = (await rpc('tools/list')).result?.tools ?? []
        assert.deepEqual(capped.map(t => t.name), schemas.map(t => t.name))
        assert.equal(capped.find((t) => t.name === 'read')?._meta?.['antigravity/alwaysLoad'], true)
        assert.equal(capped.find((t) => t.name === 'run_code')?._meta?.['antigravity/alwaysLoad'], undefined)
      })
    } finally {
      lease.close()
      await bridge.close()
    }
  })
})

describe('lazy MCP bridge', { concurrency: true }, () => {
it('notifies connected bridges when mcpEagerTools changes', () => {
  let notifications = 0
  handleRoutingConfigChange({ bridgeState: { bridge: { noteToolsChanged: () => { notifications++ } } } } as never, 'mcpEagerTools', 'read')
  assert.equal(notifications, 1)
})

it('notifies connected bridges when mcpNativeWeb changes', () => {
  let notifications = 0
  handleRoutingConfigChange({ bridgeState: { bridge: { noteToolsChanged: () => { notifications++ } } } } as never, 'mcpNativeWeb', true)
  assert.equal(notifications, 1)
})

it('pins extra eager tools and publishes a de-duplicated split report', async t => {
  const steps = new BridgeSteps()
  const schemas = [schema('read'), schema('mcp__work__create_ticket')]
  const agent = { session: { id: 'eager-pin-session' } }
  const signal = new AbortController().signal
  steps.capture({ agent, signal, toolSet: { view: () => new Map(schemas.map(item => [item.name, item])) } })
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal, tools: schemas })!
  const route = lease.bind('acc-1')
  const logs: string[] = []
  const bridge = await startMcpBridge({
    bridgeScript,
    allowlist: () => '',
    eagerTools: () => 'mcp__work__create_ticket',
    lazyMcpTools: () => true,
    resolveStep: token => steps.resolve(token),
    tools: () => ({ schemas: () => schemas, execute: async () => ({}) }),
    log: message => logs.push(message),
  })
  t.after(async () => { lease.close(); await bridge.close() })
  const headers = { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': route }
  const first = await fetch(bridge.url + '/tools', { headers }).then(res => res.json()) as { tools: McpToolDef[] }
  assert.equal(first.tools.find(tool => tool.dshName === 'mcp__work__create_ticket')?._meta?.['antigravity/alwaysLoad'], true)
  assert.ok(bridge.toolReport?.()?.eager.includes('mcp__work__create_ticket'))
  const logCount = logs.length
  await fetch(bridge.url + '/tools', { headers })
  assert.equal(logs.length, logCount, 'identical splits are not logged again')
})

it('isolates discovery and parallel stdio calls across eight sessions on one bridge', { timeout: 12_000 }, async t => {
  const steps = new BridgeSteps()
  const bridge = await startMcpBridge({
    bridgeScript, allowlist: () => '', resolveStep: route => steps.resolve(route),
    tools: () => ({
      schemas: () => [],
      execute: async ({ calls, agent }) => {
        const session = (agent as { session: { id: string } }).session.id
        return { results: calls.map(call => ({ callId: call.id, result: { text: session + ':' + call.name } })) }
      },
    }),
  })
  t.after(() => bridge.close())
  const longName = 'inspect_' + 'workspace'.repeat(10)
  const sessions = Array.from({ length: 8 }, (_, i) => {
    const id = 'session-' + i
    const agent = { session: { id } }
    const privateTool = i === 0 ? 'update_team_charter' : `member_${i}_report`
    const schemas = [schema(longName), schema(privateTool)]
    steps.capture({ agent, signal: t.signal, toolSet: { view: scope => scope === agent ? new Map(schemas.map(tool => [tool.name, tool])) : new Map() } })
    const lease = steps.enter(agent, { sessionId: id, signal: t.signal, tools: schemas }, undefined, bridge.noteToolsChanged)!
    const route = lease.bind('same-account')
    t.after(() => { lease.close() })
    const server = acpMcpServer(bridge, route, mcpServerKey(bridge.port, id))
    return { id, route, privateTool, server }
  })
  assert.equal(new Set(sessions.map(({ server }) => server.name)).size, 8)
  await Promise.all(sessions.map(({ id, route, privateTool, server }) => withBridgeStdio(bridge, route, async rpc => {
    assert.ok((await rpc('initialize')).result)
    const { tools } = (await rpc('tools/list')).result!
    assert.equal(tools?.length, 2)
    const [long, own] = tools!
    assert.equal(`mcp_${server.name}_${long!.name}`.length, 64)
    assert.equal(own?.name, privateTool)
    assert.deepEqual((await rpc('tools/call', { name: long!.name })).result?.content, [{ type: 'text', text: `${id}:${longName}` }])
    assert.deepEqual((await rpc('tools/call', { name: privateTool })).result?.content, [{ type: 'text', text: `${id}:${privateTool}` }])
    const other = id === 'session-0' ? 'member_1_report' : 'update_team_charter'
    assert.equal((await rpc('tools/call', { name: other })).error?.code, -32602)
  }, server.name)))

  const { route } = sessions[0]!
  const base = mcpServerKey(bridge.port)
  for (const serverKey of [undefined, base, `${base}-abcdef`, `${base}-0123456789abcdef`, `${base}-NOT-HEX`, `dsh-tools-${bridge.port + 1}-abcdef`]) {
    const headers = { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': route,
      ...(serverKey === undefined ? {} : { 'x-dsh-server-key': serverKey }) }
    const response = await fetch(bridge.url + '/tools', { headers })
    assert.equal(response.status, 200)
    const { tools } = await response.json() as { tools: McpToolDef[] }
    const effectiveKey = serverKey === base || serverKey?.startsWith(base + '-') && /-[a-f0-9]{4,16}$/.test(serverKey)
      ? serverKey : sessions[0]!.server.name
    assert.equal(`mcp_${effectiveKey}_${tools[0]!.name}`.length, 64)
  }
})

it('keeps native preload bytes stable as a large external MCP catalog changes', { timeout: 10_000 }, async t => {
  const native = ['send_message', 'update_team_charter', 'team_schedule_create', 'tool_search']
    .map(name => schema(name, name, 'Detailed DSH argument description.'))
  const external = Array.from({ length: 150 }, (_, i) => schema(
    `mcp__${i % 2 === 0 ? 'gefei' : 'chrome'}__tool_${i}`, 'External MCP tool', 'External argument documentation. '.repeat(32),
  ))
  const externalDeclarations = external.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters }))
  assert.ok(estimateMcpToolsTokens(externalDeclarations) > 25_000)
  let schemas = native
  const bridge = await startMcpBridge({
    bridgeScript, allowlist: () => '', lazyMcpTools: () => supportsLazyMcpTools('1.5.26'),
    tools: () => ({ schemas: () => schemas,
      execute: async ({ calls }) => ({ results: calls.map(call => ({ callId: call.id, result: { text: call.name } })) }) }),
  })
  t.after(() => bridge.close())
  await withBridgeStdio(bridge, '', async rpc => {
    const list = async () => (await rpc('tools/list')).result!.tools!
    const baseline = await list()
    assert.deepEqual(baseline.map(tool => tool.name), native.map(tool => tool.name))
    assert.deepEqual(baseline.map(tool => tool.inputSchema), native.map(tool => tool.parameters))
    assert.deepEqual(baseline.filter(alwaysLoad).map(t => t.name), ['send_message', 'tool_search'])
    const preloadBytes = Buffer.from(JSON.stringify(baseline.filter(alwaysLoad)))

    schemas = [native[0]!, ...external.slice(0, 75), ...native.slice(1), ...external.slice(75)]
    const mixed = await list()
    assert.deepEqual(mixed.map(tool => tool.name), schemas.map(tool => tool.name))
    assert.ok(preloadBytes.equals(Buffer.from(JSON.stringify(mixed.filter(alwaysLoad)))), 'preload bytes after adding external tools')
    const externalByName = new Map(mixed.map(tool => [tool.name, tool]))
    for (const tool of external) {
      const listed = externalByName.get(tool.name)!
      assert.equal(listed._meta?.['antigravity/alwaysLoad'], undefined)
      assert.deepEqual(listed.inputSchema, tool.parameters)
    }
    for (const { name } of [external[0]!, external[75]!, external[149]!]) {
      assert.deepEqual((await rpc('tools/call', { name, arguments: { mode: 'fast' } })).result?.content, [{ type: 'text', text: name }])
    }

    schemas = schemas.filter(tool => tool !== external[0] && tool !== external[149])
    const afterRemoval = await list()
    assert.equal(afterRemoval.length, mixed.length - 2)
    assert.ok(preloadBytes.equals(Buffer.from(JSON.stringify(afterRemoval.filter(alwaysLoad)))), 'preload bytes after removing external tools')
  })
})

it('uses the legacy budget until AGY can call a catalog with zero eager tools', { timeout: 10_000 }, async t => {
  const legacyCatalog = [schemaWithLargeEnum('mcp__ext__oversized'), schema('read'), schema('mcp__ext__small')]
  let schemas = legacyCatalog
  let version: string | null = null
  let cap = 0
  const bridge = await startMcpBridge({
    bridgeScript, allowlist: () => '', lazyMcpTools: () => supportsLazyMcpTools(version),
    alwaysLoadMaxBytes: () => cap,
    tools: () => ({ schemas: () => schemas,
      execute: async ({ calls }) => ({ results: calls.map(call => ({ callId: call.id, result: { text: call.name } })) }) }),
  })
  t.after(() => bridge.close())
  const list = () => fetch(bridge.url + '/tools', { headers: { authorization: 'Bearer ' + bridge.token } })
  const essentials = [schemaWithLargeEnum('read'), schemaWithLargeEnum('send_message')]
  for (version of [null, '1.5.25']) {
    cap = 0
    schemas = legacyCatalog
    const pruned = await list()
    assert.equal(pruned.status, 200)
    const { tools } = await pruned.json() as { tools: McpToolDef[] }
    assert.deepEqual(tools.map(tool => tool.name), ['read', 'mcp__ext__small'])
    assert.ok(tools.every(alwaysLoad))

    schemas = essentials
    const overflow = await list()
    assert.equal(overflow.status, 503)
    const error = await overflow.json() as { error: string; tools: number; tokens: number; limit: number }
    assert.equal(error.error, 'AGY_MCP_BUDGET_EXCEEDED')
    assert.equal(error.tools, essentials.length)
    assert.ok(error.tokens > error.limit)

    cap = 600
    schemas = legacyCatalog
    const capped = await list()
    assert.equal(capped.status, 200)
    const { tools: kept } = await capped.json() as { tools: McpToolDef[] }
    assert.deepEqual(kept.map(tool => tool.dshName), legacyCatalog.map(tool => tool.name))
    assert.deepEqual(kept.filter(alwaysLoad).map(tool => tool.dshName), ['read', 'mcp__ext__small'])
    assert.deepEqual(kept[0]?.inputSchema, legacyCatalog[0]?.parameters)
  }

  cap = 0
  schemas = essentials
  version = '1.5.26'
  bridge.noteToolsChanged()
  await withBridgeStdio(bridge, '', async rpc => {
    const tools = (await rpc('tools/list')).result?.tools ?? []
    assert.deepEqual(tools.map(tool => tool.name), essentials.map(tool => tool.name))
    assert.equal(tools.some(alwaysLoad), false)
    for (const [i, tool] of tools.entries()) {
      assert.deepEqual(tool.inputSchema, essentials[i]!.parameters)
      assert.deepEqual((await rpc('tools/call', { name: tool.name })).result?.content, [{ type: 'text', text: tool.name }])
    }
  })
})

it('cold start skips unbound routes and shares the version probe across first tool lists', { timeout: 8_000 }, async t => {
  const expected = [schema('send_message'), ...Array.from({ length: 150 }, (_, i) => schemaWithLargeEnum(`mcp__ext__tool_${i}`, 1_000))]
  const makeStep = (id: string, schemas: typeof expected) => ({ agent: { session: { id } }, signal: t.signal, schemas,
    toolSet: { view: () => new Map(schemas.map(tool => [tool.name, tool])) } })
  const steps = new Map([['route-a', makeStep('a', expected)], ['route-b', makeStep('b', expected)]])
  const pendingVersion = deferredVersion()
  let probes = 0
  let checks = 0
  let bothChecking!: () => void
  const checking = new Promise<void>(resolve => { bothChecking = resolve })
  const capability = createLazyMcpCapability({ version: () => null,
    resolveVersion: () => { probes++; return pendingVersion.promise } })
  const bridge = await startMcpBridge({
    bridgeScript, allowlist: () => '', resolveStep: route => steps.get(route),
    lazyMcpTools: () => {
      const decision = capability()
      if (++checks === 2) bothChecking()
      return decision
    },
    tools: () => ({ schemas: () => [], execute: async () => undefined }),
  })
  t.after(() => bridge.close())
  const list = (route: string, method = 'GET') => fetch(bridge.url + '/tools', {
    method, headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': route }, signal: t.signal,
  })
  const unbound = await list('unbound')
  assert.equal(unbound.status, 200)
  const unboundBody = await unbound.json() as { tools: unknown[]; epoch: number; reason?: string; diagnostic?: unknown }
  assert.deepEqual(
    { tools: unboundBody.tools, epoch: unboundBody.epoch, reason: unboundBody.reason },
    { tools: [], epoch: 0, reason: 'no-step-binding' },
  )
  assert.ok(unboundBody.diagnostic, 'issue #403: an unbound answer carries a read-only diagnostic')
  assert.equal(checks, 0)
  assert.equal(probes, 0)

  const requests = [list('route-a'), list('route-b', 'POST')]
  await checking
  const replacement = [...expected, schema('new_step_tool')]
  steps.set('route-a', makeStep('a', replacement))
  bridge.noteToolsChanged('route-a')
  pendingVersion.resolve('1.5.27')
  const responses = await Promise.all(requests)
  assert.equal(probes, 1)
  for (const [i, response] of responses.entries()) {
    assert.equal(response.status, 200)
    const { tools, epoch } = await response.json() as { tools: McpToolDef[]; epoch: number }
    assert.deepEqual(tools.map(tool => tool.dshName), (i === 0 ? replacement : expected).map(tool => tool.name))
    assert.deepEqual(tools.filter(alwaysLoad).map(tool => tool.dshName), ['send_message'])
    assert.equal(epoch, i === 0 ? 1 : 0)
    assert.deepEqual(tools[150]!.inputSchema, expected[150]!.parameters)
  }
})

for (const failure of ['throw', 'reject'] as const) {
  it(`a capability ${failure} falls back to the legacy overflow response`, async t => {
    const bridge = await startMcpBridge({
      bridgeScript, allowlist: () => '',
      lazyMcpTools: () => {
        if (failure === 'throw') throw new Error('unexpected capability error')
        return Promise.reject(new Error('unexpected capability rejection'))
      },
      tools: () => ({ schemas: () => [schemaWithLargeEnum('read')], execute: async () => undefined }),
    })
    t.after(() => bridge.close())
    const list = await fetch(bridge.url + '/tools', { headers: { authorization: 'Bearer ' + bridge.token } })
    assert.equal(list.status, 503)
    assert.equal((await list.json() as { error: string }).error, 'AGY_MCP_BUDGET_EXCEEDED')
  })
}

it('an expired cold-start probe falls back, then a late version publishes the lazy catalog', { timeout: 8_000 }, async t => {
  const pendingVersion = deferredVersion()
  let version: string | null = null
  let probes = 0
  const oversized = schemaWithLargeEnum('read')
  const bridge = await startMcpBridge({
    bridgeScript, allowlist: () => '',
    lazyMcpTools: createLazyMcpCapability({ version: () => version, timeoutMs: 25,
      resolveVersion: async () => {
        probes++
        version = await pendingVersion.promise
        bridge.noteToolsChanged()
        return version
      },
    }),
    tools: () => ({ schemas: () => [oversized], execute: async () => undefined }),
  })
  t.after(() => bridge.close())
  const get = (path: string) => fetch(bridge.url + path, { headers: { authorization: 'Bearer ' + bridge.token }, signal: t.signal })
  const first = await get('/tools')
  assert.equal(first.status, 503)
  assert.equal((await first.json() as { error: string }).error, 'AGY_MCP_BUDGET_EXCEEDED')
  const epoch = bridge.toolsEpoch()
  const changed = get('/tools/wait?epoch=' + epoch)
  pendingVersion.resolve('1.5.27')
  assert.deepEqual(await (await changed).json(), { epoch: epoch + 1 })
  const retry = await get('/tools')
  assert.equal(retry.status, 200)
  const catalog = await retry.json() as { tools: McpToolDef[]; epoch: number }
  assert.equal(catalog.epoch, epoch + 1)
  assert.deepEqual(catalog.tools, [{ name: 'read', dshName: 'read', description: 'read', inputSchema: oversized.parameters }])
  assert.equal(probes, 1)
})

for (const [mode, entryNames] of [
  ['Standard', ['send_message']],
  ['PTC', ['run_code', 'send_message']],
  ['Deferred', ['tool_search', 'defer_execute_tool', 'send_message']],
] as const) {
  it(`${mode} keeps full native and external schemas across toolset changes`, async t => {
    const entries = entryNames.map(name => schema(name))
    const verbose = '详细说明。'.repeat(6_000)
    const write = schema('write', 'Write a file', verbose)
    const grep = schema('grep', 'Search the workspace', verbose)
    const external = schema('mcp__ext__verbose', 'External tool', verbose)
    const common = [external, write, ...entries]
    let schemas = common
    const executions: Array<{ name: string; arguments: string }> = []
    const agent = { session: { id: 'mode-test' } }
    const signal = new AbortController().signal
    const bridge = await startMcpBridge({
      bridgeScript, allowlist: () => '', lazyMcpTools: () => supportsLazyMcpTools('1.5.26'),
      resolveStep: token => token === 'mode-route' ? {
        agent, signal, schemas: mode === 'PTC' ? [entries[0]!] : schemas,
        toolSet: { view: scope => scope === agent ? new Map(schemas.map(tool => [tool.name, tool])) : new Map() },
      } : undefined,
      tools: () => ({
        schemas: scope => scope === agent ? schemas : [],
        execute: async ({ calls }) => {
          executions.push(...calls)
          return { results: calls.map(call => ({ callId: call.id, result: { text: 'ok' } })) }
        },
      }),
    })
    t.after(() => bridge.close())
    const headers = { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'mode-route' }
    const list = async () => {
      const res = await fetch(bridge.url + '/tools', { headers })
      assert.equal(res.status, 200)
      const { tools } = await res.json() as { tools: McpToolDef[] }
      assert.deepEqual(tools.map(tool => tool.dshName), schemas.map(tool => tool.name))
      assert.deepEqual(tools.map(tool => tool.inputSchema), schemas.map(tool => tool.parameters))
      assert.deepEqual(tools.map(tool => tool.description), schemas.map(tool => tool.description))
      assert.ok(estimateMcpToolsTokens(tools.filter(alwaysLoad)) <= AGY_MCP_EAGER_TOKEN_BUDGET)
      return tools
    }
    assert.deepEqual((await list()).filter(alwaysLoad).map(t => t.dshName), [...entryNames])

    // An oversized default-eager tool defers intact; the later smaller entries still fit.
    schemas = [grep, ...common]
    assert.deepEqual((await list()).filter(alwaysLoad).map(t => t.dshName), [...entryNames])
    const call = await fetch(bridge.url + '/call', {
      method: 'POST', headers, body: JSON.stringify({ dshName: external.name, arguments: { mode: 'fast' } }),
    })
    assert.equal(call.status, 200)
    assert.equal((await call.json() as { ok: boolean }).ok, true)
    assert.equal(executions[0]?.name, mode === 'PTC' ? 'run_code' : external.name)
    if (mode === 'PTC') assert.match(executions[0]!.arguments, /mcp__ext__verbose/)
  })
}

it('forwards explicit external MCP metadata from the admitted DSH definition over HTTP', async t => {
  const tool = schema('mcp__docs__lookup')
  const meta = { 'antigravity/alwaysLoad': true, 'docs/source': 'catalog' }
  const disabled = { ...schema('read'), _meta: { 'antigravity/alwaysLoad': false } }
  const agent = { session: { id: 'external-metadata' } }
  const step = { agent, signal: t.signal, schemas: [tool, disabled],
    toolSet: { view: () => new Map([[tool.name, { ...tool, _meta: meta }], [disabled.name, disabled]]) } }
  const bridge = await startMcpBridge({ bridgeScript, allowlist: () => '',
    resolveStep: route => route === 'bound-step' ? step : undefined,
    tools: () => ({ schemas: () => [tool, disabled], execute: async () => ({}) }),
  })
  t.after(() => bridge.close())
  const response = await fetch(bridge.url + '/tools', { headers: {
    authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'bound-step',
  } })
  assert.equal(response.status, 200)
  const { tools } = await response.json() as { tools: McpToolDef[] }
  assert.deepEqual(tools.map(tool => tool._meta), [meta, disabled._meta])
  assert.deepEqual(tools.filter(alwaysLoad).map(tool => tool.dshName), [tool.name])
})
})
