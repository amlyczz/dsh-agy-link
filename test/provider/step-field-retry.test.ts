// Issue #408: bounded, phase-aware retry/coalescing for agy DB step fields.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { StepFieldRetry, stepFieldRetry } from '../../src/provider/step-field-retry.ts'
import { driveSpan } from '../../src/provider/span.ts'
import { RunRegistry } from '../../src/host/run-registry.ts'

test('#408: an eager miss retries once with forceRefresh and succeeds', async () => {
  const retry = new StepFieldRetry()
  const calls: boolean[] = []
  const value = await retry.read('toolArgs', {
    key: 'conv|1|toolArgs',
    phase: 0,
    read: async (force) => {
      calls.push(force)
      return force ? { name: 'write_to_file' } : null
    },
  })
  assert.deepEqual(calls, [false, true])
  assert.deepEqual(value, { name: 'write_to_file' })
})

test('#408: concurrent readers of one field share a single attempt sequence', async () => {
  const retry = new StepFieldRetry()
  let calls = 0
  const read = async (): Promise<string> => {
    calls++
    await new Promise((r) => setTimeout(r, 20))
    return 'value'
  }
  const [a, b] = await Promise.all([
    retry.read('thoughts', { key: 'conv|2|thoughts', phase: 1, read }),
    retry.read('thoughts', { key: 'conv|2|thoughts', phase: 1, read }),
  ])
  assert.equal(a, 'value')
  assert.equal(b, 'value')
  assert.equal(calls, 1)
})

test('#408: active thought steps do not retry; DONE and final are bounded', async () => {
  const retry = new StepFieldRetry()
  let activeCalls = 0
  assert.equal(await retry.read('thoughts', {
    key: 'conv|3|thoughts', phase: 0, read: async () => { activeCalls++; return null },
  }), null)
  assert.equal(activeCalls, 1)

  let doneCalls = 0
  assert.equal(await retry.read('thoughts', {
    key: 'conv|4|thoughts', phase: 1, read: async () => { doneCalls++; return null },
  }), null)
  assert.equal(doneCalls, 3)

  let finalCalls = 0
  assert.equal(await retry.read('toolArgs', {
    key: 'conv|5|toolArgs', phase: 2, read: async () => { finalCalls++; return null },
  }), null)
  assert.equal(finalCalls, 8)
})

test('driveSpan skips sleeping retries when the conversation DB does not exist', async () => {
  const runs = new RunRegistry()
  const rec = runs.create()
  rec.append({ kind: 'init', conversationId: 'nonexistent-conv-for-retry-test', raw: {} })
  rec.append({ kind: 'step', stepKey: '1', stepKind: 'thinking', state: 'ACTIVE', text: 'Thinking...' })
  rec.append({ kind: 'step', stepKey: '1', stepKind: 'thinking', state: 'DONE', text: 'Thinking... done' })
  rec.append({ kind: 'step', stepKey: '2', stepKind: 'tool', state: 'ACTIVE', text: '', tool: { name: 'read_file', args: { path: '/tmp/a' } } })
  rec.append({ kind: 'step', stepKey: '2', stepKind: 'tool', state: 'DONE', text: '', tool: { name: 'read_file', args: { path: '/tmp/a' }, output: 'ok' } })
  rec.append({ kind: 'step', stepKey: '3', stepKind: 'text', state: 'DONE', text: 'answer' })
  rec.append({ kind: 'result', conversationId: 'nonexistent-conv-for-retry-test', ok: true, response: 'answer', usage: {}, raw: {} })
  rec.settle(null)

  const origRead = stepFieldRetry.read.bind(stepFieldRetry)
  let retryCalls = 0
  stepFieldRetry.read = async (kind, input) => {
    retryCalls++
    return origRead(kind, input)
  }
  try {
    for await (const _ of driveSpan({ runs }, rec, 0, false, false)) { /* drain */ }
  } finally {
    stepFieldRetry.read = origRead
  }
  assert.equal(retryCalls, 0, 'absent DB must never enter sleeping stepFieldRetry')
})
