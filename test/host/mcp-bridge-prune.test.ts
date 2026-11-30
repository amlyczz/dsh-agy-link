// Dead bridge registrations must be pruned even when the bridge is OFF
// (issue #243). Nothing else writes these files in that state, so a host that
// was force-killed leaves `dsh-tools-<port>` entries behind and every agy
// spawn keeps dialing an MCP server that no longer exists.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pruneDeadBridgeEntries } from '../../src/host/mcp-bridge.ts'

function withConfig(servers: Record<string, unknown>): { file: string; read: () => Record<string, Record<string, unknown>>; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-prune-'))
  const file = join(dir, '.gemini', 'config', 'mcp_config.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ mcpServers: servers }, null, 2) + '\n', 'utf8')
  return {
    file,
    read: () => (JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: Record<string, Record<string, unknown>> }).mcpServers,
    done: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }),
  }
}

test('prunes dead and PID-less bridge entries, keeps live ones and foreign servers', () => {
  const deadPid = 999_999
  const cfg = withConfig({
    'dsh-tools': { type: 'stdio' },
    'dsh-tools-58180': { type: 'stdio', env: { DSH_MCP_PID: String(deadPid) } },
    'dsh-tools-59531': { type: 'stdio', env: { DSH_MCP_PID: String(process.pid) } },
    'dsh-tools-1234': { type: 'stdio', env: {} },
    godot: { command: 'godot-mcp', args: [] },
  })
  try {
    const logs: string[] = []
    const removed = pruneDeadBridgeEntries(cfg.file, (m) => logs.push(m))
    assert.equal(removed, 3, 'the portless key, the dead PID and the PID-less legacy entry')
    assert.deepEqual(Object.keys(cfg.read()).sort(), ['dsh-tools-59531', 'godot'], 'a live bridge and a foreign server survive')
    assert.equal(logs.length, 1, 'the prune is reported once')
    assert.match(logs[0]!, /pruned 3/)
    // Idempotent: a second pass has nothing to do and does not rewrite the file.
    const before = readFileSync(cfg.file, 'utf8')
    assert.equal(pruneDeadBridgeEntries(cfg.file, () => undefined), 0)
    assert.equal(readFileSync(cfg.file, 'utf8'), before)
  } finally {
    cfg.done()
  }
})

test('a missing or unreadable registry is not an error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-prune-missing-'))
  try {
    assert.equal(pruneDeadBridgeEntries(join(dir, 'nope.json'), () => undefined), 0)
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{ not json', 'utf8')
    assert.equal(pruneDeadBridgeEntries(bad, () => undefined), 0)
    assert.equal(readFileSync(bad, 'utf8'), '{ not json', 'an unparsable file is left untouched')
    const noServers = join(dir, 'plain.json')
    writeFileSync(noServers, JSON.stringify({ other: true }), 'utf8')
    assert.equal(pruneDeadBridgeEntries(noServers, () => undefined), 0)
    assert.deepEqual(JSON.parse(readFileSync(noServers, 'utf8')), { other: true })
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})
