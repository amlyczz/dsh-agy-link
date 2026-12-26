// Issue #286: DSH can compact without shrinking the message list (pruning tool
// results in place, or replacing a small prefix), so a length-only watermark
// misses the compaction and the next turn resumes agy's oversized conversation.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindingWatermarks, compactionSurface, isSpinePruneAdvance, resolveBindingWatermark, resolvePromptBinding } from '../../src/provider/prompt-binding.ts'

type Role = 'user' | 'assistant' | 'system'
const msg = (role: Role, text: string, id: string) =>
  ({ id, role, content: [{ type: 'text', text }], source: { kind: 'user' } }) as never

/** A long, realistic history: one system digest, alternating turns, tool results. */
function history(count: number, charsPerMessage: number): never[] {
  const out: never[] = []
  for (let i = 0; i < count; i += 1) {
    const role: Role = i === 0 ? 'system' : i % 2 === 0 ? 'assistant' : 'user'
    out.push(msg(role, `${role}-${i}-` + 'x'.repeat(charsPerMessage), `m-${i}`))
  }
  return out
}

function harness(binding: Record<string, unknown> | undefined) {
  const entries = new Map<string, unknown>()
  if (binding) entries.set('sess:acc', binding)
  const store = {
    get: (k: string) => entries.get(k) as never,
    set: (k: string, v: unknown) => { entries.set(k, v) },
    delete: (k: string) => { entries.delete(k) },
    all: () => Object.fromEntries(entries) as never,
  }
  const deps = {
    store,
    getActiveRun: () => undefined,
    recentlyCompactedSessions: new Map<string, number>(),
    deliverContext: async (digest: string) => digest,
  }
  const resolve = (messages: never[]) => resolvePromptBinding({
    cfg: { defaultModel: 'gemini-3-pro' } as never,
    ctx: { sessionKey: 'sess', isAux: false } as never,
    account: undefined,
    activeModel: 'gemini-3-pro',
    currentModel: 'gemini-3-pro',
    persistBinding: true,
    bindingKey: 'sess',
    sessionAccountKey: 'sess:acc',
    messages,
    lastAssistantIdx: messages.length - 1,
    deps: deps as never,
  })
  return { resolve, entries }
}

const baseBinding = (over: Record<string, unknown> = {}) => ({
  conversationId: 'agy-1',
  lastMessageCount: 200,
  updatedAt: Date.now(),
  model: 'gemini-3-pro',
  ...over,
})

test('issue #286: compactionSurface reports the newest artifact and total characters', () => {
  const messages = [
    msg('system', '<compacted-summary>older</compacted-summary>', 'c-1'),
    msg('user', 'hello', 'u-1'),
    msg('assistant', '<compacted-summary>newer summary</compacted-summary>', 'c-2'),
  ]
  const surface = compactionSurface(messages)
  assert.equal(surface.key, 'c-2:52')
  assert.equal(surface.chars, '<compacted-summary>older</compacted-summary>'.length + 'hello'.length + '<compacted-summary>newer summary</compacted-summary>'.length)
})

test('issue #286: a small compaction that rotates the summary artifact is detected', () => {
  const before = history(200, 800)
  // DSH compacts 3 nodes out of 200: the list barely shrinks (200 -> 198) but a
  // fresh summary replaces the old one.
  const after = [
    msg('system', '<compacted-summary>fresh</compacted-summary>', 'c-new'),
    ...before.slice(2),
  ]
  const { resolve, entries } = harness(baseBinding({ lastCompactionKey: 'c-old:30', lastSurfaceChars: 200 * 820 }))
  const res = resolve(after as never[])
  assert.equal(res.binding, undefined, 'the stale agy conversation must be dropped')
  assert.ok(res.compactionNotice, 'and the compaction must be surfaced')
  assert.equal(entries.get('sess:acc'), undefined)
})

test('issue #286: an in-place prune that shrinks the surface without changing the count is detected', () => {
  const before = history(200, 800)
  const after = history(200, 700) // tool results pruned in place, same message count
  const { resolve } = harness(baseBinding({ lastSurfaceChars: 200 * 820, lastCompactionKey: 'c-1:30' }))
  const res = resolve(after as never[])
  assert.equal(res.binding, undefined, 'a materially smaller surface means DSH compacted')
  assert.ok(res.compactionNotice)
})

test('issue #286: ordinary growth never invalidates the binding', () => {
  const before = history(200, 800)
  const after = [...before, msg('user', 'next question', 'u-new')]
  const { resolve } = harness(baseBinding({ lastSurfaceChars: 200 * 820, lastCompactionKey: 'c-1:30' }))
  const res = resolve(after as never[])
  assert.ok(res.binding, 'a growing history must keep the conversation')
  assert.equal(res.compactionNotice, undefined)
})

test('issue #286: a legacy binding without the new watermarks is adopted, not reset', () => {
  const messages = [
    msg('system', '<compacted-summary>legacy</compacted-summary>', 'c-1'),
    ...history(200, 800),
  ]
  const { resolve } = harness(baseBinding())
  const res = resolve(messages as never[])
  assert.ok(res.binding, 'an upgraded install must not reset every session on first sight')
  assert.equal(res.compactionNotice, undefined)
})

test('issue #286: a >=20% message-count drop still compacts (regression)', () => {
  const messages = [
    msg('system', '<compacted-summary>big</compacted-summary>', 'c-9'),
    ...history(100, 800),
  ]
  const { resolve } = harness(baseBinding({ lastCompactionKey: 'c-9:34', lastSurfaceChars: 200 * 820 }))
  const res = resolve(messages as never[])
  assert.equal(res.binding, undefined)
  assert.ok(res.compactionNotice)
})

test('tool results containing <compacted-summary> or compact-checkpoint never trigger false compaction', () => {
  const base = history(20, 400)
  const toolRead = {
    id: 't-read',
    role: 'tool',
    toolCallId: 'tc-1',
    source: { kind: 'tool', callId: 'tc-1' },
    content: [{
      type: 'text',
      text: 'Showing lines 1-20 of 5321\n4: <compacted-summary>\n5: ## Conversation Checkpoint Summary\n6: </compacted-summary>',
    }],
  }
  const proseDiscuss = msg('assistant', 'We fixed `<compacted-summary>` and `compact-checkpoint` parsing.', 'a-prose')
  const messages = [
    { id: 'chk-1', role: 'user', content: [{ type: 'text', text: '<compacted-summary>real checkpoint</compacted-summary>' }], source: { kind: 'compact-checkpoint', compactionId: 'cp-1' } },
    ...base,
    toolRead,
    proseDiscuss,
  ]
  const surface = compactionSurface(messages as never[])
  assert.equal(surface.key, 'chk-1:54', 'only the real compact-checkpoint supplies surface.key')

  const { resolve } = harness(baseBinding({
    lastMessageCount: 20,
    lastCompactionKey: 'chk-1:54',
    lastSurfaceChars: 8_000,
  }))
  const res = resolve(messages as never[])
  assert.ok(res.binding, 'reading context-transfer/*.md via read_file must not invalidate the conversation')
  assert.equal(res.compactionNotice, undefined)
})

test('in-place prune with an earlier checkpoint emits compactionNotice without re-scraping the stale summary', () => {
  const toolRead = {
    id: 't-read',
    role: 'tool',
    toolCallId: 'tc-2',
    source: { kind: 'tool', callId: 'tc-2' },
    content: [{ type: 'text', text: '<compacted-summary>\n5: stale read output\n</compacted-summary>' }],
  }
  const checkpoint = {
    id: 'chk-30',
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'cp-30' },
    content: [{ type: 'text', text: '<compacted-summary>Turn 30 old summary</compacted-summary>' }],
  }
  const prunedHistory = [checkpoint, ...history(198, 700), toolRead]
  const surface = compactionSurface(prunedHistory as never[])
  const { resolve } = harness(baseBinding({
    lastMessageCount: 200,
    lastCompactionKey: surface.key,
    lastSurfaceChars: 200 * 820,
  }))
  const res = resolve(prunedHistory as never[])
  assert.equal(res.binding, undefined, 'in-place prune (>8% shrink) still resets the agy session')
  assert.ok(res.compactionNotice)
  assert.equal(res.compactionNotice.items, 0, 'in-place prune dropped 0 messages')
  assert.equal(res.compactionNotice.summary, undefined, 'must not re-display Turn 30 old summary or tool output')
})

test('source.kind compact-checkpoint rotates surface.key and extracts its fresh summary', () => {
  const messages = [
    {
      id: 'chk-42',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'cp-42' },
      content: [{ type: 'text', text: 'Checkpoint preamble\n\n<compacted-summary>Turn 42 fresh summary</compacted-summary>' }],
    },
    ...history(10, 400),
  ]
  const { resolve } = harness(baseBinding({
    lastMessageCount: 200,
    lastCompactionKey: 'chk-30:55',
    lastSurfaceChars: 200 * 820,
  }))
  const res = resolve(messages as never[])
  assert.equal(res.binding, undefined)
  assert.equal(res.compactionNotice?.summary, 'Turn 42 fresh summary')
  assert.equal(res.compactionNotice?.items, 189)
})

test('assistant prose quoting a fenced <compacted-summary> example never arms or rotates the compaction surface', () => {
  const quoted = msg(
    'assistant',
    'The detector looks for a block like:\n```md\n<compacted-summary>\nexample summary\n</compacted-summary>\n```\nand mentions `compact-checkpoint`.',
    'a-quoted',
  )
  const messages = [
    msg('user', 'How does prompt-binding.ts detect compaction?', 'u-1'),
    quoted,
    msg('user', 'Are there any edge cases?', 'u-2'),
    msg('assistant', 'It also reads `compact-checkpoint` and `<compacted-summary>` tags.', 'a-inline'),
    msg('user', 'Continue', 'u-3'),
  ]
  assert.equal(compactionSurface(messages).key, undefined, 'code-fenced examples are prose, not compaction artifacts')
  const { resolve } = harness(baseBinding({ lastMessageCount: 5, lastSurfaceChars: compactionSurface(messages).chars }))
  const res = resolve(messages)
  assert.ok(res.binding, 'normal continuation must keep the agy conversation')
  assert.equal(res.compactionNotice, undefined)
})

test('issue #439: new spine-checkpoint or spine-fold preserves warm binding and avoids fake compaction notice', () => {
  for (const [kind, extra] of [
    ['spine-checkpoint', { compactionId: 'sp-1' }],
    ['spine-fold', { compactionId: 'sf-1', foldId: 'sf-1' }],
  ] as const) {
    const spineNode = {
      id: `node-${kind}`,
      role: 'user',
      source: { kind, ...extra },
      content: [{ type: 'text', text: '[spine summary card]' }],
    }
    // Simulate a 200 -> 140 message drop and >8% surface char shrink caused by live-compact.
    const pruned = [spineNode, ...history(138, 600), msg('user', 'next question', 'u-next')]
    const binding = baseBinding({
      lastMessageCount: 200,
      lastSurfaceChars: 200 * 820,
      lastCompactionKey: 'chk-old:50',
    })
    const { resolve, entries } = harness(binding)
    const res = resolve(pruned as never[])
    assert.ok(res.binding, `${kind} must keep the warm agy conversation`)
    assert.equal(res.binding?.conversationId, 'agy-1')
    assert.equal(res.compactionNotice, undefined, `${kind} must not emit a compaction card`)
    assert.ok(entries.get('sess:acc'), 'store entry must not be deleted')
    assert.equal(res.binding?.lastMessageCount, pruned.length, 'in-memory watermark realigns for prompt slicing')
    assert.equal((entries.get('sess:acc') as { lastMessageCount: number }).lastMessageCount, 200, 'store stays unchanged until turn succeeds')

    const watermarks = bindingWatermarks(pruned as never[], binding as never)
    assert.equal(watermarks.lastSpineKey, `1:${kind}:${extra.compactionId}`)
    assert.equal(isSpinePruneAdvance(undefined, watermarks.lastSpineKey), true)
    assert.equal(isSpinePruneAdvance(watermarks.lastSpineKey, watermarks.lastSpineKey), false)
  }
})

test('issue #439: official compaction and in-place pruning without a new spine checkpoint still invalidate', () => {
  const spineNode = {
    id: 'sp-node-1',
    role: 'user',
    source: { kind: 'spine-checkpoint', compactionId: 'sp-1' },
    content: [{ type: 'text', text: '[spine summary card]' }],
  }
  // Once lastSpineKey is recorded, an official in-place prune without a new spine node still resets.
  const inPlacePruned = [spineNode, ...history(139, 500)]
  const afterInPlace = harness(baseBinding({
    lastMessageCount: 140,
    lastSurfaceChars: 140 * 820,
    lastSpineKey: '1:spine-checkpoint:sp-1',
  })).resolve(inPlacePruned as never[])
  assert.equal(afterInPlace.binding, undefined)
  assert.ok(afterInPlace.compactionNotice)

  // A rotated compact-checkpoint wins even when a new spine-checkpoint is also present.
  const fullCompact = [
    {
      id: 'chk-new',
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'cp-new' },
      content: [{ type: 'text', text: '<compacted-summary>full summary</compacted-summary>' }],
    },
    {
      id: 'sp-node-2',
      role: 'user',
      source: { kind: 'spine-checkpoint', compactionId: 'sp-2' },
      content: [{ type: 'text', text: '[spine card]' }],
    },
    ...history(20, 400),
  ]
  const afterFull = harness(baseBinding({
    lastMessageCount: 140,
    lastSurfaceChars: 140 * 820,
    lastCompactionKey: 'chk-old:40',
    lastSpineKey: '1:spine-checkpoint:sp-1',
  })).resolve(fullCompact as never[])
  assert.equal(afterFull.binding, undefined)
  assert.equal(afterFull.compactionNotice?.summary, 'full summary')

  // Tool results mentioning spine-checkpoint never populate spineKey.
  const spoofedTool = {
    id: 't-spoof',
    role: 'tool',
    toolCallId: 'tc-spoof',
    source: { kind: 'spine-checkpoint', compactionId: 'fake' },
    content: [{ type: 'text', text: 'spine-checkpoint' }],
  }
  assert.equal(compactionSurface([spoofedTool] as never[]).spineKey, undefined)
})

test('issue #439: resolveBindingWatermark rebases on spine advance so the following turn stays warm', () => {
  const spineNode = {
    id: 'sp-node-1',
    role: 'user',
    source: { kind: 'spine-checkpoint', compactionId: 'sp-1' },
    content: [{ type: 'text', text: '[spine summary card]' }],
  }
  const stored = baseBinding({ lastMessageCount: 100, lastSurfaceChars: 100 * 820 })
  const turn11 = [spineNode, ...history(75, 600), msg('user', 'follow-up', 'u-11')]
  const res11 = harness(stored).resolve(turn11 as never[])
  assert.ok(res11.binding)
  const wm11 = resolveBindingWatermark(turn11 as never[], res11.binding, stored as never, 'agy-1')
  assert.equal(wm11.spineRebased, true)
  assert.equal(wm11.watermarkBaseline, turn11.length)
  assert.equal(wm11.watermarks.lastSpineKey, '1:spine-checkpoint:sp-1')

  // Next turn without another spine checkpoint sees the rebased count and stays warm.
  const persisted = {
    ...stored,
    lastMessageCount: Math.max(wm11.watermarkBaseline, turn11.length),
    ...wm11.watermarks,
  }
  const turn12 = [...turn11, msg('assistant', 'ok', 'a-11'), msg('user', 'next', 'u-12')]
  const res12 = harness(persisted).resolve(turn12 as never[])
  assert.ok(res12.binding, 'turn 12 must not trip countDropped against the pre-spine count')
  assert.equal(res12.compactionNotice, undefined)

  // Ordinary shrink without a spine advance keeps the #273 high-water mark.
  const nonSpine = resolveBindingWatermark(turn11.slice(0, 50) as never[], persisted as never, persisted as never, 'agy-1')
  assert.equal(nonSpine.spineRebased, false)
  assert.equal(nonSpine.watermarkBaseline, persisted.lastMessageCount)
})
