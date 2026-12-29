import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { acpSessionServer, acpTurnOwner, bindAcpTurn, sealAcpTurn } from '../../src/host/acp-session-route.ts'
import { BridgeSteps } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'

const names = ['memory_search', 'memory_get']
const schemas = names.map(name => ({ name, description: name, parameters: { type: 'object' } }))
const toolStep = { declarations: schemas }

test('issue #464: grant-pinned ACP bridge bridges multi-second same-turn replay gaps without borrowing the next turn', async (t) => {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'sess-464' } }
  const turn = new AbortController()
  const executed: string[] = []

  // Match production wiring: resolveDispatch (respects step/end dispatch permit)
  // and default callRebindWaitMs (no test override), plus DSH_MCP_STEP_WAIT_MS=0.
  const bridge = await startMcpBridge({
    bridgeScript: resolve('src/host/bridge.mjs'),
    scope: () => 'host-only',
    allowlist: () => '',
    resolveStep: token => steps.resolveDispatch(token),
    tools: () => ({
      getAll: () => schemas,
      execute: async ({ calls }) => {
        const name = calls[0]!.name
        executed.push(name)
        return { results: calls.map(c => ({ callId: c.id, result: { content: [{ type: 'text', text: `ok:${c.name}` }] } })) }
      },
    }),
  })

  const key = 'same-acp-key'
  steps.capture({ agent, signal: turn.signal, toolStep } as never)
  let lease = steps.enter(agent, { sessionId: agent.session.id, signal: turn.signal, tools: schemas }, undefined, bridge.noteToolsChanged)!
  const token = lease.bind(key)
  const receipt = sealAcpTurn(bridge, token, lease.owner())
  const owner = acpTurnOwner(bridge, token, receipt)!
  const server = acpSessionServer(bridge, agent.session.id, owner)!
  const env = Object.fromEntries(server.env.map(e => [e.name, e.value]))
  assert.equal(env.DSH_MCP_STEP_WAIT_MS, '0')
  const route = env.DSH_MCP_ROUTE!
  const unbind = bindAcpTurn(bridge, owner, token, () => true)(route, token)

  const rebindSameTurn = () => {
    steps.capture({ agent, signal: turn.signal, toolStep } as never)
    lease = steps.enter(agent, { sessionId: agent.session.id, signal: turn.signal, tools: schemas }, undefined, bridge.noteToolsChanged)!
    const rebound = lease.bind(key)
    assert.equal(rebound, token, 'same-turn steps share the ACP route token')
    lease.resume()
  }

  t.after(async () => {
    unbind()
    turn.abort()
    lease.close()
    await bridge.close()
  })

  // --- Part 1: stdio bridge `tools/call` during a >1.5s replay gap ---
  // step/end closes step 1 and releases the lease (no open DSH step while DSH replays tools).
  lease.close()
  assert.equal(steps.resolveDispatch(token), undefined)

  const child = spawn(process.execPath, [resolve('src/host/bridge.mjs')], { env })
  const childDone = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  t.after(async () => { child.stdin.end(); await childDone })
  const rpc = async (id: number, method: string, params: unknown) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    while (true) {
      const msg = JSON.parse((await lines.next()).value!) as { id?: number }
      if (msg.id === id) return msg
    }
  }
  await rpc(1, 'initialize', {})
  // Allow the initialize-triggered tool watcher to settle before timing the call.
  await sleep(50)

  const startedAt = Date.now()
  const callPromise = rpc(2, 'tools/call', { name: 'memory_search', arguments: {} })
  // Simulate a ~1.8s DSH tool replay (longer than the old 1.5s rebind cap).
  await sleep(1_800)
  rebindSameTurn()

  const reply = await callPromise as { result?: { content?: Array<{ text?: string }> }; error?: { message?: string } }
  assert.equal(reply.error, undefined, `stdio tools/call must survive a >1.5s replay gap, got ${JSON.stringify(reply.error)}`)
  assert.match(String(reply.result?.content?.[0]?.text ?? ''), /memory_search/)
  assert.ok(Date.now() - startedAt >= 1_750, 'call must actually have waited for the rebind')

  // --- Part 2: direct `/call` during a >1.5s replay gap (agy cached tool list path) ---
  lease.close()
  assert.equal(steps.resolveDispatch(token), undefined)
  const directCall = fetch(bridge.url + '/call', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': route },
    body: JSON.stringify({ dshName: 'memory_get', arguments: {} }),
  })
  await sleep(1_800)
  rebindSameTurn()
  const directRes = await directCall
  const directBody = (await directRes.json()) as { ok?: boolean; text?: string; error?: string }
  assert.equal(directRes.status, 200, `direct /call must survive replay gap: ${JSON.stringify(directBody)}`)
  assert.equal(directBody.ok, true)

  // --- Part 3: security boundary — turn abort ends the wait promptly and never borrows a later turn ---
  lease.close()
  const orphanCall = fetch(bridge.url + '/call', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': route },
    body: JSON.stringify({ dshName: 'memory_search', arguments: {} }),
  })
  await sleep(150)
  const abortAt = Date.now()
  turn.abort()
  unbind()

  // Even if a brand-new turn binds on the same agent/session right after, the old grant must not run on it.
  const nextTurn = new AbortController()
  steps.capture({ agent, signal: nextTurn.signal, toolStep } as never)
  const nextLease = steps.enter(agent, { sessionId: agent.session.id, signal: nextTurn.signal, tools: schemas }, undefined, bridge.noteToolsChanged)!
  nextLease.bind('same-acp-key')
  nextLease.resume()

  const orphanRes = await orphanCall
  const orphanBody = (await orphanRes.json()) as { ok?: boolean; error?: string }
  assert.notEqual(orphanRes.status, 200, 'old grant must never execute on a later turn')
  assert.equal(orphanBody.ok, undefined)
  assert.ok(Date.now() - abortAt < 5_000, 'turn abort must release the parked wait promptly')
  nextLease.close()
})
