import assert from 'node:assert/strict'
import test from 'node:test'
import { runSerializedPtc } from '../../src/host/mcp-ptc.ts'

test('aborting a queued PTC call keeps later calls behind the active runtime holder', async () => {
  const owner = {}
  let releaseFirst!: () => void
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve })
  let firstRunning = false
  const first = runSerializedPtc(owner, new AbortController().signal, async () => {
    firstRunning = true
    await firstBlocked
    firstRunning = false
    return 'first'
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const abort = new AbortController()
  const second = runSerializedPtc(owner, abort.signal, async () => 'second')
    .catch((err: Error) => 'aborted:' + err.message)
  await new Promise((resolve) => setTimeout(resolve, 5))
  abort.abort()
  let secondStarted = false
  const third = runSerializedPtc(owner, new AbortController().signal, async () => {
    secondStarted = firstRunning
    return 'third'
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(secondStarted, false, 'third PTC dispatch must not start while the first runtime holder is active')
  releaseFirst()
  assert.equal(await first, 'first')
  assert.equal(await second, 'aborted:This operation was aborted')
  assert.equal(await third, 'third')
  assert.equal(secondStarted, false)
})
