import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Message, StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  GOAL_COMPLETE_MARKER,
  GOAL_ROUND_COMPLETION_HINT,
  hasGoalCompleteMarker,
} from '../../src/provider/dsh-goal.ts'
import { EventMapper } from '../../src/provider/mapper/event-mapper.ts'
import { collect, makeAdapter, msg, opts } from '../helpers/adapter-fixtures.ts'

afterEach(() => {
  delete process.env.FAKE_AGY_REPLY
  delete process.env.FAKE_AGY_MODE
  delete process.env.FAKE_AGY_ARGS_FILE
})

const goalMessages = (objective = 'Ship the feature') => [
  {
    role: 'user',
    content: [{ type: 'text', text: `<goal_round>\nObjective: ${JSON.stringify(objective)}\nRound: 1/256\n\nContinue working...\n</goal_round>` }],
    source: { kind: 'goal', goalId: 'goal-476', revision: 3, round: 1 },
  } as unknown as Message,
]

test('hasGoalCompleteMarker matches only standalone lines outside code fences', () => {
  assert.equal(hasGoalCompleteMarker(`Done.\n${GOAL_COMPLETE_MARKER}\n`), true)
  assert.equal(hasGoalCompleteMarker(`${GOAL_COMPLETE_MARKER}`), true)
  assert.equal(hasGoalCompleteMarker(`Done.\r\n  <!--  GOAL_COMPLETE  -->  \r\n`), true)
  assert.equal(hasGoalCompleteMarker(`We can use <!-- GOAL_COMPLETE --> when finished.`), false)
  assert.equal(hasGoalCompleteMarker('Example: `<!-- GOAL_COMPLETE -->`'), false)
  assert.equal(hasGoalCompleteMarker('当前目标保持活跃，不宣称全部完成'), false)
  assert.equal(hasGoalCompleteMarker('```html\n<!-- GOAL_COMPLETE -->\n```'), false)
  assert.equal(hasGoalCompleteMarker('~~~\n<!-- GOAL_COMPLETE -->\n~~~\n<!-- GOAL_COMPLETE -->'), true)
})

function mapResult(optsOver: Record<string, unknown>, ev: Record<string, unknown>, textSteps: string[] = []): StreamChunk[] {
  const mapper = new EventMapper({
    runId: 'run-476',
    cutOnTool: false,
    goalContext: { goalId: 'goal-476', revision: 3 },
    supportsGoalUpdate: 'direct',
    ...optsOver,
  } as never)
  const out: StreamChunk[] = []
  let i = 0
  for (const text of textSteps) out.push(...mapper.map({ kind: 'step', stepKind: 'text', text } as never, i++))
  out.push(...mapper.map({ kind: 'result', ok: true, response: 'ok', conversationId: 'c1', usage: {}, ...ev } as never, i))
  return out
}

const hasUpdateGoalCall = (chunks: StreamChunk[]): boolean =>
  chunks.some((c) => c.type === 'block-end' && (c.block as { name?: string }).name === 'update_goal')
const finishKind = (chunks: StreamChunk[]): string | undefined => {
  const last = chunks[chunks.length - 1] as { type?: string; reason?: { kind?: string } }
  assert.equal(last.type, 'finish')
  return last.reason?.kind
}

test('issue #476: partial-progress round without marker keeps goal active with finish(stop)', () => {
  const chunks = mapResult({}, { response: '第一阶段已完成，但当前目标保持活跃，不宣称全部完成' })
  assert.equal(hasUpdateGoalCall(chunks), false)
  assert.equal(finishKind(chunks), 'stop')
})

test('issue #476: failed result never synthesizes update_goal even with a non-empty response or marker', () => {
  const failed = mapResult({}, { ok: false, response: '本轮尝试失败。\n<!-- GOAL_COMPLETE -->', error: 'upstream timeout' })
  assert.equal(hasUpdateGoalCall(failed), false)
  assert.equal(finishKind(failed), 'stop')
})

test('goal completion marker emits update_goal with live revision and tool-calls finish', () => {
  const chunks = mapResult({}, { response: 'All verified.\n<!-- GOAL_COMPLETE -->' })
  assert.equal(hasUpdateGoalCall(chunks), true)
  assert.equal(finishKind(chunks), 'tool-calls')
})

test('goal completion marker in streamed text also works, and fenced/quoted markers do not', () => {
  assert.equal(hasUpdateGoalCall(mapResult({}, { response: 'summary without marker' }, ['All verified.\n<!-- GOAL_COMPLETE -->'])), true)
  assert.equal(hasUpdateGoalCall(mapResult({}, { response: 'Here is how the marker works:\n```\n<!-- GOAL_COMPLETE -->\n```' })), false)
  const directBlocks = mapResult({ supportsGoalUpdate: 'run_code' }, { response: 'Done\n<!-- GOAL_COMPLETE -->' })
  assert.equal(hasUpdateGoalCall(directBlocks), false, 'PTC uses run_code, never bare update_goal')
  const wrapped = directBlocks.find((c) => c.type === 'block-end' && (c.block as { id?: string }).id?.startsWith('agytc-bridge-goal-'))
  assert.ok(wrapped, 'PTC run_code wrapper is still emitted when marker is present')
})

test('goal already completed mid-turn via MCP is never re-completed even with marker', () => {
  const chunks = mapResult({ resolveGoalContext: () => null }, { response: 'Done\n<!-- GOAL_COMPLETE -->' })
  assert.equal(hasUpdateGoalCall(chunks), false)
  assert.equal(finishKind(chunks), 'stop')
})

test('issue #476 adapter e2e: partial report does not complete goal and agy prompt carries the marker protocol', async () => {
  process.env.FAKE_AGY_MODE = 'ok'
  process.env.FAKE_AGY_REPLY = '完成了第一个子任务，当前目标保持活跃，不宣称全部完成'
  const { adapter, argsFile } = makeAdapter({ permissionMode: 'auto' }, {
    sessionGoal: () => ({ goalId: 'goal-476', revision: 3 }),
    isMirrorToolAvailable: () => false,
  })
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  const chunks = await collect(adapter.stream(opts(goalMessages(), {
    sessionId: 'sess-476-partial' as never,
    tools: [{ name: 'update_goal' }] as never,
  })))
  assert.equal(hasUpdateGoalCall(chunks), false)
  assert.equal(finishKind(chunks), 'stop')

  const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
  const prompt = argv[argv.indexOf('-p') + 1] ?? ''
  assert.ok(prompt.includes('<goal_round>'), 'prompt keeps the goal round')
  assert.ok(prompt.includes(GOAL_ROUND_COMPLETION_HINT), 'agy receives the completion-marker protocol hint')
})

test('issue #476 adapter e2e: explicit marker completes goal via live revision; human turn gets no goal hint', async () => {
  process.env.FAKE_AGY_MODE = 'ok'
  process.env.FAKE_AGY_REPLY = `Objective achieved and tested.\n${GOAL_COMPLETE_MARKER}`
  const { adapter, argsFile } = makeAdapter({ permissionMode: 'auto' }, {
    sessionGoal: () => ({ goalId: 'goal-476', revision: 4 }),
    isMirrorToolAvailable: () => false,
  })
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  const chunks = await collect(adapter.stream(opts(goalMessages(), {
    sessionId: 'sess-476-done' as never,
    tools: [{ name: 'update_goal' }] as never,
  })))
  assert.equal(hasUpdateGoalCall(chunks), true)
  const block = chunks.find((c) => c.type === 'block-end' && (c.block as { name?: string }).name === 'update_goal') as unknown as { block: { arguments: string } }
  assert.deepEqual(JSON.parse(block.block.arguments), { goal_id: 'goal-476', revision: 4, action: 'complete' })
  assert.equal(finishKind(chunks), 'tool-calls')

  const human = await collect(adapter.stream(opts([msg('user', '普通闲聊问题')], {
    sessionId: 'sess-476-human' as never,
    tools: [{ name: 'update_goal' }] as never,
  })))
  assert.equal(hasUpdateGoalCall(human), false)
  const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
  const prompt = argv[argv.indexOf('-p') + 1] ?? ''
  assert.ok(!prompt.includes(GOAL_ROUND_COMPLETION_HINT), 'ordinary human turn prompt stays free of goal-bridge hint')
})
