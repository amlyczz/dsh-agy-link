import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mergeAcpCatalogEntries,
  mergeDiscoveredCatalog,
  resolveCatalogDisplayName,
  sanitizePersistedCatalog,
  upgradeCatalogPlaceholderNames,
} from '../../../src/domain/models/catalog-merge.ts'
import type { Catalog, CatalogEntry } from '../../../src/domain/models/parse.ts'

test('resolveCatalogDisplayName follows preferred -> accountCatalogs -> current -> fallback -> id', () => {
  const fallbackDefs = [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high'] }]
  const current: Catalog = {
    source: 'discovered',
    discoveredAt: 1,
    models: [{ id: 'gemini-4-neon', name: 'Current Neon', efforts: ['low'] }],
  }
  const accCatalog: Catalog = {
    source: 'discovered',
    discoveredAt: 2,
    models: [{ id: 'gemini-4-neon', name: 'Account Neon', efforts: ['low'] }],
  }
  const preferred: CatalogEntry[] = [{ id: 'gemini-4-neon', name: 'Preferred Neon', efforts: ['low'] }]

  assert.equal(resolveCatalogDisplayName('gemini-4-neon', 'Direct Neon', { preferred, accountCatalogs: [accCatalog], current, fallbackDefs }), 'Direct Neon')
  assert.equal(resolveCatalogDisplayName('gemini-4-neon', 'gemini-4-neon', { preferred, accountCatalogs: [accCatalog], current, fallbackDefs }), 'Preferred Neon')
  assert.equal(resolveCatalogDisplayName('gemini-4-neon', 'gemini-4-neon', { accountCatalogs: [accCatalog], current, fallbackDefs }), 'Account Neon')
  assert.equal(resolveCatalogDisplayName('gemini-4-neon', 'gemini-4-neon', { current, fallbackDefs }), 'Current Neon')
  assert.equal(resolveCatalogDisplayName('gemini-4-neon', 'gemini-4-neon', { fallbackDefs }), 'Gemini 4 Neon')
  assert.equal(resolveCatalogDisplayName('unknown-slug', 'unknown-slug', { fallbackDefs }), 'unknown-slug')
})

test('mergeAcpCatalogEntries keeps discoveredAt=0 when unresolved placeholders exist and upgrades once readable names arrive', () => {
  const r1 = mergeAcpCatalogEntries({
    target: undefined,
    folded: [{ id: 'm-new', name: 'm-new', efforts: ['high'] }],
    sources: {},
    now: 1000,
  })
  assert.equal(r1.changed, true)
  assert.equal(r1.nextCatalog?.discoveredAt, 0, 'unresolved slug keeps discoveredAt=0 so `agy models` still triggers')

  const r2 = mergeAcpCatalogEntries({
    target: r1.nextCatalog!,
    folded: [{ id: 'm-new', name: 'Model New', efforts: ['low', 'high'] }],
    sources: {},
    now: 2000,
  })
  assert.equal(r2.changed, true)
  assert.equal(r2.nextCatalog?.models[0]?.name, 'Model New')
  assert.deepEqual(r2.nextCatalog?.models[0]?.efforts, ['low', 'high'])
  assert.equal(r2.nextCatalog?.discoveredAt, 2000)

  // A subsequent ACP payload with a raw slug must never overwrite the readable name.
  const r3 = mergeAcpCatalogEntries({
    target: r2.nextCatalog!,
    folded: [{ id: 'm-new', name: 'm-new', efforts: ['high'] }],
    sources: {},
    now: 3000,
  })
  assert.equal(r3.changed, false)
})

test('mergeDiscoveredCatalog upgrades placeholders in shared current catalog when an account discovers real labels', () => {
  const current: Catalog = {
    source: 'discovered',
    discoveredAt: 0,
    models: [{ id: 'gemini-4-neon', name: 'gemini-4-neon', efforts: ['high'] }],
  }
  const merged = mergeDiscoveredCatalog({
    accountId: 'acc_1',
    prev: { source: 'fallback', models: [], discoveredAt: 0 },
    current,
    newModels: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high'] }],
    sources: {},
    now: 5000,
  })
  assert.equal(merged.changed, true)
  assert.equal(merged.nextCurrent?.models[0]?.name, 'Gemini 4 Neon')
  assert.equal(merged.newCatalog.discoveredAt, 5000)
})

test('sanitizePersistedCatalog drops non-discovered entries and repairs trailing-dash / duplicate entries', () => {
  assert.equal(sanitizePersistedCatalog({ source: 'fallback', models: [], discoveredAt: 0 }), null)
  const res = sanitizePersistedCatalog({
    source: 'discovered',
    discoveredAt: Number.NaN,
    models: [
      { id: 'gemini-4-neon', name: 'gemini-4-neon-', efforts: ['high'] },
      { id: 'gemini-4-neon', name: 'duplicate', efforts: ['low'] },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: [] },
    ],
  })
  assert.ok(res)
  assert.equal(res.repaired, true)
  assert.equal(res.catalog.discoveredAt, 0)
  assert.deepEqual(res.catalog.models.map((m) => [m.id, m.name, m.efforts]), [
    ['gemini-4-neon', 'gemini-4-neon', ['high']],
    ['claude-opus-5-5', 'Claude Opus 5.5', null],
  ])
})

test('upgradeCatalogPlaceholderNames returns changed=false when all entries already have real names and upgrades multi-entry targets', () => {
  const entries: CatalogEntry[] = [{ id: 'a', name: 'Alpha', efforts: null }]
  const res = upgradeCatalogPlaceholderNames(entries, {})
  assert.equal(res.changed, false)
  assert.equal(res.models[0]?.name, 'Alpha')

  const multi = upgradeCatalogPlaceholderNames(
    [
      { id: 'first-miss', name: 'first-miss', efforts: null },
      { id: 'second-hit', name: 'second-hit', efforts: ['high'] },
    ],
    {
      accountCatalogs: [
        { source: 'discovered', discoveredAt: 1, models: [{ id: 'second-hit', name: 'Second Hit', efforts: ['high'] }] },
      ],
    },
  )
  assert.equal(multi.changed, true)
  assert.equal(multi.models[1]?.name, 'Second Hit')
})
