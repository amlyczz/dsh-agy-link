import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AcpRpcError,
  forkAcpSession,
  restoreAcpSession,
  type AcpSessionOpsHost,
} from '../../../src/features/acp/session-ops.ts'

function createFakeHost(
  responder: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>,
) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const remembered: Array<{ sid: string; response: Record<string, unknown> }> = []
  const closed: string[] = []
  const host: AcpSessionOpsHost = {
    async request(method, params) {
      calls.push({ method, params })
      return responder(method, params)
    },
    subscribeSession() {
      return () => undefined
    },
    rememberModels(sid, response) {
      remembered.push({ sid, response })
    },
    async closeSession(sid) {
      closed.push(sid)
    },
    sessionModelsFor() {
      return undefined
    },
  }
  return { host, calls, remembered, closed }
}

test('restoreAcpSession fast-fails on JSON-RPC -32002 without falling back to session/load', async () => {
  const { host, calls } = createFakeHost(async (method) => {
    if (method === 'session/resume') {
      throw new AcpRpcError('Session not found', -32002)
    }
    throw new Error('session/load must not be invoked after -32002')
  })

  const res = await restoreAcpSession(host, 'missing-sid', '/tmp/ws')
  assert.equal(res, null)
  assert.deepEqual(
    calls.map((c) => c.method),
    ['session/resume'],
  )
})

test('restoreAcpSession still attempts session/load on generic non-32002 errors', async () => {
  let loadCalled = false
  const { host, calls } = createFakeHost(async (method) => {
    if (method === 'session/resume') {
      throw new AcpRpcError('temporary method error', -32601)
    }
    if (method === 'session/load') {
      loadCalled = true
      throw new Error('load also unavailable')
    }
    return {}
  })

  const res = await restoreAcpSession(host, 'sid-1', '/tmp/ws')
  assert.equal(res, null)
  assert.equal(loadCalled, true)
  assert.deepEqual(
    calls.map((c) => c.method),
    ['session/resume', 'session/load'],
  )
})

test('empty load fails closed when close is not confirmed', async () => {
  const { host } = createFakeHost(async (method) => {
    if (method === 'session/resume') throw new Error('resume failed')
    return { sessionId: 'sid-1' }
  })
  host.closeSession = async () => { throw new Error('close unconfirmed') }
  await assert.rejects(restoreAcpSession(host, 'sid-1', '/tmp/ws'), /close unconfirmed/)
})

test('forkAcpSession forwards cwd/addDirs/mcpServers, remembers models, and handles missing sessionId', async () => {
  const { host, calls, remembered } = createFakeHost(async () => ({
    sessionId: 'forked-sid-99',
    models: { availableModels: [] },
  }))

  const forked = await forkAcpSession(host, {
    sessionId: 'parent-sid-1',
    cwd: '/tmp/proj',
    addDirs: ['/tmp/extra'],
    mcpServers: [],
  })
  assert.deepEqual(forked, { sessionId: 'forked-sid-99' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.method, 'session/fork')
  assert.deepEqual(calls[0]?.params, {
    sessionId: 'parent-sid-1',
    cwd: '/tmp/proj',
    mcpServers: [],
    additionalDirectories: ['/tmp/extra'],
  })
  assert.equal(remembered.length, 1)
  assert.equal(remembered[0]?.sid, 'forked-sid-99')

  const emptyHost = createFakeHost(async () => ({}))
  const emptyFork = await forkAcpSession(emptyHost.host, { sessionId: 'parent-sid-1', cwd: '/tmp/proj' })
  assert.equal(emptyFork, null)
  assert.equal(emptyHost.remembered.length, 0)
})
