import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'

const bridgeScript = fileURLToPath(new URL('../../src/host/bridge.mjs', import.meta.url))

function latch(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function serveBridge(t: TestContext, onCall: (req: IncomingMessage, res: ServerResponse) => void) {
  const watcherStarted = latch()
  const watcherClosed = latch()
  const server = createServer((req, res) => {
    req.resume()
    if (req.url === '/tools') {
      res.end(JSON.stringify({ tools: [{ name: 'example', dshName: 'example' }] }))
    } else if (req.url?.startsWith('/tools/wait?')) {
      res.on('close', watcherClosed.resolve)
      watcherStarted.resolve()
    } else if (req.url === '/call') {
      onCall(req, res)
    } else {
      res.writeHead(404).end()
    }
  })
  server.listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    return new Promise<void>(resolve => server.close(() => resolve()))
  })
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const child = spawn(process.execPath, [bridgeScript], {
    env: { ...process.env, DSH_MCP_URL: `http://127.0.0.1:${addr.port}`, DSH_MCP_TOKEN: 'test', DSH_MCP_ROUTE: '' },
    windowsHide: true,
  })
  child.stdin.on('error', () => {})
  child.stderr.resume()
  t.after(() => { child.kill() })
  const closed = once(child, 'close')
  const output: Array<{ id?: number; error?: { message: string }; result?: { isError?: boolean; content?: Array<{ text: string }> } }> = []
  const lines = createInterface({ input: child.stdout, terminal: false })
  lines.on('line', line => output.push(JSON.parse(line)))
  const request = (id: number, method: string, params?: object) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
  return { child, closed, output, request, watcherStarted: watcherStarted.promise, watcherClosed: watcherClosed.promise }
}

test('the stdio bridge drains a tool call on EOF and closes its parked catalog watch', { timeout: 15_000 }, async t => {
  const callStarted = latch()
  const releaseCall = latch()
  const bridge = await serveBridge(t, (_req, res) => {
    callStarted.resolve()
    void releaseCall.promise.then(() => res.end(JSON.stringify({ ok: true, text: 'completed after EOF' })))
  })
  bridge.child.stdin.write(bridge.request(1, 'initialize'))
  await bridge.watcherStarted
  bridge.child.stdin.write(bridge.request(2, 'tools/call', { name: 'example' }))
  await callStarted.promise
  bridge.child.stdin.end()
  await bridge.watcherClosed
  releaseCall.resolve()
  assert.deepEqual(await bridge.closed, [0, null])
  assert.deepEqual(bridge.output.find(frame => frame.id === 2)?.result, { content: [{ type: 'text', text: 'completed after EOF' }] })
})

test('the stdio bridge accepts a native image when the host also returns its text fallback', { timeout: 15_000 }, async t => {
  const data = Buffer.alloc(8 * 1024 * 1024).toString('base64')
  const content = [{ type: 'image', data, mimeType: 'image/png' }]
  const bridge = await serveBridge(t, (_req, res) => {
    res.end(JSON.stringify({ ok: true, content, text: JSON.stringify({ content }) }))
  })
  bridge.child.stdin.end(bridge.request(1, 'tools/call', { name: 'example' }))
  assert.deepEqual(await bridge.closed, [0, null])
  const result = bridge.output.find(frame => frame.id === 1)?.result
  assert.equal(result?.isError, undefined)
  assert.ok(JSON.stringify(result?.content) === JSON.stringify(content), 'the native image arrives intact')
})

test('the stdio bridge rejects an oversized chunked HTTP result and drains the remaining requests', { timeout: 15_000 }, async t => {
  const bridge = await serveBridge(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.write('{"ok":true,"text":"')
    res.end('a'.repeat(32 * 1024 * 1024) + '"}')
  })
  bridge.child.stdin.end(bridge.request(1, 'tools/call', { name: 'example' }) + bridge.request(2, 'ping'))
  assert.deepEqual(await bridge.closed, [0, null])
  const result = bridge.output.find(frame => frame.id === 1)?.result
  assert.equal(result?.isError, true)
  assert.match(result?.content?.[0]?.text ?? '', /bridge response exceeds 32 MiB/)
  assert.deepEqual(bridge.output.find(frame => frame.id === 2)?.result, {})
})
