// Issue #468: nativeUpdateSteps=false policy enforcement (prefer DSH Timeline over
// native AGY update_steps via prompt directive, combined ACP permission denial
// including skip mode, single-shot warning, config/env/HTTP + UI coverage).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import '../../helpers/client-render.ts'
import { React, renderToStaticMarkup } from '../../helpers/client-render.ts'

import { defaultConfig, type AgyEvent } from '../../../src/common/types.ts'
import { resolveConfig } from '../../../src/common/config.ts'
import {
  isRestrictedNativeStepTool,
  NATIVE_UPDATE_STEPS_DISABLED_NOTICE,
} from '../../../src/common/subagent-policy.ts'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { bindAcpPermissionBridge, maybeWarnRestrictedStep } from '../../../src/features/acp/turn-format.ts'
import { buildPromptPlan } from '../../../src/provider/prompt.ts'
import { resolveCallContext } from '../../../src/provider/call-context.ts'
import { purposePolicy } from '../../../src/provider/purpose-policy.ts'
import { validateConfigValue } from '../../../src/transport/http/routes/config.ts'
import { en } from '../../../src/client/locales/en.ts'
import { zh } from '../../../src/client/locales/zh.ts'
import { es } from '../../../src/client/locales/es.ts'
import { ptBR } from '../../../src/client/locales/ptBR.ts'
import { RuntimeControlsSection } from '../../../src/client/sections/RuntimeControlsRows.ts'

const createElement = (React as { createElement: (type: unknown, props?: unknown) => unknown }).createElement

test('isRestrictedNativeStepTool blocks only unprefixed native update_steps, never bridged or timeline tools', () => {
  for (const bad of ['update_steps', ' Update_Steps ', 'UPDATE_STEPS']) {
    assert.equal(isRestrictedNativeStepTool(bad), true, `${bad} must be restricted`)
  }
  for (const ok of ['read_file', 'todo_write', 'timeline_tree', 'timeline_tasks', 'mcp_update_steps', 'mcp_dsh_update_steps', 'mcp__dsh__update_steps', '']) {
    assert.equal(isRestrictedNativeStepTool(ok), false, `${ok} must remain allowed`)
  }
})

test('buildPromptPlan keeps default prompt unchanged and injects NATIVE_UPDATE_STEPS_DISABLED_NOTICE only when opted out on non-aux turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-update-steps-prompt-'))
  try {
    const deps = {
      runs: {} as never,
      pool: undefined,
      store: { get: () => undefined, set: () => {}, delete: () => {} } as never,
      getActiveRun: () => undefined,
      recentlyCompactedSessions: { consume: () => undefined } as never,
      deliverContext: { deliver: async () => undefined } as never,
    } as never
    const makePlan = async (cfg: ReturnType<typeof defaultConfig>, purpose?: string) => {
      const options = { messages: [{ role: 'user', content: 'Plan the release' }], ...(purpose ? { purpose } : {}) } as never
      const ctx = resolveCallContext({ options, cfg, bin: 'agy', warnOnce: () => {}, cwd: dir })
      return buildPromptPlan({
        options, cfg, ctx, policy: purposePolicy(ctx), account: undefined,
        model: 'gemini-3-flash', activeModel: 'gemini-3-flash', deps,
      })
    }

    const defaultPlan = await makePlan(defaultConfig())
    assert.equal(defaultPlan.prompt.includes(NATIVE_UPDATE_STEPS_DISABLED_NOTICE), false)
    assert.equal(defaultPlan.prompt.includes('update_steps is DISABLED'), false, 'default=true must not alter existing prompt bytes')

    const disabledCfg = { ...defaultConfig(), nativeUpdateSteps: false }
    const disabledPlan = await makePlan(disabledCfg)
    assert.ok(disabledPlan.prompt.includes(NATIVE_UPDATE_STEPS_DISABLED_NOTICE), 'opt-out foreground turn injects timeline preference directive')
    assert.ok(NATIVE_UPDATE_STEPS_DISABLED_NOTICE.includes('timeline_*'))

    const auxPlan = await makePlan(disabledCfg, 'session-title')
    assert.equal(auxPlan.prompt.includes(NATIVE_UPDATE_STEPS_DISABLED_NOTICE), false, 'aux turns stay clean')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bindAcpPermissionBridge merges nativeSubagents and nativeUpdateSteps into a single non-overwriting permissionDenier', () => {
  const deniers: Array<(toolName: string) => boolean> = []
  const fakeProc = {
    setPermissionDenier: (_sid: string, fn: (toolName: string) => boolean) => {
      deniers.push(fn)
      return () => {}
    },
    setPermissionHandler: () => () => {},
  }
  const unbind = bindAcpPermissionBridge(
    fakeProc,
    'sid-combo',
    { permissionMode: 'skip', sessionKey: 'sess-combo', signal: undefined, isAux: false, cfg: { nativeSubagents: false, nativeUpdateSteps: false } },
    {},
  )
  assert.equal(deniers.length, 1, 'only one combined denier registered so predicates never overwrite each other')
  assert.equal(deniers[0]!('invoke_subagent'), true)
  assert.equal(deniers[0]!('update_steps'), true)
  assert.equal(deniers[0]!('mcp_dsh_invoke_subagent'), false)
  assert.equal(deniers[0]!('mcp_dsh_update_steps'), false)
  assert.equal(deniers[0]!('timeline_tree'), false)
  unbind()
})

test('real ACP session in skip mode denies native update_steps while allowing timeline_*/bridged tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-deny-steps-'))
  try {
    const fakeServer = join(dir, 'acp-steps-perm-test.mjs')
    writeFileSync(
      fakeServer,
      `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const outcomes = []
let promptRpcId = null
let step = 0
const calls = [
  ['c1', 'update_steps', 'deny-1'],
  ['c2', 'timeline_tree', 'allow-2'],
  ['c3', 'mcp_dsh-tools_update_steps', 'allow-3'],
]
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n')
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sid-steps' } }) + '\\n')
  } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
  } else if (msg.method === 'session/prompt') {
    promptRpcId = msg.id
    const [cid, tool] = calls[0]
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 201, method: 'session/request_permission',
      params: { sessionId: 'sid-steps', toolCall: { toolCallId: cid, name: tool }, options: [{ optionId: 'allow-1', kind: 'allow_once' }, { optionId: 'deny-1', kind: 'reject_once' }] } }) + '\\n')
  } else if (msg.id >= 201 && msg.id <= 203) {
    const i = msg.id - 201
    outcomes.push({ callId: calls[i][0], optionId: msg.result.outcome.optionId })
    const next = calls[i + 1]
    if (next) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 201 + i + 1, method: 'session/request_permission',
        params: { sessionId: 'sid-steps', toolCall: { toolCallId: next[0], name: next[1] }, options: [{ optionId: next[2], kind: 'allow_once' }, { optionId: 'deny-x', kind: 'reject_once' }] } }) + '\\n')
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'end_turn', outcomes } }) + '\\n')
    }
  }
})
`,
      'utf8',
    )
    const proc = new AcpProcess({
      bin: fakeServer, cwd: dir, permissionMode: 'skip', preemptAutoUpdate: false, logFile: join(dir, 'acp.log'),
    })
    try {
      await proc.ensureInitialized()
      const opened = await proc.openSession({ cwd: dir, mode: 'skip' })
      const unbind = bindAcpPermissionBridge(
        proc,
        opened.sessionId,
        { permissionMode: 'skip', sessionKey: 'sess-steps', signal: undefined, isAux: false, cfg: { nativeUpdateSteps: false } },
        {},
      )
      try {
        const res = await proc.prompt({ sessionId: opened.sessionId, text: 'test', timeoutMs: 5_000, onUpdate: () => {} })
        assert.deepEqual(res.outcomes, [
          { callId: 'c1', optionId: 'deny-1' },
          { callId: 'c2', optionId: 'allow-2' },
          { callId: 'c3', optionId: 'allow-3' },
        ])
      } finally {
        unbind()
      }
    } finally {
      await proc.closeGracefully(1_000)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('maybeWarnRestrictedStep records one visible warning step and ignores bridged/timeline tools', () => {
  const events: AgyEvent[] = []
  const rec = { append: (ev: AgyEvent) => { events.push(ev) } }
  let warned = maybeWarnRestrictedStep('timeline_tree', rec, false)
  assert.equal(warned, false)
  warned = maybeWarnRestrictedStep('mcp_dsh_update_steps', rec, warned)
  assert.equal(warned, false)
  warned = maybeWarnRestrictedStep('update_steps', rec, warned)
  assert.equal(warned, true)
  assert.equal(events.length, 1)
  const ev = events[0]
  assert.ok(ev?.kind === 'step')
  assert.equal(ev.stepKey, 'acp-native-update-steps-disabled')
  assert.equal(ev.state, 'ERROR')
  maybeWarnRestrictedStep('update_steps', rec, warned)
  assert.equal(events.length, 1)
})

test('nativeUpdateSteps config defaults true, env overrides, HTTP boolean validation, /config route, locales and settings row', () => {
  assert.equal(defaultConfig().nativeUpdateSteps, true)
  assert.equal(resolveConfig({}, { DSH_AGY_NATIVE_UPDATE_STEPS: 'false' }, {}).nativeUpdateSteps, false)
  assert.equal(resolveConfig({ nativeUpdateSteps: false }, {}, {}).nativeUpdateSteps, false)
  assert.equal(resolveConfig({ nativeUpdateSteps: false }, {}, { nativeUpdateSteps: true }).nativeUpdateSteps, true)
  assert.equal(validateConfigValue('nativeUpdateSteps', false), null)
  assert.equal(validateConfigValue('nativeUpdateSteps', true), null)
  assert.notEqual(validateConfigValue('nativeUpdateSteps', 'no'), null)

  for (const dict of [en, zh, es, ptBR] as Array<Record<string, string>>) {
    assert.ok(dict['config.nativeUpdateSteps'] && dict['config.nativeUpdateStepsDesc'])
  }
  const html = renderToStaticMarkup(createElement(RuntimeControlsSection as never, {
    t: (k: string) => k,
    status: { ...defaultConfig(), nativeUpdateSteps: false },
    loadingAction: null,
    setCfg: async () => {},
  }))
  assert.ok(html.includes('config.nativeUpdateSteps'), 'RuntimeControlsSection renders nativeUpdateSteps row')
})
