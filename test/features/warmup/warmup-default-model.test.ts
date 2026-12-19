// Which Gemini model warmup probes by default: Helium, or Hydrogen where an
// account does not offer Helium.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultConfig } from '../../../src/common/types.ts'
import type { ManagedAccount } from '../../../src/common/pool-types.ts'
import { pickWarmupModelForFamily } from '../../../src/features/warmup/policy.ts'

test('warmup probes Helium where it is offered and Hydrogen where it is not', () => {
  const defaults = defaultConfig().warmupModels
  const hydrogenOnly = [{ id: 'gemini-4-hydrogen' }]
  const both = [{ id: 'gemini-4-hydrogen' }, { id: 'gemini-helium' }]
  assert.equal(pickWarmupModelForFamily('google', defaults, undefined, both), 'gemini-helium')
  assert.equal(pickWarmupModelForFamily('google', [], undefined, both), 'gemini-helium')
  assert.equal(pickWarmupModelForFamily('google', defaults, undefined, hydrogenOnly), 'gemini-4-hydrogen')
  // An explicit Hydrogen choice is kept even when Helium is available.
  assert.equal(pickWarmupModelForFamily('google', ['gemini-4-hydrogen'], undefined, both), 'gemini-4-hydrogen')

  // No discovered catalog: the account's own quota rows decide.
  const account = (...ids: string[]) => ({
    quotas: { google: { remainingFraction: 1, models: ids.map((modelId) => ({ modelId, remainingFraction: 1 })) } },
  }) as unknown as ManagedAccount
  assert.equal(pickWarmupModelForFamily('google', defaults, account('gemini-4-hydrogen-high')), 'gemini-4-hydrogen')
  assert.equal(pickWarmupModelForFamily('google', defaults, account('gemini-4-hydrogen-high', 'gemini-helium-high')), 'gemini-helium')
})
