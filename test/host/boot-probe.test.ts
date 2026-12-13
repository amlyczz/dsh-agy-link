import assert from 'node:assert/strict'
import test from 'node:test'
import { mountBootProbes } from '../../src/host/plugin-wiring.ts'
import type { HostServices } from '../../src/host/services.ts'

test('bootProbeEnabled=false skips startup binary and version probing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let binCalls = 0
  let versionCalls = 0
  const services = {
    getConfig: () => ({ enabled: true, bootProbeEnabled: false }),
    log: () => {},
    bin: () => { binCalls++; return '/agy' },
    catalog: { refreshIfNeeded: async () => {} },
    notifyPicker: () => {},
    status: { version: null, dormantReason: null },
    resolveVersion: async () => { versionCalls++; return '1.5.27' },
    pool: { getPoolData: () => ({}), getActiveAccountId: () => undefined, getAccounts: () => [] },
    adapter: { activeRunCount: () => 0 },
  } as unknown as HostServices
  mountBootProbes({ effect: () => () => {} } as never, services)
  t.mock.timers.tick(0)
  await Promise.resolve()
  assert.equal(binCalls, 0)
  assert.equal(versionCalls, 0)
})
