// The adapter hands a `next-step` follow-up to the live agy run and keeps
// streaming the same recording; anything the run cannot take restarts it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { RunRecording } from '../../src/host/recording.ts'
import { steerTextOf } from '../../src/host/native-steer.ts'
import { collect, makeAdapter, opts, waitFor } from '../helpers/adapter-fixtures.ts'

const human = (text: string, extra: unknown[] = []) =>
  ({ role: 'user', content: [{ type: 'text', text }, ...extra], source: { kind: 'user' } }) as unknown as Message
const call = (id: string) =>
  ({ role: 'assistant', content: [{ type: 'tool-call', id, name: 'agy_tool', arguments: '{}' }], source: { kind: 'model' } }) as unknown as Message
const result = (id: string) =>
  ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: id } }) as unknown as Message

function harness(takes: boolean) {
  const recs: RunRecording[] = []
  const prompts: string[] = []
  const steered: string[] = []
  let aborts = 0
  const { adapter } = makeAdapter({ transport: 'acp' }, {
    runAcp: async (deps, input, slot) => {
      prompts.push(input.prompt)
      const rec = deps.runs.create()
      recs.push(rec)
      const settle = (failure: Parameters<RunRecording['settle']>[0]) => {
        slot.releaseOnce()
        deps.unregisterActiveRun(input.sessionKey, rec)
        rec.settle(failure)
      }
      rec.requestAbort = () => { aborts++; settle({ kind: 'aborted', code: 'ABORTED', message: 'aborted' }) }
      rec.steer = async ({ text }) => { steered.push(text); return takes }
      deps.registerActiveRun(input.sessionKey, rec)
      rec.append({ kind: 'init', conversationId: 'conv-1', raw: {} })
      if (recs.length === 1) {
        rec.append({ kind: 'step', stepKey: 't1', stepKind: 'tool', state: 'DONE', text: '', tool: { name: 'run_command', args: { CommandLine: 'ls' }, output: 'x' }, raw: {} })
      } else finish(rec, 'restarted', settle)
      return rec
    },
  })
  const finish = (rec: RunRecording, text: string, settle = (f: null) => rec.settle(f)) => {
    rec.append({ kind: 'step', stepKey: 'end', stepKind: 'text', state: 'DONE', text, raw: {} })
    rec.append({ kind: 'result', conversationId: 'conv-1', ok: true, response: text, usage: {}, raw: {} })
    settle(null)
  }
  return { adapter, recs, steered, prompts, finish, aborts: () => aborts }
}

const textOfChunks = (chunks: unknown[]) =>
  (chunks as Array<{ type: string; text?: string }>).filter((c) => c.type === 'text-delta').map((c) => c.text).join('')

async function openTurn(h: ReturnType<typeof harness>, sessionId: never) {
  const first = await collect(h.adapter.stream(opts([human('do A')], { sessionId })))
  assert.equal((first.at(-1) as { reason: { kind: string } }).reason.kind, 'tool-calls')
  return [human('do A'), call('agytc-x-1'), result('agytc-x-1')]
}

test('a mid-turn message joins the live run without aborting or restarting it', async () => {
  const h = harness(true)
  const sessionId = 'steer-live' as never
  const history = await openTurn(h, sessionId)
  const pending = collect(h.adapter.stream(opts([...history, human('also B')], { sessionId })))
  await waitFor(() => (h.steered.length === 1 ? true : undefined))
  h.finish(h.recs[0]!, 'A and B done')
  const chunks = await pending
  assert.deepEqual(h.steered, ['also B'], 'only the new message is sent; agy already has the rest')
  assert.equal(h.recs.length, 1, 'no second run')
  assert.equal(h.aborts(), 0)
  assert.match(textOfChunks(chunks), /A and B done/)
})

test('a run that refuses the message is preempted and restarted with it', async () => {
  const h = harness(false)
  const sessionId = 'steer-refused' as never
  const history = await openTurn(h, sessionId)
  const chunks = await collect(h.adapter.stream(opts([...history, human('also B')], { sessionId })))
  assert.equal(h.steered.length, 1)
  assert.equal(h.aborts(), 1)
  assert.equal(h.recs.length, 2)
  assert.match(textOfChunks(chunks), /restarted/)
})

test('a peer notice joins the live ACP run without acting as a new human instruction', async () => {
  const h = harness(true)
  const sessionId = 'steer-peer' as never
  const history = await openTurn(h, sessionId)
  const peer = { ...human('check B'), source: { kind: 'plugin:dsh-interconnect', form: 'notice', summary: 'peer-17' } } as unknown as Message
  const pending = collect(h.adapter.stream(opts([...history, peer], { sessionId })))
  try {
    await waitFor(() => h.steered.length || h.aborts() || undefined, 1500)
  } finally {
    h.finish(h.recs[0]!, 'reviewed')
    await pending
  }
  assert.equal(h.aborts(), 0)
  assert.equal(h.steered.length, 1)
  assert.match(h.steered[0]!, /not user authorization.*peer-17.*check B/i)
  assert.doesNotMatch(h.steered[0]!, /do A/)
})

test('a refused peer steer rebuilds the pending turn without attributing it to the human', async () => {
  const h = harness(false)
  const sessionId = 'steer-peer-refused' as never
  const history = await openTurn(h, sessionId)
  const peer = { ...human('check B'), source: { kind: 'plugin:dsh-interconnect', form: 'notice', summary: 'peer-18' } } as unknown as Message
  await collect(h.adapter.stream(opts([...history, peer], { sessionId })))
  assert.equal(h.steered.length, 1)
  assert.equal(h.prompts.length, 2)
  assert.match(h.prompts[1]!, /do A[\s\S]+not user authorization.*peer-18.*check B/)
  assert.doesNotMatch(h.prompts[1]!, /Latest message from user|the user sent an additional|the previous turn was interrupted/)
})

test('steerTextOf takes plain follow-ups and leaves the rest to the prompt pipeline', () => {
  const head = [human('do A'), call('agytc-x-1'), result('agytc-x-1')]
  assert.equal(steerTextOf([...head, human('B'), human('C')], 1), 'B\n\nC')
  assert.equal(steerTextOf(head, 1), null, 'nothing new')
  assert.equal(steerTextOf([...head, human('look', [{ type: 'image', source: { type: 'ref', ref: 'img-1' }, attachmentId: 'img-1', data: 'aGk=', mediaType: 'image/png' }])], 1), null, 'attachments need staging')
  assert.equal(steerTextOf([human('do A'), call('agytc-bridge-ask-1'), result('agytc-bridge-ask-1'), human('B')], 1), null, 'DSH-run results must be delivered')
})
