import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AcpAsyncHoldTiming } from '../../../src/common/background-types.ts'
import type { ManagedAccount } from '../../../src/common/pool-types.ts'
import { defaultConfig, type AgyEvent } from '../../../src/common/types.ts'
import type { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import { runAcpAttempt } from '../../../src/features/acp/run-attempt.ts'
import type { AcpPromptOptions } from '../../../src/features/acp/turn.ts'
import { extractAttemptBackgroundSignals } from '../../../src/features/background/schedule-parse.ts'
import { BackgroundWakeWatcher } from '../../../src/features/background/watcher.ts'
import type { RunRecording } from '../../../src/host/recording.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'

const FAST_TIMING: AcpAsyncHoldTiming = {
  pollMs: 12,
  nativeWakeGraceMs: 80,
  autonomousDrainMs: 25,
  autonomousTextQuietMs: 65,
  maxContinuations: 6,
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function setupEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const isoDir = join(root, 'iso')
  const store = new SessionStore(join(root, 'sessions.json'))
  const account: ManagedAccount = {
    id: 'acc_hold',
    alias: 'hold-test',
    email: 'hold@example.com',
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

interface MockHoldController {
  createProcess: () => AcpProcess
  pushAutonomous: (update: Record<string, unknown>) => void
  promptTexts: string[]
  cancelCount: number
  setAlive: (alive: boolean) => void
}

function makeMockController(
  sid: string,
  onPrompt: (opts: AcpPromptOptions, index: number) => Promise<Record<string, unknown>>,
): MockHoldController {
  let alive = true
  let cancelCount = 0
  let promptIdx = 0
  const promptTexts: string[] = []
  const subscribers = new Map<string, Set<(u: Record<string, unknown>) => void>>()
  return {
    promptTexts,
    get cancelCount() { return cancelCount },
    setAlive: (v: boolean) => { alive = v },
    pushAutonomous: (update: Record<string, unknown>) => {
      const set = subscribers.get(sid)
      if (!set) return
      for (const fn of [...set]) fn(update)
    },
    createProcess: () => ({
      pid: 9100,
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
        const idx = promptIdx++
        return await onPrompt(opts, idx)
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
  timing: AcpAsyncHoldTiming = FAST_TIMING,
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
    acpHoldTiming: timing,
  }
}

function makeAttemptInput(
  workspaceRoot: string,
  account: ManagedAccount,
  sessionKey: string,
  overrides: Partial<AttemptInput> = {},
): AttemptInput {
  return {
    cfg: { ...defaultConfig(), transport: 'acp', permissionMode: 'skip', backgroundWakeup: true, nativeSubagents: true },
    bin: 'agy',
    permissionMode: 'skip',
    sessionKey,
    sessionAccountKey: `${sessionKey}:${account.id}`,
    isAux: false,
    account,
    prompt: 'run async task',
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
    ...overrides,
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

test('#290 Scenario 1: holds run_command task-647 turn and consumes native post-prompt updates in the same turn', async () => {
  const env = setupEnv('agy-290-s1-')
  const sid = 'conv-s1-task647'
  const brainDir = env.makeBrainDir(sid)
  let pool: AcpSessionPool | null = null
  try {
    const ctrl = makeMockController(sid, async (opts) => {
      opts.onUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-run-1',
        title: 'run_command',
        rawInput: { CommandLine: 'npm run slow-job', WaitMsBeforeAsync: 5000 },
        status: 'in_progress',
      })
      opts.onUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-run-1',
        title: 'run_command',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: `Command running as a background task with task id: ${sid}/task-647` } }],
      })
      opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting for task-647 to finish...' } })
      setTimeout(() => {
        writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-647.log'), 'Command exited with code 0\n42\n')
        ctrl.pushAutonomous({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking task-647 outcome.' } })
        ctrl.pushAutonomous({ sessionUpdate: 'tool_call', toolCallId: 'tc-check', title: 'manage_task', rawInput: { Action: 'status', TaskId: 'task-647' }, status: 'in_progress' })
        ctrl.pushAutonomous({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-check', title: 'manage_task', status: 'completed' })
        ctrl.pushAutonomous({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'task-647 completed with output: 42' } })
        ctrl.pushAutonomous({ sessionUpdate: 'usage_update', contextUsed: 1200 })
      }, 30)
      return { stopReason: 'end_turn' }
    })
    let capturedProc: AcpProcess | null = null
    pool = new AcpSessionPool({
      bin: () => 'agy',
      cfg: () => defaultConfig(),
      createProcess: () => {
        capturedProc = ctrl.createProcess()
        return capturedProc
      },
    })
    const runs = new RunRegistry()
    const rec = await runAcpAttempt(
      pool,
      makeAttemptDeps(env.store, runs, { ...FAST_TIMING, nativeWakeGraceMs: 400 }),
      makeAttemptInput(env.root, env.account, 'sess-s1'),
      dummySlot,
    )
    assert.ok(rec)
    const events = await waitSettled(rec)
    assert.equal(ctrl.promptTexts.length, 1, 'native autonomous stream avoids fallback prompt')
    assert.ok(capturedProc, 'process was created')
    assert.equal(pool.isSessionProtected(sid), false, 'hold retain pin is released after settlement')
    const holdStep = events.find((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1')
    assert.ok(holdStep, 'emits async-hold subagent notice in transcript')
    const resultEv = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
    assert.ok(resultEv && resultEv.ok)
    assert.match(resultEv.response, /Waiting for task-647/)
    assert.match(resultEv.response, /task-647 completed with output: 42/)
  } finally {
    pool?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('#290 Scenario 2: keeps holding across chained background tasks (task-741 -> task-758)', async () => {
  const env = setupEnv('agy-290-s2-')
  const sid = 'conv-s2-chain'
  const brainDir = env.makeBrainDir(sid)
  let pool: AcpSessionPool | null = null
  try {
    const ctrl = makeMockController(sid, async (opts) => {
      opts.onUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-741',
        title: 'run_command',
        rawInput: { CommandLine: 'step1' },
        status: 'in_progress',
      })
      opts.onUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-741',
        title: 'run_command',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: `Command running as a background task with task id: ${sid}/task-741` } }],
      })
      opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started task-741.' } })

      setTimeout(() => {
        writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-741.log'), 'Command exited with code 0\n')
        ctrl.pushAutonomous({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-758',
          title: 'run_command',
          rawInput: { CommandLine: 'step2' },
          status: 'in_progress',
        })
        ctrl.pushAutonomous({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-758',
          title: 'run_command',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: `Command running as a background task with task id: ${sid}/task-758` } }],
        })
        ctrl.pushAutonomous({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'task-741 done; launching task-758.' } })
        ctrl.pushAutonomous({ sessionUpdate: 'usage_update', contextUsed: 1500 })

        setTimeout(() => {
          writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-758.log'), 'Command exited with code 0\n')
          ctrl.pushAutonomous({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All chained tasks 741 and 758 succeeded.' } })
          ctrl.pushAutonomous({ sessionUpdate: 'usage_update', contextUsed: 1800 })
        }, 55)
      }, 30)

      return { stopReason: 'end_turn' }
    })
    pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
    const rec = await runAcpAttempt(
      pool,
      makeAttemptDeps(env.store, new RunRegistry(), { ...FAST_TIMING, nativeWakeGraceMs: 400 }),
      makeAttemptInput(env.root, env.account, 'sess-s2'),
      dummySlot,
    )
    assert.ok(rec)
    const events = await waitSettled(rec)
    assert.equal(ctrl.promptTexts.length, 1)
    const resultEv = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
    assert.ok(resultEv && resultEv.ok)
    assert.match(resultEv.response, /launching task-758/)
    assert.match(resultEv.response, /All chained tasks 741 and 758 succeeded/)
  } finally {
    pool?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('#290 Scenario 3: holds through thought->tool->slow-tool gap exceeding autonomousTextQuietMs', async () => {
  const env = setupEnv('agy-290-s3-')
  const sid = 'conv-s3-gap'
  const brainDir = env.makeBrainDir(sid)
  let pool: AcpSessionPool | null = null
  try {
    const ctrl = makeMockController(sid, async (opts) => {
      opts.onUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-301',
        title: 'run_command',
        rawInput: { CommandLine: 'long-task' },
        status: 'in_progress',
      })
      opts.onUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-301',
        title: 'run_command',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: `Command running as a background task with task id: ${sid}/task-301` } }],
      })
      opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running task-301.' } })

      setTimeout(() => {
        writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-301.log'), 'Command exited with code 0\n')
        ctrl.pushAutonomous({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reading logs...' } })
        ctrl.pushAutonomous({ sessionUpdate: 'tool_call', toolCallId: 'tc-read', title: 'read_file', status: 'in_progress' })
        // Tool stays open for 130ms (> autonomousTextQuietMs=65ms); loop must wait!
        setTimeout(() => {
          ctrl.pushAutonomous({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-read', title: 'read_file', status: 'completed' })
          ctrl.pushAutonomous({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final summary after tool.' } })
          ctrl.pushAutonomous({ sessionUpdate: 'usage_update', contextUsed: 1900 })
        }, 130)
      }, 25)
      return { stopReason: 'end_turn' }
    })
    pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
    const rec = await runAcpAttempt(
      pool,
      makeAttemptDeps(env.store, new RunRegistry(), { ...FAST_TIMING, nativeWakeGraceMs: 400, autonomousTextQuietMs: 65 }),
      makeAttemptInput(env.root, env.account, 'sess-s3'),
      dummySlot,
    )
    assert.ok(rec)
    const events = await waitSettled(rec)
    const resultEv = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
    assert.ok(resultEv && resultEv.ok)
    assert.match(resultEv.response, /Final summary after tool/)
  } finally {
    pool?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('#290 Scenario 4: baselines stale SUBAGENT_STATE_ALIVE descriptors while holding only newly spawned subagents', async () => {
  const env = setupEnv('agy-290-s4-')
  const sid = 'conv-s4-subagent'
  const brainDir = env.makeBrainDir(sid)
  // Stale prior-turn subagent that agy left permanently in SUBAGENT_STATE_ALIVE.
  writeFileSync(
    join(brainDir, '.system_generated', 'subagents', 'sub-old.json'),
    JSON.stringify({ conversationId: 'sub-old', state: 'SUBAGENT_STATE_ALIVE' }),
  )
  let pool: AcpSessionPool | null = null
  try {
    // Part A: normal turn without spawning subagents must settle immediately despite stale sub-old.json.
    const ctrlA = makeMockController(sid, async (opts) => {
      opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Normal reply.' } })
      return { stopReason: 'end_turn' }
    })
    pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrlA.createProcess })
    const t0 = Date.now()
    const recA = await runAcpAttempt(
      pool,
      makeAttemptDeps(env.store, new RunRegistry(), FAST_TIMING),
      makeAttemptInput(env.root, env.account, 'sess-s4-a'),
      dummySlot,
    )
    assert.ok(recA)
    const evA = await waitSettled(recA)
    assert.equal(evA.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'), false, 'stale subagent descriptor must not hold turn')
    assert.equal(ctrlA.promptTexts.length, 1); assert.ok(Date.now() - t0 < 3000)
    pool.dispose()
    pool = null

    // Part B: turn that spawns sub-new holds until completion message arrives (even while sub-new.json stays ALIVE).
    const ctrlB = makeMockController(sid, async (opts) => {
      opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-sub', title: 'invoke_subagent', rawInput: { Role: 'Researcher' }, status: 'in_progress' })
      opts.onUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-sub',
        title: 'invoke_subagent',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: '{"conversationId":"sub-new-1234"}' } }],
      })
      writeFileSync(
        join(brainDir, '.system_generated', 'subagents', 'sub-new-1234.json'),
        JSON.stringify({ conversationId: 'sub-new-1234', state: 'SUBAGENT_STATE_ALIVE' }),
      )
      opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting for subagent...' } })
      setTimeout(() => {
        writeFileSync(
          join(brainDir, '.system_generated', 'messages', 'm-sub-done.json'),
          JSON.stringify({ id: 'm-sub-done', sender: 'sub-new-1234', content: 'Subagent finished work.' }),
        )
        ctrlB.pushAutonomous({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Subagent reported: all checks green.' } })
        ctrlB.pushAutonomous({ sessionUpdate: 'usage_update', contextUsed: 1600 })
      }, 35)
      return { stopReason: 'end_turn' }
    })
    pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrlB.createProcess })
    const recB = await runAcpAttempt(
      pool,
      makeAttemptDeps(env.store, new RunRegistry(), { ...FAST_TIMING, nativeWakeGraceMs: 400 }),
      makeAttemptInput(env.root, env.account, 'sess-s4-b'),
      dummySlot,
    )
    assert.ok(recB)
    const evB = await waitSettled(recB)
    assert.ok(evB.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'), 'newly spawned subagent holds turn')
    const resB = evB.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
    assert.ok(resB && resB.ok)
    assert.match(resB.response, /Subagent reported: all checks green/)
  } finally {
    pool?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('#290 Scenario 5: holds swarm add + swarm_wait (including tool-only end_turn) and ignores swarm status', async () => {
  const env = setupEnv('agy-290-s5-')
  const sid = 'conv-s5-swarm'
  const brainDir = env.makeBrainDir(sid)
  let pool: AcpSessionPool | null = null
  try {
    // Part A: swarm status is inspect-only and must not hold or register background work.
    const ctrlStatus = makeMockController(sid, async (opts) => {
      opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-sw-st', title: 'swarm', rawInput: { action: 'status' }, status: 'in_progress' })
      opts.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-sw-st', title: 'swarm', status: 'completed' })
      opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'No workers running.' } })
      return { stopReason: 'end_turn' }
    })
    pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrlStatus.createProcess })
    const recStatus = await runAcpAttempt(
      pool,
      makeAttemptDeps(env.store, new RunRegistry(), FAST_TIMING),
      makeAttemptInput(env.root, env.account, 'sess-s5-status'),
      dummySlot,
    )
    assert.ok(recStatus)
    const evStatus = await waitSettled(recStatus)
    assert.equal(evStatus.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'), false)
    assert.equal(extractAttemptBackgroundSignals(recStatus).backgroundTools.length, 0)
    pool.dispose()
    pool = null

    // Part B: swarm add + swarm_wait with NO assistant text before end_turn holds and completes cleanly.
    const ctrlSwarm = makeMockController(sid, async (opts) => {
      opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-sw-add', title: 'swarm', rawInput: { action: 'add', name: 'worker-alpha' }, status: 'in_progress' })
      opts.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-sw-add', title: 'swarm', status: 'completed' })
      opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-sw-wait', title: 'swarm_wait', rawInput: { seconds: 30 }, status: 'in_progress' })
      opts.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-sw-wait', title: 'swarm_wait', status: 'completed' })
      setTimeout(() => {
        writeFileSync(
          join(brainDir, '.system_generated', 'messages', 'm-swarm-1.json'),
          JSON.stringify({ id: 'm-swarm-1', sender: 'worker-alpha', content: 'worker-alpha finished slice.' }),
        )
        ctrlSwarm.pushAutonomous({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'swarm worker-alpha reported result.' } })
        ctrlSwarm.pushAutonomous({ sessionUpdate: 'usage_update', contextUsed: 1400 })
      }, 30)
      return { stopReason: 'end_turn' }
    })
    pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrlSwarm.createProcess })
    const recSwarm = await runAcpAttempt(
      pool,
      makeAttemptDeps(env.store, new RunRegistry(), { ...FAST_TIMING, nativeWakeGraceMs: 400 }),
      makeAttemptInput(env.root, env.account, 'sess-s5-wait'),
      dummySlot,
    )
    assert.ok(recSwarm)
    const evSwarm = await waitSettled(recSwarm)
    assert.ok(evSwarm.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'))
    const resSwarm = evSwarm.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
    assert.ok(resSwarm && resSwarm.ok)
    assert.match(resSwarm.response, /swarm worker-alpha reported result/)
    const parsedSignals = extractAttemptBackgroundSignals(recSwarm)
    assert.ok(parsedSignals.backgroundTools.some((b) => b.toolName === 'swarm_wait'))

    // Part C: swarm add + swarm kill in the same turn leaves zero standing swarm backgroundTools.
    const killedSignals = extractAttemptBackgroundSignals({
      length: 2,
      eventAt: (idx: number): AgyEvent | undefined => {
        if (idx === 0) {
          return {
            kind: 'step',
            stepKey: 'tc-add-beta',
            stepKind: 'tool',
            text: '',
            state: 'DONE',
            rawStatus: 'completed',
            tool: { name: 'swarm', args: { action: 'add', name: 'worker-beta' }, output: 'spawned worker-beta' },
          }
        }
        if (idx === 1) {
          return {
            kind: 'step',
            stepKey: 'tc-kill-beta',
            stepKind: 'tool',
            text: '',
            state: 'DONE',
            rawStatus: 'completed',
            tool: { name: 'swarm', args: { action: 'kill', name: 'worker-beta' }, output: 'killed worker-beta' },
          }
        }
        return undefined
      },
    })
    assert.equal(killedSignals.backgroundTools.length, 0)
  } finally {
    pool?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('#290 Scenario 6: sends in-turn continuation fallback prompt when nativeWakeGraceMs elapses without native output', async () => {
  const env = setupEnv('agy-290-s6-')
  const sid = 'conv-s6-fallback'
  const brainDir = env.makeBrainDir(sid)
  let pool: AcpSessionPool | null = null
  try {
    const ctrl = makeMockController(sid, async (opts, idx) => {
      if (idx === 0) {
        opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-900', title: 'run_command', rawInput: { CommandLine: 'slow' }, status: 'in_progress' })
        opts.onUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-900',
          title: 'run_command',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: `Command running as a background task with task id: ${sid}/task-900` } }],
        })
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting for task-900...' } })
        setTimeout(() => {
          writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-900.log'), 'Command exited with code 0\n')
        }, 25)
        return { stopReason: 'end_turn' }
      }
      opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered result for task-900.' } })
      return { stopReason: 'end_turn' }
    })
    pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrl.createProcess })
    const rec = await runAcpAttempt(
      pool,
      makeAttemptDeps(env.store, new RunRegistry(), { ...FAST_TIMING, nativeWakeGraceMs: 60 }),
      makeAttemptInput(env.root, env.account, 'sess-s6'),
      dummySlot,
    )
    assert.ok(rec)
    const events = await waitSettled(rec)
    assert.equal(ctrl.promptTexts.length, 2, 'invokes bounded in-turn continuation once')
    assert.match(ctrl.promptTexts[1]!, /In-turn async continuation.*task-900/i)
    const resultEv = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
    assert.ok(resultEv && resultEv.ok)
    assert.match(resultEv.response, /Recovered result for task-900/)
  } finally {
    pool?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('#290 Scenario 7: never holds daemon tasks, recurring crons, #225 schedule releases, prior-turn tasks, or aborted turns', async () => {
  const env = setupEnv('agy-290-s7-')
  const sid = 'conv-s7-nonblock'
  const brainDir = env.makeBrainDir(sid)
  writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-10.log'), 'Command exited with code 0\n')
  writeFileSync(
    join(brainDir, '.system_generated', 'messages', 'm-prior-10.json'),
    JSON.stringify({ id: 'm-prior-10', sender: `${sid}/task-10`, content: 'Prior task-10 output' }),
  )
  let pool: AcpSessionPool | null = null
  try {
    // 7a: IsDaemon, CronExpression, #225 schedule release, and prior-turn task-10 message never hold.
    const ctrlNonHold = makeMockController(sid, async (opts) => {
      opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-d', title: 'run_command', rawInput: { CommandLine: 'serve', IsDaemon: true }, status: 'in_progress' })
      opts.onUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-d',
        title: 'run_command',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: `Command running as a background task with task id: ${sid}/task-99` } }],
      })
      opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-c', title: 'schedule', rawInput: { CronExpression: '*/5 * * * *', Prompt: 'poll' }, status: 'in_progress' })
      opts.onUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-c',
        title: 'schedule',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: `task-${sid}/task-98` } }],
      })
      opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-r', title: 'schedule', rawInput: { DurationSeconds: 120 }, status: 'completed' })
      opts.onScheduleRelease?.({ delayMs: 120_000 })
      opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Daemon, cron, and schedule armed.' } })
      return { stopReason: 'end_turn', _agyScheduleRelease: true }
    })
    pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrlNonHold.createProcess })
    const recNonHold = await runAcpAttempt(
      pool,
      makeAttemptDeps(env.store, new RunRegistry(), FAST_TIMING),
      makeAttemptInput(env.root, env.account, 'sess-s7-nonhold'),
      dummySlot,
    )
    assert.ok(recNonHold)
    const evNonHold = await waitSettled(recNonHold)
    assert.equal(evNonHold.some((e) => e.kind === 'step' && e.stepKey === 'acp-async-hold-1'), false)
    pool.dispose()
    pool = null

    // 7b: AbortSignal cancels an active hold cleanly, calls cancelSession, and releases pin.
    const ac = new AbortController()
    const ctrlAbort = makeMockController('conv-s7-abort', async (opts) => {
      opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-ab', title: 'run_command', rawInput: { CommandLine: 'wait' }, status: 'in_progress' })
      opts.onUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-ab',
        title: 'run_command',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Command running as a background task with task id: conv-s7-abort/task-501' } }],
      })
      opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting forever...' } })
      setTimeout(() => ac.abort(), 35)
      return { stopReason: 'end_turn' }
    })
    pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: ctrlAbort.createProcess })
    const recAbort = await runAcpAttempt(
      pool,
      makeAttemptDeps(env.store, new RunRegistry(), FAST_TIMING),
      makeAttemptInput(env.root, env.account, 'sess-s7-abort', { signal: ac.signal }),
      dummySlot,
    )
    assert.ok(recAbort)
    await waitSettled(recAbort)
    assert.ok(ctrlAbort.cancelCount >= 1, 'abort cancels active ACP session during hold')
  } finally {
    pool?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test('#290 Scenario 8: BackgroundWakeWatcher prevents double-wakeup race between filesystem poll and native ACP stream', async () => {
  const env = setupEnv('agy-290-s8-')
  const sid = 'conv-s8-race'
  const brainDir = env.makeBrainDir(sid)
  const presented: string[] = []
  const followups: string[] = []
  let watcher: BackgroundWakeWatcher | null = null
  let fallbackWatcher: BackgroundWakeWatcher | null = null
  try {
    // Part A: Disk completion lands right as native ACP autonomous wave starts; 方案 A wins once, 0 followups.
    const ctrl = makeMockController(sid, async () => ({ stopReason: 'end_turn' }))
    const proc = ctrl.createProcess()
    watcher = new BackgroundWakeWatcher({
      getConfig: () => ({ ...defaultConfig(), enabled: true, backgroundWakeup: true }),
      pollIntervalMs: 50,
      coalesceMs: 25,
      acpReportSilenceMs: 40,
      acpReportUsageGraceMs: 15,
      acpToolGraceMs: 120,
      acpReportWindowMs: 2_000,
      presentAcpReport: async (_sid, text) => {
        presented.push(text)
        return true
      },
      resolveAgent: async () => ({
        status: 'idle',
        followup: (msg) => { followups.push(JSON.stringify(msg)) },
      }),
    })

    const recLike = {
      length: 1,
      isSettled: true,
      eventAt: (i: number): AgyEvent | undefined =>
        i === 0
          ? {
              kind: 'step',
              stepKey: 'tc-sub-1',
              stepKind: 'tool',
              text: 'invoke_subagent',
              state: 'RUNNING',
              rawStatus: 'in_progress',
              tool: { name: 'invoke_subagent', args: { Role: 'Worker' } },
            }
          : undefined,
    }

    watcher.onAttemptSettled({
      sessionKey: 'sess-race-a',
      conversationId: sid,
      accountHome: env.isoDir,
      transport: 'acp',
      recording: recLike,
      failure: null,
      superseded: false,
      acpProcess: proc,
      acpSessionId: sid,
    })

    // Filesystem finishes first while ACP starts thinking + slow tool (> acpToolGraceMs) + final report.
    writeFileSync(
      join(brainDir, '.system_generated', 'messages', 'm-race-1.json'),
      JSON.stringify({ id: 'm-race-1', sender: `${sid}/task-777`, content: 'Task id "task-777" finished with result: 42' }),
    )
    watcher.pollNow()
    await delay(20)
    ctrl.pushAutonomous({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Synthesizing answer.' } })
    ctrl.pushAutonomous({ sessionUpdate: 'tool_call', toolCallId: 'tc-w1', title: 'read_file', status: 'in_progress' })
    await delay(150)
    ctrl.pushAutonomous({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-w1', title: 'read_file', status: 'completed' })
    ctrl.pushAutonomous({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Subagent finished: 42' } })
    ctrl.pushAutonomous({ sessionUpdate: 'usage_update', contextUsed: 1000 })

    await delay(180)
    assert.deepEqual(presented, ['Subagent finished: 42'])
    assert.deepEqual(followups, [], 'no duplicate synthetic followup turn may fire alongside native ACP report')
    watcher.dispose()
    watcher = null

    // Part B: Silent fallback when disk completion arrives and native ACP never speaks after grace.
    const silentSid = 'conv-s8-silent'
    const silentBrain = env.makeBrainDir(silentSid)
    const silentCtrl = makeMockController(silentSid, async () => ({ stopReason: 'end_turn' }))
    const silentFollowups: string[] = []
    fallbackWatcher = new BackgroundWakeWatcher({
      getConfig: () => ({ ...defaultConfig(), enabled: true, backgroundWakeup: true }),
      pollIntervalMs: 15,
      coalesceMs: 15,
      acpReportSilenceMs: 25,
      acpReportUsageGraceMs: 10,
      acpToolGraceMs: 40,
      acpReportWindowMs: 500,
      presentAcpReport: async () => true,
      resolveAgent: async () => ({
        status: 'idle',
        followup: (msg) => { silentFollowups.push(JSON.stringify(msg)) },
      }),
    })
    fallbackWatcher.onAttemptSettled({
      sessionKey: 'sess-race-b',
      conversationId: silentSid,
      accountHome: env.isoDir,
      transport: 'acp',
      recording: recLike,
      failure: null,
      superseded: false,
      acpProcess: silentCtrl.createProcess(),
      acpSessionId: silentSid,
    })
    writeFileSync(
      join(silentBrain, '.system_generated', 'messages', 'm-silent-1.json'),
      JSON.stringify({ id: 'm-silent-1', sender: `${silentSid}/task-778`, content: 'Task id "task-778" finished cleanly' }),
    )
    const waitDeadline = Date.now() + 2_000
    while (silentFollowups.length === 0 && Date.now() < waitDeadline) await delay(15)
    assert.equal(silentFollowups.length, 1, 'fallback wakeup fires once if native ACP remains silent')
    assert.match(silentFollowups[0]!, /task-778/i)
  } finally {
    watcher?.dispose()
    fallbackWatcher?.dispose()
    rmSync(env.root, { recursive: true, force: true })
  }
})
