import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { GeminiAppPool } from '../../../src/domain/gemini-app/pool.ts'
import { classifyGeminiAppFault } from '../../../src/domain/gemini-app/handoff-contract.ts'

describe('gemini-app multi-account pool', () => {
  it('selects sticky account under manual_order and rotates on account-scoped cooldown', () => {
    const pool = new GeminiAppPool(undefined, 60_000)
    pool.addAccount({ id: 'a1', alias: 'Main', driverKind: 'local-macos', proxyUrl: 'socks5://proxy-a', now: 1000 })
    pool.addAccount({ id: 'a2', alias: 'Backup', driverKind: 'local-macos', proxyUrl: 'socks5://proxy-b', now: 1000 })

    assert.equal(pool.selectAccount({ now: 2000 })?.id, 'a1')
    pool.recordSuccess('a1', 2100)
    assert.equal(pool.selectAccount({ now: 2200 })?.id, 'a1')

    const settled = pool.recordFault('a1', classifyGeminiAppFault('RATE_LIMITED', '429', 30_000), 3000)
    assert.equal(settled.cooledDown, true)
    assert.equal(settled.circuitTripped, false)
    assert.equal(settled.rotatedToAccountId, 'a2')
    assert.equal(pool.getActiveAccountId(), 'a2')
    assert.equal(pool.selectAccount({ now: 4000 })?.id, 'a2')

    // After cooldown expires, a1 becomes eligible again if a2 is avoided.
    assert.equal(pool.selectAccount({ now: 35_000, avoidIds: new Set(['a2']) })?.id, 'a1')
  })

  it('trips circuit on environment fault without cooling down or rotating healthy accounts', () => {
    const pool = new GeminiAppPool(undefined, 60_000)
    pool.addAccount({ id: 'a1', alias: 'Main', driverKind: 'local-macos', now: 1000 })
    pool.addAccount({ id: 'a2', alias: 'Backup', driverKind: 'local-macos', now: 1000 })

    const settled = pool.recordFault('a1', classifyGeminiAppFault('UI_SELECTOR_DRIFT', 'selector missed'), 2000)
    assert.equal(settled.circuitTripped, true)
    assert.equal(settled.cooledDown, false)
    assert.equal(settled.rotatedToAccountId, undefined)
    assert.equal(pool.getAccount('a1')?.cooldownUntil, undefined)
    assert.equal(pool.getAccount('a1')?.failedTasks, 0)
    assert.equal(pool.getActiveAccountId(), 'a1')
  })

  it('treats takeover as pause rather than failure or rotation', () => {
    const pool = new GeminiAppPool()
    pool.addAccount({ id: 'a1', alias: 'Main', driverKind: 'local-macos', now: 1000 })
    pool.addAccount({ id: 'a2', alias: 'Backup', driverKind: 'local-macos', now: 1000 })

    const settled = pool.recordFault('a1', classifyGeminiAppFault('TAKEOVER_REQUIRED', 'confirm action'), 2000)
    assert.equal(settled.circuitTripped, false)
    assert.equal(settled.cooledDown, false)
    assert.equal(settled.rotatedToAccountId, undefined)
    assert.equal(pool.getAccount('a1')?.failedTasks, 0)
    assert.equal(pool.getAccount('a1')?.totalTasks, 0)
  })

  it('marks AUTH_REQUIRED sticky and excludes account until cleared', () => {
    const pool = new GeminiAppPool()
    pool.addAccount({ id: 'a1', alias: 'Main', driverKind: 'local-windows', now: 1000 })
    pool.addAccount({ id: 'a2', alias: 'Backup', driverKind: 'local-windows', now: 1000 })

    const settled = pool.recordFault('a1', classifyGeminiAppFault('AUTH_REQUIRED', 'logged out'), 2000)
    assert.equal(settled.markedAuthRequired, true)
    assert.equal(settled.rotatedToAccountId, 'a2')
    assert.equal(pool.explainIneligibility(pool.getAccount('a1')!), 'auth_required')

    pool.clearAuthRequired('a1')
    assert.equal(pool.explainIneligibility(pool.getAccount('a1')!), null)
  })

  it('supports least_recently_used policy, driverKind filtering, and earliestResetMs', () => {
    const pool = new GeminiAppPool(undefined, 60_000)
    pool.setPolicy('least_recently_used')
    pool.addAccount({ id: 'mac1', alias: 'Mac 1', driverKind: 'local-macos', now: 1000 })
    pool.addAccount({ id: 'mac2', alias: 'Mac 2', driverKind: 'local-macos', now: 1000 })
    pool.addAccount({ id: 'rem1', alias: 'Remote 1', driverKind: 'remote-worker', workerEndpoint: 'worker://node-1', now: 1000 })

    pool.recordSuccess('mac1', 5000)
    assert.equal(pool.selectAccount({ now: 6000, driverKind: 'local-macos' })?.id, 'mac2')
    assert.equal(pool.selectAccount({ now: 6000, driverKind: 'remote-worker' })?.id, 'rem1')

    pool.recordFault('mac1', classifyGeminiAppFault('RATE_LIMITED', '429', 10_000), 6000)
    pool.recordFault('mac2', classifyGeminiAppFault('RATE_LIMITED', '429', 20_000), 6000)
    pool.recordFault('rem1', classifyGeminiAppFault('RATE_LIMITED', '429', 5_000), 6000)
    assert.equal(pool.earliestResetMs(7000), 4000)
  })
})
