// Issue #408: a 500ms negative cache hit must be bypassable when the WAL has
// flushed since the first read (DONE/final event arriving within the window).
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  __setAgyDbDirForTest,
  __setNodeSqliteQueryForTest,
  clearAgyDbCache,
  readFullToolArgs,
  readStepThoughts,
} from '../../src/host/agy-db.ts'

function encodeVarint(n: number): Buffer {
  const bytes: number[] = []
  let val = n
  while (val > 127) {
    bytes.push((val & 0x7f) | 0x80)
    val >>>= 7
  }
  bytes.push(val & 0x7f)
  return Buffer.from(bytes)
}

function buildStepPayload(toolName: string, args: Record<string, unknown>): Buffer {
  const argsBuf = Buffer.from(JSON.stringify(args), 'utf-8')
  const nameBuf = Buffer.from(toolName, 'utf-8')
  const callIdBuf = Buffer.from('call_test123', 'utf-8')
  const inner = Buffer.concat([
    Buffer.from([0x0a]), encodeVarint(callIdBuf.length), callIdBuf,
    Buffer.from([0x12]), encodeVarint(nameBuf.length), nameBuf,
    Buffer.from([0x1a]), encodeVarint(argsBuf.length), argsBuf,
  ])
  return Buffer.concat([Buffer.from([0x08, 0x01, 0x20, 0x02]), Buffer.from([0x2a]), encodeVarint(inner.length), inner])
}

function buildThoughtStepPayload(thoughts: string, text = 'answer'): Buffer {
  const thoughtBuf = Buffer.from(thoughts, 'utf-8')
  const textBuf = Buffer.from(text, 'utf-8')
  const inner = Buffer.concat([
    Buffer.from([0x0a]), encodeVarint(textBuf.length), textBuf,
    Buffer.from([0x1a]), encodeVarint(thoughtBuf.length), thoughtBuf,
    Buffer.from([0x42]), encodeVarint(textBuf.length), textBuf,
  ])
  return Buffer.concat([Buffer.from([0x08, 0x0f, 0x20, 0x03]), Buffer.from([0xa2, 0x01]), encodeVarint(inner.length), inner])
}

const root = await mkdtemp(join(tmpdir(), 'agy-db-force-refresh-'))
after(async () => {
  __setNodeSqliteQueryForTest(undefined)
  clearAgyDbCache()
  await rm(root, { recursive: true, force: true })
})

const convId = 'conv-force-refresh'
await writeFile(join(root, `${convId}.db`), Buffer.alloc(64, 1))
__setAgyDbDirForTest(root)

test('#408: forceRefresh bypasses the negative cache and picks up the flushed row', async () => {
  const toolRow = `5|5|${buildStepPayload('write_to_file', { CodeContent: 'x', TargetFile: '/tmp/x.ts' }).toString('hex')}`
  const thoughtRow = `6|15|${buildThoughtStepPayload('flushed thought').toString('hex')}`
  let flushed = false
  __setNodeSqliteQueryForTest(async (_db, sql) => {
    if (!flushed) return []
    return sql.includes('idx >= 6') ? [thoughtRow] : [toolRow, thoughtRow]
  })
  clearAgyDbCache()

  assert.equal(await readFullToolArgs(convId, 5), null, 'first read misses while the WAL has not flushed')
  assert.equal(await readStepThoughts(convId, 6), null)
  assert.equal(await readFullToolArgs(convId, 5), null, 'negative cache still suppresses the plain read')
  assert.equal(await readStepThoughts(convId, 6), null)

  flushed = true
  const tool = await readFullToolArgs(convId, 5, undefined, true)
  assert.equal(tool?.name, 'write_to_file')
  assert.equal((tool as { args: { TargetFile?: string } }).args.TargetFile, '/tmp/x.ts')
  const thought = await readStepThoughts(convId, 6, undefined, true)
  assert.equal(thought, 'flushed thought')
})

test('#408: forceRefresh still returns an already-cached positive hit', async () => {
  let calls = 0
  __setNodeSqliteQueryForTest(async () => {
    calls++
    return [`10|5|${buildStepPayload('read_file', { Path: '/tmp/a' }).toString('hex')}`]
  })
  clearAgyDbCache()
  const first = await readFullToolArgs(convId, 10)
  assert.equal(first?.name, 'read_file')
  const callsAfterFirst = calls
  const second = await readFullToolArgs(convId, 10, undefined, true)
  assert.equal(second?.name, 'read_file')
  assert.equal(calls, callsAfterFirst, 'a positive cache hit must not spawn another query')
})
