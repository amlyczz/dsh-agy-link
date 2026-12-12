import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeResumeCwd } from '../../src/host/agy-acp-tier.ts'

test('normalizeResumeCwd strips only the extra slash before an absolute Windows drive path', () => {
  assert.equal(normalizeResumeCwd('/D:/a/b', 'win32'), 'D:/a/b')
  assert.equal(normalizeResumeCwd('/d:\\a\\b', 'win32'), 'd:\\a\\b')
  for (const cwd of ['D:/a', 'D:\\a', '\\\\server\\share', '/home/x', '/DD:/a', '/D:relative']) {
    assert.equal(normalizeResumeCwd(cwd, 'win32'), cwd)
  }
  assert.equal(normalizeResumeCwd('/D:/a/b', 'linux'), '/D:/a/b')
})
