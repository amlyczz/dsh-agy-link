import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import type { Catalog } from '../../../src/domain/models/parse.ts'
import { TranslationService } from '../../../src/features/translation/service.ts'
import type { SessionEventLike, TranslationRecord } from '../../../src/features/translation/types.ts'

const catalog: Catalog = {
  discoveredAt: 0,
  source: 'fallback',
  models: [
    { id: 'gemini-helium', name: 'Gemini Helium', efforts: ['low', 'medium', 'high'] },
  ],
}

function makeEvents(): SessionEventLike[] {
  return [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Original reply' }] } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

test('translateMessage and translateTurn distinguish persisted=false from persisted=true without mutating cache', async () => {
  const cfg = defaultConfig()
  const events = makeEvents()
  let appendResult: number | null = null
  const saved: TranslationRecord[] = []
  const service = new TranslationService({
    cfg: () => cfg,
    catalog: () => catalog,
    getSession: () => ({ id: 's1', snapshotEvents: () => events }),
    run: async () => ({ ok: true, text: '大白话译文' }),
    appendRecord: async (_sid, record) => {
      saved.push(record)
      return appendResult
    },
    now: () => 1_700_000_000_000,
  })

  // First call: model succeeds, persistence returns null.
  const unsaved = await service.translateMessage('s1', 'm1', { persist: true })
  assert.equal(unsaved.ok, true)
  assert.equal(unsaved.text, '大白话译文')
  assert.equal(unsaved.recordSeq, null)
  assert.equal(unsaved.persisted, false)
  assert.equal(saved.length, 1)

  // Cached translate() result must not carry turn/recordSeq/persisted from translateMessage().
  const rawCached = await service.translate({ text: 'Original reply' })
  assert.equal(rawCached.ok, true)
  assert.equal(rawCached.cached, true)
  assert.equal(rawCached.recordSeq, undefined)
  assert.equal(rawCached.persisted, undefined)

  // Second call: persistence succeeds (returns numeric seq).
  appendResult = 77
  const persisted = await service.translateTurn('s1', 1, { persist: true })
  assert.equal(persisted.ok, true)
  assert.equal(persisted.recordSeq, 77)
  assert.equal(persisted.persisted, true)
})
