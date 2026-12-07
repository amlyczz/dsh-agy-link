// Issue #291: with DSH 0.2.2, a parallel bridged call can land between
// `/tools` (admitted) and `/call` exactly when the previous step's toolSet was
// disposed, so `/call` resolved no step and answered 403 even though the next
// step binds milliseconds later.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'

const schema = (name: string) => ({ name, description: name, parameters: { type: 'object' } })
const agent = { session: { id: 'sess-291' } }

function fakeStep(names: string[], signal: AbortSignal) {
  const entries = names.map((n) => [n, schema(n)] as const)
  return {
    agent,
    signal,
    schemas: names.map(schema),
    toolSet: { view: () => new Map(entries) },
    admittedNames: [...names].sort(),
  } as never
}

function bridgeWith(resolveStep: () => never, waitMs: number) {
  return startMcpBridge({
    bridgeScript: '/nonexistent/bridge.mjs',
    allowlist: () => '',
    resolveStep,
    callRebindWaitMs: waitMs,
    tools: () => ({
      schemas: () => [schema('mcp__github__list_commits')],
      execute: async (payload: { calls: Array<{ id: string }> }) => ({
        results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'ok' }] } }],
      }),
    }),
  })
}

test('issue #291: a /call in the dispose window waits for the next step instead of failing', async () => {
  const controller = new AbortController()
  let ready = false
  const bridge = await bridgeWith((() => (ready ? fakeStep(['mcp__github__list_commits'], controller.signal) : undefined)) as never, 800)
  try {
    const timer = setTimeout(() => { ready = true }, 80)
    const res = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'route-291' },
      body: JSON.stringify({ dshName: 'mcp__github__list_commits', arguments: {} }),
    })
    clearTimeout(timer)
    const body = (await res.json()) as { ok?: boolean }
    assert.equal(res.status, 200, 'the call must survive the transient no-step-binding window')
    assert.equal(body.ok, true)
  } finally {
    await bridge.close()
  }
})

test('issue #291: a permanently unbound route still fails, after the bounded wait', async () => {
  const bridge = await bridgeWith((() => undefined) as never, 120)
  try {
    const started = Date.now()
    const res = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'route-dead' },
      body: JSON.stringify({ dshName: 'mcp__github__list_commits', arguments: {} }),
    })
    assert.equal(res.status, 403)
    assert.ok(Date.now() - started >= 100, 'it must have waited for the bounded window')
    assert.ok(Date.now() - started < 2_000, 'but not forever')
  } finally {
    await bridge.close()
  }
})
