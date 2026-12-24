import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ANTIGRAVITY_CREDENTIAL_TARGETS,
  antigravityCredentialReadOrder,
  antigravityCredentialTargetForVersion,
  antigravityUnifiedLoginEnabled,
  parseWinCredReadResult,
  pickAntigravityCredential,
  resolveActiveAntigravityCredentialTarget,
} from '../../src/host/wincred.ts'

test('issue #431: agy 1.5.30+ supports the unified Windows credential target', () => {
  assert.equal(antigravityCredentialTargetForVersion('1.5.29'), 'legacy')
  assert.equal(antigravityCredentialTargetForVersion('1.5.30'), 'unified')
  assert.equal(antigravityCredentialTargetForVersion('1.6.4'), 'unified')
  assert.equal(antigravityCredentialTargetForVersion('v1.6.4'), 'unified')
  assert.equal(antigravityCredentialTargetForVersion('2.0.0'), 'unified')
})

test('issue #431: unknown or unparseable agy versions do not assume unified support', () => {
  assert.equal(antigravityCredentialTargetForVersion(null), null)
  assert.equal(antigravityCredentialTargetForVersion(undefined), null)
  assert.equal(antigravityCredentialTargetForVersion(''), null)
  assert.equal(antigravityCredentialTargetForVersion('custom-build'), null)
})

test('issue #431: target metadata matches go-keyring service/user names', () => {
  assert.deepEqual(ANTIGRAVITY_CREDENTIAL_TARGETS.legacy, {
    kind: 'legacy',
    target: 'gemini:antigravity',
    userName: 'antigravity',
  })
  assert.deepEqual(ANTIGRAVITY_CREDENTIAL_TARGETS.unified, {
    kind: 'unified',
    target: 'gemini:antigravity-unified',
    userName: 'antigravity-unified',
  })
})

test('issue #431: the session flag selects the active track, not credential presence', () => {
  assert.equal(
    resolveActiveAntigravityCredentialTarget({ version: '1.6.4', env: {}, flagState: 'present' })?.kind,
    'unified',
  )
  assert.equal(
    resolveActiveAntigravityCredentialTarget({ version: '1.6.4', env: {}, flagState: 'absent' })?.kind,
    'legacy',
  )
})

test('issue #431: older agy builds stay on legacy even when a unified flag is present', () => {
  assert.equal(
    resolveActiveAntigravityCredentialTarget({ version: '1.5.29', env: {}, flagState: 'present' })?.kind,
    'legacy',
  )
})

test('issue #431: before version probe the session flag still chooses the track', () => {
  assert.equal(
    resolveActiveAntigravityCredentialTarget({ version: null, env: {}, flagState: 'present' })?.kind,
    'unified',
  )
  assert.equal(
    resolveActiveAntigravityCredentialTarget({ version: null, env: {}, flagState: 'absent' })?.kind,
    'legacy',
  )
})

test('issue #431: AGY_UNIFIED_LOGIN=off forces the legacy track', () => {
  assert.equal(antigravityUnifiedLoginEnabled({}), true)
  assert.equal(antigravityUnifiedLoginEnabled({ AGY_UNIFIED_LOGIN: 'on' }), true)
  assert.equal(antigravityUnifiedLoginEnabled({ AGY_UNIFIED_LOGIN: '0' }), false)
  assert.equal(antigravityUnifiedLoginEnabled({ AGY_UNIFIED_LOGIN: 'false' }), false)
  assert.equal(antigravityUnifiedLoginEnabled({ AGY_UNIFIED_LOGIN: 'off' }), false)
  assert.equal(
    resolveActiveAntigravityCredentialTarget({
      version: '1.6.4',
      env: { AGY_UNIFIED_LOGIN: 'off' },
      flagState: 'present',
    })?.kind,
    'legacy',
  )
})

test('issue #431: an unreadable session flag fails closed instead of guessing a slot', () => {
  assert.equal(
    resolveActiveAntigravityCredentialTarget({ version: '1.6.4', env: {}, flagState: 'unreadable' }),
    null,
  )
  assert.equal(
    resolveActiveAntigravityCredentialTarget({ version: null, env: {}, flagState: 'unreadable' }),
    null,
  )
  assert.equal(
    resolveActiveAntigravityCredentialTarget({ version: '1.5.29', env: {}, flagState: 'unreadable' })?.kind,
    'legacy',
  )
})

test('issue #431: unified read falls back to legacy only after the unified entry is absent', () => {
  const unified = resolveActiveAntigravityCredentialTarget({ version: '1.6.4', env: {}, flagState: 'present' })
  const legacy = resolveActiveAntigravityCredentialTarget({ version: '1.6.4', env: {}, flagState: 'absent' })
  assert.deepEqual(antigravityCredentialReadOrder(unified), ['unified', 'legacy'])
  assert.deepEqual(antigravityCredentialReadOrder(legacy), ['legacy'])
  assert.deepEqual(antigravityCredentialReadOrder(null), [])
})

test('issue #431: WinCred read results distinguish absence from I/O failure', () => {
  const raw = '{"token":{"refresh_token":"r"}}'
  assert.deepEqual(parseWinCredReadResult('OK:' + Buffer.from(raw, 'utf8').toString('base64')), {
    state: 'found',
    raw,
  })
  assert.deepEqual(parseWinCredReadResult('ERR:1168'), { state: 'not_found', raw: null })
  assert.deepEqual(parseWinCredReadResult('ERR:5'), { state: 'error', raw: null })
  assert.deepEqual(parseWinCredReadResult(''), { state: 'not_found', raw: null })
  assert.deepEqual(parseWinCredReadResult(Buffer.from(raw, 'utf8').toString('base64')), {
    state: 'found',
    raw,
  })
})

test('issue #431: read fallback uses legacy only when unified is absent, never on an I/O error', () => {
  assert.equal(
    pickAntigravityCredential(['unified', 'legacy'], (kind) =>
      kind === 'unified'
        ? { state: 'not_found', raw: null }
        : { state: 'found', raw: 'legacy-doc' },
    ),
    'legacy-doc',
  )
  assert.equal(
    pickAntigravityCredential(['unified', 'legacy'], (kind) =>
      kind === 'unified'
        ? { state: 'error', raw: null }
        : { state: 'found', raw: 'legacy-doc' },
    ),
    null,
  )
  assert.equal(
    pickAntigravityCredential(['unified', 'legacy'], (kind) =>
      kind === 'unified'
        ? { state: 'found', raw: 'unified-doc' }
        : { state: 'found', raw: 'legacy-doc' },
    ),
    'unified-doc',
  )
  const seen: string[] = []
  assert.equal(
    pickAntigravityCredential(['legacy'], (kind) => {
      seen.push(kind)
      return { state: 'not_found', raw: null }
    }),
    null,
  )
  assert.deepEqual(seen, ['legacy'], 'a legacy-only order never reads unified')
})
