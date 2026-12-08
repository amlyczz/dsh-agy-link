// Issue #304: (1) optional Cordis services must never be read through an
// unguarded property access, and (2) a successful PTC result mentioning
// PTC_RUNTIME_CONFLICT must not trigger retries that reuse the callId.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { drainPtcQueue, isPtcConflictError, runSerializedPtc } from '../../src/host/mcp-ptc.ts'
import { executeBridgeToolCall } from '../../src/host/mcp-bridge-dispatch.ts'
import { resolveUserQuestionsService } from '../../src/host/ask-bridge-mount.ts'
import { ToolChangeHub } from '../../src/host/tool-change-hub.ts'
import { withBridgeStep } from '../../src/host/bridge-steps.ts'

const CONFLICT_TEXT = 'PTC_RUNTIME_CONFLICT: persistent PTC does not accept concurrent runs'

/** A Cordis ReflectService proxy: unknown keys throw, exactly like the host. */
function proxyCtx() {
  return new Proxy({}, {
    get(_target, prop) {
      if (prop === 'get') return () => { throw new Error('cannot get property "userQuestions" without inject') }
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  }) as never
}

test('issue #304: an optional service that is not ready does not crash the plugin', () => {
  assert.equal(resolveUserQuestionsService(proxyCtx()), undefined)
})

test('issue #304: a successful result mentioning PTC_RUNTIME_CONFLICT is not a conflict', () => {
  const settled = { isError: false, content: [{ type: 'text', text: CONFLICT_TEXT }] }
  assert.equal(isPtcConflictError(undefined, settled, CONFLICT_TEXT), false)
  assert.equal(isPtcConflictError(undefined, undefined, CONFLICT_TEXT), false)
})

test('issue #304: a real conflict still retries (error or isError result)', () => {
  assert.equal(isPtcConflictError(new Error(CONFLICT_TEXT), undefined, ''), true)
  const settled = { isError: true, content: [{ type: 'text', text: CONFLICT_TEXT }] }
  assert.equal(isPtcConflictError(undefined, settled, CONFLICT_TEXT), true)
})

function dispatchHarness(respond: (attempt: number, callId: string) => unknown) {
  const ids: string[] = []
  let attempt = 0
  const svc = {
    schemas: () => [],
    execute: async (payload: { calls: Array<{ id: string }> }) => {
      const callId = payload.calls[0]!.id
      ids.push(callId)
      return respond(attempt++, callId)
    },
  }
  const run = (initialStep: unknown) => executeBridgeToolCall({
    svc: svc as never,
    dshName: 'run_code',
    args: {},
    callId: 'agy-mcp-fixed',
    initialStep: initialStep as never,
    agent: undefined,
    isPtc: true,
    allows: () => true,
    res: { writableEnded: false, once: () => undefined, off: () => undefined } as never,
    clientSignal: new AbortController().signal,
    toolChanges: new ToolChangeHub(),
    callRebindWaitMs: 0,
    ptcConflictRetryDelaysMs: [1, 1],
    audit: () => undefined,
  })
  return { run, ids }
}

const batch = (callId: string, result: unknown) => ({ results: [{ callId, result }] })

test('issue #304: a successful result containing the marker runs exactly once', async () => {
  const { run, ids } = dispatchHarness((_attempt, callId) =>
    batch(callId, { content: [{ type: 'text', text: CONFLICT_TEXT }] }))
  const out = await run(undefined)
  assert.equal(out.status, 200)
  assert.equal(ids.length, 1, 'a success must not be retried')
})

test('issue #304: each conflict retry uses a fresh callId so session logs stay valid', async () => {
  const { run, ids } = dispatchHarness((attempt, callId) => {
    if (attempt < 2) return batch(callId, { isError: true, content: [{ type: 'text', text: CONFLICT_TEXT }] })
    return batch(callId, { content: [{ type: 'text', text: 'ok' }] })
  })
  const out = await run(undefined)
  assert.equal(out.status, 200)
  assert.equal(ids.length, 3)
  assert.equal(new Set(ids).size, 3, 'retries must not repeat a callId: ' + ids.join(','))
  assert.equal(ids[0], 'agy-mcp-fixed', 'the first attempt keeps the caller id')
})

// ---- Follow-up from #304: an aborted turn must not close before an in-flight
// PTC dispatch emits `tool/ptc-dispatch` (SessionFormatError: outside open turn).

test('issue #304: drainPtcQueue waits for a running serialized dispatch', async () => {
  const owner = {}
  let finished = false
  const running = runSerializedPtc(owner, new AbortController().signal, async () => {
    await new Promise((r) => setTimeout(r, 60))
    finished = true
  })
  await drainPtcQueue(owner, 1_000)
  assert.equal(finished, true, 'the drain must not return while the dispatch is running')
  await running
})

test('issue #304: drainPtcQueue returns immediately when nothing is queued', async () => {
  const started = Date.now()
  await drainPtcQueue({}, 1_000)
  assert.ok(Date.now() - started < 50)
})

test('issue #304: a released lease drains its PTC queue before the span returns', async () => {
  const calls: string[] = []
  const lease = {
    serverName: 'dsh-tools-1',
    bind: () => 'token',
    resume: () => undefined,
    close: () => { calls.push('close'); return true },
    drain: async () => { await new Promise((r) => setTimeout(r, 10)); calls.push('drain') },
  }
  await (async () => {
    for await (const _ of withBridgeStep(lease as never, async function* () { throw new Error('aborted') })) {
      // unreachable
    }
  })().catch(() => undefined)
  assert.deepEqual(calls, ['close', 'drain'], 'drain must run after a synchronous release')
})

test('issue #304: a clean continuation handoff does not drain the new step', async () => {
  const calls: string[] = []
  const lease = {
    serverName: 'dsh-tools-1',
    bind: () => 'token',
    resume: () => undefined,
    close: () => { calls.push('close'); return false },
    drain: async () => { calls.push('drain') },
  }
  for await (const _ of withBridgeStep(lease as never, async function* () { yield 1 })) {
    // consume
  }
  assert.deepEqual(calls, ['close'], 'a handed-off lease must not block on the next step')
})
