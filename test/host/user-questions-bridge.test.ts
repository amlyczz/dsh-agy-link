import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { mountBridgedPlanReviewFix } from '../../src/host/ask-bridge-mount.ts'
import { startMcpBridge, type ToolsServiceLike } from '../../src/host/mcp-bridge.ts'
import { RunRecording } from '../../src/host/recording.ts'
import {
  ASK_USER_QUESTION_SCHEMA,
  agyHooksConfigPath,
  formatAgyAskQuestionAnswer,
  hookCommandFor,
  hooksEntryKey,
  hooksRegistryTargets,
  normalizeAgyQuestions,
  pruneDeadHooksEntries,
  registerAskHooksConfig,
  sanitizeAskUserSchema,
  startAskQuestionBridge,
  teardownAskHooksState,
  writeHooksConfig,
  type AskHooksRegistryState,
  type AskQuestionSettledInfo,
  type DshQuestionItem,
} from '../../src/host/user-questions-bridge.ts'
import { EventMapper } from '../../src/provider/mapper/event-mapper.ts'

const here = dirname(fileURLToPath(import.meta.url))
const BRIDGE_SCRIPT = resolve(here, '../../dist/bridge.mjs')

function runHookProcess(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  stdinText: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveDone, reject) => {
    const child = spawn(process.execPath, [BRIDGE_SCRIPT, ...args], {
      env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.on('error', reject)
    child.on('close', (code) => resolveDone({ code, stdout: stdout.trim(), stderr: stderr.trim() }))
    child.stdin.end(stdinText)
  })
}

test('hooks-registry: resolves paths, formats platform commands, isolates ports, prunes dead PIDs, and restores bytes', async () => {
  assert.equal(
    agyHooksConfigPath('', '', { GEMINI_CLI_HOME: '/acc/home', HOME: '/user/home' }),
    join('/acc/home', '.gemini', 'config', 'hooks.json'),
  )
  assert.equal(
    agyHooksConfigPath('', '/tmp/custom/mcp_config.json', { HOME: '/user/home' }),
    join('/tmp/custom', 'hooks.json'),
  )
  assert.equal(agyHooksConfigPath('/explicit/hooks.json', '/tmp/mcp.json'), '/explicit/hooks.json')
  assert.deepEqual(
    hooksRegistryTargets({ hooksConfigPath: '', mcpConfigPath: '/tmp/h/mcp.json' }, ['/pool/a1'], (d) => ({ GEMINI_CLI_HOME: d })),
    [join('/tmp/h', 'hooks.json'), join('/pool/a1', '.gemini', 'config', 'hooks.json')],
  )

  const posixElectron = hookCommandFor('/opt/dsh/bridge.mjs', 5123, '/Applications/DSH', true, 'darwin', 4242)
  assert.match(posixElectron, /^ELECTRON_RUN_AS_NODE=1 '\/Applications\/DSH' '\/opt\/dsh\/bridge\.mjs' --hook-ask-question --port 5123 --pid 4242$/)
  const winElectron = hookCommandFor('C:\\dsh\\bridge.mjs', 5123, 'C:\\Program Files\\DSH.exe', true, 'win32', 4242)
  assert.match(winElectron, /^set "ELECTRON_RUN_AS_NODE=1" && "C:\\Program Files\\DSH\.exe" "C:\\dsh\\bridge\.mjs" --hook-ask-question --port 5123 --pid 4242$/)

  const dir = mkdtempSync(join(tmpdir(), 'agy-hooks-reg-'))
  try {
    const file = join(dir, 'hooks.json')
    const initial = JSON.stringify({
      'user-custom': { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: 'echo hi' }] }] },
      'dsh-agy-ask-9991': { PostToolUse: [{ matcher: 'ask_question', hooks: [{ command: 'node bridge.mjs --pid 99999991' }] }] },
    }, null, 2) + '\n'
    writeFileSync(file, initial)

    assert.equal(pruneDeadHooksEntries(file), 1, 'dead PID entry is pruned')
    const afterPrune = readFileSync(file, 'utf8')
    assert.equal('dsh-agy-ask-9991' in JSON.parse(afterPrune), false)

    const restoreA = writeHooksConfig(file, { bridgeScript: BRIDGE_SCRIPT, port: 4301 })
    const restoreB = writeHooksConfig(file, { bridgeScript: BRIDGE_SCRIPT, port: 4302 })
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600)
    }
    const both = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    assert.ok('user-custom' in both)
    assert.ok(hooksEntryKey(4301) in both)
    assert.ok(hooksEntryKey(4302) in both)

    restoreA()
    const onlyB = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    assert.equal(hooksEntryKey(4301) in onlyB, false)
    assert.ok(hooksEntryKey(4302) in onlyB)

    restoreB()
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), JSON.parse(afterPrune))

    // Idempotent state registration + created-file cleanup
    const freshFile = join(dir, 'fresh-hooks.json')
    const state: AskHooksRegistryState = {
      server: { bridgeScript: BRIDGE_SCRIPT, token: 'tk', url: 'http://127.0.0.1:4303', port: 4303, close: async () => undefined },
      restores: [],
    }
    registerAskHooksConfig(state, freshFile)
    registerAskHooksConfig(state, freshFile)
    assert.equal(state.restores.length, 1)
    await teardownAskHooksState(state)
    assert.equal(existsSync(freshFile), false, 'newly created hooks.json is removed when empty after teardown')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeAgyQuestions, formatAgyAskQuestionAnswer, and sanitizeAskUserSchema handle edge cases', () => {
  const { dshQuestions, cardQuestions } = normalizeAgyQuestions(JSON.stringify([
    { id: 'dup', question: 'Priority?', options: JSON.stringify(['P0', { label: 'P1, P2', description: 'Lower' }]), is_multi_select: true },
    { id: 'dup', Question: 'Free note?', Header: 'Note' },
  ]))
  assert.equal(dshQuestions.length, 2)
  assert.equal(dshQuestions[0]?.id, 'dup')
  assert.equal(dshQuestions[1]?.id, 'dup_2')
  assert.equal(dshQuestions[1]?.header, 'Note')
  assert.deepEqual(cardQuestions[0]?.options, ['P0', 'P1, P2'])

  const formatted = formatAgyAskQuestionAnswer(dshQuestions, {
    answers: [
      { id: 'dup', selected: ['P0', 'P1, P2'], custom: 'urgent' },
      { id: 'dup_2', selected: [] },
    ],
  })
  assert.equal(formatted, 'A1: P0; P1, P2; urgent\nA2: (skipped by user)')

  const withTimeout = {
    name: 'ask_user_question',
    description: 'Timed host tool',
    parameters: {
      type: 'object',
      required: ['questions', 'timeout'],
      properties: {
        questions: ASK_USER_QUESTION_SCHEMA.parameters.properties,
        timeout: { type: 'number', default: 120 },
      },
    },
  }
  const stripped = sanitizeAskUserSchema(withTimeout)
  assert.equal('timeout' in (stripped.parameters.properties as Record<string, unknown>), false)
  assert.deepEqual(stripped.parameters.required, ['questions'])
})

test('PostToolUse hook bridge: fast-exits on standalone/subagent runs and returns overwriteResult on root CLI sessions', async () => {
  const waits: Array<[string, boolean]> = []
  const settled: Array<[string, AskQuestionSettledInfo]> = []
  const captured: Array<{ questions: DshQuestionItem[]; agent: unknown }> = []

  const server = await startAskQuestionBridge({
    bridgeScript: BRIDGE_SCRIPT,
    userQuestions: () => ({
      ask: async (req) => {
        captured.push({ questions: req.questions, agent: req.agent })
        return {
          answers: [
            { id: req.questions[0]!.id, selected: ['Blue'] },
            { id: req.questions[1]!.id, selected: [], custom: 'CustomNote' },
          ],
        }
      },
    }),
    resolveAgent: (sid) => (sid === 'session-abc' ? { id: 'agent-abc' } : undefined),
    onInteractiveWait: (sid, active) => waits.push([sid, active]),
    onAskQuestionSettled: (sid, info) => settled.push([sid, info]),
  })

  try {
    const hookInput = JSON.stringify({
      conversationId: 'conv-root',
      rootConversationId: 'conv-root',
      stepIdx: 5,
      toolCall: {
        id: 'call_1',
        name: 'ask_question',
        args: {
          questions: [
            { question: 'Color?', options: ['Red', 'Blue'], is_multi_select: false },
            { question: 'Notes?', options: ['None'], is_multi_select: false },
          ],
        },
      },
    })

    // 1. Standalone terminal agy (no DSH_AGY_ASK_URL) -> fast `{}`
    const standalone = await runHookProcess(['--hook-ask-question', '--port', String(server.port)], { PATH: process.env.PATH }, hookInput)
    assert.equal(standalone.stdout, '{}')

    // 2. Sibling host port mismatch -> fast `{}`
    const wrongPort = await runHookProcess(
      ['--hook-ask-question', '--port', String(server.port + 1)],
      { PATH: process.env.PATH, DSH_AGY_ASK_URL: server.url, DSH_AGY_ASK_TOKEN: server.token },
      hookInput,
    )
    assert.equal(wrongPort.stdout, '{}')

    // 3. Subagent caller (conversationId !== rootConversationId) -> skipped `{}`
    const subagentRes = await runHookProcess(
      ['--hook-ask-question', '--port', String(server.port)],
      { PATH: process.env.PATH, DSH_AGY_ASK_URL: server.url, DSH_AGY_ASK_TOKEN: server.token, DSH_AGY_ASK_SESSION: 'abc' },
      JSON.stringify({ ...JSON.parse(hookInput), conversationId: 'conv-sub' }),
    )
    assert.equal(subagentRes.stdout, '{}')
    assert.equal(captured.length, 0)

    // 4. Root CLI session -> prompts DSH userQuestions and returns overwriteResult
    const ok = await runHookProcess(
      ['--hook-ask-question', '--port', String(server.port)],
      { PATH: process.env.PATH, DSH_AGY_ASK_URL: server.url, DSH_AGY_ASK_TOKEN: server.token, DSH_AGY_ASK_SESSION: 'abc' },
      hookInput,
    )
    assert.deepEqual(JSON.parse(ok.stdout), { overwriteResult: 'A1: Blue\nA2: CustomNote' })
    assert.equal(captured.length, 1)
    assert.deepEqual(captured[0]?.agent, { id: 'agent-abc' })
    assert.deepEqual(waits, [['abc', true], ['abc', false]])
    assert.equal(settled.length, 1)
    assert.equal(settled[0]?.[1].stepIdx, 5)
    assert.equal(settled[0]?.[1].output, 'A1: Blue\nA2: CustomNote')
  } finally {
    await server.close()
  }
})

test('RunRecording upgrades CLI step_type=unknown into an answered ask_question step, and EventMapper falls back on empty ACP asks', () => {
  const rec = new RunRecording('run-q1')
  rec.recordAnsweredQuestion(3, [{ question: 'Env?', options: ['UAT', 'Prod'], is_multi_select: false }], 'A1: UAT')
  rec.append({
    kind: 'step',
    stepKey: '3',
    stepKind: 'unknown',
    state: 'DONE',
    text: '',
    raw: {},
  })
  const stored = rec.eventAt(0)
  assert.equal(stored?.kind, 'step')
  if (stored?.kind === 'step') {
    assert.equal(stored.stepKind, 'tool')
    assert.equal(stored.tool?.name, 'ask_question')
    assert.equal(stored.tool?.output, 'A1: UAT')
  }

  // Unmappable ACP ask_question must not be swallowed without a mirror card
  const mapper = new EventMapper({ runId: 'run-q2', cutOnTool: true, supportsAskUser: 'direct' })
  const chunks = Array.from(mapper.map({
    kind: 'step',
    stepKey: 'call-empty',
    stepKind: 'tool',
    state: 'DONE',
    text: '',
    tool: { name: 'ask_question', args: { questions: [] }, output: '' },
    raw: { sessionUpdate: 'tool_call_update' },
  }, 0))
  assert.ok(chunks.some((c) => c.type === 'block-end' && c.block.type === 'tool-call' && c.block.name === 'agy_tool'))
})

test('MCP bridge routes ask_user_question directly to ctx.userQuestions while enforcing step binding and mcpToolAllowlist', async () => {
  let executeCalls = 0
  let allowlistValue = ''
  let stepBound = true
  const waits: Array<[string, boolean]> = []
  const fakeTools = {
    schemas: () => [
      { name: 'read', description: 'read file', parameters: { properties: { path: { type: 'string' } } } },
      {
        name: 'ask_user_question',
        description: 'timed ask',
        parameters: {
          required: ['questions'],
          properties: {
            questions: ASK_USER_QUESTION_SCHEMA.parameters.properties,
            timeout: { type: 'number', default: 120 },
          },
        },
      },
    ],
    execute: async (input) => {
      executeCalls++
      return { content: [{ type: 'text', text: 'executed:' + String(input.name) }] }
    },
  } satisfies ToolsServiceLike

  const fakeStep = {
    agent: { id: 'step-agent', session: { id: 'session-acp-fallback' } },
    signal: new AbortController().signal,
    toolSet: { view: () => new Map([['read', {}], ['ask_user_question', {}]]) },
    schemas: fakeTools.schemas(),
  }

  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    tools: () => fakeTools,
    allowlist: () => allowlistValue,
    resolveStep: (tok) => (stepBound && tok === 'rt-1' ? (fakeStep as never) : undefined),
    userQuestions: () => ({
      ask: async (req) => ({
        answers: req.questions.map((q) => ({ id: q.id, selected: ['Picked-' + q.id] })),
      }),
    }),
    onInteractiveWait: (sid, active) => waits.push([sid, active]),
    callRebindWaitMs: 10,
  })

  try {
    const headers = {
      Authorization: 'Bearer ' + bridge.token,
      'Content-Type': 'application/json',
      'X-DSH-Route': 'rt-1',
      'X-DSH-Session': 'session-9',
    }

    // 1. /tools strips `timeout` from ask_user_question
    const listRes = await fetch(bridge.url + '/tools', { headers })
    const listBody = (await listRes.json()) as { tools: Array<{ dshName: string; inputSchema: { properties?: Record<string, unknown> } }> }
    const askDef = listBody.tools.find((t) => t.dshName === 'ask_user_question')
    assert.ok(askDef, 'ask_user_question is advertised when allowed')
    assert.equal('timeout' in (askDef.inputSchema.properties ?? {}), false, 'timed-mode timeout stripped for MCP')

    // 2. /call executes directly via userQuestions.ask (never hitting 120s timed tool executor)
    const callRes = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        dshName: 'ask_user_question',
        arguments: { questions: [{ id: 'q1', question: 'Confirm?', options: [{ label: 'Yes' }] }] },
      }),
    })
    assert.equal(callRes.status, 200)
    const callBody = (await callRes.json()) as { ok: boolean; text: string }
    assert.equal(callBody.ok, true)
    assert.deepEqual(JSON.parse(callBody.text), { answers: [{ id: 'q1', selected: ['Picked-q1'] }] })
    assert.equal(executeCalls, 0, 'bypassed timed svc.execute')
    assert.deepEqual(waits, [['session-9', true], ['session-9', false]])

    // 2b. Without X-DSH-Session (acp scope), falls back to step.agent.session.id for interactive keepalive
    const acpHeaders = {
      Authorization: 'Bearer ' + bridge.token,
      'Content-Type': 'application/json',
      'X-DSH-Route': 'rt-1',
    }
    const acpCallRes = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: acpHeaders,
      body: JSON.stringify({
        dshName: 'ask_user_question',
        arguments: { questions: [{ id: 'q1', question: 'Confirm ACP?' }] },
      }),
    })
    assert.equal(acpCallRes.status, 200)
    assert.deepEqual(waits.slice(2), [['session-acp-fallback', true], ['session-acp-fallback', false]])

    // 3. Non-empty mcpToolAllowlist omitting ask_user_question MUST hide and 403-deny it
    allowlistValue = 'read'
    const restrictedList = (await (await fetch(bridge.url + '/tools', { headers })).json()) as { tools: Array<{ dshName: string }> }
    assert.deepEqual(restrictedList.tools.map((t) => t.dshName), ['read'])
    const deniedCall = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        dshName: 'ask_user_question',
        arguments: { questions: [{ id: 'q1', question: 'Bypass?' }] },
      }),
    })
    assert.equal(deniedCall.status, 403)

    // 4. Unbound step route MUST 403-deny even when allowlist permits ask_user_question
    allowlistValue = 'read,ask_user_question'
    stepBound = false
    const unboundCall = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        dshName: 'ask_user_question',
        arguments: { questions: [{ id: 'q1', question: 'Unbound?' }] },
      }),
    })
    assert.equal(unboundCall.status, 403)
  } finally {
    await bridge.close()
  }
})

test('mountBridgedPlanReviewFix strips callId only from agy-mcp-* plan-review questions', async () => {
  type Listener = (request: { questions?: unknown }, next: () => Promise<unknown>) => Promise<unknown>
  let listener: Listener | undefined
  let opts: { prepend?: boolean; global?: boolean } | undefined
  let disposed = false
  let cleanup: (() => void) | undefined

  const ctx = {
    effect(fn: () => () => void) {
      cleanup = fn()
    },
    on(event: string, handler: Listener, options?: { prepend?: boolean; global?: boolean }) {
      if (event === 'user-questions/request') {
        listener = handler
        opts = options
      }
      return () => { disposed = true }
    },
  }

  mountBridgedPlanReviewFix(ctx as never)
  assert.ok(listener, 'registers user-questions/request listener')
  assert.deepEqual(opts, { prepend: true, global: true })

  const plan = (callId: string) => ({ question: 'Approve?', intent: { kind: 'plan-review', plan: '# Plan', callId } })
  const bridged = plan('agy-mcp-abc123')
  const native = plan('toolu_native')
  const synthesized = plan('agytc-bridge-plan-1')
  const otherIntent = { question: 'Confirm?', intent: { kind: 'confirm', callId: 'agy-mcp-xyz' } }
  const ordinary = { question: 'Which?', options: [{ label: 'A' }] }

  const request: { questions?: unknown } = { questions: [bridged, native, synthesized, otherIntent, ordinary] }
  const answer = { answers: [] }
  assert.equal(await listener(request, async () => answer), answer)
  assert.deepEqual(request.questions, [
    { question: 'Approve?', intent: { kind: 'plan-review', plan: '# Plan' } },
    native,
    synthesized,
    otherIntent,
    ordinary,
  ])
  assert.equal(bridged.intent.callId, 'agy-mcp-abc123', 'caller question object is not mutated')

  cleanup?.()
  assert.equal(disposed, true, 'unregisters listener on context disposal')
})
