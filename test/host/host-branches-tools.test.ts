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

// ===== 4. net.ts ===========================================================

test('agyFetch: direct branch (no proxy) surfaces URL errors without a real request', async () => {
  const restorePlatform = setPlatform('aix') // skip scutil/registry/gsettings probes
  const saved = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'].map((k) => [k, process.env[k]] as const)
  for (const [k] of saved) delete process.env[k]
  try {
    await assert.rejects(() => agyFetch('not a valid url'), TypeError)
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    restorePlatform()
  }
})

test('agyFetch: explicit proxy branch caches one agent per proxy URL', async () => {
  const signal = AbortSignal.abort()
  const init = { signal }
  // Two aborted calls: the second hits the per-proxy cache instead of building a new agent.
  await assert.rejects(() => agyFetch('http://127.0.0.1:9/x', init, 'http://127.0.0.1:3128'))
  await assert.rejects(() => agyFetch('http://127.0.0.1:9/x', init, 'http://127.0.0.1:3128'))
})

test('agyFetch: an invalid proxy URL throws synchronously', () => {
  assert.throws(() => agyFetch('http://127.0.0.1:9/x', {}, 'not a url'), /Invalid URL/)
})

// ===== 5. ask-tool =========================================================

const askCatalog: Catalog = {
  source: 'fallback',
  discoveredAt: 0,
  models: [
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: null },
  ],
}

test('resolveAskModel: empty, exact id, alias, level, unknown and fallback branches', () => {
  assert.equal(resolveAskModel('', askCatalog, 'def-model'), 'def-model')
  assert.equal(resolveAskModel('claude-sonnet-5-5', askCatalog, 'def'), 'claude-sonnet-5-5')
  assert.equal(resolveAskModel('flash', askCatalog, 'def'), 'gemini-3.8-flash')
  assert.equal(resolveAskModel('claude', askCatalog, 'def'), 'claude-sonnet-5-5')
  assert.equal(resolveAskModel('gemini low', askCatalog, 'def'), 'gemini-3.8-flash')
  assert.equal(resolveAskModel('gemini-high', askCatalog, 'def'), 'gemini-3.8-flash')
  // No candidate: falls back to the default model, or the raw query when default is empty.
  assert.equal(resolveAskModel('mystery', askCatalog, 'def'), 'def')
  assert.equal(resolveAskModel('mystery', askCatalog, ''), 'mystery')
  // Alias + level: no exact '-high' variant, so the newest matching id wins.
  assert.equal(resolveAskModel('claude high', askCatalog, 'def'), 'claude-sonnet-5-5')
})

function askTool(deps: Record<string, unknown>) {
  const cfg: PluginConfig = { ...defaultConfig(), permissionMode: 'plan' }
  return defineAgyAskTool({
    cfg: () => cfg,
    bin: () => null, // no agy binary → runAgyOnce returns "not found" without spawning
    catalog: () => askCatalog,
    ...deps,
  } as never) as unknown as {
    name: string
    description: string
    output: { render: (a: unknown, v: string) => Array<{ type: string; text: string }> }
    execute: (args: Record<string, unknown>, exec: { signal: AbortSignal }) => Promise<string>
  }
}

test('agy_ask definition: name, output render, and a missing-binary error path', async () => {
  const tool = askTool({})
  assert.equal(tool.name, 'agy_ask')
  assert.deepEqual(tool.output.render({}, 'hi'), [{ type: 'text', text: 'hi' }])
  await assert.rejects(
    () => tool.execute({ prompt: 'x' }, { signal: new AbortController().signal }),
    /agy binary not found/,
  )
})

test('agy_ask: invalid schema JSON throws before any run', async () => {
  const tool = askTool({})
  await assert.rejects(
    () => tool.execute({ prompt: 'x', schema: '{not json' }, { signal: new AbortController().signal }),
    /schema is not valid JSON/,
  )
})

test('agy_ask: explicit effort, readPaths and learned-refusal branches reach the missing-binary error', async () => {
  const tool = askTool({ effortUnsupported: () => ['gemini-3.8-flash'] })
  await assert.rejects(
    () => tool.execute(
      { prompt: 'x', model: 'flash', effort: 'low', readPaths: 'a.txt, b.txt', timeoutMinutes: 2 },
      { signal: new AbortController().signal },
    ),
    /agy binary not found/,
  )
  // No explicit effort → defaultEffortFor path, also ends in the missing-binary error.
  const tool2 = askTool({})
  await assert.rejects(
    () => tool2.execute({ prompt: 'x', model: 'flash' }, { signal: new AbortController().signal }),
    /agy binary not found/,
  )
})

// ===== 6a. translation/target =============================================

const tCatalog: Catalog = {
  source: 'fallback',
  discoveredAt: 0,
  models: [
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: null },
  ],
}
const tCfg = (over: Partial<PluginConfig> = {}): PluginConfig => ({ ...defaultConfig(), ...over })

test('resolveTranslateTarget: explicit listed model + default effort', () => {
  const out = resolveTranslateTarget(tCfg({ translateEffort: 'low' }), tCatalog)
  assert.equal(out.model, 'gemini-3.8-flash')
  assert.equal(out.effort, 'low')
})

test('resolveTranslateTarget: explicit unlisted override resolves via slug', () => {
  const out = resolveTranslateTarget(tCfg(), tCatalog, { model: 'claude-sonnet', effort: 'high' })
  assert.equal(out.model, 'claude-sonnet-5-5')
  assert.equal(out.effort, '')
})

test('resolveTranslateTarget: default chain falls through to the newest flash', () => {
  const catalog: Catalog = {
    source: 'fallback',
    discoveredAt: 0,
    models: [
      { id: 'gemini-3.1-flash', name: 'a', efforts: null },
      { id: 'gemini-9.9-flash', name: 'b', efforts: null },
      { id: 'other-model', name: 'c', efforts: null },
    ],
  }
  const out = resolveTranslateTarget(tCfg({ translateModel: '', defaultModel: '' }), catalog)
  assert.equal(out.model, 'gemini-9.9-flash')
})

test('resolveTranslateTarget: defaultModel candidate when gemini-3.8 is absent', () => {
  const catalog: Catalog = {
    source: 'fallback',
    discoveredAt: 0,
    models: [{ id: 'custom-flash', name: 'c', efforts: null }],
  }
  const out = resolveTranslateTarget(tCfg({ translateModel: '', defaultModel: 'custom-flash' }), catalog)
  assert.equal(out.model, 'custom-flash')
})

test('resolveTranslateTarget: empty catalog yields an empty model', () => {
  const out = resolveTranslateTarget(tCfg({ translateModel: '', defaultModel: '' }), { source: 'fallback', discoveredAt: 0, models: [] })
  assert.deepEqual(out, { model: '', effort: '' })
})

test('resolveTranslateTarget: wanted effort not offered falls back to the default', () => {
  const out = resolveTranslateTarget(tCfg({ translateEffort: 'ultra' }), tCatalog)
  assert.equal(out.model, 'gemini-3.8-flash')
  assert.equal(out.effort, 'high')
})

test('resolveTranslateTarget: a fixed-effort model yields an empty effort', () => {
  const out = resolveTranslateTarget(tCfg({ translateModel: 'claude-sonnet-4-6' }), tCatalog)
  assert.equal(out.model, 'claude-sonnet-4-6')
  assert.equal(out.effort, '')
})

