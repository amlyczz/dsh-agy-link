// Unit & end-to-end tests for warm-cache compaction conversation resume:
// - pure gate preconditions (idle TTL, model/effort match, alignment, active run, interrupted)
// - resumed prompt framing (no-tool directives, quoted slash defusing, byte cap)
// - ACP permission denier denies all tool permission prompts during compactionResume
// - AgyAdapter: persists effort on chat, reuses warm conversation in plan mode without
//   mutating SessionBinding, skips resume when idle/cold, and falls back cleanly to
//   standalone neutral-workspace compaction when resumed attempt fails or returns empty.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { AgyEvent } from '../../src/common/types.ts'
import type { SessionBinding } from '../../src/common/session-binding.ts'
import { RunRecording } from '../../src/host/recording.ts'
import {
  buildResumedCompactionPrompt,
  COMPACTION_RESUME_MAX_IDLE_MS,
  COMPACTION_RESUME_MIN_INPUT_TOKENS,
  resolveCompactionResume,
} from '../../src/provider/compaction-resume.ts'
import { bindAcpPermissionBridge } from '../../src/features/acp/turn-format.ts'
import { collect, makeAdapter, msg, opts, workDir } from '../helpers/adapter-fixtures.ts'

function makeHistoryAndPrompt(): Message[] {
  return [
    msg('user', 'Implement feature X'),
    { role: 'assistant', source: { provider: 'antigravity' }, content: [{ type: 'text', text: 'Done implementing X.' }] } as unknown as Message,
    msg('user', 'Add tests for X'),
    { role: 'assistant', source: { provider: 'antigravity' }, content: [{ type: 'text', text: 'Tests added and green.' }] } as unknown as Message,
    msg('user', 'You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize the conversation.'),
  ]
}

function makeWarmBinding(overrides: Partial<SessionBinding> = {}): SessionBinding {
  return {
    conversationId: 'conv-warm-1',
    lastMessageCount: 4,
    updatedAt: 1_000_000,
    model: 'gemini-4-neon',
    effort: 'medium',
    lastInputTokens: 60_000,
    cwd: workDir,
    ...overrides,
  }
}

test('resolveCompactionResume allows warm, aligned, same-model/effort bindings and rejects stale or mismatched ones', () => {
  const messages = makeHistoryAndPrompt()
  const binding = makeWarmBinding()
  const store = { get: (k: string) => (k === 'sess-1' ? binding : undefined) }
  const base = {
    isCompaction: true,
    sessionKey: 'sess-1',
    sessionAccountKey: 'sess-1',
    activeModel: 'gemini-4-neon',
    messages,
    store,
    getActiveRun: () => undefined,
    now: 1_000_000 + 30_000,
  }

  // Happy path (30s idle <= 3m).
  const ok = resolveCompactionResume(base)
  assert.ok(ok !== null)
  assert.equal(ok.binding.conversationId, 'conv-warm-1')
  assert.equal(ok.effort, 'medium')
  assert.equal(ok.cwd, workDir)

  // Idle past 3m TTL -> reject (cold cache would cost more than standalone 8:2 digest).
  assert.equal(resolveCompactionResume({ ...base, now: 1_000_000 + COMPACTION_RESUME_MAX_IDLE_MS + 1 }), null)

  // Small or unmeasured context -> reject (keeping high effort on short chats is not worth it).
  assert.equal(resolveCompactionResume({ ...base, store: { get: () => makeWarmBinding({ lastInputTokens: COMPACTION_RESUME_MIN_INPUT_TOKENS - 1 }) } }), null)
  assert.equal(resolveCompactionResume({ ...base, store: { get: () => makeWarmBinding({ lastInputTokens: undefined }) } }), null)

  // Model switched -> reject.
  assert.equal(resolveCompactionResume({ ...base, activeModel: 'gemini-4-hydrogen' }), null)

  // Missing effort -> reject (switching thought_level busts Gemini cache).
  assert.equal(resolveCompactionResume({ ...base, store: { get: () => makeWarmBinding({ effort: undefined }) } }), null)

  // Missing cwd -> reject.
  assert.equal(resolveCompactionResume({ ...base, store: { get: () => makeWarmBinding({ cwd: undefined }) } }), null)

  // Interrupted binding -> reject.
  assert.equal(resolveCompactionResume({ ...base, store: { get: () => makeWarmBinding({ interrupted: true }) } }), null)

  // Active unsettled run on the session -> reject.
  assert.equal(resolveCompactionResume({ ...base, getActiveRun: () => ({ isSettled: false, conversationId: 'conv-warm-1' }) }), null)

  // Partial prefix compaction (DSH dropped recent turns from summary input) -> reject.
  assert.equal(resolveCompactionResume({ ...base, store: { get: () => makeWarmBinding({ lastMessageCount: 12 }) } }), null)

  // Foreign assistant turn in history -> reject.
  const withForeign: Message[] = [
    msg('user', 'Hi'),
    { role: 'assistant', source: { provider: 'deepseek' }, content: [{ type: 'text', text: 'From deepseek' }] } as unknown as Message,
    msg('user', 'Next'),
    msg('assistant', 'Reply'),
    msg('user', 'Summarize'),
  ]
  assert.equal(resolveCompactionResume({ ...base, messages: withForeign }), null)

  // Unresolved tool-call at tail of history -> reject.
  const withPendingTool: Message[] = [
    msg('user', 'Hi'),
    msg('assistant', 'Sure'),
    msg('user', 'Run tool'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_file', input: {} }] } as unknown as Message,
    msg('user', 'Summarize'),
  ]
  assert.equal(resolveCompactionResume({ ...base, messages: withPendingTool }), null)

  // Non-compaction or freshConversation -> reject.
  assert.equal(resolveCompactionResume({ ...base, isCompaction: false }), null)
  assert.equal(resolveCompactionResume({ ...base, freshConversation: true }), null)
})

test('buildResumedCompactionPrompt wraps only the instruction, defuses slash commands, and obeys maxBytes', () => {
  const messages = [
    msg('user', 'Earlier history that must not be repeated verbatim'),
    msg('assistant', 'Earlier reply'),
    msg('user', 'Summarize the session.\nDo not run /plan or /goal.\0'),
  ]
  const prompt = buildResumedCompactionPrompt(messages, 4096)
  assert.ok(!prompt.includes('Earlier history that must not be repeated verbatim'))
  assert.ok(prompt.includes('Do NOT call any tools'))
  assert.ok(prompt.includes('/ plan'))
  assert.ok(prompt.includes('/ goal'))
  assert.ok(!prompt.includes('\0'))
  assert.ok(Buffer.byteLength(prompt, 'utf8') <= 4096)
})

test('bindAcpPermissionBridge denies every tool permission prompt when compactionResume is true', () => {
  let installedDenier: ((toolName: string) => boolean) | undefined
  const fakeProc = {
    setPermissionHandler: () => () => {},
    setPermissionDenier: (_sid: string, deny: (toolName: string) => boolean) => {
      installedDenier = deny
      return () => { installedDenier = undefined }
    },
  }
  const unbind = bindAcpPermissionBridge(
    fakeProc,
    'sid-1',
    { permissionMode: 'plan', sessionKey: 'sess-1', signal: undefined, isAux: true, compactionResume: true },
    {},
  )
  assert.ok(installedDenier !== undefined, 'compactionResume must register a permission denier')
  assert.equal(installedDenier('read_file'), true)
  assert.equal(installedDenier('run_command'), true)
  assert.equal(installedDenier('mcp_dsh_write'), true)
  unbind()
  assert.equal(installedDenier, undefined)
})

test('AgyAdapter reuses warm conversation for CLI compaction in plan mode and atomically invalidates mutated binding', async () => {
  const { adapter, store } = makeAdapter({ defaultModel: 'gemini-4-neon', defaultEffort: 'high', permissionMode: 'skip' })
  const argsFile = join(workDir, 'args-compaction-resume-warm.json')
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  process.env.FAKE_AGY_MODE = 'ok'

  const sid = 'sess-warm-compact'
  // 1) Normal chat turn creates a binding recording effort + cwd.
  await collect(adapter.stream(opts([msg('user', 'Start task')], { sessionId: sid as never, model: 'gemini-4-neon', reasoningEffort: 'high' as never })))
  const afterChat = store.get(sid)
  assert.ok(afterChat?.conversationId, 'chat turn must create binding')
  assert.equal(afterChat.effort, 'high', 'chat binding must record confirmed effort')

  // Align lastMessageCount & context size with a warm long conversation.
  store.set(sid, { ...afterChat, lastMessageCount: 2, lastInputTokens: 60_000, cwd: workDir })

  // 2) Immediate compaction (warm cache) resumes the conversation in plan mode with effort=high.
  const chunks = await collect(adapter.stream(opts([
    msg('user', 'Start task'),
    { role: 'assistant', source: { provider: 'antigravity' }, content: [{ type: 'text', text: 'Task started.' }] } as unknown as Message,
    msg('user', 'Produce handoff summary.'),
  ], { sessionId: sid as never, model: 'gemini-4-neon', purpose: 'compaction' })))

  const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
  assert.equal(argv[argv.indexOf('--conversation') + 1], afterChat.conversationId, 'must resume existing conversationId')
  assert.equal(argv[argv.indexOf('--mode') + 1], 'plan', 'compaction must stay in read-only plan mode')
  assert.equal(argv.includes('--dangerously-skip-permissions'), false, 'compaction must never inherit skip permissions')
  assert.equal(argv[argv.indexOf('--effort') + 1], 'high', 'warm compaction must preserve original effort to avoid cache bust')
  const prompt = argv[argv.indexOf('-p') + 1] ?? ''
  assert.ok(prompt.includes('Produce handoff summary.'))
  assert.ok(!prompt.includes('<conversation_history>'), 'resumed compaction should not re-pack full history')
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text.trim() !== ''), 'must emit summary text')

  // Because CLI ran in-place without session/fork, the mutated binding must be
  // atomically invalidated so a future turn never resumes a polluted history.
  assert.equal(store.get(sid), undefined, 'in-place non-fork compaction must invalidate the mutated binding')
})

test('AgyAdapter forces plan mode on ACP forked compaction and keeps main binding intact', async () => {
  const seenInputs: Array<{ permissionMode: string; compactionResume?: boolean; effort?: string }> = []
  const { adapter, store } = makeAdapter(
    { defaultModel: 'gemini-4-neon', defaultEffort: 'high', permissionMode: 'skip', transport: 'acp' },
    {
      runAcp: async (_deps, input, slot) => {
        seenInputs.push({
          permissionMode: input.permissionMode,
          compactionResume: input.compactionResume,
          effort: input.effort,
        })
        const rec = new RunRecording('forked-sid-1')
        rec.append({ kind: 'init', conversationId: 'forked-sid-1', raw: { transport: 'acp', compactionForked: true } })
        rec.append({ kind: 'step', stepKey: 's1', stepKind: 'text', text: 'Forked summary text', state: 'DONE', conversationId: 'forked-sid-1', raw: {} })
        rec.append({ kind: 'result', conversationId: 'forked-sid-1', ok: true, response: 'Forked summary text', usage: { input_tokens: 1000, cache_read_tokens: 59000, output_tokens: 200 }, raw: {} })
        rec.settle(null)
        slot.releaseOnce()
        return rec
      },
    },
  )

  const sid = 'sess-acp-fork-compact'
  const origBinding: SessionBinding = {
    conversationId: 'conv-main-acp',
    lastMessageCount: 2,
    updatedAt: Date.now(),
    model: 'gemini-4-neon',
    effort: 'high',
    lastInputTokens: 60_000,
    cwd: workDir,
  }
  store.set(sid, origBinding)

  const chunks = await collect(adapter.stream(opts([
    msg('user', 'Task A'),
    { role: 'assistant', source: { provider: 'antigravity' }, content: [{ type: 'text', text: 'Answer A' }] } as unknown as Message,
    msg('user', 'Summarize now.'),
  ], { sessionId: sid as never, model: 'gemini-4-neon', purpose: 'compaction' })))

  assert.equal(seenInputs.length, 1)
  assert.equal(seenInputs[0]?.permissionMode, 'plan', 'compactionResume must force plan mode even when cfg.permissionMode is skip')
  assert.equal(seenInputs[0]?.compactionResume, true)
  assert.equal(seenInputs[0]?.effort, 'high')
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text.includes('Forked summary text')))
  assert.deepEqual(store.get(sid), origBinding, 'ACP forked compaction must keep main session binding intact')
})

test('AgyAdapter serializes concurrent compaction and user turns on the same session', async () => {
  let releaseFirst!: () => void
  const firstEntered = new Promise<void>((resolve) => {
    // resolved inside runAcp
    releaseFirst = resolve
  })
  let unblockFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { unblockFirst = resolve })
  const seenCalls: Array<{ isAux: boolean; compactionResume?: boolean; conversationId?: string }> = []

  const { adapter, store } = makeAdapter(
    { defaultModel: 'gemini-4-neon', defaultEffort: 'medium', permissionMode: 'skip', transport: 'acp' },
    {
      runAcp: async (_deps, input, slot) => {
        seenCalls.push({
          isAux: input.isAux,
          compactionResume: input.compactionResume,
          conversationId: input.binding?.conversationId,
        })
        if (input.compactionResume) {
          releaseFirst()
          await new Promise<void>((resolve) => {
            if (input.signal?.aborted) { resolve(); return }
            input.signal?.addEventListener('abort', () => resolve(), { once: true })
            void firstGate.then(resolve)
          })
          const rec = new RunRecording('forked-sid-concurrent')
          if (input.signal?.aborted) {
            rec.settle({ kind: 'aborted', code: 'AGY_ERROR', message: 'preempted' })
          } else {
            rec.append({ kind: 'init', conversationId: 'forked-sid-concurrent', raw: { transport: 'acp', compactionForked: true } })
            rec.append({ kind: 'step', stepKey: 's1', stepKind: 'text', text: 'First summary', state: 'DONE', conversationId: 'forked-sid-concurrent', raw: {} })
            rec.append({ kind: 'result', conversationId: 'forked-sid-concurrent', ok: true, response: 'First summary', usage: {}, raw: {} })
            rec.settle(null)
          }
          slot.releaseOnce()
          return rec
        }
        const rec = new RunRecording('standalone-sid')
        rec.append({ kind: 'init', conversationId: 'standalone-sid', raw: { transport: 'acp' } })
        rec.append({ kind: 'step', stepKey: 's1', stepKind: 'text', text: 'Standalone summary', state: 'DONE', conversationId: 'standalone-sid', raw: {} })
        rec.append({ kind: 'result', conversationId: 'standalone-sid', ok: true, response: 'Standalone summary', usage: {}, raw: {} })
        rec.settle(null)
        slot.releaseOnce()
        return rec
      },
    },
  )

  const sid = 'sess-concurrent-compact'
  store.set(sid, {
    conversationId: 'conv-shared-1',
    lastMessageCount: 2,
    updatedAt: Date.now(),
    model: 'gemini-4-neon',
    effort: 'medium',
    lastInputTokens: 60_000,
    cwd: workDir,
  })

  const req = opts([
    msg('user', 'Task A'),
    { role: 'assistant', source: { provider: 'antigravity' }, content: [{ type: 'text', text: 'Answer A' }] } as unknown as Message,
    msg('user', 'Summarize now.'),
  ], { sessionId: sid as never, model: 'gemini-4-neon', purpose: 'compaction' })

  // Start first warm compaction and wait until it enters runAcp.
  const firstPromise = collect(adapter.stream(req))
  await firstEntered

  // Concurrent second compaction must see the ownership claim and immediately
  // fall back to standalone compaction instead of resuming conv-shared-1.
  const secondChunks = await collect(adapter.stream(req))
  assert.ok(secondChunks.some((c) => c.type === 'text-delta' && c.text.includes('Standalone summary')))

  unblockFirst()
  const firstChunks = await firstPromise
  assert.ok(firstChunks.some((c) => c.type === 'text-delta' && c.text.includes('First summary')))

  const resumedCount = seenCalls.filter((c) => c.compactionResume === true).length
  assert.equal(resumedCount, 1, 'only one concurrent compaction may claim warm resume on the same session')
})

test('AgyAdapter skips warm resume when binding is idle past TTL and uses standalone compaction', async () => {
  const { adapter, store } = makeAdapter({ defaultModel: 'gemini-4-neon', defaultEffort: 'medium', permissionMode: 'skip' })
  const argsFile = join(workDir, 'args-compaction-resume-cold.json')
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  process.env.FAKE_AGY_MODE = 'ok'

  const sid = 'sess-cold-compact'
  store.set(sid, {
    conversationId: 'conv-cold-15m',
    lastMessageCount: 2,
    updatedAt: Date.now() - 15 * 60_000,
    model: 'gemini-4-neon',
    effort: 'medium',
    lastInputTokens: 60_000,
    cwd: workDir,
  })

  await collect(adapter.stream(opts([
    msg('user', 'Old task'),
    { role: 'assistant', source: { provider: 'antigravity' }, content: [{ type: 'text', text: 'Old answer' }] } as unknown as Message,
    msg('user', 'Produce handoff summary.'),
  ], { sessionId: sid as never, model: 'gemini-4-neon', purpose: 'compaction' })))

  const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
  assert.equal(argv.includes('--conversation'), false, 'cold binding must not resume')
  assert.equal(argv[argv.indexOf('--mode') + 1], 'plan')
  assert.equal(argv[argv.indexOf('--effort') + 1], 'low', 'standalone compaction keeps low effort')
  const prompt = argv[argv.indexOf('-p') + 1] ?? ''
  assert.ok(prompt.includes('<conversation_history>'), 'standalone compaction packs full history')
})

test('AgyAdapter falls back to standalone compaction when warm resume fails without mutating main binding', async () => {
  const { adapter, store } = makeAdapter({ defaultModel: 'gemini-4-neon', defaultEffort: 'medium', permissionMode: 'skip' })
  const argsFile = join(workDir, 'args-compaction-resume-fallback.json')
  process.env.FAKE_AGY_ARGS_FILE = argsFile

  const sid = 'sess-fallback-compact'
  const origBinding: SessionBinding = {
    conversationId: 'conv-warm-fail',
    lastMessageCount: 2,
    updatedAt: Date.now(),
    model: 'gemini-4-neon',
    effort: 'medium',
    lastInputTokens: 60_000,
    cwd: workDir,
  }
  store.set(sid, origBinding)

  // First call (resumed) fails with exit-error; second call (standalone fallback) succeeds.
  let calls = 0
  const seenArgs: string[][] = []
  const origSpawner = process.env.FAKE_AGY_MODE
  process.env.FAKE_AGY_MODE = 'exit-error'

  // Intercept via agyOnEvent to flip FAKE_AGY_MODE after first attempt fails.
  const fallbackReq = {
    ...opts([
      msg('user', 'Task A'),
      { role: 'assistant', source: { provider: 'antigravity' }, content: [{ type: 'text', text: 'Answer A' }] } as unknown as Message,
      msg('user', 'Summarize now.'),
    ], {
      sessionId: sid as never,
      model: 'gemini-4-neon',
      purpose: 'compaction',
    }),
    agyOnEvent: (ev: AgyEvent) => {
      if (ev.kind === 'result') {
        calls++
        try { seenArgs.push(JSON.parse(readFileSync(argsFile, 'utf8')) as string[]) } catch { /* ignore */ }
        if (calls === 1) process.env.FAKE_AGY_MODE = 'ok'
      }
    },
  }
  const chunks = await collect(adapter.stream(fallbackReq))

  process.env.FAKE_AGY_MODE = origSpawner ?? 'ok'
  assert.equal(calls, 2, 'must attempt warm resume first and fall back to standalone on empty reply')
  assert.equal(seenArgs[0]?.includes('--conversation'), true, 'first attempt should try warm resume')
  const finalArgv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[]
  assert.equal(finalArgv.includes('--conversation'), false, 'fallback attempt must start a fresh standalone conversation')
  assert.equal(finalArgv[finalArgv.indexOf('--effort') + 1], 'low', 'fallback uses standalone low effort')
  assert.ok((finalArgv[finalArgv.indexOf('-p') + 1] ?? '').includes('<conversation_history>'))
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text.trim() !== ''), 'fallback must deliver summary text')
  assert.deepEqual(store.get(sid), origBinding, 'main session binding must remain intact after fallback')
})
