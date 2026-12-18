import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  GeminiDriverRegistry,
  type GeminiDesktopDriver,
} from '../../../src/runtime/gemini-app/driver.ts'

function createStubDriver(kind: GeminiDesktopDriver['kind']): GeminiDesktopDriver {
  return {
    kind,
    async probeCapabilities() {
      return {
        platform: kind === 'local-macos' ? 'darwin' : kind === 'local-windows' ? 'win32' : 'remote',
        driverKind: kind,
        taskMode: kind !== 'local-windows',
        connectedFolders: kind !== 'local-windows',
        backgroundDelivery: true,
        multiAccountMode: kind === 'remote-worker' ? 'remote-worker' : 'ui-switch',
        maxConcurrentTasks: 15,
        supportsDynamicProxy: true,
      }
    },
    async ensureRunning() {
      return undefined
    },
    async getCurrentAccount() {
      return { email: 'user@example.com' }
    },
    async switchAccount() {
      return undefined
    },
    async dispatchTask(req) {
      return { jobId: req.spec.jobId, startedAt: Date.now() }
    },
  }
}

describe('gemini-app driver registry', () => {
  it('lazily constructs and caches drivers per kind', async () => {
    const registry = new GeminiDriverRegistry()
    let created = 0
    registry.register('local-macos', () => {
      created += 1
      return createStubDriver('local-macos')
    })

    assert.equal(registry.has('local-macos'), true)
    assert.equal(registry.has('local-windows'), false)
    assert.equal(created, 0)

    const d1 = registry.resolve('local-macos')
    const d2 = registry.resolve('local-macos')
    assert.equal(d1, d2)
    assert.equal(created, 1)

    const caps = await d1.probeCapabilities()
    assert.equal(caps.taskMode, true)
    assert.equal(caps.connectedFolders, true)
  })

  it('selects default driver kind cleanly across macOS, Windows, and Linux', () => {
    assert.equal(GeminiDriverRegistry.defaultDriverKindForPlatform('darwin'), 'local-macos')
    assert.equal(GeminiDriverRegistry.defaultDriverKindForPlatform('win32'), 'local-windows')
    assert.equal(GeminiDriverRegistry.defaultDriverKindForPlatform('linux'), 'remote-worker')
  })

  it('throws clear error when resolving an unregistered driver kind', () => {
    const registry = new GeminiDriverRegistry()
    assert.throws(() => registry.resolve('remote-worker'), /no Gemini desktop driver registered/)
  })
})
