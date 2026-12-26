// Regression test for issue #441: @restregular/dsh-memory recall messages
// (`source: { kind: 'memory', form: 'recall' }`) are synthetic context snapshots
// and must not trigger mid-turn session/cancel preemption.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { detectContinuation, hasNewHumanTask, isSyntheticHarnessMessage, latestUserTaskText } from '../../src/host/adapter.ts'
import { snapshotSource } from '../../src/provider/prompt-text.ts'

test('issue #441: memory recall (kind=memory, form=recall) rides the snapshot channel without triggering preemption', () => {
  const humanTask = {
    role: 'user',
    content: [{ type: 'text', text: 'run the parallel tasks' }],
    source: { kind: 'user' },
  } as unknown as Message
  const assistantTurn = {
    role: 'assistant',
    content: [{ type: 'tool-call', id: 'agytc-run-441-2', name: 'agy_tool', args: {} }],
  } as unknown as Message
  const toolRes = {
    role: 'tool',
    toolCallId: 'agytc-run-441-2',
    content: [{ type: 'tool-result', toolCallId: 'agytc-run-441-2', content: [{ type: 'text', text: 'ok' }] }],
  } as unknown as Message
  const memoryRecall = {
    role: 'user',
    content: [{ type: 'text', text: '<recalled-memory>fact A</recalled-memory>' }],
    source: { kind: 'memory', form: 'recall' },
  } as unknown as Message

  assert.equal(snapshotSource(memoryRecall), '["memory",null]')
  assert.equal(isSyntheticHarnessMessage(memoryRecall), true)
  assert.equal(hasNewHumanTask([humanTask, assistantTurn, toolRes, memoryRecall]), false)
  assert.deepEqual(detectContinuation([humanTask, assistantTurn, toolRes, memoryRecall]), { runId: 'run-441', eventIndex: 2 })
  assert.equal(latestUserTaskText([humanTask, memoryRecall]), 'run the parallel tasks')
})
