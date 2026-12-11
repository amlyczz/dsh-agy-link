import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig, Err } from '../../../src/common/types.ts'
import { AcpSessionPool, runAcpAttempt } from '../../../src/features/acp/index.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import { waitSettled, makeDeps, makeInput, makeSlot, makeFakeProc } from '../../helpers/acp-banner-harness.ts'

test('ACP retries a folded executor proxy error at most twice and fails after exhaustion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-folded-exec-'))
  let calls = 0
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    createProcess: () => {
      const proc = makeFakeProc([])
      proc.prompt = async (opts: { onUpdate?: (u: Record<string, unknown>) => void }) => {
        calls++
        if (calls === 1) {
          opts.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'network-step', name: 'read_file', status: 'in_progress' })
          opts.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'network-step', status: 'completed', rawOutput: 'ok' })
        }
        for (const text of ['⚠ agent executor ', 'error:\n  upstream proxy:\n  proxyconnect tcp:\n', '  TLS handshake timeout']) {
          opts.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
        }
        return { stopReason: 'end_turn' }
      }
      return proc
    },
  })
  try {
    const rec = await runAcpAttempt(pool, makeDeps(new SessionStore(join(dir, 'sessions.json'))), makeInput(dir), makeSlot())
    assert.ok(rec)
    await waitSettled(rec)
    assert.equal(calls, 3)
    assert.equal(rec.failureInfo?.code, Err.NETWORK)
    assert.ok((rec.failureInfo?.retryAfterMs ?? 0) > 0)
    for (let i = 0; i < rec.length; i++) {
      const ev = rec.eventAt(i)
      assert.ok(!(ev?.kind === 'step' && ev.stepKind === 'text' && /proxyconnect|TLS handshake/.test(ev.text)))
    }
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP sends nested executor quota, auth and policy failures to settlement without a same-account replay', async () => {
  for (const [detail, code] of [
    ['RESOURCE_EXHAUSTED (code 429): upstream Service Unavailable', Err.RATE_LIMIT],
    ['code 429', Err.RATE_LIMIT],
    ['HTTP 401 Unauthorized: invalid_grant; proxyconnect failed', Err.AUTH],
    ['invalid license: upstream 502 Bad Gateway', Err.AGY_ERROR],
    ['fatal schema violation', Err.AGY_ERROR],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'agy-acp-terminal-exec-'))
    let calls = 0
    const pool = new AcpSessionPool({
      bin: () => 'agy',
      cfg: () => defaultConfig(),
      createProcess: () => {
        const proc = makeFakeProc([])
        proc.prompt = async (opts: { onUpdate?: (u: Record<string, unknown>) => void }) => {
          calls++
          for (const text of ['⚠ agent executor error:\n', '  ' + detail]) {
            opts.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
          }
          return { stopReason: 'end_turn' }
        }
        return proc
      },
    })
    try {
      const rec = await runAcpAttempt(pool, makeDeps(new SessionStore(join(dir, 'sessions.json'))), makeInput(dir), makeSlot())
      assert.ok(rec, detail)
      await waitSettled(rec)
      assert.equal(calls, 1, detail)
      assert.equal(rec.failureInfo?.code, code, detail)
      assert.equal(rec.failureInfo?.retryAfterMs, undefined, detail)
    } finally {
      pool.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('ordinary warning prose survives after a tool side effect without replaying the prompt', async () => {
  for (const fragments of [
    ['⚠ HTTP/2 is enabled in this example.'],
    ['⚠ broken pipe is an error name described in this tutorial.'],
    ['⚠ Error: broken pipe', ' is an example phrase.'],
    ['⚠ malformed input is a common validation error in this tutorial.'],
    ['⚠ unsupported features are documented below.'],
    ['⚠ broken pipe', '\nThis was only an example.'],
    ['⚠ Error: this sample mentions a broken pipe.'],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'agy-acp-warning-prose-'))
    const proc = makeFakeProc([
      { sessionUpdate: 'tool_call', toolCallId: 'write', name: 'write_file', status: 'in_progress' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'write', status: 'completed', rawOutput: 'ok' },
      ...fragments.map(text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })),
    ])
    const prompt = proc.prompt.bind(proc)
    let calls = 0
    proc.prompt = (opts) => { calls++; return prompt(opts) }
    const pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: () => proc })
    try {
      const rec = await runAcpAttempt(pool, makeDeps(new SessionStore(join(dir, 'sessions.json'))), makeInput(dir), makeSlot())
      assert.ok(rec)
      await waitSettled(rec)
      assert.equal(calls, 1)
      assert.equal(rec.failureInfo, null)
      const texts = []
      for (let i = 0; i < rec.length; i++) {
        const ev = rec.eventAt(i)
        if (ev?.kind === 'step' && ev.stepKind === 'text') texts.push(ev.text)
      }
      assert.equal(texts.join(''), fragments.join(''))
    } finally {
      pool.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('ACP settles the strongest failure without a recovery prompt after tool output', async () => {
  const quota = '⚠ agent executor error: RESOURCE_EXHAUSTED'
  const auth = '⚠ agent executor error: HTTP error 401'
  const policy = '⚠ agent executor error: invalid license'
  for (const [streamed, error, code] of [
    ['⚠ agent executor error: fatal schema violation; upstream 502 Bad Gateway', undefined, Err.AGY_ERROR],
    ['⚠ connection reset', '⚠ agent executor error: invalid request; broken pipe (503)', Err.AGY_ERROR],
    [quota, policy, Err.AGY_ERROR],
    [quota, auth, Err.AUTH],
    [auth, policy, Err.AGY_ERROR],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'agy-acp-banner-priority-'))
    const proc = makeFakeProc([
      { sessionUpdate: 'tool_call', toolCallId: 'write', name: 'write_file', status: 'completed', rawOutput: 'ok' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: streamed } },
    ], error ? { stopReason: 'error', error } : { stopReason: 'end_turn' })
    const prompt = proc.prompt.bind(proc)
    let calls = 0
    proc.prompt = (opts) => { calls++; return prompt(opts) }
    const pool = new AcpSessionPool({ bin: () => 'agy', cfg: () => defaultConfig(), createProcess: () => proc })
    try {
      const rec = await runAcpAttempt(pool, makeDeps(new SessionStore(join(dir, 'sessions.json'))), makeInput(dir), makeSlot())
      assert.ok(rec)
      await waitSettled(rec)
      assert.equal(calls, 1, error ?? streamed)
      assert.equal(rec.failureInfo?.code, code, error ?? streamed)
      assert.ok(rec.failureInfo?.message.includes(error ?? streamed))
      assert.equal(rec.failureInfo?.retryAfterMs, undefined)
    } finally {
      pool.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
