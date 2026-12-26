// Regression tests for reverse MCP bridge route leases surviving `agy_tool`
// mirroring replay cuts and transient step-binding handoffs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { BridgeSteps, withBridgeStep } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { RunRecording } from '../../src/host/recording.ts'

const BRIDGE_SCRIPT = '/nonexistent/bridge.mjs'

const schema = (name: string) => ({ name, description: name, parameters: { type: 'object' } })
const toolStepOf = (names: string[]) => ({
  declarations: names.map((name) => ({ name, description: name, parameters: { type: 'object' } })),
})

test('held lease stays active across agy_tool replay cut and releases when the run settles', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-hold' } }
  const turnAbort = new AbortController()
  const schemas = [schema('mcp__github__list_commits')]
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(['mcp__github__list_commits']) } as never)

  let changes = 0
  const rec = new RunRecording('run-hold')
  let token = ''
  let stepSignal: AbortSignal | undefined

  const lease = {
    ...steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas }, undefined, () => {
      changes += 1
    })!,
    serverName: 'dsh-tools-test',
  }
  for await (const _ of withBridgeStep(lease, async function* (l) {
    token = l!.bind('acc-1')
    stepSignal = steps.resolve(token)!.signal
    assert.equal(changes, 1, 'bind notifies tools changed once')
    // Simulate a span cut while the underlying agy run is still alive.
    l!.hold?.(rec.whenSettled())
    yield 'cut'
  })) {
    // consume
  }

  assert.ok(steps.resolve(token), 'route must remain bound during agy_tool replay while the run is live')
  assert.equal(stepSignal!.aborted, false)
  assert.equal(changes, 1, 'deferred close must not fire a spurious tools-changed broadcast')

  // Once the background run settles without a follow-up span, the held lease releases.
  rec.settle(null)
  await new Promise((r) => setImmediate(r))
  assert.equal(steps.resolve(token), undefined, 'settling the run must release the held route')
  assert.equal(stepSignal!.aborted, true)
  assert.equal(changes, 2, 'actual release notifies tools changed once')
})

test('turn abort immediately revokes a held lease before the run settles', () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-abort' } }
  const turnAbort = new AbortController()
  const schemas = [schema('mcp__github__list_commits')]
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(['mcp__github__list_commits']) } as never)

  const rec = new RunRecording('run-abort')
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  const token = lease.bind('acc-1')
  lease.hold(rec.whenSettled())
  lease.close()
  assert.ok(steps.resolve(token))

  turnAbort.abort(new Error('user stopped'))
  assert.equal(steps.resolve(token), undefined, 'turn abort must revoke a held route immediately')
})

test('0.2.3 re-assembly and continuation step handoff keep the route continuously bound', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-handoff' } }
  const turnAbort = new AbortController()
  const schemas = [schema('mcp__github__list_commits'), schema('mcp__github__get_file_contents')]

  // Span 1 binds and cuts on an agy_tool while the recording stays live.
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(['mcp__github__list_commits', 'mcp__github__get_file_contents']) } as never)
  const rec = new RunRecording('run-handoff')
  const lease1 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  const token = lease1.bind('acc-1')
  const step1 = steps.resolve(token)!
  lease1.hold(rec.whenSettled())
  lease1.close()

  // Span 2 begins: DSH 0.2.3 captures a freshly allocated toolStep with the
  // same declarations, then enters step 2 before calling resume().
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(['mcp__github__list_commits', 'mcp__github__get_file_contents']) } as never)
  assert.ok(steps.resolve(token), 're-capturing the same 0.2.3 tool declarations must not revoke the held route')

  const lease2 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  assert.ok(steps.resolve(token), 'entering step 2 must keep the held route alive until resume/bind takes over')

  lease2.resume()
  const step2 = steps.resolve(token)!
  assert.ok(step2, 'resume atomically installs step 2 under the same token')
  assert.notEqual(step2, step1)
  // Issue #282: a clean continuation handoff must NOT abort the old step's
  // execution signal. A bridged MCP call started during the held replay window
  // is still running when step 2 binds; aborting here killed it mid-flight even
  // though neither the user turn nor the HTTP client went away.
  assert.equal(step1.signal.aborted, false, 'in-flight calls survive a clean handoff')
  assert.equal(step2.signal.aborted, false)

  // Settling the recording now must not tear down step 2 while step 2 is active.
  rec.settle(null)
  await new Promise((r) => setImmediate(r))
  assert.equal(steps.resolve(token), step2)

  // Final span finishes normally without hold -> immediate revoke.
  lease2.close()
  assert.equal(steps.resolve(token), undefined)
})

test('capture revokes a held route when admitted tools or turn signal actually change', () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-changed' } }
  const turn1 = new AbortController()
  steps.capture({ agent, signal: turn1.signal, toolStep: toolStepOf(['mcp__github__list_commits', 'subagent']) } as never)

  const rec = new RunRecording('run-changed')
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turn1.signal, tools: [schema('mcp__github__list_commits')] })!
  const token = lease.bind('acc-1')
  lease.hold(rec.whenSettled())
  lease.close()
  assert.ok(steps.resolve(token))

  // Narrowing the tool set must immediately revoke the held route.
  steps.capture({ agent, signal: turn1.signal, toolStep: toolStepOf(['subagent']) } as never)
  assert.equal(steps.resolve(token), undefined)
})

test('closing a superseding step without binding releases the handed-off lease', () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-abort-handoff' } }
  const turnAbort = new AbortController()
  const schemas = [schema('mcp__github__list_commits')]
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(['mcp__github__list_commits']) } as never)

  const rec = new RunRecording('run-abort-handoff')
  const lease1 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  const token = lease1.bind('acc-1')
  lease1.hold(rec.whenSettled())
  lease1.close()

  const lease2 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  // Step 2 exits early (e.g. error or short-circuit) without calling resume().
  lease2.close()
  assert.equal(steps.resolve(token), undefined)
})

test('bridge.mjs waits for transient no-step-binding rebind and surfaces reason on timeout', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-bridge-wait' } }
  const turnAbort = new AbortController()
  const schemas = [schema('mcp__github__list_commits')]

  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    tools: () => ({
      schemas: () => { throw new Error('unexpected unscoped lookup') },
      execute: async ({ calls }) => ({
        results: [{ callId: calls[0]!.id, result: { content: [{ type: 'text', text: 'commits-ok' }] } }],
      }),
    }),
  })
  try {
    // Establish the token once, then close it so the route starts in a
    // transient `no-step-binding` state.
    steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(['mcp__github__list_commits']) } as never)
    const initial = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas }, undefined, () => bridge.noteToolsChanged())!
    const token = initial.bind('acc-1')
    initial.close()
    assert.equal(steps.resolve(token), undefined)

    const child = spawn(process.execPath, [resolve('src/host/bridge.mjs')], {
      env: {
        DSH_MCP_URL: bridge.url,
        DSH_MCP_TOKEN: bridge.token,
        DSH_MCP_ROUTE: token,
        DSH_MCP_STEP_WAIT_MS: '1000',
      },
    })
    const closed = once(child, 'exit')
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let nextId = 1
    const rpc = async (method: string, params: unknown) => {
      const id = nextId++
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      return JSON.parse((await lines.next()).value!)
    }

    try {
      // Wait for the spawned bridge child to finish booting before timing rebind.
      assert.deepEqual((await rpc('ping', {})).result, {})

      let nextLease: ReturnType<BridgeSteps['enter']> | undefined
      // Rebind the step 60ms after tools/call arrives: bridge.mjs should wake
      // on `/tools/wait` and complete the tool call cleanly.
      const rebindTimer = setTimeout(() => {
        nextLease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas }, undefined, () => bridge.noteToolsChanged())!
        nextLease.resume()
      }, 60)

      const ok = await rpc('tools/call', { name: 'mcp__github__list_commits', arguments: {} })
      clearTimeout(rebindTimer)
      assert.equal(ok.error, undefined, 'transient no-step-binding must recover once the step rebinds')
      assert.equal(ok.result.content[0].text, 'commits-ok')

      // Close the lease and verify timeout surfaces both `unknown tool` and `(no-step-binding)`.
      nextLease?.close()
      const timedOut = await rpc('tools/call', { name: 'mcp__github__list_commits', arguments: {} })
      assert.match(String(timedOut.error?.message), /unknown tool: mcp__github__list_commits \(no-step-binding\)/)
    } finally {
      child.stdin.end()
      await closed
    }
  } finally {
    await bridge.close()
  }
})

/** A DSH 0.2.2-style ResolvedToolSet whose view() goes empty after dispose(). */
function liveToolSet(names: string[]) {
  let open = true
  const entries = names.map((name) => [name, schema(name)] as const)
  return {
    view: () => (open ? new Map(entries) : new Map()),
    dispose: () => { open = false },
  }
}

test('issue #282: a 0.2.2 fresh toolSet with the same names keeps the held route', () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-022-same' } }
  const turnAbort = new AbortController()
  const names = ['mcp__github__list_commits', 'subagent']

  steps.capture({ agent, signal: turnAbort.signal, toolSet: liveToolSet(names) })
  const rec = new RunRecording('run-022-same')
  const lease1 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: names.map(schema) })!
  const token = lease1.bind('acc-1')
  lease1.hold(rec.whenSettled())
  lease1.close()
  assert.ok(steps.resolve(token))

  // 0.2.2's preStep hands a FRESH ResolvedToolSet object on every step; identity
  // comparison alone therefore revoked the held route on every continuation.
  steps.capture({ agent, signal: turnAbort.signal, toolSet: liveToolSet(names) })
  assert.ok(steps.resolve(token), 'same admitted names must not revoke a held route')
})

test('issue #282: a disposed 0.2.2 toolSet resolves as transient no-step-binding', () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-022-disposed' } }
  const turnAbort = new AbortController()
  const names = ['mcp__github__list_commits']
  const set = liveToolSet(names)

  steps.capture({ agent, signal: turnAbort.signal, toolSet: set })
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: names.map(schema) })!
  const token = lease.bind('acc-1')
  assert.ok(steps.resolve(token))

  // step/end disposes the set ~20ms before the next preStep captures a new one.
  set.dispose()
  assert.equal(
    steps.resolve(token),
    undefined,
    'a disposed toolSet must read as no-step-binding so /tools/wait can bridge the gap',
  )
})

test('issue #282: narrowing the 0.2.2 admitted set still revokes immediately', () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-022-narrow' } }
  const turnAbort = new AbortController()

  steps.capture({ agent, signal: turnAbort.signal, toolSet: liveToolSet(['mcp__github__list_commits', 'subagent']) })
  const rec = new RunRecording('run-022-narrow')
  const lease = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: [schema('mcp__github__list_commits'), schema('subagent')] })!
  const token = lease.bind('acc-1')
  lease.hold(rec.whenSettled())
  lease.close()
  assert.ok(steps.resolve(token))

  steps.capture({ agent, signal: turnAbort.signal, toolSet: liveToolSet(['subagent']) })
  assert.equal(steps.resolve(token), undefined, 'a genuinely narrower step must revoke the route')
})

test('issue #282: a bridged call started during the held window survives the continuation handoff', async () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-282-inflight' } }
  const turnAbort = new AbortController()
  const names = ['mcp__github__list_commits']
  const schemas = names.map(schema)
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(names) } as never)

  const rec = new RunRecording('run-282-inflight')
  const lease1 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  const token = lease1.bind('acc-1')
  let started!: () => void
  const inExecute = new Promise<void>((resolve) => { started = resolve })
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    allowlist: () => '',
    resolveStep: (t) => steps.resolveDispatch(t),
    tools: () => ({
      schemas: () => schemas,
      execute: async (payload) => {
        started()
        // Longer than the handoff below, like a real MCP server round-trip.
        await new Promise((r) => setTimeout(r, 180))
        if (payload.signal.aborted) throw new Error('aborted mid-flight')
        const call = payload.calls[0]!
        return { results: [{ callId: call.id, result: { content: [{ type: 'text', text: 'commits-ok' }] } }] }
      },
    }),
  })
  try {
    const inFlight = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
      body: JSON.stringify({ dshName: 'mcp__github__list_commits', arguments: {} }),
    })
    // Let the call reach `svc.execute` while step 1 is still open, then cut and
    // hand the route to step 2 exactly as DSH does when the agy_tool replay
    // finishes and the next span binds.
    await inExecute
    lease1.hold(rec.whenSettled())
    lease1.close()
    steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(names) } as never)
    const lease2 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
    lease2.resume()

    const res = await inFlight
    const body = (await res.json()) as { ok?: boolean; text?: string; error?: string }
    assert.equal(res.status, 200, 'the in-flight call must not be killed by a clean handoff: ' + JSON.stringify(body))
    assert.equal(body.ok, true)

    lease2.close()
  } finally {
    rec.settle(null)
    await bridge.close()
  }
})

test('issue #297: a step carrying both toolStep and a disposed toolSet resolves as unbound', () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-297-both' } }
  const turnAbort = new AbortController()
  const set = liveToolSet(['mcp__github__list_commits'])
  steps.capture({
    agent,
    signal: turnAbort.signal,
    toolSet: set,
    toolStep: toolStepOf(['mcp__github__list_commits']),
  } as never)
  const lease = steps.enter(agent, {
    sessionId: agent.session.id,
    signal: turnAbort.signal,
    tools: [schema('mcp__github__list_commits')],
  })!
  const token = lease.bind('acc-1')
  assert.ok(steps.resolve(token))
  set.dispose()
  assert.equal(
    steps.resolve(token),
    undefined,
    'the disposable set wins for dispatch even when toolStep is present',
  )
})

test('issue #304: a handed-off lease closes without asking for a PTC drain', () => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-304-handoff' } }
  const turnAbort = new AbortController()
  const schemas = [schema('mcp__github__list_commits')]
  steps.capture({ agent, signal: turnAbort.signal, toolStep: toolStepOf(['mcp__github__list_commits']) } as never)
  const rec = new RunRecording('run-304-handoff')
  const lease1 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  lease1.bind('acc-1')
  lease1.hold(rec.whenSettled())
  assert.equal(lease1.close(), false, 'a held lease defers instead of releasing')
  const lease2 = steps.enter(agent, { sessionId: agent.session.id, signal: turnAbort.signal, tools: schemas })!
  assert.equal(lease1.close(), false, 'the handed-off lease must not request a drain')
  lease2.close()
})

test('a clean 0.2.2 PTC handoff never replays a failed downstream operation', async t => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'handoff' } }
  const signal = new AbortController().signal
  const entries = new Map([['submit_order', schema('submit_order')]])
  const enter = () => {
    steps.capture({ agent, signal, toolSet: { view: () => entries } })
    return steps.enter(agent, { signal, sessionId: agent.session.id, tools: [schema('run_code')] })!
  }
  let lease = enter()
  const token = lease.bind('account')
  const before = steps.resolve(token)!
  let finish: (() => void) | undefined
  let executions = 0
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT, allowlist: () => '', resolveStep: key => steps.resolveDispatch(key),
    tools: () => ({
      schemas: () => [...entries.values()],
      execute: async ({ calls }) => {
        executions++
        if (executions === 1) {
          // The old span cuts while its PTC call is still running; the next span
          // binds under the same AGY route before the old call settles.
          lease.hold(new Promise<void>(resolve => { finish = resolve }))
          lease.close()
          lease = enter()
          assert.equal(lease.bind('account'), token)
        }
        return { results: [{ callId: calls[0]!.id, result: { isError: true, text: 'Downstream step: unknown tool after order submit' } }] }
      },
    }),
  })
  t.after(async () => { finish?.(); lease.close(); await bridge.close() })
  const response = await fetch(bridge.url + '/call', {
    method: 'POST', headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': token },
    body: JSON.stringify({ dshName: 'submit_order', arguments: {} }),
  })
  assert.equal(response.status, 422)
  assert.match(await response.text(), /after order submit/)
  assert.notEqual(steps.resolve(token), before)
  assert.equal(before.signal.aborted, false)
  assert.equal(before.toolSet.view(agent).size, 1)
  assert.equal(executions, 1)
})

test('a submitted call is not replayed while the next step bind is still pending', async t => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'handoff-pending-bind' } }
  const signal = new AbortController().signal
  const entries = new Map([['submit_order', schema('submit_order')]])
  const enter = () => {
    steps.capture({ agent, signal, toolSet: { view: () => entries } })
    return steps.enter(agent, { signal, sessionId: agent.session.id, tools: [schema('run_code')] })!
  }
  let lease = enter()
  const route = lease.bind('account')
  let finish: (() => void) | undefined
  let notify: (route?: string) => void = () => {}
  let executions = 0
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT, allowlist: () => '', callRebindWaitMs: 300, resolveStep: key => steps.resolveDispatch(key),
    tools: () => ({
      schemas: () => [...entries.values()],
      execute: async () => {
        executions++
        if (executions === 1) {
          // The call was already submitted when the old span cuts. The next
          // step opens, but its bind lands only after this call returns and
          // the downstream error text is inspected.
          lease.hold(new Promise<void>(resolve => { finish = resolve }))
          lease.close()
          lease = enter()
          setImmediate(() => { lease.bind('account'); notify(route) })
        }
        throw new Error('Downstream step: unknown tool after order submit')
      },
    }),
  })
  notify = (target) => bridge.noteToolsChanged(target)
  t.after(async () => { finish?.(); lease.close(); await bridge.close() })
  const response = await fetch(bridge.url + '/call', {
    method: 'POST', headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': route },
    body: JSON.stringify({ dshName: 'submit_order', arguments: {} }),
  })
  assert.equal(response.status, 422)
  assert.match(await response.text(), /after order submit/)
  await new Promise(r => setTimeout(r, 80))
  assert.equal(executions, 1, 'a submitted call must not replay across the bind gap')
  assert.equal(lease.bind('account'), route, 'the continuation still hands off the same route token')
})

test('nested program bindings stay within both the entry and live bridge policies', async t => {
  const agent = { session: { id: 'nested-policy' } }
  const signal = new AbortController().signal
  const steps = new BridgeSteps()
  const entries = new Map(['read', 'lookup', 'late'].map(name => [name, schema(name)]))
  steps.capture({ agent, signal, toolSet: { view: () => entries } })
  const lease = steps.enter(agent, { signal, sessionId: agent.session.id, tools: [schema('run_code')] })!
  const route = lease.bind('owner')
  let allowlist = 'run_code,read,lookup'
  const bindings: string[][] = []
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT, allowlist: () => allowlist, resolveStep: token => steps.resolve(token),
    tools: () => ({
      schemas: () => [schema('run_code')],
      execute: async ({ calls, toolSet }) => {
        bindings.push([...toolSet!.view(agent).keys()])
        allowlist = 'run_code,lookup,late'
        bindings.push([...toolSet!.view(agent).keys()])
        return { results: [{ callId: calls[0]!.id, result: { text: 'done' } }] }
      },
    }),
  })
  t.after(async () => { lease.close(); await bridge.close() })
  const response = await fetch(bridge.url + '/call', {
    method: 'POST', headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': route },
    body: JSON.stringify({ dshName: 'run_code', arguments: { code: 'inspect(0)', description: 'test' } }),
  })
  await response.text()
  assert.equal(response.status, 200)
  assert.deepEqual(bindings, [['read', 'lookup'], ['lookup']])
})
