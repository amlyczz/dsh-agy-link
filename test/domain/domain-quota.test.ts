// Focused unit coverage for domain helpers that had no direct test before the
// Phase 5a move. The bucket/identity helpers keep their existing coverage in
// test/quota.test.ts and test/pool.test.ts (they are re-exported unchanged);
// only the atomic JSON writer lacked a direct, isolated test.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeJsonAtomic } from '../../src/domain/accounts/paths.ts'

test('writeJsonAtomic publishes a complete JSON snapshot with no temp residue', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-write-json-atomic-'))
  try {
    const file = join(dir, 'pool.json')
    writeJsonAtomic(file, '{"accounts":[]}')
    assert.equal(readFileSync(file, 'utf8'), '{"accounts":[]}')
    assert.equal(readdirSync(dir).filter((n) => n.endsWith('.tmp')).length, 0, 'no temp file may survive')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeJsonAtomic refuses to publish an unparsable snapshot over a good file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-write-json-atomic-'))
  try {
    const file = join(dir, 'pool.json')
    writeFileSync(file, '{"keep":true}')
    assert.throws(() => writeJsonAtomic(file, 'not-json'))
    // The JSON round-trip guard fires before the rename, so the real file is intact.
    assert.equal(readFileSync(file, 'utf8'), '{"keep":true}')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})


// ---- Risk Control & Proto3 Zero-Quota Regression Tests ----
import { buildFamilyQuotas, buildModelsCatalog } from '../../src/domain/quota/parse.ts'
import { refreshAccountQuotaPipeline } from '../../src/features/quota/refresh.ts'
import { AccountPoolManager } from '../../src/host/pool.ts'
import { AGY_ENDPOINTS } from '../../src/host/oauth.ts'

test('risk-control: AGY_ENDPOINTS never includes enterprise cloudcode-pa.googleapis.com', () => {
  assert.equal(AGY_ENDPOINTS[0], 'https://daily-cloudcode-pa.googleapis.com')
  assert.equal(
    AGY_ENDPOINTS.includes('https://cloudcode-pa.googleapis.com'),
    false,
    'enterprise cloudcode-pa returns 429/403 and divergent 100% quotas on consumer OAuth',
  )
})

test('proto3 zero-quota omission: omitted remainingFraction with resetTime normalizes to 0 (exhausted)', () => {
  const now = Date.parse('2026-11-18T02:00:00Z')
  const futureReset = '2026-11-18T06:00:00Z'
  const weeklyReset = '2026-11-24T00:00:00Z'

  const catalog = buildModelsCatalog(
    {
      models: {
        'gemini-4-hydrogen': {
          displayName: 'Gemini 4 Hydrogen',
          // Proto3 omits 0.0 remainingFraction on exhausted models!
          quotaInfo: { resetTime: futureReset },
        },
      },
    },
    {
      buckets: [
        { modelId: 'claude-sonnet-5-5', resetTime: futureReset },
      ],
    },
  )

  const { familyQuotas } = buildFamilyQuotas({
    summary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            // Proto3 omits 0.0 remainingFraction!
            { bucketId: 'gemini-5h', window: '5h', resetTime: futureReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.4, resetTime: weeklyReset },
          ],
        },
      ],
    },
    modelsCatalog: catalog,
    prevQuotas: {},
    now,
  })

  assert.equal(familyQuotas.google?.remainingFraction, 0, 'omitted 5h remainingFraction with resetTime must be 0')
  assert.equal(familyQuotas.google?.models?.[0]?.remainingFraction, 0, 'exhausted model entry must not be dropped or treated as 100%')
  assert.equal(familyQuotas.anthropic?.remainingFraction, 0, 'omitted userQuota bucket remainingFraction with resetTime must be 0')
})

// ---- A shared pool that *mentions* Argon must not become a dedicated Argon pool ----

test('group description listing "Gemini 4 Argon" does not make the shared Gemini pool an Argon pool', () => {
  // agy 1.5.12 changed the plain `Gemini Models` group description to enumerate
  // its members: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon,
  // Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash". Matching "argon" in
  // the description therefore filed the SHARED pool under `argon` and left
  // `google` without its weekly numbers (observed live 2026-11-19).
  const now = Date.parse('2026-11-19T02:00:00Z')
  const fiveHourReset = '2026-11-19T06:06:42Z'
  const weeklyReset = '2026-11-25T02:36:02Z'

  const { familyQuotas } = buildFamilyQuotas({
    summary: {
      groups: [
        {
          displayName: 'Gemini Models',
          description:
            'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.83, resetTime: fiveHourReset },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.72, resetTime: weeklyReset },
          ],
        },
      ],
    },
    modelsCatalog: {},
    prevQuotas: {},
    now,
  })

  assert.equal(familyQuotas.google?.weeklyFraction, 0.72, 'the Gemini weekly bucket must survive on google')
  assert.equal(familyQuotas.google?.remainingFraction, 0.83)
  assert.equal(familyQuotas.google?.weeklyResetTime, weeklyReset)
})

test('a Claude-only 3P summary group does not synthesize a phantom openai bucket', () => {
  const now = Date.parse('2026-12-04T19:00:00Z')
  const { familyQuotas } = buildFamilyQuotas({
    summary: {
      groups: [
        {
          displayName: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            { bucketId: '3p-5h', window: '5h', remainingFraction: 0.98, resetTime: '2026-12-05T00:00:00Z' },
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.99, resetTime: '2026-12-11T19:00:00Z' },
          ],
        },
      ],
    },
    modelsCatalog: {},
    prevQuotas: {},
    now,
  })
  assert.equal(familyQuotas.anthropic?.weeklyFraction, 0.99)
  assert.equal('openai' in familyQuotas, false, 'retired openai family must never be synthesized')
})

// ---- Mid-window server refills / reset cards must be accepted immediately even when resetTime is unchanged ----

test('CLI quota refresh accepts mid-window quota refill even when weeklyResetTime is unchanged (2026-12-25 regression)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mid-window-refill-'))
  try {
    const pool = new AccountPoolManager(dir)
    const acc = pool.createAccountSlot('q98')
    const now = Date.parse('2026-12-25T01:48:00Z')
    const weeklyReset = '2026-12-26T11:09:08Z'
    const fiveHourReset = '2026-12-25T06:37:29Z'

    // Pre-refill state: weekly exhausted at 0% with active cooldown until weekly reset.
    pool.updateAccountQuotas(acc.id, {
      google: { remainingFraction: 0.99, resetTime: fiveHourReset, weeklyFraction: 0, weeklyResetTime: weeklyReset, updatedAt: now - 60_000 },
    })
    pool.recordFailure(acc.id, 'google', '429 weekly limit', weeklyReset)

    // Google refills weekly quota to 99% mid-window WITHOUT changing weeklyResetTime.
    const deps = {
      pool,
      shouldUseCli: () => true,
      readCliUsageFamilies: async () => ({
        google: {
          remainingFraction: 0.99,
          resetTime: fiveHourReset,
          weeklyFraction: 0.99,
          weeklyResetTime: weeklyReset,
          description: 'Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen',
          updatedAt: now,
        },
      }),
      lastCliUsageGroups: () => [{
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.99, resetTime: weeklyReset },
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.99, resetTime: fiveHourReset },
        ],
      }],
      lastCliUsageAuthoritative: () => true,
      getValidAccessToken: async () => null,
      proxyFor: () => undefined,
      fetchUserInfo: async () => null,
      fetchQuotaSummary: async () => null,
      fetchAvailableModels: async () => null,
      fetchUserQuota: async () => null,
      getTokenFilePath: () => '',
      detectEmailFromLogs: () => undefined,
      readPrimaryCredential: () => null,
      writePrimaryCredential: () => true,
      credentialFingerprint: () => null,
    }

    await refreshAccountQuotaPipeline(deps, pool.getAccount(acc.id)!, true)
    const updated = pool.getAccount(acc.id)!
    assert.equal(updated.quotas.google?.weeklyFraction, 0.99, 'mid-window weekly refill must not stay frozen at 0%')
    assert.equal(updated.cooldowns.google, undefined, 'active cooldown must clear once weekly quota recovers')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildFamilyQuotas weekly fallback accepts mid-window refill on unchanged weeklyResetTime', () => {
  const now = Date.parse('2026-12-25T02:00:00Z')
  const weeklyReset = '2026-12-31T15:56:55Z'
  const { familyQuotas } = buildFamilyQuotas({
    summary: null,
    modelsCatalog: {
      'gemini-4-hydrogen': {
        displayName: 'Gemini 4 Hydrogen',
        quotaInfo: { remainingFraction: 1, resetTime: weeklyReset },
      },
    },
    prevQuotas: {
      google: { weeklyFraction: 0, weeklyResetTime: weeklyReset, updatedAt: now - 3600_000 },
    },
    now,
  })
  assert.equal(familyQuotas.google?.weeklyFraction, 1, 'free-tier weekly refill with same resetTime must update immediately')
  assert.equal(familyQuotas.google?.weeklyResetTime, weeklyReset)
})
