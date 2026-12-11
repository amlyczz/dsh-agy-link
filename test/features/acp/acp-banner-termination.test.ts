import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { defaultConfig, Err } from '../../../src/common/types.ts'
import { AcpSessionPool, acpPromptResultToAgyEvent, runAcpAttempt } from '../../../src/features/acp/index.ts'
import { AcpPromptError, runAcpTurn } from '../../../src/features/acp/turn.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'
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
    { result: { stopReason: 'error', error: { message: 'ACP prompt timed out' } }, code: Err.TIMEOUT, retired: true },
    { localCancel: true, result: { stopReason: 'cancelled', error: '⚠ broken pipe' }, code: 'ABORTED', retired: false },
  ]
  for (const { error, result, code, retired, localCancel } of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'agy-acp-banner-termination-'))
    const proc = makeFakeProc([])
    const controller = new AbortController()
    let calls = 0
    let networkStreak = 0
    proc.prompt = async ({ onUpdate }) => {
      calls++
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working.\n' } })
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ broken pipe' } })
      if (error) throw error
      if (localCancel) controller.abort()
      return result!
    }
    const pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: () => proc })
    try {
      const deps = makeDeps(new SessionStore(join(dir, 'sessions.json')), { noteNetworkFailure: () => ++networkStreak })
      const rec = await runAcpAttempt(pool, deps, makeInput(dir, { signal: controller.signal }), makeSlot())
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
  for (const errors of [
    ['ABORTED', 'ABORTED (code 10)'],
    ['code = Aborted', 'rpc error: code = Aborted desc = upstream rolled back'],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'agy-acp-bare-aborted-'))
    const proc = makeFakeProc([])
    const prompts: string[] = []
    proc.prompt = async ({ text, onUpdate }) => {
      prompts.push(text)
      if (prompts.length < 3) return { stopReason: 'error', error: errors[prompts.length - 1] }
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
  }
})

test('ACP server context cancellation without a local request settles as a failed turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-remote-cancel-'))
  const proc = makeFakeProc([
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Some output.' } },
  ], { stopReason: 'cancelled', error: 'context canceled' })
  const pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: () => proc })
  try {
    const rec = await runAcpAttempt(pool, makeDeps(new SessionStore(join(dir, 'sessions.json'))), makeInput(dir), makeSlot())
    assert.ok(rec)
    await waitSettled(rec)
    assert.equal(rec.failureInfo?.kind, 'error')
    assert.equal(rec.failureInfo?.code, Err.PROCESS_EXIT)
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('issue #207: ACP cancel sets ok=false, skips self-heal, preserves interrupted binding, and fires onAccountUsed on success', async () => {
  for (const sr of ['cancelled', 'canceled']) {
    const ev = acpPromptResultToAgyEvent('s1', { stopReason: sr }, '')
    assert.equal(ev.kind, 'result')
    if (ev.kind === 'result') {
      assert.equal(ev.ok, false)
      assert.equal(ev.error, 'ACP prompt cancelled')
    }
  }

  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-cancel-'))
  try {
    const scriptPath = join(dir, 'mock-acp-cancel.mjs')
    writeFileSync(scriptPath, `
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let pendingPromptId;
const rl = createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === 'session/new') return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-c-1' } });
  if (msg.method === 'session/close') return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  if (msg.method === 'session/cancel' && pendingPromptId !== undefined) {
    send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'cancelled' } });
    pendingPromptId = undefined;
    return;
  }
  if (msg.method === 'session/prompt') {
    const logDir = process.env.MOCK_CANCEL_LOG;
    if (logDir) appendFileSync(logDir, 'prompt\\n');
    const mode = process.env.MOCK_ACP_MODE || 'cancel';
    if (mode === 'ok') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } } });
      return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } } });
    }
    pendingPromptId = msg.id;
    return send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working' } } } });
  }
  send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`, 'utf8')
    const fakeBin = join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    if (process.platform === 'win32') {
      writeFileSync(fakeBin, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8')
    } else {
      writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8')
      chmodSync(fakeBin, 0o755)
    }

    const logFile = join(dir, 'prompts.log')
    const acpCfg = { ...defaultConfig(), transport: 'acp' as const }
    const pool = new AcpSessionPool({ bin: () => fakeBin, cfg: () => acpCfg })
    const runs = new RunRegistry()
    const store = new SessionStore(join(dir, 'sessions.json'))
    const usedCalls: Array<[string, string]> = []
    const deps: AttemptDeps = {
      acquire: async () => () => undefined,
      runs,
      store,
      onAccountUsed: (id, fam) => usedCalls.push([id, fam]),
      clearInFlightPrompt: () => undefined,
      registerActiveRun: () => undefined,
      unregisterActiveRun: () => undefined,
      isSuperseded: () => false,
      noteNetworkFailure: () => 0,
      clearNetworkStreak: () => undefined,
      dropFailoverBudget: () => undefined,
      clearRateLimitFailover: () => undefined,
      sharesSingleEgress: () => false,
      lastAccountSpawnTime: new Map(),
      minSpawnIntervalMs: 0,
    }
    const acc = { id: 'acc-1', dir, enabled: true, email: 'a@b.c' } as never
    const baseInput = (sessionKey: string): AttemptInput => ({
      cfg: { ...defaultConfig(), transport: 'acp' },
      bin: fakeBin,
      permissionMode: 'skip',
      sessionKey,
      workspaceRoot: dir,
      isAux: false,
      account: acc,
      prompt: 'hello',
      model: 'gemini-3.8-flash',
      activeModel: 'gemini-3.8-flash',
      effort: undefined,
      addDirs: [],
      persistBinding: true,
      binding: { conversationId: 'acp-c-1', lastMessageCount: 1, updatedAt: Date.now(), model: 'gemini-3.8-flash', interrupted: true },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] } as unknown as Message],
      newlySentImageIds: [],
      sessionAccountKey: `${sessionKey}:acc-1`,
      family: 'google',
      signal: undefined,
      agyOnEvent: undefined,
      sandbox: false,
      agent: '',
    })

    const prevLog = process.env.MOCK_CANCEL_LOG
    const prevMode = process.env.MOCK_ACP_MODE
    process.env.MOCK_CANCEL_LOG = logFile
    const makeSlot = (): AttemptSlot => ({ releaseOnce: () => undefined, armHandoff: () => null })
    try {
      process.env.MOCK_ACP_MODE = 'cancel'
      const controller = new AbortController()
      const cancelInput = baseInput('s-cancel')
      cancelInput.signal = controller.signal
      cancelInput.agyOnEvent = (ev) => {
        if (ev.kind === 'step' && ev.stepKind === 'text') controller.abort()
      }
      store.set(cancelInput.sessionAccountKey, cancelInput.binding!)
      const cancelRec = await runAcpAttempt(pool, deps, cancelInput, makeSlot())
      assert.ok(cancelRec, 'cancelled ACP prompt returns settled RunRecording')
      for await (const _ of cancelRec.eventsFrom(0)) { /* wait for settlement */ }
      assert.equal(cancelRec.failureInfo?.kind, 'aborted', 'cancelled ACP prompt must settle as aborted, never failure: null')
      assert.equal(readFileSync(logFile, 'utf8').trim().split(/\r?\n/).length, 1, 'cancelled ACP prompt must NOT trigger self-heal retry')
      assert.equal(usedCalls.length, 0, 'cancelled ACP prompt must not fire onAccountUsed')
      assert.equal(store.get(cancelInput.sessionAccountKey)?.interrupted, true, 'cancelled ACP prompt must preserve interrupted binding')

      const poolOk = new AcpSessionPool({ bin: () => fakeBin, cfg: () => acpCfg })
      try {
        process.env.MOCK_ACP_MODE = 'ok'
        const okRec = await runAcpAttempt(poolOk, deps, baseInput('s-ok'), makeSlot())
        assert.ok(okRec)
        for await (const _ of okRec.eventsFrom(0)) { /* wait for settlement */ }
        assert.equal(okRec.failureInfo, null)
        assert.deepEqual(usedCalls, [['acc-1', 'google']], 'successful non-aux ACP turn must fire onAccountUsed')
      } finally {
        poolOk.dispose()
      }
    } finally {
      pool.dispose()
      if (prevLog === undefined) delete process.env.MOCK_CANCEL_LOG
      else process.env.MOCK_CANCEL_LOG = prevLog
      if (prevMode === undefined) delete process.env.MOCK_ACP_MODE
      else process.env.MOCK_ACP_MODE = prevMode
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }) } catch { /* windows handle cleanup */ }
  }
})
