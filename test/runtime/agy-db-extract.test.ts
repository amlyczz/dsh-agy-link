import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'

// A node:test timeout cannot interrupt synchronous parser loops. Keep all
// malformed inputs in one killable subprocess so this regression cannot wedge
// the suite without paying four separate Node startup costs.
function extractBounded(payloads: Buffer[]): Promise<Array<string | null>> {
  const moduleUrl = new URL('../../src/runtime/agy/db/extract.ts', import.meta.url).href
  const script = `
    import { readFileSync } from 'node:fs';
    import { extractStepThoughts } from ${JSON.stringify(moduleUrl)};
    const inputs = JSON.parse(readFileSync(0, 'utf8'));
    console.log(JSON.stringify(inputs.map(hex => extractStepThoughts(Buffer.from(hex, 'hex')))));
  `
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--experimental-transform-types', '--input-type=module', '-e', script,
    ], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      reject(new Error('extractBounded timed out after 20000ms'))
    }, 20_000)
    timer.unref?.()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => { stdout += d })
    child.stderr.on('data', (d: string) => { stderr += d })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (status !== 0) {
        reject(new Error(`extractBounded exited ${status}: ${stderr}`))
        return
      }
      resolve(JSON.parse(stdout) as Array<string | null>)
    })
    child.stdin.end(JSON.stringify(payloads.map((payload) => payload.toString('hex'))))
  })
}

function wrap(tag: number[], bytes: Buffer): Buffer {
  assert.ok(bytes.length < 128)
  return Buffer.concat([Buffer.from([...tag, bytes.length]), bytes])
}

const overflowLength = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x08]) // 2 ** 31
const badField = Buffer.concat([Buffer.from([0x0a]), overflowLength])
const nestedBad = Buffer.concat([badField, Buffer.alloc(4)])
const wrappedThought = wrap([0xa2, 0x01], wrap([0x1a], Buffer.from('real')))
const siblingThought = wrap([0xa2, 0x01], wrap([0x1a], Buffer.from('Inspect the parser.')))

const groups = {
  overflowing: [
    badField,
    wrap([0xa2, 0x01], Buffer.concat([Buffer.from([0x1a]), overflowLength])),
    wrap([0x0a], nestedBad),
    wrap([0x0a], wrap([0x0a], nestedBad)),
  ],
  sixByte: [Buffer.concat([Buffer.from([0x0a, 0x81, 0x80, 0x80, 0x80, 0x80, 0x01]), wrappedThought])],
  sibling: [Buffer.concat([wrap([0x0a], nestedBad), siblingThought])],
  truncated: [
    Buffer.from([0x80]),
    Buffer.from([0x0a, 0x80]),
    Buffer.from([0x0a, 0x05, 0x01]),
    wrap([0xa2, 0x01], Buffer.from([0x1a, 0x80])),
    Buffer.from([0x0a, ...Array<number>(12).fill(0xff)]),
  ],
}
const allPayloads = [...groups.overflowing, ...groups.sixByte, ...groups.sibling, ...groups.truncated]
let cachedBatch: Promise<Array<string | null>> | undefined
const runBatch = () => (cachedBatch ??= extractBounded(allPayloads))
const sliceOf = async (key: keyof typeof groups): Promise<Array<string | null>> => {
  const results = await runBatch()
  let offset = 0
  for (const k of ['overflowing', 'sixByte', 'sibling', 'truncated'] as const) {
    const len = groups[k].length
    if (k === key) return results.slice(offset, offset + len)
    offset += len
  }
  throw new Error('unknown group: ' + key)
}

describe('agy-db extract bounds', () => {
  test('thought extraction rejects overflowing lengths at every protobuf nesting level', async () => {
    assert.deepEqual(await sliceOf('overflowing'), groups.overflowing.map(() => null))
  })

  test('six-byte lengths cannot wrap into small valid slices', async () => {
    assert.equal(wrappedThought.length, 9)
    assert.deepEqual(await sliceOf('sixByte'), [null])
  })

  test('malformed nested bytes do not prevent extracting later sibling thoughts', async () => {
    assert.deepEqual(await sliceOf('sibling'), ['Inspect the parser.'])
  })

  test('truncated tags and lengths are rejected without blocking', async () => {
    assert.deepEqual(await sliceOf('truncated'), groups.truncated.map(() => null))
  })
})
