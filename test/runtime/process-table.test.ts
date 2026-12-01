// The process table is the evidence the ACP stray reaper acts on: a parser that
// silently mis-reads a row makes it treat a LIVE agy process as a stray (or
// miss a dead one forever), and `terminatePid` is the code that actually kills.
// agy installs graceful-shutdown handlers and can ignore SIGTERM for minutes
// (see `killTree`), so the escalation path is pinned here too.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  parsePosixProcessOutput,
  parseWinProcessOutput,
  pidAlive,
  readProcessTable,
  readProcessTableAsync,
  terminatePid,
} from '../../src/runtime/agy/process-table.ts'

/** One `ps -eo pid=,ppid=,lstart=,command=` line, shaped the way ps pads them. */
function psLine(pid: number, ppid: number, lstart: string, command: string): string {
  return `${String(pid).padStart(7)} ${String(ppid).padStart(6)} ${lstart} ${command}`
}

test('parsePosixProcessOutput reads ps rows and skips what it cannot be sure of', () => {
  const rows = parsePosixProcessOutput([
    psLine(1, 0, 'Thu Nov 20 10:00:00 2026', '/sbin/launchd'),
    psLine(4321, 1, 'Sat Nov 22 08:15:30 2026', '/usr/bin/node /x/agy acp'),
    'not a process row',
    psLine(9999, 1, 'XXXXXXXXXXXXXXXXXXXXXXXX', '/stale/date'),
    '',
  ].join('\n'))
  assert.equal(rows.length, 3, 'the garbage line is skipped, the rest parsed')
  assert.deepEqual(rows[0], {
    pid: 1,
    parentPid: 0,
    startedAtMs: Date.parse('Thu Nov 20 10:00:00 2026'),
    commandLine: '/sbin/launchd',
  })
  assert.equal(rows[1]!.pid, 4321)
  assert.equal(rows[1]!.commandLine, '/usr/bin/node /x/agy acp')
  // A start time the platform did not report is 0, never a guess.
  assert.equal(rows[2]!.startedAtMs, 0)
  assert.deepEqual(parsePosixProcessOutput(''), [])
})

test('parseWinProcessOutput reads both ConvertTo-Json shapes and drops unusable rows', () => {
  // One row: ConvertTo-Json emits a bare object, not an array.
  const single = parseWinProcessOutput(JSON.stringify({
    ProcessId: 1234, ParentProcessId: 4, CreationDate: '/Date(1763000000000)/', CommandLine: 'node agy.js',
  }))
  assert.deepEqual(single, [{ pid: 1234, parentPid: 4, startedAtMs: 1763000000000, commandLine: 'node agy.js' }])
  // Many rows, including ones the reaper must ignore rather than trust.
  const many = parseWinProcessOutput(JSON.stringify([
    { ProcessId: 10, ParentProcessId: 4, CreationDate: '2026-11-22T08:00:00.000Z', CommandLine: 'agy.exe' },
    { ProcessId: 'not a pid', ParentProcessId: 4 },
    { ParentProcessId: 4 },
    { ProcessId: 11, ParentProcessId: 4 },
  ]))
  assert.equal(many.length, 2)
  assert.equal(many[0]!.startedAtMs, Date.parse('2026-11-22T08:00:00.000Z'))
  assert.equal(many[1]!.commandLine, '', 'a missing command line is empty, not undefined')
  assert.deepEqual(parseWinProcessOutput('   '), [])
  // Callers rely on the readers catching this: a broken PowerShell run is not a
  // crash on the boot path.
  assert.throws(() => parseWinProcessOutput('{ not json'), SyntaxError)
})

test('both readers report this very process, and never throw', async () => {
  const sync = readProcessTable()
  assert.ok(sync.length > 0, 'the machine has processes')
  const me = sync.find((r) => r.pid === process.pid)
  assert.ok(me, 'our own pid must appear in the table')
  assert.ok(me!.parentPid >= 0)
  assert.equal(typeof me!.startedAtMs, 'number')

  const async = await readProcessTableAsync()
  assert.ok(async.some((r) => r.pid === process.pid), 'the async reader agrees')
})

test('pidAlive refuses pids that cannot name a process', () => {
  assert.equal(pidAlive(process.pid), true)
  for (const bad of [0, -1, 1.5, Number.NaN]) assert.equal(pidAlive(bad), false, String(bad))
})

test('terminatePid ignores unusable pids and returns no timer for them', () => {
  assert.equal(terminatePid(0), null)
  assert.equal(terminatePid(-5), null)
  assert.equal(terminatePid(1.5), null)
})

test('terminatePid escalates to SIGKILL when the process ignores SIGTERM', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-term-'))
  try {
    const script = join(dir, 'stubborn.mjs')
    // Exactly what agy does: keep running through SIGTERM.
    writeFileSync(script, "process.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000)\n", 'utf8')
    const child = spawn(process.execPath, [script], { stdio: 'ignore' })
    const exited = new Promise<boolean>((resolve) => {
      child.once('exit', () => resolve(true))
      setTimeout(() => resolve(false), 8_000).unref?.()
    })
    assert.equal(pidAlive(child.pid!), true)
    const escalate = terminatePid(child.pid!, { escalateMs: 150 })
    assert.ok(escalate !== null, 'a live pid gets the escalation timer')
    assert.equal(await exited, true, 'SIGTERM is not enough; the SIGKILL escalation must land')
    assert.equal(pidAlive(child.pid!), false)
    clearTimeout(escalate!)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})
