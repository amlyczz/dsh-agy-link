// Issue #257: the bridge advertises `tools.listChanged` and must actually tell
// agy when the tool set changes. The host parks `/tools/wait` requests and
// wakes them on an epoch bump; the bridge script forwards the MCP notification.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { BridgeSteps } from '../../src/host/bridge-steps.ts'
import { startMcpBridge, type ToolsServiceLike } from '../../src/host/mcp-bridge.ts'
import { createProcessRouteAliases, TOOL_ROUTE_EPOCHS_MAX, TOOL_WAITERS_MAX, ToolChangeHub } from '../../src/host/tool-change-hub.ts'

const TOOLS = {
  schemas: () => [{ name: 'bash', description: 'run', parameters: { type: 'object' } }],
  execute: async () => ({ content: [] }),
}

function headers(bridge: { token: string }): Record<string, string> {
  return { authorization: 'Bearer ' + bridge.token }
}

function gate() {
  let open!: () => void
  const pending = new Promise<void>(resolve => { open = resolve })
  return { open, pending }
}

test('issue #257: /tools/wait parks until the tool epoch changes', async () => {
  const bridge = await startMcpBridge({ bridgeScript: '/unused', tools: () => TOOLS, allowlist: () => '' })
  try {
    const version = await (await fetch(bridge.url + '/tools/version', { headers: headers(bridge) })).json() as { epoch: number }
    assert.equal(version.epoch, 0)
    assert.equal(bridge.toolsEpoch(), 0)

    const startedAt = Date.now()
    const waiting = fetch(bridge.url + '/tools/wait?epoch=0&timeoutMs=10000', { headers: headers(bridge) })
    await new Promise((r) => setTimeout(r, 40))
    bridge.noteToolsChanged()
    const changed = await (await waiting).json() as { epoch: number }
    assert.equal(changed.epoch, 1)
    assert.ok(Date.now() - startedAt < 2_000, 'a bump must answer the parked request immediately')

    // A request with a stale epoch must get the current value immediately.
    const immediate = await (await fetch(bridge.url + '/tools/wait?epoch=0&timeoutMs=10000', { headers: headers(bridge) })).json() as { epoch: number }
    assert.equal(immediate.epoch, 1)
  } finally {
    await bridge.close()
  }
})

test('issue #257: /tools includes diagnostic reason when no step binding matches', async () => {
  const bridge = await startMcpBridge({
    bridgeScript: '/unused',
    tools: () => TOOLS,
    allowlist: () => '',
    resolveStep: () => undefined,
  })
  try {
    const res = await fetch(bridge.url + '/tools', { headers: headers(bridge) })
    assert.equal(res.status, 200)
    const body = await res.json() as { tools: unknown[]; reason?: string; epoch: number }
    assert.deepEqual(body.tools, [])
    assert.equal(body.reason, 'no-step-binding')
    assert.equal(body.epoch, bridge.toolsEpoch())
  } finally {
    await bridge.close()
  }
})

for (const scenario of ['early-empty', 'no-empty-epoch', 'delayed-empty'] as const) {
  test(`stdio announces the first binding (${scenario})`, { timeout: 6_000 }, async t => {
    const bridgeScript = resolve('src/host/bridge.mjs')
    const schemas = [...TOOLS.schemas(), { name: 'notion-create-file-upload', description: 'upload', parameters: { type: 'object' } }]
    const step = { agent: { session: { id: 'stdio' } }, signal: t.signal, schemas,
      toolSet: { view: () => new Map(schemas.map(tool => [tool.name, tool])) } }
    const execute: ToolsServiceLike['execute'] = async ({ calls }) => ({
      results: calls.map(call => ({ callId: call.id, result: { text: call.name } })),
    })
    const bridge = await startMcpBridge({ bridgeScript, tools: () => ({ ...TOOLS, execute }), allowlist: () => '',
      resolveStep: route => route === 'step-route' ? step : undefined })
    const pollStarted = gate()
    const releasePoll = gate()
    const emptyCaptured = gate()
    const releaseEmpty = gate()
    const nextPoll = gate()
    let firstPoll = true
    const proxy = createServer((req, res) => {
      const aborter = new AbortController()
      res.on('close', () => aborter.abort())
      void (async () => {
        if (req.url?.startsWith('/tools/wait')) {
          if (firstPoll) {
            firstPoll = false
            pollStarted.open()
            await releasePoll.pending
          } else if (req.url === '/tools/wait?epoch=1') nextPoll.open()
        }
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const upstream = await fetch(bridge.url + req.url, {
          method: 'POST', headers: { ...headers(bridge), 'x-dsh-route': 'process-route' },
          body: Buffer.concat(chunks), signal: aborter.signal,
        })
        const body = await upstream.json() as { reason?: string; epoch?: number }
        if (body.reason === 'no-step-binding') {
          if (scenario === 'no-empty-epoch') delete body.epoch
          if (scenario === 'delayed-empty') {
            emptyCaptured.open()
            await releaseEmpty.pending
          }
        }
        res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      })().catch(() => res.destroy())
    })
    proxy.listen(0, '127.0.0.1')
    t.after(async () => {
      releasePoll.open()
      releaseEmpty.open()
      await new Promise<void>(done => { proxy.close(() => done()); proxy.closeAllConnections() })
      await bridge.close()
    })
    await once(proxy, 'listening')
    const address = proxy.address() as { port: number }
    const child = spawn(process.execPath, [bridgeScript], {
      env: { ...process.env, DSH_MCP_URL: `http://127.0.0.1:${address.port}`, DSH_MCP_TOKEN: bridge.token, DSH_MCP_ROUTE: 'process-route' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const closed = once(child, 'exit')
    t.after(async () => { child.kill(); await closed })
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const receive = async () => {
      const line = await lines.next()
      assert.equal(line.done, false, 'bridge exited before replying')
      return JSON.parse(line.value)
    }
    let nextId = 1
    const rpc = async (method: string, params?: unknown) => {
      const id = nextId++
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      const response = await receive()
      assert.equal(response.id, id)
      return response.result
    }
    await rpc('initialize')
    await pollStarted.pending
    const empty = rpc('tools/list')
    if (scenario === 'delayed-empty') await emptyCaptured.pending
    else assert.deepEqual((await empty).tools, [])
    t.after(bridge.bindProcessRoute('process-route', 'step-route'))
    releasePoll.open()
    if (scenario === 'delayed-empty') {
      // Agy receives the old no-step response only after the watcher sees epoch 1
      // and starts a long poll for changes beyond it. No further bind is coming.
      await nextPoll.pending
      releaseEmpty.open()
      assert.deepEqual((await empty).tools, [])
    }
    assert.deepEqual(await receive(), { jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    assert.deepEqual((await rpc('tools/list')).tools.map((tool: { name: string }) => tool.name), ['bash', 'notion-create-file-upload'])
    assert.deepEqual((await rpc('tools/call', { name: 'bash' })).content, [{ type: 'text', text: 'bash' }])
    // issue #399: a dynamically loaded tool may be called by its original DSH name
    // when the advertised name was compressed to fit AGY's 64-char limit.
    assert.deepEqual((await rpc('tools/call', { name: 'notion-create-file-upload' })).content,
      [{ type: 'text', text: 'notion-create-file-upload' }])
    const bound = await fetch(bridge.url + '/tools', { headers: { ...headers(bridge), 'x-dsh-route': 'process-route' } })
    assert.equal((await bound.json() as { epoch: number }).epoch, 1)
    assert.equal(bridge.toolsEpoch(), 0)
  })
}

test('issue #257: the tool wait route keeps the bearer check', async () => {
  const bridge = await startMcpBridge({ bridgeScript: '/unused', tools: () => TOOLS, allowlist: () => '' })
  try {
    assert.equal((await fetch(bridge.url + '/tools/version')).status, 401)
    assert.equal((await fetch(bridge.url + '/tools/wait?epoch=0')).status, 401)
  } finally {
    await bridge.close()
  }
})

test('process binding and step changes wake only their routes, and global changes wake both', { timeout: 6_000 }, async t => {
  const steps = new BridgeSteps()
  const bridge = await startMcpBridge({ bridgeScript: '/unused', tools: () => TOOLS, allowlist: () => '',
    resolveStep: route => steps.resolve(route) })
  t.after(() => bridge.close())
  const pollStarted = new Map<string, ReturnType<typeof gate>>()
  const pollFinished = new Set<string>()
  const originalWait = ToolChangeHub.prototype.waitForChange
  t.mock.method(ToolChangeHub.prototype, 'waitForChange', function (this: ToolChangeHub, ...args: Parameters<typeof originalWait>) {
    const waiting = originalWait.apply(this, args)
    const route = args[3] ?? ''
    pollStarted.get(route)?.open()
    return waiting.then(epoch => { pollFinished.add(route); return epoch })
  })
  const get = async (path: string, route: string) => {
    const res = await fetch(bridge.url + path, {
      headers: { ...headers(bridge), 'x-dsh-route': route }, signal: t.signal,
    })
    assert.equal(res.status, 200)
    return await res.json() as { epoch: number; reason?: string }
  }
  const park = (route: string, epoch: number) => {
    const started = gate()
    pollStarted.set(route, started)
    const result = get('/tools/wait?epoch=' + epoch, route).then(value => value.epoch)
    return { started: started.pending, result }
  }
  const createLease = (sessionId: string) => {
    const agent = { session: { id: sessionId } }
    const schemas = TOOLS.schemas()
    steps.capture({ agent, signal: t.signal, toolSet: { view: () => new Map(schemas.map(schema => [schema.name, schema])) } })
    return () => steps.enter(agent, { sessionId, tools: schemas, signal: t.signal }, undefined, bridge.noteToolsChanged)!
  }
  const createA = createLease('session-a')
  const leaseA = createA()
  const stepA = leaseA.bind('account')
  const leaseB = createLease('session-b')()
  bridge.bindProcessRoute('process-b', leaseB.bind('account'))
  const bEpoch = (await get('/tools', 'process-b')).epoch
  const aEpoch = (await get('/tools', 'process-a')).epoch
  const a = park('process-a', aEpoch)
  const b = park('process-b', bEpoch)
  await Promise.all([a.started, b.started])

  bridge.bindProcessRoute('process-a', stepA)
  const aBound = await a.result
  assert.ok(aBound > aEpoch)
  assert.equal((await get('/tools', 'process-a')).epoch, aBound)
  assert.equal((await get('/tools/version', 'process-b')).epoch, bEpoch)
  assert.equal(pollFinished.has('process-b'), false)

  const cutting = park('process-a', aBound)
  await cutting.started
  leaseA.close()
  const aCut = await cutting.result
  assert.ok(aCut > aBound)
  assert.equal((await get('/tools', 'process-a')).reason, 'no-step-binding')
  const rebinding = park('process-a', aCut)
  await rebinding.started
  assert.equal(createA().bind('account'), stepA)
  const aRebound = await rebinding.result
  assert.ok(aRebound > aCut)
  assert.equal((await get('/tools', 'process-b')).epoch, bEpoch)
  assert.equal(pollFinished.has('process-b'), false)

  const global = park('process-a', aRebound)
  await global.started
  bridge.noteToolsChanged()
  const globalEpoch = bridge.toolsEpoch()
  assert.ok(globalEpoch > Math.max(aRebound, bEpoch))
  assert.deepEqual(await Promise.all([global.result, b.result]), [globalEpoch, globalEpoch])
})

test('waiter limits allow more than 64 routes and reclaim an aborted route slot', async () => {
  const hub = new ToolChangeHub()
  const normal = new AbortController()
  const abort = new AbortController()
  const routes = Array.from({ length: 80 }, (_, i) => hub.waitForChange(0, 10_000, normal.signal, 'route-' + i))
  const aborted = hub.waitForChange(0, 10_000, abort.signal, 'crowded')
  const same = Array.from({ length: 7 }, () => hub.waitForChange(0, 10_000, normal.signal, 'crowded'))
  assert.equal(await hub.waitForChange(0, 10_000, normal.signal, 'crowded'), 0)
  abort.abort()
  assert.equal(await aborted, 0)
  const replacement = hub.waitForChange(0, 10_000, normal.signal, 'crowded')
  hub.noteChanged()
  assert.deepEqual(await Promise.all([...routes, ...same, replacement]), Array(88).fill(1))
})

test('route epoch eviction is bounded, keeps active waiters and advances stale cursors', async t => {
  const hub = new ToolChangeHub()
  const activeEpoch = hub.current('active')
  const active = hub.waitForChange(activeEpoch, 10_000, t.signal, 'active')
  hub.noteChanged('old')
  const oldEpoch = hub.current('old')
  hub.noteChanged('recent')
  for (let i = 0; i < TOOL_ROUTE_EPOCHS_MAX - 3; i++) hub.noteChanged('idle-' + i)
  const recentEpoch = hub.current('recent')
  hub.noteChanged('overflow')

  const fallback = hub.current('untracked')
  assert.equal(hub.current('old'), fallback)
  assert.ok(await hub.waitForChange(oldEpoch, 10_000, t.signal, 'old') > oldEpoch)
  assert.equal(hub.current('recent'), recentEpoch)
  assert.equal(hub.current('active'), activeEpoch)

  for (let i = 0; i < TOOL_ROUTE_EPOCHS_MAX; i++) hub.noteChanged('new-' + i)
  assert.equal(hub.current('idle-0'), hub.current('untracked'))
  assert.equal(hub.current('active'), activeEpoch)
  hub.noteChanged('active')
  assert.ok(await active > activeEpoch)
  assert.equal(hub.current(), 0)
})

test('empty-route waiters cannot exhaust capacity for a named route', async t => {
  const hub = new ToolChangeHub()
  const empty = Array.from({ length: TOOL_WAITERS_MAX }, () => hub.waitForChange(0, 10_000, t.signal))
  const named = hub.waitForChange(0, 10_000, t.signal, 'named')
  hub.noteChanged('named')
  assert.equal(await named, 1)
  assert.equal(await empty[8], 0)
  hub.noteChanged()
  assert.deepEqual(await Promise.all(empty.slice(0, 8)), Array(8).fill(hub.current()))
  assert.deepEqual(await Promise.all(empty.slice(8)), Array(TOOL_WAITERS_MAX - 8).fill(0))
})

test('a stale unbind cannot remove a replacement process alias', () => {
  const changed: string[] = []
  const aliases = createProcessRouteAliases(route => { changed.push(route) })
  const unbindOld = aliases.bind('process-a', 'step-a')
  const unbind = aliases.bind('process-a', 'step-a')
  aliases.bind('another-a', 'step-a')
  aliases.bind('process-b', 'step-b')
  unbindOld()
  assert.equal(aliases.resolve('process-a'), 'step-a')
  assert.deepEqual(aliases.targetsFor('step-a'), ['step-a', 'process-a', 'another-a'])
  assert.deepEqual(aliases.targetsFor('process-a'), ['process-a', 'another-a'])
  assert.deepEqual(changed, ['process-a', 'process-a', 'another-a', 'process-b'])
  unbind()
  assert.equal(aliases.resolve('process-a'), 'process-a')
})

test('issue #257: closing the bridge releases every parked waiter', async t => {
  const bridge = await startMcpBridge({ bridgeScript: '/unused', tools: () => TOOLS, allowlist: () => '' })
  const waiterParked = gate()
  const originalWait = ToolChangeHub.prototype.waitForChange
  t.mock.method(ToolChangeHub.prototype, 'waitForChange', function (this: ToolChangeHub, ...args: Parameters<typeof originalWait>) {
    waiterParked.open()
    return originalWait.apply(this, args)
  })
  const parked = fetch(bridge.url + '/tools/wait?epoch=0&timeoutMs=10000', { headers: headers(bridge) })
  await waiterParked.pending
  await bridge.close()
  const res = await parked
  assert.equal(res.status, 200)
})
