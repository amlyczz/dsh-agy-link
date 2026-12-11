import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Err } from '../../src/common/types.ts'
import { EventMapper } from '../../src/host/mapper.ts'

test('EventMapper suppresses transient upstream failure banners across fragments and snapshots', () => {
  const fragMapper = new EventMapper({ runId: 'run-transient-frag', cutOnTool: false })
  const f1 = [...fragMapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: '⚠ There was a network issue ' }, 0)]
  const f2 = [...fragMapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: 'connecting to the server, please try again.' }, 1)]
  const f3 = [...fragMapper.map({ kind: 'result', conversationId: 'c-tr', ok: true, response: '⚠ There was a network issue connecting to the server, please try again.', usage: {}, raw: {} }, 2)]
  const f4 = [...fragMapper.emitFailure('error', Err.NETWORK, 'network issue')]
  const leakedFrag = [...f1, ...f2, ...f3, ...f4].filter((c) => c.type === 'text-delta')
  assert.equal(leakedFrag.length, 0)
  assert.equal(fragMapper.isFinished, true)

  const snapMapper = new EventMapper({ runId: 'run-transient-snap', cutOnTool: false })
  const s1 = [...snapMapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', text: '⚠ Our servers are experiencing high traffic right now, please try again in a minute.' }, 0)]
  const s2 = [...snapMapper.map({ kind: 'result', conversationId: 'c-snap', ok: true, response: '⚠ Our servers are experiencing high traffic right now, please try again in a minute.', usage: {}, raw: {} }, 1)]
  assert.equal([...s1, ...s2].filter((c) => c.type === 'text-delta').length, 0)
  assert.equal(snapMapper.isFinished, false)
})


test('EventMapper removes a complete folded failure tail and preserves inline warnings', () => {
  const mapper = new EventMapper({ runId: 'run-folded-banner', cutOnTool: false })
  const parts = ['Checked output.\n⚠ agent executor error:\n', '  proxyconnect tcp:\n  TLS handshake timeout']
  const chunks = parts.flatMap((text, index) => [...mapper.map({
    kind: 'step', stepKey: 'one', stepKind: 'text', fragment: true, text,
  }, index)])
  chunks.push(...mapper.map({ kind: 'result', conversationId: 'cli', ok: true, response: parts.join(''), usage: {}, raw: {} }, 2))
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Checked output.\n')
  assert.equal(mapper.isFinished, false)

  const prose = new EventMapper({ runId: 'run-inline-warning', cutOnTool: false })
  const fragments = ['Example from a log: ', '⚠ connection reset by peer']
  const output = fragments.flatMap((text, index) => [...prose.map({
    kind: 'step', stepKey: 'two', stepKind: 'text', fragment: true, text,
  }, index)])
  output.push(...prose.map({ kind: 'result', conversationId: 'cli', ok: true, response: fragments.join(''), usage: {}, raw: {} }, 2))
  assert.equal(output.filter(c => c.type === 'text-delta').map(c => c.text).join(''), fragments.join(''))
  assert.equal(prose.isFinished, true)
})

test('EventMapper takes the line position and pending warning from a cumulative snapshot before a delta', () => {
  for (const [parts, expected] of [
    [[['Example: ', false], ['⚠ broken pipe', true]], 'Example: ⚠ broken pipe'],
    [[['Example: ', true], ['Example: \n', false], ['⚠ broken pipe', true]], 'Example: \n'],
    [[['Example:\n', true], ['⚠ ', true], ['Example:\n⚠ broken pipe', false]], 'Example:\n'],
    [[['⚠ broken pipe', false], ['\nThis was only an example.', true]], '⚠ broken pipe\nThis was only an example.'],
  ] as const) {
    const mapper = new EventMapper({ runId: 'run-mixed-warning', cutOnTool: false })
    const chunks = parts.flatMap(([text, fragment], index) => [...mapper.map(
      { kind: 'step', stepKey: 'one', stepKind: 'text', text, fragment }, index,
    )])
    chunks.push(...mapper.emitFailure('error', Err.NETWORK, 'test completion'))
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), expected)
  }
})
