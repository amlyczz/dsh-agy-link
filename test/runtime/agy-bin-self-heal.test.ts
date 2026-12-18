// Self-heal for an interrupted agy self-update: a missing canonical executable
// must be restored only from a backup that proves it runs; the staged `.new`
// is never trusted, and a stale one is quarantined so a later updater retry
// cannot promote it blindly.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGY_EXE_NAME,
  agyInstallDirsFor,
  healAgyBinAfterFailedUpdate,
  listAgySelfUpdateBackups,
  resolveAgyBinOrHeal,
  STAGED_UPDATE_SETTLE_MS,
  verifyAgyExecutable,
} from '../../src/runtime/agy/self-heal.ts'
import { defaultConfig, type PluginConfig } from '../../src/common/types.ts'

const IS_WIN_TEST = process.platform === 'win32'

function cfgWith(over: Partial<PluginConfig> = {}): PluginConfig {
  return { ...defaultConfig(), ...over }
}

function withTempDir(prefix: string, run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('AGY_EXE_NAME follows the platform convention', () => {
  assert.equal(AGY_EXE_NAME, IS_WIN_TEST ? 'agy.exe' : 'agy')
})

test('listAgySelfUpdateBackups matches <exe>.<ticks>.old only and sorts newest ticks first', () => {
  withTempDir('agy-heal-list-', (dir) => {
    const older = join(dir, AGY_EXE_NAME + '.1700000000000000000.old')
    const newer = join(dir, AGY_EXE_NAME + '.1797516677852150400.old')
    writeFileSync(older, 'older')
    writeFileSync(newer, 'newer')
    writeFileSync(join(dir, AGY_EXE_NAME + '.old'), 'no ticks')
    writeFileSync(join(dir, AGY_EXE_NAME), 'live')
    writeFileSync(join(dir, '.new'), 'staged')
    writeFileSync(join(dir, 'something-else.old'), 'unrelated')
    assert.deepEqual(listAgySelfUpdateBackups(dir), [newer, older])
  })
  assert.deepEqual(listAgySelfUpdateBackups(join(tmpdir(), 'agy-heal-missing-' + String(process.pid))), [])
})

test('agyInstallDirsFor derives unique install dirs from the canonical executable candidates', () => {
  withTempDir('agy-heal-dirs-', (dir) => {
    const dirs = agyInstallDirsFor(cfgWith({ agyBin: join(dir, AGY_EXE_NAME) }))
    assert.equal(dirs[0], dir)
    const keys = dirs.map((d) => (IS_WIN_TEST ? d.toLowerCase() : d))
    assert.equal(new Set(keys).size, dirs.length, 'directories are deduplicated')
  })
})

test('heal restores the newest backup that passes --version, skipping a broken newer one', () => {
  withTempDir('agy-heal-restore-', (dir) => {
    const broken = join(dir, AGY_EXE_NAME + '.100.old')
    const good = join(dir, AGY_EXE_NAME + '.50.old')
    writeFileSync(broken, 'broken-newer')
    writeFileSync(good, 'good-older')
    writeFileSync(join(dir, '.new'), 'corrupt-staged')
    const now = Date.now()
    const stale = new Date(now - STAGED_UPDATE_SETTLE_MS - 60_000)
    utimesSync(join(dir, '.new'), stale, stale)

    const seen: string[] = []
    const result = healAgyBinAfterFailedUpdate(cfgWith(), {
      dirs: [dir],
      now: () => now,
      verify: (path) => {
        seen.push(path)
        return readFileSync(path, 'utf8') === 'good-older' ? '1.5.31' : null
      },
    })

    const target = join(dir, AGY_EXE_NAME)
    assert.equal(result.bin, target)
    assert.equal(result.from, good)
    assert.equal(result.version, '1.5.31')
    assert.deepEqual(result.rejected, [broken])
    assert.equal(readFileSync(target, 'utf8'), 'good-older')
    assert.ok(existsSync(good), 'the backup stays on disk')
    assert.ok(existsSync(broken), 'a rejected backup is left untouched')
    assert.ok(!existsSync(join(dir, '.new')), 'stale staged update moved away')
    assert.ok(result.quarantined !== null && existsSync(result.quarantined))
    assert.equal(readFileSync(result.quarantined, 'utf8'), 'corrupt-staged')
    assert.equal(seen.length, 2, 'both candidates were proven before installing')
    assert.ok(seen.every((p) => !p.endsWith('.old')), 'the verifier runs the scratch copy, not the backup name')
    if (IS_WIN_TEST) assert.ok(seen.every((p) => p.endsWith('.exe')), 'Windows scratch copy carries .exe')
    assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.agy-heal-')), [], 'no scratch file left behind')
  })
})

test('heal leaves a fresh .new alone (may still be downloading)', () => {
  withTempDir('agy-heal-fresh-', (dir) => {
    writeFileSync(join(dir, AGY_EXE_NAME + '.100.old'), 'good')
    writeFileSync(join(dir, '.new'), 'still-downloading')
    const now = Date.now()
    utimesSync(join(dir, '.new'), new Date(now - 1000), new Date(now - 1000))
    const result = healAgyBinAfterFailedUpdate(cfgWith(), {
      dirs: [dir],
      now: () => now,
      verify: () => '1.6.0',
    })
    assert.equal(result.bin, join(dir, AGY_EXE_NAME))
    assert.equal(result.version, '1.6.0')
    assert.equal(result.quarantined, null)
    assert.ok(existsSync(join(dir, '.new')))
  })
})

test('heal reports failure when no backup passes --version and leaves no executable behind', () => {
  withTempDir('agy-heal-none-', (dir) => {
    const broken = join(dir, AGY_EXE_NAME + '.100.old')
    writeFileSync(broken, 'broken')
    const result = healAgyBinAfterFailedUpdate(cfgWith(), { dirs: [dir], verify: () => null })
    assert.equal(result.bin, null)
    assert.equal(result.version, null)
    assert.deepEqual(result.rejected, [broken])
    assert.ok(!existsSync(join(dir, AGY_EXE_NAME)))
    assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.agy-heal-')), [])
  })
})

test('heal never overwrites an existing executable or verifies anything for it', () => {
  withTempDir('agy-heal-existing-', (dir) => {
    writeFileSync(join(dir, AGY_EXE_NAME), 'already-installed')
    writeFileSync(join(dir, AGY_EXE_NAME + '.100.old'), 'backup')
    let called = false
    const result = healAgyBinAfterFailedUpdate(cfgWith(), {
      dirs: [dir],
      verify: () => {
        called = true
        return '9.9.9'
      },
    })
    assert.equal(result.bin, null)
    assert.equal(called, false)
    assert.equal(readFileSync(join(dir, AGY_EXE_NAME), 'utf8'), 'already-installed')
  })
})

test('resolveAgyBinOrHeal short-circuits when a binary already resolves', () => {
  let called = false
  const found = resolveAgyBinOrHeal(cfgWith({ agyBin: process.execPath }), {
    dirs: [],
    verify: () => {
      called = true
      return null
    },
  })
  assert.equal(found, process.execPath)
  assert.equal(called, false)
})

test('verifyAgyExecutable accepts a real runnable program that prints a version', () => {
  // node --version answers with vX.Y.Z and exits 0: the same shape agy --version has.
  assert.equal(verifyAgyExecutable(process.execPath), process.versions.node)
})

test('verifyAgyExecutable rejects a file that is not a runnable build', () => {
  withTempDir('agy-heal-bogus-', (dir) => {
    const bogus = join(dir, IS_WIN_TEST ? 'bogus.exe' : 'bogus')
    writeFileSync(bogus, 'this is not an executable')
    assert.equal(verifyAgyExecutable(bogus), null)
    assert.equal(verifyAgyExecutable(join(dir, IS_WIN_TEST ? 'missing.exe' : 'missing')), null)
  })
})

test('resolveAgyBinOrHeal heals from a verified backup even when a .cmd shim shadows it', () => {
  withTempDir('agy-heal-shim-', (dir) => {
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA }
    try {
      process.env.HOME = dir
      process.env.USERPROFILE = dir
      process.env.PATH = dir
      process.env.LOCALAPPDATA = dir
      process.env.APPDATA = dir
      const shim = join(dir, 'agy.cmd')
      const backup = join(dir, AGY_EXE_NAME + '.100.old')
      writeFileSync(shim, '@echo off\r\n')
      writeFileSync(backup, 'good-exe')
      const found = resolveAgyBinOrHeal(cfgWith({ agyBin: shim }), {
        dirs: [dir],
        verify: (path) => (readFileSync(path, 'utf8') === 'good-exe' ? '1.6.1' : null),
      })
      assert.equal(found, join(dir, AGY_EXE_NAME))
      assert.ok(existsSync(join(dir, AGY_EXE_NAME)))
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})
