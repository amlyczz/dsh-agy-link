import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { ownsNativeSubagentApproval } from '../../../src/host/acp-mcp-approval.ts'
import { acpMcpServer, registerBridgeMcpConfig, startMcpBridge, teardownBridgeState, type BridgeRegistryState } from '../../../src/host/mcp-bridge.ts'
import { mcpRegistryTargets, mcpServerKey } from '../../../src/host/mcp-registry.ts'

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

test('ACP registrations and approvals use a stable key scoped to the DSH session', async t => {
  const bridge = await startMcpBridge({ bridgeScript: 'bridge.mjs', tools: () => undefined, allowlist: () => '' })
  t.after(() => bridge.close())
  const base = `dsh-tools-${bridge.port}`
  assert.equal(mcpServerKey(bridge.port), base)
  assert.equal(mcpServerKey(bridge.port, ''), base)
  assert.equal(acpMcpServer(bridge, 'route').name, base)
  const sessionA = 'session-a'
  const sessionB = 'session-b'
  const keyA = mcpServerKey(bridge.port, sessionA)
  const keyB = mcpServerKey(bridge.port, sessionB)
  assert.match(keyA, new RegExp(`^${base}-[a-f0-9]{6}$`))
  assert.match(keyB, new RegExp(`^${base}-[a-f0-9]{6}$`))
  assert.equal(mcpServerKey(bridge.port, sessionA), keyA)
  assert.notEqual(keyA, keyB)
  const a = acpMcpServer(bridge, 'route-a', keyA)
  const b = acpMcpServer(bridge, 'route-b', keyB)
  assert.deepEqual([a.name, b.name], [keyA, keyB])
  for (const [declaration, route] of [[a, 'route-a'], [b, 'route-b']] as const) {
    const env = Object.fromEntries(declaration.env.map(({ name, value }) => [name, value]))
    assert.equal(env.DSH_MCP_SERVER_KEY, declaration.name)
    assert.equal(env.DSH_MCP_ROUTE, route)
  }

  const cfg = { ...defaultConfig(), mcpBridge: true, mcpConfigScope: 'acp', mcpBridgeScope: 'host-only',
    mcpUseHostToolPolicy: true } as const
  const schemas = [{ name: 'list_agents', description: 'List agents', parameters: { type: 'object' } }]
  const step = { agent: { session: { id: sessionA } }, signal: t.signal, schemas,
    toolSet: { view: () => new Map([['list_agents', {}]]) } }
  assert.equal(ownsNativeSubagentApproval(cfg, step, sessionA, keyA, `mcp_${keyA}_list_agents`), true)
  assert.equal(ownsNativeSubagentApproval(cfg, step, sessionA, keyA, `mcp_${keyB}_list_agents`), false)
  assert.equal(ownsNativeSubagentApproval(cfg, step, sessionB, keyB, `mcp_${keyB}_list_agents`), false)
})

test('bridge teardown prunes descriptor caches for its port in registry and ACP homes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-session-mcp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bridge = await startMcpBridge({ bridgeScript: 'bridge.mjs', tools: () => undefined, allowlist: () => '' })
  const registryHome = join(dir, 'registry', '.gemini')
  const acpHome = join(dir, 'account', '.gemini')
  const registryFile = join(registryHome, 'config', 'mcp_config.json')
  const acpFile = join(acpHome, 'config', 'mcp_config.json')
  const state: BridgeRegistryState = { bridge, restores: [], acpToolCacheFiles: new Set([acpFile]) }
  t.after(() => teardownBridgeState(state))
  registerBridgeMcpConfig(state, registryFile, false)
  const base = mcpServerKey(bridge.port)
  const remove = [base, mcpServerKey(bridge.port, 'session-a'), mcpServerKey(bridge.port, 'session-b')]
  const keep = [`${base}0-abcdef`, `${base}-other`, 'foreign-mcp']
  for (const home of [registryHome, acpHome]) {
    for (const name of [...remove, ...keep]) mkdirSync(join(home, 'antigravity-cli', 'mcp', name), { recursive: true })
  }
  await teardownBridgeState(state)
  assert.equal(existsSync(acpFile), false)
  for (const home of [registryHome, acpHome]) {
    for (const name of remove) assert.equal(existsSync(join(home, 'antigravity-cli', 'mcp', name)), false, name)
    for (const name of keep) assert.equal(existsSync(join(home, 'antigravity-cli', 'mcp', name)), true, name)
  }
})
