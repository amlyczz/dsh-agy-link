// Issue #379: an MCP config that exists but cannot be read/parsed (temp lock,
// interrupted write, truncated JSON) must never be treated as an empty config.
// Only a confirmed-missing file may be initialised; a failed exit-restore keeps
// exactly one pending record per file and retries on the next sync/teardown.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  mcpServerKey,
  registerBridgeMcpConfig,
  syncStandaloneSchemaDoctor,
  teardownBridgeState,
  writeMcpConfig,
  type BridgeRegistryState,
  type McpBridge,
} from '../../src/host/mcp-bridge.ts'

function fakeBridge(port: number): McpBridge {
  return {
    bridgeScript: '/nonexistent/bridge.mjs',
    token: 'tk',
    url: `http://127.0.0.1:${port}`,
    port,
    close: async () => undefined,
    noteToolsChanged: () => undefined,
    toolsEpoch: () => 0,
    bindProcessRoute: () => () => {},
  }
}

const TRUNCATED = '{"mcpServers":{"godot":{"command":"npx","args":["-y","godot-mcp"]'

test('writeMcpConfig initialises a confirmed-missing file and restore removes it (issue #379)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-379-missing-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'config', 'mcp_config.json')
  const restore = writeMcpConfig(file, fakeBridge(4311), undefined, false)
  assert.equal(restore.written, true)
  assert.ok(mcpServerKey(4311) in JSON.parse(readFileSync(file, 'utf8')).mcpServers)
  assert.equal(restore(), true, 'restore settles')
  assert.equal(existsSync(file), false, 'file we created is removed')
  assert.equal(restore(), true, 'settled restore is an idempotent no-op')
  assert.equal(existsSync(file), false)
})

test('writeMcpConfig preserves truncated/unreadable/invalid existing config instead of emptying it (issue #379)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-379-truncated-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const logs: string[] = []
  const log = (m: string) => logs.push(m)

  // Truncated JSON (interrupted write).
  const file = join(dir, 'mcp_config.json')
  writeFileSync(file, TRUNCATED)
  const refused = writeMcpConfig(file, fakeBridge(4312), log, false)
  assert.equal(refused.written, false, 'nothing may be written over an unparseable registry')
  assert.equal(readFileSync(file, 'utf8'), TRUNCATED, 'original bytes preserved')
  assert.ok(logs.some((m) => m.includes('mcp_config.json')), 'a warning names the file')
  assert.equal(refused(), true, 'a never-written restore settles as a no-op')
  assert.equal(readFileSync(file, 'utf8'), TRUNCATED)

  // Retry after recovery: the fixed file keeps its foreign server.
  const fixed = JSON.stringify({ mcpServers: { godot: { command: 'npx' } }, sentinel: 1 }, null, 2) + '\n'
  writeFileSync(file, fixed)
  const restore = writeMcpConfig(file, fakeBridge(4312), log, false)
  assert.equal(restore.written, true)
  const merged = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok('godot' in merged.mcpServers && mcpServerKey(4312) in merged.mcpServers)
  assert.equal(restore(), true)
  assert.equal(readFileSync(file, 'utf8'), fixed, 'restore returns the recovered bytes')

  // Exists but unreadable (a directory where the file belongs => EISDIR).
  const blocked = join(dir, 'blocked', 'mcp_config.json')
  mkdirSync(blocked, { recursive: true })
  const refused2 = writeMcpConfig(blocked, fakeBridge(4312), log, false)
  assert.equal(refused2.written, false)
  assert.ok(statSync(blocked).isDirectory(), 'unreadable path left untouched')

  // Valid JSON whose mcpServers is not an object must not be emptied either.
  const invalidShape = join(dir, 'invalid-shape.json')
  const invalidBytes = '{"mcpServers":"godot"}\n'
  writeFileSync(invalidShape, invalidBytes)
  assert.equal(writeMcpConfig(invalidShape, fakeBridge(4312), log, false).written, false)
  assert.equal(readFileSync(invalidShape, 'utf8'), invalidBytes)
})

test('writeMcpConfig merges into a BOM registry and restores its exact bytes (issue #379)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-379-bom-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'mcp_config.json')
  const original = '\uFEFF' + JSON.stringify({ mcpServers: { godot: { command: 'npx' } } }, null, 2) + '\n'
  writeFileSync(file, original)
  const restore = writeMcpConfig(file, fakeBridge(4313), undefined, false)
  assert.equal(restore.written, true)
  const merged = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok('godot' in merged.mcpServers, 'foreign server survives a BOM registry')
  assert.equal(restore(), true)
  assert.equal(readFileSync(file, 'utf8'), original)
})

test('registerBridgeMcpConfig retries a refused write on the next sync without duplicating restores (issue #379)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-379-register-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'mcp_config.json')
  writeFileSync(file, TRUNCATED)
  const logs: string[] = []
  const state: BridgeRegistryState = { bridge: fakeBridge(4314), restores: [], log: (m) => logs.push(m) }

  registerBridgeMcpConfig(state, file, false)
  registerBridgeMcpConfig(state, file, false)
  assert.equal(state.restores.length, 0, 'refused writes record no restore and stay retryable')
  assert.equal(readFileSync(file, 'utf8'), TRUNCATED)

  const fixed = JSON.stringify({ mcpServers: { godot: { command: 'npx' } } }, null, 2) + '\n'
  writeFileSync(file, fixed)
  registerBridgeMcpConfig(state, file, false)
  assert.equal(state.restores.length, 1, 'retry after recovery registers exactly once')
  const written = readFileSync(file, 'utf8')
  assert.ok(mcpServerKey(4314) in JSON.parse(written).mcpServers)
  registerBridgeMcpConfig(state, file, false)
  assert.equal(state.restores.length, 1, 'no duplicate restore for the same file')
  assert.equal(readFileSync(file, 'utf8'), written, 'no duplicate write')

  await teardownBridgeState(state)
  assert.equal(state.restores.length, 0)
  assert.equal(readFileSync(file, 'utf8'), fixed)
})

test('failed exit-restore keeps one pending record per file and retries until it settles (issue #379)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-379-pending-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'mcp_config.json')
  const original = JSON.stringify({ mcpServers: { godot: { command: 'npx' } } }, null, 2) + '\n'
  writeFileSync(file, original)
  const logs: string[] = []
  const state: BridgeRegistryState = { bridge: fakeBridge(4315), restores: [], log: (m) => logs.push(m) }
  registerBridgeMcpConfig(state, file, false)
  assert.equal(state.restores.length, 1)
  const published = readFileSync(file, 'utf8')

  // Exit while the file is truncated by an interrupted foreign write.
  writeFileSync(file, TRUNCATED)
  await teardownBridgeState(state)
  assert.equal(readFileSync(file, 'utf8'), TRUNCATED, 'unparseable file preserved, not emptied')
  assert.equal(state.restores.length, 1, 'pending restore is retained, not dropped')
  assert.ok(logs.length > 0, 'the failed restore warns')

  // A second exit attempt while still broken keeps exactly one record.
  await teardownBridgeState(state)
  assert.equal(state.restores.length, 1)
  assert.equal(readFileSync(file, 'utf8'), TRUNCATED)

  // Recovery: the file is readable again and still carries our entry.
  writeFileSync(file, published)
  await teardownBridgeState(state)
  assert.equal(state.restores.length, 0, 'pending record cleared on success')
  assert.equal(readFileSync(file, 'utf8'), original, 'our entry removed, foreign config restored')

  // Further teardowns write nothing.
  await teardownBridgeState(state)
  assert.equal(readFileSync(file, 'utf8'), original)
})

test('pending restore also survives an unreadable file and settles after recovery (issue #379)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-379-pending-dir-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'mcp_config.json')
  const state: BridgeRegistryState = { bridge: fakeBridge(4316), restores: [], log: () => undefined }
  registerBridgeMcpConfig(state, file, false)
  const published = readFileSync(file, 'utf8')

  rmSync(file)
  mkdirSync(file)
  await teardownBridgeState(state)
  assert.equal(state.restores.length, 1, 'unreadable (EISDIR) restore stays pending')
  assert.ok(statSync(file).isDirectory())

  rmSync(file, { recursive: true })
  writeFileSync(file, published)
  await teardownBridgeState(state)
  assert.equal(state.restores.length, 0)
  assert.equal(existsSync(file), false, 'created-by-us registry removed once readable again')
})

test('standalone schema doctor preserves unreadable config and retries its pending unwrap (issue #379)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-379-doctor-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const shim = join(dir, 'mcp-sanitize.mjs')
  writeFileSync(shim, '// dummy shim\n')
  const file = join(dir, 'mcp_config.json')
  const logs: string[] = []
  const opts = { shimScript: shim, nodeBin: process.execPath, isElectron: false, log: (m: string) => logs.push(m) }
  const state: BridgeRegistryState = { bridge: null, restores: [], log: opts.log }

  // Enabled sync over a truncated registry: preserve + warn, record nothing.
  writeFileSync(file, TRUNCATED)
  syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: true })
  assert.equal(readFileSync(file, 'utf8'), TRUNCATED)
  assert.equal(state.doctorRestores?.length ?? 0, 0)
  assert.ok(logs.some((m) => m.includes('mcp_config.json')))

  // After recovery the next sync wraps and records one restore.
  writeFileSync(file, JSON.stringify({ mcpServers: { godot: { command: 'npx', args: ['-y', 'godot-mcp'] } } }, null, 2) + '\n')
  syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: true })
  const wrapped = readFileSync(file, 'utf8')
  assert.equal(JSON.parse(wrapped).mcpServers.godot.command, process.execPath)
  assert.equal(state.doctorRestores?.length, 1)

  // Disable while truncated: pending unwrap retained exactly once.
  writeFileSync(file, TRUNCATED)
  syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: false })
  assert.equal(readFileSync(file, 'utf8'), TRUNCATED)
  assert.equal(state.doctorRestores?.length, 1, 'failed unwrap stays pending')
  syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: false })
  assert.equal(state.doctorRestores?.length, 1, 'retry does not duplicate the pending record')

  // Recovery: retry unwraps and clears the record; further syncs write nothing.
  writeFileSync(file, wrapped)
  syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: false })
  assert.equal(state.doctorRestores?.length, 0)
  const unwrapped = readFileSync(file, 'utf8')
  assert.equal(JSON.parse(unwrapped).mcpServers.godot.command, 'npx')
  syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: false })
  assert.equal(readFileSync(file, 'utf8'), unwrapped, 'no duplicate write after settling')

  await teardownBridgeState(state)
})
