import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { defaultConfig } from '../../src/common/types.ts'
import { estimatePromptTokens } from '../../src/common/token-estimate.ts'
import { RunRecording } from '../../src/host/recording.ts'
import { SessionStore } from '../../src/host/sessions.ts'
import { finalizeAttempt } from '../../src/provider/finalize.ts'
import { buildPromptPlan, type PromptPlanDeps } from '../../src/provider/prompt.ts'
import { purposePolicy } from '../../src/provider/purpose-policy.ts'
import type { CallContext } from '../../src/provider/call-context.ts'

function msg(role: 'user' | 'assistant' | 'system', text: string, extra: Record<string, unknown> = {}): Message {
  return { role, content: [{ type: 'text', text }], ...extra } as unknown as Message
}

function callCtx(workspaceRoot: string, cfg: ReturnType<typeof defaultConfig>): CallContext {
  return {
    cfg, bin: 'agy', purpose: 'chat', sessionKey: 'sess', workspaceRoot, neutralAuxWorkspace: false,
    permissionMode: 'auto', isCodeMode: true, hasToolSupport: true, isAux: false, isCustomAux: false,
    isCompaction: false, isTitle: false, isReview: false, isTranslate: false, isImage: false,
    isTranslateSession: false, translateSession: null,
  }
}

test('compaction card afterTokens includes measured context overhead and CJK-aware prompt estimate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-373-after-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const cfg = defaultConfig()
    const store = new SessionStore(join(dir, 'sessions.json'))
    const checkpoint = {
      id: 'chk-new', role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'cp-new' },
      content: [{ type: 'text', text: '<compacted-summary>checkpoint summary</compacted-summary>' }],
    } as unknown as Message
    const messages: Message[] = [checkpoint, msg('user', '继续处理这个问题')]
    store.set('sess:acc', {
      conversationId: 'agy-old', lastMessageCount: 20, updatedAt: 1, model: 'gemini-4-neon',
      lastInputTokens: 54_000, lastContextOverheadTokens: 20_000,
      lastCompactionKey: 'chk-old:50', lastSurfaceChars: 8_000,
    })
    const deps: PromptPlanDeps = {
      store,
      getActiveRun: () => undefined,
      recentlyCompactedSessions: new Map(),
      deliverContext: async (digest) => digest,
    }
    const plan = await buildPromptPlan({
      options: { messages, sessionId: 'sess' } as never,
      cfg,
      ctx: callCtx(dir, cfg),
      policy: purposePolicy(callCtx(dir, cfg)),
      account: { id: 'acc' } as never,
      model: 'gemini-4-neon',
      activeModel: 'gemini-4-neon',
      deps,
    })
    assert.ok(plan.compactionNotice, 'a real checkpoint + message drop must surface a compaction notice')
    assert.equal(plan.compactionNotice.beforeTokens, 54_000)
    assert.equal(
      plan.compactionNotice.afterTokens,
      Math.max(100, estimatePromptTokens(plan.prompt) + 20_000),
      'afterTokens must add the measured fixed context overhead to the improved prompt estimate',
    )
    assert.ok(plan.compactionNotice.afterTokens > 20_000, 'system/tool overhead must not be dropped from the card')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test('finalizeAttempt records the measured fixed context overhead for the next compaction card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-373-overhead-'))
  try {
    const store = new SessionStore(join(dir, 'sessions.json'))
    const rec = new RunRecording('r-overhead')
    rec.append({
      kind: 'result', ok: true, conversationId: 'c1', response: 'done',
      usage: { input_tokens: 50_000, output_tokens: 100 }, raw: {},
    } as never)
    await finalizeAttempt({
      rec, store, outcome: { code: 0, signal: null, timedOut: false, aborted: false, capped: false, stdout: '', stderrTail: '', durationMs: 1 },
      failure: null, family: 'google', persistBinding: true, sessionKey: 'sess', sessionAccountKey: 'sess:acc',
      // Fresh conversation (binding points at the previous one): the prompt
      // carries everything sent, so measured - prompt estimates the overhead.
      conversationId: 'c1', binding: { conversationId: 'c0', updatedAt: 1, lastMessageCount: 20, lastInputTokens: 40_000 },
      acpResultUsage: true, messages: [msg('user', 'hi')], model: 'm', activeModel: 'm', superseded: false,
      newlySentImageIds: [], rawErrText: '', runLogText: '', silentTimeout: false, prompt: 'a'.repeat(3500),
      clearNetworkStreak() {}, dropFailoverBudget() {}, clearRateLimitFailover() {}, sharesSingleEgress: () => false,
    })
    assert.equal(store.get('sess:acc')?.lastInputTokens, 50_000)
    assert.equal(store.get('sess:acc')?.lastContextOverheadTokens, 49_000, '50000 measured - 1000 estimated prompt')

    // A later unconsumed failure must keep the measured overhead on the binding.
    await finalizeAttempt({
      rec: new RunRecording('r-fail'), outcome: { code: 1, signal: null, timedOut: false, aborted: false, capped: false, stdout: '', stderrTail: '', durationMs: 1 },
      failure: { kind: 'error', code: 'RATE_LIMIT', message: '429' }, store, family: 'google',
      persistBinding: true, sessionKey: 'sess', sessionAccountKey: 'sess:acc', conversationId: 'c1',
      binding: store.get('sess:acc'), messages: [msg('user', 'hi')], model: 'm', activeModel: 'm', superseded: false,
      newlySentImageIds: [], rawErrText: '', runLogText: '', silentTimeout: false,
      clearNetworkStreak() {}, dropFailoverBudget() {}, clearRateLimitFailover() {}, sharesSingleEgress: () => false,
    })
    assert.equal(store.get('sess:acc')?.lastContextOverheadTokens, 49_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('finalizeAttempt keeps measured overhead on a resumed turn instead of counting history as overhead', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-373-resumed-'))
  try {
    const store = new SessionStore(join(dir, 'sessions.json'))
    const rec = new RunRecording('r-resumed')
    rec.append({
      kind: 'result', ok: true, conversationId: 'c1', response: 'done',
      usage: { input_tokens: 31_400, output_tokens: 100 }, raw: {},
    } as never)
    // Resumed conversation: the prompt is only the incremental message while
    // measured input includes the whole history, so re-deriving overhead here
    // would record ~31k of history as fixed overhead and the next compaction
    // card would report afterTokens > beforeTokens (29.9k -> 31.4k, -0%).
    await finalizeAttempt({
      rec, store, outcome: { code: 0, signal: null, timedOut: false, aborted: false, capped: false, stdout: '', stderrTail: '', durationMs: 1 },
      failure: null, family: 'google', persistBinding: true, sessionKey: 'sess', sessionAccountKey: 'sess:acc',
      conversationId: 'c1',
      binding: { conversationId: 'c1', updatedAt: 1, lastMessageCount: 20, lastInputTokens: 29_900, lastContextOverheadTokens: 18_000 },
      acpResultUsage: true, messages: [msg('user', 'hi')], model: 'm', activeModel: 'm', superseded: false,
      newlySentImageIds: [], rawErrText: '', runLogText: '', silentTimeout: false, prompt: 'hi',
      clearNetworkStreak() {}, dropFailoverBudget() {}, clearRateLimitFailover() {}, sharesSingleEgress: () => false,
    })
    assert.equal(store.get('sess:acc')?.lastInputTokens, 31_400)
    assert.equal(store.get('sess:acc')?.lastContextOverheadTokens, 18_000, 'resumed turn must keep the overhead measured on the fresh conversation')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fresh-conversation overhead uses the first step usage instead of a tool-expanded later step', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-373-first-step-'))
  try {
    const store = new SessionStore(join(dir, 'sessions.json'))
    const rec = new RunRecording('r-first-step')
    rec.append({ kind: 'step', stepKey: 's1', stepKind: 'tool', state: 'DONE', text: '', usage: { input_tokens: 20_000 }, raw: {} } as never)
    rec.append({ kind: 'step', stepKey: 's2', stepKind: 'tool', state: 'DONE', text: '', usage: { input_tokens: 35_000 }, raw: {} } as never)
    rec.append({ kind: 'result', ok: true, conversationId: 'c1', response: 'done', usage: { input_tokens: 35_000 }, raw: {} } as never)
    await finalizeAttempt({
      rec, store, outcome: { code: 0, signal: null, timedOut: false, aborted: false, capped: false, stdout: '', stderrTail: '', durationMs: 1 },
      failure: null, family: 'google', persistBinding: true, sessionKey: 'sess', sessionAccountKey: 'sess:acc',
      conversationId: 'c1', binding: { conversationId: 'c0', updatedAt: 1, lastMessageCount: 20, lastInputTokens: 40_000 },
      acpResultUsage: false, messages: [msg('user', 'hi')], model: 'm', activeModel: 'm', superseded: false,
      newlySentImageIds: [], rawErrText: '', runLogText: '', silentTimeout: false, prompt: 'a'.repeat(3500),
      clearNetworkStreak() {}, dropFailoverBudget() {}, clearRateLimitFailover() {}, sharesSingleEgress: () => false,
    })
    assert.equal(store.get('sess:acc')?.lastInputTokens, 35_000)
    assert.equal(store.get('sess:acc')?.lastContextOverheadTokens, 19_000, 'first step 20000 - estimated prompt 1000; not 35000 - 1000')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
