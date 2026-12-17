import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Message } from '@deepseek-ai/dsh-llm'
import { defaultConfig } from '../../src/common/types.ts'
import { stageMedia } from '../../src/host/media.ts'
import {
  CONTEXT_FILE_TTL_MS, defaultContextTransferDir, sessionTransferDir, sweepContextTransfers, writeContextTransferFile,
} from '../../src/provider/context-transfer-file.ts'
import { stageHistoricalAttachments } from '../../src/provider/history-media.ts'
import { sandboxEnv } from '../helpers/sandbox-env.ts'

const home = mkdtempSync(join(tmpdir(), 'agy-transfer-'))
const restore = sandboxEnv(home)
test.after(() => {
  restore()
  rmSync(home, { recursive: true, force: true })
})

test('transfer paths are stable for steer, distinct across sessions, and never interpolate raw keys', async () => {
  const key = '../../another/session'
  const path = await writeContextTransferFile(key, 'shared text')
  const other = await writeContextTransferFile('another-session', 'shared text')
  assert.ok(path && other)
  assert.equal(dirname(path), join(home, 'agy-link', 'context-transfer', createHash('sha256').update(key).digest('hex').slice(0, 16)))
  assert.notEqual(dirname(path), dirname(other))
  assert.equal(await writeContextTransferFile(key, 'shared text'), path)
  assert.notEqual(await writeContextTransferFile(key, 'new text'), path)
  assert.equal(readFileSync(path, 'utf8'), 'shared text')
})

test('expiry prunes nested and legacy markdown and empty directories, but skips symlinks and unrelated files', async () => {
  const root = defaultContextTransferDir()
  const dir = sessionTransferDir('expired')
  const nested = join(dir, 'nested')
  const outside = join(home, 'outside')
  mkdirSync(nested, { recursive: true })
  mkdirSync(outside)
  const now = Date.now()
  const stale = new Date(now - CONTEXT_FILE_TTL_MS - 1000)
  for (const file of [join(nested, 'old.md'), join(root, 'legacy.md'), join(root, 'keep.txt'), join(outside, 'old.md')]) {
    writeFileSync(file, 'old')
    utimesSync(file, stale, stale)
  }
  const link = sessionTransferDir('link')
  symlinkSync(outside, link, 'junction')
  writeFileSync(join(root, 'fresh.md'), 'fresh')
  assert.equal(await sweepContextTransfers(now), 2)
  assert.ok(!existsSync(dir) && !existsSync(join(root, 'legacy.md')))
  assert.ok(existsSync(join(root, 'fresh.md')) && existsSync(join(root, 'keep.txt')))
  assert.ok(existsSync(join(outside, 'old.md')))
  assert.equal(await writeContextTransferFile('link', 'private'), null)
})

test('live and historical attachments name only the adapter reader, including when DSH protects the state directory', async () => {
  const dir = join(home, 'media')
  const pdf = { attachmentId: 'doc', mediaType: 'application/pdf', name: 'doc.pdf', data: Buffer.from('%PDF-1.4') }
  const live = await stageMedia({ dir, key: 'live', items: [pdf], maxItems: 1, maxImageBytes: 1024, maxFileBytes: 1024 })
  const message = { role: 'user', content: [{ type: 'pdf', ...pdf }] } as unknown as Message
  const history = await stageHistoricalAttachments({
    cfg: { ...defaultConfig(), mediaDir: dir }, sessionKey: 'history', messages: [message], alreadySentIds: [],
  })
  for (const pointer of [live.promptSuffix, history.attachmentsByMessage.get(message)?.[0] ?? '']) {
    assert.match(pointer, /doc\.pdf.*staged at .*AGY built-in read_file for this exact file only, never DSH MCP/)
  }
})
