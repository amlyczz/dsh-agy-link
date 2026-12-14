import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { startMcpBridge } from '../../src/host/mcp-bridge.ts'
import { extractBridgeContentBlocks } from '../../src/host/mcp-ptc.ts'

const BRIDGE_SCRIPT = resolve('src/host/bridge.mjs')

test('issue #362: attachment reads are bounded and rejected buffers are not retained', async () => {
  let reads = 0
  const content = Array.from({ length: 40 }, (_, i) => ({
    type: 'image',
    attachment: { attachmentId: 'huge-' + i, mediaType: 'image/png' },
  }))
  const blocks = await extractBridgeContentBlocks({ content }, async () => {
    reads++
    return { byteLength: 21 * 1024 * 1024 } as unknown as Uint8Array
  })
  assert.equal(blocks, undefined)
  assert.ok(reads <= 16, `attachment reads must stay bounded, got ${reads}`)
})

test('issue #362: known-oversized refs are skipped before invoking the reader', async () => {
  let reads = 0
  const blocks = await extractBridgeContentBlocks({ content: [{
    type: 'image',
    attachment: { attachmentId: 'known-huge', mediaType: 'image/png', bytes: 21 * 1024 * 1024 },
  }] }, async () => { reads++; return new Uint8Array([1]) })
  assert.equal(blocks, undefined)
  assert.equal(reads, 0)
})

test('issue #362: /call returns image bytes for DSH 0.3 read_image attachment blocks', async () => {
  const ref = { attachmentId: 'read-image-1', mediaType: 'image/jpeg', bytes: 3, width: 1, height: 1 }
  const bridge = await startMcpBridge({
    bridgeScript: BRIDGE_SCRIPT,
    tools: () => ({
      schemas: () => [{ name: 'read_image', description: 'Read an image', parameters: { type: 'object', properties: {} } }],
      execute: async () => ({ content: [
        { type: 'text', text: '<path>/tmp/a.jpg</path>\n<type>image</type>' },
        { type: 'image', attachment: ref },
      ] }),
    }),
    allowlist: () => '',
    readImage: async received => {
      assert.deepEqual(received, ref)
      return new Uint8Array([1, 2, 3])
    },
  })
  try {
    const res = await fetch(bridge.url + '/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridge.token },
      body: JSON.stringify({ dshName: 'read_image', arguments: { file_path: '/tmp/a.jpg' } }),
    })
    assert.equal(res.status, 200)
    const body = await res.json() as { ok: boolean; content?: Array<{ type: string; data?: string; mimeType?: string }> }
    assert.equal(body.ok, true)
    assert.deepEqual(body.content?.find(block => block.type === 'image'), { type: 'image', data: 'AQID', mimeType: 'image/jpeg' })
  } finally {
    await bridge.close()
  }
})
