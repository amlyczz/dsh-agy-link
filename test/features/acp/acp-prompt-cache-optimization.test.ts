import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Message } from '@deepseek-ai/dsh-llm'
import { defaultConfig } from '../../../src/common/types.ts'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpSessionPool } from '../../../src/features/acp/pool.ts'
import { runAcpAttempt } from '../../../src/features/acp/run-attempt.ts'
import { restoreAcpSession, type AcpSessionOpsHost } from '../../../src/features/acp/session-ops.ts'
import { reportAcpCacheTurn } from '../../../src/features/acp/cache-turn.ts'
import { BridgeSteps, enterHostStep } from '../../../src/host/bridge-steps.ts'
import { cacheMetrics } from '../../../src/host/cache-metrics.ts'
import { startMcpBridge } from '../../../src/host/mcp-bridge.ts'
import { RunRegistry } from '../../../src/host/run-registry.ts'
import { SessionStore } from '../../../src/host/sessions.ts'
import type { AttemptDeps, AttemptInput, AttemptSlot } from '../../../src/provider/attempt.ts'
import { resolveCallContext } from '../../../src/provider/call-context.ts'
import { writeContextTransferFile } from '../../../src/provider/context-transfer-file.ts'
import { buildPromptPlan } from '../../../src/provider/prompt.ts'
import { purposePolicy } from '../../../src/provider/purpose-policy.ts'

function createBridgeMockAcpBin(dir: string): string {
  const scriptPath = join(dir, 'mock-acp-opt.mjs')
  const script = `
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let seq = 0;

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (process.env.MOCK_ACP_RECORD_DIR) {
    try { appendFileSync(process.env.MOCK_ACP_RECORD_DIR + '/calls.log', msg.method + ' ' + JSON.stringify(msg.params ?? {}) + '\\n'); } catch {}
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === 'session/new') {
    seq += 1;
    const cur = process.env.MOCK_ACP_CURRENT_MODEL;
    const models = cur ? { models: { currentModelId: cur, availableModels: [{ modelId: cur }] } } : {};
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-opt-' + seq, ...models } });
    return;
  }
  if (msg.method === 'session/resume') {
    const cur = process.env.MOCK_ACP_CURRENT_MODEL;
    const models = cur ? { models: { currentModelId: cur, availableModels: [{ modelId: cur }] } } : {};
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, ...models } });
    return;
  }
  if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/set_config_option' || msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const bridgeUrl = process.env.MOCK_BRIDGE_URL;
    const bridgeToken = process.env.MOCK_BRIDGE_TOKEN;
    const route = process.env.DSH_MCP_ROUTE || '';
    let toolStatus = 'no-bridge';
    if (bridgeUrl && bridgeToken) {
      const toolsRes = await fetch(bridgeUrl + '/tools', {
        headers: { authorization: 'Bearer ' + bridgeToken, 'x-dsh-route': route },
      });
      const toolsJson = await toolsRes.json();
      const callRes = await fetch(bridgeUrl + '/call', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bridgeToken, 'x-dsh-route': route, 'content-type': 'application/json' },
        body: JSON.stringify({ dshName: 'ping_tool', arguments: {} }),
      });
      const callJson = await callRes.json();
      toolStatus = 'tools=' + (toolsJson.tools?.length ?? 0) + ',call=' + callRes.status + ',ok=' + Boolean(callJson.ok);
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: toolStatus } } },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 80, outputTokens: 10 } },
    });
  }
});
`
  writeFileSync(scriptPath, script, 'utf8')
  if (process.platform === 'win32') {
    const cmdPath = join(dir, 'mock-acp-opt.cmd')
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8')
    return cmdPath
  }
  const shPath = join(dir, 'mock-acp-opt.sh')
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 })
  return shPath
}

function makeSlot(): AttemptSlot {
  return {
    releaseOnce: () => {},
    armHandoff: () => ({ onFirstEvent: () => {}, dispose: () => {}, released: () => false, timedOut: () => false }),
  }
}

async function waitSettled(rec: { isSettled: boolean; whenSettled(): Promise<unknown> }): Promise<void> {
  if (!rec.isSettled) await rec.whenSettled()
}

async function closeProcAndWait(proc: AcpProcess): Promise<void> {
  if (!proc.isAlive()) {
    proc.close()
    return
  }
  const exited = once(proc, 'exit').catch(() => undefined)
  proc.close()
  await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))])
}

test('multi-turn mcpBridge session reuses 1 AcpProcess across changing bridgeRoutes and revokes access after turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-opt-reuse-'))
  const bin = createBridgeMockAcpBin(dir)
  const store = new SessionStore(join(dir, 'sessions.json'))
  const runs = new RunRegistry()
  const steps = new BridgeSteps()
  const schema = { name: 'ping_tool', description: 'ping', parameters: { type: 'object' } }
  const agent = { id: 'sess-reuse', status: 'running', session: { id: 'sess-reuse' } }
  const ctx = {
    get: (k: string) => (k === 'agents' ? { get: (id: unknown) => (String(id) === agent.id ? agent : undefined) } : undefined),
  } as unknown as Context

  const bridge = await startMcpBridge({
    bridgeScript: '/nonexistent/bridge.mjs',
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    tools: () => ({
      schemas: () => [schema],
      execute: async (input) => ({
        results: [{ callId: input.calls[0]!.id, result: { content: [{ type: 'text', text: 'pong' }] } }],
      }),
    }),
  })
  const logs: string[] = []
  const spawned: AcpProcess[] = []
  const pool = new AcpSessionPool({
    bin: () => bin,
    cfg: () => defaultConfig(),
    log: (m) => logs.push(m),
    strays: null,
    createProcess: (opts) => {
      const p = new AcpProcess(opts)
      spawned.push(p)
      return p
    },
  })
  const prevUrl = process.env.MOCK_BRIDGE_URL
  const prevToken = process.env.MOCK_BRIDGE_TOKEN
  process.env.MOCK_BRIDGE_URL = bridge.url
  process.env.MOCK_BRIDGE_TOKEN = bridge.token
  try {
    const deps: AttemptDeps = {
      acquire: async () => () => {},
      runs,
      store,
      log: (m) => logs.push(m),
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
      bindBridgeRoute: (p, s) => bridge.bindProcessRoute(p, s),
    }

    const runBridgeTurn = async (turnKey: string, prompt: string) => {
      const ac = new AbortController()
      steps.capture({ agent, signal: ac.signal, toolStep: { declarations: [schema] } } as never)
      const lease = enterHostStep(ctx, steps, { sessionId: agent.id, signal: ac.signal, tools: [schema] }, 'dsh-tools', () => bridge.noteToolsChanged())!
      const route = lease.bind(turnKey)
      try {
        const binding = store.get(agent.id)
        let resultText = ''
        const input: AttemptInput = {
          bridgeRoute: route,
          cfg: { ...defaultConfig(), mcpBridge: true, transport: 'acp', suppressAgyAutoUpdate: false },
          bin,
          permissionMode: 'skip',
          sessionKey: agent.id,
          workspaceRoot: dir,
          isAux: false,
          account: undefined,
          prompt,
          model: 'gemini-4-neon',
          activeModel: 'gemini-4-neon',
          effort: '',
          addDirs: [],
          persistBinding: true,
          binding,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] } as unknown as Message],
          newlySentImageIds: [],
          sessionAccountKey: agent.id,
          family: 'google',
          signal: undefined,
          agyOnEvent: (ev) => { if (ev.kind === 'result') resultText = ev.response },
        }
        const rec = await runAcpAttempt(pool, deps, input, makeSlot())
        assert.ok(rec !== null)
        await waitSettled(rec)
        return { route, text: resultText }
      } finally {
        lease.close()
      }
    }

    const t1 = await runBridgeTurn('turn-1', 'first')
    assert.equal(t1.text, 'tools=1,call=200,ok=true')
    assert.equal(pool.status().activeProcesses, 1)
    assert.ok(pool.status().keys[0]?.includes('|session:'))

    const t2 = await runBridgeTurn('turn-2', 'second')
    assert.notEqual(t2.route, t1.route, 'turn 2 must use a distinct step route token')
    assert.equal(t2.text, 'tools=1,call=200,ok=true', 'reused process route must resolve turn 2 step via alias')
    assert.equal(pool.status().activeProcesses, 1, 'same DSH session must keep exactly 1 AcpProcess')
    assert.ok(logs.some((l) => l.includes('[cache]') && l.includes('status=cached')), 'turn 2 must hit cached session without rebuild')
    assert.equal(logs.some((l) => l.includes('could not be restored')), false)

    const toolsAfter = await fetch(bridge.url + '/tools', {
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': t1.route },
    })
    assert.equal(toolsAfter.status, 200)
    const toolsAfterJson = (await toolsAfter.json()) as { tools: unknown[]; reason?: string }
    assert.deepEqual(toolsAfterJson.tools, [])
    assert.equal(toolsAfterJson.reason, 'no-step-binding')

    const callAfter = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'x-dsh-route': t1.route, 'content-type': 'application/json' },
      body: JSON.stringify({ dshName: 'ping_tool', arguments: {} }),
    })
    assert.equal(callAfter.status, 403)
  } finally {
    if (prevUrl === undefined) delete process.env.MOCK_BRIDGE_URL
    else process.env.MOCK_BRIDGE_URL = prevUrl
    if (prevToken === undefined) delete process.env.MOCK_BRIDGE_TOKEN
    else process.env.MOCK_BRIDGE_TOKEN = prevToken
    const exits = spawned.map((p) => (p.isAlive() ? once(p, 'exit').catch(() => undefined) : Promise.resolve()))
    pool.dispose()
    await Promise.race([Promise.all(exits), new Promise((r) => setTimeout(r, 1500))])
    await bridge.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

test('buildPromptPlan does not re-inject System instructions after prefixFilesExpireAt expires', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-opt-prompt-'))
  const store = new SessionStore(join(dir, 'sessions.json'))
  try {
    const cfg = { ...defaultConfig(), forwardSystemPrompt: true, cloakSystemPrompt: false }
    const systemText = 'Stable DSH system policy.'
    const systemHash = createHash('sha256').update(systemText).digest('hex')
    store.set('sess-exp', {
      conversationId: 'conv-1',
      lastMessageCount: 1,
      updatedAt: Date.now(),
      model: 'gemini-4-neon',
      sentSystemHash: systemHash,
      prefixFilesExpireAt: Date.now() - 60_000,
    })
    const options = {
      model: 'gemini-4-neon',
      system: systemText,
      sessionId: 'sess-exp',
      messages: [
        { role: 'assistant', content: [{ type: 'text', text: 'earlier reply' }] },
        { role: 'user', content: [{ type: 'text', text: 'follow-up question' }] },
      ] as unknown as Message[],
    }
    const callCtx = resolveCallContext({ options: options as never, cfg, bin: 'agy', warnOnce: () => {} })
    const plan = await buildPromptPlan({
      options: options as never,
      cfg,
      ctx: callCtx,
      policy: purposePolicy(callCtx),
      account: undefined,
      model: 'gemini-4-neon',
      activeModel: 'gemini-4-neon',
      deps: {
        store,
        getActiveRun: () => undefined,
        recentlyCompactedSessions: new Map(),
        deliverContext: async () => '',
      },
    })
    assert.equal(plan.prompt, 'follow-up question')
    assert.doesNotMatch(plan.prompt, /System instructions:/)
    assert.equal(plan.nextPrefixFilesExpireAt, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})

test('writeContextTransferFile uses deterministic sha256 path and refreshes mtime on hit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-opt-ctxfile-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const p1 = await writeContextTransferFile('sess-det', 'deterministic payload')
    assert.ok(p1 !== null)
    assert.match(basename(p1), /^[0-9a-f]{64}\.md$/)
    assert.equal(readFileSync(p1, 'utf8'), 'deterministic payload')

    const old = new Date(Date.now() - 120_000)
    utimesSync(p1, old, old)
    const mtimeBefore = statSync(p1).mtimeMs

    const p2 = await writeContextTransferFile('sess-det', 'deterministic payload')
    assert.equal(p2, p1)
    assert.ok(statSync(p1).mtimeMs > mtimeBefore)

    const p3 = await writeContextTransferFile('sess-other', 'deterministic payload')
    assert.ok(p3 !== null && p3 !== p1)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})

test('restoreAcpSession succeeds when session/load emits first replay event after 400ms', async () => {
  let listener: ((u: Record<string, unknown>) => void) | undefined
  let closed = false
  let timer: NodeJS.Timeout | undefined
  const host: AcpSessionOpsHost = {
    request: async (method) => {
      if (method === 'session/resume') throw new Error('-32603 resume unsupported')
      if (method === 'session/load') {
        timer = setTimeout(() => {
          listener?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } })
        }, 400)
        return { sessionId: 'slow-load-sid' }
      }
      return {}
    },
    subscribeSession: (_sid, cb) => {
      listener = cb
      return () => { listener = undefined }
    },
    rememberModels: () => {},
    closeSession: async () => { closed = true },
    sessionModelsFor: () => undefined,
  }
  const startedAt = Date.now()
  try {
    const restored = await restoreAcpSession(host, 'slow-load-sid', '/ws')
    const elapsed = Date.now() - startedAt
    assert.deepEqual(restored, { sessionId: 'slow-load-sid', status: 'loaded' })
    assert.equal(closed, false)
    assert.ok(elapsed < 1400, `should exit promptly after replay, took ${elapsed}ms`)
  } finally {
    if (timer) clearTimeout(timer)
  }
})

test('AcpProcess.openSession skips redundant model/effort RPCs when models.currentModelId already matches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-opt-curmodel-'))
  const bin = createBridgeMockAcpBin(dir)
  const proc = new AcpProcess({
    bin,
    cwd: dir,
    permissionMode: 'skip',
    preemptAutoUpdate: false,
    env: { ...process.env, MOCK_ACP_RECORD_DIR: dir, MOCK_ACP_CURRENT_MODEL: 'gemini-4-hydrogen-xhigh' },
  })
  try {
    const opened = await proc.openSession({ cwd: dir, model: 'gemini-4-hydrogen', effort: 'xhigh', mode: 'skip' })
    assert.equal(opened.sessionId, 'acp-opt-1')
    const calls = readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n')
    assert.equal(calls.filter((l) => l.startsWith('session/set_model')).length, 0)
    assert.equal(calls.filter((l) => l.startsWith('session/set_config_option')).length, 0)
  } finally {
    await closeProcAndWait(proc)
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

test('reportAcpCacheTurn logs status and actual observed model and attributes seat switches', () => {
  cacheMetrics.reset()
  const logs: string[] = []
  const store = { all: () => ({}) } as unknown as SessionStore
  const deps = { store, log: (m: string) => logs.push(m) } as unknown as AttemptDeps
  const baseInput = {
    sessionKey: 'sess-orch',
    sessionAccountKey: 'sess-orch:a1',
    model: 'gemini-pro-orchestrator',
    binding: { conversationId: 'c1', lastMessageCount: 1, updatedAt: Date.now(), model: 'gemini-pro-orchestrator' },
  } as unknown as AttemptInput

  reportAcpCacheTurn({
    deps,
    input: baseInput,
    sessionStatus: 'created',
    lastUsage: { input_tokens: 1000, cache_read_tokens: 0, output_tokens: 100 },
    envelopeUsage: undefined,
    selfHealed: false,
    observedModel: 'gemini-pro-orchestrator-neon',
  })
  reportAcpCacheTurn({
    deps,
    input: baseInput,
    sessionStatus: 'cached',
    lastUsage: { input_tokens: 500, cache_read_tokens: 500, output_tokens: 50 },
    envelopeUsage: undefined,
    selfHealed: false,
    observedModel: 'gemini-4-hydrogen',
  })

  assert.match(logs[0] ?? '', /status=created model=gemini-pro-orchestrator-neon/)
  assert.match(logs[1] ?? '', /reason=model-switch status=cached model=gemini-4-hydrogen/)
})

test('bridge.mjs suppresses list_changed on no-step-binding and identical routed turns, emits on real tool diff', async () => {
  const steps = new BridgeSteps()
  const toolA = { name: 'tool_a', description: 'A', parameters: { type: 'object' } }
  const toolB = { name: 'tool_b', description: 'B', parameters: { type: 'object' } }
  const agent = { id: 'sess-bridge-debounce', status: 'running', session: { id: 'sess-bridge-debounce' } }
  const ctx = {
    get: (k: string) => (k === 'agents' ? { get: (id: unknown) => (String(id) === agent.id ? agent : undefined) } : undefined),
  } as unknown as Context

  const bridge = await startMcpBridge({
    bridgeScript: resolve('src/host/bridge.mjs'),
    allowlist: () => '',
    resolveStep: (t) => steps.resolve(t),
    tools: () => ({ schemas: () => [toolA, toolB], execute: async () => ({ results: [] }) }),
  })

  const bindTurn = (bindKey: string, schemas: Array<typeof toolA>) => {
    const ac = new AbortController()
    steps.capture({ agent, signal: ac.signal, toolStep: { declarations: schemas } } as never)
    const lease = enterHostStep(ctx, steps, { sessionId: agent.id, signal: ac.signal, tools: schemas }, 'dsh-tools', () => bridge.noteToolsChanged())!
    const route = lease.bind(bindKey)
    return { lease, route }
  }

  const turn1 = bindTurn('t1', [toolA])
  const processRoute = turn1.route
  const child = spawn(process.execPath, [resolve('src/host/bridge.mjs')], {
    env: { ...process.env, DSH_MCP_URL: bridge.url, DSH_MCP_TOKEN: bridge.token, DSH_MCP_ROUTE: processRoute },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const received: Array<Record<string, unknown>> = []
  child.stdout!.setEncoding('utf8')
  let buf = ''
  child.stdout!.on('data', (chunk: string) => {
    buf += chunk
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      try { received.push(JSON.parse(line) as Record<string, unknown>) } catch { /* ignore */ }
    }
  })
  const send = (obj: unknown) => child.stdin!.write(JSON.stringify(obj) + '\n')
  const waitMsg = async (pred: (m: Record<string, unknown>) => boolean, ms = 3000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      const hit = received.find(pred)
      if (hit) return hit
      await new Promise((r) => setTimeout(r, 20))
    }
    throw new Error('timeout waiting for bridge message; got=' + JSON.stringify(received))
  }
  const listChangedCount = () => received.filter((m) => m.method === 'notifications/tools/list_changed').length

  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    await waitMsg((m) => m.id === 1)
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const initialList = await waitMsg((m) => m.id === 2)
    assert.equal(((initialList.result as { tools: unknown[] }).tools).length, 1)
    await new Promise((r) => setTimeout(r, 150))

    // 1) Turn 1 ends -> no-step-binding epoch bump must NOT emit list_changed.
    turn1.lease.close()
    bridge.noteToolsChanged()
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(listChangedCount(), 0, 'no-step-binding must not emit notifications/tools/list_changed')

    // 2) Turn 2 rebinds with a new stepRoute and identical toolset -> must NOT emit list_changed.
    const turn2 = bindTurn('t2', [toolA])
    const unbind2 = bridge.bindProcessRoute(processRoute, turn2.route)
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(listChangedCount(), 0, 'identical routed toolset must not emit redundant list_changed')
    unbind2()
    turn2.lease.close()

    // 3) Turn 3 rebinds with a genuinely changed toolset -> MUST emit list_changed immediately.
    const turn3 = bindTurn('t3', [toolA, toolB])
    const unbind3 = bridge.bindProcessRoute(processRoute, turn3.route)
    try {
      await waitMsg((m) => m.method === 'notifications/tools/list_changed', 2000)
      assert.equal(listChangedCount(), 1)
    } finally {
      unbind3()
      turn3.lease.close()
    }
  } finally {
    const exited = once(child, 'exit').catch(() => undefined)
    child.stdin!.end()
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))])
    if (child.exitCode === null) child.kill()
    await bridge.close()
  }
})

test('runAcpPrompt skips 500ms tailer spin wait when usage_update already flushed transcript sample', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-opt-tailer-fast-'))
  const sid = 'acp-fast-tailer-1'
  const transcriptDir = join(dir, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
  mkdirSync(transcriptDir, { recursive: true })
  const transcriptFile = join(transcriptDir, 'transcript.jsonl')
  writeFileSync(transcriptFile, '', 'utf8')

  const store = new SessionStore(join(dir, 'sessions.json'))
  const runs = new RunRegistry()
  let promptResolvedAt = 0
  const fakeProc = {
    pid: 99999,
    processRoute: undefined,
    isAlive: () => true,
    isBusy: false,
    hasActivePrompt: () => false,
    hasPendingPromptFor: () => false,
    hasOpenSession: () => true,
    sessionCount: 1,
    lastUsedAt: Date.now(),
    advertisedCommands: [],
    advertisedModelIds: [],
    observedPlanTier: undefined,
    supportsImageBlocks: false,
    logFilePath: null,
    stderrOffset: () => 0,
    readStderrSince: () => '',
    setPermissionHandler: () => () => {},
    setPermissionDenier: () => () => {},
    cancelSession: () => {},
    openSession: async () => ({ sessionId: sid, status: 'created' as const, resumeFailed: false }),
    prompt: async (opts: { onUpdate?: (u: Record<string, unknown>) => void }) => {
      opts.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fast reply' } })
      appendFileSync(
        transcriptFile,
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 120,
          cache_read_tokens: 880,
          output_tokens: 25,
          model: 'gemini-4-neon',
        }) + '\n',
        'utf8',
      )
      opts.onUpdate?.({ sessionUpdate: 'usage_update', used: 1000, size: 1_000_000 })
      promptResolvedAt = Date.now()
      return { stopReason: 'end_turn', usage: { inputTokens: 9999, cachedReadTokens: 0, outputTokens: 25 } }
    },
    on: () => {},
    once: () => {},
    close: () => {},
  } as unknown as AcpProcess

  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    strays: null,
    createProcess: () => fakeProc,
  })
  try {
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
    }
    const input: AttemptInput = {
      cfg: { ...defaultConfig(), transport: 'acp', suppressAgyAutoUpdate: false },
      bin: 'agy',
      permissionMode: 'skip',
      sessionKey: 'sess-fast-tailer',
      workspaceRoot: dir,
      isAux: false,
      account: { id: 'acc-1', alias: 'a1', email: 'a1@example.com', enabled: true, dir, createdAt: 1, cooldowns: {}, quotas: {} },
      prompt: 'hi',
      model: 'gemini-4-neon',
      activeModel: 'gemini-4-neon',
      effort: '',
      addDirs: [],
      persistBinding: true,
      binding: undefined,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as unknown as Message],
      newlySentImageIds: [],
      sessionAccountKey: 'sess-fast-tailer:acc-1',
      family: 'google',
      signal: undefined,
      agyOnEvent: undefined,
    }
    const rec = await runAcpAttempt(pool, deps, input, makeSlot())
    assert.ok(rec !== null)
    await waitSettled(rec)
    const settleElapsedMs = Date.now() - promptResolvedAt
    let capturedCacheRead: number | undefined
    for (let i = 0; ; i++) {
      const ev = rec.eventAt(i)
      if (!ev) break
      if (ev.kind === 'step' && ev.stepKey === 'transcript-1') capturedCacheRead = ev.usage?.cache_read_tokens
    }
    assert.equal(capturedCacheRead, 880, 'transcript sample must be captured')
    assert.ok(settleElapsedMs < 250, `must skip 500ms spin wait when already flushed; took ${settleElapsedMs}ms`)
  } finally {
    pool.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})

test('AcpSessionPool isolates distinct DSH_MCP_ROUTE callers even when ambient env.DSH_MCP_SESSION is set', () => {
  const pool = new AcpSessionPool({
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    strays: null,
    createProcess: () => ({
      isAlive: () => true,
      isBusy: false,
      hasOpenSession: () => false,
      sessionCount: 0,
      lastUsedAt: 0,
      once: () => {},
      on: () => {},
      close: () => {},
    }) as never,
  })
  try {
    const p1 = pool.acquireProcess({
      bin: 'agy',
      cwd: '/ws',
      mode: 'skip',
      sandbox: false,
      agent: '',
      env: { DSH_MCP_SESSION: 'ambient-parent-session', DSH_SESSION_ID: 'ambient-parent-session', DSH_MCP_ROUTE: 'route-owner-a' },
    })
    const p2 = pool.acquireProcess({
      bin: 'agy',
      cwd: '/ws',
      mode: 'skip',
      sandbox: false,
      agent: '',
      env: { DSH_MCP_SESSION: 'ambient-parent-session', DSH_SESSION_ID: 'ambient-parent-session', DSH_MCP_ROUTE: 'route-owner-b' },
    })
    assert.notEqual(p1, p2, 'ambient DSH_MCP_SESSION without explicit sessionKey must not collapse distinct routes')
    const keys = pool.status().keys
    assert.equal(keys.length, 2)
    assert.ok(keys.every((k) => k.includes('|scope:') && !k.includes('|session:')))
  } finally {
    pool.dispose()
  }
})
