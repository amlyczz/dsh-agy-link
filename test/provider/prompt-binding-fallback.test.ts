// The no-account binding fallback must resolve only the exact DSH base session
// and must not resurrect a binding hidden by a cross-session collision.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStore } from '../../src/host/sessions.ts'
import { resolvePromptBinding } from '../../src/provider/prompt-binding.ts'

const msg = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } as never

function resolve(store: SessionStore, bindingKey: string) {
  return resolvePromptBinding({
    cfg: { defaultModel: 'gemini-3-pro' } as never,
    ctx: { sessionKey: bindingKey, isAux: false } as never,
    account: undefined,
    activeModel: 'gemini-3-pro',
    currentModel: 'gemini-3-pro',
    persistBinding: true,
    bindingKey,
    sessionAccountKey: '',
    messages: [msg] as never,
    lastAssistantIdx: 0,
    deps: {
      store,
      getActiveRun: () => undefined,
      recentlyCompactedSessions: new Map<string, number>(),
      deliverContext: async (digest: string) => digest,
    } as never,
  })
}

test('the no-account fallback does not match a different session that shares the prefix', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-prompt-binding-'))
  const store = new SessionStore(join(dir, 'sessions.json'))
  store.set('old:branch:acc_1', { conversationId: 'c-branch', lastMessageCount: 1, updatedAt: 100 })
  assert.equal(resolve(store, 'old').binding, undefined, 'old must not borrow old:branch:acc_1')
  store.set('old:acc_1', { conversationId: 'c-own', lastMessageCount: 1, updatedAt: 110 })
  assert.equal(resolve(store, 'old').binding?.conversationId, 'c-own')
})

test('the no-account fallback ignores collided losers and follows the winner on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-prompt-binding-'))
  const file = join(dir, 'sessions.json')
  writeFileSync(file, JSON.stringify({
    'old:acc_1': { conversationId: 'conv-dup', lastMessageCount: 1, updatedAt: 100 },
    'new:acc_1': { conversationId: 'conv-dup', lastMessageCount: 2, updatedAt: 200 },
  }), 'utf8')
  const store = new SessionStore(file)
  assert.equal(resolve(store, 'old').binding, undefined, 'the older collided binding stays hidden')
  assert.equal(resolve(store, 'new').binding?.conversationId, 'conv-dup', 'the winner resolves normally')
})
