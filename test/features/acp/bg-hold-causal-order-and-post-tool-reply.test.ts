import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AcpAsyncHoldTracker, holdAcpAsyncTurnIfNeeded } from '../../../src/features/acp/bg-hold.ts'
import type { AcpStreamState } from '../../../src/features/acp/protocol.ts'

function makeBrainDir(prefix: string): { root: string; brainDir: string; transcriptPath: string } {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const brainDir = join(root, 'brain', 'sid-order')
  mkdirSync(join(brainDir, '.system_generated', 'logs'), { recursive: true })
  mkdirSync(join(brainDir, '.system_generated', 'tasks'), { recursive: true })
  mkdirSync(join(brainDir, '.system_generated', 'messages', 'undelivered'), { recursive: true })
  mkdirSync(join(brainDir, '.system_generated', 'subagents'), { recursive: true })
  return {
    root,
    brainDir,
    transcriptPath: join(brainDir, '.system_generated', 'logs', 'transcript.jsonl'),
  }
}

test('AcpAsyncHoldTracker ignores a pre-completion PLANNER_RESPONSE in the same transcript batch', () => {
  const { root, brainDir, transcriptPath } = makeBrainDir('agy-hold-causal-')
  try {
    const tracker = new AcpAsyncHoldTracker({ sid: 'sid-order', brainDir })
    tracker.noteEvent({
      kind: 'step',
      stepKey: 'cmd-1',
      stepKind: 'tool',
      state: 'COMPLETED',
      text: 'Tool is running as a background task with task id: sid-order/task-1',
      tool: {
        name: 'run_command',
        args: { CommandLine: 'npm test' },
        output: 'Tool is running as a background task with task id: sid-order/task-1',
      },
    })
    assert.equal(tracker.hasPendingWork(), true)
    const waveSeq = tracker.beginAutonomousWave()

    // Same poll reads an earlier interim PLANNER_RESPONSE followed by the task completion SYSTEM_MESSAGE.
    appendFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting for task-1...', tool_calls: [] }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          content: '[Message] sender=sid-order/task-1 content=Task id "sid-order/task-1" finished with result: ok',
        }),
      ].join('\n') + '\n',
    )

    tracker.refreshFromDisk()
    assert.equal(tracker.hasPendingWork(), false)
    assert.equal(tracker.hasUnansweredCompletion(), true, 'pre-completion PLANNER_RESPONSE must not clear unanswered completion')
    assert.equal(tracker.sawNewFinalPlannerSince(waveSeq), false, 'pre-completion PLANNER_RESPONSE must not mark wave done')

    // Now the real post-completion PLANNER_RESPONSE arrives.
    appendFileSync(
      transcriptPath,
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'All tests passed.', tool_calls: [] }) + '\n',
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.hasUnansweredCompletion(), false)
    assert.equal(tracker.sawNewFinalPlannerSince(waveSeq), true)
    assert.equal(tracker.latestPlannerContent(), 'All tests passed.')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('AcpAsyncHoldTracker ignores a pre-spawn PLANNER_RESPONSE before a RUNNING background task or subagent spawn in the same batch', () => {
  const { root, brainDir, transcriptPath } = makeBrainDir('agy-hold-prespawn-')
  try {
    const tracker = new AcpAsyncHoldTracker({ sid: 'sid-order', brainDir })
    const waveSeq = tracker.beginAutonomousWave()
    appendFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Starting job', tool_calls: [] }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'RUNNING',
          content: 'Tool is running as a background task with task id: sid-order/task-7',
        }),
      ].join('\n') + '\n',
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.hasPendingWork(), true)
    assert.equal(tracker.sawNewFinalPlannerSince(waveSeq), false)

    // Same invariant for a subagent spawn boundary in one poll batch.
    const waveSeq2 = tracker.beginAutonomousWave()
    appendFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Spawning helper', tool_calls: [] }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'COMPLETED',
          content: 'Created the following subagent: {"conversationId": "sub-99"}',
        }),
      ].join('\n') + '\n',
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.hasPendingWork(), true)
    assert.equal(tracker.sawNewFinalPlannerSince(waveSeq2), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('holdAcpAsyncTurnIfNeeded emits synthetic post-tool transcript reply after interim text + tool call without duplicating', async () => {
  const { root, brainDir, transcriptPath } = makeBrainDir('agy-hold-posttool-')
  try {
    const tracker = new AcpAsyncHoldTracker({ sid: 'sid-order', brainDir })
    tracker.noteEvent({
      kind: 'step',
      stepKey: 'cmd-2',
      stepKind: 'tool',
      state: 'COMPLETED',
      text: 'Tool is running as a background task with task id: sid-order/task-2',
      tool: {
        name: 'run_command',
        args: { CommandLine: 'build' },
        output: 'Tool is running as a background task with task id: sid-order/task-2',
      },
    })

    let listener: ((u: Record<string, unknown>) => void) | null = null
    const syntheticEmits: string[] = []
    const streamState: AcpStreamState = {
      textSeq: 0,
      thoughtSeq: 0,
      accumulatedText: '',
      stepIndex: 0,
      toolSteps: new Map(),
      modelUsed: 'gemini-4-neon',
    } as unknown as AcpStreamState

    const holdPromise = holdAcpAsyncTurnIfNeeded({
      sid: 'sid-order',
      sessionKey: 'sess-1',
      proc: {
        isAlive: () => true,
        subscribeSession: (_sid, fn) => {
          listener = fn
          return () => { listener = null }
        },
        cancelSession: () => {},
      },
      tracker,
      initialResult: { stopReason: 'end_turn' },
      streamState,
      startedAt: Date.now(),
      idleMs: 10_000,
      longToolIdleMs: 10_000,
      maxTurnMs: 10_000,
      isCancelled: () => false,
      hasQuotaFailover: () => null,
      timing: { pollMs: 10, nativeWakeGraceMs: 200, autonomousDrainMs: 20, autonomousTextQuietMs: 60, maxContinuations: 2 },
      flushTranscriptUsage: () => 0,
      flushBannerGate: () => {},
      handleAcpUpdate: (u) => {
        if (u.sessionUpdate === 'agent_message_chunk' && typeof u.text === 'string') {
          streamState.accumulatedText += u.text
        }
      },
      emitHoldNotice: () => {},
      emitSyntheticText: (_key, text) => {
        syntheticEmits.push(text)
        streamState.accumulatedText += text
      },
      runFallbackPrompt: async () => ({ stopReason: 'end_turn' }),
      registerActivityHook: () => {},
    })

    await new Promise((r) => setTimeout(r, 20))
    // 1. Task finishes, autonomous wave streams interim text, then calls a tool.
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content: '[Message] sender=sid-order/task-2 content=Task id "sid-order/task-2" finished with result: ok',
      }) + '\n',
    )
    listener!({ sessionUpdate: 'agent_message_chunk', text: 'Checking tool output...' })
    listener!({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', status: 'in_progress' })
    listener!({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' })
    // 2. Final post-tool reply is written to transcript without another agent_message_chunk.
    appendFileSync(
      transcriptPath,
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Final verified answer.', tool_calls: [] }) + '\n',
    )

    await holdPromise
    assert.deepEqual(syntheticEmits, ['Final verified answer.'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('AcpAsyncHoldTracker keeps causal barrier when task-N.log finishes before [pre-wait PLANNER_RESPONSE, SYSTEM_MESSAGE] flushes', () => {
  const { root, brainDir, transcriptPath } = makeBrainDir('agy-hold-log-first-')
  try {
    let clock = Date.parse('2026-12-31T03:14:09Z')
    const tracker = new AcpAsyncHoldTracker({ sid: 'sid-order', brainDir, now: () => clock })
    tracker.noteEvent({
      kind: 'step',
      stepKey: 'cmd-202',
      stepKind: 'tool',
      state: 'COMPLETED',
      text: 'Tool is running as a background task with task id: sid-order/task-202',
      tool: {
        name: 'run_command',
        args: { CommandLine: 'verify' },
        output: 'Tool is running as a background task with task id: sid-order/task-202',
      },
    })
    const waveSeq = tracker.beginAutonomousWave()

    // Poll 1: task-202.log finishes on disk BEFORE transcript.jsonl flushes s203/s204.
    writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-202.log'), 'Command exited with code 0.\n')
    tracker.refreshFromDisk()
    assert.equal(tracker.hasPendingWork(), false)
    assert.equal(tracker.hasUnansweredCompletion(), true)

    // Poll 2: transcript.jsonl flushes pre-wait PLANNER_RESPONSE followed by already-resolved SYSTEM_MESSAGE.
    clock = Date.parse('2026-12-31T03:14:11Z')
    appendFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-31T03:14:03Z',
          content: 'Launched verify gate. Waiting for results.',
          tool_calls: [],
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-31T03:14:11Z',
          content: '[Message] sender=sid-order/task-202 content=Task id "sid-order/task-202" finished with result: ok',
        }),
      ].join('\n') + '\n',
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.hasUnansweredCompletion(), true, 'already-resolved SYSTEM_MESSAGE must still block earlier pre-wait PLANNER_RESPONSE')
    assert.equal(tracker.sawNewFinalPlannerSince(waveSeq), false, 'pre-wait PLANNER_RESPONSE must not settle the wave')

    // Poll 3: real post-completion reply arrives.
    clock = Date.parse('2026-12-31T03:14:20Z')
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-31T03:14:20Z',
        content: 'Verification passed cleanly.',
        tool_calls: [],
      }) + '\n',
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.hasUnansweredCompletion(), false)
    assert.equal(tracker.sawNewFinalPlannerSince(waveSeq), true)
    assert.equal(tracker.latestPlannerContent(), 'Verification passed cleanly.')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('AcpAsyncHoldTracker rejects lagged pre-completion PLANNER_RESPONSE arriving before SYSTEM_MESSAGE and ignores interim text while pending', () => {
  const { root, brainDir, transcriptPath } = makeBrainDir('agy-hold-lagged-ts-')
  try {
    let clock = Date.parse('2026-12-31T03:08:28Z')
    const tracker = new AcpAsyncHoldTracker({ sid: 'sid-order', brainDir, now: () => clock })
    tracker.noteEvent({
      kind: 'step',
      stepKey: 'cmd-142',
      stepKind: 'tool',
      state: 'COMPLETED',
      text: 'Tool is running as a background task with task id: sid-order/task-142',
      tool: {
        name: 'run_command',
        args: { CommandLine: 'dotnet test' },
        output: 'Tool is running as a background task with task id: sid-order/task-142',
      },
    })
    const waveSeq = tracker.beginAutonomousWave()

    // Interim PLANNER_RESPONSE while task-142 is still pending must not mark lastFinalPlannerSeq.
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-31T03:08:25Z',
        content: 'Running the full test suite now.',
        tool_calls: [],
      }) + '\n',
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.hasPendingWork(), true)
    assert.equal(tracker.sawNewFinalPlannerSince(waveSeq), false)

    // task-142 finishes at 03:08:44Z via log.
    clock = Date.parse('2026-12-31T03:08:44Z')
    writeFileSync(join(brainDir, '.system_generated', 'tasks', 'task-142.log'), 'Command exited with code 0.\n')
    tracker.refreshFromDisk()
    assert.equal(tracker.hasUnansweredCompletion(), true)

    // A second pre-completion PLANNER_RESPONSE (created 16s earlier) flushes alone before SYSTEM_MESSAGE.
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-31T03:08:28Z',
        content: 'Added JIT warmup. Running tests...',
        tool_calls: [],
      }) + '\n',
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.hasUnansweredCompletion(), true)
    assert.equal(tracker.sawNewFinalPlannerSince(waveSeq), false)

    // Real post-completion reply at 03:08:46Z succeeds.
    clock = Date.parse('2026-12-31T03:08:46Z')
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-31T03:08:46Z',
        content: 'All 111 tests passed.',
        tool_calls: [],
      }) + '\n',
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.hasUnansweredCompletion(), false)
    assert.equal(tracker.sawNewFinalPlannerSince(waveSeq), true)
    assert.equal(tracker.latestPlannerContent(), 'All 111 tests passed.')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('AcpAsyncHoldTracker does not complete a running task on NotificationTimeoutSeconds still-running heartbeats', () => {
  const { root, brainDir, transcriptPath } = makeBrainDir('agy-hold-heartbeat-')
  try {
    const tracker = new AcpAsyncHoldTracker({ sid: 'sid-order', brainDir })
    tracker.noteEvent({
      kind: 'step',
      stepKey: 'cmd-161',
      stepKind: 'tool',
      state: 'COMPLETED',
      text: 'Tool is running as a background task with task id: sid-order/task-161',
      tool: {
        name: 'run_command',
        args: { CommandLine: 'python bench.py' },
        output: 'Tool is running as a background task with task id: sid-order/task-161',
      },
    })
    assert.equal(tracker.hasPendingWork(), true)

    // Heartbeat delivered both in transcript.jsonl and .system_generated/messages/.
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content: '[Message] sender=sid-order/task-161 content=Background command is still running after 60s: python bench.py',
      }) + '\n',
    )
    writeFileSync(
      join(brainDir, '.system_generated', 'messages', 'msg-hb-1.json'),
      JSON.stringify({
        id: 'msg-hb-1',
        sender: 'sid-order/task-161',
        content: 'Notification timeout reached — Background command is still running after 60s',
      }),
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.hasPendingWork(), true, 'heartbeat must not clear pending task')
    assert.deepEqual(tracker.activePendingTaskIds(), ['task-161'])
    assert.equal(tracker.hasUnansweredCompletion(), false)

    // Real completion still works even if command output quotes the phrase "still running".
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content: '[Message] sender=sid-order/task-161 content=Task id "sid-order/task-161" finished with result: note: Background command is still running in logs',
      }) + '\n',
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.hasPendingWork(), false)
    assert.equal(tracker.hasUnansweredCompletion(), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('AcpAsyncHoldTracker clears sticky serverRestarted latch when a new background task starts later in the same turn', () => {
  const { root, brainDir, transcriptPath } = makeBrainDir('agy-hold-restart-latch-')
  try {
    const tracker = new AcpAsyncHoldTracker({ sid: 'sid-order', brainDir })

    // Historical restart notice arrives at the beginning of the turn.
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content: '[Message] sender=system content=[Notice] All your subagents and background tasks have been stopped due to server restart.',
      }) + '\n',
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.shouldHold(), false)

    // Later in the same turn, a fresh background task spawns on disk.
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Created At: 2026-12-31T09:51:15+08:00\nTool is running as a background task with task id: sid-order/task-161\nTask Description: python bench.py',
      }) + '\n',
    )
    tracker.refreshFromDisk()
    assert.equal(tracker.hasPendingWork(), true, 'new task after prior restart notice must be held')
    assert.equal(tracker.shouldHold(), true)
    assert.deepEqual(tracker.activePendingTaskIds(), ['task-161'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
