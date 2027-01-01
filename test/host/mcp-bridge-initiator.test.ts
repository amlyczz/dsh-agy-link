import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, it } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { BridgeSteps, enterHostStep } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { EventMapper } from '../../src/provider/mapper/event-mapper.ts'

const BRIDGE_SCRIPT = '/nonexistent/bridge.mjs'

function makeAgentsService() {
  const store = new AsyncLocalStorage<object | undefined>()
  const registry = new Map<string, object>()
  return {
    registry,
    service: {
      get: (id: unknown) => registry.get(String(id)),
      currentInitiator: () => store.getStore(),
      withInitiator: <T>(agent: unknown, operation: () => T): T => store.run(agent as object, operation),
    },
  }
}

describe('MCP bridge initiator boundary (goal tools)', () => {
  it('re-establishes ctx.agents.withInitiator across HTTP /call for a validated live step', async () => {
    const { registry, service: agents } = makeAgentsService()
    const agent = { id: 'sess-goal', status: 'running', session: { id: 'sess-goal' } }
    registry.set(agent.id, agent)

    const steps = new BridgeSteps()
    const ac = new AbortController()
    const schemas = [
      { name: 'get_goal', description: 'Read current goal', parameters: { type: 'object' } },
      { name: 'update_goal', description: 'Update current goal', parameters: { type: 'object' } },
    ]
    steps.capture({ agent, signal: ac.signal, toolSet: { view: () => new Map(schemas.map((s) => [s.name, s])) } })

    const ctx = { get: (k: string) => (k === 'agents' ? agents : undefined) } as unknown as Context
    const lease = agents.withInitiator(agent, () =>
      enterHostStep(ctx, steps, { sessionId: agent.id, signal: ac.signal, tools: schemas }),
    )
    assert.ok(lease, 'enterHostStep should issue a live lease inside the driver initiator')
    const routeToken = lease.bind('acc-1')

    const bridge = await startMcpBridge({
      bridgeScript: BRIDGE_SCRIPT,
      allowlist: () => '',
      resolveStep: (token) => steps.resolve(token),
      tools: () => ({
        schemas: () => schemas,
        execute: async ({ agent: caller, calls }) => {
          const call = calls[0]!
          if (agents.get(agent.id) !== caller || agents.currentInitiator() !== caller) {
            return {
              results: [{
                callId: call.id,
                result: { isError: true, text: 'Error: goal tools require the exact live calling agent inside its active driver' },
              }],
            }
          }
          return {
            results: [{ callId: call.id, result: { text: JSON.stringify({ ok: true, tool: call.name }) } }],
          }
        },
      }),
    })

    try {
      const res = await fetch(bridge.url + '/call', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': routeToken },
        body: JSON.stringify({ dshName: 'get_goal', arguments: {} }),
      })
      assert.equal(res.status, 200)
      const body = (await res.json()) as { ok: boolean; text: string }
      assert.equal(body.ok, true)
      assert.equal(JSON.parse(body.text).tool, 'get_goal')

      // Replacing the registered agent prevents re-entering a stale initiator.
      registry.set(agent.id, { id: 'sess-goal', status: 'running', session: { id: 'sess-goal' } })
      const staleRes = await fetch(bridge.url + '/call', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': routeToken },
        body: JSON.stringify({ dshName: 'get_goal', arguments: {} }),
      })
      assert.equal(staleRes.status, 422)
      const staleBody = (await staleRes.json()) as { ok: boolean; error: string }
      assert.match(staleBody.error, /exact live calling agent inside its active driver/)
    } finally {
      lease.close()
      await bridge.close()
    }
  })

  it('never mints an initiator boundary outside an active driver or for legacy header fallback', async () => {
    const { registry, service: agents } = makeAgentsService()
    const agent = { id: 'sess-untrusted', status: 'running', session: { id: 'sess-untrusted' } }
    registry.set(agent.id, agent)

    const steps = new BridgeSteps()
    const ac = new AbortController()
    const schemas = [{ name: 'get_goal', description: 'Read current goal', parameters: { type: 'object' } }]
    steps.capture({ agent, signal: ac.signal, toolSet: { view: () => new Map(schemas.map((s) => [s.name, s])) } })

    const ctx = { get: (k: string) => (k === 'agents' ? agents : undefined) } as unknown as Context
    // Called OUTSIDE agents.withInitiator: currentInitiator() is undefined.
    const outsideLease = enterHostStep(ctx, steps, { sessionId: agent.id, signal: ac.signal, tools: schemas })
    assert.ok(outsideLease)
    const outsideToken = outsideLease.bind('acc-1')
    assert.equal(steps.resolve(outsideToken)?.runInInitiator, undefined)
    outsideLease.close()

    // Legacy fallback (no resolveStep / no x-dsh-route) must not get an initiator.
    let observedInitiator: unknown = 'unset'
    const bridge = await startMcpBridge({
      bridgeScript: BRIDGE_SCRIPT,
      allowlist: () => '',
      resolveAgent: () => agent,
      tools: () => ({
        schemas: () => schemas,
        execute: async ({ calls }) => {
          observedInitiator = agents.currentInitiator()
          return { results: [{ callId: calls[0]!.id, result: { text: 'ok' } }] }
        },
      }),
    })
    try {
      const res = await fetch(bridge.url + '/call', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-session': agent.id },
        body: JSON.stringify({ dshName: 'get_goal', arguments: {} }),
      })
      assert.equal(res.status, 200)
      assert.equal(observedInitiator, undefined)
    } finally {
      await bridge.close()
    }
  })
})

describe('EventMapper live goal re-check at turn end', () => {
  it('degrades to no boundary when the agents registry cannot be read (disposed), instead of failing the step', () => {
    // DSH's `currentInitiator()` throws once the agents service is disposed. This
    // path used to never touch that service; a boundary we cannot verify must
    // simply not be minted, and the step must still be issued.
    const agent = { id: 'sess-disposed', status: 'running', session: { id: 'sess-disposed' } }
    const agents = {
      get: () => agent,
      currentInitiator: (): unknown => {
        throw new Error('agents service disposed')
      },
      withInitiator: <T>(_a: unknown, operation: () => T): T => operation(),
    }
    const steps = new BridgeSteps()
    const ac = new AbortController()
    const schemas = [{ name: 'get_goal', description: 'Read current goal', parameters: { type: 'object' } }]
    steps.capture({ agent, signal: ac.signal, toolSet: { view: () => new Map(schemas.map((s) => [s.name, s])) } })
    const ctx = { get: (k: string) => (k === 'agents' ? agents : undefined) } as unknown as Context
    const lease = enterHostStep(ctx, steps, { sessionId: agent.id, signal: ac.signal, tools: schemas })
    assert.ok(lease, 'the step is still issued; only the initiator boundary is unavailable')
    assert.equal(steps.resolve(lease.bind('acc-1'))?.runInInitiator, undefined)
  })

  it('skips synthetic update_goal when the goal was already transitioned mid-turn via MCP', () => {
    let liveGoal: { goalId: string; revision: number } | null = null
    const mapper = new EventMapper({
      runId: 'run-1',
      cutOnTool: false,
      goalContext: { goalId: 'goal-1', revision: 1 },
      resolveGoalContext: () => liveGoal,
      supportsGoalUpdate: 'direct',
    })
    const chunks = [...mapper.map({ type: 'result', text: 'Done', conversationId: 'c1', usage: {} } as never, 0)]
    assert.equal(chunks.some((c) => c.type === 'block-end' && c.block.type === 'tool-call'), false)
    const finish = chunks[chunks.length - 1] as { type: string; reason: { kind: string } }
    assert.equal(finish.type, 'finish')
    assert.equal(finish.reason.kind, 'stop')
  })

  it('uses the latest revision if the goal was edited mid-turn and stays active', () => {
    const mapper = new EventMapper({
      runId: 'run-2',
      cutOnTool: false,
      goalContext: { goalId: 'goal-1', revision: 1 },
      resolveGoalContext: () => ({ goalId: 'goal-1', revision: 3 }),
      supportsGoalUpdate: 'direct',
    })
    const chunks = [...mapper.map({ kind: 'result', ok: true, response: 'Done\n<!-- GOAL_COMPLETE -->', conversationId: 'c1', usage: {} } as never, 0)]
    const callBlock = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.ok(callBlock && callBlock.type === 'block-end' && callBlock.block.type === 'tool-call', 'expected synthetic update_goal tool-call')
    assert.equal(callBlock.block.name, 'update_goal')
    assert.equal(JSON.parse(callBlock.block.arguments).revision, 3)
  })

  it('never synthesizes update_goal on a direct human turn even when resolveGoalContext returns an active goal', () => {
    const mapper = new EventMapper({
      runId: 'run-3',
      cutOnTool: false,
      goalContext: null,
      resolveGoalContext: () => ({ goalId: 'goal-1', revision: 1 }),
      supportsGoalUpdate: 'direct',
    })
    const chunks = [...mapper.map({ type: 'result', text: 'Hi', conversationId: 'c1', usage: {} } as never, 0)]
    assert.equal(chunks.some((c) => c.type === 'block-end' && c.block.type === 'tool-call'), false)
  })
})
