import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { hasNewHumanTask } from '../../src/host/adapter.ts'
import { isSyntheticHarnessMessage } from '../../src/provider/prompt-text.ts'

const msg = (text: string, source: Record<string, unknown>): Message =>
  ({ role: 'user', content: [{ type: 'text', text }], source }) as unknown as Message

test('issue #454: plugin:<channel> user/message forms are real human turns; notice/snapshot stay synthetic', () => {
  assert.equal(isSyntheticHarnessMessage(msg('来自 QQ 的真实消息', { kind: 'plugin:dsh-onebot', form: 'user' })), false)
  assert.equal(isSyntheticHarnessMessage(msg('真实消息', { kind: 'plugin:chat-channel', form: 'message' })), false)
  assert.equal(isSyntheticHarnessMessage(msg('context notice', { kind: 'plugin:dsh-onebot', form: 'notice' })), true)
  assert.equal(isSyntheticHarnessMessage(msg('snapshot', { kind: 'plugin:dsh-onebot', form: 'snapshot' })), true)
  assert.equal(hasNewHumanTask([msg('q', { kind: 'user' }), msg('来自 QQ 的真实消息', { kind: 'plugin:dsh-onebot', form: 'user' })]), true)
})
