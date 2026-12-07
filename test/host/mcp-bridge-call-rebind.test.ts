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

function ptcStep(owner: { session: { id: string } }, names: string[], signal: AbortSignal): FakeStep {
  const entries = names.map((n) => [n, schema(n)] as const)
  return {
    agent: owner,
    signal,
    schemas: [schema('run_code')],
    toolSet: { view: () => new Map(entries) },
    admittedNames: [...names].sort(),
  }
}

test('issue #303: parallel PTC calls serialize per agent, isolate cross-agent runs, and survive aborted waiters', async () => {
  const agentA = { session: { id: 'sess-ptc-a' } }
  const agentB = { session: { id: 'sess-ptc-b' } }
  const cA = new AbortController()
  const cB = new AbortController()
  const stepA = ptcStep(agentA, ['read', 'grep'], cA.signal)
  const stepB = ptcStep(agentB, ['read'], cB.signal)
  let inFlightA = 0
  let maxA = 0
  let activeTotal = 0
  let maxTotal = 0
  const releaseGate: Array<() => void> = []

  const bridge = await startMcpBridge({
    bridgeScript: '/nonexistent/bridge.mjs',
    allowlist: () => '',
    resolveStep: (tok) => (tok === 'r-a' ? (stepA as never) : tok === 'r-b' ? (stepB as never) : undefined),
    tools: () => ({
      schemas: () => [schema('read'), schema('grep')],
      execute: async (payload: unknown) => {
        const p = payload as { calls: Array<{ id: string }>; agent?: unknown; arguments?: { code?: string } }
        const isA = p.agent === agentA
        if (isA) {
          inFlightA++
          maxA = Math.max(maxA, inFlightA)
        }
        activeTotal++
        maxTotal = Math.max(maxTotal, activeTotal)
        try {
          if (isA && releaseGate.length === 0) {
            await new Promise<void>((resolve) => { releaseGate.push(resolve) })
          } else {
            await new Promise<void>((resolve) => setTimeout(resolve, 25))
          }
          return { results: [{ callId: p.calls[0]!.id, result: { content: [{ type: 'text', text: isA ? 'ok-a' : 'ok-b' }] } }] }
        } finally {
          activeTotal--
          if (isA) inFlightA--
        }
      },
    }),
  })

  try {
    const call1 = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'r-a' },
      body: JSON.stringify({ dshName: 'read', arguments: {} }),
    })
    while (releaseGate.length === 0) await new Promise((r) => setTimeout(r, 5))

    // Start call2 (will abort while queued behind call1), call3 (same agentA), and callB (agentB) concurrently.
    const abort2 = new AbortController()
    const call2 = fetch(bridge.url + '/call', {
      method: 'POST',
      signal: abort2.signal,
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'r-a' },
      body: JSON.stringify({ dshName: 'grep', arguments: {} }),
    }).catch(() => 'aborted-2')
    const call3 = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'r-a' },
      body: JSON.stringify({ dshName: 'read', arguments: {} }),
    })
    const callB = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'r-b' },
      body: JSON.stringify({ dshName: 'read', arguments: {} }),
    })

    // Agent B completes while Agent A's call1 is still parked!
    const resB = await callB
    assert.equal(resB.status, 200)
    assert.equal(maxTotal, 2, 'different agents must execute PTC calls concurrently')

    // Abort call2 before call1 finishes: call3 MUST still wait until call1 finishes (maxA === 1).
    abort2.abort()
    assert.equal(await call2, 'aborted-2')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(maxA, 1, 'aborted waiter must not let call3 overlap call1')

    releaseGate[0]!()
    const [res1, res3] = await Promise.all([call1, call3])
    assert.equal(res1.status, 200)
    assert.equal(res3.status, 200)
    assert.equal(maxA, 1, 'same-agent PTC calls must serialize cleanly')
  } finally {
    await bridge.close()
  }
})

test('issue #303: PTC retries transient PTC_RUNTIME_CONFLICT (thrown and settled) and refreshes stale queued step', async () => {
  const owner = { session: { id: 'sess-ptc-retry' } }
  let ac1 = new AbortController()
  let step1 = ptcStep(owner, ['read'], ac1.signal)
  let ac2 = new AbortController()
  let step2: FakeStep | undefined
  let currentMode: 'step1' | 'disposed' | 'step2' = 'step1'
  let execCount = 0
  let step2ObservedSignalOk = false
  let firstStarted!: () => void
  const firstEntered = new Promise<void>((r) => { firstStarted = r })
  let finishFirst!: () => void
  const firstCanFinish = new Promise<void>((r) => { finishFirst = r })

  const bridge = await startMcpBridge({
    bridgeScript: '/nonexistent/bridge.mjs',
    allowlist: () => '',
    callRebindWaitMs: 600,
    ptcConflictRetryDelaysMs: [10, 10, 10],
    resolveStep: () => (currentMode === 'step1' ? (step1 as never) : currentMode === 'step2' ? (step2 as never) : undefined),
    tools: () => ({
      schemas: () => [schema('read')],
      execute: async (payload: unknown) => {
        const p = payload as { calls: Array<{ id: string }>; signal: AbortSignal }
        execCount++
        if (execCount === 1) {
          // 1st attempt: external PTC_RUNTIME_CONFLICT thrown (e.g. outer agy_tool overlap)
          throw new Error('persistent PTC does not accept concurrent runs for one state owner')
        }
        if (execCount === 2) {
          // 2nd attempt: settled conflict error -> retries cleanly
          return {
            results: [{
              callId: p.calls[0]!.id,
              result: { isError: true, content: [{ type: 'text', text: 'Error: PTC_RUNTIME_CONFLICT' }] },
            }],
          }
        }
        if (execCount === 3) {
          firstStarted()
          await firstCanFinish
          // Dispose step1 right as call1 completes; call2 must refresh to step2 instead of using aborted step1.signal
          step1.toolSet = { view: () => new Map() }
          ac1.abort()
          currentMode = 'disposed'
          setTimeout(() => {
            step2 = ptcStep(owner, ['read'], ac2.signal)
            currentMode = 'step2'
          }, 30)
          return { results: [{ callId: p.calls[0]!.id, result: { content: [{ type: 'text', text: 'first-done' }] } }] }
        }
        if (execCount === 4) {
          // Simulate dispatch hitting disposed step -> TypeError: tools.read is not a function
          step2!.toolSet = { view: () => new Map() }
          currentMode = 'disposed'
          setTimeout(() => {
            ac2 = new AbortController()
            step2 = ptcStep(owner, ['read'], ac2.signal)
            currentMode = 'step2'
          }, 30)
          return {
            results: [{
              callId: p.calls[0]!.id,
              result: { isError: true, content: [{ type: 'text', text: 'Error: code run failed (exception): TypeError: tools.read is not a function' }] },
            }],
          }
        }
        step2ObservedSignalOk = !p.signal.aborted
        return { results: [{ callId: p.calls[0]!.id, result: { content: [{ type: 'text', text: 'second-done' }] } }] }
      },
    }),
  })

  try {
    const call1 = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'rt-ptc' },
      body: JSON.stringify({ dshName: 'read', arguments: {} }),
    })
    await firstEntered
    const call2 = fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': 'rt-ptc' },
      body: JSON.stringify({ dshName: 'read', arguments: {} }),
    })
    finishFirst()
    const [r1, r2] = await Promise.all([call1, call2])
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.equal(((await r1.json()) as { text: string }).text, 'first-done')
    assert.equal(((await r2.json()) as { text: string }).text, 'second-done')
    assert.equal(step2ObservedSignalOk, true, 'queued PTC call must rebuild execSignal from live rebound step')
    assert.equal(execCount, 5)
  } finally {
    await bridge.close()
  }
})
