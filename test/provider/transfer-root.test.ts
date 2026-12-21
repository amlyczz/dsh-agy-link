import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { sandboxEnv } from '../helpers/sandbox-env.ts'
import {
  CONTEXT_FILE_TTL_MS, defaultContextTransferDir, sessionTransferDir, sweepContextTransfers,
  transferReceipt, writeContextTransferFile,
} from '../../src/provider/context-transfer-file.ts'

const home = realpathSync(mkdtempSync(join(tmpdir(), 'agy-link-root-')))
const restore = sandboxEnv(home)
const root = defaultContextTransferDir()
mkdirSync(join(home, 'agy-link'), { recursive: true })
test.after(() => {
  restore()
  rmSync(home, { force: true, recursive: true })
})
test.afterEach(() => rmSync(root, { force: true, recursive: true }))

function external(name: string) {
  const disk = join(home, name)
  mkdirSync(disk)
  symlinkSync(disk, root, 'junction')
  return realpathSync(disk)
}

test('configured disk links work, including renewal and receipt invalidation after moving the root', async () => {
  const disk = external('first')
  assert.equal(defaultContextTransferDir(), disk)
  const file = await writeContextTransferFile('s', 'payload')
  assert.ok(file?.startsWith(disk))
  assert.equal(readFileSync(file!, 'utf8'), 'payload')
  const previous = await transferReceipt('s')
  assert.ok(previous)
  utimesSync(file!, new Date(0), new Date(0))
  assert.equal(await writeContextTransferFile('s', 'payload'), file)
  assert.ok(statSync(file!).mtimeMs > 0)
  unlinkSync(root)
  external('second')
  assert.ok(await writeContextTransferFile('s', 'payload'))
  assert.notEqual(await transferReceipt('s'), previous)
})

test('missing target, cycle and non-directory fail without writing through the link', async () => {
  for (const target of [join(home, 'absent'), root]) {
    symlinkSync(target, root, 'junction')
    assert.equal(await writeContextTransferFile('s', 'payload'), null)
    assert.equal(await transferReceipt('s'), undefined)
    unlinkSync(root)
  }
  writeFileSync(root, 'untouched')
  assert.equal(await writeContextTransferFile('s', 'payload'), null)
  assert.equal(readFileSync(root, 'utf8'), 'untouched')
})

test('child links cannot redirect creation, renewal or pruning outside a mounted root', async () => {
  external('third')
  const outside = join(home, 'other')
  mkdirSync(outside)
  symlinkSync(outside, sessionTransferDir('linked'), 'junction')
  assert.equal(await writeContextTransferFile('linked', 'payload'), null)
  assert.equal(await transferReceipt('linked'), undefined)
  const path = await writeContextTransferFile('s', 'payload')
  assert.ok(path)
  const target = join(outside, 'target.md')
  writeFileSync(target, 'payload')
  utimesSync(target, new Date(0), new Date(0))
  const before = statSync(target).mtimeMs
  unlinkSync(path)
  let linkedAsSymlink = false
  try {
    symlinkSync(target, path)
    linkedAsSymlink = true
  } catch (err) {
    if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err
    // Unprivileged Windows without Developer Mode blocks file symlinks; hardlink exercises the same nlink !== 1 guard.
    linkSync(target, path)
  }
  assert.equal(await writeContextTransferFile('s', 'payload'), null)
  assert.equal(await sweepContextTransfers(Date.now()), 0)
  if (linkedAsSymlink) assert.equal(statSync(target).mtimeMs, before)
  assert.equal(readFileSync(target, 'utf8'), 'payload')
})

test('concurrent writes share the root sweep, ignore user files and throttle subsequent sweeps', async () => {
  const disk = external('fourth')
  const stale = (name: string) => {
    const file = join(disk, name)
    writeFileSync(file, 'old')
    const date = new Date(Date.now() - CONTEXT_FILE_TTL_MS - 10000)
    utimesSync(file, date, date)
    return file
  }
  const user = stale('notes.md')
  const archive = stale(createHash('sha256').update('old').digest('hex') + '.md')
  const paths = await Promise.all(Array.from({ length: 32 }, (_, i) => writeContextTransferFile('session' + (i % 8), 'payload')))
  assert.ok(paths.every(Boolean))
  assert.equal(new Set(paths).size, 8)
  assert.ok(!existsSync(archive) && existsSync(user))
  const next = stale('b'.repeat(64) + '.md')
  unlinkSync(root)
  symlinkSync(disk, root, 'junction')
  await writeContextTransferFile('other', 'other')
  assert.equal(await sweepContextTransfers(), 0)
  assert.ok(existsSync(next))
  assert.equal(await sweepContextTransfers(Date.now() + 3600000), 1)
  assert.ok(existsSync(user))
})
