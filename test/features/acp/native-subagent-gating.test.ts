// Issue #258: nativeSubagents=false policy enforcement (prompt directive,
// ACP permission denial even in skip mode, and single-shot tool warning).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultConfig, type AgyEvent } from '../../../src/common/types.ts'
import { isRestrictedNativeSubagentTool, NATIVE_SUBAGENTS_DISABLED_NOTICE } from '../../../src/common/subagent-policy.ts'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { bindAcpPermissionBridge, maybeWarnRestrictedSubagent } from '../../../src/features/acp/turn-format.ts'
import { buildPromptPlan } from '../../../src/provider/prompt.ts'
import { resolveCallContext } from '../../../src/provider/call-context.ts'
import { purposePolicy } from '../../../src/provider/purpose-policy.ts'

test('isRestrictedNativeSubagentTool blocks built-in subagent tools but never mcp_* bridged tools', () => {
  for (const name of ['invoke_subagent', 'define_subagent', 'manage_subagents', 'browser_subagent', ' Invoke_Subagent ']) {
    assert.equal(isRestrictedNativeSubagentTool(name), true, `${name} must be restricted`)
  }
  for (const ok of ['read_file', 'mcp_dsh_invoke_subagent', 'mcp__dsh__browser_subagent', '']) {
    assert.equal(isRestrictedNativeSubagentTool(ok), false, `${ok} must remain allowed`)
  }
})

test('buildPromptPlan injects NATIVE_SUBAGENTS_DISABLED_NOTICE only on non-aux turns when nativeSubagents=false', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-subagent-prompt-'))
  try {
    const cfg = { ...defaultConfig(), nativeSubagents: false }
    const deps = {
      runs: {} as never,
      pool: undefined,
      store: { get: () => undefined, set: () => {}, delete: () => {} } as never,
      getActiveRun: () => undefined,
      recentlyCompactedSessions: { consume: () => undefined } as never,
      deliverContext: { deliver: async () => undefined } as never,
    } as never
    const baseOpts = { messages: [{ role: 'user', content: 'Delegate this carefully' }] } as never
    const mainCtx = resolveCallContext({ options: baseOpts, cfg, bin: 'agy', warnOnce: () => {}, cwd: dir })
    const mainPlan = await buildPromptPlan({
      options: baseOpts,
      cfg,
      ctx: mainCtx,
      policy: purposePolicy(mainCtx),
      account: undefined,
      model: 'gemini-3-flash',
      activeModel: 'gemini-3-flash',
      deps,
    })
    assert.ok(mainPlan.prompt.includes(NATIVE_SUBAGENTS_DISABLED_NOTICE), 'foreground prompt must carry disabled notice')

    const auxOpts = { messages: [{ role: 'user', content: 'Delegate this carefully' }], purpose: 'session-title' } as never
    const auxCtx = resolveCallContext({ options: auxOpts, cfg, bin: 'agy', warnOnce: () => {}, cwd: dir })
    const auxPlan = await buildPromptPlan({
      options: auxOpts,
      cfg,
      ctx: auxCtx,
      policy: purposePolicy(auxCtx),
      account: undefined,
      model: 'gemini-3-flash',
      activeModel: 'gemini-3-flash',
      deps,
    })
    assert.equal(auxPlan.prompt.includes(NATIVE_SUBAGENTS_DISABLED_NOTICE), false, 'aux turns stay clean')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AcpProcess + bindAcpPermissionBridge denies restricted subagent tools even in skip mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-deny-subagent-'))
  try {
    const fakeServer = join(dir, 'acp-perm-test.mjs')
    writeFileSync(
      fakeServer,
      `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const outcomes = []
let promptRpcId = null
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sid-1' } }) + '\\n')
  } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
  } else if (msg.method === 'session/prompt') {
    promptRpcId = msg.id
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: 101, method: 'session/request_permission',
      params: { sessionId: 'sid-1', toolCall: { toolCallId: 'c1', name: 'invoke_subagent' }, options: [{ optionId: 'allow-1', kind: 'allow_always' }, { optionId: 'deny-1', kind: 'reject_once' }] },
    }) + '\\n')
  } else if (msg.id === 101) {
    outcomes.push({ callId: 'c1', optionId: msg.result.outcome.optionId })
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: 102, method: 'session/request_permission',
      params: { sessionId: 'sid-1', toolCall: { toolCallId: 'c2', name: 'mcp_dsh_invoke_subagent' }, options: [{ optionId: 'allow-2', kind: 'allow_always' }, { optionId: 'deny-2', kind: 'reject_once' }] },
    }) + '\\n')
  } else if (msg.id === 102) {
    outcomes.push({ callId: 'c2', optionId: msg.result.outcome.optionId })
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'end_turn', outcomes } }) + '\\n')
  }
})
`,
      'utf8',
    )
    const proc = new AcpProcess({
      bin: fakeServer,
      cwd: dir,
      permissionMode: 'skip',
      preemptAutoUpdate: false,
      logFile: join(dir, 'acp.log'),
    })
    try {
      await proc.ensureInitialized()
      const opened = await proc.openSession({ cwd: dir, mode: 'skip' })
      const unbind = bindAcpPermissionBridge(
        proc,
        opened.sessionId,
        { permissionMode: 'skip', sessionKey: 'sess-1', signal: undefined, isAux: false, cfg: { nativeSubagents: false } },
        {},
      )
      try {
        const res = await proc.prompt({ sessionId: opened.sessionId, text: 'test', timeoutMs: 5_000, onUpdate: () => {} })
        assert.deepEqual(res.outcomes, [
          { callId: 'c1', optionId: 'deny-1' },
          { callId: 'c2', optionId: 'allow-2' },
        ])
      } finally {
        unbind()
      }
    } finally {
      await proc.closeGracefully(1_000)
    }
  } finally {
    const deadline = Date.now() + 5_000
    for (;;) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
        break
      } catch (e) {
        const code = (e as { code?: string }).code
        if (Date.now() >= deadline || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY')) throw e
        await new Promise((r) => setTimeout(r, 100))
      }
    }
  }
})

test('maybeWarnRestrictedSubagent records one visible ERROR step and deduplicates repeats', () => {
  const events: AgyEvent[] = []
  const logs: string[] = []
  const rec = { append: (ev: AgyEvent) => { events.push(ev) } }
  let warned = maybeWarnRestrictedSubagent('read_file', rec, false, (m) => logs.push(m))
  assert.equal(warned, false)
  assert.equal(events.length, 0)

  warned = maybeWarnRestrictedSubagent('browser_subagent', rec, warned, (m) => logs.push(m))
  assert.equal(warned, true)
  assert.equal(events.length, 1)
  const ev = events[0]
  assert.ok(ev?.kind === 'step')
  assert.equal(ev.stepKey, 'acp-native-subagent-disabled')
  assert.equal(ev.state, 'ERROR')
  assert.match(ev.text, /browser_subagent/)
  assert.equal(logs.length, 1)

  warned = maybeWarnRestrictedSubagent('invoke_subagent', rec, warned, (m) => logs.push(m))
  assert.equal(events.length, 1, 'must warn once per turn')
})
