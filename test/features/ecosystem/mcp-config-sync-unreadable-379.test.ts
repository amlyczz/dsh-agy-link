// Issue #379 (ecosystem sync side): a primary or target MCP config that exists
// but cannot be read/parsed must be preserved and reported, never merged as if
// it were empty. The next sync retries; only a confirmed-missing target is
// initialised from the primary.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import type { ManagedAccount } from '../../../src/common/pool-types.ts'
import { EcosystemService } from '../../../src/features/ecosystem/index.ts'
import { syncEcosystemToPool, syncEcosystemToPoolAsync } from '../../../src/features/ecosystem/sync.ts'

function makeAccount(dir: string, id: string): ManagedAccount {
  return { id, alias: id, dir, enabled: true, createdAt: 0, cooldowns: {}, quotas: {} }
}

const TRUNCATED = '{"mcpServers":{"godot":{"command":"npx"'

function layout(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'agy-379-eco-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const primary = join(root, 'primary')
  const accDir = join(root, 'acc2')
  const pCfg = join(primary, '.gemini', 'config')
  const tCfg = join(accDir, '.gemini', 'config')
  mkdirSync(pCfg, { recursive: true })
  mkdirSync(tCfg, { recursive: true })
  return { root, primary, accDir, pCfg, tCfg, accounts: [makeAccount(accDir, 'acc_2')] }
}

test('ecosystem sync preserves a truncated target mcp_config.json and retries after recovery (issue #379)', (t) => {
  const { primary, pCfg, tCfg, accounts } = layout(t)
  writeFileSync(join(pCfg, 'mcp_config.json'), JSON.stringify({
    mcpServers: { 'user-mcp': { command: 'echo', args: ['ok'] } },
  }))
  writeFileSync(join(tCfg, 'mcp_config.json'), TRUNCATED)
  const logs: string[] = []
  const sync = () => syncEcosystemToPool({ primaryHome: primary, accounts, log: (m) => logs.push(m) })

  const report1 = sync()
  assert.equal(readFileSync(join(tCfg, 'mcp_config.json'), 'utf8'), TRUNCATED, 'truncated target preserved')
  assert.ok(report1.errors.some((e) => e.error.includes('mcp_config.json')), 'failure is reported, not silent')
  assert.ok(logs.some((m) => m.includes('mcp_config.json')), 'failure warns')

  const report2 = sync()
  assert.equal(readFileSync(join(tCfg, 'mcp_config.json'), 'utf8'), TRUNCATED, 'retry while broken still preserves')
  assert.equal(report2.errors.filter((e) => e.error.includes('mcp_config.json')).length, 1, 'one error per file per sync')

  // Recovery: target readable again, keeping its own bridge entry + extra keys.
  writeFileSync(join(tCfg, 'mcp_config.json'), JSON.stringify({
    mcpServers: { 'dsh-tools-4317': { url: 'http://acc2-bridge/mcp' } },
    keepMe: 123,
  }))
  const report3 = sync()
  assert.equal(report3.errors.length, 0)
  const merged = JSON.parse(readFileSync(join(tCfg, 'mcp_config.json'), 'utf8'))
  assert.equal(merged.keepMe, 123)
  assert.equal(merged.mcpServers['dsh-tools-4317'].url, 'http://acc2-bridge/mcp')
  assert.deepEqual(merged.mcpServers['user-mcp'], { command: 'echo', args: ['ok'] })

  const report4 = sync()
  assert.equal(report4.copiedFiles, 0, 'settled sync writes nothing twice')
})

test('ecosystem sync preserves the target when the primary mcp_config.json is truncated (issue #379)', (t) => {
  const { primary, pCfg, tCfg, accounts } = layout(t)
  const targetBytes = JSON.stringify({ mcpServers: { 'acc-only': { command: 'x' } } }, null, 2) + '\n'
  writeFileSync(join(pCfg, 'mcp_config.json'), TRUNCATED)
  writeFileSync(join(tCfg, 'mcp_config.json'), targetBytes)

  const report1 = syncEcosystemToPool({ primaryHome: primary, accounts })
  assert.equal(readFileSync(join(tCfg, 'mcp_config.json'), 'utf8'), targetBytes)
  assert.ok(report1.errors.some((e) => e.error.includes('mcp_config.json')))

  writeFileSync(join(pCfg, 'mcp_config.json'), JSON.stringify({ mcpServers: { 'user-mcp': { command: 'echo' } } }))
  const report2 = syncEcosystemToPool({ primaryHome: primary, accounts })
  assert.equal(report2.errors.length, 0)
  const merged = JSON.parse(readFileSync(join(tCfg, 'mcp_config.json'), 'utf8'))
  assert.ok('user-mcp' in merged.mcpServers)
})

test('ecosystem sync initialises only a confirmed-missing target and preserves unreadable/truncated siblings (issue #379)', async (t) => {
  const { primary, pCfg, tCfg, accounts } = layout(t)
  writeFileSync(join(pCfg, 'mcp_config.json'), JSON.stringify({ mcpServers: { 'user-mcp': { command: 'echo' } } }))
  writeFileSync(join(pCfg, 'hooks.json'), JSON.stringify({ 'user-lint': { PostToolUse: [] } }))
  writeFileSync(join(pCfg, 'config.json'), JSON.stringify({ plugins: { p1: { enabled: true } } }))
  // Target mcp missing (initialise), hooks/config truncated (preserve).
  writeFileSync(join(tCfg, 'hooks.json'), '{"user-lint":')
  writeFileSync(join(tCfg, 'config.json'), '{"accountSpecific":tru')

  const report = await syncEcosystemToPoolAsync({ primaryHome: primary, accounts })
  assert.ok(existsSync(join(tCfg, 'mcp_config.json')), 'missing target initialised from primary')
  assert.ok('user-mcp' in JSON.parse(readFileSync(join(tCfg, 'mcp_config.json'), 'utf8')).mcpServers)
  assert.equal(readFileSync(join(tCfg, 'hooks.json'), 'utf8'), '{"user-lint":', 'truncated hooks preserved')
  assert.equal(readFileSync(join(tCfg, 'config.json'), 'utf8'), '{"accountSpecific":tru', 'truncated config preserved')
  assert.ok(report.errors.some((e) => e.error.includes('hooks.json')))
  assert.ok(report.errors.some((e) => e.error.includes('config.json')))

  // Unreadable target (directory in place of the file) is preserved too.
  rmSync(join(tCfg, 'mcp_config.json'))
  mkdirSync(join(tCfg, 'mcp_config.json'))
  const report2 = syncEcosystemToPool({ primaryHome: primary, accounts })
  assert.ok(statSync(join(tCfg, 'mcp_config.json')).isDirectory())
  assert.ok(report2.errors.some((e) => e.error.includes('mcp_config.json')))
})

test('setPluginEnabled refuses to empty an unreadable config.json but initialises a missing one (issue #379)', (t) => {
  const { primary, pCfg, accDir } = layout(t)
  const cfg = defaultConfig()
  cfg.syncAccountCustomizations = false
  const eco = new EcosystemService({
    primaryHome: primary,
    pool: { getAccounts: () => [makeAccount(accDir, 'acc_2')] },
    getConfig: () => cfg,
  })
  const configFile = join(pCfg, 'config.json')

  // Missing: initialised.
  eco.setPluginEnabled('demo-plugin', false)
  assert.equal(JSON.parse(readFileSync(configFile, 'utf8')).plugins['demo-plugin'].enabled, false)

  // Truncated: preserved, error surfaced.
  writeFileSync(configFile, '{"plugins":{"demo-plugin":{"enabled":tru')
  assert.throws(() => eco.setPluginEnabled('demo-plugin', true), /config\.json/)
  assert.equal(readFileSync(configFile, 'utf8'), '{"plugins":{"demo-plugin":{"enabled":tru')

  // Valid again: other settings survive the toggle.
  writeFileSync(configFile, JSON.stringify({ sentinel: 7, plugins: { other: { enabled: true } } }))
  eco.setPluginEnabled('demo-plugin', true)
  const doc = JSON.parse(readFileSync(configFile, 'utf8'))
  assert.equal(doc.sentinel, 7)
  assert.equal(doc.plugins.other.enabled, true)
  assert.equal(doc.plugins['demo-plugin'].enabled, true)
})
