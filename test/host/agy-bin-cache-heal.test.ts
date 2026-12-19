import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostServices } from '../../src/host/services.ts'
import { AGY_EXE_NAME } from '../../src/runtime/agy/self-heal.ts'

test('host services bin() re-probes and self-heals when a previously cached executable disappears mid-session', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-live-heal-'))
  const binDir = join(root, 'bin')
  const saved = { ...process.env }
  try {
    process.env.HOME = root
    process.env.USERPROFILE = root
    process.env.LOCALAPPDATA = root
    process.env.APPDATA = root
    process.env.DSH_HOME = root
    process.env.DSH_STATE_DIR = root
    process.env.PATH = binDir

    const exe = join(binDir, AGY_EXE_NAME)
    const backup = join(binDir, AGY_EXE_NAME + '.1797516677852150400.old')
    const services = createHostServices({ get: () => undefined } as never, { agyBin: exe })

    // Create a runnable executable (`node --version` exits 0 with vX.Y.Z, which parseVersion accepts).
    rmSync(binDir, { recursive: true, force: true })
    mkdirSync(binDir, { recursive: true })
    if (process.platform === 'win32') {
      copyFileSync(process.execPath, exe)
    } else {
      writeFileSync(exe, '#!/bin/sh\necho 1.6.1\n')
      chmodSync(exe, 0o755)
    }
    assert.equal(services.bin(), exe)

    // Simulate agy's self-updater renaming the running binary to .old without swapping .new back.
    renameSync(exe, backup)
    assert.equal(existsSync(exe), false)

    // bin() must detect the missing cached path, heal from .old, and return the restored exe.
    assert.equal(services.bin(), exe)
    assert.equal(existsSync(exe), true)
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY')) throw err
    }
  }
})
