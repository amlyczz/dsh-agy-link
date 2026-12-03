// Issue #269: `showOrchestration: false` must be honoured by the READ routes,
// not only by the UI entry points. The header chip used to poll
// `/orchestration` every 1.2s/5s even with the feature switched off (the hook
// ran before the visibility check), so the host kept building
// `snapshotOrchestration()` for a page that could never open.
//
// The contract: while disabled, both routes answer a cheap `{ disabled: true }`
// payload and never touch the orchestration/tool-seat builders.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fakeReq, setup } from './http-contract-helpers.ts'

test('issue #269: showOrchestration=false answers a disabled payload from both read routes', async () => {
  const s = setup({}, { showOrchestration: false })

  const orch = await s.call('/plugins/agy-link/orchestration', fakeReq('GET', '/?session=s1'))
  assert.equal(orch.status(), 200)
  assert.deepEqual(orch.json(), { ok: true, disabled: true, orchestration: null })

  const seats = await s.call('/plugins/agy-link/tool-seats', fakeReq('GET', '/?run=run-1'))
  assert.equal(seats.status(), 200)
  assert.deepEqual(seats.json(), { ok: true, disabled: true, seats: {} })
})

test('issue #269: the disabled answer carries no ETag, so a client cannot cache it as a snapshot', async () => {
  const s = setup({}, { showOrchestration: false })
  const res = await s.call('/plugins/agy-link/orchestration', fakeReq('GET', '/?session=s1'))
  assert.equal(res.headers().etag, undefined)
})

test('issue #269: showOrchestration=true keeps the existing payload shape', async () => {
  const s = setup({}, { showOrchestration: true })

  const orch = await s.call('/plugins/agy-link/orchestration', fakeReq('GET', '/?session=s1'))
  assert.equal(orch.status(), 200)
  const body = orch.json() as { ok?: boolean; orchestration?: unknown; disabled?: boolean }
  assert.equal(body.ok, true)
  assert.equal(body.disabled, undefined, 'the enabled path is unchanged')
  assert.ok('orchestration' in body)

  const seats = await s.call('/plugins/agy-link/tool-seats', fakeReq('GET', '/?run=run-1'))
  const seatsBody = seats.json() as { ok?: boolean; seats?: unknown; disabled?: boolean }
  assert.equal(seatsBody.ok, true)
  assert.equal(seatsBody.disabled, undefined)
  assert.ok('seats' in seatsBody)
})
