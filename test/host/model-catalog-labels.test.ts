import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_FALLBACK_MODELS, defaultConfig, type PluginConfig } from '../../src/common/types.ts'
import type { ManagedAccount } from '../../src/common/pool-types.ts'
import {
  foldEfforts,
  isPlaceholderModelName,
  ModelCatalog,
  sanitizeCatalogEntries,
} from '../../src/host/models.ts'
import { listAvailableModels, resolveModelInfo, type ModelResolutionDeps } from '../../src/provider/model-resolution.ts'

function makeAccount(id: string, enabled = true): ManagedAccount {
  return { id, alias: id, dir: `/tmp/${id}`, enabled, createdAt: 0, cooldowns: {} } as unknown as ManagedAccount
}

test('foldEfforts strips hyphen-delimited effort suffixes on raw slugs without leaving a trailing dash', () => {
  const folded = foldEfforts([
    { slug: 'gemini-4-neon-high', label: 'gemini-4-neon-high' },
    { slug: 'gemini-4-neon-xhigh', label: 'gemini-4-neon-xhigh' },
    { slug: 'claude-opus-5-5-low', label: 'claude-opus-5-5-low' },
    { slug: 'claude-opus-5-5-high', label: 'claude-opus-5-5-high' },
  ])
  const neon = folded.find((e) => e.id === 'gemini-4-neon')
  const opus = folded.find((e) => e.id === 'claude-opus-5-5')
  assert.ok(neon)
  assert.equal(neon.name, 'gemini-4-neon')
  assert.deepEqual(neon.efforts, ['high', 'xhigh'])
  assert.ok(opus)
  assert.equal(opus.name, 'claude-opus-5-5')
  assert.deepEqual(opus.efforts, ['low', 'high'])
})

test('foldEfforts does not clip unrelated words ending in effort substrings', () => {
  const folded = foldEfforts([
    { slug: 'gemini-4-yellow-low', label: 'Gemini Yellow' },
    { slug: 'gemini-4-yellow-high', label: 'Gemini Yellow' },
  ])
  assert.equal(folded.length, 1)
  assert.equal(folded[0]?.id, 'gemini-4-yellow')
  assert.equal(folded[0]?.name, 'Gemini Yellow')
})

test('foldEfforts upgrades an earlier placeholder sibling label when a later sibling or bare base carries a display name', () => {
  const fromLaterSibling = foldEfforts([
    { slug: 'gemini-4-neon-high', label: 'gemini-4-neon-high' },
    { slug: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
  ])
  assert.equal(fromLaterSibling.find((e) => e.id === 'gemini-4-neon')?.name, 'Gemini 4 Neon')

  const fromBareBase = foldEfforts([
    { slug: 'gemini-4-neon-high', label: 'gemini-4-neon-high' },
    { slug: 'gemini-4-neon-low', label: 'gemini-4-neon-low' },
    { slug: 'gemini-4-neon', label: 'Gemini 4 Neon' },
  ])
  assert.equal(fromBareBase.find((e) => e.id === 'gemini-4-neon')?.name, 'Gemini 4 Neon')
})

test('isPlaceholderModelName recognizes blank, raw id, trailing-hyphen, and effort-suffixed placeholders', () => {
  for (const placeholder of ['', '  ', 'gemini-4-neon', 'gemini-4-neon-', 'gemini-4-neon--', 'gemini-4-neon-high']) {
    assert.equal(isPlaceholderModelName('gemini-4-neon', placeholder), true, `expected placeholder for ${JSON.stringify(placeholder)}`)
  }
  for (const readable of ['Gemini 4 Neon', 'Orchestrator (Neon)', 'Claude Opus 5.5']) {
    assert.equal(isPlaceholderModelName('gemini-4-neon', readable), false, `expected readable name for ${JSON.stringify(readable)}`)
  }
})

test('sanitizeCatalogEntries normalizes corrupted trailing-hyphen names back to the clean id', () => {
  const { entries } = sanitizeCatalogEntries([
    { id: 'gemini-4-neon', name: 'gemini-4-neon-', efforts: ['low', 'high'] },
    { id: 'claude-opus-5-5', name: 'claude-opus-5-5--', efforts: ['high'] },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['low'] },
  ])
  assert.deepEqual(
    entries.map((e) => [e.id, e.name]),
    [
      ['gemini-4-neon', 'gemini-4-neon'],
      ['claude-opus-5-5', 'claude-opus-5-5'],
      ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
    ],
  )
})

test('ModelCatalog.ingestAcpModels enriches raw string IDs from DEFAULT_FALLBACK_MODELS and preserves RawModel labels', () => {
  const catalog = new ModelCatalog(async () => ({ stdout: '', stderr: '' }), DEFAULT_FALLBACK_MODELS, 300_000)

  catalog.ingestAcpModels(['gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-pro-orchestrator-neon'])
  const models = catalog.get().models
  assert.equal(models.find((m) => m.id === 'gemini-4-neon')?.name, 'Gemini 4 Neon')
  assert.equal(models.find((m) => m.id === 'gemini-pro-orchestrator-neon')?.name, 'Orchestrator (Neon)')
  assert.equal(models.some((m) => m.name.endsWith('-')), false)

  catalog.ingestAcpModels([
    { slug: 'gemini-5-nova-high', label: 'Gemini 5 Nova (High)' },
    { slug: 'gemini-5-nova-low', label: 'Gemini 5 Nova (Low)' },
  ])
  const nova = catalog.get().models.find((m) => m.id === 'gemini-5-nova')
  assert.equal(nova?.name, 'Gemini 5 Nova')
  assert.deepEqual(nova?.efforts, ['low', 'high'])
})

test('REGRESSION: early ACP raw slug ingestion never locks out real agy models display names or hides refreshes', async () => {
  let probes = 0
  let failDiscover = false
  const catalog = new ModelCatalog(
    async (_signal, accId) => {
      probes++
      if (failDiscover) throw new Error('agy models failed')
      if (accId === 'acc_free') {
        return {
          stdout: 'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
          stderr: '',
        }
      }
      return {
        stdout: 'gemini-5-nova-high\tGemini 5 Nova (High)\ngemini-5-nova-low\tGemini 5 Nova (Low)',
        stderr: '',
      }
    },
    [],
    300_000,
  )

  // Step 1: ACP opens before `agy models` runs and sends only raw slugs for unknown models.
  catalog.ingestAcpModels(['gemini-5-nova-high', 'gemini-5-nova-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'])
  assert.equal(catalog.get().models.find((m) => m.id === 'gemini-5-nova')?.name, 'gemini-5-nova')
  // Unresolved placeholders leave discoveredAt = 0 so warmAccounts still probes agy models.
  assert.equal(catalog.get().discoveredAt, 0)

  // Step 2: Account refresh arrives for acc_free with only gemini-4-hydrogen;
  // this.current must upgrade matching placeholders without truncating Pro models.
  await catalog.forceRefresh('acc_free')
  assert.equal(catalog.get().models.find((m) => m.id === 'gemini-4-hydrogen')?.name, 'Gemini 4 Hydrogen')
  assert.ok(catalog.get().models.some((m) => m.id === 'gemini-5-nova'), 'Pro model in this.current must not be truncated')

  // Step 3: Account refresh arrives for acc_pro; this.current, getUnion, and getAllKnownModels must upgrade.
  const proAcc = makeAccount('acc_pro')
  await catalog.forceRefresh('acc_pro')
  assert.equal(catalog.get().models.find((m) => m.id === 'gemini-5-nova')?.name, 'Gemini 5 Nova')
  assert.equal(catalog.getUnion([proAcc]).find((m) => m.id === 'gemini-5-nova')?.name, 'Gemini 5 Nova')
  assert.equal(catalog.getAllKnownModels([proAcc]).find((m) => m.id === 'gemini-5-nova')?.name, 'Gemini 5 Nova')

  // Verify picker surfaces readable name end-to-end.
  const deps: ModelResolutionDeps = {
    catalog,
    pool: {
      getAccounts: () => [proAcc],
      getAccount: (id: string) => (id === 'acc_pro' ? proAcc : undefined),
      getActiveAccountId: () => 'acc_pro',
      getPoolData: () => ({ lastActiveAccountId: 'acc_pro', primaryAccountId: 'acc_pro' }),
    } as never,
    getConfig: () => ({ ...defaultConfig(), poolWideCatalog: true } as PluginConfig),
    isEffortUnsupported: () => false,
    warnOnce: () => undefined,
  }
  assert.equal(listAvailableModels(deps).find((m) => m.id === 'gemini-5-nova')?.name, 'Gemini 5 Nova')
  assert.equal(resolveModelInfo(deps, 'gemini-5-nova').name, 'Gemini 5 Nova')

  // Verify unresolved ACP account catalog gets probed by warmAccounts and throttled on refreshIfNeeded failures.
  catalog.ingestAcpModels(['gemini-5-omega-high', 'gemini-5-omega-low'], 'acc_omega')
  assert.equal(catalog.getAccountCatalog('acc_omega')?.discoveredAt, 0)
  const beforeWarm = probes
  await catalog.warmAccounts([makeAccount('acc_omega')])
  assert.equal(probes, beforeWarm + 1, 'warmAccounts must probe ACP-seeded catalog with unresolved placeholders')

  failDiscover = true
  catalog.ingestAcpModels(['gemini-5-omega-high', 'gemini-5-omega-low'], 'acc_fail')
  const beforeFail = probes
  await catalog.refreshIfNeeded('acc_fail')
  await catalog.refreshIfNeeded('acc_fail')
  assert.equal(probes, beforeFail + 1, 'failed refreshIfNeeded on discoveredAt===0 must still throttle by FALLBACK_RETRY_MS')
})

test('ModelCatalog.hydrateFromDisk heals poisoned trailing-hyphen and placeholder names and rewrites disk cache', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-heal-catalog-'))
  try {
    const cacheFile = join(dir, 'model-catalog.json')
    writeFileSync(cacheFile, JSON.stringify({
      version: 1,
      agyVersion: '1.5.27',
      current: {
        source: 'discovered',
        models: [
          { id: 'gemini-4-neon', name: 'gemini-4-neon-', efforts: ['low', 'medium', 'high', 'xhigh'] },
          { id: 'gemini-pro-orchestrator-neon', name: 'gemini-pro-orchestrator-neon', efforts: null },
          { id: 'gemini-5-custom', name: 'gemini-5-custom-', efforts: ['high'] },
        ],
        discoveredAt: 1796879971200,
      },
      accounts: {
        acc_pro: {
          source: 'discovered',
          models: [
            { id: 'gemini-5-custom', name: 'Gemini 5 Custom', efforts: ['high'] },
          ],
          discoveredAt: 1796880039788,
        },
      },
    }, null, 2))

    const catalog = new ModelCatalog(
      async () => ({ stdout: '', stderr: '' }),
      DEFAULT_FALLBACK_MODELS,
      300_000,
      undefined,
      { cacheFile, agyVersion: () => '1.5.27' },
    )

    const curModels = catalog.get().models
    assert.equal(curModels.find((m) => m.id === 'gemini-4-neon')?.name, 'Gemini 4 Neon')
    assert.equal(curModels.find((m) => m.id === 'gemini-pro-orchestrator-neon')?.name, 'Orchestrator (Neon)')
    assert.equal(curModels.find((m) => m.id === 'gemini-5-custom')?.name, 'Gemini 5 Custom')

    const persisted = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
      current?: { models: Array<{ id: string; name: string }> }
    }
    const diskModels = persisted.current?.models ?? []
    assert.equal(diskModels.find((m) => m.id === 'gemini-4-neon')?.name, 'Gemini 4 Neon')
    assert.equal(diskModels.find((m) => m.id === 'gemini-pro-orchestrator-neon')?.name, 'Orchestrator (Neon)')
    assert.equal(diskModels.find((m) => m.id === 'gemini-5-custom')?.name, 'Gemini 5 Custom')
    assert.equal(diskModels.some((m) => m.name.endsWith('-')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
