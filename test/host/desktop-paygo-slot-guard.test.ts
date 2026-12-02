// Regression tests for Antigravity Desktop / GCP Pay-as-you-go credential
// protection and cross-caller parity (`respectExternalSignIn`, SSH isolation,
// idle slot recovery, secondary leases, reinstall, oneshot, warmup, quota sync).
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../../src/common/config.ts'
import { wrapGoKeyringPayload } from '../../src/common/go-keyring.ts'
import type { ManagedAccount } from '../../src/common/pool-types.ts'
import { defaultConfig, type PluginConfig } from '../../src/common/types.ts'
import {
  hashCredentialFingerprint,
  isExternalCredentialGrant,
  isExternalDiskSignIn,
  isNonConsumerCredential,
  isProtectedNonConsumerCredential,
  parseCredentialDoc,
  readLastInstalledFingerprintAt,
  readPrimaryCredentialAt,
  syncPrimaryDiskTokenFile,
  writeLastInstalledFingerprintAt,
  writePrimaryCredentialAt,
} from '../../src/domain/credentials/docs.ts'
import {
  acquireCredentialSlot,
  recoverPrimaryCredential,
  reinstallCredential,
  resolvePrimaryCredential,
  SlotUnavailableError,
  type ResolveOptions,
  type SlotIo,
  type SlotLease,
} from '../../src/host/credential-slot.ts'
import { runAgyOnce } from '../../src/host/oneshot.ts'
import { AccountPoolManager } from '../../src/host/pool.ts'
import { syncPrimarySlotFromStore } from '../../src/host/quota-cli-deps.ts'
import { persistRefreshedToken, type QuotaTokenDeps } from '../../src/features/quota/token.ts'
import { runWarmupProbe } from '../../src/features/warmup/probe.ts'
import type { QuotaService } from '../../src/host/quota.ts'

function tokenDoc(
  refreshToken: string,
  extra: {
    accessToken?: string
    expiryMs?: number
    authMethod?: string
    projectId?: string
    wifProvider?: string
    email?: string
  } = {},
): string {
  const payload: Record<string, unknown> = {
    token: {
      access_token: extra.accessToken ?? 'ya29.' + refreshToken,
      token_type: 'Bearer',
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      expiry: new Date(extra.expiryMs ?? Date.now() + 3_600_000).toISOString(),
    },
    ...(extra.authMethod !== undefined ? { auth_method: extra.authMethod } : { auth_method: 'consumer' }),
    ...(extra.projectId !== undefined ? { project_id: extra.projectId } : {}),
    ...(extra.wifProvider !== undefined ? { wif_provider: extra.wifProvider } : {}),
    ...(extra.email !== undefined ? { id_token_email: extra.email } : {}),
  }
  return JSON.stringify(payload)
}

function gcpPaygoDoc(refreshToken = 'rt-gcp-paygo', projectId = 'project-d7f88cda-aa78-4a28-ba9'): string {
  return tokenDoc(refreshToken, {
    accessToken: 'ya29.gcp-' + (refreshToken || 'wif'),
    authMethod: 'google_cloud',
    projectId,
  })
}

function memoryIo(initial: string | null): SlotIo & { current: string | null; writes: number } {
  const io: SlotIo & { current: string | null; writes: number } = {
    platform: 'win32',
    current: initial,
    writes: 0,
    readSlot: () => io.current,
    writeSlot: (raw: string) => {
      io.writes += 1
      io.current = raw
      return true
    },
    identify: async () => undefined,
  }
  return io
}

function writeAccountToken(accDir: string, raw: string): void {
  const dir = join(accDir, '.gemini', 'antigravity-cli')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'antigravity-oauth-token'), raw, 'utf8')
}

function setPlatform(value: NodeJS.Platform): () => void {
  const prev = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value, configurable: true })
  return () => {
    if (prev) Object.defineProperty(process, 'platform', prev)
  }
}

function makeAccount(id: string, overrides: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id,
    alias: id,
    email: `${id}@example.com`,
    dir: '',
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {},
    ...overrides,
  }
}

test('parseCredentialDoc and non-consumer / GCP PayGo predicates detect plain, keyring-wrapped, and WIF docs', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agy-paygo-doc-'))
  try {
    const consumer = tokenDoc('rt-consumer', { email: 'prim@example.com' })
    const legacy = JSON.stringify({ token: { access_token: 'a1', refresh_token: 'rt-legacy', expiry: '2099-01-01T00:00:00Z' } })
    const gcpPlain = gcpPaygoDoc('rt-gcp')
    const gcpWrapped = wrapGoKeyringPayload(gcpPlain)
    const enterpriseNoProject = tokenDoc('rt-ent', { authMethod: 'enterprise' })
    const businessPaygo = tokenDoc('rt-biz', { authMethod: 'business' })
    const aicodePaygo = tokenDoc('rt-aicode', { authMethod: 'aicode' })
    const geminiApiKey = tokenDoc('rt-apikey', { authMethod: 'gemini_api_key' })
    const consumerWithProject = tokenDoc('rt-consumer-proj', { authMethod: 'consumer', projectId: 'project-d7f88cda-aa78-4a28-ba9' })
    const wifNoRefresh = JSON.stringify({
      token: { access_token: 'ya29.wif', expiry: '2099-01-01T00:00:00Z' },
      wif_provider: '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/p/providers/g',
      project_id: 'project-wif',
    })

    assert.equal(parseCredentialDoc(consumer)?.authMethod, 'consumer')
    assert.equal(parseCredentialDoc(gcpWrapped)?.projectId, 'project-d7f88cda-aa78-4a28-ba9')
    assert.equal(parseCredentialDoc(gcpWrapped)?.authMethod, 'google_cloud')
    assert.ok(parseCredentialDoc(wifNoRefresh)?.wifProvider)

    assert.equal(isNonConsumerCredential(consumer), false)
    assert.equal(isNonConsumerCredential(legacy), false)
    assert.equal(isNonConsumerCredential(gcpPlain), true)
    assert.equal(isNonConsumerCredential(gcpWrapped), true)
    assert.equal(isNonConsumerCredential(enterpriseNoProject), true)
    assert.equal(isNonConsumerCredential(businessPaygo), true)
    assert.equal(isNonConsumerCredential(aicodePaygo), true)
    assert.equal(isNonConsumerCredential(geminiApiKey), true)
    assert.equal(isNonConsumerCredential(consumerWithProject), true)
    assert.equal(isNonConsumerCredential(wifNoRefresh), true)
    assert.equal(isProtectedNonConsumerCredential(businessPaygo, consumer), true)
    assert.equal(isProtectedNonConsumerCredential(aicodePaygo, consumer), true)
    assert.equal(isProtectedNonConsumerCredential(geminiApiKey, consumer), true)

    // Same refresh token across consumer primary & GCP PayGo slot is still protected!
    const gcpSameRt = gcpPaygoDoc('rt-consumer')
    assert.equal(isProtectedNonConsumerCredential(gcpSameRt, consumer), true)
    assert.equal(isProtectedNonConsumerCredential(gcpSameRt, gcpPlain), false)

    // Non-consumer WIF/GCP counts as external even without a refresh_token or with a same refresh_token
    assert.equal(isExternalCredentialGrant(wifNoRefresh, consumer, baseDir), true)
    assert.equal(isExternalDiskSignIn(wifNoRefresh, consumer, baseDir), true)
    assert.equal(isExternalCredentialGrant(gcpSameRt, consumer, baseDir), true)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('23:22:05 regression: recoverPrimaryCredential never overwrites GCP PayGo, external sign-in, or empty slot during idle/drain cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-recover-232205-'))
  const baseDir = join(root, 'pool')
  const homeDir = join(root, 'home')
  const secDir = join(root, 'sec-q98')
  mkdirSync(baseDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  try {
    const primaryRaw = tokenDoc('rt-primary', { email: 'prim@example.com' })
    const secRaw = tokenDoc('rt-sec-q98', { email: 'q98@example.com' })
    writePrimaryCredentialAt({ raw: primaryRaw, email: 'prim@example.com', savedAt: Date.now() }, baseDir)
    writeAccountToken(secDir, secRaw)

    const pool = {
      getAccounts: () => [
        makeAccount('acc_primary', { systemHome: true, email: 'prim@example.com' }),
        makeAccount('acc_q98', { dir: secDir, systemHome: false, email: 'q98@example.com' }),
      ],
    }

    // Case 1: Antigravity Desktop GCP Pay-as-you-go in slot, respectExternalSignIn: false
    const gcpWrapped = wrapGoKeyringPayload(gcpPaygoDoc('rt-gcp-other'))
    const ioGcp = memoryIo(gcpWrapped)
    const rGcp = await recoverPrimaryCredential(pool as unknown as AccountPoolManager, {
      baseDir, homeDir, io: ioGcp, respectExternalSignIn: false, log: () => {},
    })
    assert.deepEqual(rGcp, { restored: false, reason: 'external' })
    assert.equal(ioGcp.current, gcpWrapped)
    assert.equal(ioGcp.writes, 0)

    // Case 2: Unrelated consumer external sign-in in slot, respectExternalSignIn: false
    const extConsumer = wrapGoKeyringPayload(tokenDoc('rt-desktop-external', { email: 'desktop@example.com' }))
    const ioExt = memoryIo(extConsumer)
    const rExt = await recoverPrimaryCredential(pool as unknown as AccountPoolManager, {
      baseDir, homeDir, io: ioExt, respectExternalSignIn: false, log: () => {},
    })
    assert.deepEqual(rExt, { restored: false, reason: 'external' })
    assert.equal(ioExt.current, extConsumer)
    assert.equal(ioExt.writes, 0)

    // Case 3: Empty / signed-out slot -> do NOT push primary in on idle
    const ioEmpty = memoryIo(null)
    const rEmpty = await recoverPrimaryCredential(pool as unknown as AccountPoolManager, {
      baseDir, homeDir, io: ioEmpty, respectExternalSignIn: false, log: () => {},
    })
    assert.deepEqual(rEmpty, { restored: false, reason: 'external' })
    assert.equal(ioEmpty.current, null)
    assert.equal(ioEmpty.writes, 0)

    // Case 4: Leftover plugin secondary matching pool secondary account file -> MUST restore primary
    const ioSecLeftover = memoryIo(secRaw)
    const rSec = await recoverPrimaryCredential(pool as unknown as AccountPoolManager, {
      baseDir, homeDir, io: ioSecLeftover, respectExternalSignIn: false, log: () => {},
    })
    assert.deepEqual(rSec, { restored: true, reason: 'restored' })
    assert.equal(ioSecLeftover.current, primaryRaw)

    // Case 5: Leftover grant matching .last-installed-fingerprint.json -> MUST restore primary
    const previousSecondary = tokenDoc('rt-prev-installed')
    writeLastInstalledFingerprintAt(previousSecondary, baseDir)
    const ioLastInstalled = memoryIo(previousSecondary)
    const rLast = await recoverPrimaryCredential(pool as unknown as AccountPoolManager, {
      baseDir, homeDir, io: ioLastInstalled, respectExternalSignIn: false, log: () => {},
    })
    assert.deepEqual(rLast, { restored: true, reason: 'restored' })
    assert.equal(ioLastInstalled.current, primaryRaw)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('acquireCredentialSlot guards primary fast-path, primaryLease, and secondaryLease against GCP PayGo & external sign-in', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-slot-guard-'))
  const baseDir = join(root, 'pool')
  const homeDir = join(root, 'home')
  const secADir = join(root, 'secA')
  const secBDir = join(root, 'secB')
  mkdirSync(baseDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  try {
    const primaryRaw = tokenDoc('rt-primary', { email: 'prim@example.com' })
    const secARaw = tokenDoc('rt-sec-a', { email: 'seca@example.com' })
    const secBRaw = tokenDoc('rt-sec-b', { email: 'secb@example.com' })
    writePrimaryCredentialAt({ raw: primaryRaw, email: 'prim@example.com', savedAt: Date.now() }, baseDir)
    writeAccountToken(secADir, secARaw)
    writeAccountToken(secBDir, secBRaw)

    const primAcc = makeAccount('acc_primary', { systemHome: true, email: 'prim@example.com' })
    const secAAcc = makeAccount('acc_seca', { dir: secADir, systemHome: false, email: 'seca@example.com' })
    const secBAcc = makeAccount('acc_secb', { dir: secBDir, systemHome: false, email: 'secb@example.com' })

    // 1. Primary with respectExternalSignIn: false against GCP PayGo sharing SAME refresh_token -> MUST refuse!
    const gcpSameRt = gcpPaygoDoc('rt-primary')
    const io1 = memoryIo(gcpSameRt)
    await assert.rejects(
      () => acquireCredentialSlot(primAcc, undefined, { baseDir, homeDir, io: io1, respectExternalSignIn: false, log: () => {} }),
      (err: unknown) => err instanceof SlotUnavailableError && err.target === 'primary',
    )
    assert.equal(io1.current, gcpSameRt)
    assert.equal(io1.writes, 0)

    // 2. secondaryLease with respectExternalSignIn: true against external consumer sign-in -> MUST refuse!
    const extConsumer = tokenDoc('rt-ext-consumer', { email: 'ext@example.com' })
    writeLastInstalledFingerprintAt(primaryRaw, baseDir)
    const io2 = memoryIo(extConsumer)
    await assert.rejects(
      () => acquireCredentialSlot(secBAcc, undefined, { baseDir, homeDir, io: io2, respectExternalSignIn: true, log: () => {} }),
      (err: unknown) => err instanceof SlotUnavailableError && err.target === 'primary',
    )
    assert.equal(io2.current, extConsumer)
    assert.equal(io2.writes, 0)

    // 3. secondaryLease with respectExternalSignIn: false against GCP PayGo slot -> MUST refuse!
    const gcpOther = wrapGoKeyringPayload(gcpPaygoDoc('rt-gcp-other'))
    const io3 = memoryIo(gcpOther)
    await assert.rejects(
      () => acquireCredentialSlot(secBAcc, undefined, { baseDir, homeDir, io: io3, respectExternalSignIn: false, log: () => {} }),
      (err: unknown) => err instanceof SlotUnavailableError && err.target === 'primary',
    )
    assert.equal(io3.current, gcpOther)
    assert.equal(io3.writes, 0)

    // 4. secondaryLease switching from plugin-installed secA to secB with respectExternalSignIn: true -> succeeds & restores primary!
    writeLastInstalledFingerprintAt(secARaw, baseDir)
    const io4 = memoryIo(secARaw)
    const lease = await acquireCredentialSlot(secBAcc, undefined, { baseDir, homeDir, io: io4, respectExternalSignIn: true, log: () => {} })
    assert.ok(lease)
    assert.equal(io4.current, secBRaw)
    lease.release()
    assert.equal(io4.current, primaryRaw)

    // 5. Mid-run upgrade during primaryLease (parallel: false) -> release preserves GCP PayGo & keeps consumer .primary-credential.json intact!
    const io5 = memoryIo(primaryRaw)
    const primLease = await acquireCredentialSlot(primAcc, undefined, {
      baseDir, homeDir, io: io5, parallel: false, respectExternalSignIn: false, log: () => {},
    })
    assert.ok(primLease)
    io5.current = gcpSameRt
    primLease.release()
    assert.equal(io5.current, gcpSameRt)
    assert.equal(readPrimaryCredentialAt(baseDir)?.raw, primaryRaw)
    void secAAcc
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('reinstallCredential protects GCP PayGo & external consumer slots and records last-installed fingerprint', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-reinstall-'))
  const baseDir = join(root, 'pool')
  const homeDir = join(root, 'home')
  mkdirSync(baseDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  try {
    const primaryRaw = tokenDoc('rt-primary', { email: 'prim@example.com' })
    const gcpRaw = gcpPaygoDoc('rt-gcp')
    const extRaw = tokenDoc('rt-ext', { email: 'ext@example.com' })
    writePrimaryCredentialAt({ raw: primaryRaw, email: 'prim@example.com', savedAt: Date.now() }, baseDir)
    writeLastInstalledFingerprintAt(primaryRaw, baseDir)

    const ioGcp = memoryIo(gcpRaw)
    assert.equal(reinstallCredential(primaryRaw, { baseDir, homeDir, io: ioGcp, respectExternalSignIn: false, syncPrimaryDisk: false, log: () => {} }), false)
    assert.equal(ioGcp.current, gcpRaw)
    assert.equal(ioGcp.writes, 0)

    const ioExt = memoryIo(extRaw)
    assert.equal(reinstallCredential(primaryRaw, { baseDir, homeDir, io: ioExt, respectExternalSignIn: true, syncPrimaryDisk: false, log: () => {} }), false)
    assert.equal(ioExt.current, extRaw)
    assert.equal(ioExt.writes, 0)

    const secRaw = tokenDoc('rt-sec-new', { email: 'sec@example.com' })
    const ioOk = memoryIo(primaryRaw)
    assert.equal(reinstallCredential(secRaw, { baseDir, homeDir, io: ioOk, respectExternalSignIn: true, syncPrimaryDisk: false, log: () => {} }, 'sec'), true)
    assert.equal(ioOk.current, secRaw)
    assert.equal(readLastInstalledFingerprintAt(baseDir), hashCredentialFingerprint(secRaw))

    // syncPrimaryDisk: false must be honoured even with default label = 'primary'
    const restorePlatform = setPlatform('win32')
    try {
      const ioPrimDisk = memoryIo(secRaw)
      const diskFile = join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
      assert.equal(reinstallCredential(primaryRaw, { baseDir, homeDir, io: ioPrimDisk, respectExternalSignIn: true, syncPrimaryDisk: false, log: () => {} }), true)
      assert.equal(ioPrimDisk.current, primaryRaw)
      assert.equal(existsSync(diskFile), false)
    } finally {
      restorePlatform()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('syncPrimarySlotFromStore, syncPrimaryDiskTokenFile, persistRefreshedToken, and resolvePrimaryCredential preserve GCP PayGo', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-sync-gcp-'))
  const baseDir = join(root, 'pool')
  const home = join(root, 'home')
  const diskDir = join(home, '.gemini', 'antigravity-cli')
  const diskFile = join(diskDir, 'antigravity-oauth-token')
  mkdirSync(baseDir, { recursive: true })
  mkdirSync(diskDir, { recursive: true })
  const restorePlatform = setPlatform('win32')
  const savedHome = process.env.HOME
  const savedUserProfile = process.env.USERPROFILE
  process.env.HOME = home
  process.env.USERPROFILE = home
  try {
    const primaryRaw = tokenDoc('rt-primary', { email: 'prim@example.com' })
    const gcpOther = gcpPaygoDoc('rt-gcp-other')
    const gcpSameRt = gcpPaygoDoc('rt-primary')

    // resolvePrimaryCredential must not adopt a GCP PayGo slot
    const ioResolve = memoryIo(gcpOther)
    const resolved = await resolvePrimaryCredential(undefined, { baseDir, homeDir: home, io: ioResolve, log: () => {} })
    assert.equal(resolved, null)
    assert.equal(existsSync(join(baseDir, '.primary-credential.json')), false)

    // syncPrimarySlotFromStore must refuse both different & same refresh_token GCP slots even with respectExternalSignIn: false
    writePrimaryCredentialAt({ raw: primaryRaw, email: 'prim@example.com', savedAt: Date.now() }, baseDir)
    const ioSync1 = memoryIo(gcpOther)
    assert.equal(syncPrimarySlotFromStore(ioSync1, baseDir, { respectExternalSignIn: false, log: () => {} }), false)
    assert.equal(ioSync1.current, gcpOther)
    assert.equal(ioSync1.writes, 0)

    const ioSync2 = memoryIo(gcpSameRt)
    assert.equal(syncPrimarySlotFromStore(ioSync2, baseDir, { respectExternalSignIn: false, log: () => {} }), false)
    assert.equal(ioSync2.current, gcpSameRt)
    assert.equal(ioSync2.writes, 0)

    // syncPrimaryDiskTokenFile preserves GCP PayGo disk token even when respectExternalSignIn: false
    writeFileSync(diskFile, gcpOther, 'utf8')
    assert.equal(syncPrimaryDiskTokenFile(primaryRaw, home, () => {}, { baseDir, respectExternalSignIn: false }), false)
    assert.equal(readFileSync(diskFile, 'utf8'), gcpOther)

    // persistRefreshedToken preserves GCP PayGo disk token even when respectExternalSignIn: false, while updating durable primary
    writeFileSync(diskFile, gcpSameRt, 'utf8')
    const deps: QuotaTokenDeps = {
      pool: { dir: baseDir, clearAuthRequired: () => {}, markAuthRequired: () => {} },
      proxyFor: () => undefined,
      readSystemKeychainToken: async () => null,
      getStoredToken: async () => null,
      persistRefreshedToken: () => {},
      readPrimaryCredential: (d) => readPrimaryCredentialAt(d),
      writePrimaryCredential: (c, d) => writePrimaryCredentialAt(c, d),
      parseCredentialDoc: (raw) => parseCredentialDoc(raw),
      respectExternalSignIn: false,
    }
    persistRefreshedToken(
      deps,
      makeAccount('acc_primary', { systemHome: true }),
      { access_token: 'ya29.refreshed-primary', expiryMs: Date.now() + 7_200_000 },
      'rt-primary',
    )
    assert.equal(readFileSync(diskFile, 'utf8'), gcpSameRt)
    assert.equal(parseCredentialDoc(readPrimaryCredentialAt(baseDir)?.raw)?.accessToken, 'ya29.refreshed-primary')
  } finally {
    restorePlatform()
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    rmSync(root, { recursive: true, force: true })
  }
})

test('runAgyOnce, runWarmupProbe, and DSH_AGY_RESPECT_EXTERNAL_SIGN_IN honor SSH isolation & respectExternalSignIn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-callers-parity-'))
  const restorePlatform = setPlatform('win32')
  try {
    assert.equal(resolveConfig({}, { DSH_AGY_RESPECT_EXTERNAL_SIGN_IN: 'true' }, {}).respectExternalSignIn, true)
    assert.equal(resolveConfig({}, { DSH_AGY_RESPECT_EXTERNAL_SIGN_IN: 'false' }, {}).respectExternalSignIn, false)

    const fakeBin = join(dir, 'fake-agy.mjs')
    writeFileSync(
      fakeBin,
      'console.log(JSON.stringify({ event: "result", result: { conversation_id: "c1", status: "OK", response: "ok", usage: { total_tokens: 5 } } }))\n',
      'utf8',
    )
    const cfg: PluginConfig = {
      ...defaultConfig(),
      agyBin: fakeBin,
      workspaceRoot: dir,
      timeoutMs: 10_000,
      mcpBridge: false,
      suppressAgyAutoUpdate: false,
      respectExternalSignIn: true,
    }

    const pool = new AccountPoolManager(join(dir, 'pool'))
    const primary = pool.getAccounts()[0]!
    const isolated = pool.createAccountSlot('Isolated')

    // 1. runAgyOnce skips slot on SSH-isolated agy >= 1.5
    const oneshotCalls: Array<{ account: ManagedAccount | undefined; options: ResolveOptions | undefined }> = []
    pool.selectAccount = () => isolated
    await runAgyOnce(
      {
        cfg: () => cfg,
        bin: () => fakeBin,
        pool: () => pool,
        agyVersion: () => '1.5.18',
        acquireSlot: async (
          account: ManagedAccount | undefined,
          _pool: AccountPoolManager | undefined,
          options?: ResolveOptions,
        ): Promise<SlotLease | undefined> => {
          oneshotCalls.push({ account, options })
          return { release: () => {} }
        },
      },
      { prompt: 'hi', cwd: dir },
    )
    assert.equal(oneshotCalls.length, 0, 'SSH-isolated account on agy 1.5.18 must skip Windows slot in runAgyOnce')

    // 2. runAgyOnce forwards respectExternalSignIn when slot IS needed (pre-1.5 isolated OR primary)
    await runAgyOnce(
      {
        cfg: () => cfg,
        bin: () => fakeBin,
        pool: () => pool,
        agyVersion: () => '1.4.9',
        acquireSlot: async (
          account: ManagedAccount | undefined,
          _pool: AccountPoolManager | undefined,
          options?: ResolveOptions,
        ): Promise<SlotLease | undefined> => {
          oneshotCalls.push({ account, options })
          return { release: () => {} }
        },
      },
      { prompt: 'hi', cwd: dir },
    )
    assert.equal(oneshotCalls.length, 1)
    assert.equal(oneshotCalls[0]?.options?.respectExternalSignIn, true)

    // 3. runWarmupProbe forwards respectExternalSignIn when acquiring slot and skips on SSH-isolated 1.5.18
    const warmupCalls: Array<{ account: ManagedAccount | undefined; options: ResolveOptions | undefined }> = []
    await runWarmupProbe(
      {
        pool,
        cfg: () => cfg,
        proxy: () => '',
        agyVersion: () => '1.5.18',
        log: () => {},
        bin: () => fakeBin,
        acquireSlot: async (
          account: ManagedAccount | undefined,
          _pool: AccountPoolManager | undefined,
          options?: ResolveOptions,
        ): Promise<SlotLease | undefined> => {
          warmupCalls.push({ account, options })
          return { release: () => {} }
        },
      },
      {},
      isolated,
      'gemini-3.8-flash',
    )
    assert.equal(warmupCalls.length, 0, 'SSH-isolated warmup probe skips Windows slot on agy 1.5.18')

    await runWarmupProbe(
      {
        pool,
        cfg: () => cfg,
        proxy: () => '',
        agyVersion: () => '1.5.18',
        log: () => {},
        bin: () => fakeBin,
        acquireSlot: async (
          account: ManagedAccount | undefined,
          _pool: AccountPoolManager | undefined,
          options?: ResolveOptions,
        ): Promise<SlotLease | undefined> => {
          warmupCalls.push({ account, options })
          return { release: () => {} }
        },
      },
      {},
      primary,
      'gemini-3.8-flash',
    )
    assert.equal(warmupCalls.length, 1)
    assert.equal(warmupCalls[0]?.options?.respectExternalSignIn, true)
    void (null as unknown as QuotaService)
  } finally {
    restorePlatform()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dismissed primary: resolvePrimaryCredential returns null and recoverPrimaryCredential leaves external q98 slot untouched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-dismissed-slot-'))
  const baseDir = join(root, 'pool')
  const homeDir = join(root, 'home')
  const q98Dir = join(root, 'acc_q98')
  mkdirSync(baseDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  try {
    const stalePrimaryRaw = tokenDoc('rt-stale-g98', { email: 'g98@example.com' })
    const q98Raw = tokenDoc('rt-q98-external', { email: 'q98@example.com' })
    // Even if a stale .primary-credential.json lingers on disk, a pool with no systemHome/acc_primary must ignore it.
    writePrimaryCredentialAt({ raw: stalePrimaryRaw, email: 'g98@example.com', savedAt: Date.now() }, baseDir)
    writeAccountToken(q98Dir, q98Raw)

    const poolOnlyIsolated = {
      getAccounts: () => [
        makeAccount('acc_q98', { dir: q98Dir, systemHome: false, email: 'q98@example.com' }),
      ],
    }

    const io = memoryIo(q98Raw)
    const resolved = await resolvePrimaryCredential(poolOnlyIsolated as unknown as AccountPoolManager, {
      baseDir, homeDir, io, log: () => {},
    })
    assert.equal(resolved, null, 'must never return stale .primary-credential.json or adopt accounts[0] when primary was deleted')

    const recovered = await recoverPrimaryCredential(poolOnlyIsolated as unknown as AccountPoolManager, {
      baseDir, homeDir, io, log: () => {},
    })
    assert.deepEqual(recovered, { restored: false, reason: 'unverifiable' })
    assert.equal(io.current, q98Raw, 'external q98 sign-in in Windows slot must remain untouched')
    assert.equal(io.writes, 0)

    // With primary dismissed, secondary isolated run still succeeds when respectExternalSignIn: false
    // unless the live slot holds a non-consumer GCP PayGo doc.
    const lease = await acquireCredentialSlot(
      makeAccount('acc_q98', { dir: q98Dir, systemHome: false, email: 'q98@example.com' }),
      poolOnlyIsolated as unknown as AccountPoolManager,
      { baseDir, homeDir, io, respectExternalSignIn: false, log: () => {} },
    )
    assert.ok(lease)
    assert.equal(io.current, q98Raw)
    lease.release()
    assert.equal(io.current, q98Raw, 'dismissed primary release restores prior slot contents cleanly')

    const paygoIo = memoryIo(gcpPaygoDoc('rt-paygo'))
    await assert.rejects(
      () => acquireCredentialSlot(
        makeAccount('acc_q98', { dir: q98Dir, systemHome: false, email: 'q98@example.com' }),
        poolOnlyIsolated as unknown as AccountPoolManager,
        { baseDir, homeDir, io: paygoIo, respectExternalSignIn: false, log: () => {} },
      ),
      (err: unknown) => err instanceof SlotUnavailableError && err.target === 'primary',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
