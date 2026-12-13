import assert from 'node:assert/strict'
import test from 'node:test'
import { createQuotaPoller } from '../../src/host/quota-poller.ts'

test('quota refresh does not wait for the startup version probe', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let refreshes = 0
  const poller = createQuotaPoller({
    getConfig: () => ({ enabled: true, quotaPollIntervalMs: 60_000 }),
    getArgonSignature: () => '',
    refreshAllQuotas: async () => { refreshes++ },
    notifyPicker: () => {},
  })
  try {
    poller.sync()
    t.mock.timers.tick(5_000)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(refreshes, 1)
  } finally {
    poller.stop()
  }
})
