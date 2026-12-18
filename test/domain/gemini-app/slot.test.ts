import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  GeminiAppSlotCoordinator,
  GeminiAppSlotError,
} from '../../../src/domain/gemini-app/slot.ts'

describe('gemini-app two-level slot coordinator', () => {
  it('allows same-account concurrent fast path and switches atomically across accounts', async () => {
    const events: string[] = []
    const coordinator = new GeminiAppSlotCoordinator({
      maxConcurrent: 3,
      onSwitchProxy: async (proxyUrl, accountId) => {
        events.push(`proxy:${accountId}:${proxyUrl ?? 'direct'}`)
      },
      onSwitchAccount: async (accountId) => {
        events.push(`account:${accountId}`)
      },
    })

    const l1 = await coordinator.acquireIdentity({ accountId: 'a1', proxyUrl: 'http://p1' })
    const l2 = await coordinator.acquireIdentity({ accountId: 'a1', proxyUrl: 'http://p1' })
    assert.equal(coordinator.snapshot().activeAccountId, 'a1')
    assert.equal(coordinator.snapshot().activeHolders, 2)
    assert.deepEqual(events, ['proxy:a1:http://p1', 'account:a1'])

    // Queue cross-account switch to a2; a subsequent a1 request must NOT starve a2.
    let a2Acquired = false
    const a2Promise = coordinator.acquireIdentity({ accountId: 'a2', proxyUrl: 'http://p2' }).then((lease) => {
      a2Acquired = true
      return lease
    })
    const a1LatePromise = coordinator.acquireIdentity({ accountId: 'a1', proxyUrl: 'http://p1' })

    await new Promise((r) => setTimeout(r, 15))
    assert.equal(a2Acquired, false)

    l1.release()
    l2.release()

    const l2Account = await a2Promise
    assert.equal(l2Account.accountId, 'a2')
    assert.equal(coordinator.snapshot().activeAccountId, 'a2')
    assert.deepEqual(events, ['proxy:a1:http://p1', 'account:a1', 'proxy:a2:http://p2', 'account:a2'])

    l2Account.release()
    const l1Late = await a1LatePromise
    assert.equal(l1Late.accountId, 'a1')
    l1Late.release()
  })

  it('wakes multiple queued waiters for the same target account in one batch', async () => {
    let switchCount = 0
    const coordinator = new GeminiAppSlotCoordinator({
      maxConcurrent: 5,
      onSwitchAccount: async () => {
        switchCount += 1
        await new Promise((r) => setTimeout(r, 10))
      },
    })

    const initial = await coordinator.acquireIdentity({ accountId: 'a1' })
    const b1 = coordinator.acquireIdentity({ accountId: 'a2' })
    const b2 = coordinator.acquireIdentity({ accountId: 'a2' })

    initial.release()
    const [lease1, lease2] = await Promise.all([b1, b2])
    assert.equal(lease1.accountId, 'a2')
    assert.equal(lease2.accountId, 'a2')
    assert.equal(switchCount, 2)
    assert.equal(coordinator.snapshot().activeHolders, 2)
    lease1.release()
    lease2.release()
  })

  it('serializes short UI dispatches independently of long-lived identity leases', async () => {
    const coordinator = new GeminiAppSlotCoordinator({
      onSwitchAccount: async () => undefined,
    })

    const lease1 = await coordinator.acquireIdentity({ accountId: 'a1' })
    const lease2 = await coordinator.acquireIdentity({ accountId: 'a1' })

    const order: string[] = []
    await Promise.all([
      coordinator.withDispatchLock(async () => {
        order.push('start-1')
        await new Promise((r) => setTimeout(r, 20))
        order.push('end-1')
      }),
      coordinator.withDispatchLock(async () => {
        order.push('start-2')
        order.push('end-2')
      }),
    ])

    assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2'])
    assert.equal(coordinator.snapshot().dispatchLocked, false)
    lease1.release()
    lease2.release()
  })

  it('rejects cleanly on timeout and AbortSignal without wedging subsequent callers', async () => {
    const coordinator = new GeminiAppSlotCoordinator({
      onSwitchAccount: async () => undefined,
    })

    const holder = await coordinator.acquireIdentity({ accountId: 'a1' })

    await assert.rejects(
      () => coordinator.acquireIdentity({ accountId: 'a2', timeoutMs: 25 }),
      (err: unknown) => err instanceof GeminiAppSlotError && err.code === 'SLOT_TIMEOUT',
    )

    const ac = new AbortController()
    const abortedPromise = coordinator.acquireIdentity({ accountId: 'a2', signal: ac.signal })
    ac.abort()
    await assert.rejects(
      () => abortedPromise,
      (err: unknown) => err instanceof GeminiAppSlotError && err.code === 'ABORTED',
    )

    holder.release()
    const recovered = await coordinator.acquireIdentity({ accountId: 'a2' })
    assert.equal(recovered.accountId, 'a2')
    recovered.release()
  })

  it('isolates onSwitchAccount signal so one waiter aborting does not kill sibling waiters for same account', async () => {
    let switchAborted = false
    let releaseSwitch!: () => void
    const switchGate = new Promise<void>((r) => { releaseSwitch = r })
    const coordinator = new GeminiAppSlotCoordinator({
      onSwitchAccount: async (_accountId, signal) => {
        signal?.addEventListener('abort', () => { switchAborted = true }, { once: true })
        await switchGate
      },
    })

    const ac1 = new AbortController()
    const p1 = coordinator.acquireIdentity({ accountId: 'a1', signal: ac1.signal })
    const p2 = coordinator.acquireIdentity({ accountId: 'a1' })

    ac1.abort()
    await assert.rejects(() => p1, (err: unknown) => err instanceof GeminiAppSlotError && err.code === 'ABORTED')
    assert.equal(switchAborted, false, 'switch signal must stay alive while p2 still waits for a1')

    releaseSwitch()
    const lease2 = await p2
    assert.equal(lease2.accountId, 'a1')
    lease2.release()
  })
})
