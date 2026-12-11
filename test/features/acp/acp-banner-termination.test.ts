import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig, Err } from '../../../src/common/types.ts'
import { AcpSessionPool, runAcpAttempt } from '../../../src/features/acp/index.ts'
import { AcpPromptError, runAcpTurn } from '../../../src/features/acp/turn.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import { waitSettled, makeDeps, makeInput, makeSlot, makeFakeProc } from '../../helpers/acp-banner-harness.ts'

test('the ACP transport distinguishes cancellation, idle timeout and the turn cap', async () => {
  for (const reason of ['aborted', 'idle-timeout', 'turn-cap'] as const) {
    const controller = new AbortController()
    let cancels = 0
    let unsubscribes = 0
    const turn = runAcpTurn({
      subscribeSession: () => () => { unsubscribes++ },
      request: () => new Promise(() => {}),
      cancelSession: () => { cancels++ },
    }, {
      sessionId: 'test', text: 'prompt', onUpdate: () => {}, signal: controller.signal,
      timeoutMs: reason === 'idle-timeout' ? 10 : 0,
      maxTurnMs: reason === 'turn-cap' ? 10 : 0,
    })
    const keepAlive = setTimeout(() => {}, 250)
    if (reason === 'aborted') controller.abort()
    try {
      await assert.rejects(turn, (error: unknown) =>
        error instanceof AcpPromptError && error.termination === reason)
      assert.equal(cancels, 1)
      assert.equal(unsubscribes, 1)
    } finally {
      clearTimeout(keepAlive)
    }
  }
})

test('ACP times out or cancels before retrying a dangling upstream banner', async () => {
  const cases = [
    { error: new AcpPromptError('idle-timeout', 'local watchdog'), code: Err.TIMEOUT, retired: true },
    { error: new Error('ACP prompt timed out'), code: Err.TIMEOUT, retired: true },
    { error: new Error('ACP prompt cancelled'), code: 'ABORTED', retired: false },
    { result: { stopReason: 'error', error: 'cancelled by user' }, code: 'ABORTED', retired: false },
    { result: { stopReason: 'error', error: { message: 'ACP prompt timed out' } }, code: Err.TIMEOUT, retired: true },
    { result: { stopReason: 'cancelled', error: '⚠ broken pipe' }, code: 'ABORTED', retired: false },
  ]
  for (const { error, result, code, retired } of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'agy-acp-banner-termination-'))
    const proc = makeFakeProc([])
    let calls = 0
    let networkStreak = 0
    proc.prompt = async ({ onUpdate }) => {
      calls++
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working.\n' } })
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ broken pipe' } })
      if (error) throw error
      return result!
    }
    const pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: () => proc })
    try {
      const deps = makeDeps(new SessionStore(join(dir, 'sessions.json')), { noteNetworkFailure: () => ++networkStreak })
      const rec = await runAcpAttempt(pool, deps, makeInput(dir), makeSlot())
      assert.ok(rec)
      await waitSettled(rec)
      assert.equal(rec.failureInfo?.code, code)
      assert.equal(rec.failureInfo?.retryAfterMs, undefined)
      assert.equal(calls, 1)
      assert.equal(networkStreak, 0)
      assert.equal(proc.closed, retired)
    } finally {
      pool.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('a server ABORTED banner gets the bounded same-session retry instead of local cancellation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-server-aborted-'))
  const proc = makeFakeProc([])
  const prompts: string[] = []
  proc.prompt = async ({ text, onUpdate }) => {
    prompts.push(text)
    if (prompts.length === 1) {
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working.\n' } })
    }
    onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ rpc error: code = ABORTED desc = upstream rolled back' } })
    return { stopReason: 'end_turn' }
  }
  const pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: () => proc })
  try {
    const rec = await runAcpAttempt(pool, makeDeps(new SessionStore(join(dir, 'sessions.json'))), makeInput(dir), makeSlot())
    assert.ok(rec)
    await waitSettled(rec)
    assert.equal(rec.failureInfo?.code, Err.PROCESS_EXIT)
    assert.deepEqual(prompts, ['check status', 'Continue and provide your response.', 'Continue and provide your response.'])
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bare RPC ABORTED in the ACP result retries on the same session even without prior output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-bare-aborted-'))
  const proc = makeFakeProc([])
  const prompts: string[] = []
  proc.prompt = async ({ text, onUpdate }) => {
    prompts.push(text)
    if (prompts.length < 3) return { stopReason: 'error', error: 'ABORTED' }
    onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered.' } })
    return { stopReason: 'end_turn' }
  }
  const pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: () => proc })
  try {
    const rec = await runAcpAttempt(pool, makeDeps(new SessionStore(join(dir, 'sessions.json'))), makeInput(dir), makeSlot())
    assert.ok(rec)
    await waitSettled(rec)
    assert.equal(rec.failureInfo, null)
    assert.deepEqual(prompts, ['check status', 'Continue and provide your response.', 'Continue and provide your response.'])
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
