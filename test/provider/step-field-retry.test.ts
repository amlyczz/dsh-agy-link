// Issue #408: bounded, phase-aware retry/coalescing for agy DB step fields.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { StepFieldRetry } from '../../src/provider/step-field-retry.ts'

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
