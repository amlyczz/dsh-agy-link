// Tests for local macOS handoff auto-approval of Gemini.app's folder-permission card.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { GeminiAppAccount } from '../../src/common/gemini-app-types.ts'
import { buildHandoffJobSpec } from '../../src/domain/gemini-app/handoff-contract.ts'
import { observeTaskEvents } from '../../src/provider/gemini-app/handoff-stream.ts'
import type { GeminiDesktopDriver } from '../../src/runtime/gemini-app/driver.ts'
import { MacOsGeminiDriver } from '../../src/runtime/gemini-app/driver-macos.ts'

function makeAccount(): GeminiAppAccount {
  return {
    id: 'acc_1',
    alias: 'Main',
    driverKind: 'local-macos',
    enabled: true,
    createdAt: 1,
    totalTasks: 0,
    successfulTasks: 0,
    failedTasks: 0,
  }
}

function localDriver(overrides: Partial<GeminiDesktopDriver> = {}): GeminiDesktopDriver {
  return { kind: 'local-macos', ...overrides } as unknown as GeminiDesktopDriver
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('local macOS handoff auto-approves a pending permission card while watching progress', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-approve-'))
  try {
    const spec = buildHandoffJobSpec(dir, 'approve-1')
    let approvals = 0
    const driver = localDriver({
      approvePendingPrompt: async () => {
        approvals += 1
        return '允许'
      },
    })
    const messages: string[] = []
    let resultMarkdown: string | undefined
    const consumer = (async () => {
      for await (const evt of observeTaskEvents(spec, driver, makeAccount(), undefined, 5000)) {
        if (evt.kind === 'progress' && evt.progress?.message) messages.push(evt.progress.message)
        if (evt.kind === 'result') resultMarkdown = evt.resultMarkdown
      }
    })()

    await waitFor(() => approvals > 0, 4000)
    mkdirSync(spec.handoffDir, { recursive: true })
    writeFileSync(spec.resultFile, 'TASK_MODE_OK', 'utf8')
    writeFileSync(
      spec.progressFile,
      `${JSON.stringify({ ts: Date.now(), phase: 'running', message: 'started' })}\n${JSON.stringify({ ts: Date.now(), phase: 'completed' })}\n`,
      'utf8',
    )
    await consumer
    assert.ok(approvals >= 1, 'polls for a pending permission card while waiting for handoff files')
    assert.ok(messages.includes('已自动允许：允许'), 'surfaces the auto-approval as a progress message')
    assert.equal(resultMarkdown, 'TASK_MODE_OK')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('local macOS handoff still fails on the idle timeout when the permission card is never approved', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-idle-'))
  try {
    const spec = buildHandoffJobSpec(dir, 'idle-1')
    let approvals = 0
    const driver = localDriver({
      approvePendingPrompt: async () => {
        approvals += 1
        return null
      },
    })
    await assert.rejects(
      async () => {
        for await (const _evt of observeTaskEvents(spec, driver, makeAccount(), undefined, 400)) {
          // no events expected: no progress or result is written
        }
      },
      /timed out after 400ms of inactivity/,
    )
    assert.ok(approvals <= 2, 'approval polling never blocks the idle watchdog')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MacOsGeminiDriver.approvePendingPrompt parses the pressed label from the approval JXA', async () => {
  const calls: string[][] = []
  const driver = new MacOsGeminiDriver({
    platform: 'darwin',
    runCommand: async (_cmd, args) => {
      calls.push([...args])
      return { stdout: '{"pressed":true,"label":"tab_stop_允许"}', stderr: '', exitCode: 0 }
    },
  })
  assert.equal(await driver.approvePendingPrompt(), '允许')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]?.slice(0, 3), ['-l', 'JavaScript', '-e'])
  assert.ok(String(calls[0]?.[3]).includes('tab_stop_'))
})

test('MacOsGeminiDriver.approvePendingPrompt is a quiet no-op without a pressed button', async () => {
  const notPressed = new MacOsGeminiDriver({
    platform: 'darwin',
    runCommand: async () => ({ stdout: '{"pressed":false}', stderr: '', exitCode: 0 }),
  })
  assert.equal(await notPressed.approvePendingPrompt(), null)

  const exitsNonZero = new MacOsGeminiDriver({
    platform: 'darwin',
    runCommand: async () => ({ stdout: '', stderr: 'accessibility denied', exitCode: 1 }),
  })
  assert.equal(await exitsNonZero.approvePendingPrompt(), null)

  let invoked = false
  const otherPlatform = new MacOsGeminiDriver({
    platform: 'win32',
    runCommand: async () => {
      invoked = true
      return { stdout: '{"pressed":true,"label":"tab_stop_允许"}', stderr: '', exitCode: 0 }
    },
  })
  assert.equal(await otherPlatform.approvePendingPrompt(), null)
  assert.equal(invoked, false, 'never runs osascript on non-macOS hosts')
})
