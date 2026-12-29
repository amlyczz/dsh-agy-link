import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { defaultConfig } from '../../src/common/types.ts'
import {
  inlineFiles,
  probeDirectoryCandidate,
  resolveDirectoryChain,
  resolveSpawnCwd,
} from '../../src/host/oneshot-files.ts'
import { runAgyOnce } from '../../src/host/oneshot.ts'
import { resolveSessionContext, resolveSessionWorkspace } from '../../src/host/commands/slash-context.ts'
import type { CommandContext, CommandDeps } from '../../src/host/commands/command-context.ts'

function createFakeAgyBinary(dir: string): string {
  const binPath = join(dir, 'fake-agy.mjs')
  const script = [
    `#!${process.execPath}`,
    'const chunks = []',
    'process.stdin.on("data", (c) => chunks.push(c))',
    'process.stdin.on("end", () => {',
    '  const pIdx = process.argv.indexOf("-p")',
    '  const argPrompt = pIdx >= 0 ? (process.argv[pIdx + 1] ?? "") : ""',
    '  const stdinPrompt = Buffer.concat(chunks).toString("utf8")',
    '  const payload = JSON.stringify({ cwd: process.cwd(), prompt: stdinPrompt || argPrompt })',
    '  process.stdout.write(JSON.stringify({ type: "result", ok: true, response: payload }) + "\\n")',
    '})',
    '',
  ].join('\n')
  writeFileSync(binPath, script, 'utf8')
  chmodSync(binPath, 0o755)
  return binPath
}

test('resolveSpawnCwd distinguishes absent from invalid and preserves trailing-space dirs', () => {
  const base = mkdtempSync(join(tmpdir(), 'agy-cwd-test-'))
  try {
    const trailingSpaceDir = join(base, 'shop ')
    const normalDir = join(base, 'normal')
    const regularFile = join(base, 'not-a-dir.txt')
    const missingDir = join(base, 'does-not-exist')
    mkdirSync(trailingSpaceDir)
    mkdirSync(normalDir)
    writeFileSync(regularFile, 'hello', 'utf8')

    // Absent inputs -> ok with undefined cwd
    assert.deepEqual(resolveSpawnCwd(undefined, ''), { ok: true, cwd: undefined })
    assert.deepEqual(resolveSpawnCwd('   ', '  '), { ok: true, cwd: undefined })

    // Exact trailing-space directory preserved (canonicalized); accidental extra space falls back on ENOENT
    assert.deepEqual(resolveSpawnCwd(trailingSpaceDir, normalDir), { ok: true, cwd: realpathSync(trailingSpaceDir) })
    assert.deepEqual(resolveSpawnCwd(`${normalDir} `, undefined), { ok: true, cwd: realpathSync(normalDir) })

    // Invalid explicit cwd MUST fail closed (never fall back to fallbackWorkspaceRoot or host cwd)
    const missingRes = resolveSpawnCwd(missingDir, normalDir)
    assert.equal(missingRes.ok, false)
    assert.match(missingRes.error, /does not exist/i)

    // Regular file as cwd MUST fail closed (statSync.isDirectory check)
    const fileRes = resolveSpawnCwd(regularFile, normalDir)
    assert.equal(fileRes.ok, false)
    assert.match(fileRes.error, /not a directory/i)

    // Invalid configured fallback when explicit cwd is absent MUST fail closed
    const badCfgRes = resolveSpawnCwd(undefined, missingDir)
    assert.equal(badCfgRes.ok, false)
    assert.match(badCfgRes.error, /Configured workspaceRoot/i)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('resolveSessionWorkspace falls through stale configured workspaceRoot to valid session cwd', () => {
  const base = mkdtempSync(join(tmpdir(), 'agy-ws-test-'))
  try {
    const staleDir = join(base, 'gone')
    const validSessionDir = join(base, 'project ')
    const regularFile = join(base, 'file.txt')
    mkdirSync(validSessionDir)
    writeFileSync(regularFile, 'x', 'utf8')

    const makeCtx = (cwd: string | undefined) =>
      ({
        invocation: {
          agent: {
            id: 'sess-1',
            session: { header: { cwd } },
          },
        },
      }) as unknown as CommandContext

    // Stale config (/gone) + valid trailing-space session cwd -> picks canonical valid session cwd
    const depsStaleCfg = {
      cfg: () => ({ workspaceRoot: staleDir }),
      sessions: () => undefined,
    } as unknown as CommandDeps
    assert.equal(resolveSessionWorkspace(depsStaleCfg, makeCtx(validSessionDir)), realpathSync(validSessionDir))

    // Both stale -> retains invalid candidate so downstream runner fails closed instead of using host cwd
    const bothStale = resolveSessionContext(depsStaleCfg, makeCtx(join(base, 'also-gone')))
    assert.equal(bothStale.workspaceRoot, staleDir)

    // Regular file configured as workspaceRoot -> does not silently fall through on non-ENOENT/ENOTDIR
    const depsFileCfg = {
      cfg: () => ({ workspaceRoot: regularFile }),
      sessions: () => undefined,
    } as unknown as CommandDeps
    assert.equal(probeDirectoryCandidate(regularFile).kind, 'not_dir')
    assert.equal(resolveSessionWorkspace(depsFileCfg, makeCtx(validSessionDir)), regularFile)

    // Both absent -> undefined from resolveSessionWorkspace, chain returns undefined
    const depsEmpty = {
      cfg: () => ({ workspaceRoot: '' }),
      sessions: () => undefined,
    } as unknown as CommandDeps
    assert.equal(resolveSessionWorkspace(depsEmpty, makeCtx(undefined)), undefined)
    assert.equal(resolveDirectoryChain(['', undefined]), undefined)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('runAgyOnce integration: actual spawn uses trailing-space cwd and fails closed on invalid explicit cwd', async () => {
  const base = mkdtempSync(join(tmpdir(), 'agy-spawn-cwd-'))
  try {
    const trailingSpaceDir = join(base, process.platform === 'win32' ? 'ws-normal' : 'ws trailing ')
    const outsideDir = join(base, 'outside')
    const regularFile = join(base, 'regular.txt')
    const missingDir = join(base, 'missing-dir')
    mkdirSync(trailingSpaceDir)
    mkdirSync(outsideDir)
    writeFileSync(regularFile, 'not a dir', 'utf8')
    writeFileSync(join(trailingSpaceDir, 'inside.txt'), 'safe content', 'utf8')
    writeFileSync(join(outsideDir, 'secret.txt'), 'outside secret', 'utf8')
    symlinkSync(outsideDir, join(trailingSpaceDir, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir')

    const fakeBin = createFakeAgyBinary(base)
    let spawnCount = 0
    const makeDeps = (workspaceRoot = '') => ({
      cfg: () => ({ ...defaultConfig(), workspaceRoot, permissionMode: 'skip' as const, timeoutMs: 10_000 }),
      bin: () => fakeBin,
    })

    // 1) Valid trailing-space cwd spawns inside exact directory and enforces symlink/readPaths confinement
    const okRes = await runAgyOnce(makeDeps(), {
      prompt: 'check',
      cwd: trailingSpaceDir,
      readPaths: ['inside.txt', 'escape-dir/secret.txt'],
      onAttemptStart: () => { spawnCount++ },
    })
    assert.equal(okRes.ok, true, okRes.error)
    assert.equal(spawnCount, 1)
    const parsed = JSON.parse(okRes.text) as { cwd: string; prompt: string }
    assert.equal(realpathSync(parsed.cwd), realpathSync(trailingSpaceDir))
    assert.match(parsed.prompt, /safe content/)
    assert.match(parsed.prompt, /outside workspace boundary/)
    assert.doesNotMatch(parsed.prompt, /outside secret/)

    // 2) Invalid explicit cwd fails closed BEFORE spawning and BEFORE inlineFiles (no host-cwd fallback)
    const prevSpawns = spawnCount
    const badRes = await runAgyOnce(makeDeps(), {
      prompt: 'danger',
      cwd: missingDir,
      readPaths: ['package.json'],
      onAttemptStart: () => { spawnCount++ },
    })
    assert.equal(badRes.ok, false)
    assert.match(badRes.error ?? '', /does not exist/i)
    assert.equal(spawnCount, prevSpawns, 'must never spawn when explicit cwd is missing')

    // 3) Regular-file cwd also fails closed without spawning
    const fileRes = await runAgyOnce(makeDeps(), {
      prompt: 'danger',
      cwd: regularFile,
      onAttemptStart: () => { spawnCount++ },
    })
    assert.equal(fileRes.ok, false)
    assert.match(fileRes.error ?? '', /not a directory/i)
    assert.equal(spawnCount, prevSpawns, 'must never spawn when explicit cwd is a regular file')

    // 4) Direct inlineFiles symlink escape test inside trailing-space cwd
    const inlined = await inlineFiles('base', ['inside.txt', 'escape-dir/secret.txt'], trailingSpaceDir)
    assert.match(inlined, /safe content/)
    assert.match(inlined, /outside workspace boundary/)
    assert.doesNotMatch(inlined, /outside secret/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('symlink + ".." cwd canonicalizes physically so inlineFiles matches spawned cwd confinement', { skip: process.platform === 'win32' ? 'Windows junction .. semantics differ; symlink escape is covered above' : false }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'agy-symlink-dotdot-'))
  try {
    // Physical layout:
    //   base/real-parent/deep/dir
    //   base/real-parent/real-inside.txt
    //   base/lexical-parent/sub/link -> base/real-parent/deep/dir
    //   base/lexical-parent/lexical-secret.txt
    // Lexical path.resolve(".../lexical-parent/sub/link/../..") collapses to ".../lexical-parent",
    // whereas OS chdir/realpath resolves to ".../real-parent".
    const realParent = join(base, 'real-parent')
    const deepDir = join(realParent, 'deep', 'dir')
    const lexicalParent = join(base, 'lexical-parent')
    const lexicalSub = join(lexicalParent, 'sub')
    const linkPath = join(lexicalSub, 'link')
    mkdirSync(deepDir, { recursive: true })
    mkdirSync(lexicalSub, { recursive: true })
    writeFileSync(join(realParent, 'real-inside.txt'), 'real workspace content', 'utf8')
    writeFileSync(join(lexicalParent, 'lexical-secret.txt'), 'lexical parent secret', 'utf8')
    symlinkSync(deepDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

    const symlinkDotDotCwd = `${linkPath}/../..`
    const canonicalRealParent = realpathSync(realParent)

    // 1) resolveSpawnCwd returns the physical canonical directory
    assert.deepEqual(resolveSpawnCwd(symlinkDotDotCwd, undefined), {
      ok: true,
      cwd: canonicalRealParent,
    })

    // 2) runAgyOnce spawns in canonicalRealParent and rejects files from lexicalParent
    const fakeBin = createFakeAgyBinary(base)
    const deps = {
      cfg: () => ({ ...defaultConfig(), workspaceRoot: '', permissionMode: 'skip' as const, timeoutMs: 10_000 }),
      bin: () => fakeBin,
    }
    const res = await runAgyOnce(deps, {
      prompt: 'check confinement',
      cwd: symlinkDotDotCwd,
      readPaths: ['real-inside.txt', 'lexical-secret.txt', join(lexicalParent, 'lexical-secret.txt')],
    })
    assert.equal(res.ok, true, res.error)
    const parsed = JSON.parse(res.text) as { cwd: string; prompt: string }
    assert.equal(realpathSync(parsed.cwd), canonicalRealParent)
    assert.match(parsed.prompt, /real workspace content/)
    assert.doesNotMatch(parsed.prompt, /lexical parent secret/)

    // 3) Direct inlineFiles() with raw symlink + ".." cwd also confines to physical realParent
    const direct = await inlineFiles(
      'direct',
      ['real-inside.txt', 'lexical-secret.txt', join(lexicalParent, 'lexical-secret.txt')],
      symlinkDotDotCwd,
    )
    assert.match(direct, /real workspace content/)
    assert.doesNotMatch(direct, /lexical parent secret/)
    assert.match(direct, /outside workspace boundary/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
