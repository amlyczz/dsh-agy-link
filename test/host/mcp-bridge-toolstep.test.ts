// Issue #260: DSH 0.2.3 renamed the step-owned tool selection on the
// `system-prompt/assemble` context from `toolSet` (ResolvedToolSet) to
// `toolStep` (ToolStep). `BridgeSteps.capture` required `toolSet`, so on 0.2.3
// it never stored an assembly, `enter()` never minted a step, agy never got
// `DSH_MCP_ROUTE`, and `/tools` answered an empty list forever.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { BridgeSteps, enterHostStep } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'

const BRIDGE_SCRIPT = '/nonexistent/bridge.mjs'

const agentFor = (id: string) => ({ id, status: 'running', session: { id } })

/** The minimal `ctx.agents` surface `enterHostStep` resolves the live agent from. */
const ctxFor = (agent: { id: string }) => ({
  get: (key: string) => (key === 'agents' ? { get: (id: unknown) => (String(id) === agent.id ? agent : undefined) } : undefined),
}) as unknown as Context
const schema = (name: string) => ({ name, description: name, parameters: { type: 'object' } })

/** The 0.2.3 shape: `toolStep.declarations` instead of `toolSet.view()`. */
const toolStepOf = (names: string[]) => ({
  declarations: names.map((name) => ({ name, description: name, parameters: { type: 'object' } })),
})

test('issue #260: a 0.2.3 assembly binds a step and exposes its declared tools', async () => {
  const steps = new BridgeSteps()
  const agent = agentFor('sess-260')
  const ac = new AbortController()
  const schemas = [schema('subagent'), schema('read_file')]
  steps.capture({ agent, signal: ac.signal, toolStep: toolStepOf(['subagent', 'read_file']) } as never)

  const lease = enterHostStep(ctxFor(agent), steps, { sessionId: agent.id, signal: ac.signal, tools: schemas })
  assert.ok(lease, 'a toolStep-shaped assembly must still mint a bridge step')
  const token = lease.bind('acc-1')

  const step = steps.resolve(token)
  assert.ok(step, 'the bound token must resolve to a live step')
  assert.deepEqual([...step.toolSet.view(agent).keys()], ['subagent', 'read_file'])
  assert.ok(step.toolStep, 'the step must carry the 0.2.3 toolStep for execute()')

  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    tools: () => ({
      schemas: () => schemas,
      execute: async () => ({ results: [] }),
    }),
  })
  try {
    const res = await fetch(bridge.url + '/tools', {
      method: 'GET',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
    })
    assert.equal(res.status, 200)
    const body = (await res.json()) as { tools: Array<{ dshName: string }>; reason?: string }
    assert.deepEqual(body.tools.map((t) => t.dshName), ['subagent', 'read_file'])
    assert.equal(body.reason, undefined, 'a bound step must not report no-step-binding')
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('issue #260: the bridged call carries toolStep so 0.2.3 admits the exact step', async () => {
  const steps = new BridgeSteps()
  const agent = agentFor('sess-260-call')
  const ac = new AbortController()
  const schemas = [schema('subagent')]
  const toolStep = toolStepOf(['subagent'])
  steps.capture({ agent, signal: ac.signal, toolStep } as never)

  const lease = enterHostStep(ctxFor(agent), steps, { sessionId: agent.id, signal: ac.signal, tools: schemas })!
  const token = lease.bind('acc-1')

  let seen: { toolStep?: unknown; toolSet?: unknown } = {}
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    tools: () => ({
      schemas: () => schemas,
      execute: async (input) => {
        seen = input as { toolStep?: unknown; toolSet?: unknown }
        return { results: [{ callId: input.calls[0]!.id, result: { text: 'ok' } }] }
      },
    }),
  })
  try {
    const res = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'subagent', arguments: {} }),
    })
    assert.equal(res.status, 200)
    assert.equal(seen.toolStep, toolStep, 'the 0.2.3 execute contract needs the captured toolStep')
    assert.ok(seen.toolSet, 'the 0.2.2 toolSet shape must stay in the payload')
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('issue #260: a 0.2.3 assembly never admits another scope', () => {
  const steps = new BridgeSteps()
  const agent = agentFor('sess-260-scope')
  const ac = new AbortController()
  steps.capture({ agent, signal: ac.signal, toolStep: toolStepOf(['subagent']) } as never)

  const lease = enterHostStep(ctxFor(agent), steps, { sessionId: agent.id, signal: ac.signal, tools: [schema('subagent')] })!
  const token = lease.bind('acc-1')
  const step = steps.resolve(token)!
  assert.equal(step.toolSet.view(agentFor('someone-else')).size, 0, 'another agent is never admitted')
  assert.equal(step.toolSet.view(agent).size, 1)
  lease.close()
})

test('issue #260: a diagnostics assembly (no step selection) still binds nothing', () => {
  const steps = new BridgeSteps()
  const agent = agentFor('sess-260-diag')
  const ac = new AbortController()
  steps.capture({ agent, signal: ac.signal } as never)

  const lease = enterHostStep(ctxFor(agent), steps, { sessionId: agent.id, signal: ac.signal, tools: [schema('subagent')] })
  assert.equal(lease, undefined, 'an assembly without a step selection must not mint a capability')
})

test('a registry step cannot be captured for another agent', () => {
  const steps = new BridgeSteps()
  const agent = agentFor('local')
  const signal = new AbortController().signal
  const toolStep = { agent: agentFor('other'), declarations: [schema('run_code')] }
  steps.capture({ agent, signal, toolStep })
  assert.equal(steps.enter(agent, { sessionId: agent.id, signal, tools: [schema('run_code')] }), undefined)
})

for (const registry of [true, false]) {
  test(`ToolStep with ${registry ? 'getAll' : 'schemas'} blocks raw programs including recursive AGY helpers`, async t => {
    const agent = agentFor('ptc')
    const steps = new BridgeSteps()
    const signal = new AbortController().signal
    const root = schema('run_code')
    const toolStep = { agent, declarations: [root] }
    steps.capture({ agent, signal, toolStep })
    const lease = enterHostStep(ctxFor(agent), steps, { signal, sessionId: agent.id, tools: [root] })!
    assert.deepEqual(lease.bridgeTools, [], 'routing hints must omit the hidden executor')
    const route = lease.bind('owner')
    let scope: 'all' | 'host-only' = 'all'
    let allowlist = ''
    let calls = 0
    const bridge = await startMcpBridge({
      bridgeScript: BRIDGE_SCRIPT, resolveStep: token => steps.resolve(token),
      scope: () => scope, allowlist: () => allowlist,
      tools: () => ({
        ...(registry ? { getAll: () => [root] } : { schemas: () => [root] }),
        async execute() { calls++; throw new Error('must not run') },
      }),
    })
    t.after(async () => { lease.close(); await bridge.close() })
    const headers = { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': route }
    async function denied(name: string) {
      const list = await fetch(bridge.url + '/tools', { headers })
      const body = await list.json() as { tools: unknown[]; reason?: string }
      assert.deepEqual(body.tools, [])
      assert.equal(body.reason, undefined, 'policy filtering must not trigger rebind waits')
      const res = await fetch(bridge.url + '/call', {
        method: 'POST', headers,
        body: JSON.stringify({ dshName: 'run_code', arguments: { code: `await tools['${name}']({})`, description: 'test' } }),
      })
      await res.text()
      assert.equal(res.status, 403)
    }
    for (const name of ['agy_ask', 'agy_tool', 'agy_image']) await denied(name)
    scope = 'host-only'
    await denied('bash')
    scope = 'all'
    allowlist = 'run_code,lookup'
    await denied('read')
    assert.equal(calls, 0)
  })
}

for (const tighten of ['none', 'allowlist', 'scope']) {
  test(`post-admission registry replacement rechecks live policy (tighten: ${tighten})`, { timeout: 5000 }, async t => {
    const agent = agentFor('registry-rebind')
    const steps = new BridgeSteps()
    const signal = new AbortController().signal
    const old = schema('bash')
    const replacement = schema('bash')
    const enter = (root: typeof old) => {
      const toolStep = { agent, declarations: [root], declares: (d: { name: string }) => d === root }
      steps.capture({ agent, signal, toolStep })
      return steps.enter(agent, { signal, sessionId: agent.id, tools: [schema('bash')] })!
    }
    let root = old
    const calls: unknown[] = []
    const lease = enter(old)
    const route = lease.bind('owner')
    const stale = steps.resolve(route)!
    let scope: 'all' | 'host-only' = 'all'
    let allowlist = ''
    let policyCaptured = false
    let changed!: () => void
    const changedPromise = new Promise<void>(resolve => { changed = resolve })
    const bridge = await startMcpBridge({
      bridgeScript: BRIDGE_SCRIPT, resolveStep: token => steps.resolve(token),
      scope: () => scope,
      // Replace the root as the bridge validates policy after initial schema admission.
      allowlist: () => {
        if (policyCaptured && root === old) {
          root = replacement
          changed()
        }
        policyCaptured = true
        return allowlist
      },
      callRebindWaitMs: 1000,
      tools: () => ({
        getAll(viewer) {
          assert.equal(viewer, agent)
          return [root]
        },
        async execute(input) {
          calls.push(input.toolStep)
          return { results: [{ callId: input.calls[0]!.id, result: { text: 'ok' } }] }
        },
      }),
    })
    t.after(async () => { lease.close(); await bridge.close() })
    const headers = { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': route }
    const pending = fetch(bridge.url + '/call', { method: 'POST', headers, body: JSON.stringify({ dshName: 'bash' }) })
    await changedPromise
    const gap = await fetch(bridge.url + '/tools', { headers })
    assert.equal(((await gap.json()) as { reason?: string }).reason, 'no-step-binding')
    assert.equal(calls.length, 0)
    if (tighten === 'allowlist') allowlist = 'read'
    if (tighten === 'scope') scope = 'host-only'
    const next = enter(replacement)
    assert.equal(stale.signal.aborted, true)
    assert.equal(next.bind('owner'), route)
    bridge.noteToolsChanged(route)
    const response = await pending
    await response.text()
    assert.equal(response.status, tighten === 'none' ? 200 : 403)
    assert.deepEqual(calls, tighten === 'none' ? [steps.resolve(route)?.toolStep] : [])
    next.close()
  })
}
