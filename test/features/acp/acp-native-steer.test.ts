// Native mid-turn steering: a second `session/prompt` joins the running turn.
// agy answers the first request `end_turn` at once and settles the turn on the
// second one, so the early answer must never end the DSH turn.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { bindRunSteer, type AcpSteer } from '../../../src/features/acp/steer.ts'
import { runAcpTurn, type AcpTurnHost } from '../../../src/features/acp/turn.ts'
import type { AttemptInput } from '../../../src/provider/attempt.ts'

type Reply = { resolve: (v: Record<string, unknown>) => void; reject: (e: unknown) => void; prompt: unknown }

function startTurn(over: Partial<Parameters<typeof runAcpTurn>[1]> = {}) {
  const replies: Reply[] = []
  const cancelled: string[] = []
  let steer: AcpSteer | null = null
  const host: AcpTurnHost = {
    subscribeSession: () => () => {},
    request: (_method, params) => new Promise((resolve, reject) => { replies.push({ resolve, reject, prompt: params.prompt }) }),
    cancelSession: (sid) => { cancelled.push(sid) },
  }
  const turn = runAcpTurn(host, {
    sessionId: 's1', text: 'first', timeoutMs: 60_000, onUpdate: () => {},
    onSteerReady: (s) => { steer = s }, ...over,
  })
  return { replies, cancelled, turn, steer: () => steer }
}

test('a steered turn settles on the second prompt, not on the early end_turn of the first', async () => {
  const t = startTurn()
  const accepted = t.steer()!('also do B')
  assert.deepEqual(t.replies[1]!.prompt, [{ type: 'text', text: 'also do B' }])
  t.replies[0]!.resolve({ stopReason: 'end_turn', from: 'first' })
  assert.equal(await accepted, true)
  let settled = false
  void t.turn.then(() => { settled = true })
  await new Promise((r) => setImmediate(r))
  assert.equal(settled, false, 'the turn keeps running after the handover')
  assert.notEqual(t.steer(), null, 'and can be steered again')
  t.replies[1]!.resolve({ stopReason: 'end_turn', from: 'second' })
  assert.equal((await t.turn).from, 'second')
  assert.deepEqual(t.cancelled, [], 'nothing was cancelled')
  assert.equal(t.steer(), null, 'a finished turn exposes no steer')
})

test('several steers in one turn: only the newest prompt settles it', async () => {
  const t = startTurn()
  const a = t.steer()!('B')
  t.replies[0]!.resolve({ stopReason: 'end_turn' })
  assert.equal(await a, true)
  const b = t.steer()!('C')
  t.replies[1]!.resolve({ stopReason: 'end_turn' })
  assert.equal(await b, true)
  t.replies[2]!.resolve({ stopReason: 'end_turn', from: 'third' })
  assert.equal((await t.turn).from, 'third')
})

test('a refused steer leaves the running turn in charge', async () => {
  const t = startTurn()
  const accepted = t.steer()!('B')
  t.replies[1]!.reject(new Error('a prompt is already running'))
  assert.equal(await accepted, false)
  t.replies[0]!.resolve({ stopReason: 'end_turn', from: 'first' })
  assert.equal((await t.turn).from, 'first')
})

test('a failure after the handover fails the turn', async () => {
  const t = startTurn()
  const accepted = t.steer()!('B')
  t.replies[0]!.resolve({ stopReason: 'end_turn' })
  assert.equal(await accepted, true)
  t.replies[1]!.reject(new Error('boom'))
  await assert.rejects(t.turn, /boom/)
})

test('a server that queues the prompt instead of taking it over is reported as not steered', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  const t = startTurn()
  const accepted = t.steer()!('B')
  ctx.mock.timers.tick(3_000)
  assert.equal(await accepted, false)
  t.replies[1]!.resolve({ stopReason: 'end_turn' })
  await t.turn
})

test('Stop after a steer still cancels the turn', async () => {
  const ctrl = new AbortController()
  const t = startTurn({ signal: ctrl.signal })
  const accepted = t.steer()!('B')
  t.replies[0]!.resolve({ stopReason: 'end_turn' })
  await accepted
  ctrl.abort()
  await assert.rejects(t.turn, /aborted/)
  assert.deepEqual(t.cancelled, ['s1'])
})

test('bindRunSteer extends the message watermark only when agy took the message', async () => {
  const before = [{ role: 'user' }] as unknown as Message[]
  const after = [...before, { role: 'user' }] as unknown as Message[]
  const input = { isAux: false, activeModel: 'm1', messages: before } as unknown as AttemptInput
  const rec: Parameters<typeof bindRunSteer>[0] = { isSettled: false, isAbortRequested: false, steer: null }
  const bind = bindRunSteer(rec, input)
  bind(async () => false)
  assert.equal(await rec.steer!({ text: 'x', messages: after, activeModel: 'm1' }), false)
  assert.equal(input.messages, before)
  bind(async () => true)
  assert.equal(await rec.steer!({ text: 'x', messages: after, activeModel: 'm2' }), false, 'a model switch needs a new run')
  assert.equal(await rec.steer!({ text: 'x', messages: after, activeModel: 'm1' }), true)
  assert.equal(input.messages, after)
  bind(null)
  assert.equal(rec.steer, null)
})
