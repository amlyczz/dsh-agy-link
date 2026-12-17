import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { resolve } from 'node:path'
import { acpSessionServer, acpTurnOwner, bindAcpTurn, sealAcpTurn } from '../../src/host/acp-session-route.ts'
import { BridgeSteps, captureTurn, type BridgeStep } from '../../src/host/bridge-steps.ts'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'

const names = ['bash', 'update_team_brief', 'send_message', 'list_agents']
const tools = names.map(name => ({ name, description: name, parameters: { type: 'object' } }))

async function setup(t: TestContext, disposeBeforeBinding = false) {
  const steps = new BridgeSteps()
  const agent = { session: { id: 'replay' } }
  const turn = new AbortController()
  const calls: string[] = []
  let dispose: () => void
  let other: BridgeStep | undefined
  let onExecute: (() => void) | undefined
  let onGap: (() => void) | undefined
  const bridge = await startMcpBridge({
    bridgeScript: resolve('src/host/bridge.mjs'), allowlist: () => '',
    callRebindWaitMs: 5000,
    resolveStep: key => {
      const step = other ?? steps.resolve(key)
      if (!step && onGap) { const notify = onGap; onGap = undefined; notify() }
      return step
    },
    tools: () => ({
      schemas: () => { throw new Error('no global fallback') },
      execute: async ({ calls: batch, agent: caller }) => {
        assert.equal(caller, agent)
        calls.push(batch[0]!.name)
        if (onExecute) { const hook = onExecute; onExecute = undefined; hook() }
        return { results: batch.map(c => ({ callId: c.id, result: { text: c.name } })) }
      },
    }),
  })
  let finish!: () => void
  const held = new Promise<void>(resolve => { finish = resolve })
  const enter = (signal = turn.signal, admitted = tools) => {
    const entries = new Map(admitted.map(tool => [tool.name, tool]))
    const toolSet = { view: () => entries }
    dispose = () => entries.clear()
    steps.capture({ agent, signal, toolSet })
    return steps.enter(agent, { sessionId: agent.session.id, signal, tools: admitted }, undefined, bridge.noteToolsChanged)!
  }
  let lease = enter()
  const token = lease.bind('same-account')
  const receipt = sealAcpTurn(bridge, token, lease.owner())
  if (disposeBeforeBinding) dispose!()
  const owner = acpTurnOwner(bridge, token, receipt)!
  assert.equal(acpTurnOwner(bridge, token, { ...receipt }), undefined)
  assert.equal(acpTurnOwner(bridge, 'foreign-route', receipt), undefined)
  assert.equal(acpTurnOwner({ ...bridge }, token, receipt), undefined)
  const server = acpSessionServer(bridge, agent.session.id, owner)!
  const env = Object.fromEntries(server.env.map(e => [e.name, e.value]))
  const route = env.DSH_MCP_ROUTE!
  if (disposeBeforeBinding) assert.equal(steps.resolve(token), undefined)
  const unbind = bindAcpTurn(bridge, owner, token, () => true)(route, token)
  t.after(async () => { unbind(); finish(); lease.close(); turn.abort(); await bridge.close() })
  const resume = (signal = turn.signal, admitted = tools) => {
    lease.hold(held)
    lease.close()
    lease = enter(signal, admitted)
    lease.resume()
    assert.ok(steps.resolve(token))
  }
  const request = (name?: string) => fetch(bridge.url + (name ? '/call' : '/tools'), {
    method: 'POST', headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': route },
    body: JSON.stringify({ dshName: name, arguments: {} }), signal: AbortSignal.timeout(2500),
  })
  const gap = () => {
    dispose()
    return new Promise<void>(resolve => { onGap = resolve })
  }
  return { resume, request, gap, unbind, calls, env, turn,
    switchAgent() { other = { ...steps.resolve(token)!, agent: { session: { id: agent.session.id } } } },
    failOnce(hook: () => void) { onExecute = () => { dispose(); hook(); throw new Error('unknown tool') } },
    rebind() { return bridge.bindProcessRoute(route, token) },
  }
}

test('one ACP grant spans four agy_tool steps including a disposed tool set before discovery and dispatch', async t => {
  const s = await setup(t)
  for (const [index, name] of names.entries()) {
    if (index === 1) s.resume()
    const seen = index === 2 ? s.gap() : undefined
    const listing = s.request()
    if (seen) { await seen; await sleep(10); s.resume() }
    const res = await listing
    assert.equal(res.status, 200)
    const body = await res.json() as { tools: { dshName: string }[]; reason?: string }
    assert.equal(body.reason, undefined, name)
    assert.ok(body.tools.some(tool => tool.dshName === name), name)
    const duringCall = index === 3 ? s.gap() : undefined
    const call = s.request(name)
    if (duringCall) { await duringCall; await sleep(10); s.resume() }
    assert.equal((await call).status, 200, name)
  }
  assert.deepEqual(s.calls, names)
})

test('the actual stdio bridge can discover a tool across an ACP replay cut without polling a later grant', async t => {
  const s = await setup(t)
  const child = spawn(process.execPath, [resolve('src/host/bridge.mjs')], { env: s.env })
  const done = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  t.after(async () => { child.stdin.end(); await done })
  const seen = s.gap()
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message' } }) + '\n')
  await seen
  await sleep(10)
  s.resume()
  const reply = JSON.parse((await lines.next()).value!)
  assert.equal(reply.error, undefined)
  assert.equal(reply.result.content[0].text, 'send_message')
})

for (const mode of ['unbind', 'new turn', 'other agent', 'abort']) {
  test('ACP immediately rejects an old alias after ' + mode, async t => {
    const s = await setup(t)
    if (mode === 'unbind') s.unbind()
    if (mode === 'new turn') s.resume(new AbortController().signal)
    if (mode === 'other agent') s.switchAgent()
    if (mode === 'abort') s.turn.abort()
    const response = await s.request('send_message')
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: 'inactive ACP session route' })
    assert.deepEqual((await s.request().then(r => r.json()) as { tools: unknown[] }).tools, [])
    assert.deepEqual(s.calls, [])
  })
}

test('unbinding wakes a parked ACP call before the rebind deadline', async t => {
  const s = await setup(t)
  const seen = s.gap()
  const call = s.request('send_message')
  await seen
  await sleep(10)
  s.unbind()
  const denied = await call
  assert.equal(denied.status, 403)
  assert.deepEqual(await denied.json(), { error: 'inactive ACP session route' })
  s.resume(new AbortController().signal)
  t.after(s.rebind())
  assert.equal((await s.request('list_agents')).status, 200)
  assert.deepEqual(s.calls, ['list_agents'])
})

test('a parked call cannot borrow a replacement grant even on the same turn', async t => {
  const s = await setup(t)
  const seen = s.gap()
  const call = s.request('send_message')
  await seen
  await sleep(10)
  s.resume()
  t.after(s.rebind())
  assert.equal((await call).status, 403)
  assert.deepEqual(s.calls, [])
  assert.equal((await s.request('list_agents')).status, 200)
})

test('a retry must respect narrower tools after a same-turn handoff', async t => {
  const s = await setup(t)
  s.failOnce(() => s.resume(s.turn.signal, tools.filter(tool => tool.name !== 'bash')))
  assert.equal((await s.request('bash')).status, 403)
  assert.deepEqual(s.calls, ['bash'])
})

test('legacy steps without turnSignal still require a stable agent', () => {
  const agent = { session: { id: 'legacy' } }
  const step = { agent, schemas: tools, signal: new AbortController().signal, toolSet: { view: () => new Map() } }
  let current: BridgeStep | undefined = step
  const valid = captureTurn(() => current)
  current = undefined
  assert.ok(valid())
  current = { ...step, signal: new AbortController().signal }
  assert.ok(valid())
  current = { ...step, agent: { ...agent } }
  assert.equal(valid(), false)
  current = step
  assert.equal(valid(), false)
})

for (const revoke of [false, true]) {
  test('stale dispatch during ACP replay ' + (revoke ? 'fails closed after unbind' : 'retries only on the same turn'), async t => {
    const s = await setup(t)
    s.failOnce(() => {
      const timer = setTimeout(() => revoke ? s.unbind() : s.resume(), 10)
      t.after(() => clearTimeout(timer))
    })
    assert.equal((await s.request('bash')).status, revoke ? 403 : 200)
    assert.deepEqual(s.calls, revoke ? ['bash'] : ['bash', 'bash'])
  })
}

for (const outcome of ['resume', 'revoke', 'new-turn'] as const) {
  test('disposed before both descriptor and bind: ' + outcome, async t => {
    const s = await setup(t, true)
    const gap = s.gap()
    const pending = s.request('bash')
    await gap
    if (outcome === 'revoke') s.unbind()
    else if (outcome === 'new-turn') s.resume(new AbortController().signal)
    else s.resume()
    assert.equal((await pending).status, outcome === 'resume' ? 200 : 403)
    assert.deepEqual(s.calls, outcome === 'resume' ? ['bash'] : [])
    const listing = await (await s.request()).json() as { reason?: string }
    assert.equal(listing.reason, outcome === 'resume' ? undefined : 'no-step-binding')
  })
}
