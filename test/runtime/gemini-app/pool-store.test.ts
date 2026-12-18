import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GeminiAppPool } from '../../../src/domain/gemini-app/pool.ts'
import { GeminiAppPoolStore } from '../../../src/runtime/gemini-app/pool-store.ts'

describe('gemini-app pool store', () => {
  it('persists atomically and recovers from backup when pool.json is corrupted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-pool-store-'))
    try {
      const store = new GeminiAppPoolStore(dir)
      const pool = new GeminiAppPool()
      pool.addAccount({ id: 'a1', alias: 'Primary', driverKind: 'local-macos', now: 1000 })
      store.save(pool.snapshot())

      const loaded = store.load()
      assert.equal(loaded.recoveredFromBackup, false)
      assert.equal(loaded.data.accounts.length, 1)
      assert.equal(loaded.data.accounts[0]?.id, 'a1')

      // Corrupt primary file; store should transparently recover from .bak
      writeFileSync(store.filePath, '{corrupted json', 'utf8')
      const recovered = store.load()
      assert.equal(recovered.recoveredFromBackup, true)
      assert.equal(recovered.data.accounts[0]?.id, 'a1')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
