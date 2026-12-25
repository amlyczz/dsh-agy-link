import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultConfig } from '../../../src/common/types.ts'
import { parseBankedQuotaResets } from '../../../src/domain/quota/parse.ts'
import { parseAgyCreditsOutput } from '../../../src/host/agy-usage.ts'
import { claimBankedQuotaReset } from '../../../src/features/quota/http.ts'
import {
  orchestratorSettingsCoveredByAcp,
  resolveEffectiveAgySettings,
} from '../../../src/provider/attempt-settings.ts'

test('parseBankedQuotaResets normalizes camelCase and snake_case passes and skips invalid items', () => {
  const passes = parseBankedQuotaResets([
    {
      resetId: 'rst-1',
      displayLabel: 'Pro Reset',
      remainingCount: 2,
      expireTime: '2026-12-31T00:00:00Z',
      bucketIds: ['google', 'anthropic'],
    },
    {
      reset_id: 'rst-2',
      display_label: 'Emergency Reset',
      remaining_count: 1,
      expire_time: '2026-12-20T00:00:00Z',
      ineligible_reason: 'quota not exhausted yet',
      bucket_ids: ['openai'],
    },
    { displayLabel: 'missing id' },
    null,
  ])
  assert.equal(passes.length, 2)
  assert.equal(passes[0]?.resetId, 'rst-1')
  assert.equal(passes[0]?.remainingCount, 2)
  assert.deepEqual(passes[0]?.bucketIds, ['google', 'anthropic'])
  assert.equal(passes[1]?.resetId, 'rst-2')
  assert.equal(passes[1]?.displayLabel, 'Emergency Reset')
  assert.equal(passes[1]?.ineligibleReason, 'quota not exhausted yet')
  assert.deepEqual(passes[1]?.bucketIds, ['openai'])
})

test('parseAgyCreditsOutput parses credits across shapes and ignores non-credit noise', () => {
  assert.equal(
    parseAgyCreditsOutput(JSON.stringify({ command: { name: 'credits', data: { remaining_credits: 420 } } })),
    420,
  )
  assert.equal(parseAgyCreditsOutput('Starting...\n{"balance": 75}\n'), 75)
  assert.equal(parseAgyCreditsOutput('not json at all'), null)
})

test('claimBankedQuotaReset hits only claimBankedQuotaReset with unique requestId and parses summary', async () => {
  const requests: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = []
  const deps = {
    agyVersion: () => '1.5.24',
    accountScope: 'acc_test',
    getPreferredEndpointIndex: () => 0,
    endpointHealth: undefined,
  }
  const fakeFetch = async (url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    requests.push({ url, body: parsed, auth: headers.Authorization ?? null })
    return new Response(JSON.stringify({ quotaSummary: { groups: [{ displayName: 'Google', buckets: [] }] } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const r1 = await claimBankedQuotaReset(deps, 'tok-1', 'reset-pass-1', undefined, fakeFetch)
  const r2 = await claimBankedQuotaReset({ ...deps, project: 'proj-123' }, 'tok-1', 'reset-pass-1', undefined, fakeFetch)
  assert.equal(r1.ok, true)
  assert.equal(r1.summary?.groups?.length, 1)
  assert.equal(requests.length, 2)
  assert.ok(requests.every((r) => r.url.endsWith('/v1internal:claimBankedQuotaReset')))
  assert.equal(requests[0]?.url.includes('loadCodeAssist'), false)
  assert.equal(requests[0]?.body.resetId, 'reset-pass-1')
  assert.equal(requests[0]?.body.project, undefined)
  assert.equal(requests[1]?.body.project, 'proj-123')
  assert.notEqual(requests[0]?.body.requestId, requests[1]?.body.requestId)

  // 4xx short-circuits without hitting secondary endpoints
  let failCalls = 0
  const errRes = await claimBankedQuotaReset(deps, 'tok-1', 'reset-pass-1', undefined, async () => {
    failCalls++
    return new Response(JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } }), { status: 400 })
  })
  assert.equal(errRes.ok, false)
  assert.equal(errRes.status, 400)
  assert.equal(errRes.error, 'FAILED_PRECONDITION')
  assert.equal(failCalls, 1)
})

test('resolveEffectiveAgySettings applies per-account useG1Credits precedence without polluting default CLI flags', () => {
  const baseCfg = { ...defaultConfig(), agySettings: '', useG1Credits: false }

  // Default: neither useG1Credits nor orchestrator active -> omit --settings override
  assert.equal(
    resolveEffectiveAgySettings({ activeModel: 'gemini-4-hydrogen', cfg: baseCfg }),
    undefined,
  )
  assert.equal(
    orchestratorSettingsCoveredByAcp({ activeModel: 'gemini-4-hydrogen', cfg: baseCfg }),
    false,
  )

  // Global enabled -> injects useG1Credits: true; per-account false overrides it to false
  const globalOnCfg = { ...baseCfg, useG1Credits: true }
  const onJson = JSON.parse(resolveEffectiveAgySettings({ activeModel: 'gemini-4-hydrogen', cfg: globalOnCfg })!) as Record<string, unknown>
  assert.equal(onJson.useG1Credits, true)
  assert.equal(orchestratorSettingsCoveredByAcp({ activeModel: 'gemini-4-hydrogen', cfg: globalOnCfg }), true)

  const overrideOffJson = JSON.parse(
    resolveEffectiveAgySettings({ activeModel: 'gemini-4-hydrogen', cfg: globalOnCfg, account: { useG1Credits: false } })!,
  ) as Record<string, unknown>
  assert.equal(overrideOffJson.useG1Credits, false)

  // Global off + per-account true -> injects useG1Credits: true
  const overrideOnJson = JSON.parse(
    resolveEffectiveAgySettings({ activeModel: 'gemini-4-hydrogen', cfg: baseCfg, account: { useG1Credits: true } })!,
  ) as Record<string, unknown>
  assert.equal(overrideOnJson.useG1Credits, true)
})
