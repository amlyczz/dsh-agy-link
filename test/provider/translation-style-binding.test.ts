import test from 'node:test'
import assert from 'node:assert/strict'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { defaultConfig, type TranslateStyle } from '../../src/common/types.ts'
import { collect, makeAdapter, msg } from '../helpers/adapter-fixtures.ts'

test('each translation style gets its own bound translator conversation', async () => {
  process.env.FAKE_AGY_MODE = 'real'
  const cfg = { ...defaultConfig(), permissionMode: 'plan' as const, timeoutMs: 20000, translateStyle: 'default' as TranslateStyle }
  const { adapter, store } = makeAdapter({}, { getConfig: () => cfg })
  const request = {
    provider: 'antigravity', model: 'gemini-3.7-flash', sessionId: 'style-session', messages: [msg('user', 'source')],
    purpose: 'translation', agyTranslateSession: { setup: 'translator', text: 'source' },
  } as unknown as GenerateOptions
  await collect(adapter.stream(request))
  const builtIn = store.all()['style-session#tsl']
  assert.ok(builtIn?.conversationId, 'the default style keeps the existing #tsl binding')
  cfg.translateStyle = 'structured'
  await collect(adapter.stream(request))
  assert.ok(store.all()['style-session#tsl-structured']?.conversationId)
  assert.equal(store.all()['style-session#tsl']?.conversationId, builtIn.conversationId)
  assert.equal(store.all()['style-session'], undefined, 'the chat binding is untouched')
})
