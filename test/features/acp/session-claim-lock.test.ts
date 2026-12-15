import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionClaimLock } from '../../../src/features/acp/session-handoff.ts'

test('aborting a queued session claim keeps later waiters behind the active holder', async () => {
  const lock = new SessionClaimLock()
  let releaseFirst!: () => void
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve })
  let firstRunning = false
  const first = lock.run('s1', undefined, async () => {
    firstRunning = true
    await firstBlocked
    firstRunning = false
    return 'first'
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const abort = new AbortController()
  const second = lock.run('s1', abort.signal, async () => 'second').catch((err: Error) => 'aborted:' + err.message)
  await new Promise((resolve) => setTimeout(resolve, 5))
  abort.abort()
  await assert.rejects(
    lock.run('s1', abort.signal, async () => 'never').catch((err: Error) => { throw err }),
    /aborted/,
  )
  let thirdStartedWhileFirstRunning = false
  const thirdRun = lock.run('s1', undefined, async () => {
    thirdStartedWhileFirstRunning = firstRunning
    return 'third'
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(thirdStartedWhileFirstRunning, false, 'third claim must not start while the first holder is active')
  releaseFirst()
  assert.equal(await first, 'first')
  assert.equal(await second, 'aborted:ACP session claim for s1 aborted')
  assert.equal(await thirdRun, 'third')
  assert.equal(thirdStartedWhileFirstRunning, false)
})
