// Acceptance tests for Proposal ②: Opt-in Single-Tool Direct Bypass under PTC-collapsed steps.
// Verifies:
//  1. Concurrent execution (queueWaitMs=0), no `run_code` wrapper, no spoofed `parent` token,
//     and full reuse of `allows`, `toolSet`/`toolStep`, `runInInitiator`, and flight recorder.
//  2. Default (`ptcDirectBypass: false`) preserves existing `run_code` + `runSerializedPtc` behavior.
//  3. Pre-dispatch host refusal (`only run_code is callable directly`) falls back ONCE with a
//     fresh `attemptCallId` and latches `latched_ptc_only` for subsequent calls.
//  4. Permission denials / sandbox errors / real tool errors NEVER fall back and NEVER retry.
//  5. Explicit `run_code` calls still serialize via `runSerializedPtc`.
//  6. Clean step handoff survives while user turn abort cancels promptly.
//  7. Allowlist enforcement remains intact at execution time.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeSteps } from '../../src/host/bridge-steps.ts'
import { startMcpBridge, type BridgeCallTraceRecord } from '../../src/host/mcp-bridge.ts'
import { resetDirectBypassLatch } from '../../src/host/mcp-ptc.ts'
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

test('acceptance ②-1: ptcDirectBypass runs 4 parallel tools concurrently while preserving guards, initiator, and no spoofed parent', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-direct-1' } }
  const turnAbort = new AbortController()
  const toolNames = ['web_search', 'memory_search', 'todo_write', 'working_directory']
  const ptcSchemas = [schema('run_code')]
  const fullSchemas = toolNames.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(toolNames) } as never)

  let initiatorCalls = 0
  const lease = steps.enter(
    agent,
    { sessionId: agent.session.id, signal: turnAbort.signal, tools: ptcSchemas },
    (fn) => { initiatorCalls += 1; return fn() },
  )!
  const token = lease.bind('acc-1')

  const traces: BridgeCallTraceRecord[] = []
  let active = 0
  let maxActive = 0
  const seenPayloads: Array<{ name: string; hasParent: boolean; hasToolStep: boolean; admitted: string[] }> = []

  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => toolNames.join(','),
    ptcDirectBypass: () => true,
    resolveStep: (t) => steps.resolve(t),
    onTrace: (tr) => traces.push(tr),
    tools: () => ({
      schemas: () => fullSchemas,
      execute: async (payload) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        seenPayloads.push({
          name: payload.calls[0]!.name,
          hasParent: payload.parent !== undefined,
          hasToolStep: payload.toolStep !== undefined,
          admitted: payload.toolSet ? [...payload.toolSet.view(agent).keys()].sort() : [],
        })
        try {
          await abortableWork(150, payload.signal)
          return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'direct-ok' }] } }] }
        } finally {
          active -= 1
        }
      },
    }),
  })
  try {
    // Warm up Node's fetch/undici client once before timing the concurrent burst.
    await fetch(bridge.url + '/tools', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: '{}',
    })
    const t0 = performance.now()
    const responses = await Promise.all(
      toolNames.map((name) =>
        fetch(bridge.url + '/call', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
          body: JSON.stringify({ dshName: name, arguments: { q: name } }),
        }),
      ),
    )
    const wallMs = performance.now() - t0
    for (const r of responses) assert.equal(r.status, 200)

    assert.equal(maxActive, 4, `expected all 4 calls to overlap concurrently, got maxActive=${maxActive}`)
    assert.ok(wallMs < 450, `expected concurrent 4x150ms batch < 450ms (serial >= 600ms), got ${wallMs.toFixed(1)}ms`)
    assert.equal(initiatorCalls, 4, 'every direct call must enter runInInitiator')
    assert.equal(seenPayloads.length, 4)
    for (const p of seenPayloads) {
      assert.notEqual(p.name, 'run_code')
      assert.equal(p.hasParent, false, 'direct bypass must never spoof PTC parent symbol')
      assert.equal(p.hasToolStep, true, 'direct bypass must forward step toolStep')
      assert.deepEqual(p.admitted, toolNames.slice().sort())
    }
    assert.equal(traces.length, 4)
    for (const tr of traces) {
      assert.equal(tr.outcome, 'ok')
      assert.equal(tr.executionMode, 'direct')
      assert.equal(tr.directBypass, 'used')
      assert.equal(tr.timings.queueWaitMs, 0)
      assert.equal(tr.abortSource, 'none')
    }
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('acceptance ②-2: default ptcDirectBypass=false keeps run_code + runSerializedPtc', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-direct-off' } }
  const turnAbort = new AbortController()
  const toolNames = ['web_search']
  const ptcSchemas = [schema('run_code')]
  const fullSchemas = toolNames.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(toolNames) } as never)
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: ptcSchemas })!
  const token = lease.bind('acc-1')

  const traces: BridgeCallTraceRecord[] = []
  let dispatchedName = ''
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    onTrace: (tr) => traces.push(tr),
    tools: () => ({
      schemas: () => fullSchemas,
      execute: async (payload) => {
        dispatchedName = payload.calls[0]!.name
        return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'ptc-ok' }] } }] }
      },
    }),
  })
  try {
    const res = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'web_search', arguments: {} }),
    })
    assert.equal(res.status, 200)
    assert.equal(dispatchedName, 'run_code')
    assert.equal(traces[0]!.executionMode, 'ptc')
    assert.equal(traces[0]!.directBypass, 'disabled')
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('acceptance ②-3: host run_code-only refusal falls back once with fresh attemptCallId and latches for later calls', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-direct-fallback' } }
  const turnAbort = new AbortController()
  const toolNames = ['web_search']
  const ptcSchemas = [schema('run_code')]
  const fullSchemas = toolNames.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(toolNames) } as never)
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: ptcSchemas })!
  const token = lease.bind('acc-1')

  const traces: BridgeCallTraceRecord[] = []
  const seenCalls: Array<{ name: string; id: string }> = []
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    ptcDirectBypass: () => true,
    resolveStep: (t) => steps.resolve(t),
    onTrace: (tr) => traces.push(tr),
    tools: () => ({
      schemas: () => fullSchemas,
      execute: async (payload) => {
        const call = payload.calls[0]!
        seenCalls.push({ name: call.name, id: call.id })
        if (call.name !== 'run_code') {
          return {
            results: [{
              callId: call.id,
              result: {
                isError: true,
                content: [{ type: 'text', text: 'Error: only `run_code` is callable directly — call `' + call.name + '` from inside a `run_code` program instead' }],
              },
            }],
          }
        }
        return { results: [{ callId: call.id, result: { content: [{ type: 'text', text: 'fallback-ok' }] } }] }
      },
    }),
  })
  try {
    // Call 1: probes direct -> exact host PTC-only refusal -> falls back to run_code with fresh callId -> latches.
    const r1 = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'web_search', arguments: { queries: ['a'] } }),
    })
    assert.equal(r1.status, 200)
    assert.equal(seenCalls.length, 2)
    assert.equal(seenCalls[0]!.name, 'web_search')
    assert.equal(seenCalls[1]!.name, 'run_code')
    assert.notEqual(seenCalls[0]!.id, seenCalls[1]!.id, 'fallback must allocate a fresh attemptCallId (#304)')
    assert.equal(traces[0]!.directBypass, 'fallback_host_ptc_only')
    assert.equal(traces[0]!.executionMode, 'ptc')
    assert.equal(traces[0]!.attemptCallIds.length, 2)

    // Call 2: latched -> goes straight to run_code without re-probing.
    const r2 = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'web_search', arguments: { queries: ['b'] } }),
    })
    assert.equal(r2.status, 200)
    assert.equal(seenCalls.length, 3, 'latched agent must skip probing on subsequent calls')
    assert.equal(seenCalls[2]!.name, 'run_code')
    assert.equal(traces[1]!.directBypass, 'latched_ptc_only')
    assert.equal(traces[1]!.attempts, 1)
  } finally {
    resetDirectBypassLatch(agent)
    lease.close()
    await bridge.close()
  }
})

test('acceptance ②-4: permission denial or tool error NEVER falls back to run_code and NEVER retries', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-direct-deny' } }
  const turnAbort = new AbortController()
  const toolNames = ['web_fetch']
  const ptcSchemas = [schema('run_code')]
  const fullSchemas = toolNames.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(toolNames) } as never)
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: ptcSchemas })!
  const token = lease.bind('acc-1')

  const traces: BridgeCallTraceRecord[] = []
  let execCount = 0
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    ptcDirectBypass: () => true,
    resolveStep: (t) => steps.resolve(t),
    onTrace: (tr) => traces.push(tr),
    tools: () => ({
      schemas: () => fullSchemas,
      execute: async (payload) => {
        execCount += 1
        return {
          results: [{
            callId: payload.calls[0]!.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Error: permission denied by host approval policy' }],
            },
          }],
        }
      },
    }),
  })
  try {
    const res = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'web_fetch', arguments: { url: 'https://example.com' } }),
    })
    assert.equal(res.status, 422)
    assert.equal(execCount, 1, 'permission denial must never trigger a run_code fallback or retry')
    assert.equal(traces[0]!.outcome, 'tool_error')
    assert.equal(traces[0]!.directBypass, 'used')
    assert.equal(traces[0]!.attempts, 1)
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('acceptance ②-5: explicit run_code calls remain serialized even when ptcDirectBypass=true', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-direct-runcode' } }
  const turnAbort = new AbortController()
  const ptcSchemas = [schema('run_code')]
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(['run_code']) } as never)
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: ptcSchemas })!
  const token = lease.bind('acc-1')

  let active = 0
  let maxActive = 0
  const traces: BridgeCallTraceRecord[] = []
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    ptcDirectBypass: () => true,
    resolveStep: (t) => steps.resolve(t),
    onTrace: (tr) => traces.push(tr),
    tools: () => ({
      schemas: () => ptcSchemas,
      execute: async (payload) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        try {
          await abortableWork(60, payload.signal)
          return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'rc-ok' }] } }] }
        } finally {
          active -= 1
        }
      },
    }),
  })
  try {
    const responses = await Promise.all([
      fetch(bridge.url + '/call', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
        body: JSON.stringify({ dshName: 'run_code', arguments: { code: '1+1', description: 'a' } }),
      }),
      fetch(bridge.url + '/call', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
        body: JSON.stringify({ dshName: 'run_code', arguments: { code: '2+2', description: 'b' } }),
      }),
    ])
    for (const r of responses) assert.equal(r.status, 200)
    assert.equal(maxActive, 1, 'explicit run_code must stay serialized per agent')
    for (const tr of traces) {
      assert.equal(tr.executionMode, 'ptc')
      assert.equal(tr.directBypass, 'not_applicable')
    }
  } finally {
    lease.close()
    await bridge.close()
  }
})

test('acceptance ②-6: direct bypass preserves clean handoff survival and prompt user turn cancellation', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-direct-lifecycle' } }
  const turnAbort = new AbortController()
  const toolNames = ['web_search']
  const ptcSchemas = [schema('run_code')]
  const fullSchemas = toolNames.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(toolNames) } as never)

  const rec = new RunRecording('run-direct-lifecycle')
  const lease1 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: ptcSchemas })!
  const token = lease1.bind('acc-1')
  lease1.hold(rec.whenSettled())
  lease1.close()

  const traces: BridgeCallTraceRecord[] = []
  let onExecuteStarted: (() => void) | undefined
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    ptcDirectBypass: () => true,
    resolveStep: (t) => steps.resolve(t),
    onTrace: (tr) => traces.push(tr),
    tools: () => ({
      schemas: () => fullSchemas,
      execute: async (payload) => {
        onExecuteStarted?.()
        const ms = JSON.parse(payload.calls[0]!.arguments).ms as number
        await abortableWork(ms, payload.signal)
        return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'ok' }] } }] }
      },
    }),
  })
  try {
    // Part A: clean handoff does not kill in-flight direct call.
    const started1 = new Promise<void>((r) => { onExecuteStarted = r })
    const p1 = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'web_search', arguments: { ms: 130 } }),
    })
    await started1
    steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(toolNames) } as never)
    const lease2 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: ptcSchemas })!
    lease2.resume()

    const r1 = await p1
    assert.equal(r1.status, 200)
    assert.equal(traces[0]!.directBypass, 'used')
    assert.equal(traces[0]!.abortSource, 'none')
    assert.equal(traces[0]!.stepHandoffDuringCall, true)

    // Part B: user active turn abort stops in-flight direct call promptly.
    const started2 = new Promise<void>((r) => { onExecuteStarted = r })
    const p2 = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'web_search', arguments: { ms: 5_000 } }),
    })
    await started2
    const t0 = performance.now()
    turnAbort.abort(new Error('user stopped direct call'))
    const r2 = await p2
    const stopMs = performance.now() - t0
    assert.equal(r2.status, 422)
    assert.ok(stopMs < 1_000, `expected prompt abort (<1000ms), took ${stopMs.toFixed(1)}ms`)
    assert.equal(traces[1]!.directBypass, 'used')
    assert.equal(traces[1]!.abortSource, 'user_turn_abort')

    lease2.close()
  } finally {
    rec.settle(null)
    await bridge.close()
  }
})

test('acceptance ②-7: allowlist still blocks disallowed tools when ptcDirectBypass=true', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-direct-allowlist' } }
  const turnAbort = new AbortController()
  const toolNames = ['web_search', 'memory_search']
  const ptcSchemas = [schema('run_code')]
  const fullSchemas = toolNames.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(toolNames) } as never)
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: ptcSchemas })!
  const token = lease.bind('acc-1')

  let executed = 0
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => 'web_search',
    ptcDirectBypass: () => true,
    resolveStep: (t) => steps.resolve(t),
    tools: () => ({
      schemas: () => fullSchemas,
      execute: async (payload) => {
        executed += 1
        return { results: [{ callId: payload.calls[0]!.id, result: { content: [{ type: 'text', text: 'never' }] } }] }
      },
    }),
  })
  try {
    const res = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'memory_search', arguments: {} }),
    })
    assert.equal(res.status, 403)
    assert.equal(executed, 0)
  } finally {
    lease.close()
    await bridge.close()
  }
})
