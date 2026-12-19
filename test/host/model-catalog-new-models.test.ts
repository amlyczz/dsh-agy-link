import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_FALLBACK_MODELS } from '../../src/common/types.ts'
import { ModelCatalog } from '../../src/host/models.ts'

test('ModelCatalog invokes onNewModelsDiscovered when a newly released model appears in refresh or ACP ingest', async () => {
  const discoveredNew: string[][] = []
  let output = 'gemini-4-neon\tGemini Neon\ngemini-4-hydrogen\tGemini Hydrogen'
  const catalog = new ModelCatalog(
    async () => ({ stdout: output, stderr: '' }),
    DEFAULT_FALLBACK_MODELS,
    300_000,
    undefined,
    { onNewModelsDiscovered: (ids) => discoveredNew.push([...ids]) },
  )

  await catalog.forceRefresh('acc_1')
  assert.deepEqual(discoveredNew, [], 'initial discovery from fallback does not fire delta callback')

  await catalog.forceRefresh('acc_1')
  assert.deepEqual(discoveredNew, [], 'unchanged refresh does not re-fire callback')

  output += '\ngemini-helium-high\tGemini Helium (High)\ngemini-helium-low\tGemini Helium (Low)'
  await catalog.forceRefresh('acc_1')
  assert.deepEqual(discoveredNew, [['gemini-helium']], 'fires with newly discovered canonical model id')

  catalog.ingestAcpModels([
    { slug: 'gemini-lithium-high', label: 'Gemini Lithium (High)' },
    { slug: 'gemini-lithium-low', label: 'Gemini Lithium (Low)' },
  ], 'acc_1')
  assert.deepEqual(discoveredNew, [['gemini-helium'], ['gemini-lithium']])
})
