import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ManagedAccount } from '../../../src/common/pool-types.ts'
import { defaultConfig, type AgyEvent } from '../../../src/common/types.ts'
import { AcpAsyncHoldTracker, holdAcpAsyncTurnIfNeeded } from '../../../src/features/acp/bg-hold.ts'
import type { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import type { AcpStreamState } from '../../../src/features/acp/protocol.ts'
import { runAcpAttempt } from '../../../src/features/acp/run-attempt.ts'
import type { AcpPromptOptions } from '../../../src/features/acp/turn.ts'
import type { RunRecording } from '../../../src/host/recording.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function makeBrainDir(prefix: string, sid = 'sid-int') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const brainDir = join(root, 'brain', sid)
  mkdirSync(join(brainDir, '.system_generated', 'logs'), { recursive: true })
  mkdirSync(join(brainDir, '.system_generated', 'tasks'), { recursive: true })
  mkdirSync(join(brainDir, '.system_generated', 'messages', 'undelivered'), { recursive: true })
  mkdirSync(join(brainDir, '.system_generated', 'subagents'), { recursive: true })
  return { root, brainDir, transcriptPath: join(brainDir, '.system_generated', 'logs', 'transcript.jsonl') }
}

function makeStreamState(accumulatedText = 'Publish succeeded.'): AcpStreamState {
  return {
    textSeq: 1,
    thoughtSeq: 0,
    accumulatedText,
    stepIndex: 0,
    toolSteps: new Map(),
    modelUsed: 'gemini-helium',
  } as unknown as AcpStreamState
}

function trackPendingTask(tracker: AcpAsyncHoldTracker, sid: string, taskId: string): void {
  tracker.noteEvent({
    kind: 'step',
    stepKey: `cmd-${taskId}`,
    stepKind: 'tool',
    state: 'COMPLETED',
    text: `Tool is running as a background task with task id: ${sid}/${taskId}`,
    tool: {
      name: 'run_command',
      args: { CommandLine: 'gh run watch' },
      output: `Tool is running as a background task with task id: ${sid}/${taskId}`,
    },
  })
}

test('holdAcpAsyncTurnIfNeeded warns and tags _agyHoldInterrupted on proc exit with pending task', async () => {
  const { root, brainDir } = makeBrainDir('agy-hold-exit-')
  try {
    const sid = 'sid-int'
    const tracker = new AcpAsyncHoldTracker({ sid, brainDir })
    trackPendingTask(tracker, sid, 'task-34')

    const emitter = new EventEmitter()
    let alive = true
    const synthetic: Array<{ stepKey: string; text: string }> = []
    const streamState = makeStreamState('Publish v0.6.200 succeeded.')
    const holdPromise = holdAcpAsyncTurnIfNeeded({
      sid,
      sessionKey: 'sess-1',
      proc: Object.assign(emitter, {
        isAlive: () => alive,
        subscribeSession: () => () => {},
        cancelSession: () => {},
      }),
      tracker,
      initialResult: { stopReason: 'end_turn' },
      streamState,
      startedAt: Date.now(),
      idleMs: 10_000,
      longToolIdleMs: 10_000,
      maxTurnMs: 10_000,
      isCancelled: () => false,
      hasQuotaFailover: () => null,
      timing: { pollMs: 10, nativeWakeGraceMs: 500, autonomousDrainMs: 20, autonomousTextQuietMs: 60, maxContinuations: 2 },
      flushTranscriptUsage: () => 0,
      flushBannerGate: () => {},
      handleAcpUpdate: () => {},
      emitHoldNotice: () => {},
      emitSyntheticText: (stepKey, text) => {
        synthetic.push({ stepKey, text })
        streamState.accumulatedText += `\n\n${text}`
      },
      runFallbackPrompt: async () => ({ stopReason: 'end_turn' }),
      registerActivityHook: () => {},
    })

    setTimeout(() => {
      alive = false
      emitter.emit('exit')
    }, 25)

    const res = await holdPromise
    assert.equal(res.stopReason, 'end_turn')
    assert.equal(res._agyHoldInterrupted, 'proc_exit')
    assert.equal(synthetic.length, 1)
    assert.equal(synthetic[0]!.stepKey, 'acp-hold-interrupted')
    assert.match(synthetic[0]!.text, /task-34/)
    assert.match(synthetic[0]!.text, /后台等待被中断/)
    assert.match(synthetic[0]!.text, /Async hold interrupted/)
    assert.match(streamState.accumulatedText, /Publish v0\.6\.200 succeeded\./)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('holdAcpAsyncTurnIfNeeded warns on proc exit with unanswered background completion', async () => {
  const { root, brainDir, transcriptPath } = makeBrainDir('agy-hold-exit-unanswered-')
  try {
    const sid = 'sid-int'
    const tracker = new AcpAsyncHoldTracker({ sid, brainDir })
    trackPendingTask(tracker, sid, 'task-34')

    const emitter = new EventEmitter()
    let alive = true
    const synthetic: string[] = []
    const holdPromise = holdAcpAsyncTurnIfNeeded({
      sid,
      sessionKey: 'sess-1',
      proc: Object.assign(emitter, {
        isAlive: () => alive,
        subscribeSession: () => () => {},
        cancelSession: () => {},
      }),
      tracker,
      initialResult: { stopReason: 'end_turn' },
      streamState: makeStreamState(),
      startedAt: Date.now(),
      idleMs: 10_000,
      longToolIdleMs: 10_000,
      maxTurnMs: 10_000,
      isCancelled: () => false,
      hasQuotaFailover: () => null,
      timing: { pollMs: 10, nativeWakeGraceMs: 500, autonomousDrainMs: 20, autonomousTextQuietMs: 60, maxContinuations: 2 },
      flushTranscriptUsage: () => 0,
      flushBannerGate: () => {},
      handleAcpUpdate: () => {},
      emitHoldNotice: () => {},
      emitSyntheticText: (_stepKey, text) => { synthetic.push(text) },
      runFallbackPrompt: async () => ({ stopReason: 'end_turn' }),
      registerActivityHook: () => {},
    })

    setTimeout(() => {
      appendFileSync(
        transcriptPath,
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          content: `[Message] sender=${sid}/task-34 content=Task id "${sid}/task-34" was canceled`,
        }) + '\n',
      )
      alive = false
      emitter.emit('exit')
    }, 25)

    const res = await holdPromise
    assert.equal(res._agyHoldInterrupted, 'proc_exit')
    assert.equal(synthetic.length, 1)
    assert.match(synthetic[0]!, /后台等待被中断/)
    assert.match(synthetic[0]!, /unconfirmed/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('holdAcpAsyncTurnIfNeeded warns on turn_cap, max_continuations, and skips warning if already resolved', async () => {
  const { root, brainDir } = makeBrainDir('agy-hold-caps-')
  try {
    const sid = 'sid-int'

    // 1. turn_cap
    const tCap = new AcpAsyncHoldTracker({ sid, brainDir })
    trackPendingTask(tCap, sid, 'task-91')
    const capTexts: string[] = []
    let clock = 1000
    const capRes = await holdAcpAsyncTurnIfNeeded({
      sid,
      sessionKey: 'sess-1',
      proc: { isAlive: () => true, subscribeSession: () => () => {}, cancelSession: () => {} },
      tracker: tCap,
      initialResult: { stopReason: 'end_turn' },
      streamState: makeStreamState(),
      startedAt: 1000,
      idleMs: 60_000,
      longToolIdleMs: 60_000,
      maxTurnMs: 50,
      isCancelled: () => false,
      hasQuotaFailover: () => null,
      timing: { pollMs: 10, nativeWakeGraceMs: 500, autonomousDrainMs: 20, autonomousTextQuietMs: 60, maxContinuations: 2 },
      flushTranscriptUsage: () => 0,
      flushBannerGate: () => {},
      handleAcpUpdate: () => {},
      emitHoldNotice: () => {},
      emitSyntheticText: (_k, text) => { capTexts.push(text) },
      runFallbackPrompt: async () => ({ stopReason: 'end_turn' }),
      registerActivityHook: () => {},
      now: () => {
        clock += 60
        return clock
      },
    })
    assert.equal(capRes._agyHoldInterrupted, 'turn_cap')
    assert.equal(capTexts.length, 1)
    assert.match(capTexts[0]!, /回合时长上限/)
    assert.match(capTexts[0]!, /task-91/)

    // 2. max_continuations via autonomousActive branch when pending work remains
    const tMax = new AcpAsyncHoldTracker({ sid, brainDir })
    trackPendingTask(tMax, sid, 'task-92')
    const maxTexts: string[] = []
    let listener: ((u: Record<string, unknown>) => void) | null = null
    const maxPromise = holdAcpAsyncTurnIfNeeded({
      sid,
      sessionKey: 'sess-1',
      proc: {
        isAlive: () => true,
        subscribeSession: (_sid, fn) => {
          listener = fn
          return () => { listener = null }
        },
        cancelSession: () => {},
      },
      tracker: tMax,
      initialResult: { stopReason: 'end_turn' },
      streamState: makeStreamState(),
      startedAt: Date.now(),
      idleMs: 10_000,
      longToolIdleMs: 10_000,
      maxTurnMs: 10_000,
      isCancelled: () => false,
      hasQuotaFailover: () => null,
      timing: { pollMs: 10, nativeWakeGraceMs: 200, autonomousDrainMs: 15, autonomousTextQuietMs: 35, autonomousTextFallbackMs: 35, maxContinuations: 0 },
      flushTranscriptUsage: () => 0,
      flushBannerGate: () => {},
      handleAcpUpdate: () => {},
      emitHoldNotice: () => {},
      emitSyntheticText: (_k, text) => { maxTexts.push(text) },
      runFallbackPrompt: async () => ({ stopReason: 'end_turn' }),
      registerActivityHook: () => {},
    })
    setTimeout(() => {
      listener?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still running' } })
    }, 15)
    const maxRes = await maxPromise
    assert.equal(maxRes._agyHoldInterrupted, 'max_continuations')
    assert.equal(maxTexts.length, 1)
    assert.match(maxTexts[0]!, /最大续轮次数（0）/)

    // 3. proc_exit after task completed AND final planner reply recorded produces no warning
    const tDone = new AcpAsyncHoldTracker({ sid, brainDir })
    trackPendingTask(tDone, sid, 'task-93')
    const doneTexts: string[] = []
    const emitter = new EventEmitter()
    let alive = true
    const donePromise = holdAcpAsyncTurnIfNeeded({
      sid,
      sessionKey: 'sess-1',
      proc: Object.assign(emitter, {
        isAlive: () => alive,
        subscribeSession: () => () => {},
        cancelSession: () => {},
      }),
      tracker: tDone,
      initialResult: { stopReason: 'end_turn' },
      streamState: makeStreamState(),
      startedAt: Date.now(),
      idleMs: 10_000,
      longToolIdleMs: 10_000,
      maxTurnMs: 10_000,
      isCancelled: () => false,
      hasQuotaFailover: () => null,
      timing: { pollMs: 10, nativeWakeGraceMs: 500, autonomousDrainMs: 20, autonomousTextQuietMs: 60, maxContinuations: 2 },
      flushTranscriptUsage: () => 0,
      flushBannerGate: () => {},
      handleAcpUpdate: () => {},
      emitHoldNotice: () => {},
      emitSyntheticText: (_k, text) => { doneTexts.push(text) },
      runFallbackPrompt: async () => ({ stopReason: 'end_turn' }),
      registerActivityHook: () => {},
    })
    setTimeout(() => {
      const doneTranscript = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
      appendFileSync(
        doneTranscript,
        [
          JSON.stringify({
            type: 'SYSTEM_MESSAGE',
            content: `[Message] sender=${sid}/task-93 content=Task id "${sid}/task-93" finished with result: ok`,
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'Task-done completed cleanly.',
            tool_calls: [],
          }),
        ].join('\n') + '\n',
      )
      alive = false
      emitter.emit('exit')
    }, 25)
    const resDone = await donePromise
    assert.equal(resDone._agyHoldInterrupted, undefined)
    assert.equal(doneTexts.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runAcpAttempt preserves prior reply and emits interruption warning without retrying when proc exits mid-hold', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-hold-e2e-exit-'))
  const isoDir = join(root, 'iso')
  const sid = 'conv-sigterm-hold'
  const brainDir = join(isoDir, '.gemini', 'antigravity-cli', 'brain', sid)
  mkdirSync(join(brainDir, '.system_generated', 'tasks'), { recursive: true })
  mkdirSync(join(brainDir, '.system_generated', 'messages', 'undelivered'), { recursive: true })
  mkdirSync(join(brainDir, '.system_generated', 'subagents'), { recursive: true })
  mkdirSync(join(brainDir, '.system_generated', 'logs'), { recursive: true })
  const store = new SessionStore(join(root, 'sessions.json'))
  const runs = new RunRegistry()
  const account: ManagedAccount = {
    id: 'acc_exit',
    alias: 'exit-test',
    email: 'exit@example.com',
    dir: isoDir,
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {},
  }
  const emitter = new EventEmitter()
  let alive = true
  let promptCalls = 0
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    createProcess: () => Object.assign(emitter, {
      pid: 9200,
      logFilePath: null,
      isAlive: () => alive,
      isBusy: false,
      hasActivePrompt: () => false,
      hasOpenSession: () => true,
      sessionCount: 1,
      lastUsedAt: Date.now(),
      advertisedCommands: [],
      close: () => { alive = false },
      stderrOffset: () => 0,
      readStderrSince: () => '',
      supportsImageBlocks: false,
      openSession: async () => ({ sessionId: sid, status: 'created' as const, resumeFailed: false }),
      prompt: async (opts: AcpPromptOptions) => {
        promptCalls += 1
        opts.onUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-watch',
          title: 'run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { CommandLine: 'gh run watch 51765385900' },
        })
        opts.onUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-watch',
          status: 'completed',
          rawOutput: `Tool is running as a background task with task id: ${sid}/task-34`,
        })
        opts.onUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Publish succeeded; waiting for CI.' },
        })
        setTimeout(() => {
          alive = false
          emitter.emit('exit')
        }, 35)
        return { stopReason: 'end_turn' }
      },
      subscribeSession: () => () => {},
      cancelSession: () => {},
      closeSession: async () => {},
    }) as unknown as AcpProcess,
  })
  const deps: AttemptDeps = {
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
    acpHoldTiming: { pollMs: 10, nativeWakeGraceMs: 500, autonomousDrainMs: 20, autonomousTextQuietMs: 60, maxContinuations: 2 },
  }
  const input: AttemptInput = {
    cfg: { ...defaultConfig(), transport: 'acp', permissionMode: 'skip', backgroundWakeup: true, nativeSubagents: true },
    bin: 'agy',
    permissionMode: 'skip',
    sessionKey: 'sess-e2e',
    sessionAccountKey: 'sess-e2e:acc_exit',
    isAux: false,
    account,
    prompt: 'publish and watch CI',
    model: 'gemini-helium',
    activeModel: 'gemini-helium',
    effort: '',
    addDirs: [],
    persistBinding: false,
    binding: undefined,
    messages: [],
    newlySentImageIds: [],
    family: 'google',
    sandbox: false,
    agent: '',
    workspaceRoot: root,
    signal: undefined,
    agyOnEvent: undefined,
  }
  const slot: AttemptSlot = {
    armHandoff: () => ({ onFirstEvent: () => {}, dispose: () => {}, released: () => false, timedOut: () => false }),
    releaseOnce: () => {},
  }
  try {
    const rec = await runAcpAttempt(pool, deps, input, slot) as RunRecording
    assert.ok(rec)
    const deadline = Date.now() + 5_000
    while (!rec.isSettled && Date.now() < deadline) await delay(10)
    assert.equal(rec.isSettled, true)
    const events: AgyEvent[] = []
    for (let i = 0; i < rec.length; i++) {
      const ev = rec.eventAt(i)
      if (ev) events.push(ev)
    }
    assert.equal(promptCalls, 1, 'interrupted hold must not trigger a retry prompt')
    const resultEv = events.findLast((e): e is Extract<AgyEvent, { kind: 'result' }> => e.kind === 'result')
    assert.ok(resultEv)
    assert.match(resultEv.response, /Publish succeeded; waiting for CI\./)
    assert.match(resultEv.response, /task-34/)
    assert.match(resultEv.response, /后台等待被中断/)
  } finally {
    pool.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
