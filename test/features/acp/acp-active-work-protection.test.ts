// Regression tests for active-session protection:
//   1. `AcpSessionPool` never evicts an `agy acp` process that still owns
//      live non-MCP worker children, standing recurring crons, detached tasks,
//      pending one-shot timers, or alive subagents — even with `backgroundWakeup: false`.
//   2. `schedule-parse` recognizes detached `run_command` handoffs and recurring
//      cron schedules, and `BackgroundWakeWatcher` renews TTL while active.
//   3. `runAcpTurn`'s `armScheduleRelease` refuses to send `session/cancel` when
//      the session has background daemons or recurring crons.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import { defaultConfig, type PluginConfig } from '../../../src/common/types.ts'
import {
  findActiveWorkerChildren,
  isMcpInfrastructureChild,
} from '../../../src/features/acp/active-work.ts'
import type { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import { runAcpTurn, type AcpTurnHost } from '../../../src/features/acp/turn.ts'
import { extractAttemptBackgroundSignals } from '../../../src/features/background/schedule-parse.ts'
import { BackgroundWakeWatcher } from '../../../src/features/background/watcher.ts'
import { RunRecording } from '../../../src/host/recording.ts'
import { setAgyDbDir } from '../../../src/runtime/agy/db/paths.ts'
import type { ProcessRow } from '../../../src/runtime/agy/process-table.ts'

const ORIG_DB_DIR = join(homedir(), '.gemini', 'antigravity-cli', 'conversations')

function makeBrain(convId: string): { brain: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'agy-active-work-'))
  setAgyDbDir(join(root, 'conversations'))
  const brain = join(root, 'brain', convId)
  mkdirSync(join(brain, '.system_generated', 'messages'), { recursive: true })
  mkdirSync(join(brain, '.system_generated', 'tasks'), { recursive: true })
  mkdirSync(join(brain, '.system_generated', 'subagents'), { recursive: true })
  return {
    brain,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true })
      setAgyDbDir(ORIG_DB_DIR)
    },
  }
}

function fakeProc(pid: number, openSids: string[] = []): AcpProcess & { closed: boolean; open: Set<string> } {
  const emitter = new EventEmitter()
  const open = new Set(openSids)
  const stub = Object.assign(emitter, {
    pid,
    closed: false,
    open,
    alive: true,
    lastUsedAt: 0,
    isBusy: false,
    sessionCount: open.size,
    isAlive() { return this.alive },
    hasActivePrompt: () => false,
    hasOpenSession: (sid: string) => open.has(sid),
    close() {
      this.closed = true
      this.alive = false
    },
    closeGracefully: async function () {
      stub.closed = true
      stub.alive = false
    },
    ensureInitialized: async () => ({}),
  })
  return stub as unknown as AcpProcess & { closed: boolean; open: Set<string> }
}

describe('active worker child classification', () => {
  test('distinguishes MCP infrastructure children from real user worker processes', () => {
    assert.equal(isMcpInfrastructureChild('/Applications/DSH .../dsh-agy-link/dist/mcp-sanitize.mjs'), true)
    assert.equal(isMcpInfrastructureChild('/Applications/DSH .../dsh-agy-link/dist/bridge.mjs --dsh-model-review'), true)
    assert.equal(isMcpInfrastructureChild('/Applications/Concat.app/Contents/MacOS/concat --mcp auto'), true)
    assert.equal(isMcpInfrastructureChild('npx -y @playwright/mcp'), true)
    assert.equal(isMcpInfrastructureChild('node /opt/chrome-devtools-mcp/index.js'), true)

    assert.equal(isMcpInfrastructureChild('python3 niangao_factory_24x7.py --mode live'), false)
    assert.equal(isMcpInfrastructureChild('/bin/zsh -c npm run dev'), false)
    assert.equal(isMcpInfrastructureChild('node server.js --port 8080'), false)
  })

  test('findActiveWorkerChildren checks direct children only, ignoring MCP grandchildren', () => {
    const rows: ProcessRow[] = [
      { pid: 1000, parentPid: 1, startedAtMs: 1, commandLine: 'agy acp' },
      { pid: 1001, parentPid: 1000, startedAtMs: 1, commandLine: 'node /x/dsh-agy-link/dist/mcp-sanitize.mjs' },
      { pid: 1002, parentPid: 1001, startedAtMs: 1, commandLine: 'python3 /custom/unlabeled-server.py' },
      { pid: 1003, parentPid: 1000, startedAtMs: 1, commandLine: 'node /x/dsh-agy-link/dist/bridge.mjs' },
      { pid: 1004, parentPid: 1000, startedAtMs: 1, commandLine: 'python3 niangao_factory_24x7.py' },
    ]
    const workers = findActiveWorkerChildren(rows, 1000)
    assert.deepEqual(workers.map((w) => w.pid), [1004])
  })
})

describe('schedule-parse: detached run_command daemons and recurring crons', () => {
  test('extracts DONE run_command handoff and recurring cron, and honours manage_task kill', () => {
    const rec = new RunRecording()
    rec.append({
      kind: 'step',
      stepKey: 'cmd-1',
      stepKind: 'tool',
      state: 'DONE',
      rawStatus: 'completed',
      text: 'Tool is running as a background task with task id: conv-1/task-26',
      tool: {
        name: 'run_command',
        args: { CommandLine: 'python3 niangao_factory_24x7.py', IsDaemon: true },
        output: 'Tool is running as a background task with task id: conv-1/task-26',
      },
    })
    rec.append({
      kind: 'step',
      stepKey: 'cron-1',
      stepKind: 'tool',
      state: 'DONE',
      rawStatus: 'completed',
      text: 'Scheduled task conv-1/task-27',
      tool: {
        name: 'schedule',
        args: { CronExpression: '*/30 * * * *', IsDaemon: true, Prompt: '巡检状态' },
        output: 'Scheduled task conv-1/task-27',
      },
    })
    rec.append({
      kind: 'step',
      stepKey: 'sync-1',
      stepKind: 'tool',
      state: 'DONE',
      rawStatus: 'completed',
      text: 'hello',
      tool: { name: 'run_command', args: { CommandLine: 'echo hello' }, output: 'hello' },
    })
    const sig = extractAttemptBackgroundSignals(rec)
    assert.equal(sig.backgroundTools.length, 1)
    assert.equal(sig.backgroundTools[0]?.taskId, 'task-26')
    assert.equal(sig.backgroundTools[0]?.detached, true)
    assert.equal(sig.ignoredRecurringCron, true)
    assert.equal(sig.schedules.length, 0)
    assert.equal(sig.recurringCrons.length, 1)
    assert.equal(sig.recurringCrons[0]?.cronExpression, '*/30 * * * *')
    assert.equal(sig.recurringCrons[0]?.taskId, 'task-27')

    // Killing task-26 later in the same turn removes it from backgroundTools and records killedTaskIds.
    rec.append({
      kind: 'step',
      stepKey: 'kill-1',
      stepKind: 'tool',
      state: 'DONE',
      text: 'killed',
      tool: { name: 'manage_task', args: { Action: 'kill', TaskId: 'conv-1/task-26' }, output: 'ok' },
    })
    const afterKill = extractAttemptBackgroundSignals(rec)
    assert.equal(afterKill.backgroundTools.length, 0)
    assert.deepEqual(afterKill.killedTaskIds, ['task-26'])
  })
})

describe('AcpSessionPool active-work eviction guard (independent of backgroundWakeup)', () => {
  test('sync process table keeps idle ACP alive while a worker child runs, then evicts once it exits', () => {
    let rows: ProcessRow[] = [
      { pid: 5000, parentPid: process.pid, startedAtMs: 1, commandLine: 'agy acp' },
      { pid: 5001, parentPid: 5000, startedAtMs: 1, commandLine: 'node /dsh/mcp-sanitize.mjs' },
      { pid: 5002, parentPid: 5000, startedAtMs: 1, commandLine: 'python3 worker_daemon.py' },
    ]
    const proc = fakeProc(5000, ['sid-w'])
    const origClose = proc.close.bind(proc)
    proc.close = () => {
      origClose()
      rows = rows.filter((r) => r.pid !== 5000 && r.parentPid !== 5000)
    }
    proc.closeGracefully = async () => { proc.close() }
    const pool = new AcpSessionPool({
      bin: () => 'agy',
      cfg: () => defaultConfig(), // backgroundWakeup: false!
      idleTtlMs: 1_000,
      createProcess: () => proc,
      strays: { list: () => rows, kill: () => {} },
    })
    try {
      pool.acquireProcess({ bin: 'agy', cwd: '/tmp', mode: 'auto', sandbox: false, agent: '' })
      const t1 = Date.now() + 20 * 60_000
      assert.equal(pool.evictIdle(t1), 0, 'live worker child blocks idle eviction')
      assert.equal(proc.closed, false)
      assert.equal(proc.lastUsedAt, t1, 'keep-alive refreshes lastUsedAt')

      // Worker exits: only MCP infrastructure child remains.
      rows = rows.filter((r) => r.pid !== 5002)
      const t2 = t1 + 20 * 60_000
      assert.equal(pool.evictIdle(t2), 1, 'truly idle ACP is evicted once worker exits')
      assert.equal(proc.closed, true)
    } finally {
      pool.dispose()
    }
  })

  test('async process table keeps idle ACP alive while worker runs and evicts once it exits', async () => {
    let rows: ProcessRow[] = [
      { pid: 6000, parentPid: process.pid, startedAtMs: 1, commandLine: 'agy acp' },
      { pid: 6001, parentPid: 6000, startedAtMs: 1, commandLine: 'python3 long_job.py' },
    ]
    const proc = fakeProc(6000, ['sid-async'])
    const pool = new AcpSessionPool({
      bin: () => 'agy',
      cfg: () => defaultConfig(),
      idleTtlMs: 50,
      createProcess: () => proc,
      strays: {
        list: () => { throw new Error('must not call sync list when listAsync exists') },
        listAsync: async () => rows,
        kill: () => {},
      },
    })
    try {
      pool.acquireProcess({ bin: 'agy', cwd: '/tmp', mode: 'auto', sandbox: false, agent: '' })
      proc.lastUsedAt = Date.now() - 10_000
      assert.equal(pool.evictIdle(Date.now()), 0)
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(proc.closed, false, 'async probe saw worker child and kept process alive')

      // Worker exits and idle window passes -> next async probe evicts.
      rows = [rows[0]!]
      proc.lastUsedAt = Date.now() - 10_000
      pool.evictIdle(Date.now())
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(proc.closed, true, 'async probe evicted process after worker exited')
    } finally {
      pool.dispose()
    }
  })

  test('recurring cron protects ACP even with backgroundWakeup=false until killed or archived', () => {
    let archived = false
    const proc = fakeProc(7000, ['sid-cron'])
    const pool = new AcpSessionPool({
      bin: () => 'agy',
      cfg: () => defaultConfig(),
      idleTtlMs: 1_000,
      strays: null,
      isArchived: (key) => archived && key === 'dsh-cron',
      createProcess: () => proc,
    })
    try {
      pool.acquireProcess({ bin: 'agy', cwd: '/tmp', mode: 'auto', sandbox: false, agent: '' })
      const rec = new RunRecording()
      rec.append({
        kind: 'step',
        stepKey: 'cron-a',
        stepKind: 'tool',
        state: 'DONE',
        text: 'created task-9',
        tool: { name: 'schedule', args: { CronExpression: '0 * * * *', IsDaemon: true, Prompt: 'hourly check' }, output: 'created task-9' },
      })
      pool.noteAttemptSettled('sid-cron', 'dsh-cron', rec)
      assert.equal(pool.isSessionProtected('sid-cron'), true)

      const later = Date.now() + 3 * 60 * 60_000
      assert.equal(pool.evictIdle(later), 0, 'hourly cron survives 3h idle sweep')
      assert.equal(proc.closed, false)

      // Archiving the session releases the standing cron pin so the pool cleans up.
      archived = true
      assert.equal(pool.evictIdle(later + 2_000), 1)
      assert.equal(proc.closed, true)
    } finally {
      pool.dispose()
    }
  })

  test('detached task clears when brain completion message lands, and alive subagent clears on DONE', () => {
    const { brain, cleanup } = makeBrain('sid-brain')
    const proc = fakeProc(7100, ['sid-brain'])
    const pool = new AcpSessionPool({
      bin: () => 'agy',
      cfg: () => defaultConfig(),
      idleTtlMs: 1_000,
      strays: null,
      createProcess: () => proc,
    })
    try {
      pool.acquireProcess({ bin: 'agy', cwd: '/tmp', mode: 'auto', sandbox: false, agent: '' })
      writeFileSync(join(brain, '.system_generated', 'subagents', 'sub1.json'), JSON.stringify({ conversationId: 'sub1', state: 'SUBAGENT_STATE_ALIVE' }))
      const rec = new RunRecording()
      rec.append({
        kind: 'step',
        stepKey: 'bg-cmd',
        stepKind: 'tool',
        state: 'DONE',
        text: 'Tool is running as a background task with task id: sid-brain/task-40',
        tool: { name: 'run_command', args: { CommandLine: 'python3 job.py', IsDaemon: true }, output: 'Tool is running as a background task with task id: sid-brain/task-40' },
      })
      pool.noteAttemptSettled('sid-brain', 'dsh-brain', rec)

      const later = Date.now() + 60 * 60_000
      assert.equal(pool.evictIdle(later), 0, 'both detached task and alive subagent protect ACP')

      // Task finishes, subagent still alive -> still protected.
      writeFileSync(join(brain, '.system_generated', 'messages', 'm1.json'), JSON.stringify({
        id: 'm1',
        sender: 'sid-brain/task-40',
        content: 'Task id "sid-brain/task-40" finished with result: Command exited with code 0.',
      }))
      assert.equal(pool.evictIdle(later + 2_000), 0, 'alive subagent still protects ACP')

      // Subagent finishes -> now genuinely idle and evicted.
      writeFileSync(join(brain, '.system_generated', 'subagents', 'sub1.json'), JSON.stringify({ conversationId: 'sub1', state: 'SUBAGENT_STATE_DONE' }))
      assert.equal(pool.evictIdle(later + 4_000), 1)
      assert.equal(proc.closed, true)
    } finally {
      pool.dispose()
      cleanup()
    }
  })
})

describe('BackgroundWakeWatcher: standing daemon/cron retention and TTL auto-renewal', () => {
  test('retains ACP across post-turn reports and renews TTL instead of clearing while cron is active', async () => {
    let retained = 0
    let released = 0
    const listeners = new Map<string, Set<(u: Record<string, unknown>) => void>>()
    const proc = {
      isAlive: () => true,
      subscribeSession(sid: string, fn: (u: Record<string, unknown>) => void) {
        let s = listeners.get(sid)
        if (!s) { s = new Set(); listeners.set(sid, s) }
        s.add(fn)
        return () => { s?.delete(fn) }
      },
      push(sid: string, u: Record<string, unknown>) {
        for (const fn of [...(listeners.get(sid) ?? [])]) fn(u)
      },
    }
    const reports: string[] = []
    const watcher = new BackgroundWakeWatcher({
      getConfig: () => ({ ...defaultConfig(), backgroundWakeup: true, backgroundWakeupTtlMinutes: 1 }) as PluginConfig,
      acpReportSilenceMs: 20,
      acpReportWindowMs: 20,
      retainAcpSession: () => { retained++; return () => { released++ } },
      presentAcpReport: async (_sid, text) => { reports.push(text); return reports.length },
      resolveAgent: async () => null,
    })
    try {
      const rec = new RunRecording()
      rec.append({
        kind: 'step',
        stepKey: 'cron-w',
        stepKind: 'tool',
        state: 'DONE',
        text: 'scheduled task-5',
        tool: { name: 'schedule', args: { CronExpression: '*/15 * * * *', IsDaemon: true, Prompt: 'check' }, output: 'scheduled task-5' },
      })
      rec.settle(null)
      watcher.onAttemptSettled({
        sessionKey: 'sess-cron',
        conversationId: 'conv-cron',
        transport: 'acp',
        recording: rec,
        failure: null,
        superseded: false,
        acpProcess: proc,
        acpSessionId: 'sid-cron-w',
      })
      assert.equal(retained, 1)

      // First cron report lands directly in transcript -> watch must STAY armed for future ticks.
      proc.push('sid-cron-w', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Tick 1 ok' } })
      await new Promise((r) => setTimeout(r, 80))
      assert.deepEqual(reports, ['Tick 1 ok'])
      assert.equal(released, 0, 'standing cron must NOT release ACP after one report')

      // Force expiresAt into the past and poll -> must renew TTL instead of dropping the watch.
      const st = (watcher as unknown as { sessions: Map<string, { expiresAt: number }> }).sessions.get('sess-cron')!
      st.expiresAt = Date.now() - 5_000
      watcher.pollNow()
      assert.equal(released, 0, 'TTL expiry renews while standing cron is active')
      assert.ok(st.expiresAt > Date.now(), 'expiresAt was extended')
    } finally {
      watcher.dispose()
    }
  })
})

describe('turn.ts: armScheduleRelease guards against killing background daemons', () => {
  function fakeTurnHost(): AcpTurnHost & {
    push: (u: Record<string, unknown>) => void
    cancelled: string[]
    resolvePrompt: (r: Record<string, unknown>) => void
  } {
    let listener: ((u: Record<string, unknown>) => void) | null = null
    let resolvePrompt!: (r: Record<string, unknown>) => void
    const promise = new Promise<Record<string, unknown>>((r) => { resolvePrompt = r })
    const cancelled: string[] = []
    return {
      subscribeSession: (_sid, fn) => { listener = fn; return () => { listener = null } },
      request: () => promise,
      cancelSession: (sid) => { cancelled.push(sid) },
      push: (u) => listener?.(u),
      cancelled,
      resolvePrompt,
    }
  }

  test('does not cancel session when turn also spawned a background daemon or has prior standing work', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const host = fakeTurnHost()
    const pending = runAcpTurn(host, {
      sessionId: 'sess-bg',
      text: 'start daemon and wait',
      timeoutMs: 60_000,
      idleTimeoutMs: 60_000,
      scheduleReleaseMs: 5_000,
      onUpdate: () => {},
    })
    await Promise.resolve()
    host.push({ sessionUpdate: 'tool_call', toolCallId: 'tc-bg', name: 'run_command', status: 'in_progress', rawInput: { CommandLine: 'python3 daemon.py', IsDaemon: true } })
    host.push({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-bg', status: 'completed', rawOutput: 'Tool is running as a background task with task id: sess-bg/task-1' })
    host.push({ sessionUpdate: 'tool_call', toolCallId: 'tc-s', name: 'schedule', status: 'in_progress', rawInput: { DurationSeconds: 600, Prompt: 'check' } })
    host.push({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-s', status: 'completed' })
    t.mock.timers.tick(30_000)
    assert.deepEqual(host.cancelled, [], 'must not send session/cancel that would kill the daemon')
    host.resolvePrompt({ stopReason: 'end_turn' })
    assert.equal((await pending).stopReason, 'end_turn')

    // Prior standing work passed via `hasBackgroundWork: true` also blocks scheduleRelease cancel.
    const host2 = fakeTurnHost()
    const pending2 = runAcpTurn(host2, {
      sessionId: 'sess-bg2',
      text: 'set timer',
      timeoutMs: 60_000,
      idleTimeoutMs: 60_000,
      scheduleReleaseMs: 5_000,
      hasBackgroundWork: true,
      onUpdate: () => {},
    })
    await Promise.resolve()
    host2.push({ sessionUpdate: 'tool_call', toolCallId: 'tc-s2', name: 'schedule', status: 'in_progress', rawInput: { DurationSeconds: 300 } })
    host2.push({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-s2', status: 'completed' })
    t.mock.timers.tick(30_000)
    assert.deepEqual(host2.cancelled, [], 'existing standing background work blocks scheduleRelease cancel')
    host2.resolvePrompt({ stopReason: 'end_turn' })
    assert.equal((await pending2).stopReason, 'end_turn')
  })
})
