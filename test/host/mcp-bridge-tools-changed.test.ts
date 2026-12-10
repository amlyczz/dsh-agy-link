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
import { startMcpBridge, type ToolsServiceLike } from '../../src/host/mcp-bridge.ts'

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

    // A request whose epoch is already current must not be parked.
    const immediate = await (await fetch(bridge.url + '/tools/wait?epoch=1&timeoutMs=10000', { headers: headers(bridge) })).json() as { epoch: number }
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

for (const includeUnboundEpoch of [true, false]) {
  test(`stdio announces the first binding while initial watch is pending (unbound epoch: ${includeUnboundEpoch})`, { timeout: 6_000 }, async t => {
    const bridgeScript = resolve('src/host/bridge.mjs')
    const schemas = TOOLS.schemas()
    const step = { agent: { session: { id: 'stdio' } }, signal: t.signal, schemas,
      toolSet: { view: () => new Map(schemas.map(tool => [tool.name, tool])) } }
    const execute: ToolsServiceLike['execute'] = async ({ calls }) => ({
      results: calls.map(call => ({ callId: call.id, result: { text: call.name } })),
    })
    const bridge = await startMcpBridge({ bridgeScript, tools: () => ({ ...TOOLS, execute }), allowlist: () => '',
      resolveStep: route => route === 'step-route' ? step : undefined })
    const pollStarted = gate()
    const releasePoll = gate()
    let firstPoll = true
    const proxy = createServer((req, res) => {
      const aborter = new AbortController()
      res.on('close', () => aborter.abort())
      void (async () => {
        if (req.url?.startsWith('/tools/wait') && firstPoll) {
          firstPoll = false
          pollStarted.open()
          await releasePoll.pending
        }
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const upstream = await fetch(bridge.url + req.url, {
          method: 'POST', headers: { ...headers(bridge), 'x-dsh-route': 'process-route' },
          body: Buffer.concat(chunks), signal: aborter.signal,
        })
        const body = await upstream.json() as { reason?: string; epoch?: number }
        if (body.reason === 'no-step-binding' && !includeUnboundEpoch) delete body.epoch
        res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      })().catch(() => res.destroy())
    })
    proxy.listen(0, '127.0.0.1')
    t.after(async () => {
      releasePoll.open()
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
    assert.deepEqual((await rpc('tools/list')).tools, [])
    const unbind = bridge.bindProcessRoute('process-route', 'step-route')
    t.after(unbind)
    releasePoll.open()
    assert.deepEqual(await receive(), { jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    assert.deepEqual((await rpc('tools/list')).tools.map((tool: { name: string }) => tool.name), ['bash'])
    assert.deepEqual((await rpc('tools/call', { name: 'bash' })).content, [{ type: 'text', text: 'bash' }])
    const bound = await fetch(bridge.url + '/tools', { headers: { ...headers(bridge), 'x-dsh-route': 'process-route' } })
    assert.equal((await bound.json() as { epoch: number }).epoch, bridge.toolsEpoch())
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

test('issue #257: closing the bridge releases every parked waiter', async () => {
  const bridge = await startMcpBridge({ bridgeScript: '/unused', tools: () => TOOLS, allowlist: () => '' })
  const parked = fetch(bridge.url + '/tools/wait?epoch=0&timeoutMs=10000', { headers: headers(bridge) })
  await new Promise((r) => setTimeout(r, 20))
  await bridge.close()
  const res = await parked
  assert.equal(res.status, 200)
})
