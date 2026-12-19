import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventMapper } from '../../src/provider/mapper/event-mapper.ts'
import { normalizeFileLinks, splitPendingMarkdownLink } from '../../src/provider/mapper/text.ts'


// issue #202: a `[label](file:///...)` link split across stream chunks never
// gets rewritten by normalizeFileLinks, so DSH renders plain text instead of a
// blue file link. The unterminated tail must be held until it closes.
test('splitPendingMarkdownLink holds an unterminated link tail', () => {
  assert.deepEqual(splitPendingMarkdownLink('see [a](file:///x'), { ready: 'see ', pending: '[a](file:///x' })
  // A closed link passes straight through.
  assert.deepEqual(splitPendingMarkdownLink('see [a](file:///x) done'), { ready: 'see [a](file:///x) done', pending: '' })
  // No link at all.
  assert.deepEqual(splitPendingMarkdownLink('plain text'), { ready: 'plain text', pending: '' })
  // Labels belong to the held fragment.
  assert.deepEqual(splitPendingMarkdownLink('x [the label](/Users/a'), { ready: 'x ', pending: '[the label](/Users/a' })
  // Trailing `]` and unclosed `[label` on current line are also held across chunk boundaries.
  assert.deepEqual(splitPendingMarkdownLink('see [stage_02'), { ready: 'see ', pending: '[stage_02' })
  assert.deepEqual(splitPendingMarkdownLink('see [stage_02]'), { ready: 'see ', pending: '[stage_02]' })
  // Ordinary `[1] text` on a line does not stall once closed with following prose.
  assert.deepEqual(splitPendingMarkdownLink('[1] Pick this option'), { ready: '[1] Pick this option', pending: '' })
  // Image prefixes stay attached when held.
  assert.deepEqual(splitPendingMarkdownLink('look ![alt'), { ready: 'look ', pending: '![alt' })
  // Never buffer unboundedly: a lone '[' far from the tail is emitted.
  const huge = '[' + 'a'.repeat(5000)
  assert.equal(splitPendingMarkdownLink(huge).pending, '')
})

test('EventMapper rewrites file:// links split inside [label or between ] and (file://...)', () => {
  const mapper = new EventMapper({ runId: 'r-link-split', cutOnTool: true })
  const c1 = [...mapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: '[stage_01.png](file:///D:/a.png) & [stage_02' }, 0)]
  const c2 = [...mapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: '_overpass.png](file:///D:/b.png) — ok ' }, 1)]
  const c3 = [...mapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: '[split_bracket]' }, 2)]
  const c4 = [...mapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: '(file:///D:/c.png) done' }, 3)]
  const c5 = [...mapper.map({ kind: 'result', conversationId: 'c1', ok: true, response: '', usage: {}, raw: {} }, 4)]
  const out = [...c1, ...c2, ...c3, ...c4, ...c5]
    .filter((c) => c.type === 'text-delta')
    .map((c) => (c as { text: string }).text)
    .join('')
  assert.equal(out, '[stage_01.png](D:/a.png) & [stage_02_overpass.png](D:/b.png) — ok [split_bracket](D:/c.png) done')
})

test('normalizeFileLinks handles angle-bracketed, localhost, and extra-slash file:// URIs', () => {
  assert.equal(
    normalizeFileLinks('[spaced](<file:///D:/my dir/a.png>)'),
    '[spaced](<D:/my dir/a.png>)',
  )
  assert.equal(
    normalizeFileLinks('[local](file://localhost/D:/a.png)'),
    '[local](D:/a.png)',
  )
  assert.equal(
    normalizeFileLinks('[extra](file:////D:/a.png)'),
    '[extra](D:/a.png)',
  )
  assert.equal(
    normalizeFileLinks('[posix](file:////home/user/a.png)'),
    '[posix](/home/user/a.png)',
  )
})


test('EventMapper holds leading whitespace-only text and discards orphaned "\\n" before fallback or tool cut', () => {
  const mapper = new EventMapper({ runId: 'r-ws-fallback', cutOnTool: true, initialSawText: true })
  const c1 = [...mapper.map({ kind: 'step', stepKey: 't0', stepKind: 'thinking', text: 'planning', raw: {} }, 0)]
  const c2 = [...mapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: '\n' }, 1)]
  assert.equal(c1.some((c) => c.type === 'text-delta'), false)
  assert.equal(c2.length, 0, 'lone newline before any real text must not open a text block')

  // Later real text preserves leading newline cleanly.
  const c3 = [...mapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: 'Actual reply' }, 2)]
  const text3 = c3.filter((c) => c.type === 'text-delta').map((c) => (c as { text: string }).text).join('')
  assert.equal(text3, '\nActual reply')

  // Snapshot whitespace-only text does not open a text block either, leaving result fallback intact.
  const snapMapper = new EventMapper({ runId: 'r-ws-snap', cutOnTool: true })
  const s1 = [...snapMapper.map({ kind: 'step', stepKey: 's0', stepKind: 'text', text: '\n' }, 0)]
  assert.equal(s1.length, 0)
  const s2 = [...snapMapper.map({ kind: 'result', conversationId: 'c1', ok: true, response: 'Fallback answer', usage: {}, raw: {} }, 1)]
  const snapText = s2.filter((c) => c.type === 'text-delta').map((c) => (c as { text: string }).text).join('')
  assert.equal(snapText, 'Fallback answer')
})
