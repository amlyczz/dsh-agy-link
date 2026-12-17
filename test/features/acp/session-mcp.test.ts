import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import { AcpProcess } from '../../../src/features/acp/client.ts'
import { AcpMcpSessionCaches } from '../../../src/host/acp-mcp-session-cache.ts'
import { ownsNativeSubagentApproval } from '../../../src/host/acp-mcp-approval.ts'
import { acpMcpServer, registerBridgeMcpConfig, startMcpBridge, teardownBridgeState, type BridgeRegistryState } from '../../../src/host/mcp-bridge.ts'
import { mcpRegistryTargets, mcpServerKey, pruneStaleBridgeToolStateCaches } from '../../../src/host/mcp-registry.ts'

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
  assert.match(keyA, new RegExp(`^${base}-[a-f0-9]{12}$`))
  assert.match(keyB, new RegExp(`^${base}-[a-f0-9]{12}$`))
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

test('startup only removes old bridge caches on ports it can reserve', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-stale-mcp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = join(dir, '.gemini')
  const file = join(home, 'config', 'mcp_config.json')
  const root = join(home, 'antigravity-cli', 'mcp')
  const listen = async () => {
    const server = createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    return { port: (server.address() as { port: number }).port, server }
  }
  const live = await listen()
  t.after(() => new Promise<void>(done => live.server.close(() => done())))
  const current = await listen()
  t.after(() => new Promise<void>(done => current.server.close(() => done())))
  const stale = await listen()
  await new Promise<void>(done => stale.server.close(() => done()))
  const remove = [mcpServerKey(stale.port), mcpServerKey(stale.port, 'stale'), `dsh-tools-${stale.port}-abcdef`]
  const keep = [mcpServerKey(live.port, 'active'), mcpServerKey(current.port, 'current'),
    `dsh-tools-${stale.port}-invalid`, 'mcp__third_party', 'dsh-tools-65536']
  for (const name of [...remove, ...keep]) mkdirSync(join(root, name), { recursive: true })
  await pruneStaleBridgeToolStateCaches([file], current.port)
  for (const name of remove) assert.equal(existsSync(join(root, name)), false, name)
  for (const name of keep) assert.equal(existsSync(join(root, name)), true, name)
})

test('ACP cache survives while another native session shares its key and cleans up on exit', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-owned-mcp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'config', 'mcp_config.json')
  const server = mcpServerKey(40336, 'dsh-session')
  const cache = join(dir, 'antigravity-cli', 'mcp', server)
  mkdirSync(cache, { recursive: true })
  const tracker = new AcpMcpSessionCaches()
  const previous = new EventEmitter()
  const replacement = new EventEmitter()
  tracker.track(previous, 'old-native', file, server)
  tracker.track(replacement, 'new-native', file, server)
  tracker.track(replacement, 'new-native', file, server)
  previous.emit('session-closed', 'old-native')
  previous.emit('exit')
  assert.equal(existsSync(cache), true)
  replacement.emit('exit')
  assert.equal(existsSync(cache), false)
})

// Issue #378: a resident session must not keep serving the MCP tool catalog it
// was opened with after the MCP server config changes under the same
// account+workspace. Reuse is keyed by a normalized config fingerprint.
function mcpReuseProcess(logs: string[] = []) {
  const proc = new AcpProcess({ bin: 'unused', cwd: '/workspace', permissionMode: 'auto', log: (m) => logs.push(m) })
  const requests: Array<{ method: string; params: Record<string, unknown> }> = []
  proc.ensureInitialized = async () => ({})
  // Pretend the child is resident so confirmed-close takes the RPC path.
  Object.assign(proc, { alive: true, exited: false, child: { pid: 378, stdin: { write: () => true, end: () => {} } } })
  proc.request = async (method, params) => {
    requests.push({ method, params })
    return { sessionId: params.sessionId ?? 'sid-378' }
  }
  const opens = () => requests.filter(({ method }) => ['session/new', 'session/resume', 'session/load', 'session/close'].includes(method))
  return { proc, requests, opens }
}

const catalogA = [{
  name: 'catalog-a', command: 'node', args: ['a.mjs'],
  env: [{ name: 'API_KEY', value: 'secret-a-value' }, { name: 'DSH_MCP_ROUTE', value: 'route-1' }],
}]
const catalogB = [{
  name: 'catalog-b', command: 'node', args: ['b.mjs'],
  env: [{ name: 'API_KEY', value: 'secret-b-value' }],
}]

test('MCP config switch A→B→empty closes the cached session and reopens with only the new catalog (#378)', async () => {
  const logs: string[] = []
  const { proc, opens } = mcpReuseProcess(logs)
  const first = await proc.openSession({ cwd: '/workspace', mcpServers: catalogA })
  assert.equal(first.status, 'created')

  const switched = await proc.openSession({ cwd: '/workspace', resumeId: first.sessionId, mcpServers: catalogB })
  assert.notEqual(switched.status, 'cached', 'changed MCP config must not reuse the stale session')
  assert.deepEqual(opens().map(({ method }) => method), ['session/new', 'session/close', 'session/resume'])
  assert.deepEqual(opens()[2]?.params.mcpServers, catalogB)

  const emptied = await proc.openSession({ cwd: '/workspace', resumeId: first.sessionId, mcpServers: [] })
  assert.notEqual(emptied.status, 'cached', 'clearing the MCP config must not keep the old catalog')
  assert.deepEqual(opens().map(({ method }) => method),
    ['session/new', 'session/close', 'session/resume', 'session/close', 'session/resume'])
  assert.deepEqual(opens()[4]?.params.mcpServers, [])

  const before = opens().length
  const reused = await proc.openSession({ cwd: '/workspace', resumeId: first.sessionId })
  assert.equal(reused.status, 'cached', 'unchanged (empty) config reuses the session; undefined ≡ []')
  assert.equal(opens().length, before)

  for (const secret of ['secret-a-value', 'secret-b-value']) {
    assert.ok(!logs.some((line) => line.includes(secret)), 'logs must not expose MCP config plaintext')
  }
})

test('equivalent MCP config (key/env/server reorder, route rebind) reuses the cached session (#378)', async () => {
  const other = { name: 'catalog-c', command: 'node', args: ['c.mjs'], env: [] as Array<{ name: string; value: string }> }
  const { proc, opens } = mcpReuseProcess()
  const first = await proc.openSession({ cwd: '/workspace', mcpServers: [...catalogA, other] })
  // Same servers, list order swapped; catalog-a rebuilt with keys and env
  // entries in a different order and a fresh (hot-swappable) route token.
  const equivalent = [
    other,
    {
      env: [{ name: 'DSH_MCP_ROUTE', value: 'route-2' }, { value: 'secret-a-value', name: 'API_KEY' }],
      args: ['a.mjs'], command: 'node', name: 'catalog-a',
    },
  ]
  const reused = await proc.openSession({ cwd: '/workspace', resumeId: first.sessionId, mcpServers: equivalent })
  assert.equal(reused.status, 'cached')
  assert.deepEqual(opens().map(({ method }) => method), ['session/new'])
})

test('unconfirmed close on MCP config change fails closed instead of serving the stale catalog (#378)', async () => {
  const { proc, opens } = mcpReuseProcess()
  const first = await proc.openSession({ cwd: '/workspace', mcpServers: catalogA })
  const inner = proc.request
  proc.request = async (method, params) => {
    if (method === 'session/close') throw new Error('close refused')
    return inner(method, params)
  }
  await assert.rejects(
    proc.openSession({ cwd: '/workspace', resumeId: first.sessionId, mcpServers: catalogB }),
    /MCP config changed/,
  )
  assert.deepEqual(opens().map(({ method }) => method), ['session/new'],
    'no resume/new may run while the stale-catalog session is unconfirmed-closed')
})

test('session directory grants are part of reuse even for unchanged MCP servers', async () => {
  const { proc, opens } = mcpReuseProcess()
  const cwd = '/workspace'
  const opts = { cwd, mcpServers: catalogA }
  const first = await proc.openSession({ ...opts, addDirs: ['/one', '/two'] })
  const resume = { ...opts, resumeId: first.sessionId }
  assert.equal((await proc.openSession({ ...resume, addDirs: ['/two', cwd, '/one', '/one'] })).status, 'cached')
  assert.equal((await proc.openSession({ ...resume, addDirs: ['/two'] })).status, 'resumed')
  assert.deepEqual(opens().at(-1)?.params.additionalDirectories, ['/two'])
  assert.equal((await proc.openSession({ ...resume, cwd: '/other' })).status, 'resumed')
  assert.equal(opens().filter(r => r.method === 'session/close').length, 2)
})

test('AcpMcpSessionCaches.hold protects shared cache when a sibling closes mid-openSession (#388)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-open-hold-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'config', 'mcp_config.json')
  const serverName = mcpServerKey(40337, 'dsh-session')
  const cacheDir = join(dir, 'antigravity-cli', 'mcp', serverName)
  mkdirSync(cacheDir, { recursive: true })

  const caches = new AcpMcpSessionCaches()
  const proc = new EventEmitter()
  caches.track(proc, 'sid-a', file, serverName)

  // Session B acquires a hold before awaiting openSession().
  const releaseHold = caches.hold(file, serverName)
  proc.emit('session-closed', 'sid-a')
  assert.equal(existsSync(cacheDir), true, 'shared descriptor cache must survive while B is still opening')

  // B finishes opening and registers via track(), then releases the pre-open hold.
  caches.track(proc, 'sid-b', file, serverName)
  releaseHold()
  assert.equal(existsSync(cacheDir), true, 'tracked session B still owns the cache')

  proc.emit('session-closed', 'sid-b')
  assert.equal(existsSync(cacheDir), false, 'cache is pruned once the last owner closes')

  // Failed openSession still releases its hold cleanly when no tracked owners remain.
  mkdirSync(cacheDir, { recursive: true })
  const failedHold = caches.hold(file, serverName)
  assert.equal(existsSync(cacheDir), true)
  failedHold()
  assert.equal(existsSync(cacheDir), false, 'failed openSession hold releases cleanly')
})
