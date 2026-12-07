import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  inspectEcosystem,
  parseMarkdownFrontmatter,
  stripBom,
} from '../../../src/features/ecosystem/inventory.ts'
import { syncEcosystemToPool } from '../../../src/features/ecosystem/sync.ts'

test('stripBom and parseMarkdownFrontmatter handle UTF-8 BOM and summary fallback', () => {
  assert.equal(stripBom('\uFEFF{"ok":true}'), '{"ok":true}')
  const meta = parseMarkdownFrontmatter('\uFEFF---\nname: BomRule\nsummary: Short rule summary\n---\n\n# Body\n')
  assert.equal(meta.name, 'BomRule')
  assert.equal(meta.description, 'Short rule summary')
})

test('inspectEcosystem discovers ~/.agents/skills versioned semver winners, rules descriptions, and 1.1.0 plugins', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-eco-1524-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'primary-home')

  // Versioned skill under ~/.agents/skills/<pkg>/<ver>/SKILL.md
  for (const [ver, desc] of [
    ['1.2.0', 'Older minor'],
    ['1.10.0', 'Newest semver minor'],
    ['1.0.0', 'Baseline release'],
  ] as const) {
    const dir = join(home, '.agents', 'skills', 'code-review', ver)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `\uFEFF---\nname: code-review\ndescription: ${desc}\n---\n`, 'utf8')
  }

  // Rule with summary frontmatter
  const rulesDir = join(home, '.gemini', 'config', 'rules')
  mkdirSync(rulesDir, { recursive: true })
  writeFileSync(join(rulesDir, 'safety.md'), '\uFEFF---\nsummary: Enforce strict audit\n---\nDetails', 'utf8')

  // Agent Plugin 1.1.0 manifest + .antigravity-plugin/mcp.json (with UTF-8 BOM)
  const pluginDir = join(home, '.gemini', 'config', 'plugins', 'suite-plugin')
  mkdirSync(join(pluginDir, '.antigravity-plugin'), { recursive: true })
  writeFileSync(
    join(pluginDir, '.antigravity-plugin', 'plugin.json'),
    '\uFEFF{"name":"Suite Plugin","version":"1.1.0","description":"Plugin v1.1.0"}',
    'utf8',
  )
  writeFileSync(
    join(pluginDir, '.antigravity-plugin', 'mcp.json'),
    '\uFEFF{"mcpServers":{"docs":{"command":"npx","args":["docs-mcp"]},"dsh-tools":{"command":"node"}}}',
    'utf8',
  )

  const snap = inspectEcosystem({ primaryHome: home })
  const skill = snap.skills.find((s) => s.name === 'code-review')
  assert.ok(skill)
  assert.equal(skill.version, '1.10.0')
  assert.equal(skill.description, 'Newest semver minor')

  const rule = snap.rules.find((r) => r.name === 'safety.md')
  assert.ok(rule)
  assert.equal(rule.description, 'Enforce strict audit')

  const plugin = snap.plugins.find((p) => p.id === 'suite-plugin')
  assert.ok(plugin)
  assert.equal(plugin.name, 'Suite Plugin')
  assert.equal(plugin.hasMcp, true)
  const docsMcp = snap.mcpServers.find((m) => m.name === 'docs')
  assert.ok(docsMcp)
  assert.equal(docsMcp.pluginName, 'suite-plugin')
  assert.equal(snap.mcpServers.some((m) => m.name === 'dsh-tools'), false)
})

test('syncEcosystemToPool preserves clean mcp_config.json when primary contains UTF-8 BOM', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-eco-sync-bom-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const primaryHome = join(root, 'primary')
  const accountHome = join(root, 'acc2')
  mkdirSync(join(primaryHome, '.gemini', 'config'), { recursive: true })
  mkdirSync(accountHome, { recursive: true })
  writeFileSync(
    join(primaryHome, '.gemini', 'config', 'mcp_config.json'),
    '\uFEFF{"mcpServers":{"ctx":{"command":"npx","args":["ctx"]},"dsh-tools-1":{"command":"node"}}}',
    'utf8',
  )

  const res = syncEcosystemToPool({
    primaryHome,
    accounts: [{ id: 'acc2', alias: 'Second', dir: accountHome, enabled: true, createdAt: 1, quotas: {}, cooldowns: {} }],
  })
  assert.ok(res.copiedFiles >= 1)
  assert.deepEqual(res.syncedAccounts, ['acc2'])
  const syncedSnap = inspectEcosystem({ primaryHome: accountHome })
  assert.equal(syncedSnap.mcpServers.some((m) => m.name === 'ctx'), true)
  assert.equal(syncedSnap.mcpServers.some((m) => m.name === 'dsh-tools-1'), false)
})
