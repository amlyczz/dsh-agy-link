// `fileURLToPath('file:////tmp/a.png')` yields `//tmp/a.png` on every platform.
// macOS folds that to `/tmp/a.png` in resolve(); POSIX leaves a leading `//` to
// the implementation and Linux KEEPS it, so existsSync() went false and agy's
// four-slash URL stopped resolving on the Linux CI (v0.6.124 was the first
// release whose coverage gate ran there). The canonical form is one slash.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { collapseLeadingSlashes, resolveLocalMediaPath } from '../../src/host/media-route.ts'

test('collapseLeadingSlashes folds a POSIX-implementation-defined double slash, and only that', () => {
  assert.equal(collapseLeadingSlashes('//tmp/a.png'), '/tmp/a.png')
  assert.equal(collapseLeadingSlashes('///tmp/a.png'), '/tmp/a.png')
  assert.equal(collapseLeadingSlashes('/tmp//a.png'), '/tmp//a.png', 'interior slashes are not mine to touch')
  assert.equal(collapseLeadingSlashes('relative//x'), 'relative//x')
  assert.equal(collapseLeadingSlashes(''), '')
  // A bare run of slashes is a root reference with a different meaning; it is
  // not a doubled path and must come back untouched.
  assert.equal(collapseLeadingSlashes('/'), '/')
  assert.equal(collapseLeadingSlashes('//'), '//')
  assert.equal(collapseLeadingSlashes('///'), '///')
  // A UNC path on Windows is `\\\\host\\share` (backslashes) and must survive.
  assert.equal(collapseLeadingSlashes('\\\\host\\share\\a.png'), '\\\\host\\share\\a.png')
})

test('a four-slash file URL resolves to the same file as the three-slash form on every platform', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-media-dslash-'))
  try {
    const file = join(dir, 'a.png')
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const posix = file.replace(/\\/g, '/')
    const three = resolveLocalMediaPath('file://' + posix)
    const four = resolveLocalMediaPath('file:///' + posix)
    const five = resolveLocalMediaPath('file:////' + posix)
    assert.ok(three !== null, 'the RFC 8089 form resolves')
    assert.equal(four, three, 'the legacy four-slash form resolves to the same file')
    assert.equal(five, three, 'and so does a redundant extra slash')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})
