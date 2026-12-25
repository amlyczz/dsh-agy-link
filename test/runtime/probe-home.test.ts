import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { hasConfiguredMcpOrHooks, prepareZeroMcpProbeEnv } from '../../src/runtime/agy/probe-home.ts'
import { resetLightweightNodeRuntimeCache, resolveLightweightNodeRuntime } from '../../src/runtime/agy/node-bin.ts'
import { readMacBootId, runMacKeychainHygieneAsync } from '../../src/runtime/agy/keychain-async.ts'

test('prepareZeroMcpProbeEnv is a no-op when no MCP servers or hooks are configured', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-probe-empty-'))
  try {
    mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
    const env: NodeJS.ProcessEnv = { HOME: dir }
    assert.equal(hasConfiguredMcpOrHooks(dir), false)
    assert.equal(prepareZeroMcpProbeEnv(env), env)

    mkdirSync(join(dir, '.gemini', 'config'), { recursive: true })
    writeFileSync(join(dir, '.gemini', 'config', 'mcp_config.json'), '{"mcpServers":{}}')
    assert.equal(hasConfiguredMcpOrHooks(dir), false)
    assert.equal(prepareZeroMcpProbeEnv(env), env)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('prepareZeroMcpProbeEnv creates reusable zero-MCP home and preserves antigravity-cli + macOS Library links', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-probe-full-'))
  try {
    const cliDir = join(dir, '.gemini', 'antigravity-cli')
    const cfgDir = join(dir, '.gemini', 'config')
    mkdirSync(cliDir, { recursive: true })
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(join(cliDir, 'antigravity-oauth-token'), '{"token":{"refresh_token":"1//test"}}')
    writeFileSync(join(cfgDir, 'mcp_config.json'), JSON.stringify({ mcpServers: { heavy: { command: 'uvx' } } }))
    if (process.platform === 'darwin') {
      mkdirSync(join(dir, 'Library', 'Keychains'), { recursive: true })
    }

    const probeDir = join(dir, '.probe-home')
    const next = prepareZeroMcpProbeEnv({ HOME: dir }, { probeDir })
    assert.equal(next.HOME, probeDir)
    assert.equal(next.GEMINI_CLI_HOME, join(probeDir, '.gemini'))
    assert.equal(next.ANTIGRAVITY_GEMINI_DIR, join(probeDir, '.gemini'))
    assert.deepEqual(JSON.parse(readFileSync(join(probeDir, '.gemini', 'config', 'mcp_config.json'), 'utf8')), { mcpServers: {} })
    assert.deepEqual(JSON.parse(readFileSync(join(probeDir, '.gemini', 'config', 'hooks.json'), 'utf8')), {})
    const probeCliStat = lstatSync(join(probeDir, '.gemini', 'antigravity-cli'))
    if (process.platform === 'win32') {
      assert.equal(next.ANTIGRAVITY_APP_DATA_DIR, join(probeDir, '.gemini', 'antigravity-cli'))
      assert.equal(probeCliStat.isSymbolicLink(), false)
      assert.equal(probeCliStat.isDirectory(), true)
      assert.equal(
        readFileSync(join(probeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'),
        '{"token":{"refresh_token":"1//test"}}',
      )
    } else {
      assert.equal(next.ANTIGRAVITY_APP_DATA_DIR, cliDir)
      assert.equal(probeCliStat.isSymbolicLink(), true)
      assert.equal(resolve(readlinkSync(join(probeDir, '.gemini', 'antigravity-cli'))), resolve(cliDir))
    }
    if (process.platform === 'darwin') {
      assert.equal(lstatSync(join(probeDir, 'Library')).isSymbolicLink(), true)
    }

    // Idempotent second call reuses existing setup
    const again = prepareZeroMcpProbeEnv({ HOME: dir }, { probeDir })
    assert.equal(again.HOME, probeDir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('issue #421 & #431: Windows probe home uses real antigravity-cli dir, self-heals legacy link, and mirrors unified session flag', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-probe-win-'))
  try {
    const cliDir = join(dir, '.gemini', 'antigravity-cli')
    const cfgDir = join(dir, '.gemini', 'config')
    mkdirSync(join(cliDir, 'cache'), { recursive: true })
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(join(cliDir, 'antigravity-oauth-token'), '{"token":{"refresh_token":"1//win"}}')
    writeFileSync(join(cliDir, 'settings.json'), '{"useG1Credits":true}')
    writeFileSync(join(cliDir, 'last_check.timestamp'), '1700000000')
    writeFileSync(join(cliDir, 'cache', 'default_project_id.txt'), 'proj-123\n')
    writeFileSync(join(dir, '.gemini', 'antigravity-unified-session'), '')
    writeFileSync(join(cfgDir, 'mcp_config.json'), JSON.stringify({ mcpServers: { heavy: { command: 'uvx' } } }))

    const probeDir = join(dir, '.probe-home')
    const probeCliDir = join(probeDir, '.gemini', 'antigravity-cli')
    // Seed a legacy symlink/junction from v0.6.194-v0.6.198 so we verify lossless self-healing.
    mkdirSync(join(probeDir, '.gemini'), { recursive: true })
    symlinkSync(cliDir, probeCliDir, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(lstatSync(probeCliDir).isSymbolicLink(), true)

    const next = prepareZeroMcpProbeEnv({ HOME: dir }, { probeDir, platform: 'win32' })
    assert.equal(next.HOME, probeDir)
    assert.equal(next.USERPROFILE, probeDir)
    assert.equal(next.ANTIGRAVITY_APP_DATA_DIR, probeCliDir)
    const st = lstatSync(probeCliDir)
    assert.equal(st.isSymbolicLink(), false, 'Windows probe antigravity-cli must be a real dir so Go os.MkdirAll succeeds')
    assert.equal(st.isDirectory(), true)
    assert.equal(readFileSync(join(probeCliDir, 'antigravity-oauth-token'), 'utf8'), '{"token":{"refresh_token":"1//win"}}')
    assert.equal(readFileSync(join(probeCliDir, 'settings.json'), 'utf8'), '{"useG1Credits":true}')
    assert.equal(readFileSync(join(probeCliDir, 'cache', 'default_project_id.txt'), 'utf8'), 'proj-123\n')
    assert.equal(existsSync(join(probeDir, '.gemini', 'antigravity-unified-session')), true)
    // Original directory files remain untouched after replacing the legacy link.
    assert.equal(readFileSync(join(cliDir, 'antigravity-oauth-token'), 'utf8'), '{"token":{"refresh_token":"1//win"}}')

    // Removing the unified-session flag and token from sourceHome removes stale mirrors on next call.
    rmSync(join(dir, '.gemini', 'antigravity-unified-session'))
    rmSync(join(cliDir, 'antigravity-oauth-token'))
    prepareZeroMcpProbeEnv({ HOME: dir }, { probeDir, platform: 'win32' })
    assert.equal(existsSync(join(probeDir, '.gemini', 'antigravity-unified-session')), false)
    assert.equal(existsSync(join(probeCliDir, 'antigravity-oauth-token')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('prepareZeroMcpProbeEnv falls back to original env when probeDir cannot be created', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-probe-fail-'))
  try {
    mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
    mkdirSync(join(dir, '.gemini', 'config'), { recursive: true })
    writeFileSync(join(dir, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { heavy: { command: 'x' } } }))
    const blocker = join(dir, 'blocker')
    writeFileSync(blocker, 'file')
    const env: NodeJS.ProcessEnv = { HOME: dir }
    assert.equal(prepareZeroMcpProbeEnv(env, { probeDir: blocker }), env)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveLightweightNodeRuntime returns execPath directly when not running under Electron', () => {
  resetLightweightNodeRuntimeCache()
  const rt = resolveLightweightNodeRuntime({ execPath: '/custom/node', isElectron: false })
  assert.deepEqual(rt, { nodeBin: '/custom/node', isElectron: false })
})

test('runMacKeychainHygieneAsync caches verified isolated keychains and skips security calls on warm pass', async () => {
  if (process.platform !== 'darwin') return
  const dir = mkdtempSync(join(tmpdir(), 'agy-kc-cache-'))
  const prev = process.env.DSH_AGY_MAC_FILE_AUTH_ONLY
  delete process.env.DSH_AGY_MAC_FILE_AUTH_ONLY
  try {
    const accDir = join(dir, 'acc_1')
    const kcPath = join(accDir, 'Library', 'Keychains', 'login.keychain-db')
    mkdirSync(join(accDir, 'Library', 'Keychains'), { recursive: true })
    writeFileSync(kcPath, 'kc')
    const cacheFile = join(dir, 'kc-cache.json')
    let repairs = 0
    let purges = 0
    const first = await runMacKeychainHygieneAsync({
      accounts: [{ id: 'acc_1', dir: accDir, systemHome: false }],
      cacheFile,
      userHome: dir,
      platform: 'darwin',
      now: () => 10_000,
      bootId: () => undefined,
      runRepair: async () => { repairs++; return false },
      runPurge: async () => { purges++; return false },
      runEnsure: async () => false,
    })
    assert.equal(repairs, 1)
    assert.equal(purges, 1)
    assert.equal(first.skipped, 0)
    assert.equal(existsSync(cacheFile), true)

    const second = await runMacKeychainHygieneAsync({
      accounts: [{ id: 'acc_1', dir: accDir, systemHome: false }],
      cacheFile,
      userHome: dir,
      platform: 'darwin',
      now: () => 20_000,
      bootId: () => 'boot-1',
      runRepair: async () => { repairs++; return false },
      runPurge: async () => { purges++; return false },
      runEnsure: async () => false,
    })
    assert.equal(repairs, 1, 'cached system keychain check must be skipped')
    assert.equal(purges, 2, 'missing bootId in prior cache triggers one-time re-check')
    assert.equal(second.skipped, 0)

    const third = await runMacKeychainHygieneAsync({
      accounts: [{ id: 'acc_1', dir: accDir, systemHome: false }],
      cacheFile,
      userHome: dir,
      platform: 'darwin',
      now: () => 25_000,
      bootId: () => 'boot-1',
      runRepair: async () => { repairs++; return false },
      runPurge: async () => { purges++; return false },
      runEnsure: async () => false,
    })
    assert.equal(repairs, 1, 'cached system keychain check must remain skipped')
    assert.equal(purges, 2, 'unchanged isolated keychain within same boot must be skipped')
    assert.equal(third.skipped, 1)

    // Simulating a macOS reboot: file mtime/size are unchanged, but bootId changes
    // because securityd re-locks all isolated login.keychain-db files on reboot.
    let ensured = 0
    const afterReboot = await runMacKeychainHygieneAsync({
      accounts: [{ id: 'acc_1', dir: accDir, systemHome: false }],
      cacheFile,
      userHome: dir,
      platform: 'darwin',
      now: () => 30_000,
      bootId: () => 'boot-2',
      runRepair: async () => { repairs++; return false },
      runPurge: async () => { purges++; return true },
      runEnsure: async () => { ensured++; return true },
    })
    assert.equal(purges, 3, 'reboot must invalidate per-account cache and re-verify locked keychain')
    assert.equal(ensured, 1, 'purged post-reboot keychain must be re-provisioned')
    assert.equal(afterReboot.purged, 1)
    assert.equal(afterReboot.provisioned, 1)
    assert.equal(afterReboot.skipped, 0)
  } finally {
    if (prev === undefined) delete process.env.DSH_AGY_MAC_FILE_AUTH_ONLY
    else process.env.DSH_AGY_MAC_FILE_AUTH_ONLY = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readMacBootId returns undefined off darwin and a stable non-empty marker on darwin', () => {
  assert.equal(readMacBootId('linux'), undefined)
  assert.equal(readMacBootId('win32'), undefined)
  if (process.platform === 'darwin') {
    const id1 = readMacBootId('darwin')
    const id2 = readMacBootId('darwin')
    assert.equal(typeof id1, 'string')
    assert.ok((id1 ?? '').length > 0)
    assert.equal(id1, id2)
  }
})
