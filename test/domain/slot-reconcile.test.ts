// Issue #407: adopt a same-email consumer desktop re-login into the primary
// cache under respectExternalSignIn, and never adopt anything else.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { adoptSameEmailConsumerPrimary } from '../../src/domain/credentials/slot-reconcile.ts'
import { readLastInstalledFingerprintAt, readPrimaryCredentialAt, writePrimaryCredentialAt } from '../../src/domain/credentials/docs.ts'

const root = await mkdtemp(join(tmpdir(), 'slot-reconcile-'))
after(async () => { await rm(root, { recursive: true, force: true }) })

const EMAIL = 'primary@example.com'
const stale = JSON.stringify({ auth_method: 'consumer', refresh_token: 'stale-token', id_token_email: EMAIL })
const fresh = JSON.stringify({ auth_method: 'consumer', refresh_token: 'fresh-token', id_token_email: EMAIL })

test('#407: adopts a same-email consumer re-login, persists it and clears authRequired', () => {
  writePrimaryCredentialAt({ raw: stale, email: EMAIL, savedAt: 1 }, root)
  const cleared: Array<[string, boolean]> = []
  const adopted = adoptSameEmailConsumerPrimary({
    liveSlotRaw: fresh,
    primaryRaw: stale,
    expectedEmail: EMAIL.toUpperCase(),
    primaryId: 'acc_primary',
    baseDir: root,
    pool: { clearAuthRequired: (id, force) => { cleared.push([id, force === true]) } },
  })
  assert.ok(adopted, 'a fresher same-email consumer grant is adopted')
  assert.equal(adopted!.raw, fresh)
  assert.equal(adopted!.email, EMAIL)
  assert.equal(readPrimaryCredentialAt(root)?.raw, fresh, 'primary cache now holds the live grant')
  assert.ok(readLastInstalledFingerprintAt(root), 'last-installed fingerprint is updated')
  assert.deepEqual(cleared, [['acc_primary', false]])
})

test('#407: refuses anything that is not a same-email explicit consumer re-login', () => {
  const cases: Array<[string, string, string]> = [
    ['different email', JSON.stringify({ auth_method: 'consumer', refresh_token: 'x', id_token_email: 'other@example.com' }), EMAIL],
    ['non-consumer project', JSON.stringify({ auth_method: 'consumer', refresh_token: 'x', id_token_email: EMAIL, project_id: 'p1' }), EMAIL],
    ['enterprise auth method', JSON.stringify({ auth_method: 'enterprise', refresh_token: 'x', id_token_email: EMAIL }), EMAIL],
    ['missing auth method', JSON.stringify({ refresh_token: 'x', id_token_email: EMAIL }), EMAIL],
    ['missing refresh token', JSON.stringify({ auth_method: 'consumer', id_token_email: EMAIL }), EMAIL],
  ]
  for (const [label, live, expected] of cases) {
    writePrimaryCredentialAt({ raw: stale, email: EMAIL, savedAt: 1 }, root)
    const adopted = adoptSameEmailConsumerPrimary({
      liveSlotRaw: live,
      primaryRaw: stale,
      expectedEmail: expected,
      baseDir: root,
    })
    assert.equal(adopted, null, label)
    assert.equal(readPrimaryCredentialAt(root)?.raw, stale, `${label}: cache untouched`)
  }
})

test('#407: an identical grant or an empty slot is a no-op', () => {
  writePrimaryCredentialAt({ raw: fresh, email: EMAIL, savedAt: 1 }, root)
  assert.equal(adoptSameEmailConsumerPrimary({
    liveSlotRaw: fresh, primaryRaw: fresh, expectedEmail: EMAIL, baseDir: root,
  }), null)
  assert.equal(adoptSameEmailConsumerPrimary({
    liveSlotRaw: null, primaryRaw: fresh, expectedEmail: EMAIL, baseDir: root,
  }), null)
})
