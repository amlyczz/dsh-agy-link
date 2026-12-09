// Acceptance tests for reverse MCP bridge flight recorder & abort attribution (Proposal ③).
// Verifies that:
//  1. A normal step continuation handoff does NOT falsely abort an in-flight call.
//  2. An active user/turn abort stops BOTH in-flight and PTC-queued calls promptly
//     with `abortSource === 'user_turn_abort'`.
//  3. HTTP client disconnect, narrowed toolset revoke, and non-handoff lease close
//     each resolve to their own distinct `abortSource`.
//  4. Stage timings (`bodyReadMs`, `rebindWaitMs`, `queueWaitMs`, `executeMs`, `totalMs`)
//     and correlation IDs (`callId`, `stepId`, `leaseId`) are captured accurately.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeSteps } from '../../src/host/bridge-steps.ts'
import { startMcpBridge, type BridgeCallTraceRecord } from '../../src/host/mcp-bridge.ts'
import { RunRecording } from '../../src/host/recording.ts'

const BRIDGE_SCRIPT = '/nonexistent/bridge.mjs'
const schema = (name: string) => ({ name, description: name, parameters: { type: 'object' } })
const toolStepOf = (names: string[]) => ({
  declarations: names.map((name) => ({ name, description: name, parameters: { type: 'object' } })),
})

function abortableWork(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('aborted before start'))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('tool call aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

test('acceptance ③-1: normal step handoff keeps in-flight call alive with abortSource=none and handoff=true', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-acc-handoff' } }
  const turnAbort = new AbortController()
  const names = ['working_directory']
  const schemas = names.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(names) } as never)

  const rec = new RunRecording('run-acc-handoff')
  const lease1 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  const token = lease1.bind('acc-1')
  lease1.hold(rec.whenSettled())
  lease1.close()

  const traces: BridgeCallTraceRecord[] = []
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    onTrace: (t) => traces.push(t),
    tools: () => ({
      schemas: () => schemas,
      execute: async (payload) => {
        await abortableWork(150, payload.signal)
        return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'ok-after-handoff' }] } }] }
      },
    }),
  })
  try {
    const inFlight = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'working_directory', arguments: {} }),
    })

    await new Promise((r) => setTimeout(r, 40))
    steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(names) } as never)
    const lease2 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
    lease2.resume()

    const res = await inFlight
    const body = (await res.json()) as { ok?: boolean; text?: string }
    assert.equal(res.status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.text, 'ok-after-handoff')

    assert.equal(traces.length, 1)
    const tr = traces[0]!
    assert.match(tr.callId, /^agy-mcp-/)
    assert.equal(tr.outcome, 'ok')
    assert.equal(tr.abortSource, 'none')
    assert.equal(tr.stepHandoffDuringCall, true)
    assert.equal(tr.initialStepId, 'step-1')
    assert.equal(tr.initialLeaseId, 'lease-1')
    assert.ok(tr.timings.executeMs >= 100, `expected executeMs >= 100, got ${tr.timings.executeMs}`)
    assert.equal(bridge.recentTraces().length, 1)

    lease2.close()
  } finally {
    rec.settle(null)
    await bridge.close()
  }
})

test('acceptance ③-2: active user turn abort stops in-flight call promptly and tags user_turn_abort', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-acc-turn-abort' } }
  const turnAbort = new AbortController()
  const names = ['web_search']
  const schemas = names.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(names) } as never)

  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  const token = lease.bind('acc-1')

  const traces: BridgeCallTraceRecord[] = []
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    onTrace: (t) => traces.push(t),
    tools: () => ({
      schemas: () => schemas,
      execute: async (payload) => {
        await abortableWork(5_000, payload.signal)
        return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'never' }] } }] }
      },
    }),
  })
  try {
    const reqPromise = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'web_search', arguments: { queries: ['test'] } }),
    })

    await new Promise((r) => setTimeout(r, 40))
    const cancelStarted = performance.now()
    turnAbort.abort(new Error('user clicked stop'))

    const res = await reqPromise
    const stopLatencyMs = performance.now() - cancelStarted
    assert.equal(res.status, 422)
    assert.ok(stopLatencyMs < 250, `expected prompt cancellation (<250ms), took ${stopLatencyMs.toFixed(1)}ms`)

    assert.equal(traces.length, 1)
    const tr = traces[0]!
    assert.equal(tr.outcome, 'aborted')
    assert.equal(tr.abortSource, 'user_turn_abort')
    assert.match(tr.abortDetail ?? '', /user clicked stop/i)
    assert.equal(tr.initialStepId, 'step-1')
    assert.equal(tr.initialLeaseId, 'lease-1')
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('acceptance ③-3: active user turn abort immediately cancels a PTC call waiting in queue', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-acc-ptc-queue-abort' } }
  const turnAbort = new AbortController()
  const toolNames = ['web_search', 'memory_search']
  const ptcSchemas = [schema('run_code')]
  const fullSchemas = toolNames.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(toolNames) } as never)

  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: ptcSchemas })!
  const token = lease.bind('acc-1')

  const traces: BridgeCallTraceRecord[] = []
  let firstStarted!: () => void
  const firstStartedP = new Promise<void>((r) => { firstStarted = r })
  let releaseFirst!: () => void
  const holdFirstP = new Promise<void>((r) => { releaseFirst = r })

  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    onTrace: (t) => traces.push(t),
    tools: () => ({
      schemas: () => fullSchemas,
      execute: async (payload) => {
        // First call intentionally takes 300ms to unwind after signal abort;
        // the queued second call MUST NOT wait for the first call to unwind.
        firstStarted()
        await holdFirstP
        if (payload.signal.aborted) throw new Error('first call aborted')
        return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'first-done' }] } }] }
      },
    }),
  })
  try {
    const call1 = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'web_search', arguments: { queries: ['a'] } }),
    })
    await firstStartedP

    // Call 2 enters the serialized PTC queue behind Call 1.
    const call2 = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'memory_search', arguments: { query: 'b' } }),
    })
    await new Promise((r) => setTimeout(r, 40))

    const cancelStarted = performance.now()
    turnAbort.abort(new Error('user aborted queued ptc'))

    const res2 = await call2
    const cancelLatencyMs = performance.now() - cancelStarted
    assert.equal(res2.status, 422)
    assert.ok(cancelLatencyMs < 200, `queued PTC call must abort promptly (<200ms), took ${cancelLatencyMs.toFixed(1)}ms`)

    releaseFirst()
    await call1

    const trace2 = traces.find((t) => t.dshName === 'memory_search')
    assert.ok(trace2, 'expected trace record for queued call 2')
    assert.equal(trace2.executionMode, 'ptc')
    assert.equal(trace2.outcome, 'aborted')
    assert.equal(trace2.abortSource, 'user_turn_abort')
    assert.ok(trace2.timings.queueWaitMs >= 20, `expected queueWaitMs >= 20, got ${trace2.timings.queueWaitMs}`)
    assert.equal(trace2.attempts, 0, 'aborted while queued, never dispatched')
  } finally {
    releaseFirst()
    lease.close()
    await bridge.close()
  }
})

test('acceptance ③-4: HTTP client disconnect attributes http_client_abort (distinct from user_turn_abort)', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-acc-http-abort' } }
  const turnAbort = new AbortController()
  const names = ['web_fetch']
  const schemas = names.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(names) } as never)

  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  const token = lease.bind('acc-1')

  let resolveTrace!: (tr: BridgeCallTraceRecord) => void
  const traceP = new Promise<BridgeCallTraceRecord>((r) => { resolveTrace = r })
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    onTrace: (t) => resolveTrace(t),
    tools: () => ({
      schemas: () => schemas,
      execute: async (payload) => {
        await abortableWork(5_000, payload.signal)
        return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'never' }] } }] }
      },
    }),
  })
  try {
    const httpAbort = new AbortController()
    const reqP = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'web_fetch', arguments: { url: 'https://example.com' } }),
      signal: httpAbort.signal,
    }).catch(() => undefined)

    await new Promise((r) => setTimeout(r, 40))
    httpAbort.abort()
    await reqP

    const tr = await traceP
    assert.equal(turnAbort.signal.aborted, false, 'turn remains alive on client disconnect')
    assert.equal(tr.outcome, 'aborted')
    assert.equal(tr.abortSource, 'http_client_abort')
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('acceptance ③-5: toolset narrowing attributes step_toolset_changed', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-acc-narrow' } }
  const turnAbort = new AbortController()
  const names = ['web_search', 'memory_search']
  const schemas = names.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(names) } as never)

  const rec = new RunRecording('run-acc-narrow')
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  const token = lease.bind('acc-1')
  lease.hold(rec.whenSettled())
  lease.close()

  const traces: BridgeCallTraceRecord[] = []
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    onTrace: (t) => traces.push(t),
    tools: () => ({
      schemas: () => schemas,
      execute: async (payload) => {
        await abortableWork(5_000, payload.signal)
        return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'never' }] } }] }
      },
    }),
  })
  try {
    const reqP = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'web_search', arguments: { queries: ['x'] } }),
    })

    await new Promise((r) => setTimeout(r, 40))
    steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(['memory_search']) } as never)

    const res = await reqP
    assert.equal(res.status, 422)
    assert.equal(traces.length, 1)
    assert.equal(traces[0]!.outcome, 'aborted')
    assert.equal(traces[0]!.abortSource, 'step_toolset_changed')
  } finally {
    rec.settle(null)
    await bridge.close()
  }
})

test('acceptance ③-6: non-handoff lease close attributes lease_closed', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-acc-lease-close' } }
  const turnAbort = new AbortController()
  const names = ['web_search']
  const schemas = names.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(names) } as never)

  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  const token = lease.bind('acc-1')

  const traces: BridgeCallTraceRecord[] = []
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    onTrace: (t) => traces.push(t),
    tools: () => ({
      schemas: () => schemas,
      execute: async (payload) => {
        await abortableWork(5_000, payload.signal)
        return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'never' }] } }] }
      },
    }),
  })
  try {
    const reqP = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'web_search', arguments: { queries: ['y'] } }),
    })

    await new Promise((r) => setTimeout(r, 40))
    lease.close()

    const res = await reqP
    assert.equal(res.status, 422)
    assert.equal(traces.length, 1)
    assert.equal(traces[0]!.outcome, 'aborted')
    assert.equal(traces[0]!.abortSource, 'lease_closed')
  } finally {
    await bridge.close()
  }
})

test('acceptance ③-7: parallel PTC calls record queueWaitMs separately from executeMs with zero false aborts', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-acc-ptc-timings' } }
  const turnAbort = new AbortController()
  const names = ['working_directory', 'memory_search', 'todo_write']
  const ptcSchemas = [schema('run_code')]
  const fullSchemas = names.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(names) } as never)

  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: ptcSchemas })!
  const token = lease.bind('acc-1')

  const traces: BridgeCallTraceRecord[] = []
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    onTrace: (t) => traces.push(t),
    tools: () => ({
      schemas: () => fullSchemas,
      execute: async (payload) => {
        await abortableWork(50, payload.signal)
        return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'done' }] } }] }
      },
    }),
  })
  try {
    const reqs = names.map((name) =>
      fetch(bridge.url + '/call', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
        body: JSON.stringify({ dshName: name, arguments: {} }),
      }),
    )
    const responses = await Promise.all(reqs)
    for (const r of responses) assert.equal(r.status, 200)

    assert.equal(traces.length, 3)
    const sorted = traces.slice().sort((a, b) => a.timings.queueWaitMs - b.timings.queueWaitMs)
    assert.equal(new Set(traces.map((t) => t.callId)).size, 3)
    for (const tr of traces) {
      assert.equal(tr.outcome, 'ok')
      assert.equal(tr.abortSource, 'none')
      assert.equal(tr.executionMode, 'ptc')
      assert.equal(tr.dispatchTarget, 'run_code')
      assert.ok(tr.timings.executeMs >= 35)
    }
    assert.ok(sorted[2]!.timings.queueWaitMs >= 75, `expected 3rd serialized call queueWaitMs >= 75, got ${sorted[2]!.timings.queueWaitMs}`)
  } finally {
    lease.close()
    await bridge.close()
  }
})
