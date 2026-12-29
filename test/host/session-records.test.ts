import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSessionRecords } from '../../src/host/session-records.ts'

test('prefers @deepseek-ai/dsh-session-store appendPluginRecord on DSH 0.3+', async () => {
  const logs: string[] = []
  const calls: Array<{ spec: string; type: string; data: unknown }> = []
  const rawAppendCalls: unknown[] = []
  const fakeSession = {
    append: (type: string, data: unknown) => {
      rawAppendCalls.push({ type, data })
      return { seq: 999 }
    },
  }
  const records = createSessionRecords({
    session: (id) => (id === 's1' ? fakeSession : undefined),
    log: (msg) => logs.push(msg),
    importModule: async (spec) => {
      if (spec === '@deepseek-ai/dsh-session-store') {
        return {
          appendPluginRecord: (session: unknown, type: string, data: unknown) => {
            assert.equal(session, fakeSession)
            calls.push({ spec, type, data })
            return 12
          },
        }
      }
      return {}
    },
  })

  const seq = await records.appendRecordTo('s1', 'plugin:agy-link/translation', { text: 'hi' }, 'persist')
  assert.equal(seq, 12)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.spec, '@deepseek-ai/dsh-session-store')
  assert.equal(rawAppendCalls.length, 0)
  assert.deepEqual(logs, [])
})

test('falls back to @deepseek-ai/dsh-session when dsh-session-store is absent (DSH 0.2.x)', async () => {
  const logs: string[] = []
  const seenSpecs: string[] = []
  const fakeSession = {}
  const records = createSessionRecords({
    session: (id) => (id === 's2' ? fakeSession : undefined),
    log: (msg) => logs.push(msg),
    importModule: async (spec) => {
      seenSpecs.push(spec)
      if (spec === '@deepseek-ai/dsh-session-store') {
        const err = new Error('Cannot find package @deepseek-ai/dsh-session-store') as NodeJS.ErrnoException
        err.code = 'ERR_MODULE_NOT_FOUND'
        throw err
      }
      if (spec === '@deepseek-ai/dsh-session') {
        return {
          appendPluginRecord: (session: unknown) => {
            assert.equal(session, fakeSession)
            return { seq: 34 }
          },
        }
      }
      throw new Error('unexpected spec: ' + spec)
    },
  })

  const seq = await records.appendPluginRecordTo('s2', 'plugin:agy-link/acp-report', { text: 'done' })
  assert.equal(seq, 34)
  assert.deepEqual(seenSpecs, ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session'])
  assert.deepEqual(logs, [])
})

test('returns null without calling raw session.append when both packages lack appendPluginRecord', async () => {
  const logs: string[] = []
  let rawAppendCalled = false
  const fakeSession = {
    append: () => {
      rawAppendCalled = true
      return 1
    },
  }
  const records = createSessionRecords({
    session: (id) => (id === 's3' ? fakeSession : undefined),
    log: (msg) => logs.push(msg),
    importModule: async () => ({}),
  })

  const seq = await records.appendRecordTo('s3', 'plugin:agy-link/translation', { text: 'hi' }, 'persist')
  assert.equal(seq, null)
  assert.equal(rawAppendCalled, false, 'must never fall back to raw session.append without ignorable: true')
  assert.ok(
    logs.some((line) => line.includes('@deepseek-ai/dsh-session-store') && line.includes('@deepseek-ai/dsh-session')),
    'diagnostic must mention both attempted specifiers: ' + JSON.stringify(logs),
  )
})
