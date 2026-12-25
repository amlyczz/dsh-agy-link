import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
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
