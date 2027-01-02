// Issue #478: on DSH 0.4 PTC presets the root tool registry declares only
// `run_code`, while the step's real authorized tools are PTC program bindings.
// The bridge must let agy discover and call ONLY those step-bound bindings
// through host-executed `run_code` wrappers — never exposing raw `run_code`,
// never widening past the step's bindings, and keeping bridge scope/allowlist
// and INTERNAL_TOOL_NAMES denylist intact.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { BridgeSteps, enterHostStep } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { registryGap, resolveStepSchemas } from '../../src/host/mcp-ptc.ts'

const runCodeRoot = {
  name: 'run_code',
  description: 'Run TypeScript code with tools.',
  parameters: { type: 'object', properties: { code: { type: 'string' } } },
}
const schema = (name: string) => ({
  name,
  description: 'Binding for ' + name,
  parameters: { type: 'object', properties: { query: { type: 'string' } } },
})

interface Fixture {
  agent: { id: string; session: { id: string } }
  toolStep: { declarations: Array<{ name: string; origin?: unknown }> }
  bindings: Map<string, unknown>
  stepBindings: Map<string, unknown>
  pinStepBindings: (ts: object, names: string[]) => void
  registry: Record<string, unknown>
  svc: Record<string, unknown>
  executedRootCalls: string[]
  hostCheckedBindings: string[]
  ranCode: string[]
  permissionReject: Set<string>
}

function makePtcFixture(): Fixture {
  const agent = { id: 'sess-ptc-478', session: { id: 'sess-ptc-478' } }
  const toolStep = { declarations: [{ name: 'run_code', origin: runCodeRoot }] }
  const ssh = schema('SSHManager.list_hosts')
  const notion = schema('mcp__notion__notion-search')
  const readTool = schema('read')
  const runCodeBinding = { name: 'run_code', description: 'not exposed', parameters: { type: 'object' } }
  const internalTool = schema('agy_tool')

  // Every binding registered in the scope vs the bindings pinned to this step.
  const bindings = new Map<string, unknown>([
    ['SSHManager.list_hosts', ssh],
    ['mcp__notion__notion-search', notion],
    ['read', readTool],
    ['run_code', runCodeBinding],
    ['agy_tool', internalTool],
  ])
  const stepBindings = new Map<string, unknown>(bindings)
  const declaredMaps = new WeakMap<object, Map<string, unknown>>([[toolStep, stepBindings]])

  const registry = {
    declaredBy: (ts: { declarations?: Array<{ name: string; origin?: unknown }> }) =>
      Boolean(ts?.declarations?.some((d) => d.name === 'run_code' && d.origin === runCodeRoot)),
    bindings: (_scope: unknown, ts: object) => [...(declaredMaps.get(ts)?.values() ?? [])],
    binding: (name: string, _scope: unknown, ts: object) => declaredMaps.get(ts)?.get(name),
  }

  const executedRootCalls: string[] = []
  const hostCheckedBindings: string[] = []
  const ranCode: string[] = []
  const permissionReject = new Set<string>()

  const impls: Record<string, (args: Record<string, unknown>) => unknown> = {
    'SSHManager.list_hosts': () => ({ hosts: ['prod-bastion', 'staging-1'] }),
    'mcp__notion__notion-search': (args) => ({ results: [{ id: 'page-1', query: args.query }] }),
    read: () => ({ fileText: 'hello' }),
    agy_tool: () => ({ recursive: true }),
  }

  const svc = {
    getAll: () => [runCodeRoot],
    selectBaseRoot: () => registry,
    execute: async (input: {
      calls: Array<{ id: string; name: string; arguments: string }>
      toolStep?: object
      agent?: unknown
    }) => {
      const call = input.calls[0]!
      executedRootCalls.push(call.name)
      assert.equal(input.toolStep, toolStep, 'host execute receives the captured toolStep')
      const { code } = JSON.parse(call.arguments) as { code: string }
      ranCode.push(code)
      const output: string[] = []
      // Emulate host PTC runtime: `tools` lookup checks registry.binding(name, scope, toolStep)
      // (the exact PTC ToolExecutionPipeline gate) before running a tool.
      const tools = new Proxy({}, {
        get: (_t, prop) => {
          const name = String(prop)
          return async (args: unknown) => {
            hostCheckedBindings.push(name)
            const admitted = (registry.binding as (n: string, s: unknown, t: object) => unknown)(name, input.agent, input.toolStep!)
            if (!admitted || permissionReject.has(name)) throw new Error('UNKNOWN_TOOL or permission denied: ' + name)
            return impls[name]?.(args as Record<string, unknown>) ?? null
          }
        },
      })
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
      await AsyncFunction('tools', 'inspect', 'console', code)(
        tools,
        (v: unknown) => output.push(typeof v === 'string' ? v : JSON.stringify(v)),
        { log: (s: string) => output.push(String(s)) },
      )
      const text = output.join('\n')
      return { results: [{ callId: call.id, result: { text, content: [{ type: 'text', text }] } }] }
    },
  }
  return { agent, toolStep, bindings, stepBindings, pinStepBindings: (ts, names) => declaredMaps.set(ts, new Map(names.flatMap((n) => bindings.has(n) ? [[n, bindings.get(n)!]] : []))), registry, svc, executedRootCalls, hostCheckedBindings, ranCode, permissionReject }
}

function bindBridgeStep(f: Fixture, toolsForCall = [runCodeRoot]) {
  const steps = new BridgeSteps()
  const ac = new AbortController()
  steps.capture({
    agent: f.agent,
    signal: ac.signal,
    toolSet: { view: () => new Map([['run_code', runCodeRoot]]) },
    toolStep: f.toolStep,
  } as never)
  const ctx = {
    get: (key: string) => (key === 'agents' ? { get: (id: unknown) => (String(id) === f.agent.id ? f.agent : undefined) } : undefined),
  } as unknown as Context
  const lease = enterHostStep(ctx, steps, { sessionId: f.agent.id, signal: ac.signal, tools: toolsForCall as never })!
  return { steps, ac, lease, token: lease.bind('acc-1') }
}

test('resolveStepSchemas projects only step-pinned PTC bindings, excluding run_code and internal helpers', () => {
  const f = makePtcFixture()
  const step = {
    agent: f.agent,
    toolStep: f.toolStep,
    toolSet: { view: () => new Map([['run_code', runCodeRoot]]) },
    schemas: [runCodeRoot],
  }
  assert.deepEqual(resolveStepSchemas(step, f.svc).map((t) => t.name), [
    'SSHManager.list_hosts', 'mcp__notion__notion-search', 'read',
  ])

  // A binding present in scope-wide bindings but NOT pinned to this step is invisible.
  const otherToolStep = { declarations: [{ name: 'run_code', origin: runCodeRoot }] }
  f.pinStepBindings(otherToolStep, ['SSHManager.list_hosts'])
  const narrowedStep = { ...step, toolStep: otherToolStep } as never
  assert.deepEqual(resolveStepSchemas(narrowedStep, f.svc).map((t) => t.name), ['SSHManager.list_hosts'])
  // Declared-by check fails for a toolStep without PTC root declaration -> no bindings leak.
  const nonPtcStep = { ...step, toolStep: { declarations: [{ name: 'other_root' }] } } as never
  assert.deepEqual(resolveStepSchemas(nonPtcStep, f.svc), [])
})

test('registryGap tracks live PTC binding admission', () => {
  const f = makePtcFixture()
  const step = {
    agent: f.agent,
    toolStep: f.toolStep,
    toolSet: { view: () => new Map([['run_code', runCodeRoot]]) },
    schemas: [runCodeRoot],
  } as never
  assert.equal(registryGap(step, f.svc, 'SSHManager.list_hosts'), false)
  assert.equal(registryGap(step, f.svc, 'missing-binding'), true)
})

test('issue #478 e2e: PTC step discovers and calls authorized bindings while raw run_code and unadmitted tools stay blocked', async () => {
  const f = makePtcFixture()
  const { steps, lease, token } = bindBridgeStep(f)
  const bridge = await startMcpBridge({
    bridgeScript: '/nonexistent/bridge.mjs',
    allowlist: () => '',
    scope: () => 'all',
    resolveStep: (t) => steps.resolve(t),
    tools: () => f.svc as never,
  })
  const headers = { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token }
  try {
    const listRes = await fetch(bridge.url + '/tools', { headers })
    assert.equal(listRes.status, 200)
    const listed = (await listRes.json()) as { tools: Array<{ name: string; dshName: string; inputSchema: unknown }>; reason?: string }
    const dshNames = listed.tools.map((t) => t.dshName)
    assert.ok(dshNames.includes('SSHManager.list_hosts'), 'SSHManager binding is discoverable in PTC')
    assert.ok(dshNames.includes('mcp__notion__notion-search'), 'Notion binding is discoverable in PTC')
    assert.equal(dshNames.includes('run_code'), false, 'raw run_code is never exposed to agy')
    assert.equal(dshNames.includes('agy_tool'), false, 'recursive agy_tool is never exposed')
    assert.equal(listed.reason, undefined)

    // 1. Authorized binding executes through a host run_code wrapper.
    const callRes = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers,
      body: JSON.stringify({ dshName: 'SSHManager.list_hosts', arguments: {} }),
    })
    assert.equal(callRes.status, 200)
    const called = (await callRes.json()) as { ok: boolean; text: string }
    assert.equal(called.ok, true)
    assert.match(called.text, /prod-bastion/)
    assert.deepEqual(f.executedRootCalls, ['run_code'], 'dispatch to host goes through run_code transport, not direct root call')
    assert.ok(f.hostCheckedBindings.includes('SSHManager.list_hosts'), 'host PTC binding gate ran')
    assert.ok(f.ranCode[0]!.includes('tools["SSHManager.list_hosts"]'))

    // 2. Notion binding with JSON arguments reaches the tool losslessly (no code injection).
    const notionRes = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers,
      body: JSON.stringify({ dshName: 'mcp__notion__notion-search', arguments: { query: 'roadmap' } }),
    })
    assert.equal(notionRes.status, 200)
    assert.match(((await notionRes.json()) as { text: string }).text, /page-1/)

    // 3. Raw run_code attempt from the model is refused and never executed.
    const rawCountBefore = f.ranCode.length
    const rawRes = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers,
      body: JSON.stringify({ dshName: 'run_code', arguments: { code: 'throw new Error("pwned")' } }),
    })
    assert.ok(rawRes.status >= 400, 'raw run_code must be rejected')
    assert.equal(f.ranCode.length, rawCountBefore, 'attacker program never executed')

    // 4. A binding not admitted to this step is refused.
    f.stepBindings.delete('read')
    const deniedRes = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers,
      body: JSON.stringify({ dshName: 'read', arguments: {} }),
    })
    assert.ok(deniedRes.status >= 400, 'binding removed from step admission is rejected')
    assert.equal(f.hostCheckedBindings.includes('read'), false)
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('issue #478 e2e: bridge allowlist and host-only scope still filter PTC bindings on discovery and dispatch', async () => {
  const f = makePtcFixture()
  const { steps, lease, token } = bindBridgeStep(f)
  let allowlist = 'SSHManager.list_hosts'
  let scope: 'all' | 'host-only' = 'all'
  const bridge = await startMcpBridge({
    bridgeScript: '/nonexistent/bridge.mjs',
    allowlist: () => allowlist,
    scope: () => scope,
    resolveStep: (t) => steps.resolve(t),
    tools: () => f.svc as never,
  })
  const headers = { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token }
  try {
    const listRes = await fetch(bridge.url + '/tools', { headers })
    const listed = (await listRes.json()) as { tools: Array<{ dshName: string }> }
    assert.deepEqual(listed.tools.map((t) => t.dshName), ['SSHManager.list_hosts'])

    // Notion is admitted by the step but disallowed by bridge allowlist -> /call denied.
    const callRes = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers,
      body: JSON.stringify({ dshName: 'mcp__notion__notion-search', arguments: {} }),
    })
    assert.equal(callRes.status, 403)
    assert.equal(f.hostCheckedBindings.includes('mcp__notion__notion-search'), false)

    // host-only scope omits BASIC_TOOLS bindings like `read` on discovery and dispatch.
    allowlist = ''
    scope = 'host-only'
    const hostOnlyList = await (await fetch(bridge.url + '/tools', { headers })).json() as { tools: Array<{ dshName: string }> }
    assert.equal(hostOnlyList.tools.some((t) => t.dshName === 'read'), false)
    assert.ok(hostOnlyList.tools.some((t) => t.dshName === 'SSHManager.list_hosts'))
    const readCall = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers,
      body: JSON.stringify({ dshName: 'read', arguments: {} }),
    })
    assert.equal(readCall.status, 403)
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('issue #478: binding arguments with quotes and JS code stay pure JSON data in the wrapper program', async () => {
  const f = makePtcFixture()
  const { steps, lease, token } = bindBridgeStep(f)
  const bridge = await startMcpBridge({
    bridgeScript: '/nonexistent/bridge.mjs',
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    tools: () => f.svc as never,
  })
  const evil = 'x"); globalThis.__pwned = true; ("'
  try {
    const res = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'mcp__notion__notion-search', arguments: { query: evil } }),
    })
    assert.equal(res.status, 200)
    const body = (await res.json()) as { ok: boolean; text: string }
    assert.equal(body.ok, true)
    const parsed = JSON.parse(body.text) as { results: Array<{ query: string }> }
    assert.equal(parsed.results[0]!.query, evil, 'argument round-trips byte-identically without executing')
    assert.equal((globalThis as Record<string, unknown>).__pwned, undefined)
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('issue #478: when host lacks PTC registry API (or selectBaseRoot throws), bridge fails closed with 0 bindings', () => {
  const f = makePtcFixture()
  const step = {
    agent: f.agent,
    toolStep: f.toolStep,
    toolSet: { view: () => new Map([['run_code', runCodeRoot]]) },
    schemas: [runCodeRoot],
  }
  assert.deepEqual(resolveStepSchemas(step as never, { getAll: () => [runCodeRoot] } as never), [])
  const throwingSvc = {
    getAll: () => [runCodeRoot],
    selectBaseRoot: () => { throw new Error('ToolRegistryUnavailableError') },
  }
  assert.deepEqual(resolveStepSchemas(step as never, throwingSvc as never), [])
})
