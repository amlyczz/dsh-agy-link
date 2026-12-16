import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import {
  INTERRUPTION_NOTICE,
  MID_TURN_STEER_NOTICE,
  currentTurnHumanMessages,
  currentTurnHumanTexts,
  hasSameTurnUnresolvedFollowUp,
  promptIdentity,
  withMidTurnSteerNotice,
} from '../../src/provider/prompt-identity.ts'
import { persistInterimAcpBinding } from '../../src/features/acp/bg-wait-notice.ts'
import { collect, makeAdapter, msg, opts, waitFor, workDir } from '../helpers/adapter-fixtures.ts'

function toolCallAsst(id: string): Message {
  return {
    role: 'assistant',
    content: [{ type: 'tool-call', id, name: 'agy_tool', arguments: '{}' }],
    source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' },
  } as unknown as Message
}

function toolRes(id: string): Message {
  return {
    role: 'tool',
    toolCallId: id,
    content: [{ type: 'text', text: 'ok' }],
    source: { kind: 'tool', callId: id },
  } as unknown as Message
}

test('currentTurnHumanMessages tracks all real human inputs across mid-turn tool steps', () => {
  const prevAnswer = msg('assistant', 'Turn 45 final reply')
  const q1 = { role: 'user', content: [{ type: 'text', text: 'Check LOF, LOT, and symbol list' }], source: { kind: 'user' } } as unknown as Message
  const timeCtx = { role: 'user', content: [{ type: 'text', text: 'Time sampled while preparing turn 46' }], source: { kind: 'time-context' } } as unknown as Message
  const q2 = { role: 'user', content: [{ type: 'text', text: 'Are study start/end dates right?' }], source: { kind: 'user' } } as unknown as Message
  const q3 = { role: 'user', content: [{ type: 'text', text: 'Check English abstract keywords font' }], source: { kind: 'user' } } as unknown as Message
  const wakeNotice = { role: 'user', content: [{ type: 'text', text: 'timer fired' }], source: { kind: 'schedule' } } as unknown as Message

  const msgs = [prevAnswer, q1, timeCtx, toolCallAsst('c1'), toolRes('c1'), q2, wakeNotice, toolCallAsst('c2'), toolRes('c2'), q3]
  assert.deepEqual(
    currentTurnHumanTexts(msgs),
    [
      'Check LOF, LOT, and symbol list',
      'Are study start/end dates right?',
      'Check English abstract keywords font',
    ],
  )
  assert.equal(currentTurnHumanMessages(msgs).length, 3)
  assert.equal(hasSameTurnUnresolvedFollowUp(msgs), true)
  assert.equal(hasSameTurnUnresolvedFollowUp(msgs, { interrupted: true, lastMessageCount: 9 }), false)
})

test('promptIdentity strips both INTERRUPTION_NOTICE and MID_TURN_STEER_NOTICE', () => {
  const base = 'Do A and B'
  assert.equal(promptIdentity(MID_TURN_STEER_NOTICE + '\n\n' + base), promptIdentity(base))
  assert.equal(promptIdentity(withMidTurnSteerNotice('/plan\n\n' + base, 100_000)), promptIdentity('/plan\n\n' + base))
  assert.equal(promptIdentity(INTERRUPTION_NOTICE + '\n\n' + base), promptIdentity(base))
})

test('mid-turn next-step steers keep earlier unresolved requests in the same turn and never inject INTERRUPTION_NOTICE', async () => {
  const prompts: string[] = []
  const settledAborts: string[] = []
  const liveRuns: Array<{ rec: any; finish: () => void }> = []
  let spawnIdx = 0

  const { adapter, store } = makeAdapter(
    { transport: 'acp' },
    {
      runAcp: async (deps, input, slot) => {
        const myIdx = ++spawnIdx
        prompts.push(input.prompt)
        const rec = deps.runs.create()
        const sid = 'conv-steer-46'
        let done = false
        const finish = (ok: boolean) => {
          if (done) return
          done = true
          slot.releaseOnce()
          deps.unregisterActiveRun(input.sessionKey, rec)
          deps.clearInFlightPrompt(input.sessionKey, input.prompt)
          if (ok) {
            rec.append({ kind: 'step', stepKey: 'final', stepKind: 'text', state: 'DONE', text: 'All answered' })
            rec.append({ kind: 'result', conversationId: sid, ok: true, response: 'All answered', usage: { input_tokens: 10, output_tokens: 5 }, raw: {} })
            rec.settle(null)
          } else {
            settledAborts.push(`run-${myIdx}:superseded=${deps.isSuperseded(input.sessionKey, rec)}`)
            rec.settle({ kind: 'aborted', code: 'ABORTED', message: 'aborted' })
          }
        }
        rec.requestAbort = () => {
          rec.markAbortRequested()
          setTimeout(() => finish(false), 10)
        }
        deps.registerActiveRun(input.sessionKey, rec)
        rec.append({ kind: 'init', conversationId: sid, raw: {} })
        // Persist interim binding on first output just like runAcpPrompt does
        persistInterimAcpBinding({ deps, input, recorder: { rec } as any, sid })
        if (myIdx < 3) {
          // Stay live mid-turn so the next steer preempts this run
          liveRuns.push({ rec, finish: () => finish(true) })
        } else {
          setTimeout(() => finish(true), 15)
        }
        return rec
      },
    },
  )

  const sessionId = 'sess-mid-turn-steer' as never
  const prevTurnQ = msg('user', 'Previous turn question')
  const prevTurnA = msg('assistant', 'Previous turn final answer')
  const q1 = { role: 'user', content: [{ type: 'text', text: 'Q1: Check LOF and symbol list format' }], source: { kind: 'user' } } as unknown as Message
  const q2 = { role: 'user', content: [{ type: 'text', text: 'Q2: Check study dates' }], source: { kind: 'user' } } as unknown as Message
  const q3 = { role: 'user', content: [{ type: 'text', text: 'Q3: Check English abstract keywords' }], source: { kind: 'user' } } as unknown as Message

  // Step 1: Q1 arrives on a fresh ACP session
  const run1Promise = collect(adapter.stream(opts([prevTurnQ, prevTurnA, q1], { sessionId })))
  await waitFor(() => (prompts.length >= 1 && store.get(sessionId) ? true : undefined))
  assert.equal(prompts.length, 1)
  assert.equal(store.get(sessionId)?.lastMessageCount, 3, 'interim binding seeds watermark from initial messages, not 0')

  // Step 2: Q2 arrives mid-turn after a tool step while run-1 is still running
  const run2Promise = collect(adapter.stream(opts(
    [prevTurnQ, prevTurnA, q1, toolCallAsst('c1'), toolRes('c1'), q2],
    { sessionId },
  )))
  await waitFor(() => (prompts.length >= 2 && settledAborts.length >= 1 ? true : undefined))
  assert.equal(prompts.length, 2)
  assert.equal(settledAborts[0], 'run-1:superseded=true', 'preempted run must be superseded before abort so it does not mark interrupted')
  assert.equal(store.get(sessionId)?.interrupted, undefined, 'mid-turn steer must not set interrupted: true')
  assert.ok(prompts[1]!.includes('Q1: Check LOF and symbol list format'), 'Q2 prompt must preserve Q1')
  assert.ok(prompts[1]!.includes('Q2: Check study dates'), 'Q2 prompt must include Q2')
  assert.ok(prompts[1]!.includes(MID_TURN_STEER_NOTICE), 'Q2 prompt must carry MID_TURN_STEER_NOTICE')
  assert.equal(prompts[1]!.includes(INTERRUPTION_NOTICE), false, 'Q2 prompt must NOT tell agy to drop Q1')
  assert.equal(prompts[1]!.includes('answer this and only this'), false, 'Q2 prompt must NOT re-wrap Q2 alone as foreign CURRENT REQUEST')

  // Step 3: Q3 arrives mid-turn while run-2 is still running
  const run3Chunks = await collect(adapter.stream(opts(
    [prevTurnQ, prevTurnA, q1, toolCallAsst('c1'), toolRes('c1'), q2, toolCallAsst('c2'), toolRes('c2'), q3],
    { sessionId },
  )))
  assert.equal(prompts.length, 3)
  assert.ok(prompts[2]!.includes('Q1: Check LOF and symbol list format'), 'Q3 prompt must preserve Q1')
  assert.ok(prompts[2]!.includes('Q2: Check study dates'), 'Q3 prompt must preserve Q2')
  assert.ok(prompts[2]!.includes('Q3: Check English abstract keywords'), 'Q3 prompt must include Q3')
  assert.ok(prompts[2]!.includes(MID_TURN_STEER_NOTICE), 'Q3 prompt must carry MID_TURN_STEER_NOTICE')
  assert.equal(prompts[2]!.includes(INTERRUPTION_NOTICE), false, 'Q3 prompt must NOT tell agy to ignore Q1/Q2')
  assert.equal((run3Chunks[run3Chunks.length - 1] as { reason: { kind: string } }).reason.kind, 'stop')

  await Promise.allSettled([run1Promise, run2Promise])
})

test('manual Stop after mid-turn tool steps still marks interrupted and drops the stopped request', async () => {
  const prevMode = process.env.FAKE_AGY_MODE
  const prevDelay = process.env.FAKE_AGY_DELAY_MS
  const prevArgs = process.env.FAKE_AGY_ARGS_FILE
  process.env.FAKE_AGY_MODE = 'slow-init'
  process.env.FAKE_AGY_DELAY_MS = '3000'
  const { adapter, argsFile, store } = makeAdapter()
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  const sessionId = 'sess-stop-mid-tools' as never
  const q1 = msg('user', 'STOPPED-TASK-Q1')
  const ctrl = new AbortController()
  const iter = adapter.stream(opts([q1], { sessionId, signal: ctrl.signal }))[Symbol.asyncIterator]()
  try {
    await iter.next()
    ctrl.abort()
  } finally {
    try { while (!(await iter.next()).done) {} } catch {}
  }
  // Simulate persisted binding from a stopped turn that had tool calls
  store.set(sessionId, {
    conversationId: 'conv-stopped-1',
    lastMessageCount: 3,
    updatedAt: Date.now(),
    model: 'gemini-3.8-flash',
    interrupted: true,
  })
  process.env.FAKE_AGY_MODE = 'ok'
  process.env.FAKE_AGY_DELAY_MS = '0'
  const q2 = msg('user', 'FRESH-TURN-Q2')
  await collect(adapter.stream(opts([q1, toolCallAsst('c-stop'), toolRes('c-stop'), q2], { sessionId })))
  const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
  const prompt = argv[argv.indexOf('-p') + 1] ?? ''
  assert.ok(prompt.includes('FRESH-TURN-Q2'))
  assert.ok(prompt.includes(INTERRUPTION_NOTICE), 'manual Stop must still carry INTERRUPTION_NOTICE')
  assert.equal(prompt.includes('STOPPED-TASK-Q1'), false, 'stopped Q1 must NOT be resurrected after Stop')

  process.env.FAKE_AGY_MODE = prevMode
  if (prevDelay === undefined) delete process.env.FAKE_AGY_DELAY_MS
  else process.env.FAKE_AGY_DELAY_MS = prevDelay
  if (prevArgs === undefined) delete process.env.FAKE_AGY_ARGS_FILE
  else process.env.FAKE_AGY_ARGS_FILE = prevArgs
})

test.after(() => {
  rmSync(workDir, { recursive: true, force: true })
})
