// Regression coverage for ACP turns whose post-tool trailing span ends after
// thinking + whitespace-only text (e.g. "\n") with no tool call or visible reply.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { defaultConfig } from '../../../src/common/types.ts'
import { AcpProcess, AcpSessionPool, runAcpAttempt } from '../../../src/features/acp/index.ts'
import { THINKING_ONLY_NO_REPLY_NOTICE } from '../../../src/features/acp/settle.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'
import { driveSpan } from '../../../src/provider/span.ts'

async function waitSettled(rec: { isSettled?: boolean }, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (rec.isSettled !== true && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15))
  }
}

function makeDeps(store: SessionStore, runs = new RunRegistry()): AttemptDeps {
  return {
    acquire: async () => () => {},
    runs,
    store,
    clearInFlightPrompt: () => {},
    registerActiveRun: () => {},
    unregisterActiveRun: () => {},
    isSuperseded: () => false,
    noteNetworkFailure: () => 1,
    clearNetworkStreak: () => {},
    dropFailoverBudget: () => {},
    clearRateLimitFailover: () => {},
    sharesSingleEgress: () => false,
    lastAccountSpawnTime: new Map(),
    minSpawnIntervalMs: 0,
  }
}

function makeInput(dir: string): AttemptInput {
  const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'update plan' }] } as unknown as Message]
  return {
    cfg: { ...defaultConfig(), transport: 'acp', permissionMode: 'skip' },
    bin: 'agy',
    permissionMode: 'skip',
    sessionKey: 'sess-thinking-only',
    workspaceRoot: dir,
    isAux: false,
    account: undefined,
    prompt: 'update plan',
    model: 'gemini-4-hydrogen',
    activeModel: 'gemini-4-hydrogen',
    effort: '',
    addDirs: [],
    persistBinding: false,
    binding: undefined,
    messages,
    newlySentImageIds: [],
    sessionAccountKey: 'sess-thinking-only',
    family: 'google',
    signal: undefined,
    agyOnEvent: undefined,
    sandbox: false,
    agent: '',
  }
}

function makeSlot(): AttemptSlot {
  return {
    releaseOnce: () => {},
    armHandoff: () => ({ onFirstEvent: () => {}, dispose: () => {}, released: () => false, timedOut: () => false }),
  }
}

function makeFakeProc(
  onPrompt: (opts: { text: string; onUpdate?: (u: Record<string, unknown>) => void }) => Promise<Record<string, unknown>>,
): AcpProcess {
  const ee = new EventEmitter() as unknown as AcpProcess
  let alive = true
  Object.assign(ee, {
    lastUsedAt: Date.now(),
    logFilePath: null,
    supportsImageBlocks: false,
    sessionCount: 1,
    isBusy: false,
    advertisedCommands: [],
    isAlive: () => alive,
    hasActivePrompt: () => false,
    hasOpenSession: () => true,
    stderrOffset: () => 0,
    readStderrSince: () => '',
    cancelSession: () => {},
    openSession: async () => ({ sessionId: 'sid-post-tool', status: 'created' as const, resumeFailed: false }),
    prompt: onPrompt,
    close: () => { alive = false },
    closeGracefully: async () => { alive = false },
  })
  return ee
}

test('ACP post-tool thinking + "\\n" turn self-heals on same session and recovers real reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-post-tool-heal-'))
  const store = new SessionStore(join(dir, 'sessions.json'))
  const runs = new RunRegistry()
  const prompts: string[] = []
  let calls = 0
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    createProcess: () =>
      makeFakeProc(async (opts) => {
        calls += 1
        prompts.push(opts.text)
        if (calls === 1) {
          opts.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', status: 'in_progress', rawInput: { path: 'a.ts' } })
          opts.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'read_file', status: 'completed', rawOutput: 'ok' })
          opts.onUpdate?.({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Need to update plan now.' } })
          opts.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } })
          return { stopReason: 'end_turn' }
        }
        opts.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Updated the implementation plan.' } })
        return { stopReason: 'end_turn' }
      }),
  })
  try {
    const rec = await runAcpAttempt(pool, makeDeps(store, runs), makeInput(dir), makeSlot())
    assert.ok(rec !== null)
    await waitSettled(rec)
    assert.equal(calls, 2)
    assert.equal(prompts[1], 'Continue and provide your response.')
    assert.equal(rec.failureInfo, null)

    const span1 = []
    for await (const ch of driveSpan({ runs }, rec, 0, true, false)) span1.push(ch)
    const toolCutIdx = span1.find((c) => c.type === 'block-start' && c.blockType === 'tool-call')
    assert.ok(toolCutIdx, 'first span cuts on completed tool')

    let afterToolFrom = 0
    for (let i = 0; i < rec.length; i++) {
      const ev = rec.eventAt(i)
      if (ev?.kind === 'step' && ev.stepKind === 'tool' && ev.state === 'DONE') {
        afterToolFrom = i + 1
        break
      }
    }
    const span2 = []
    for await (const ch of driveSpan({ runs }, rec, afterToolFrom, true, false)) span2.push(ch)
    const text = span2
      .filter((c) => c.type === 'text-delta')
      .map((c) => (c as { text: string }).text)
      .join('')
    assert.equal(text.trim(), 'Updated the implementation plan.')
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP emits visible notice if self-heal nudge still ends after thinking without visible reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-post-tool-notice-'))
  const store = new SessionStore(join(dir, 'sessions.json'))
  const runs = new RunRegistry()
  let calls = 0
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    createProcess: () =>
      makeFakeProc(async (opts) => {
        calls += 1
        if (calls === 1) {
          opts.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', status: 'in_progress', rawInput: { path: 'a.ts' } })
          opts.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'read_file', status: 'completed', rawOutput: 'ok' })
        }
        opts.onUpdate?.({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Still thinking...' } })
        opts.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } })
        return { stopReason: 'end_turn' }
      }),
  })
  try {
    const rec = await runAcpAttempt(pool, makeDeps(store, runs), makeInput(dir), makeSlot())
    assert.ok(rec !== null)
    await waitSettled(rec)
    assert.equal(calls, 2, 'must nudge once before falling back to visible notice')
    assert.equal(rec.failureInfo, null)

    let afterToolFrom = 0
    for (let i = 0; i < rec.length; i++) {
      const ev = rec.eventAt(i)
      if (ev?.kind === 'step' && ev.stepKind === 'tool' && ev.state === 'DONE') {
        afterToolFrom = i + 1
        break
      }
    }
    const span2 = []
    for await (const ch of driveSpan({ runs }, rec, afterToolFrom, true, false)) span2.push(ch)
    const text = span2
      .filter((c) => c.type === 'text-delta')
      .map((c) => (c as { text: string }).text)
      .join('')
    assert.ok(text.includes(THINKING_ONLY_NO_REPLY_NOTICE), 'fallback notice must reach DSH stream')
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP schedule-release turn after tool does not trigger thinking-only nudge or notice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-sched-release-'))
  const store = new SessionStore(join(dir, 'sessions.json'))
  const runs = new RunRegistry()
  let calls = 0
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    createProcess: () =>
      makeFakeProc(async (opts) => {
        calls += 1
        opts.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'tc-sched', name: 'schedule', status: 'in_progress', rawInput: { DurationSeconds: 60 } })
        opts.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-sched', name: 'schedule', status: 'completed', rawOutput: 'armed' })
        opts.onUpdate?.({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Waiting for timer.' } })
        return { stopReason: 'end_turn', _agyScheduleRelease: true, _agyScheduleDelayMs: 60_000 }
      }),
  })
  try {
    const rec = await runAcpAttempt(pool, makeDeps(store, runs), makeInput(dir), makeSlot())
    assert.ok(rec !== null)
    await waitSettled(rec)
    assert.equal(calls, 1)
    assert.equal(rec.getResultEvent()?.response, '')
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
