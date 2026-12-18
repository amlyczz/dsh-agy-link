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
  reconcileBridgeScopeRestores,
  registerBridgeMcpConfig,
  retryPendingBridgeRestores,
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

// PR #384 review (P1): active standalone-doctor wrappers must be undone when
// their target leaves the configured scope or the shim disappears, not only
// when the doctor is disabled outright.
test('standalone schema doctor unwraps targets that leave scope while still enabled (PR #384 P1)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-384-shrink-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const shim = join(dir, 'mcp-sanitize.mjs')
  writeFileSync(shim, '// dummy shim\n')
  const opts = { shimScript: shim, nodeBin: process.execPath, isElectron: false, log: () => undefined }
  const globalFile = join(dir, 'global', 'mcp_config.json')
  const workspaceFile = join(dir, 'workspace', '.mcp.json')
  for (const file of [globalFile, workspaceFile]) {
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, JSON.stringify({ mcpServers: { godot: { command: 'npx', args: ['-y', 'godot-mcp'] } } }, null, 2) + '\n')
  }
  const state: BridgeRegistryState = { bridge: null, restores: [] }

  // scope global|both: both registries wrapped, one active restore each.
  syncStandaloneSchemaDoctor(state, [globalFile, workspaceFile], { ...opts, enabled: true })
  assert.equal(JSON.parse(readFileSync(globalFile, 'utf8')).mcpServers.godot.command, process.execPath)
  assert.equal(state.doctorRestores?.length, 2)

  // scope shrinks to workspace (doctor still enabled): the global registry is
  // unwrapped instead of pointing at the shim forever; workspace stays wrapped.
  syncStandaloneSchemaDoctor(state, [workspaceFile], { ...opts, enabled: true })
  assert.equal(JSON.parse(readFileSync(globalFile, 'utf8')).mcpServers.godot.command, 'npx', 'out-of-scope target unwrapped')
  assert.equal(JSON.parse(readFileSync(workspaceFile, 'utf8')).mcpServers.godot.command, process.execPath, 'in-scope target stays wrapped')
  assert.equal(state.doctorRestores?.length, 1, 'only the in-scope restore remains active')

  // Re-adding the target re-wraps it and records a fresh restore.
  syncStandaloneSchemaDoctor(state, [globalFile, workspaceFile], { ...opts, enabled: true })
  assert.equal(JSON.parse(readFileSync(globalFile, 'utf8')).mcpServers.godot.command, process.execPath)
  assert.equal(state.doctorRestores?.length, 2)
})

test('standalone schema doctor unwraps everything when the shim disappears (PR #384 P1)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-384-shim-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const shim = join(dir, 'mcp-sanitize.mjs')
  writeFileSync(shim, '// dummy shim\n')
  const opts = { shimScript: shim, nodeBin: process.execPath, isElectron: false, log: () => undefined }
  const file = join(dir, 'mcp_config.json')
  writeFileSync(file, JSON.stringify({ mcpServers: { godot: { command: 'npx', args: ['-y', 'godot-mcp'] } } }, null, 2) + '\n')
  const state: BridgeRegistryState = { bridge: null, restores: [] }

  syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: true })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).mcpServers.godot.command, process.execPath)
  assert.equal(state.doctorRestores?.length, 1)

  // Shim deleted (plugin upgrade/removal) while the doctor stays enabled:
  // the wrapper must come off instead of pointing agy at a missing shim.
  rmSync(shim)
  syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: true })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).mcpServers.godot.command, 'npx', 'wrapper undone when shim is gone')
  assert.equal(state.doctorRestores?.length, 0)

  // Shim back: next sync re-wraps and records a restore again.
  writeFileSync(shim, '// dummy shim\n')
  syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: true })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).mcpServers.godot.command, process.execPath)
  assert.equal(state.doctorRestores?.length, 1)
})

test('out-of-scope unwrap that fails stays pending and retries on later enabled syncs (PR #384 P1)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-384-shrink-pending-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const shim = join(dir, 'mcp-sanitize.mjs')
  writeFileSync(shim, '// dummy shim\n')
  const opts = { shimScript: shim, nodeBin: process.execPath, isElectron: false, log: () => undefined }
  const file = join(dir, 'mcp_config.json')
  writeFileSync(file, JSON.stringify({ mcpServers: { godot: { command: 'npx', args: ['-y', 'godot-mcp'] } } }, null, 2) + '\n')
  const state: BridgeRegistryState = { bridge: null, restores: [] }

  syncStandaloneSchemaDoctor(state, [file], { ...opts, enabled: true })
  const wrapped = readFileSync(file, 'utf8')
  assert.equal(state.doctorRestores?.length, 1)

  // Target leaves scope while the file is truncated: unwrap fails, one
  // pending record is kept (file preserved byte-for-byte).
  writeFileSync(file, TRUNCATED)
  syncStandaloneSchemaDoctor(state, [], { ...opts, enabled: true })
  assert.equal(readFileSync(file, 'utf8'), TRUNCATED)
  assert.equal(state.doctorRestores?.length, 1, 'failed out-of-scope unwrap stays pending')

  // Recovery: a later enabled sync retries the pending unwrap even though
  // the target is still out of scope.
  writeFileSync(file, wrapped)
  syncStandaloneSchemaDoctor(state, [], { ...opts, enabled: true })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).mcpServers.godot.command, 'npx')
  assert.equal(state.doctorRestores?.length, 0)
})

// PR #384 review (P2): a pending bridge restore must be retried on the next
// sync even when the bridge stays disabled/absent — prune cannot remove the
// stale entry because its DSH_MCP_PID is this live process.
test('pending bridge restore retries while the bridge is disabled/absent (PR #384 P2)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-384-disabled-retry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'mcp_config.json')
  const original = JSON.stringify({ mcpServers: { godot: { command: 'npx' } } }, null, 2) + '\n'
  writeFileSync(file, original)
  const state: BridgeRegistryState = { bridge: fakeBridge(4317), restores: [], log: () => undefined }
  registerBridgeMcpConfig(state, file, false)
  const published = readFileSync(file, 'utf8')
  assert.ok(mcpServerKey(4317) in JSON.parse(published).mcpServers)

  // Bridge disabled; teardown restore fails on the truncated file.
  writeFileSync(file, TRUNCATED)
  await teardownBridgeState(state)
  assert.equal(state.bridge, null)
  assert.equal(state.restores.length, 1, 'pending restore retained after failed teardown')

  // File recovers; the next sync with the bridge still disabled retries the
  // pending restore (via the same entry point syncMcpBridge calls) instead
  // of leaving the stale dsh-tools entry behind forever.
  writeFileSync(file, published)
  retryPendingBridgeRestores(state)
  assert.equal(state.restores.length, 0, 'pending record cleared by disabled-state sync retry')
  assert.equal(readFileSync(file, 'utf8'), original, 'stale bridge entry removed, foreign config restored')
})

// PR #384 review (non-blocking): toggling schemaDoctor re-registers the same
// file; if teardown then fails, only one pending record per file may remain.
test('schemaDoctor toggle does not duplicate the pending restore for one file (PR #384)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-384-dedupe-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'mcp_config.json')
  writeFileSync(file, JSON.stringify({ mcpServers: { godot: { command: 'npx' } } }, null, 2) + '\n')
  const state: BridgeRegistryState = { bridge: fakeBridge(4318), restores: [], log: () => undefined }
  registerBridgeMcpConfig(state, file, true)
  registerBridgeMcpConfig(state, file, false)
  const published = readFileSync(file, 'utf8')

  writeFileSync(file, TRUNCATED)
  await teardownBridgeState(state)
  assert.equal(state.restores.length, 1, 'exactly one pending record per file after a toggle')

  writeFileSync(file, published)
  await teardownBridgeState(state)
  assert.equal(state.restores.length, 0)
  const restored = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok(!(mcpServerKey(4318) in restored.mcpServers), 'bridge entry removed')
  assert.equal(restored.mcpServers.godot.command, 'npx', 'foreign server intact')
})

test('reconcileBridgeScopeRestores removes bridge entries from files that leave mcpConfigScope while running', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-scope-shrink-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const globalFile = join(dir, 'global', 'mcp_config.json')
  const workspaceFile = join(dir, 'workspace', '.mcp.json')
  const originalGlobal = JSON.stringify({ mcpServers: { godot: { command: 'npx' } } }, null, 2) + '\n'
  const originalWs = JSON.stringify({ mcpServers: { blender: { command: 'uvx' } } }, null, 2) + '\n'
  mkdirSync(join(globalFile, '..'), { recursive: true })
  mkdirSync(join(workspaceFile, '..'), { recursive: true })
  writeFileSync(globalFile, originalGlobal)
  writeFileSync(workspaceFile, originalWs)

  const state: BridgeRegistryState = { bridge: fakeBridge(4319), restores: [], log: () => undefined }
  registerBridgeMcpConfig(state, globalFile, false)
  registerBridgeMcpConfig(state, workspaceFile, false)
  assert.equal(state.restores.length, 2)

  // Shrink scope to workspaceFile only (e.g. both -> workspace).
  reconcileBridgeScopeRestores(state, [workspaceFile])
  assert.equal(readFileSync(globalFile, 'utf8'), originalGlobal, 'out-of-scope global config restored immediately')
  assert.ok(mcpServerKey(4319) in JSON.parse(readFileSync(workspaceFile, 'utf8')).mcpServers, 'in-scope workspace stays registered')
  assert.equal(state.restores.length, 1)

  // Re-adding globalFile re-registers cleanly.
  registerBridgeMcpConfig(state, globalFile, false)
  assert.ok(mcpServerKey(4319) in JSON.parse(readFileSync(globalFile, 'utf8')).mcpServers)
  assert.equal(state.restores.length, 2)

  await teardownBridgeState(state)
})
