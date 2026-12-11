import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { agyLinkNoticeSource } from '../../../src/common/agy-link-source.ts'
import type { AcpAsyncHoldTiming } from '../../../src/common/background-types.ts'
import type { ManagedAccount } from '../../../src/common/pool-types.ts'
import { defaultConfig, type AgyEvent } from '../../../src/common/types.ts'
import type { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import { runAcpAttempt } from '../../../src/features/acp/run-attempt.ts'
import type { AcpPromptOptions } from '../../../src/features/acp/turn.ts'
import {
  parseScheduleTaskDescription,
  parseTimerDurationMs,
} from '../../../src/features/acp/bg-hold-fs.ts'
import {
  extractTaskDescription,
  matchesDaemonCommand,
  parseBackgroundHandoff,
  unwrapTranscriptArgString,
} from '../../../src/features/background/handoff-parse.ts'
import { extractAttemptBackgroundSignals, matchesTimerCondition } from '../../../src/features/background/schedule-parse.ts'
import type { RunRecording } from '../../../src/host/recording.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { hasPendingHumanNextStep, subscribeHumanNextStep } from '../../../src/host/dsh-session-bridge.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'

const FAST_TIMING: AcpAsyncHoldTiming = {
  pollMs: 12,
  nativeWakeGraceMs: 80,
  autonomousDrainMs: 25,
  autonomousTextQuietMs: 65,
  maxContinuations: 4,
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function setupEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const isoDir = join(root, 'iso')
  const store = new SessionStore(join(root, 'sessions.json'))
  const account: ManagedAccount = {
    id: 'acc_fp',
    alias: 'fp-test',
    email: 'fp@example.com',
    dir: isoDir,
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {},
  }
  const makeBrainDir = (sid: string): string => {
    const brainDir = join(isoDir, '.gemini', 'antigravity-cli', 'brain', sid)
    mkdirSync(join(brainDir, '.system_generated', 'tasks'), { recursive: true })
    mkdirSync(join(brainDir, '.system_generated', 'messages', 'undelivered'), { recursive: true })
    mkdirSync(join(brainDir, '.system_generated', 'subagents'), { recursive: true })
    mkdirSync(join(brainDir, '.system_generated', 'logs'), { recursive: true })
    return brainDir
  }
  return { root, isoDir, store, account, makeBrainDir }
}

function makeMockController(
  sid: string,
  onPrompt: (opts: AcpPromptOptions, index: number) => Promise<Record<string, unknown>>,
) {
  let alive = true
  let cancelCount = 0
  let promptIdx = 0
  const promptTexts: string[] = []
  const subscribers = new Map<string, Set<(u: Record<string, unknown>) => void>>()
  return {
    promptTexts,
    get cancelCount() { return cancelCount },
    pushAutonomous: (update: Record<string, unknown>) => {
      const set = subscribers.get(sid)
      if (!set) return
      for (const fn of [...set]) fn(update)
    },
    createProcess: () => ({
      pid: 9200,
      logFilePath: null,
      isAlive: () => alive,
      isBusy: false,
      hasActivePrompt: () => false,
      hasOpenSession: () => true,
      sessionCount: 1,
      lastUsedAt: Date.now(),
      advertisedCommands: [],
      once: () => {},
      off: () => {},
      removeListener: () => {},
      close: () => { alive = false },
      stderrOffset: () => 0,
      readStderrSince: () => '',
      supportsImageBlocks: false,
      openSession: async () => ({ sessionId: sid, status: 'created' as const, resumeFailed: false }),
      prompt: async (opts: AcpPromptOptions) => {
        promptTexts.push(opts.text)
        return await onPrompt(opts, promptIdx++)
      },
      subscribeSession: (subSid: string, fn: (u: Record<string, unknown>) => void) => {
        let set = subscribers.get(subSid)
        if (!set) {
          set = new Set()
          subscribers.set(subSid, set)
        }
        set.add(fn)
        return () => { subscribers.get(subSid)?.delete(fn) }
      },
      cancelSession: () => { cancelCount += 1 },
      closeSession: async () => {},
    }) as unknown as AcpProcess,
  }
}

function makeAttemptDeps(
  store: SessionStore,
  runs: RunRegistry,
  extra: Partial<AttemptDeps> = {},
): AttemptDeps {
  return {
    acquire: async () => () => {},
    runs,
    store,
    clearInFlightPrompt: () => {},
    registerActiveRun: () => {},
    unregisterActiveRun: () => {},
    isSuperseded: () => false,
    noteNetworkFailure: () => 0,
    clearNetworkStreak: () => {},
    dropFailoverBudget: () => {},
    clearRateLimitFailover: () => {},
    sharesSingleEgress: () => false,
    lastAccountSpawnTime: new Map(),
    minSpawnIntervalMs: 0,
    acpHoldTiming: FAST_TIMING,
    ...extra,
  }
}

function makeAttemptInput(
  workspaceRoot: string,
  account: ManagedAccount,
  sessionKey: string,
  cfgOverrides: Partial<AttemptInput['cfg']> = {},
): AttemptInput {
  return {
    cfg: { ...defaultConfig(), transport: 'acp', permissionMode: 'skip', backgroundWakeup: true, nativeSubagents: true, ...cfgOverrides },
    bin: 'agy',
    permissionMode: 'skip',
    sessionKey,
    sessionAccountKey: `${sessionKey}:${account.id}`,
    isAux: false,
    account,
    prompt: 'check state',
    model: 'gemini-4-neon',
    activeModel: 'gemini-4-neon',
    effort: '',
    addDirs: [],
    persistBinding: false,
    binding: undefined,
    messages: [],
    newlySentImageIds: [],
    family: 'google',
    sandbox: false,
    agent: '',
    workspaceRoot,
    signal: undefined,
    agyOnEvent: undefined,
  }
}

const dummySlot: AttemptSlot = {
  armHandoff: () => ({ onFirstEvent: () => {}, dispose: () => {}, released: () => false, timedOut: () => false }),
  releaseOnce: () => {},
}

async function waitSettled(rec: RunRecording): Promise<AgyEvent[]> {
  const deadline = Date.now() + 5_000
  while (!rec.isSettled && Date.now() < deadline) await delay(10)
  assert.equal(rec.isSettled, true, 'recording should settle before deadline')
  const events: AgyEvent[] = []
  for (let i = 0; i < rec.length; i++) {
    const ev = rec.eventAt(i)
    if (ev) events.push(ev)
  }
  return events
}

describe('handoff-parse unit checks', () => {
  test('accepts real agy handoff envelopes and rejects completed, truncated, or cross-session outputs', () => {
    assert.deepEqual(
      parseBackgroundHandoff(
        'Created At: 2026-12-07T15:28:30+08:00\nTool is running as a background task with task id: sid-1/task-913\nTask Description: mongod',
        'sid-1',
      ),
      { taskToken: 'task-913', conversationId: 'sid-1' },
    )
    assert.deepEqual(
      parseBackgroundHandoff('Command running as a background task with task id: sid-1/task-647', 'sid-1'),
      { taskToken: 'task-647', conversationId: 'sid-1' },
    )
    assert.deepEqual(
      parseBackgroundHandoff('Tool is running as a background task (task-42): npm run build'),
      { taskToken: 'task-42' },
    )
    assert.deepEqual(
      parseBackgroundHandoff('Tool is running as a background task with task id: task-12'),
      { taskToken: 'task-12' },
    )
    assert.deepEqual(
      parseBackgroundHandoff('background task with task id: sid-1/task-5', 'sid-1'),
      { taskToken: 'task-5', conversationId: 'sid-1' },
    )

    // Completed / truncated / file-reading outputs mentioning the phrase must be rejected.
    assert.equal(
      parseBackgroundHandoff(
        'Command exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: sid-1/task-913',
        'sid-1',
      ),
      null,
    )
    assert.equal(
      parseBackgroundHandoff(
        'Duration: 8s\nCommand exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: sid-1/task-913',
        'sid-1',
      ),
      null,
    )
    assert.equal(
      parseBackgroundHandoff(
        "The tool's output was truncated due to being too long.\nTool is running as a background task with task id: sid-1/task-913",
        'sid-1',
      ),
      null,
    )
    assert.equal(
      parseBackgroundHandoff(
        'Showing lines 1-195 of 195\n9: export const BACKGROUND_HANDOFF_RE = /running as a background task/i\nTool is running as a background task with task id: sid-1/task-913',
        'sid-1',
      ),
      null,
    )
    assert.equal(
      parseBackgroundHandoff(
        'Created At: 2026-12-07T15:28:30+08:00\nCompleted At: 2026-12-07T15:28:31+08:00\nTool is running as a background task with task id: sid-1/task-913',
        'sid-1',
      ),
      null,
    )

    // Cross-conversation handoff rejected when expectedSid mismatches.
    assert.equal(
      parseBackgroundHandoff(
        'Created At: 2026-12-07T15:28:30+08:00\nTool is running as a background task with task id: other-sid/task-913',
        'my-sid',
      ),
      null,
    )
  })

  test('unwraps transcript JSON-quoted args, extracts Task Description, and matches truncated daemon commands', () => {
    assert.equal(unwrapTranscriptArgString('"true"'), 'true')
    assert.equal(
      unwrapTranscriptArgString('"mkdir -p /tmp/n2s-local-mongo && /opt/homebrew/bin/mongod --port 27019"'),
      'mkdir -p /tmp/n2s-local-mongo && /opt/homebrew/bin/mongod --port 27019',
    )
    assert.equal(unwrapTranscriptArgString('plain'), 'plain')
    assert.equal(unwrapTranscriptArgString(undefined), '')

    const desc = extractTaskDescription(
      'Created At: 2026-12-07T15:28:30+08:00\n' +
        'Tool is running as a background task with task id: conv/task-913\n' +
        'Task Description: mkdir -p /tmp/n2s-local-mongo &&   /opt/homebrew/bin/mongod --port 27019\n' +
        'Task logs are available at: file:///tmp/task-913.log\n',
    )
    assert.equal(desc, 'mkdir -p /tmp/n2s-local-mongo && /opt/homebrew/bin/mongod --port 27019')
    const daemons = new Set(['mkdir -p /tmp/n2s-local-mongo && /opt/homebrew/bin/mongod --port 27019 --bind_ip 127.0.0.1'])
    assert.equal(matchesDaemonCommand(desc, daemons), true)
    assert.equal(matchesDaemonCommand('pytest tests/unit', daemons), false)
  })
})

describe('ACP async-hold regression suite', () => {
  test('Bug #1a: IsDaemon tasks staying in_progress on ACP with RUNNING entries in transcript.jsonl settle immediately', async () => {
    const env = setupEnv('agy-fp-1a-')
    const sid = 'conv-daemon-only'
    const brainDir = env.makeBrainDir(sid)
    const transcriptPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
    let pool: AcpSessionPool | null = null
    try {
      const ctrl = makeMockController(sid, async (opts) => {
        // Real agy behavior: IsDaemon: true stays in_progress with no output on ACP stream.
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-mongo',
          title: 'run_command',
          rawInput: { CommandLine: 'mkdir -p /tmp/n2s-local-mongo && /opt/homebrew/bin/mongod --port 27019', IsDaemon: true },
          status: 'in_progress',
        })
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-vite',
          title: 'run_command',
          rawInput: { CommandLine: 'npm --prefix /tmp/n2s/frontend run dev -- --port 53100', IsDaemon: true },
          status: 'in_progress',
        })
        writeFileSync(
          transcriptPath,
          [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [
                {
                  name: 'run_command',
                  args: {
                    CommandLine: '"mkdir -p /tmp/n2s-local-mongo && /opt/homebrew/bin/mongod --port 27019"',
                    IsDaemon: 'true',
                  },
                },
                {
                  name: 'run_command',
                  args: {
                    CommandLine: '"npm --prefix /tmp/n2s/frontend run dev -- --port 53100"',
                    IsDaemon: 'true',
                  },
                },
              ],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              content:
                `Created At: 2026-12-07T15:28:30+08:00\nTool is running as a background task with task id: ${sid}/task-913\n` +
                'Task Description: mkdir -p /tmp/n2s-local-mongo && /opt/homebrew/bin/mongod --port 27019\nTask logs are available at: file:///tmp/task-913.log',
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              content:
                `Created At: 2026-12-07T15:28:30+08:00\nTool is running as a background task with task id: ${sid}/task-914\n` +
                'Task Description: npm --prefix /tmp/n2s/frontend run dev -- --port 53100\nTask logs are available at: file:///tmp/task-914.log',
            }),
          ].join('\n') + '\n',
        )
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Local services are up.' } })
        return { stopReason: 'end_turn' }
      })
      pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
      const rec = await runAcpAttempt(
        pool,
        makeAttemptDeps(env.store, new RunRegistry()),
        makeAttemptInput(env.root, env.account, 'sess-1a'),
        dummySlot,
      )
      assert.ok(rec)
      const events = await waitSettled(rec)
      assert.equal(ctrl.promptTexts.length, 1, 'no continuation fallback prompt for daemons')
      assert.equal(events.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'), false, 'must NOT hold for IsDaemon services')
      const res = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
      assert.ok(res && res.ok)
      assert.match(res.response, /Local services are up/)

      // Active-work daemon protection signal still sees the live IsDaemon commands.
      const signals = extractAttemptBackgroundSignals(rec, Date.now(), undefined, sid)
      assert.equal(signals.backgroundTools.length, 2, 'active-work daemon protection remains intact')
    } finally {
      pool?.dispose()
      rmSync(env.root, { recursive: true, force: true })
    }
  })

  test('Bug #1b: mixed turn holds ONLY for non-daemon task-974 while ignoring running daemon task-913 & task-914', async () => {
    const env = setupEnv('agy-fp-1b-')
    const sid = 'conv-mixed-daemon-and-task'
    const brainDir = env.makeBrainDir(sid)
    const transcriptPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
    let pool: AcpSessionPool | null = null
    try {
      const ctrl = makeMockController(sid, async (opts) => {
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-mongo',
          title: 'run_command',
          rawInput: { CommandLine: 'mongod --port 27019', IsDaemon: true },
          status: 'in_progress',
        })
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-vite',
          title: 'run_command',
          rawInput: { CommandLine: 'vite --port 53100', IsDaemon: true },
          status: 'in_progress',
        })
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-pytest',
          title: 'run_command',
          rawInput: { CommandLine: './dev.sh run pytest -q' },
          status: 'in_progress',
        })
        writeFileSync(
          transcriptPath,
          [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [
                { name: 'run_command', args: { CommandLine: '"mongod --port 27019"', IsDaemon: 'true' } },
                { name: 'run_command', args: { CommandLine: '"vite --port 53100"', IsDaemon: 'true' } },
              ],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              content: `Created At: 2026-12-07T15:28:30+08:00\nTool is running as a background task with task id: ${sid}/task-913\nTask Description: mongod --port 27019\nTask logs are available at: file:///tmp/task-913.log`,
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              content: `Created At: 2026-12-07T15:28:30+08:00\nTool is running as a background task with task id: ${sid}/task-914\nTask Description: vite --port 53100\nTask logs are available at: file:///tmp/task-914.log`,
            }),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [{ name: 'run_command', args: { CommandLine: '"./dev.sh run pytest -q"' } }],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              content: `Created At: 2026-12-07T15:32:16+08:00\nTool is running as a background task with task id: ${sid}/task-974\nTask Description: ./dev.sh run pytest -q\nTask logs are available at: file:///tmp/task-974.log`,
            }),
          ].join('\n') + '\n',
        )
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started final pytest.' } })

        setTimeout(() => {
          writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-974.log'), '37 passed\nCommand exited with code 0\n')
          ctrl.pushAutonomous({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Pytest passed (37/37).' } })
          ctrl.pushAutonomous({ sessionUpdate: 'usage_update', contextUsed: 1400 })
        }, 30)
        return { stopReason: 'end_turn' }
      })
      pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
      const rec = await runAcpAttempt(
        pool,
        makeAttemptDeps(env.store, new RunRegistry()),
        makeAttemptInput(env.root, env.account, 'sess-1b'),
        dummySlot,
      )
      assert.ok(rec)
      const events = await waitSettled(rec)
      assert.equal(ctrl.promptTexts.length, 1)
      const holdEv = events.find((e): e is Extract<AgyEvent, { kind: 'step' }> => e.kind === 'step' && e.stepKey === 'acp-async-hold-1')
      assert.ok(holdEv, 'holds for non-daemon task-974')
      assert.match(holdEv.text, /task-974/)
      assert.doesNotMatch(holdEv.text, /task-913|task-914/, 'daemon tasks must NOT appear in hold pending notice')
      const res = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
      assert.ok(res && res.ok)
      assert.match(res.response, /Pytest passed/)
    } finally {
      pool?.dispose()
      rmSync(env.root, { recursive: true, force: true })
    }
  })

  test('Bug #1c: recurring CronExpression schedule emitting GENERIC RUNNING in transcript.jsonl does not hold', async () => {
    const env = setupEnv('agy-fp-1c-')
    const sid = 'conv-cron-transcript'
    const brainDir = env.makeBrainDir(sid)
    const transcriptPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
    let pool: AcpSessionPool | null = null
    try {
      const ctrl = makeMockController(sid, async (opts) => {
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-cron',
          title: 'schedule',
          rawInput: { CronExpression: '*/5 * * * *', Prompt: 'poll queue status' },
          status: 'in_progress',
        })
        opts.onUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-cron',
          title: 'schedule',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'Scheduled recurring cron' } }],
        })
        writeFileSync(
          transcriptPath,
          [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [
                { name: 'schedule', args: { CronExpression: '"*/5 * * * *"', Prompt: '"poll queue status"' } },
              ],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              content: `Created At: 2026-12-07T15:30:00+08:00\nTool is running as a background task with task id: ${sid}/task-555\nTask Description: poll queue status`,
            }),
          ].join('\n') + '\n',
        )
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Cron armed.' } })
        return { stopReason: 'end_turn' }
      })
      pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
      const rec = await runAcpAttempt(
        pool,
        makeAttemptDeps(env.store, new RunRegistry()),
        makeAttemptInput(env.root, env.account, 'sess-1c'),
        dummySlot,
      )
      assert.ok(rec)
      const events = await waitSettled(rec)
      assert.equal(events.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'), false)
    } finally {
      pool?.dispose()
      rmSync(env.root, { recursive: true, force: true })
    }
  })

  test('Bug #2: completed run_command logs, truncated output, read_file source, and foreign sid handoffs never hold or schedule wakeups', async () => {
    const env = setupEnv('agy-fp-2-')
    const sid = 'conv-my-session'
    const foreignSid = 'conv-other-session'
    env.makeBrainDir(sid)
    let pool: AcpSessionPool | null = null
    try {
      const ctrl = makeMockController(sid, async (opts) => {
        // 1. Completed run_command printing another session's handoff log text.
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-log',
          title: 'run_command',
          rawInput: { CommandLine: 'python3 inspect_logs.py' },
          status: 'in_progress',
        })
        opts.onUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-log',
          title: 'run_command',
          status: 'completed',
          content: [{
            type: 'content',
            content: {
              type: 'text',
              text: `Command exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: ${foreignSid}/task-913`,
            },
          }],
        })
        // 2. Truncated completed run_command output containing the phrase + task-913.
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-trunc',
          title: 'run_command',
          rawInput: { CommandLine: 'python3 dump.py' },
          status: 'in_progress',
        })
        opts.onUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-trunc',
          title: 'run_command',
          status: 'completed',
          content: [{
            type: 'content',
            content: {
              type: 'text',
              text: `The tool's output was truncated due to being too long.\nTool is running as a background task with task id: ${sid}/task-913`,
            },
          }],
        })
        // 3. read_file whose output literally starts with same-sid handoff string.
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-read',
          title: 'read_file',
          rawInput: { Path: '/tmp/fake.txt' },
          status: 'in_progress',
        })
        opts.onUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-read',
          title: 'read_file',
          status: 'completed',
          content: [{
            type: 'content',
            content: {
              type: 'text',
              text: `Tool is running as a background task with task id: ${sid}/task-913`,
            },
          }],
        })
        // 4. run_command whose line 1 literally starts with foreign-sid handoff.
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-foreign',
          title: 'run_command',
          rawInput: { CommandLine: 'cat foreign.txt' },
          status: 'in_progress',
        })
        opts.onUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-foreign',
          title: 'run_command',
          status: 'completed',
          content: [{
            type: 'content',
            content: {
              type: 'text',
              text: `Tool is running as a background task with task id: ${foreignSid}/task-913`,
            },
          }],
        })
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Diagnosis complete.' } })
        return { stopReason: 'end_turn' }
      })
      pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
      const rec = await runAcpAttempt(
        pool,
        makeAttemptDeps(env.store, new RunRegistry()),
        makeAttemptInput(env.root, env.account, 'sess-2'),
        dummySlot,
      )
      assert.ok(rec)
      const events = await waitSettled(rec)
      assert.equal(ctrl.promptTexts.length, 1)
      assert.equal(events.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'), false, 'false positives must not trigger hold')
      const res = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
      assert.ok(res && res.ok)
      assert.match(res.response, /Diagnosis complete/)

      const signals = extractAttemptBackgroundSignals(rec, Date.now(), undefined, sid)
      assert.deepEqual(signals.backgroundTools, [], 'false positives must produce 0 backgroundTools')
    } finally {
      pool?.dispose()
      rmSync(env.root, { recursive: true, force: true })
    }
  })

  test('human next-step steer arriving mid-hold yields immediately without calling cancelSession', async () => {
    const env = setupEnv('agy-hold-steer-mid-')
    const sid = 'conv-steer-mid'
    const brainDir = env.makeBrainDir(sid)
    let pool: AcpSessionPool | null = null
    try {
      let fireSteer: (() => void) | null = null
      let steerQueued = false
      const ctrl = makeMockController(sid, async (opts) => {
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-long',
          title: 'run_command',
          rawInput: { CommandLine: 'python3 long_job.py' },
          status: 'in_progress',
        })
        writeFileSync(
          join(brainDir, '.system_generated', 'logs', 'transcript.jsonl'),
          [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [{ name: 'run_command', args: { CommandLine: '"python3 long_job.py"' } }],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              content: `Tool is running as a background task with task id: ${sid}/task-888\nTask Description: python3 long_job.py`,
            }),
          ].join('\n') + '\n',
        )
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting on long_job.py.' } })
        setTimeout(() => {
          steerQueued = true
          fireSteer?.()
        }, 25)
        return { stopReason: 'end_turn' }
      })
      pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
      const deps: AttemptDeps = {
        ...makeAttemptDeps(env.store, new RunRegistry()),
        acpHoldTiming: { pollMs: 5_000, nativeWakeGraceMs: 5_000, autonomousDrainMs: 25, autonomousTextQuietMs: 65, maxContinuations: 4 },
        hasPendingHumanSteer: () => steerQueued,
        subscribeHumanSteer: (_sessionKey, cb) => {
          fireSteer = cb
          return () => { fireSteer = null }
        },
      }
      const started = Date.now()
      const rec = await runAcpAttempt(pool, deps, makeAttemptInput(env.root, env.account, 'sess-steer-mid'), dummySlot)
      assert.ok(rec)
      const events = await waitSettled(rec)
      const elapsed = Date.now() - started
      assert.ok(elapsed < 2_500, `expected immediate steer yield instead of waiting 5s poll; took ${elapsed}ms`)
      assert.equal(ctrl.cancelCount, 0, 'yielding for human steer must NEVER cancel active ACP background tasks')
      assert.equal(ctrl.promptTexts.length, 1)
      const res = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
      assert.ok(res && res.ok)
    } finally {
      pool?.dispose()
      rmSync(env.root, { recursive: true, force: true })
    }
  })

  test('pre-existing human next-step steer skips async hold without hold notice or cancelSession', async () => {
    const env = setupEnv('agy-hold-steer-pre-')
    const sid = 'conv-steer-pre'
    const brainDir = env.makeBrainDir(sid)
    let pool: AcpSessionPool | null = null
    try {
      const ctrl = makeMockController(sid, async (opts) => {
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-long',
          title: 'run_command',
          rawInput: { CommandLine: 'sleep 30' },
          status: 'in_progress',
        })
        writeFileSync(
          join(brainDir, '.system_generated', 'logs', 'transcript.jsonl'),
          JSON.stringify({
            type: 'GENERIC',
            status: 'RUNNING',
            content: `Tool is running as a background task with task id: ${sid}/task-889\nTask Description: sleep 30`,
          }) + '\n',
        )
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started sleep.' } })
        return { stopReason: 'end_turn' }
      })
      pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
      const deps: AttemptDeps = {
        ...makeAttemptDeps(env.store, new RunRegistry()),
        hasPendingHumanSteer: () => true,
      }
      const rec = await runAcpAttempt(pool, deps, makeAttemptInput(env.root, env.account, 'sess-steer-pre'), dummySlot)
      assert.ok(rec)
      const events = await waitSettled(rec)
      assert.equal(events.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'), false, 'must skip hold notice when human steer is already queued')
      assert.equal(ctrl.cancelCount, 0)
    } finally {
      pool?.dispose()
      rmSync(env.root, { recursive: true, force: true })
    }
  })

  test('hasPendingHumanNextStep and subscribeHumanNextStep filter notices and foreign sessions', () => {
    const emitter = new EventEmitter()
    const nextStepMessages: unknown[] = []
    const fakeCtx = {
      get: (k: string) => (k === 'agents' ? { get: (id: unknown) => (id === 'sess-1' ? { inbox: { nextStep: nextStepMessages } } : undefined) } : undefined),
      on: (_ev: string, fn: (subject: unknown, event: unknown) => void) => {
        emitter.on('session/event', fn)
        return () => { emitter.off('session/event', fn) }
      },
    } as unknown as Context

    assert.equal(hasPendingHumanNextStep(fakeCtx, 'sess-1'), false)
    nextStepMessages.push({ source: agyLinkNoticeSource('wake') })
    assert.equal(hasPendingHumanNextStep(fakeCtx, 'sess-1'), false, 'plugin wakeup notices are not human steers')
    nextStepMessages.push({ source: { kind: 'user' } })
    assert.equal(hasPendingHumanNextStep(fakeCtx, 'sess-1'), true)
    assert.equal(hasPendingHumanNextStep(fakeCtx, 'sess-other'), false)

    let hits = 0
    const unsub = subscribeHumanNextStep(fakeCtx, 'sess-1', () => { hits += 1 })
    emitter.emit('session/event', { id: 'sess-other' }, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [{ source: { kind: 'user' } }] } })
    emitter.emit('session/event', { id: 'sess-1' }, { type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ source: { kind: 'user' } }] } })
    emitter.emit('session/event', { id: 'sess-1' }, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [{ source: agyLinkNoticeSource('wake') }] } })
    assert.equal(hits, 0)

    emitter.emit('session/event', { id: 'sess-1' }, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [{ source: { kind: 'user' } }] } })
    assert.equal(hits, 1)
    unsub()
    emitter.emit('session/event', { id: 'sess-1' }, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [{ source: { kind: 'user' } }] } })
    assert.equal(hits, 1)
  })
})

describe('ACP async-hold schedule timer regression suite', () => {
  test('unit: parseTimerDurationMs, parseScheduleTaskDescription, and matchesTimerCondition boundary cases', () => {
    assert.equal(parseTimerDurationMs('1m 10s'), 70_000)
    assert.equal(parseTimerDurationMs('2m'), 120_000)
    assert.equal(parseTimerDurationMs('1m 35s'), 95_000)
    assert.equal(parseTimerDurationMs('45s'), 45_000)
    assert.equal(parseTimerDurationMs('1h 5m 10s'), 3_910_000)
    assert.equal(parseTimerDurationMs('500ms'), 500)
    assert.equal(parseTimerDurationMs('1d 2h'), 93_600_000)
    assert.equal(parseTimerDurationMs(''), null)
    assert.equal(parseTimerDurationMs('0s'), null)
    assert.equal(parseTimerDurationMs('1m foo'), null)
    assert.equal(parseTimerDurationMs('-5s'), null)

    assert.deepEqual(parseScheduleTaskDescription('Timer: 1m 10s, Prompt: Check task-322'), {
      kind: 'timer',
      durationMs: 70_000,
      prompt: 'Check task-322',
    })
    assert.deepEqual(parseScheduleTaskDescription('Timer: 2m'), {
      kind: 'timer',
      durationMs: 120_000,
      prompt: '',
    })
    assert.equal(parseScheduleTaskDescription('Timer: unknown, Prompt: Check'), null)
    assert.deepEqual(parseScheduleTaskDescription('Cron: */5 * * * *, Prompt: poll queue'), {
      kind: 'cron',
      prompt: 'poll queue',
    })
    assert.equal(parseScheduleTaskDescription('npm run build'), null)

    assert.equal(matchesTimerCondition('conv-1/task-322', 'conv-1/task-322'), true)
    assert.equal(matchesTimerCondition('conv-1/task-322', 'task-322'), true)
    assert.equal(matchesTimerCondition('task-322', 'conv-1/task-322'), true)
    assert.equal(matchesTimerCondition('any', 'task-1'), true)
    assert.equal(matchesTimerCondition('conv-1/task-322', 'task-22'), false)
    assert.equal(matchesTimerCondition('conv-1/task-322', 'task-32'), false)
    assert.equal(matchesTimerCondition('conv-1/task-322', 'conv-other/task-322'), false)
    assert.equal(matchesTimerCondition('conv-1/task-322', ''), false)
    assert.equal(matchesTimerCondition('conv-1/task-322', undefined), false)
    assert.equal(matchesTimerCondition('never', 'task-322'), false)
  })

  test('session-02767ab7 regression: cancelled/fired schedules with 0-byte logs never hold after end_turn (backgroundWakeup=false)', async () => {
    const env = setupEnv('agy-02767ab7-')
    const sid = '48b48c31-bdae-4bbe-9f9e-e106a9f23866'
    const brainDir = env.makeBrainDir(sid)
    const transcriptPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
    let pool: AcpSessionPool | null = null
    try {
      const baseMs = Date.now() - 20_000
      const iso = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString()
      let resolvedInTurn: { schedules?: ReadonlySet<string>; tasks?: ReadonlySet<string> } | undefined
      const ctrl = makeMockController(sid, async (opts) => {
        for (const [id, dur, cond, prompt] of [
          ['tc-550', 70, `${sid}/task-322`, 'task-322 audio generation finished'],
          ['tc-559', 120, `${sid}/task-557`, 'Check task-557 to verify hero_steam_train'],
          ['tc-590', 95, `${sid}/task-587`, 'Check task-587 Go/No-Go result'],
        ] as const) {
          opts.onUpdate({
            sessionUpdate: 'tool_call',
            toolCallId: id,
            title: 'schedule',
            rawInput: { DurationSeconds: dur, TimerCondition: cond, Prompt: prompt },
            status: 'in_progress',
          })
          opts.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: id, title: 'schedule', status: 'completed' })
        }
        writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-550.log'), '')
        writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-590.log'), '')
        writeFileSync(
          transcriptPath,
          [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: iso(0),
              tool_calls: [{ name: 'schedule', args: { DurationSeconds: '70', Prompt: '"task-322 audio generation finished"', TimerCondition: `"${sid}/task-322"` } }],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              created_at: iso(1_000),
              content: `Created At: ${iso(1_000)}\nTool is running as a background task with task id: ${sid}/task-550\nTask Description: Timer: 1m 10s, Prompt: task-322 audio generation finished\nTask logs are available at: file:///tmp/task-550.log`,
            }),
            JSON.stringify({
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              created_at: iso(4_000),
              content: `<SYSTEM_MESSAGE>\n[Message] sender=${sid}/task-322 content=Task id "${sid}/task-322" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
            }),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: iso(5_000),
              tool_calls: [{ name: 'schedule', args: { DurationSeconds: '120', Prompt: '"Check task-557 to verify hero_steam_train"', TimerCondition: `"${sid}/task-557"` } }],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              created_at: iso(6_000),
              content: `Created At: ${iso(6_000)}\nTool is running as a background task with task id: ${sid}/task-559\nTask Description: Timer: 2m, Prompt: Check task-557 to verify hero_steam_train`,
            }),
            JSON.stringify({
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              created_at: iso(9_000),
              content: `<SYSTEM_MESSAGE>\n[Message] sender=${sid}/task-559 content=Check task-557 to verify hero_steam_train\n</SYSTEM_MESSAGE>`,
            }),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: iso(10_000),
              tool_calls: [{ name: 'schedule', args: { DurationSeconds: '95', Prompt: '"Check task-587 Go/No-Go result"', TimerCondition: `"${sid}/task-587"` } }],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              created_at: iso(11_000),
              content: `Created At: ${iso(11_000)}\nTool is running as a background task with task id: ${sid}/task-590\nTask Description: Timer: 1m 35s, Prompt: Check task-587 Go/No-Go result\nTask logs are available at: file:///tmp/task-590.log`,
            }),
            JSON.stringify({
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              created_at: iso(14_000),
              content: `<SYSTEM_MESSAGE>\n[Message] sender=${sid}/task-587 content=Task id "${sid}/task-587" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
            }),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: iso(18_000),
              content: 'Milestone 1 complete.',
            }),
          ].join('\n') + '\n',
        )
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Milestone 1 complete.' } })
        return { stopReason: 'end_turn' }
      })
      pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
      const deps = makeAttemptDeps(env.store, new RunRegistry(), {
        backgroundObserver: {
          onAttemptSettled: (info) => { resolvedInTurn = info.resolvedInTurn },
        },
      })
      const started = Date.now()
      const rec = await runAcpAttempt(
        pool,
        deps,
        makeAttemptInput(env.root, env.account, 'sess-02767ab7', { backgroundWakeup: false }),
        dummySlot,
      )
      assert.ok(rec)
      const events = await waitSettled(rec)
      assert.ok(Date.now() - started < 2_500, 'must settle immediately with no hold')
      assert.equal(ctrl.promptTexts.length, 1)
      assert.equal(events.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'), false)
      const res = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
      assert.ok(res && res.ok)
      assert.match(res.response, /Milestone 1 complete/)
      assert.ok(resolvedInTurn?.schedules?.has('tc-550'))
      assert.ok(resolvedInTurn?.schedules?.has('tc-559'))
      assert.ok(resolvedInTurn?.schedules?.has('tc-590'))
    } finally {
      pool?.dispose()
      rmSync(env.root, { recursive: true, force: true })
    }
  })

  test('active hold + bare task-322.log exit cancels TimerCondition schedule and settles immediately (backgroundWakeup=false)', async () => {
    const env = setupEnv('agy-hold-bare-log-')
    const sid = 'conv-hold-bare-log'
    const brainDir = env.makeBrainDir(sid)
    const transcriptPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
    let pool: AcpSessionPool | null = null
    try {
      const baseMs = Date.now() - 10_000
      const iso = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString()
      const ctrl = makeMockController(sid, async (opts) => {
        opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-cmd', title: 'run_command', rawInput: { CommandLine: 'python render.py' }, status: 'in_progress' })
        opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-sched', title: 'schedule', rawInput: { DurationSeconds: 300, TimerCondition: `${sid}/task-322`, Prompt: 'Wait for task-322' }, status: 'in_progress' })
        opts.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-sched', title: 'schedule', status: 'completed' })
        writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-550.log'), '')
        writeFileSync(
          transcriptPath,
          [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: iso(0),
              tool_calls: [
                { name: 'run_command', args: { CommandLine: '"python render.py"' } },
                { name: 'schedule', args: { DurationSeconds: '300', Prompt: '"Wait for task-322"', TimerCondition: `"${sid}/task-322"` } },
              ],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              created_at: iso(1_000),
              content: `Created At: ${iso(1_000)}\nTool is running as a background task with task id: ${sid}/task-322\nTask Description: python render.py`,
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              created_at: iso(2_000),
              content: `Created At: ${iso(2_000)}\nTool is running as a background task with task id: ${sid}/task-550\nTask Description: Timer: 5m, Prompt: Wait for task-322`,
            }),
          ].join('\n') + '\n',
        )
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting on render...' } })
        setTimeout(() => {
          writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-322.log'), 'Done\nCommand exited with code 0\n')
          ctrl.pushAutonomous({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'task-322 finished cleanly.' } })
          ctrl.pushAutonomous({ sessionUpdate: 'usage_update', contextUsed: 1500 })
        }, 35)
        return { stopReason: 'end_turn' }
      })
      pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
      const started = Date.now()
      const rec = await runAcpAttempt(
        pool,
        makeAttemptDeps(env.store, new RunRegistry()),
        makeAttemptInput(env.root, env.account, 'sess-bare-log', { backgroundWakeup: false }),
        dummySlot,
      )
      assert.ok(rec)
      const events = await waitSettled(rec)
      assert.ok(Date.now() - started < 3_000, 'must settle promptly once task-322 exits and cancels schedule')
      assert.equal(ctrl.promptTexts.length, 1)
      const holdEv = events.find((e): e is Extract<AgyEvent, { kind: 'step' }> => e.kind === 'step' && e.stepKey === 'acp-async-hold-1')
      assert.ok(holdEv)
      assert.match(holdEv.text, /task-322/)
      assert.doesNotMatch(holdEv.text, /task-550/, 'schedule token must not appear as an unbounded pendingTask')
      const res = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
      assert.ok(res && res.ok)
      assert.match(res.response, /task-322 finished cleanly/)
    } finally {
      pool?.dispose()
      rmSync(env.root, { recursive: true, force: true })
    }
  })

  test('already-expired transcript schedule (TimerCondition=never, 0-byte log, past created_at) settles with no hold', async () => {
    const env = setupEnv('agy-expired-sched-')
    const sid = 'conv-expired-sched'
    const brainDir = env.makeBrainDir(sid)
    const transcriptPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
    let pool: AcpSessionPool | null = null
    try {
      const pastIso = new Date(Date.now() - 120_000).toISOString()
      const ctrl = makeMockController(sid, async (opts) => {
        writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-601.log'), '')
        writeFileSync(
          transcriptPath,
          [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: pastIso,
              tool_calls: [{ name: 'schedule', args: { DurationSeconds: '10', Prompt: '"Poll once"', TimerCondition: '"never"' } }],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              created_at: pastIso,
              content: `Created At: ${pastIso}\nTool is running as a background task with task id: ${sid}/task-601\nTask Description: Timer: 10s, Prompt: Poll once\nTask logs are available at: file:///tmp/task-601.log`,
            }),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: new Date().toISOString(),
              content: 'Poll check done.',
            }),
          ].join('\n') + '\n',
        )
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Poll check done.' } })
        return { stopReason: 'end_turn' }
      })
      pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
      const rec = await runAcpAttempt(
        pool,
        makeAttemptDeps(env.store, new RunRegistry()),
        makeAttemptInput(env.root, env.account, 'sess-expired', { backgroundWakeup: false }),
        dummySlot,
      )
      assert.ok(rec)
      const events = await waitSettled(rec)
      assert.equal(ctrl.promptTexts.length, 1, 'already-expired pre-hold schedule must not trigger fallback continuation')
      assert.equal(events.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'), false)
      const res = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
      assert.ok(res && res.ok)
    } finally {
      pool?.dispose()
      rmSync(env.root, { recursive: true, force: true })
    }
  })

  test('mixed planner step (run_command + recurring Cron schedule) settles cleanly once run_command exits', async () => {
    const env = setupEnv('agy-mixed-cron-')
    const sid = 'conv-mixed-cron'
    const brainDir = env.makeBrainDir(sid)
    const transcriptPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
    let pool: AcpSessionPool | null = null
    try {
      const ctrl = makeMockController(sid, async (opts) => {
        opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-build', title: 'run_command', rawInput: { CommandLine: 'npm run build' }, status: 'in_progress' })
        opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-cron', title: 'schedule', rawInput: { CronExpression: '*/5 * * * *', Prompt: 'poll queue' }, status: 'completed' })
        writeFileSync(
          transcriptPath,
          [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [
                { name: 'run_command', args: { CommandLine: '"npm run build"' } },
                { name: 'schedule', args: { CronExpression: '"*/5 * * * *"', Prompt: '"poll queue"' } },
              ],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              content: `Tool is running as a background task with task id: ${sid}/task-701\nTask Description: npm run build`,
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              content: `Tool is running as a background task with task id: ${sid}/task-702\nTask Description: Cron: */5 * * * *, Prompt: poll queue`,
            }),
          ].join('\n') + '\n',
        )
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Build running and cron armed.' } })
        setTimeout(() => {
          writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-701.log'), 'Command exited with code 0\n')
          ctrl.pushAutonomous({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Build finished cleanly.' } })
          ctrl.pushAutonomous({ sessionUpdate: 'usage_update', contextUsed: 1200 })
        }, 30)
        return { stopReason: 'end_turn' }
      })
      pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
      const rec = await runAcpAttempt(
        pool,
        makeAttemptDeps(env.store, new RunRegistry()),
        makeAttemptInput(env.root, env.account, 'sess-mixed-cron', { backgroundWakeup: false }),
        dummySlot,
      )
      assert.ok(rec)
      const events = await waitSettled(rec)
      const holdEv = events.find((e): e is Extract<AgyEvent, { kind: 'step' }> => e.kind === 'step' && e.stepKey === 'acp-async-hold-1')
      assert.ok(holdEv)
      assert.match(holdEv.text, /task-701/)
      assert.doesNotMatch(holdEv.text, /task-702/, 'Cron task in mixed step must be classified as daemon')
      const res = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
      assert.ok(res && res.ok)
      assert.match(res.response, /Build finished cleanly/)
    } finally {
      pool?.dispose()
      rmSync(env.root, { recursive: true, force: true })
    }
  })

  test('manage_task(kill) on an unlinked ACP schedule cleans up when transcript links the token', async () => {
    const env = setupEnv('agy-kill-unlinked-')
    const sid = 'conv-kill-unlinked-sched'
    const brainDir = env.makeBrainDir(sid)
    const transcriptPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
    let pool: AcpSessionPool | null = null
    try {
      let resolvedInTurn: { schedules?: ReadonlySet<string>; tasks?: ReadonlySet<string> } | undefined
      const ctrl = makeMockController(sid, async (opts) => {
        opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-sched-kill', title: 'schedule', rawInput: { DurationSeconds: 180, Prompt: 'Check slow render' }, status: 'in_progress' })
        opts.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-sched-kill', title: 'schedule', status: 'completed' })
        opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-kill', title: 'manage_task', rawInput: { Action: 'kill', TaskId: `${sid}/task-801` }, status: 'in_progress' })
        opts.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-kill', title: 'manage_task', status: 'completed' })
        writeFileSync(
          transcriptPath,
          [
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [{ name: 'schedule', args: { DurationSeconds: '180', Prompt: '"Check slow render"' } }],
            }),
            JSON.stringify({
              type: 'GENERIC',
              status: 'RUNNING',
              content: `Tool is running as a background task with task id: ${sid}/task-801\nTask Description: Timer: 3m, Prompt: Check slow render`,
            }),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [{ name: 'manage_task', args: { Action: '"kill"', TaskId: `"${sid}/task-801"` } }],
            }),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              content: 'Cancelled schedule task-801.',
            }),
          ].join('\n') + '\n',
        )
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Cancelled schedule task-801.' } })
        return { stopReason: 'end_turn' }
      })
      pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
      const deps = makeAttemptDeps(env.store, new RunRegistry(), {
        backgroundObserver: {
          onAttemptSettled: (info) => { resolvedInTurn = info.resolvedInTurn },
        },
      })
      const rec = await runAcpAttempt(
        pool,
        deps,
        makeAttemptInput(env.root, env.account, 'sess-kill-unlinked', { backgroundWakeup: false }),
        dummySlot,
      )
      assert.ok(rec)
      const events = await waitSettled(rec)
      assert.equal(ctrl.promptTexts.length, 1)
      assert.equal(events.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'), false)
      assert.ok(resolvedInTurn?.schedules?.has('tc-sched-kill'))
      assert.ok(resolvedInTurn?.tasks?.has('task-801'))
    } finally {
      pool?.dispose()
      rmSync(env.root, { recursive: true, force: true })
    }
  })
})
