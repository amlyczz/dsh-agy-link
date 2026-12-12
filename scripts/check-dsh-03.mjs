// Offline integration probe. Resolve the host's published packages separately
// from the development SDK so that both DSH generations can be tested.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { BridgeSteps } from '../src/host/bridge-steps.ts'
import { startMcpBridge } from '../src/host/mcp-bridge.ts'

if (!process.argv[2]) throw new Error('Pass a host directory with DSH 0.3 installed in node_modules')
const host = createRequire(resolve(process.argv[2], 'package.json'))
const load = name => import(pathToFileURL(host.resolve('@deepseek-ai/' + name)).href)
const { Context } = await load('cordis')
const { ToolsService, defineTool, projectToolSchema } = await load('dsh-tools')
const { NativeToolRegistry, ToolStep } = await load('dsh-tools/pipeline')
const { PtcToolRegistry } = await load('dsh-tool-registry-ptc')
assert.equal(host('@deepseek-ai/dsh-tools/package.json').version, '0.3.0-alpha.1')

for (const ptc of [false, true]) {
  const ctx = new Context()
  ctx.provide('systemPrompt', { tools() {} })
  ctx.provide('workingDirectory', { async ensure() { return process.cwd() } })
  const svc = new ToolsService(ctx)
  let calls = 0
  let programs = 0
  const runtime = {
    language: 'typescript', programFormat: 'function-body',
    resolve: req => ({ ...req, timeoutMs: 60_000 }),
    async run() { programs++; throw new Error('unexpected program') },
    async release() {},
  }
  const root = ptc ? new PtcToolRegistry(ctx, { name: 'run_code', runtime }) : new NativeToolRegistry()
  svc.setRoot(root)
  const helpers = ['agy_ask', 'agy_image', 'agy_tool']
  for (const name of ['lookup', ...helpers]) {
    svc.register(defineTool({
      name, description: name, parameters: {},
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      execute: async () => { calls++; return 'fixture-ok' },
    }))
  }
  const agent = { ctx, id: 'fixture', session: { id: 'fixture', append() {} } }
  const toolStep = ToolStep.capture(svc, agent)
  if (ptc) assert.deepEqual(root.bindings(agent, toolStep).map(t => t.name), ['lookup', ...helpers])
  const steps = new BridgeSteps()
  const signal = new AbortController().signal
  steps.capture({ agent, signal, toolStep })
  const tools = toolStep.declarations.map(t => projectToolSchema(t, true))
  const lease = steps.enter(agent, { signal, sessionId: agent.id, tools })
  const token = lease.bind('test')
  const bridge = await startMcpBridge({
    bridgeScript: '/unused.mjs', tools: () => svc, allowlist: () => '', resolveStep: t => steps.resolve(t),
  })
  const headers = { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token }
  async function call(dshName, args = {}) {
    const res = await fetch(bridge.url + '/call', { headers, method: 'POST', body: JSON.stringify({ dshName, arguments: args }) })
    const body = await res.json()
    return { status: res.status, body }
  }
  try {
    const list = await (await fetch(bridge.url + '/tools', { headers })).json()
    assert.deepEqual(list.tools.map(t => t.dshName), ptc ? [] : ['lookup'])
    assert.equal(list.reason, undefined)
    for (const name of helpers) {
      assert.equal((await call(name)).status, 400)
      assert.equal((await call('run_code', { code: `await tools['${name}']({})`, description: 'fixture' })).status, 403)
    }
    assert.equal(programs, 0)
    assert.equal(calls, 0)
    if (!ptc) {
      assert.equal((await call('lookup')).body.text, 'fixture-ok')
      svc.guard(exec => exec.name === 'lookup' ? 'denied by fixture' : undefined)
      const denied = await call('lookup')
      assert.equal(denied.status, 422)
      assert.match(denied.body.error, /denied by fixture/)
      assert.equal(calls, 1)
    }
    console.log('DSH 0.3.0-alpha.1', ptc ? 'PTC' : 'native', 'passed')
  } finally {
    lease.close()
    await bridge.close()
    await ctx.fiber.dispose()
  }
}
