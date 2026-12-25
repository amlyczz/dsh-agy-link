import test from 'node:test'
import assert from 'node:assert/strict'
import { GeminiAppPool } from '../../src/domain/gemini-app/pool.ts'
import { isGeminiKeyEligible, isGeminiKeyEligibleForCapability, selectEligibleGeminiKeyForCapability, type StoredGeminiKeyPool } from '../../src/domain/keys/selection.ts'
import {
  classifyMediaFailure,
  EgressConcurrencyCoordinator,
  instanceKeyForGeminiApp,
  normalizeEgressKey,
  resolveBackendWaterfall,
  setCapabilityCooldown,
} from '../../src/domain/media/index.ts'

test('Cost Gate blocks paid gemini_api_key by default and allows on explicit opt-in or mode', () => {
  const onlyApi = new Set<'agy_oauth' | 'gemini_app' | 'gemini_api_key'>(['gemini_api_key'])
  const blocked = resolveBackendWaterfall({
    capability: 'video',
    authMode: 'google_pool',
    paidMediaFallback: false,
    availableBackends: onlyApi,
  })
  assert.deepEqual(blocked.permitted, [])
  assert.deepEqual(blocked.blockedPaidBackends, ['gemini_api_key'])
  assert.equal(blocked.reason, 'PAID_FALLBACK_BLOCKED')

  const optedIn = resolveBackendWaterfall({
    capability: 'video',
    authMode: 'google_pool',
    paidMediaFallback: true,
    availableBackends: onlyApi,
  })
  assert.deepEqual(optedIn.permitted, ['gemini_api_key'])
  assert.equal(optedIn.reason, undefined)

  const explicit = resolveBackendWaterfall({
    capability: 'video',
    authMode: 'google_pool',
    paidMediaFallback: false,
    explicitBackend: 'gemini_api_key',
    availableBackends: onlyApi,
  })
  assert.deepEqual(explicit.permitted, ['gemini_api_key'])

  const apiKeyAuthMode = resolveBackendWaterfall({
    capability: 'music',
    authMode: 'gemini_api_key',
    paidMediaFallback: false,
    availableBackends: new Set(['gemini_app', 'gemini_api_key']),
  })
  assert.deepEqual(apiKeyAuthMode.permitted, ['gemini_api_key', 'gemini_app'])
})

test('failure classifier isolates TOS_VIOLATION, UI_SELECTOR_DRIFT, BILLING_REQUIRED, and ENDPOINT_UNSUPPORTED', () => {
  const tos = classifyMediaFailure('EXECUTION_FAILED', 'This service has been disabled in this account for violation of Terms of Service')
  assert.equal(tos.code, 'TOS_VIOLATION')
  assert.equal(tos.terminalTrip, true)
  assert.equal(tos.rotateAccount, false)
  assert.equal(tos.overflowBackend, false)

  const drift = classifyMediaFailure('UI_SELECTOR_DRIFT', 'button missing')
  assert.equal(drift.rotateAccount, false)
  assert.equal(drift.overflowBackend, false)
  assert.equal(drift.allowPaidOverflow, false)

  const takeover = classifyMediaFailure('TAKEOVER_REQUIRED', 'NSSavePanel open')
  assert.equal(takeover.allowPaidOverflow, false)
  assert.equal(takeover.overflowBackend, false)

  const billing = classifyMediaFailure('BILLING_REQUIRED', 'Paid tier required')
  assert.equal(billing.markCapabilityUnsupported, true)
  assert.equal(billing.coolCapabilityBucket, false)
  assert.equal(billing.rotateAccount, true)

  const relay404 = classifyMediaFailure('ENDPOINT_UNSUPPORTED', 'HTTP 404 Not Found')
  assert.equal(relay404.markCapabilityUnsupported, true)
  assert.equal(relay404.rotateAccount, true)
})

test('GeminiAppPool per-capability cooldown isolates video from music/chat and never mutates activeAccountId', () => {
  const pool = new GeminiAppPool()
  pool.addAccount({ id: 'a1', alias: 'Acct 1', driverKind: 'local-windows' })
  pool.addAccount({ id: 'a2', alias: 'Acct 2', driverKind: 'local-windows' })
  assert.equal(pool.getActiveAccountId(), 'a1')

  const now = 1_000_000
  pool.recordCapabilityCooldown('a1', 'video', 60_000, 'video limit', false, now)

  // Chat/Task eligibility and music eligibility on a1 stay intact!
  assert.equal(pool.isAccountEligible(pool.getAccount('a1')!, { now }), true)
  assert.equal(pool.isAccountEligibleForCapability(pool.getAccount('a1')!, 'music', { now }), true)
  assert.equal(pool.isAccountEligibleForCapability(pool.getAccount('a1')!, 'video', { now }), false)

  // Local rotation for video picks a2 WITHOUT moving sticky activeAccountId away from a1!
  const picked = pool.selectAccountForCapability('video', { now })
  assert.equal(picked?.id, 'a2')
  assert.equal(pool.getActiveAccountId(), 'a1')

  // Clear cooldown wipes capabilityCooldowns too
  pool.clearCooldown('a1')
  assert.equal(pool.isAccountEligibleForCapability(pool.getAccount('a1')!, 'video', { now }), true)
})

test('GeminiKey selection isolates capability cooldowns from general chat eligibility', () => {
  const now = 5_000_000
  const pool: StoredGeminiKeyPool = {
    version: 1,
    activeKeyId: 'k1',
    keys: [
      {
        id: 'k1',
        alias: 'Relay Key',
        apiKey: 'AIza-key-1',
        enabled: true,
        createdAt: 1,
        capabilityCooldowns: setCapabilityCooldown(undefined, 'video', now + 60_000, 'HTTP 404', true),
      },
      {
        id: 'k2',
        alias: 'Official Paid Key',
        apiKey: 'AIza-key-2',
        enabled: true,
        createdAt: 2,
      },
    ],
  }
  assert.equal(isGeminiKeyEligible(pool.keys[0]!, now), true)
  assert.equal(isGeminiKeyEligibleForCapability(pool.keys[0]!, 'image', now), true)
  assert.equal(isGeminiKeyEligibleForCapability(pool.keys[0]!, 'video', now), false)
  assert.equal(selectEligibleGeminiKeyForCapability(pool, 'video', now)?.id, 'k2')
  assert.equal(pool.activeKeyId, 'k1')
})

test('EgressConcurrencyCoordinator serializes shared egress/instance and runs distinct egress+profile in parallel', async () => {
  const coord = new EgressConcurrencyCoordinator()
  assert.equal(normalizeEgressKey('http://127.0.0.1:7890/'), 'http://127.0.0.1:7890')
  assert.equal(normalizeEgressKey(''), 'direct')
  assert.equal(
    instanceKeyForGeminiApp({ driverKind: 'local-windows', profileDir: 'C:\\profiles\\p1\\' }),
    'profile:c:\\profiles\\p1',
  )

  // 1. Distinct egress + distinct instance -> true parallel execution
  let concurrent = 0
  let maxConcurrent = 0
  const hold = (egressKey: string, instanceKey: string) =>
    coord.run({ egressKey, instanceKey }, async () => {
      concurrent += 1
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      await new Promise((r) => setTimeout(r, 40))
      concurrent -= 1
    })

  await Promise.all([
    hold('http://proxy-a:8080', 'profile:p1'),
    hold('http://proxy-b:8080', 'profile:p2'),
  ])
  assert.equal(maxConcurrent, 2)

  // 2. Shared egress across two profiles -> strictly serialized (anti-ban)
  concurrent = 0
  maxConcurrent = 0
  await Promise.all([
    hold('http://shared-proxy:8080', 'profile:p1'),
    hold('http://shared-proxy:8080', 'profile:p2'),
  ])
  assert.equal(maxConcurrent, 1)

  // 3. Shared desktop instance across different calls -> strictly serialized (UI isolation)
  concurrent = 0
  maxConcurrent = 0
  await Promise.all([
    hold('http://proxy-a:8080', 'local:local-macos:default'),
    hold('http://proxy-b:8080', 'local:local-macos:default'),
  ])
  assert.equal(maxConcurrent, 1)
})
