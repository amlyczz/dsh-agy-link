import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { mcpRegistryTargets } from '../../../src/host/mcp-registry.ts'

const server = {
  name: 'dsh-tools-test',
  command: 'node',
  args: ['bridge.mjs'],
  env: [{ name: 'DSH_MCP_ROUTE', value: 'test-route' }],
}

test('session MCP mode leaves all registry paths untouched', () => {
  const targets = mcpRegistryTargets({ mcpConfigScope: 'acp', mcpConfigPath: '/denied.json', workspaceRoot: '/workspace' }, ['/account'], () => {
    throw new Error('must not enumerate account registry paths')
  }, '/cwd')
  assert.deepEqual(targets, [])
})

test('ACP sends the session MCP declaration on new, resume and load', async () => {
  const process = new AcpProcess({ bin: 'unused', cwd: '/workspace', permissionMode: 'auto' })
  const requests: Array<{ method: string; params: Record<string, unknown> }> = []
  process.ensureInitialized = async () => ({})
  let onUpdate: ((update: Record<string, unknown>) => void) | undefined
  process.subscribeSession = (_sid, listener) => {
    onUpdate = listener
    return () => { onUpdate = undefined }
  }
  process.request = async (method, params) => {
    requests.push({ method, params })
    if (method === 'session/resume') throw new Error('resume unsupported')
    if (method === 'session/load') onUpdate?.({ sessionUpdate: 'user_message_chunk' })
    return { sessionId: params.sessionId ?? 'new-id' }
  }
  await process.openSession({ cwd: '/workspace', mcpServers: [server] })
  await process.openSession({ cwd: '/workspace', resumeId: 'prior-id', mcpServers: [server] })
  const opens = requests.filter(({ method }) => ['session/new', 'session/resume', 'session/load'].includes(method))
  assert.deepEqual(opens.map(({ method }) => method), ['session/new', 'session/resume', 'session/load'])
  for (const { params } of opens) assert.deepEqual(params.mcpServers, [server])
})
