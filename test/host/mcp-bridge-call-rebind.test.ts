// Issue #291: with DSH 0.2.2, a parallel bridged call can land between
// `/tools` (admitted) and `/call` exactly when the previous step's toolSet was
// disposed, so `/call` resolved no step and answered 403 even though the next
// step binds milliseconds later.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { request as httpRequest } from 'node:http'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'

const schema = (name: string) => ({ name, description: name, parameters: { type: 'object' } })
const agent = { session: { id: 'sess-291' } }

type FakeStep = {
  agent: { session: { id: string } }
  signal: AbortSignal
  schemas: Array<{ name: string; description: string; parameters: { type: string } }>
  toolSet: { view: (scope?: unknown) => ReadonlyMap<string, unknown> }
  admittedNames: string[]
}

function fakeStep(names: string[], signal: AbortSignal): FakeStep {
  const entries = names.map((n) => [n, schema(n)] as const)
  return {
    agent,
    signal,
    schemas: names.map(schema),
    toolSet: { view: () => new Map(entries) },
    admittedNames: [...names].sort(),
  }
}

function bridgeWith(resolveStep: () => never, waitMs: number) {
  return startMcpBridge({
    bridgeScript: '/nonexistent/bridge.mjs',
    allowlist: () => '',
    resolveStep,
    callRebindWaitMs: waitMs,
    tools: () => ({
      schemas: () => [schema('mcp__github__list_commits')],
      execute: async (payload: unknown) => ({
        results: [{ callId: (payload as { calls: Array<{ id: string }> }).calls[0]!.id, result: { content: [{ type: 'text', text: 'ok' }] } }],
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

test('issue #297: a step disposed while the body is being read still completes', async () => {
  const controller = new AbortController()
  let live = true
  let rebindAt = 0
  const oldStep = (): FakeStep => fakeStep(['mcp__github__list_commits'], controller.signal)
  let current: FakeStep | undefined = oldStep()
  const resolveStep = () => {
    if (live) return current
    if (Date.now() >= rebindAt) {
      current = fakeStep(['mcp__github__list_commits'], controller.signal)
      live = true
      return current
    }
    return undefined
  }
  const bridge = await startMcpBridge({
    bridgeScript: '/nonexistent/bridge.mjs',
    allowlist: () => '',
    resolveStep: resolveStep as never,
    callRebindWaitMs: 800,
    tools: () => ({
      schemas: () => [schema('mcp__github__list_commits')],
      execute: async (payload: unknown) => {
        const p = payload as { calls: Array<{ id: string }>; toolSet?: { view: () => ReadonlyMap<string, unknown> } }
        if (p.toolSet && p.toolSet.view().size === 0) throw new Error('Error: unknown tool "mcp__github__list_commits"')
        const calls = p.calls
        return { results: [{ callId: calls[0]!.id, result: { content: [{ type: 'text', text: 'ok' }] } }] }
      },
    }),
  })
  try {
    // Dispose the old step AFTER the request headers arrive but BEFORE the body
    // ends, i.e. inside the readJsonBody window.
    const disposed = current as FakeStep
    const request = httpRequest(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'route-297' },
    })
    const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
      request.on('response', (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c) => { body += c })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      request.on('error', reject)
    })
    request.write('{"dshName":"mcp__github__list_commits",')
    await new Promise((r) => setTimeout(r, 60))
    live = false
    rebindAt = Date.now() + 60
    ;(disposed as unknown as { toolSet: { view: () => Map<string, unknown> } }).toolSet = { view: () => new Map() }
    request.end('"arguments":{}}')
    const result = await response
    assert.equal(result.status, 200, 'the call must survive a dispose during body read: ' + result.body)
    assert.match(result.body, /"ok":true/)
  } finally {
    await bridge.close()
  }
})

test('issue #297: an UNKNOWN_TOOL thrown by dispatch is retried once after a rebind', async () => {
  const controller = new AbortController()
  let executions = 0
  let bound = false
  let rebindAt = 0
  let currentStep: FakeStep | undefined
  const resolveStep = () => {
    if (!bound && Date.now() >= rebindAt && rebindAt > 0) bound = true
    currentStep = bound ? fakeStep(['mcp__github__list_commits'], controller.signal) : undefined
    return currentStep
  }
  const bridge = await startMcpBridge({
    bridgeScript: '/nonexistent/bridge.mjs',
    allowlist: () => '',
    resolveStep: resolveStep as never,
    callRebindWaitMs: 800,
    tools: () => ({
      schemas: () => [schema('mcp__github__list_commits')],
      execute: async (payload: unknown) => {
        const p = payload as { calls: Array<{ id: string }> }
        executions += 1
        if (executions === 1) {
          // First dispatch hits the disposed set, like DSH's Tools.executable():
          // the set is already closed when ToolNotFoundError is raised.
          if (currentStep) currentStep.toolSet = { view: () => new Map() }
          rebindAt = Date.now() + 60
          throw new Error('Error: unknown tool "mcp__github__list_commits"')
        }
        return { results: [{ callId: p.calls[0]!.id, result: { content: [{ type: 'text', text: 'ok' }] } }] }
      },
    }),
  })
  try {
    // Bind a step so the request passes /call validation, then let the first
    // dispatch dispose it (the fake execute above flips the rebind timer).
    bound = true
    const res = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'route-297b' },
      body: JSON.stringify({ dshName: 'mcp__github__list_commits', arguments: {} }),
    })
    const body = (await res.json()) as { ok?: boolean }
    assert.equal(res.status, 200, 'the retry must complete: ' + JSON.stringify(body))
    assert.equal(executions, 2, 'the tool body ran once and was retried once')
  } finally {
    await bridge.close()
  }
})
