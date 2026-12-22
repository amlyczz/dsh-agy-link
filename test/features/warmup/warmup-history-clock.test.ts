// Issue #418: the durable warmup history must prune against the clock the
// caller recorded with. Pruning with Date.now() deleted a schedule anchor as
// soon as real time moved 30 days past its synthetic timestamp, which silently
// re-fired the daily warmup.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WarmupHistoryStore } from '../../../src/host/warmup.ts'

test('issue #418: record() prunes against the recorded clock, not the wall clock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'warmup-store-clock-'))
  try {
    const storeFile = join(dir, 'warmup-history.json')
    const store = new WarmupHistoryStore(storeFile)
    // A schedule anchor written at a synthetic (past) timestamp must survive a
    // save: pruning with Date.now() used to delete it once real time moved 30
    // days past it, which silently re-fired the daily warmup.
    const synthetic = Date.parse('2026-11-22T00:00:00Z')
    store.record('schedule:daily:2026-11-22', synthetic)
    store.record('another:key', synthetic + 60_000)
    const reloaded = new WarmupHistoryStore(storeFile)
    assert.equal(reloaded.lastRecordedAt('schedule:daily:2026-11-22'), synthetic)
    assert.equal(reloaded.lastRecordedAt('another:key'), synthetic + 60_000)

    // An entry genuinely older than the window is still pruned on the same clock.
    store.record('stale:key', synthetic - 40 * 86400 * 1000)
    store.record('fresh:key', synthetic)
    const after = new WarmupHistoryStore(storeFile)
    assert.equal(after.lastRecordedAt('stale:key'), undefined)
    assert.equal(after.lastRecordedAt('fresh:key'), synthetic)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
