import assert from 'node:assert/strict'
import { test } from 'node:test'
import { confirmSessionClose, releaseOtherSessionHolders } from '../../../src/features/acp/session-handoff.ts'

test('releaseOtherSessionHolders sends cancel once when closeSessionConfirmed honors skipCancel', async () => {
  let cancels = 0
  let receivedSkipCancel: boolean | undefined
  const peer = {
    pid: 1001,
    sessionCount: 1,
    isAlive: () => true,
    hasExited: () => false,
    hasOpenSession: (sid: string) => sid === 'conv-once',
    cancelSession: () => { cancels += 1 },
    closeSessionConfirmed: async (_sid: string, _ms?: number, _sig?: AbortSignal, opts?: { skipCancel?: boolean }) => {
      receivedSkipCancel = opts?.skipCancel
      if (!opts?.skipCancel) cancels += 1
      return true
    },
  }
  const released = await releaseOtherSessionHolders([peer], 'conv-once', { closeTimeoutMs: 50 })
  assert.equal(released, 1)
  assert.equal(receivedSkipCancel, true)
  assert.equal(cancels, 1, 'handoff must not send session/cancel twice')
})

test('confirmSessionClose skips its initial cancel only when skipCancel is true', async () => {
  const makeHost = () => {
    const events: string[] = []
    return {
      events,
      host: {
        isAlive: () => true,
        hasExited: () => false,
        waitForExit: async () => false,
        hasPendingPromptFor: () => false,
        cancelSession: () => { events.push('cancel') },
        waitPromptSettled: async () => true,
        requestClose: async () => { events.push('close') },
        clearSessionState: () => { events.push('clear') },
      },
    }
  }

  const normal = makeHost()
  assert.equal(await confirmSessionClose(normal.host, 'sid-1', 50), true)
  assert.deepEqual(normal.events, ['cancel', 'close', 'clear'])

  const skipped = makeHost()
  assert.equal(await confirmSessionClose(skipped.host, 'sid-2', 50, undefined, { skipCancel: true }), true)
  assert.deepEqual(skipped.events, ['close', 'clear'])
})
