import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendCapped, MAX_STREAM_TEXT_CHARS as limit, STREAM_TEXT_TRUNCATION_MARKER as marker } from '../../src/common/stream-cap.ts'
import { acpUpdateToAgyEvents, createAcpStreamState, resetAcpText } from '../../src/features/acp/protocol.ts'
import { EventMapper } from '../../src/provider/mapper/event-mapper.ts'
import { STREAMED_URL_MAX_LENGTH, URL_TRUNCATED_NOTICE } from '../../src/provider/mapper/text.ts'

const result = { kind: 'result' as const, response: '', ok: true, usage: { output_tokens: 17 }, raw: {}, conversationId: 'cid' }
const full = 'a'.repeat(limit)

test('exact fit is not truncated; overflow marks once without splitting UTF-16 pairs', () => {
  assert.deepEqual(appendCapped('ab', 'cd', false, 4), { text: 'abcd', truncated: false })
  assert.deepEqual(appendCapped('ab', '😀', false, 3), { text: 'ab' + marker, truncated: true })
  const split = appendCapped('ab\ud83d', '\ude00', false, 3)
  assert.equal(split.text, 'ab' + marker)
  assert.deepEqual(appendCapped(split.text, 'more', split.truncated, 3), split)
})

test('ACP caps the retained response, not fragments or step usage', () => {
  const state = createAcpStreamState()
  state.lastUsage = { output_tokens: 17 }
  const feed = (text: string) => acpUpdateToAgyEvents('cid', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }, state)[0]
  feed(full)
  assert.ok(!state.accumulatedTextTruncated)
  feed('extra')
  const step = feed('tail')
  assert.equal(state.accumulatedTextTruncated, true)
  assert.ok(state.accumulatedText === full + marker)
  assert.ok(step?.kind === 'step' && step.fragment && step.text === 'tail')
  assert.deepEqual(step.usage, { output_tokens: 17 })
  resetAcpText(state)
  feed('retry')
  assert.equal(state.accumulatedText, 'retry')
  assert.equal(state.accumulatedTextTruncated, false)
})

test('URL breaker runs before retention; plan JSON, usage and live deltas survive overflow', () => {
  const mapper = new EventMapper({ runId: 'cap', cutOnTool: true, supportsPlanExit: 'direct' })
  const feed = (text: string) => [...mapper.map({ kind: 'step', stepKey: 'k', stepKind: 'text', fragment: true, text }, 0)]
  const chunks = [...feed('https://example.org/'), ...feed('b'.repeat(STREAMED_URL_MAX_LENGTH + 1) + ' end\n'), ...feed(full), ...feed('tail'), ...mapper.map(result, 1)]
  const live = chunks.flatMap(c => c.type === 'text-delta' ? [c.text] : []).join('')
  assert.equal(live.split(URL_TRUNCATED_NOTICE).length, 2)
  assert.ok(live.endsWith('tail'))
  const blocks = chunks.flatMap(c => c.type === 'block-end' ? [c.block] : [])
  const text = blocks.find(b => b.type === 'text')
  assert.ok(text?.text === live.slice(0, limit) + marker)
  const tool = blocks.find(b => b.type === 'tool-call')
  assert.ok(tool && tool.name === 'exit_plan_mode')
  assert.ok(JSON.parse(tool.arguments).plan.endsWith(marker.trimEnd()))
  assert.ok(chunks.some(c => c.type === 'usage' && c.usage.outputTokens === 17))
})

test('oversized reasoning fragments reconcile with snapshots and reset on block change', () => {
  const mapper = new EventMapper({ runId: 'cap', cutOnTool: true })
  const feed = (text: string, fragment: boolean) => [...mapper.map({ kind: 'step', stepKey: 'r', stepKind: 'thinking', fragment, text }, 0)]
  feed(full, true)
  feed('extra', true)
  const growing = feed(full + 'extra!', false)
  assert.ok(growing.some(c => c.type === 'reasoning-delta' && c.text === '!'))
  const rewritten = feed(full + 'different', false)
  assert.ok(rewritten.some(c => c.type === 'reasoning-delta' && c.text === '\n' + full + 'different'))
  const output = [...mapper.map({ kind: 'step', stepKey: 't', stepKind: 'text', text: 'answer' }, 1), ...mapper.map(result, 2)]
  assert.ok(output.some(c => c.type === 'block-end' && c.block.type === 'reasoning' && c.block.text === full + marker))
  assert.ok(output.some(c => c.type === 'block-end' && c.block.type === 'text' && c.block.text === 'answer'))
})

test('overflow never clips mirrored tool arguments, even when JSON itself exceeds the limit', () => {
  const mapper = new EventMapper({ runId: 'cap', cutOnTool: true })
  const payload = full + '"\n😀'
  Array.from(mapper.map({ kind: 'step', stepKey: 'r', stepKind: 'thinking', text: payload }, 0))
  const chunks = [...mapper.map({
    kind: 'step', stepKey: 'tool', stepKind: 'tool', text: '', state: 'DONE',
    tool: { name: 'write_to_file', args: { CodeContent: payload } },
  }, 1)]
  const tool = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.ok(tool?.type === 'block-end' && tool.block.type === 'tool-call')
  assert.ok(JSON.parse(tool.block.arguments).input.CodeContent === payload)
})
