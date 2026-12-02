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
