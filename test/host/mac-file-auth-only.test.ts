import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { macFileAuthOnly, resolveConfig } from '../../src/common/config.ts'
import { validateConfigValue } from '../../src/transport/http/routes/config.ts'
import {
  ensureIsolatedKeychain,
  purgeStaleIsolatedKeychain,
  quarantineIsolatedKeychain,
  repairMacSystemKeychain,
  writeSystemKeyringRaw,
} from '../../src/runtime/agy/keychain.ts'
import { restoreTokenFromMacKeychain, runBootHygiene } from '../../src/host/boot-hygiene.ts'
import { handleRoutingConfigChange } from '../../src/host/routing-sync.ts'
import { readMacKeychainToken } from '../../src/features/quota/token.ts'
import { AccountPoolManager } from '../../src/host/pool.ts'
import { defaultConfig } from '../../src/common/types.ts'
import type { HostServices } from '../../src/host/services.ts'
import { sandboxEnv } from '../helpers/sandbox-env.ts'

describe('macFileAuthOnly option', () => {
  it('resolves from overrides and DSH_AGY_MAC_FILE_AUTH_ONLY env var and validates as boolean', () => {
    assert.equal(resolveConfig(undefined, {}, {}).macFileAuthOnly, false)
    assert.equal(resolveConfig(undefined, {}, { macFileAuthOnly: true }).macFileAuthOnly, true)
    assert.equal(
      resolveConfig(undefined, { DSH_AGY_MAC_FILE_AUTH_ONLY: '1' }, { macFileAuthOnly: false }).macFileAuthOnly,
      true,
    )
    assert.equal(
      resolveConfig(undefined, { DSH_AGY_MAC_FILE_AUTH_ONLY: 'false' }, { macFileAuthOnly: true }).macFileAuthOnly,
      false,
    )
    assert.equal(validateConfigValue('macFileAuthOnly', true), null)
    assert.equal(validateConfigValue('macFileAuthOnly', false), null)
    assert.match(String(validateConfigValue('macFileAuthOnly', 'yes')), /boolean/)
  })

  it('honors env and overrides on darwin and always returns false off darwin', () => {
    const isDarwin = process.platform === 'darwin'
    assert.equal(macFileAuthOnly({}, { macFileAuthOnly: true }), isDarwin)
    assert.equal(macFileAuthOnly({ DSH_AGY_MAC_FILE_AUTH_ONLY: '1' }, { macFileAuthOnly: false }), isDarwin)
    assert.equal(macFileAuthOnly({ DSH_AGY_MAC_FILE_AUTH_ONLY: '0' }, { macFileAuthOnly: true }), false)
    assert.equal(macFileAuthOnly({}, { macFileAuthOnly: false }), false)
  })

  it('skips all macOS security keychain hooks and disables systemHome primary accounts when enabled', async () => {
    if (process.platform !== 'darwin') return
    const dir = mkdtempSync(join(tmpdir(), 'agy-mac-file-auth-'))
    const prevEnv = process.env.DSH_AGY_MAC_FILE_AUTH_ONLY
    process.env.DSH_AGY_MAC_FILE_AUTH_ONLY = '1'
    try {
      let called = 0
      const spy = () => {
        called++
        return ''
      }
      const kcDir = join(dir, 'Library', 'Keychains')
      mkdirSync(kcDir, { recursive: true })
      const kcFile = join(kcDir, 'login.keychain-db')
      writeFileSync(kcFile, '')

      assert.equal(writeSystemKeyringRaw('{}', dir), false)
      assert.equal(ensureIsolatedKeychain(join(dir, 'fresh'), 'darwin', spy), false)
      assert.equal(purgeStaleIsolatedKeychain(dir, 'darwin', spy), false)
      assert.equal(repairMacSystemKeychain(dir, 'darwin', spy), false)
      assert.equal(restoreTokenFromMacKeychain(dir, join(dir, 'token.json')), null)
      assert.equal(await readMacKeychainToken(), null)
      assert.equal(called, 0, 'must not invoke macOS security CLI when macFileAuthOnly is active')

      const poolDir = join(dir, 'pool')
      const pool = new AccountPoolManager(poolDir)
      const primary = pool.getAccounts().find((a) => a.systemHome)
      assert.ok(primary, 'default pool contains systemHome primary slot')
      assert.equal(primary.enabled, false, 'systemHome primary is disabled on boot under macFileAuthOnly')
      assert.equal(pool.setAccountEnabled(primary.id, true), false, 're-enabling systemHome primary is refused')
      assert.equal(pool.setPrimaryAccount(primary.id), false, 'pinning systemHome primary is refused')
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_AGY_MAC_FILE_AUTH_ONLY
      else process.env.DSH_AGY_MAC_FILE_AUTH_ONLY = prevEnv
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('quarantines legacy isolated login.keychain-db on macFileAuthOnly with symlink/systemHome/token guards (issue #333)', () => {
    if (process.platform !== 'darwin') return
    const dir = mkdtempSync(join(tmpdir(), 'agy-quarantine-kc-'))
    const sysHome = join(dir, 'sys-home')
    const isolatedDir = join(dir, 'acc-isolated')
    const symlinkDir = join(dir, 'acc-symlink')
    const outsideDir = join(dir, 'outside')
    const restoreEnv = sandboxEnv(sysHome)
    const prevEnv = process.env.DSH_AGY_MAC_FILE_AUTH_ONLY
    try {
      mkdirSync(join(sysHome, 'Library', 'Keychains'), { recursive: true })
      const sysKc = join(sysHome, 'Library', 'Keychains', 'login.keychain-db')
      writeFileSync(sysKc, 'system-kc')

      // Disabled when macFileAuthOnly is false
      process.env.DSH_AGY_MAC_FILE_AUTH_ONLY = '0'
      mkdirSync(join(isolatedDir, 'Library', 'Keychains'), { recursive: true })
      const isoKc = join(isolatedDir, 'Library', 'Keychains', 'login.keychain-db')
      writeFileSync(isoKc, 'legacy-kc')
      assert.equal(quarantineIsolatedKeychain(isolatedDir, 'darwin'), false)
      assert.equal(existsSync(isoKc), true)

      // Enable macFileAuthOnly
      process.env.DSH_AGY_MAC_FILE_AUTH_ONLY = '1'

      // 1. systemHome exclusion (direct + via runBootHygiene)
      assert.equal(quarantineIsolatedKeychain(sysHome, 'darwin'), false)
      assert.equal(existsSync(sysKc), true, 'systemHome login.keychain-db must never be quarantined')

      // 2. Missing directories / missing file -> no-op false
      assert.equal(quarantineIsolatedKeychain('', 'darwin'), false)
      assert.equal(quarantineIsolatedKeychain(join(dir, 'missing'), 'darwin'), false)

      // 3. Symlink escape -> refuses both symlinked Keychains dir and symlinked login.keychain-db
      mkdirSync(outsideDir, { recursive: true })
      const outsideTarget = join(outsideDir, 'login.keychain-db')
      writeFileSync(outsideTarget, 'outside-secret')
      mkdirSync(join(symlinkDir, 'Library'), { recursive: true })
      symlinkSync(outsideDir, join(symlinkDir, 'Library', 'Keychains'))
      assert.equal(quarantineIsolatedKeychain(symlinkDir, 'darwin'), false)
      assert.equal(existsSync(outsideTarget), true, 'symlinked Keychains dir target must stay untouched')

      const symlinkFileAcc = join(dir, 'acc-symlink-file')
      mkdirSync(join(symlinkFileAcc, 'Library', 'Keychains'), { recursive: true })
      symlinkSync(outsideTarget, join(symlinkFileAcc, 'Library', 'Keychains', 'login.keychain-db'))
      assert.equal(quarantineIsolatedKeychain(symlinkFileAcc, 'darwin'), false)
      assert.equal(existsSync(outsideTarget), true, 'symlinked login.keychain-db target must stay untouched')

      // 4. Token preservation + boot-hygiene quarantine + idempotence + bounded retention (<= 2)
      const tokenDir = join(isolatedDir, '.gemini', 'antigravity-cli')
      mkdirSync(tokenDir, { recursive: true })
      const tokenFile = join(tokenDir, 'antigravity-oauth-token')
      const tokenPayload = JSON.stringify({ token: { access_token: 'a', refresh_token: 'r', expiry: new Date(Date.now() + 3600_000).toISOString() }, auth_method: 'consumer' })
      writeFileSync(tokenFile, tokenPayload)

      const logs: string[] = []
      const fakePool = {
        dir: join(dir, 'pool'),
        getAccounts: () => [
          { id: 'acc_sys', alias: 'sys', dir: sysHome, systemHome: true, enabled: true, createdAt: 0, cooldowns: {}, quotas: {} },
          { id: 'acc_iso', alias: 'iso', dir: isolatedDir, enabled: true, createdAt: 0, cooldowns: {}, quotas: {} },
        ],
        sweepStaleStaging: () => 0,
        sweepOldLogs: () => 0,
        markAuthRequired: () => {},
        clearAuthRequired: () => {},
      }
      runBootHygiene({
        pool: fakePool,
        store: { cleanupStaleAccounts: () => {} },
        log: (m: string) => logs.push(m),
        getConfig: () => ({ ...defaultConfig(), macFileAuthOnly: true }),
      } as unknown as HostServices)

      assert.equal(existsSync(isoKc), false, 'login.keychain-db was quarantined out of active path')
      assert.equal(existsSync(sysKc), true, 'systemHome account skipped by runBootHygiene')
      assert.equal(readFileSync(tokenFile, 'utf8'), tokenPayload, 'antigravity-oauth-token preserved intact')
      const kcFiles1 = readdirSync(join(isolatedDir, 'Library', 'Keychains'))
      assert.equal(kcFiles1.filter((n) => n.startsWith('login.keychain-db.quarantine-')).length, 1)

      // Idempotent on second pass
      assert.equal(quarantineIsolatedKeychain(isolatedDir, 'darwin'), false)

      // Bounded retention: 3 sequential quarantines leave at most 2 newest backups
      for (const ts of [1000, 2000, 3000]) {
        writeFileSync(isoKc, `kc-${ts}`)
        assert.equal(quarantineIsolatedKeychain(isolatedDir, 'darwin', () => ts), true)
      }
      const retained = readdirSync(join(isolatedDir, 'Library', 'Keychains')).filter((n) =>
        n.startsWith('login.keychain-db.quarantine-'),
      )
      assert.equal(retained.length, 2)
      assert.ok(retained.includes('login.keychain-db.quarantine-2000'))
      assert.ok(retained.includes('login.keychain-db.quarantine-3000'))
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_AGY_MAC_FILE_AUTH_ONLY
      else process.env.DSH_AGY_MAC_FILE_AUTH_ONLY = prevEnv
      restoreEnv()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('live-toggling macFileAuthOnly to true quarantines isolated keychains and disables systemHome immediately', () => {
    if (process.platform !== 'darwin') return
    const dir = mkdtempSync(join(tmpdir(), 'agy-live-mac-file-auth-'))
    const sysHome = join(dir, 'sys-home')
    const isolatedDir = join(dir, 'acc-iso')
    const restoreEnv = sandboxEnv(sysHome)
    const prevEnv = process.env.DSH_AGY_MAC_FILE_AUTH_ONLY
    try {
      mkdirSync(join(sysHome, 'Library', 'Keychains'), { recursive: true })
      const sysKc = join(sysHome, 'Library', 'Keychains', 'login.keychain-db')
      writeFileSync(sysKc, 'sys')

      mkdirSync(join(isolatedDir, 'Library', 'Keychains'), { recursive: true })
      const isoKc = join(isolatedDir, 'Library', 'Keychains', 'login.keychain-db')
      writeFileSync(isoKc, 'iso')

      process.env.DSH_AGY_MAC_FILE_AUTH_ONLY = '1'
      const disabledIds: string[] = []
      let notified = 0
      const logs: string[] = []
      const fakeServices = {
        pool: {
          getAccounts: () => [
            { id: 'acc_primary', alias: 'sys', dir: sysHome, systemHome: true, enabled: true },
            { id: 'acc_iso', alias: 'iso', dir: isolatedDir, systemHome: false, enabled: true },
          ],
          setAccountEnabled: (id: string, enabled: boolean) => {
            if (!enabled) disabledIds.push(id)
            return true
          },
        },
        notifyPicker: () => { notified++ },
        log: (m: string) => logs.push(m),
      } as unknown as HostServices

      handleRoutingConfigChange(fakeServices, 'macFileAuthOnly', true)
      assert.equal(existsSync(isoKc), false, 'isolated login.keychain-db quarantined immediately on live toggle')
      assert.equal(existsSync(sysKc), true, 'systemHome login.keychain-db never touched')
      assert.deepEqual(disabledIds, ['acc_primary'])
      assert.equal(notified, 1)
      assert.ok(logs.some((l) => l.includes('quarantined legacy isolated keychain')))
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_AGY_MAC_FILE_AUTH_ONLY
      else process.env.DSH_AGY_MAC_FILE_AUTH_ONLY = prevEnv
      restoreEnv()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
