// Regression tests for auxiliary-call isolation (issue #262 follow-ups):
// - non-persisting aux calls sharing the main sessionId never read or mutate
//   the main SessionBinding (neither shrinking lastMessageCount nor slicing the
//   prompt as if resuming the main agy conversation)
// - all aux calls (known + host-declared) ignore main-session synthetic
//   continuations and live RunRecording replays
// - custom aux calls get bounded isBackgroundAux watchdog budgets
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { AttemptInput } from '../../src/provider/attempt.ts'
import { resolveCallContext } from '../../src/provider/call-context.ts'
import { defaultConfig } from '../../src/common/types.ts'
import { RunRecording } from '../../src/host/recording.ts'
import { collect, makeAdapter, msg, opts, runTurn, toolResultMsg, workDir } from '../helpers/adapter-fixtures.ts'

test('non-persisting aux calls sharing sessionId never mutate or slice via the main SessionBinding', async () => {
  const { adapter, store } = makeAdapter({ cloakSystemPrompt: false })
  process.env.FAKE_AGY_MODE = 'ok'
  const argsFile = join(workDir, 'args-aux-binding-isolation.json')
  process.env.FAKE_AGY_ARGS_FILE = argsFile

  const sid = 'sess-main-bound'
  store.set(sid, {
    conversationId: 'conv-main-live',
    lastMessageCount: 8,
    updatedAt: Date.now(),
    model: 'gemini-3.8-flash',
  })

  // 1) Level-1+ summary / title / review with fewer messages than lastMessageCount
  //    must NOT shrink the main session's watermark in SessionStore.
  await runTurn(
    adapter,
    [msg('user', 'Summarize this session segment into JSON')],
    { sessionId: sid as never, purpose: 'timeline-report' as never, system: '{"type":"object"}' },
  )
  assert.equal(store.get(sid)?.lastMessageCount, 8, 'timeline-report must not mutate main lastMessageCount')
  assert.equal(store.get(sid)?.conversationId, 'conv-main-live')

  await runTurn(
    adapter,
    [msg('user', 'Title this')],
    { sessionId: sid as never, purpose: 'session-title', system: 'One-line title only' },
  )
  assert.equal(store.get(sid)?.lastMessageCount, 8, 'session-title must not mutate main lastMessageCount')

  // 2) Level-0 report borrowing the main session's full history (>= lastMessageCount)
  //    does NOT resume conv-main-live, so it must NOT drop earlier turns/tool outputs
  //    using the main binding's lastMessageCount.
  const borrowedHistory: Message[] = [
    msg('user', 'Turn 1'),
    msg('assistant', 'EARLY_ASSISTANT_ANSWER_MUST_REMAIN_VISIBLE'),
    {
      role: 'user',
      source: { kind: 'tool', callId: 'agytc-old-0' },
      content: [{ type: 'tool-result', toolCallId: 'agytc-old-0', content: [{ type: 'text', text: 'TOOL_RESULT_VISIBLE_IN_REPORT' }] }],
    } as unknown as Message,
    msg('assistant', 'Turn 2'),
    msg('user', 'Turn 3'),
    msg('assistant', 'Turn 4'),
    msg('user', 'Turn 5'),
    msg('assistant', 'Turn 6'),
    msg('user', 'Generate level-0 timeline report'),
  ]
  await collect(adapter.stream(opts(borrowedHistory, { sessionId: sid as never, purpose: 'timeline-report' as never })))
  const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
  assert.equal(argv.includes('--conversation'), false, 'non-persisting aux call must start a fresh agy conversation')
  const prompt = argv[argv.indexOf('-p') + 1] ?? ''
  assert.ok(prompt.includes('EARLY_ASSISTANT_ANSWER_MUST_REMAIN_VISIBLE'), 'fresh aux call must receive full history digest, not a binding-sliced delta')
  assert.equal(store.get(sid)?.lastMessageCount, 8, 'main binding remains untouched')
})

test('all aux calls skip synthetic goal/ask/plan short-circuits and RunRecording replays', async () => {
  const argsFile = join(workDir, 'args-aux-cont-guard.json')
  process.env.FAKE_AGY_MODE = 'ok'
  process.env.FAKE_AGY_ARGS_FILE = argsFile

  const { adapter, runs } = makeAdapter()
  const rec = new RunRecording('run-live-main')
  rec.append({ kind: 'step', stepKey: '0', stepKind: 'tool', text: '', state: 'DONE', tool: { name: 'bash', args: {}, output: 'ok' } })
  rec.append({ kind: 'step', stepKey: '1', stepKind: 'text', text: 'MAIN_SESSION_RECORDING_LEAKED', state: 'DONE' })
  rec.append({ kind: 'result', conversationId: 'conv-live', ok: true, response: 'MAIN_SESSION_RECORDING_LEAKED', usage: {}, raw: {} })
  rec.settle(null)
  runs.remember(rec)

  try {
    // Borrowed history ending in a mirrored tool result from a live RunRecording
    const mirrorTrail: Message[] = [
      msg('user', 'Summarize conversation'),
      toolResultMsg({ callId: 'agytc-run-live-main-0', nestedText: 'exit 0' }),
    ]
    const auxCases: Array<Partial<GenerateOptions>> = [
      { purpose: 'session-title', system: 'Return concise title' },
      { system: 'REVIEW_POLICY\nReturn one JSON object' },
      { purpose: 'timeline-report' as GenerateOptions['purpose'] },
    ]
    for (const extra of auxCases) {
      rmSync(argsFile, { force: true })
      const chunks = await collect(adapter.stream(opts(mirrorTrail, extra)))
      const text = chunks.filter((c) => c.type === 'text-delta').map((c) => (c as { text: string }).text).join('')
      assert.ok(!text.includes('MAIN_SESSION_RECORDING_LEAKED'), `aux call must not replay RunRecording: ${JSON.stringify(extra)}`)
      assert.equal(existsSync(argsFile), true, `aux call must spawn its own agy run: ${JSON.stringify(extra)}`)
    }

    // Borrowed history ending in a goal-tool continuation must not short-circuit aux calls
    const goalTrail: Message[] = [
      msg('user', 'Summarize session despite completed goal'),
      toolResultMsg({ callId: 'agytc-bridge-goal-1', nestedText: '{"ok":true}' }),
    ]
    rmSync(argsFile, { force: true })
    await collect(adapter.stream(opts(goalTrail, { purpose: 'session-title', system: 'Return concise title' })))
    assert.equal(existsSync(argsFile), true, 'session-title must not short-circuit on main goal continuation')
  } finally {
    delete process.env.FAKE_AGY_ARGS_FILE
  }
})

test('isCustomAux gets bounded isBackgroundAux watchdog and rejects whitespace-only purpose/system', async () => {
  const cfg = defaultConfig()
  const wsCtx = resolveCallContext({
    options: opts([msg('user', 'hi')], { purpose: '   ' as never }),
    cfg,
    bin: '/usr/bin/agy',
    warnOnce: () => {},
  })
  assert.equal(wsCtx.purpose, 'chat')
  assert.equal(wsCtx.isCustomAux, false)
  assert.equal(wsCtx.isAux, false)

  const argsFile = join(workDir, 'args-custom-bg.json')
  process.env.FAKE_AGY_MODE = 'ok'
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  let captured: AttemptInput | undefined
  try {
    const { adapter } = makeAdapter(
      { transport: 'acp', cloakSystemPrompt: false },
      {
        runAcp: async (_deps, input) => {
          captured = input
          return null
        },
      },
    )
    await collect(
      adapter.stream(
        opts([msg('user', 'Build report')], {
          purpose: 'timeline-report' as never,
          system: '   \n\t  ',
          reasoningEffort: 'high' as never,
        }),
      ),
    )
    assert.ok(captured !== undefined)
    assert.equal(captured.isAux, true)
    assert.equal(captured.isBackgroundAux, true)
    assert.equal(captured.effort, 'high')
    const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
    const prompt = argv[argv.indexOf('-p') + 1] ?? ''
    assert.ok(!prompt.includes('System instructions:'), 'whitespace-only system must not be forwarded')
  } finally {
    delete process.env.FAKE_AGY_ARGS_FILE
  }
})

test('issue #275: a plugin one-shot never destroys the main binding and emits no compaction card', async () => {
  const { adapter, store } = makeAdapter({ cloakSystemPrompt: false })
  process.env.FAKE_AGY_MODE = 'ok'
  const argsFile = join(workDir, 'args-275-oneshot.json')
  process.env.FAKE_AGY_ARGS_FILE = argsFile

  const sid = 'sess-275'
  store.set(sid, {
    conversationId: 'conv-main-big',
    lastMessageCount: 269,
    updatedAt: Date.now(),
    model: 'gemini-3.8-flash',
    lastInputTokens: 110_057,
  })

  // Exactly the @xia-sc/dsh-git shape: one hand-written user message (no id, no
  // source), its own instructions in options.system, the main sessionId, no purpose.
  const handBuilt = { role: 'user', content: [{ type: 'text', text: 'diff --git a/x b/x\n+const a = 1' }] } as never
  const chunks = await collect(adapter.stream(opts([handBuilt], {
    sessionId: sid as never,
    system: 'You write conventional commit messages. Reply with the subject only.',
  })))

  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => (c as { text: string }).text).join('')
  assert.equal(text.includes('agy-compaction-card'), false, 'a plugin one-shot must not paint a compaction card')

  // The main session's binding is untouched — not deleted, not overwritten.
  const binding = store.get(sid)
  assert.equal(binding?.conversationId, 'conv-main-big', 'the main conversation must survive')
  assert.equal(binding?.lastMessageCount, 269)
  assert.equal(binding?.lastInputTokens, 110_057)

  // The one-shot gets its own agy conversation: it must not be appended to the
  // main conversation (which would pollute it and could 403 on its size).
  const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
  assert.equal(argv.includes('--conversation'), false, 'a one-shot must start its own agy conversation')
  const prompt = argv[argv.indexOf('-p') + 1] ?? ''
  assert.ok(prompt.includes('diff --git a/x b/x'), 'the diff is the prompt')
  assert.ok(!prompt.includes('[conversation so far]'), 'a one-shot does not pay the main history digest')
})
