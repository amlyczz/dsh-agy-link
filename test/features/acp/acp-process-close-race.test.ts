import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { once } from 'node:events'
import { AcpProcess } from '../../../src/features/acp/client.ts'

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

test('a request racing close() fails instead of respawning a child the old close event would strand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-close-race-'))
  const spawnLog = join(dir, 'spawns.txt')
  const script = join(dir, 'acp.mjs')
  writeFileSync(script, `#!${process.execPath}\nimport { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(spawnLog)}, 'x')\nsetInterval(() => {}, 1000)\n`, 'utf8')
  chmodSync(script, 0o755)
  const proc = new AcpProcess({ bin: script, cwd: dir, permissionMode: 'auto', preemptAutoUpdate: false, logDir: dir })
  try {
    const first = proc.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, 50).catch(() => undefined)
    const startDeadline = Date.now() + 10_000
    while (!(existsSync(spawnLog) && readFileSync(spawnLog, 'utf8').includes('x')) && Date.now() < startDeadline) {
      await wait(10)
    }
    assert.equal(existsSync(spawnLog), true, 'initial child should record its spawn before close()')
    assert.equal(proc.pid !== null, true)
    const exit = once(proc, 'exit')
    proc.close()
    const late = await proc.request('initialize', {}, 50).catch((err: Error) => err)
    assert.match(String(late), /not running/, 'late request after close must fail instead of respawning')
    await exit
    assert.equal(readFileSync(spawnLog, 'utf8').trim(), 'x', 'no second child may be spawned')
    assert.equal(proc.hasExited(), true)
    await first
  } finally {
    proc.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a spawn error emits exit only once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-exit-once-'))
  const proc = new AcpProcess({ bin: join(dir, 'missing-binary'), cwd: dir, permissionMode: 'auto', preemptAutoUpdate: false, logDir: dir })
  let exits = 0
  proc.on('exit', () => { exits++ })
  try {
    await proc.request('initialize', {}, 50).catch(() => undefined)
    await wait(50)
    assert.equal(exits, 1)
  } finally {
    proc.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
