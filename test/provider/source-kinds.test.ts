import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { Message } from '@deepseek-ai/dsh-llm'
import { resolveConfig } from '../../src/common/config.ts'
import {
  isDeclaredSyntheticSource,
  isDeclaredUserSource,
  isHumanSource,
  matchesSourceKindRule,
  sourceKindRulesOf,
} from '../../src/common/source-kinds.ts'
import { agyLinkNoticeSource } from '../../src/common/agy-link-source.ts'
import { isRealUserMessage, isSyntheticHarnessMessage, latestUserTaskText } from '../../src/provider/prompt-text.ts'
import { currentTurnHumanMessages, hasNewHumanTask } from '../../src/provider/prompt-identity.ts'
import { detectContinuation } from '../../src/provider/continuation.ts'
import { hasPendingHumanNextStep, subscribeHumanNextStep } from '../../src/host/dsh-session-bridge.ts'

function msg(role: 'user' | 'assistant', text: string, source?: Record<string, unknown>): Message {
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    role,
    content: [{ type: 'text', text }],
    ...(source ? { source } : {}),
  } as unknown as Message
}

describe('configurable source.kind rules (issue #454)', () => {
  it('supports exact matches and trailing * prefix wildcards', () => {
    assert.equal(matchesSourceKindRule('plugin:my-im', ['plugin:my-im']), true)
    assert.equal(matchesSourceKindRule('plugin:my-im-extra', ['plugin:my-im']), false)
    assert.equal(matchesSourceKindRule('plugin:chat-qq', ['plugin:chat-*']), true)
    assert.equal(matchesSourceKindRule('plugin:other', ['plugin:chat-*']), false)
    assert.equal(matchesSourceKindRule('anything', ['*']), true)
    assert.equal(matchesSourceKindRule('plugin:my-im', ['', '  ']), false)
  })

  it('respects structured source.form user/message and never misclassifies agy-link notices', () => {
    assert.equal(isDeclaredUserSource({ kind: 'plugin:custom-bridge', form: 'message' }), true)
    assert.equal(isDeclaredUserSource({ kind: 'plugin:custom-bridge', form: 'user' }), true)
    assert.equal(isDeclaredUserSource({ kind: 'plugin:custom-bridge', form: 'snapshot' }), false)
    assert.equal(isDeclaredUserSource(agyLinkNoticeSource('bg done'), { userSourceKinds: ['*'] }), false)
    assert.equal(isDeclaredSyntheticSource(agyLinkNoticeSource('bg done'), { syntheticSourceKinds: ['*'] }), false)
    assert.equal(isHumanSource(agyLinkNoticeSource('bg done'), { userSourceKinds: ['*'] }), false)
    // Wildcard userSourceKinds must never promote skill-catalog or explicit DSH ContextForm synthetic entries
    assert.equal(isDeclaredUserSource({ kind: 'skill-catalog' }, { userSourceKinds: ['*'] }), false)
    assert.equal(isDeclaredUserSource({ kind: 'skill-catalog', form: 'user' }, { userSourceKinds: ['*'] }), false)
    for (const form of ['instructions', 'catalog', 'snapshot', 'notice', 'relay', 'recall']) {
      assert.equal(isDeclaredUserSource({ kind: 'plugin:memory', form }, { userSourceKinds: ['plugin:*'] }), false, `form=${form} stays synthetic`)
    }
  })

  it('keeps legacy default plugin:* filtering when unconfigured, and unblocks configured channel kinds', () => {
    const scheduleWake = msg('user', 'Scheduled check-in prompt', { kind: 'schedule' })
    const inbound = msg('user', 'Are you there?', { kind: 'plugin:custom-chat' })

    // Backwards-compatible default without config: plugin:* stays filtered
    assert.equal(isSyntheticHarnessMessage(inbound), true)
    assert.equal(latestUserTaskText([scheduleWake, inbound]), 'Scheduled check-in prompt')

    // With userSourceKinds configured: inbound channel message wins over older schedule wake
    const rules = { userSourceKinds: ['plugin:custom-chat'] }
    assert.equal(isSyntheticHarnessMessage(inbound, rules), false)
    assert.equal(isRealUserMessage(inbound, rules), true)
    assert.equal(latestUserTaskText([scheduleWake, inbound], rules), 'Are you there?')
    assert.equal(hasNewHumanTask([msg('assistant', 'hi'), inbound], rules), true)
  })

  it('supports syntheticSourceKinds to mark custom non-plugin context sources as noise', () => {
    const real = msg('user', 'Actual question', { kind: 'user' })
    const customCtx = msg('user', 'Injected workspace notes', { kind: 'custom-context-injector' })
    const rules = { syntheticSourceKinds: ['custom-context-*'] }

    assert.equal(isSyntheticHarnessMessage(customCtx), false)
    assert.equal(isSyntheticHarnessMessage(customCtx, rules), true)
    assert.equal(latestUserTaskText([real, customCtx], rules), 'Actual question')
  })

  it('merges multi-message same-turn inputs and detects mid-turn steer for configured channel sources', () => {
    const rules = { userSourceKinds: ['plugin:chat-*'] }
    const m1 = msg('user', 'first part', { kind: 'plugin:chat-bridge' })
    const m2 = msg('user', 'second part', { kind: 'plugin:chat-bridge' })
    const humans = currentTurnHumanMessages([m1, m2], 0, rules)
    assert.equal(humans.length, 2)

    // Continuation scan must stop at a configured channel message instead of skipping over it
    const toolResult = {
      id: 'tr1',
      role: 'tool',
      toolCallId: 'agytc-run1-0',
      content: [{ type: 'text', text: 'ok' }],
      source: { kind: 'tool' },
    } as unknown as Message
    assert.notEqual(detectContinuation([toolResult, m2]), null)
    assert.equal(detectContinuation([toolResult, m2], rules), null)
  })

  it('recognizes configured userSourceKinds in inbox next-step steer helpers', () => {
    const rules = { userSourceKinds: ['plugin:im-bridge'] }
    const listeners: Array<(subject: unknown, event: unknown) => void> = []
    const fakeCtx = {
      get(name: string) {
        if (name !== 'agents') return undefined
        return {
          get(id: string) {
            if (id !== 's1') return undefined
            return { inbox: { nextStep: [{ source: { kind: 'plugin:im-bridge' } }] } }
          },
        }
      },
      on(_ev: string, fn: (subject: unknown, event: unknown) => void) {
        listeners.push(fn)
        return () => {}
      },
    } as unknown as Parameters<typeof hasPendingHumanNextStep>[0]

    assert.equal(hasPendingHumanNextStep(fakeCtx, 's1'), false)
    assert.equal(hasPendingHumanNextStep(fakeCtx, 's1', rules), true)

    let steered = 0
    subscribeHumanNextStep(fakeCtx, 's1', () => { steered++ }, () => rules)
    listeners[0]?.({ id: 's1' }, {
      type: 'agent/inbox/spliced',
      data: { target: 'next-step', inserted: [{ source: { kind: 'plugin:im-bridge' } }] },
    })
    assert.equal(steered, 1)
  })

  it('resolves userSourceKinds and syntheticSourceKinds from config and environment variables', () => {
    const fromEntry = resolveConfig(
      { userSourceKinds: ['plugin:chat-a'], syntheticSourceKinds: ['custom-ctx'] },
      {},
      {},
    )
    assert.deepEqual(fromEntry.userSourceKinds, ['plugin:chat-a'])
    assert.deepEqual(fromEntry.syntheticSourceKinds, ['custom-ctx'])
    assert.deepEqual(sourceKindRulesOf(fromEntry), {
      userSourceKinds: ['plugin:chat-a'],
      syntheticSourceKinds: ['custom-ctx'],
    })

    const fromEnv = resolveConfig(
      {},
      {
        DSH_AGY_USER_SOURCE_KINDS: 'plugin:chat-b, plugin:chat-*',
        DSH_AGY_SYNTHETIC_SOURCE_KINDS: 'custom-mem-*',
      },
      {},
    )
    assert.deepEqual(fromEnv.userSourceKinds, ['plugin:chat-b', 'plugin:chat-*'])
    assert.deepEqual(fromEnv.syntheticSourceKinds, ['custom-mem-*'])

    const fromOverrides = resolveConfig(
      { userSourceKinds: ['plugin:entry-only'] },
      {},
      { userSourceKinds: ['plugin:override-wins'] },
    )
    assert.deepEqual(fromOverrides.userSourceKinds, ['plugin:override-wins'])
  })
})
