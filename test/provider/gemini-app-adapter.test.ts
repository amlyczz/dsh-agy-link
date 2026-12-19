import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_GEMINI_APP_CONFIG } from '../../src/common/gemini-app-types.ts'
import { GeminiAppPool } from '../../src/domain/gemini-app/pool.ts'
import { GeminiAppSlotCoordinator } from '../../src/domain/gemini-app/slot.ts'
import {
  GeminiDriverRegistry,
  type GeminiDesktopDriver,
} from '../../src/runtime/gemini-app/driver.ts'
import { GeminiAppHostService } from '../../src/host/gemini-app-service.ts'
import { GeminiTaskAdapter } from '../../src/provider/gemini-app/adapter.ts'

describe('GeminiTaskAdapter end-to-end streaming and failover', () => {
  it('fails over from rate-limited account to backup, hot-swaps proxy, and streams result', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'gemini-adapter-e2e-'))
    try {
      const pool = new GeminiAppPool(undefined, 60_000)
      pool.addAccount({ id: 'a1', alias: 'Main', driverKind: 'local-macos', proxyUrl: 'socks5://p1', now: 1000 })
      pool.addAccount({ id: 'a2', alias: 'Backup', driverKind: 'local-macos', proxyUrl: 'socks5://p2', now: 1000 })

      const proxySwitches: string[] = []
      const accountSwitches: string[] = []
      const slot = new GeminiAppSlotCoordinator({
        onSwitchProxy: async (proxyUrl, accountId) => {
          proxySwitches.push(`${accountId}:${proxyUrl ?? 'direct'}`)
        },
        onSwitchAccount: async (accountId) => {
          accountSwitches.push(accountId)
        },
      })

      const drivers = new GeminiDriverRegistry()
      const mockDriver: GeminiDesktopDriver = {
        kind: 'local-macos',
        async probeCapabilities() {
          return {
            platform: 'darwin',
            driverKind: 'local-macos',
            taskMode: true,
            connectedFolders: true,
            backgroundDelivery: true,
            multiAccountMode: 'ui-switch',
            maxConcurrentTasks: 15,
            supportsDynamicProxy: true,
          }
        },
        async ensureRunning() {
          return undefined
        },
        async getCurrentAccount() {
          return null
        },
        async switchAccount() {
          return undefined
        },
        async dispatchTask(req) {
          if (req.account.id === 'a1') {
            throw new Error('RATE_LIMITED: 429 too many requests')
          }
          setTimeout(() => {
            appendFileSync(
              req.spec.progressFile,
              JSON.stringify({ ts: 1, phase: 'running', deltaText: 'Working...\n' }) + '\n',
            )
            writeFileSync(req.spec.resultFile, 'Done from a2!', 'utf8')
            appendFileSync(
              req.spec.progressFile,
              JSON.stringify({ ts: 2, phase: 'completed' }) + '\n',
            )
          }, 20)
          return { jobId: req.spec.jobId, startedAt: Date.now() }
        },
      }
      drivers.register('local-macos', () => mockDriver)

      const adapter = new GeminiTaskAdapter({
        pool,
        slot,
        drivers,
        getConfig: () => ({ ...DEFAULT_GEMINI_APP_CONFIG, enabled: true }),
        resolveWorkdir: () => workdir,
      })

      const chunks: string[] = []
      let finished = false
      for await (const chunk of adapter.stream({
        model: 'gemini-4-hydrogen',
        messages: [{ role: 'user', content: 'Inspect project' }],
      } as never)) {
        if (chunk.type === 'text-delta') chunks.push(chunk.text)
        if (chunk.type === 'finish') finished = true
      }

      assert.equal(finished, true)
      assert.ok(chunks.join('').includes('Working...'))
      assert.ok(chunks.join('').includes('Done from a2!'))
      assert.deepEqual(accountSwitches, ['a1', 'a2'])
      assert.deepEqual(proxySwitches, ['a1:socks5://p1', 'a2:socks5://p2'])
      assert.equal(pool.getAccount('a2')?.successfulTasks, 1)
      assert.ok(pool.getAccount('a1')?.cooldownUntil !== undefined)
    } finally {
      rmSync(workdir, { recursive: true, force: true })
    }
  })

  it('aborts immediately on environment fault without rotating healthy accounts', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'gemini-adapter-env-'))
    try {
      const pool = new GeminiAppPool()
      pool.addAccount({ id: 'a1', alias: 'Main', driverKind: 'local-macos', now: 1000 })
      pool.addAccount({ id: 'a2', alias: 'Backup', driverKind: 'local-macos', now: 1000 })

      const slot = new GeminiAppSlotCoordinator({ onSwitchAccount: async () => undefined })
      const drivers = new GeminiDriverRegistry()
      let dispatchCalls = 0
      drivers.register('local-macos', () => ({
        kind: 'local-macos',
        async probeCapabilities() {
          return {
            platform: 'darwin',
            driverKind: 'local-macos',
            taskMode: true,
            connectedFolders: true,
            backgroundDelivery: true,
            multiAccountMode: 'ui-switch',
            maxConcurrentTasks: 15,
            supportsDynamicProxy: true,
          }
        },
        async ensureRunning() {
          return undefined
        },
        async getCurrentAccount() {
          return null
        },
        async switchAccount() {
          return undefined
        },
        async dispatchTask() {
          dispatchCalls += 1
          throw new Error('UI_SELECTOR_DRIFT: submit button not found')
        },
      }))

      const adapter = new GeminiTaskAdapter({
        pool,
        slot,
        drivers,
        getConfig: () => ({ ...DEFAULT_GEMINI_APP_CONFIG, enabled: true }),
        resolveWorkdir: () => workdir,
      })

      await assert.rejects(async () => {
        for await (const _chunk of adapter.stream({
          model: 'gemini-4-hydrogen',
          messages: [{ role: 'user', content: 'Hello' }],
        } as never)) {
          // consume
        }
      }, /UI_SELECTOR_DRIFT/)

      assert.equal(dispatchCalls, 1)
      assert.equal(pool.getAccount('a1')?.cooldownUntil, undefined)
      assert.equal(pool.getActiveAccountId(), 'a1')
    } finally {
      rmSync(workdir, { recursive: true, force: true })
    }
  })

  it('emits valid block framing, forwards multi-turn + system + attachments, filters host driverKinds, and cleans handoff dir', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'gemini-adapter-full-'))
    try {
      const pool = new GeminiAppPool(undefined, 60_000)
      pool.addAccount({ id: 'mac1', alias: 'Mac Only', driverKind: 'local-macos', now: 1000 })
      pool.addAccount({ id: 'rem1', alias: 'Remote Worker', driverKind: 'remote-worker', workerEndpoint: 'https://w.local', now: 1000 })

      const slot = new GeminiAppSlotCoordinator({ onSwitchAccount: async () => undefined })
      const drivers = new GeminiDriverRegistry()
      let seenPrompt = ''
      let seenProxyEndpoint: string | undefined
      const makeMockDriver = (kind: 'local-macos' | 'remote-worker'): GeminiDesktopDriver => ({
        kind,
        probeCapabilities: async () => ({
          platform: 'remote', driverKind: kind, taskMode: true, connectedFolders: true,
          backgroundDelivery: true, multiAccountMode: 'remote-worker', maxConcurrentTasks: 15, supportsDynamicProxy: false,
        }),
        ensureRunning: async () => undefined,
        getCurrentAccount: async () => null,
        switchAccount: async () => undefined,
        dispatchTask: async (req) => {
          seenPrompt = req.promptText
          seenProxyEndpoint = req.proxyEndpoint
          setTimeout(() => {
            writeFileSync(req.spec.resultFile, 'Full report answer', 'utf8')
            appendFileSync(req.spec.progressFile, JSON.stringify({ ts: 2, phase: 'completed' }) + '\n')
          }, 20)
          return { jobId: req.spec.jobId, startedAt: 1 }
        },
      })
      drivers.register('local-macos', () => makeMockDriver('local-macos'))
      drivers.register('remote-worker', () => makeMockDriver('remote-worker'))

      const adapter = new GeminiTaskAdapter({
        pool,
        slot,
        drivers,
        getConfig: () => ({ ...DEFAULT_GEMINI_APP_CONFIG, enabled: true }),
        resolveWorkdir: () => workdir,
        supportedDriverKinds: () => ['remote-worker'],
        createJobId: () => 'job-fixed-1',
      })

      const chunks: unknown[] = []
      for await (const ch of adapter.stream({
        model: 'gemini-4-hydrogen',
        system: 'Be exact.',
        messages: [
          { role: 'user', content: 'First question' },
          { role: 'assistant', content: 'First answer' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Inspect diagram' },
              { type: 'image', attachment: { path: '/tmp/shot.png', name: 'shot.png', mediaType: 'image/png' } },
            ],
          },
        ],
      } as never)) {
        chunks.push(ch)
      }

      assert.equal(pool.getActiveAccountId(), 'rem1', 'incompatible local-macos account skipped')
      assert.equal(seenProxyEndpoint, undefined)
      assert.ok(seenPrompt.includes('[System Instructions]\nBe exact.'))
      assert.ok(seenPrompt.includes('First question'))
      assert.ok(seenPrompt.includes('Inspect diagram'))
      assert.ok(seenPrompt.includes('/tmp/shot.png'))
      assert.deepEqual(
        chunks.map((c) => (c as { type: string }).type),
        ['block-start', 'text-delta', 'block-end', 'finish'],
      )
      assert.equal(existsSync(join(workdir, '.gemini-handoff', 'prompt-job-fixed-1.md')), false, 'handoff job files cleaned in finally')
    } finally {
      rmSync(workdir, { recursive: true, force: true })
    }
  })

  it('persists config.json across GeminiAppHostService restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-service-cfg-'))
    try {
      const svc1 = new GeminiAppHostService({ baseDir: dir, resolveWorkdir: () => dir })
      svc1.updateConfig({
        enabled: true,
        poolPolicy: 'least_recently_used',
        maxConcurrentPerAccount: 6,
        defaultCooldownMs: 45_000,
        taskIdleTimeoutMs: 120_000,
        dynamicProxyPort: 18080,
      })
      await svc1.dispose()

      const svc2 = new GeminiAppHostService({ baseDir: dir, resolveWorkdir: () => dir })
      try {
        const cfg = svc2.getConfig()
        assert.equal(cfg.enabled, true)
        assert.equal(cfg.poolPolicy, 'least_recently_used')
        assert.equal(cfg.maxConcurrentPerAccount, 6)
        assert.equal(cfg.defaultCooldownMs, 45_000)
        assert.equal(cfg.taskIdleTimeoutMs, 120_000)
        assert.equal(cfg.dynamicProxyPort, 18080)
      } finally {
        await svc2.dispose()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('auto-enables GeminiAppHostService on boot when pool.json has accounts and config.json is absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-service-migrate-'))
    try {
      writeFileSync(
        join(dir, 'pool.json'),
        JSON.stringify({
          version: 1,
          policy: 'manual_order',
          activeAccountId: 'gapp_1',
          accounts: [
            {
              id: 'gapp_1',
              alias: 'Existing',
              driverKind: 'local-macos',
              enabled: true,
              totalTasks: 0,
              successfulTasks: 0,
              failedTasks: 0,
              createdAt: 1000,
            },
          ],
        }),
        'utf8',
      )
      const svc = new GeminiAppHostService({ baseDir: dir, resolveWorkdir: () => dir })
      try {
        assert.equal(svc.getConfig().enabled, true)
        assert.equal(existsSync(join(dir, 'config.json')), true)
      } finally {
        await svc.dispose()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Gemini route ownership is exclusive: set-active claims it, clearActive hands it back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-bridge-owner-'))
    try {
      const svc = new GeminiAppHostService({ baseDir: dir, resolveWorkdir: () => dir })
      try {
        const kind = GeminiDriverRegistry.defaultDriverKindForPlatform(process.platform)
        const acc = svc.addAccount({ alias: 'Bridge', driverKind: kind })
        svc.updateConfig({ enabled: true })
        assert.equal(svc.canServeAgyModel({ model: 'gemini-4-hydrogen' }), false, 'channel on but not selected as current')
        assert.equal(svc.setActiveAccount(acc.id), true)
        assert.equal(svc.getConfig().active, true)
        assert.equal(svc.canServeAgyModel({ model: 'gemini-4-hydrogen' }), true)
        assert.equal(svc.canServeAgyModel({ model: 'gemini-4-neon' }), true)
        assert.equal(svc.canServeAgyModel({ model: 'gemini-4-carbon' }), true)
        svc.pool.setAccountProbeCache(acc.id, { availableModels: ['gemini-helium', 'gemini-4-neon'] })
        assert.equal(svc.canServeAgyModel({ model: 'gemini-4-carbon' }), false, 'locked model excluded per-account')
        assert.equal(svc.canServeAgyModel({ model: 'gemini-4-hydrogen', purpose: 'compaction' }), false)
        assert.equal(svc.canServeAgyModel({ model: 'gemini-4-argon' }), false, 'Argon is not a Gemini App model')
        svc.clearActive()
        assert.equal(svc.getConfig().active, false)
        assert.equal(svc.canServeAgyModel({ model: 'gemini-4-hydrogen' }), false)
        assert.equal(svc.setActiveAccount(acc.id), true)
        assert.equal(svc.getConfig().active, true)
        assert.ok(typeof svc.pool.snapshot().manualPinAt === 'number')
        svc.updateConfig({ enabled: false })
        assert.equal(svc.getConfig().active, false, 'disabling experimental channel clears route ownership')
        assert.equal(svc.pool.snapshot().manualPinAt, undefined, 'disabling experimental channel clears manual pin')
      } finally {
        await svc.dispose()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
