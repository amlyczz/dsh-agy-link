// The reaper is a shared sweep, not a per-process timer: a turn that keeps
// streaming keeps its child alive, a finished request is reclaimed after a short
// grace, and a vanished pid is dropped without a kill attempt.
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import {
  DEFAULT_REQUEST_DONE_GRACE_MS,
  markRequestDone,
  stopAgyReaper,
  sweepTrackedAgyProcesses,
  touchAgyProcess,
  trackAgyProcess,
  trackedAgyProcesses,
  untrackAgyProcess,
} from '../../src/runtime/agy/reaper.ts'

const alive = (): boolean => true

afterEach(() => {
  trackedAgyProcesses.clear()
  stopAgyReaper()
})

describe('agy CLI reaper', () => {
  test('a live request is never reclaimed while it keeps reporting activity', () => {
    const kills: number[] = []
    const now = 1_000_000
    trackAgyProcess({ pid: 4242, kill: () => kills.push(4242), now, startReaper: false })
    // A long turn: each stdout line pushes lastActivityAt forward.
    touchAgyProcess(4242, now + 1_500_000)
    assert.equal(sweepTrackedAgyProcesses(now + 1_500_100, { alive }), 0)
    assert.deepEqual(kills, [])
    assert.equal(trackedAgyProcesses.has(4242), true)
  })

  test('a finished request is reclaimed after the grace window, not before it', () => {
    const kills: number[] = []
    const now = 2_000_000
    trackAgyProcess({ pid: 7, kill: () => kills.push(7), now, startReaper: false })
    markRequestDone(7, now)
    assert.equal(sweepTrackedAgyProcesses(now + DEFAULT_REQUEST_DONE_GRACE_MS - 1, { alive }), 0)
    assert.equal(sweepTrackedAgyProcesses(now + DEFAULT_REQUEST_DONE_GRACE_MS + 1, { alive }), 1)
    assert.deepEqual(kills, [7])
    assert.equal(trackedAgyProcesses.has(7), false)
  })

  test('an idle child is reclaimed at idleKillMs, and idleKillMs: 0 disables that half', () => {
    const kills: number[] = []
    const now = 3_000_000
    trackAgyProcess({ pid: 11, idleKillMs: 60_000, kill: () => kills.push(11), now, startReaper: false })
    trackAgyProcess({ pid: 12, idleKillMs: 0, kill: () => kills.push(12), now, startReaper: false })
    assert.equal(sweepTrackedAgyProcesses(now + 60_001, { alive }), 1)
    assert.deepEqual(kills, [11])
    assert.equal(trackedAgyProcesses.has(12), true)
  })

  test('a pid that is gone is dropped without calling kill', () => {
    const kills: number[] = []
    trackAgyProcess({ pid: 99, kill: () => kills.push(99), now: 0, startReaper: false })
    markRequestDone(99, 0)
    assert.equal(sweepTrackedAgyProcesses(9_999_999, { alive: () => false }), 0)
    assert.deepEqual(kills, [])
    assert.equal(trackedAgyProcesses.has(99), false)
  })

  test('a throwing kill callback is contained and the entry still leaves the map', () => {
    trackAgyProcess({
      pid: 5,
      idleKillMs: 1_000,
      kill: () => { throw new Error('already dead') },
      now: 0,
      startReaper: false,
    })
    assert.equal(sweepTrackedAgyProcesses(2_000, { alive }), 0)
    assert.equal(trackedAgyProcesses.has(5), false)
  })

  test('untrack removes the entry so a later sweep cannot kill a reused pid', () => {
    const kills: number[] = []
    trackAgyProcess({ pid: 31, idleKillMs: 1_000, kill: () => kills.push(31), now: 0, startReaper: false })
    untrackAgyProcess(31)
    assert.equal(sweepTrackedAgyProcesses(60_000, { alive }), 0)
    assert.deepEqual(kills, [])
  })

  test('an invalid pid is ignored instead of tracked', () => {
    trackAgyProcess({ pid: 0, kill: () => undefined, startReaper: false })
    trackAgyProcess({ pid: -4, kill: () => undefined, startReaper: false })
    assert.equal(trackedAgyProcesses.size, 0)
  })
})
