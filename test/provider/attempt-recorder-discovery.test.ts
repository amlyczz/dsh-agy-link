// Issue #410: a known initial conversation id makes the synchronous
// conversations-directory snapshot unnecessary; omit/empty id keeps it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PluginConfig } from '../../src/common/types.ts'
import { defaultConfig } from '../../src/common/types.ts'
import { RunRegistry } from '../../src/host/run-registry.ts'
import { createAttemptRecorder, type AttemptDeps } from '../../src/provider/attempt.ts'

function deps(): AttemptDeps {
  return { runs: new RunRegistry(), log: () => {} } as unknown as AttemptDeps
}
const cfg = defaultConfig() as PluginConfig

test('issue #410: a known initial conversation id skips the directory snapshot', () => {
  const recorder = createAttemptRecorder(deps(), cfg, undefined, 'conv-known')
  assert.equal(recorder.before, null)
  assert.equal(recorder.conversationId(), 'conv-known')
})

test('issue #410: omitted or empty initial conversation id still snapshots for discovery', () => {
  for (const id of [undefined, '']) {
    const recorder = createAttemptRecorder(deps(), cfg, undefined, id)
    assert.notEqual(recorder.before, null)
    assert.equal(recorder.before !== null, true)
  }
})
