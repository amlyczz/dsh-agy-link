// The console's per-family "当前使用" badge must describe reality, not a guess.
import { renderToStaticMarkup } from '../helpers/client-render.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AccountPoolManager } from '../../src/host/pool.ts'
import { renderFamilyQuotaBar } from '../../src/client/sections/QuotaPanel.ts'

const t = ((key: string, vars?: Record<string, string | number>) =>
  vars === undefined ? key : `${key}[${Object.values(vars).join(',')}]`) as never

test('markAccountActive is family-scoped: an anthropic run never rewrites the google pointer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-active-scope-'))
  try {
    const pool = new AccountPoolManager(dir)
    const a = pool.createAccountSlot('a')
    const b = pool.createAccountSlot('b')

    pool.markAccountActive(a.id)
    pool.markAccountActive(b.id, 'anthropic')

    const data = pool.getPoolData()
    assert.equal(data.activeAccountIds?.google, a.id, 'google pointer untouched')
    assert.equal(data.activeAccountIds?.anthropic, b.id, 'anthropic pointer records the account that ran')
    assert.equal(data.lastActiveAccountId, a.id, 'the global pointer stays on the google pick')
    assert.equal(pool.getAccount(b.id)?.id, b.id)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a predicted family shows "predicted", a real pin shows "in use"', () => {
  const acc = {
    id: 'acc_1', alias: 'a', dir: '', enabled: true, createdAt: 1, cooldowns: {},
    quotas: { anthropic: { weeklyFraction: 1, weeklyResetTime: new Date(Date.now() + 86_400_000).toISOString() } },
  } as never

  const predicted = renderToStaticMarkup(renderFamilyQuotaBar(t, 'Claude', 'anthropic', acc, false, {
    isActive: true,
    predicted: true,
  }))
  assert.ok(predicted.includes('account.predictedInUse'), 'an unpinned family must not claim to be in use')
  assert.equal(predicted.includes('status.inUse'), false)

  const pinned = renderToStaticMarkup(renderFamilyQuotaBar(t, 'Claude', 'anthropic', acc, false, {
    isActive: true,
    predicted: false,
  }))
  assert.ok(pinned.includes('status.inUse'), 'a real pin reads "in use"')
  assert.equal(pinned.includes('account.predictedInUse'), false)
})
