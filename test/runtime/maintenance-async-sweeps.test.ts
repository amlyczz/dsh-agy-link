import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sweepDirAsync, type SweepRun } from '../../src/common/dir-sweep.ts'
import { sweepOldAgyLogsAsync } from '../../src/domain/accounts/countdown.ts'
import { AccountPoolManager } from '../../src/host/pool.ts'
import { PRESENCE_LOCK_MAX_AGE_MS, presenceDirOf, scheduleBootMaintenance, sweepStalePresenceLocksAsync } from '../../src/host/boot-maintenance.ts'

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-async-sweep-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return dir
}

function age(file: string, ms: number): void {
  const at = new Date(Date.now() - ms)
  utimesSync(file, at, at)
}

const run = (logs: string[] = []): SweepRun => ({ stopped: false, log: (m) => logs.push(m) })

test('async presence sweep removes only day-old lock files', async (t) => {
  const dir = tempDir(t)
  const presence = presenceDirOf(dir)
  mkdirSync(presence, { recursive: true })
  for (const name of ['old.lock', 'fresh.lock', 'old.txt']) writeFileSync(join(presence, name), '')
  age(join(presence, 'old.lock'), PRESENCE_LOCK_MAX_AGE_MS + 60_000)
  age(join(presence, 'old.txt'), PRESENCE_LOCK_MAX_AGE_MS + 60_000)
  const logs: string[] = []
  assert.equal(await sweepStalePresenceLocksAsync(dir, run(logs)), 1)
  assert.equal(existsSync(join(presence, 'old.lock')), false)
  assert.equal(existsSync(join(presence, 'fresh.lock')), true)
  assert.equal(existsSync(join(presence, 'old.txt')), true)
  assert.equal(await sweepStalePresenceLocksAsync(join(dir, 'missing'), run(logs)), 0)
  assert.deepEqual(logs, [], 'a missing directory is not an error')
})

test('async staging and log sweeps keep the synchronous rules', async (t) => {
  const dir = tempDir(t)
  const pool = new AccountPoolManager(dir)
  mkdirSync(join(dir, 'staging_fresh', 'x'), { recursive: true })
  mkdirSync(join(dir, 'staging_old', 'x'), { recursive: true })
  age(join(dir, 'staging_old'), 60 * 60_000)
  assert.equal(await pool.sweepStaleStagingAsync(run()), 1)
  assert.equal(existsSync(join(dir, 'staging_old')), false)
  assert.equal(existsSync(join(dir, 'staging_fresh')), true)

  const home = join(dir, 'home')
  const logDir = join(home, '.gemini', 'antigravity-cli', 'log')
  const extra = join(dir, 'plugin-logs')
  mkdirSync(logDir, { recursive: true })
  mkdirSync(extra, { recursive: true })
  for (const name of ['cli-old.log', 'cli-new.log', 'other-old.log']) writeFileSync(join(logDir, name), '')
  writeFileSync(join(extra, 'acp-old.log'), '')
  for (const file of [join(logDir, 'cli-old.log'), join(logDir, 'other-old.log'), join(extra, 'acp-old.log')]) age(file, 8 * 86_400_000)
  assert.equal(await sweepOldAgyLogsAsync([], home, 7, Date.now(), [extra], run()), 2)
  assert.equal(existsSync(join(logDir, 'cli-new.log')), true)
  assert.equal(existsSync(join(logDir, 'other-old.log')), true)
})

test('an unreadable sweep target is logged and skipped', async (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'not-a-dir')
  writeFileSync(file, '')
  const logs: string[] = []
  assert.equal(await sweepDirAsync(file, run(logs), { matches: () => true }), 0)
  assert.equal(logs.length, 1)
  assert.match(logs[0]!, /cleanup .*not-a-dir/)
})

test('stopping the schedule ends an in-flight pass between steps and waits for it', async () => {
  let releaseStaging = (): void => {}
  const stagingStarted = new Promise<void>((resolve) => {
    releaseStaging = resolve
  })
  let unblock = (): void => {}
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve
  })
  let logsSwept = false
  let synced = false
  const stop = scheduleBootMaintenance(
    {
      accounts: () => [],
      sweepStaging: () => 0,
      sweepLogs: () => 0,
      sweepStagingAsync: async () => {
        releaseStaging()
        await blocked
        return 0
      },
      sweepLogsAsync: async () => {
        logsSwept = true
        return 0
      },
      syncEcosystem: () => {
        synced = true
      },
      log: () => {},
      reapOrphans: false,
    },
    { initialDelayMs: 1, intervalMs: 60_000 },
  )
  await stagingStarted
  let stopped = false
  const stopping = stop().then(() => {
    stopped = true
  })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(stopped, false, 'stop waits for the in-flight pass')
  unblock()
  await stopping
  assert.equal(logsSwept, false, 'no further step runs after stop')
  assert.equal(synced, false)
})

test('async maintenance isolates malformed account dirs and stops before syncEcosystem when stopped during reaping', async (t) => {
  const dir = tempDir(t)
  const validAccDir = join(dir, 'acc-valid')
  const presence = presenceDirOf(validAccDir)
  mkdirSync(presence, { recursive: true })
  writeFileSync(join(presence, 'old.lock'), '')
  age(join(presence, 'old.lock'), PRESENCE_LOCK_MAX_AGE_MS + 60_000)

  let releaseReap = (): void => {}
  const reapStarted = new Promise<void>((resolve) => { releaseReap = resolve })
  let unblockReap = (): void => {}
  const reapBlocked = new Promise<void>((resolve) => { unblockReap = resolve })
  let synced = false

  const stop = scheduleBootMaintenance(
    {
      accounts: () => [{ id: 'bad', dir: 123 as never } as never, { id: 'good', dir: validAccDir } as never],
      sweepStaging: () => 0,
      sweepLogs: () => 0,
      sweepStagingAsync: async () => 0,
      sweepLogsAsync: async () => 0,
      reapOrphans: true,
      reapOrphansAsync: async () => {
        releaseReap()
        await reapBlocked
        return []
      },
      syncEcosystem: () => {
        synced = true
      },
      log: () => {},
    },
    { initialDelayMs: 1, intervalMs: 60_000 },
  )

  await reapStarted
  const stopping = stop()
  unblockReap()
  await stopping
  assert.equal(existsSync(join(presence, 'old.lock')), false, 'malformed sibling account did not abort valid presence sweep')
  assert.equal(synced, false, 'stop during reaping must not start ecosystem sync')
})
