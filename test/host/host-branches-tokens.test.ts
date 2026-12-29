// Branch-coverage additions for low-branch host/domain units.
//
// Everything here uses fakes/stubs: no agy spawn, no external network. Platform
// branches (win32/darwin) are simulated by temporarily redefining
// `process.platform` and restored in a finally block.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { SessionStore, SENT_IMAGE_IDS_MAX } from '../../src/host/sessions.ts'
import { mergeSentImageIds } from '../../src/provider/finalize.ts'
import { runBootHygiene } from '../../src/host/boot-hygiene.ts'
import { runMaintenancePass } from '../../src/host/boot-maintenance.ts'
import type { HostServices } from '../../src/host/services.ts'
import { selectSessionAccount } from '../../src/provider/account-selection.ts'
import type { AccountPoolManager } from '../../src/host/pool.ts'
import { agyFetch } from '../../src/host/net.ts'
import { defineAgyAskTool, resolveAskModel } from '../../src/host/ask-tool.ts'
import { resolveTranslateTarget } from '../../src/features/translation/target.ts'
import { defaultConfig, type PluginConfig } from '../../src/common/types.ts'
import type { ManagedAccount } from '../../src/common/pool-types.ts'
import type { Catalog } from '../../src/host/models.ts'
import {
  getStoredToken,
  getValidAccessToken,
  isAccessTokenFresh,
  isCurrentAccountGrant,
  persistRefreshedToken,
  quotaTokenFilePath,
  readLinuxSecretToken,
  readMacKeychainToken,
  readSystemKeychainToken,
  readWindowsCredentialToken,
  type QuotaTokenDeps,
} from '../../src/features/quota/token.ts'
import { extractStepThoughts, extractToolInfo } from '../../src/runtime/agy/db/extract.ts'
import { fetchQuotaSummary, fetchUserQuota, type QuotaHttpDeps } from '../../src/features/quota/http.ts'
import { AGY_ENDPOINTS } from '../../src/host/oauth.ts'
import { handleGoal, handleSession, handleClear } from '../../src/host/commands/session.ts'
import type { CommandDeps, CommandContext } from '../../src/host/commands/command-context.ts'
import { ensureIsolatedKeychain, purgeStaleIsolatedKeychain } from '../../src/runtime/agy/keychain.ts'

// ---- small helpers --------------------------------------------------------

function setPlatform(platform: NodeJS.Platform): () => void {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  return () => Object.defineProperty(process, 'platform', { value: original, configurable: true })
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * Redirect the "system HOME" for one test and return a restore callback.
 *
 * `os.homedir()` reads USERPROFILE on Windows and HOME on POSIX, so a test that
 * only sets HOME silently keeps reading the developer's real home on Windows —
 * which both failed the assertion and risked touching the live token file.
 */
function setSystemHome(home: string): () => void {
  const keys = ['HOME', 'USERPROFILE'] as const
  const saved = keys.map((key) => process.env[key])
  for (const key of keys) process.env[key] = home
  return () => {
    keys.forEach((key, index) => {
      const previous = saved[index]
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
}

function account(id: string, over: Partial<ManagedAccount> = {}): ManagedAccount {
  return { id, alias: id, dir: '', enabled: true, createdAt: 0, cooldowns: {}, quotas: {}, ...over }
}

// ===== 6b. quota/token ====================================================

function tokenDeps(over: Partial<QuotaTokenDeps> = {}, poolDir = '/tmp/pool'): QuotaTokenDeps {
  return {
    pool: { dir: poolDir, clearAuthRequired: () => {}, markAuthRequired: () => {} },
    proxyFor: () => 'http://proxy.local',
    readSystemKeychainToken: async () => null,
    getStoredToken: async () => null,
    persistRefreshedToken: () => {},
    readPrimaryCredential: () => null,
    writePrimaryCredential: () => true,
    parseCredentialDoc: (raw) => (raw ? (JSON.parse(raw) as { accessToken?: string; refreshToken?: string }) : null),
    ...over,
  }
}

test('quotaTokenFilePath: isolated account uses its dir, system account uses HOME', () => {
  const isolated = account('acc_i', { dir: '/tmp/iso' })
  // Compare against the joined path: `path.join` emits `\` separators on Windows.
  assert.equal(quotaTokenFilePath(isolated), join('/tmp/iso', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))

  const home = tempDir('hb-token-home-')
  const restoreHome = setSystemHome(home)
  try {
    const sys = account('acc_sys', { dir: '', systemHome: true })
    assert.equal(quotaTokenFilePath(sys), join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))
  } finally {
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

test('getStoredToken: disk token, corrupted file, and isolated-account short circuit', async () => {
  const dir = tempDir('hb-token-disk-')
  try {
    const acc = account('acc_i', { dir })
    const file = quotaTokenFilePath(acc)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ access_token: 'a1', refresh_token: 'r1', expiry: Date.now() + 3_600_000 }))
    const deps = tokenDeps()
    const tok = await getStoredToken(deps, acc)
    assert.equal(tok?.accessToken, 'a1')
    assert.equal(tok?.refreshToken, 'r1')

    writeFileSync(file, '{broken json')
    // Issue #102: valid backup repairs the corrupted file automatically
    const repaired = await getStoredToken(deps, acc)
    assert.equal(repaired?.refreshToken, 'r1')

    rmSync(file, { force: true })
    rmSync(file + '.bak', { force: true })
    assert.equal(await getStoredToken(deps, acc), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('getStoredToken: system account prefers the keychain, and allowKeychainFallback=false skips it', async () => {
  const home = tempDir('hb-token-sys-')
  const restoreHome = setSystemHome(home)
  try {
    const sys = account('acc_sys', { dir: '', systemHome: true })
    let reads = 0
    const deps = tokenDeps({
      readSystemKeychainToken: async () => {
        reads += 1
        return { accessToken: 'kc', refreshToken: 'kcr' }
      },
    })
    assert.equal((await getStoredToken(deps, sys))?.accessToken, 'kc')
    reads = 0
    assert.equal(await getStoredToken(deps, sys, false), null)
    assert.equal(reads, 0, 'keychain must not be read when the fallback is disabled')
  } finally {
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

test('getStoredToken: win32 primary durable store wins; empty stored token falls through', async () => {
  const home = tempDir('hb-token-win-')
  const restoreHome = setSystemHome(home)
  const restore = setPlatform('win32')
  try {
    const sys = account('acc_sys', { dir: '', systemHome: true })
    let keychainReads = 0
    const deps = tokenDeps({
      readPrimaryCredential: () => ({ raw: '{"access_token":"p1"}', savedAt: 1 }),
      parseCredentialDoc: () => ({ accessToken: 'p1' }),
      readSystemKeychainToken: async () => { keychainReads += 1; return { accessToken: 'kc' } },
    })
    assert.equal((await getStoredToken(deps, sys))?.accessToken, 'p1')

    // Empty durable token → falls through to the keychain.
    const deps2 = tokenDeps({
      readPrimaryCredential: () => ({ raw: '{"x":1}', savedAt: 1 }),
      parseCredentialDoc: () => ({}),
      readSystemKeychainToken: async () => { keychainReads += 1; return { accessToken: 'kc' } },
    })
    assert.equal((await getStoredToken(deps2, sys))?.accessToken, 'kc')
    assert.ok(keychainReads >= 1)
  } finally {
    restore()
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

test('persistRefreshedToken: writes the nested agy shape and preserves the prior grant', async () => {
  const dir = tempDir('hb-token-persist-')
  try {
    const acc = account('acc_i', { dir })
    const file = quotaTokenFilePath(acc)
    const deps = tokenDeps()
    persistRefreshedToken(deps, acc, { access_token: 'A1', expiryMs: Date.now() + 3_600_000, refresh_token: 'R1' })
    const first = JSON.parse(readFileSync(file, 'utf8')) as { token: Record<string, unknown>; auth_method: string }
    assert.equal(first.token.access_token, 'A1')
    assert.equal(first.token.refresh_token, 'R1')
    assert.equal(first.auth_method, 'consumer')
    assert.ok(typeof first.token.expiry === 'string')

    // A second refresh without a refresh_token keeps the stored one and old auth/meta.
    persistRefreshedToken(deps, acc, { access_token: 'A2', expiryMs: Date.now() + 3_600_000 })
    const second = JSON.parse(readFileSync(file, 'utf8')) as { token: Record<string, unknown> }
    assert.equal(second.token.access_token, 'A2')
    assert.equal(second.token.refresh_token, 'R1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('persistRefreshedToken: flat legacy doc is accepted; win32 re-adopts into the durable store', async () => {
  const home = tempDir('hb-token-flat-')
  const restoreHome = setSystemHome(home)
  const restore = setPlatform('win32')
  try {
    // systemHome → the token path resolves under HOME, and the win32 re-adopt branch runs.
    const acc = account('acc_sys', { dir: '', systemHome: true })
    const file = quotaTokenFilePath(acc)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ access_token: 'old', refresh_token: 'Rlegacy', token_type: 'Custom' }))
    let written: { raw: string } | null = null
    const deps = tokenDeps({
      parseCredentialDoc: (raw) => (raw && raw.includes('Rlegacy') ? { refreshToken: 'Rlegacy' } : null),
      readPrimaryCredential: () => ({ raw: '{"x":1}', email: 'e@x', savedAt: 1 }),
      writePrimaryCredential: (cred) => { written = cred; return true },
    })
    persistRefreshedToken(deps, acc, { access_token: 'A3' })
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { token: Record<string, unknown> }
    assert.equal(doc.token.access_token, 'A3')
    assert.equal(doc.token.refresh_token, 'Rlegacy')
    assert.equal(doc.token.token_type, 'Custom')
    assert.ok(written !== null && (written as { raw: string }).raw.includes('A3'))
  } finally {
    restore()
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

test('persistRefreshedToken: unwritable path is swallowed (best-effort)', () => {
  const dir = tempDir('hb-token-blocked-')
  try {
    const blocker = join(dir, 'blocker')
    writeFileSync(blocker, 'x')
    const acc = account('acc_i', { dir: join(blocker, 'nested') }) // parent is a file → mkdir throws
    assert.doesNotThrow(() => persistRefreshedToken(tokenDeps(), acc, { access_token: 'A' }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isCurrentAccountGrant: system account always current; isolated compares the refresh token', () => {
  const home = tempDir('hb-token-current-')
  const restoreHome = setSystemHome(home)
  try {
    const sys = account('acc_sys', { dir: '', systemHome: true })
    assert.equal(isCurrentAccountGrant(tokenDeps(), sys, 'whatever'), true)

    const iso = account('acc_i', { dir: home })
    const file = quotaTokenFilePath(iso)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ refresh_token: 'R1' }))
    const deps = tokenDeps({ parseCredentialDoc: () => ({ refreshToken: 'R1' }) })
    assert.equal(isCurrentAccountGrant(deps, iso, 'R1'), true)
    assert.equal(isCurrentAccountGrant(deps, iso, 'R2'), false)

    writeFileSync(file, '{broken')
    const throwing = tokenDeps({ parseCredentialDoc: () => { throw new Error('bad') } })
    assert.equal(isCurrentAccountGrant(throwing, iso, 'R1'), false)
  } finally {
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

test('issue #112: an access token without expiry is NOT fresh forever', () => {
  const now = Date.now()
  assert.equal(isAccessTokenFresh({ accessToken: 'A', expiryMs: now + 3_600_000 }, now), true)
  assert.equal(isAccessTokenFresh({ accessToken: 'A', expiryMs: now + 1_000 }, now), false, '60s buffer is respected')
  assert.equal(isAccessTokenFresh({ accessToken: 'A' }, now), false, 'missing expiry must force refresh/validation')
  assert.equal(isAccessTokenFresh({ expiryMs: now + 3_600_000 } as never, now), false, 'no access token is never fresh')
})

test('getValidAccessToken: dedupes concurrent calls and returns cached/fresh or null tokens', async () => {
  const acc = account('acc_v')
  const map = new Map<string, Promise<string | null>>()
  let calls = 0
  const deps = tokenDeps({
    getStoredToken: async () => {
      calls += 1
      await new Promise((r) => setTimeout(r, 5))
      return { accessToken: 'fresh', expiryMs: Date.now() + 3_600_000 }
    },
  })
  const p1 = getValidAccessToken(deps, acc, map)
  const p2 = getValidAccessToken(deps, acc, map)
  assert.equal(await p1, 'fresh')
  assert.equal(await p2, 'fresh')
  assert.equal(calls, 1, 'the second concurrent call reuses the in-flight attempt')
  assert.equal(map.size, 0, 'the in-flight entry is cleared after settling')

  assert.equal(await getValidAccessToken(tokenDeps({ getStoredToken: async () => null }), account('acc_n'), new Map()), null)
  assert.equal(
    await getValidAccessToken(
      tokenDeps({ getStoredToken: async () => ({ accessToken: 'stale', expiryMs: Date.now() - 1_000 }) }),
      account('acc_e'),
      new Map(),
    ),
    null,
    'an expired token is never returned even without a refresh token',
  )
})

test('keyring readers are platform-gated (aix) and the dispatcher no-ops', async () => {
  const restore = setPlatform('aix')
  try {
    assert.equal(await readMacKeychainToken(), null)
    assert.equal(await readLinuxSecretToken(), null)
    assert.equal(await readWindowsCredentialToken(), null)
    assert.equal(await readSystemKeychainToken(), null)
  } finally {
    restore()
  }
})

test('boot-hygiene: darwin with an empty HOME (no login keychain) repairs nothing and does not spawn', () => {
  const home = tempDir('hb-hygiene-darwin-')
  const restoreHome = setSystemHome(home)
  const restore = setPlatform('darwin')
  const logs: string[] = []
  try {
    // Accounts have no dir → the per-account keychain provisioning loop is skipped.
    runBootHygiene(hygieneServices({ accounts: [account('acc_a', { dir: '' })], logs }))
    assert.deepEqual(logs, [])
  } finally {
    restore()
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

// ===== 10. extra token edge cases ========================================

function hygieneServices(over: {
  accounts?: ManagedAccount[]
  swept?: number
  logsSwept?: number
  cleanupThrows?: boolean
  logs: string[]
  retention?: number
}): HostServices {
  const accounts = over.accounts ?? []
  const store = {
    cleanupStaleAccounts: (ids: Set<string>) => {
      if (over.cleanupThrows) throw new Error('cleanup boom')
      void ids
    },
  }
  const pool = {
    dir: '/tmp/pool',
    getAccounts: () => accounts,
    sweepStaleStaging: () => over.swept ?? 0,
    sweepOldLogs: () => over.logsSwept ?? 0,
    markAuthRequired: () => {},
  }
  return {
    pool,
    store,
    log: (m: string) => over.logs.push(m),
    getConfig: () => ({ ...defaultConfig(), logRetentionDays: over.retention ?? 7 }),
  } as unknown as HostServices
}

test('getStoredToken: malformed nested token documents return null', async () => {
  const dir = tempDir('hb-token-malformed-')
  try {
    const acc = account('acc_i', { dir })
    const file = quotaTokenFilePath(acc)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ token: { nope: 1 } }))
    assert.equal(await getStoredToken(tokenDeps(), acc), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('getValidAccessToken: expired token with no access and no refresh token returns null', async () => {
  const deps = tokenDeps({ getStoredToken: async () => ({ expiryMs: Date.now() - 1_000 }) })
  assert.equal(await getValidAccessToken(deps, account('acc_e2'), new Map()), null)
})

test('getStoredToken: a failing keyring read surfaces as a rejection', async () => {
  const home = tempDir('hb-token-kcfail-')
  const restoreHome = setSystemHome(home)
  try {
    const sys = account('acc_sys', { dir: '', systemHome: true })
    const deps = tokenDeps({ readSystemKeychainToken: async () => { throw new Error('keyring locked') } })
    await assert.rejects(() => getStoredToken(deps, sys), /keyring locked/)
  } finally {
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})

// ===== 11. keychain provisioning/purge (injected run, no spawn) ==========

test('ensureIsolatedKeychain: provisions once, then reports the keychain exists; failures return false', () => {
  const dir = tempDir('hb-kc-ensure-')
  try {
    assert.equal(ensureIsolatedKeychain('', 'darwin', () => undefined), false)
    assert.equal(ensureIsolatedKeychain(dir, 'linux', () => undefined), false)
    const calls: string[] = []
    const ok = ensureIsolatedKeychain(dir, 'darwin', (_file, args) => {
      calls.push(args[0]!)
      if (args[0] === 'create-keychain') writeFileSync(join(dir, 'Library', 'Keychains', 'login.keychain-db'), 'kc')
      return undefined
    })
    assert.equal(ok, true)
    assert.deepEqual(calls, ['create-keychain', 'set-keychain-settings'])
    assert.equal(ensureIsolatedKeychain(dir, 'darwin', () => undefined), false, 'already provisioned')
    const failing = tempDir('hb-kc-ensure-fail-')
    assert.equal(ensureIsolatedKeychain(failing, 'darwin', () => { throw new Error('security boom') }), false)
    rmSync(failing, { recursive: true, force: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('purgeStaleIsolatedKeychain: healthy keychain kept, throwing run purges it, edge paths no-op', () => {
  const dir = tempDir('hb-kc-purge-')
  try {
    assert.equal(purgeStaleIsolatedKeychain('', 'darwin', () => undefined), false)
    assert.equal(purgeStaleIsolatedKeychain(dir, 'darwin', () => undefined), false, 'missing keychain no-ops')
    const kcPath = join(dir, 'Library', 'Keychains', 'login.keychain-db')
    mkdirSync(dirname(kcPath), { recursive: true })
    writeFileSync(kcPath, 'stale')
    // Healthy: settings update succeeds → not stale, file kept.
    assert.equal(purgeStaleIsolatedKeychain(dir, 'darwin', () => undefined), false)
    assert.equal(existsSync(kcPath), true)
    // Locked/corrupt: unlock-keychain or set-keychain-settings throws → purge deletes it.
    assert.equal(purgeStaleIsolatedKeychain(dir, 'darwin', (_f, args) => {
      if (args[0] === 'unlock-keychain') throw new Error('errSecAuthFailed')
      return undefined
    }), true)
    assert.equal(existsSync(kcPath), false)
    writeFileSync(kcPath, 'stale')
    assert.equal(purgeStaleIsolatedKeychain(dir, 'darwin', (_f, args) => {
      if (args[0] === 'set-keychain-settings') throw new Error('locked')
      return undefined
    }), true)
    assert.equal(existsSync(kcPath), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('systemHome on darwin refuses creating stale disk file and aborts persist if Keychain switches mid-refresh', async () => {
  const home = tempDir('hb-syshome-kc-')
  const restoreHome = setSystemHome(home)
  const restorePlat = setPlatform('darwin')
  const origFetch = globalThis.fetch
  try {
    const acc = account('acc_sys', { dir: '', systemHome: true })
    const file = quotaTokenFilePath(acc)
    persistRefreshedToken(tokenDeps(), acc, { access_token: 'A1', refresh_token: 'R_OLD' }, 'R_OLD')
    assert.equal(existsSync(file), false, 'darwin systemHome must not create new disk token file when none exists')

    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ token: { access_token: 'OLD', refresh_token: 'R_OTHER' } }))
    persistRefreshedToken(
      tokenDeps({ parseCredentialDoc: () => ({ refreshToken: 'R_OTHER' }) }),
      acc,
      { access_token: 'A_STALE', refresh_token: 'R_OLD' },
      'R_OLD',
    )
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).token.access_token, 'OLD', 'mismatched refreshToken on disk prevents overwrite')

    let kcToken = { accessToken: 'ya29.expired', refreshToken: 'R_OLD', expiryMs: Date.now() - 60_000 }
    globalThis.fetch = (async () => {
      // Simulate user switching account in Antigravity.app while OAuth refresh is in flight.
      kcToken = { accessToken: 'ya29.new_acct', refreshToken: 'R_NEW', expiryMs: Date.now() + 3_600_000 }
      return new Response(JSON.stringify({ access_token: 'A_FROM_OLD_GRANT', expires_in: 3600 }), { status: 200 })
    }) as typeof fetch
    let persisted = 0
    const token = await getValidAccessToken(
      tokenDeps({
        getStoredToken: async () => ({ accessToken: 'ya29.expired', refreshToken: 'R_OLD', expiryMs: Date.now() - 60_000 }),
        readSystemKeychainToken: async () => kcToken,
        persistRefreshedToken: () => { persisted += 1 },
      }),
      acc,
      new Map(),
    )
    assert.equal(token, null, 'must discard stale refresh when OS Keychain switched grant mid-flight')
    assert.equal(persisted, 0)
  } finally {
    globalThis.fetch = origFetch
    restorePlat()
    restoreHome()
    rmSync(home, { recursive: true, force: true })
  }
})
