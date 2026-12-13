import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveVersionWithCache } from '../../src/host/version-cache.ts'

test('version cache hits skip the probe and binary changes invalidate it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-version-cache-'))
  const bin = join(dir, 'agy')
  const cacheFile = join(dir, 'version.json')
  writeFileSync(bin, 'binary-v1')
  let probes = 0
  const probe = async () => { probes++; return '1.5.27' }
  try {
    assert.equal(await resolveVersionWithCache({ bin, cacheFile, probe }), '1.5.27')
    assert.equal(probes, 1)
    assert.equal(await resolveVersionWithCache({ bin, cacheFile, probe }), '1.5.27')
    assert.equal(probes, 1, 'matching binary fingerprint must use the disk cache')

    const future = new Date(Date.now() + 5_000)
    utimesSync(bin, future, future)
    assert.equal(await resolveVersionWithCache({ bin, cacheFile, probe }), '1.5.27')
    assert.equal(probes, 2, 'changed binary mtime must re-probe')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('version cache ignores corrupt records and does not cache failed probes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-version-cache-'))
  const bin = join(dir, 'agy')
  const cacheFile = join(dir, 'version.json')
  writeFileSync(bin, 'binary')
  writeFileSync(cacheFile, '{not-json')
  try {
    let probes = 0
    assert.equal(await resolveVersionWithCache({ bin, cacheFile, probe: async () => { probes++; return null } }), null)
    assert.equal(probes, 1)
    assert.equal(await resolveVersionWithCache({ bin, cacheFile, probe: async () => { probes++; return null } }), null)
    assert.equal(probes, 2, 'failed probes must not poison the cache')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
