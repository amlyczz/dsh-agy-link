// The three repository gates are code too, and they guard things a reviewer
// cannot see in a diff (a layer direction that quietly comes back, a function
// that grows past its ceiling, one more swallowed error). These tests run each
// gate against the real tree and against a throwaway tree in which every rule
// is broken on purpose, so "the gate passes" never hides "the gate is broken".
//
// The ratchet invariants are the load-bearing part and are exercised end to
// end on the throwaway tree: ceilings only go DOWN, `--ratchet` never raises
// one and never adds an entry for something new, and `--init` works exactly
// once.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { REPO_ROOT } from '../helpers/paths.ts'
import { removeTempDir } from '../helpers/temp.ts'

const ARCH = join(REPO_ROOT, 'scripts/check-architecture.mjs')
const BUDGETS = join(REPO_ROOT, 'scripts/check-budgets.mjs')
const HYGIENE = join(REPO_ROOT, 'scripts/check-hygiene.mjs')

type Gates = { status: number; stdout: string; stderr: string }

function run(script: string, args: readonly string[] = []): Gates {
  const res = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
  return { status: res.status ?? -1, stdout: res.stdout, stderr: res.stderr }
}

/** `n` newline-terminated lines — the gates count the final empty line, so this measures n + 1. */
const lines = (n: number): string => `${Array.from({ length: n }, () => '// filler').join('\n')}\n`

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-gates-'))
  t.after(() => removeTempDir(dir))
  return dir
}

const put = (root: string, rel: string, content: string): string => {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

const budgetsAllowlist = (root: string) => join(root, 'scripts/budgets-allowlist.json')
const functionCeilings = (root: string): Record<string, number> =>
  (JSON.parse(readFileSync(budgetsAllowlist(root), 'utf8')) as { functions: Record<string, number> }).functions

// ------------------------------------------------------------------ real tree ---

test('the real tree passes all three gates', () => {
  const arch = run(ARCH)
  assert.equal(arch.status, 0, arch.stderr)
  assert.match(arch.stdout, /architecture ok: \d+ modules, 0 cycles, 0 hard violations/)
  assert.match(arch.stdout, /layer ratchet \(actual\/ceiling\)/)

  const budgets = run(BUDGETS)
  assert.equal(budgets.status, 0, budgets.stderr)
  assert.match(budgets.stdout, /budgets ok: .*all within ceiling/)

  const hygiene = run(HYGIENE)
  assert.equal(hygiene.status, 0, hygiene.stderr)
  assert.match(hygiene.stdout, /hygiene ok: .*all within ceiling/)
})

// --------------------------------------------------------------- architecture ---

test('architecture gate: a provider file importing host is refused, runtime import or `import type` alike', (t) => {
  const root = scratch(t)
  put(root, 'src/host/a.ts', 'export const a = 1\n')
  put(root, 'src/provider/b.ts', "import { a } from '../host/a.ts'\nexport const b = a\n")
  const runtime = run(ARCH, ['--root', root])
  assert.equal(runtime.status, 1)
  assert.match(runtime.stderr, /src\/provider -> src\/host runtime: 1 > ceiling 0/)

  put(root, 'src/provider/b.ts', "import type { a } from '../host/a.ts'\nexport type B = typeof a\n")
  const typeOnly = run(ARCH, ['--root', root])
  assert.equal(typeOnly.status, 1)
  assert.match(typeOnly.stderr, /src\/provider -> src\/host typeOnly: 1 > ceiling 0/)

  // A declared ceiling admits exactly that many edges and no more.
  put(root, 'scripts/arch-ratchet.json', JSON.stringify({ edges: { 'src/provider -> src/host': { runtime: 0, typeOnly: 1 } } }))
  assert.equal(run(ARCH, ['--root', root]).status, 0)
  put(root, 'src/provider/c.ts', "import type { a } from '../host/a.ts'\nexport type C = typeof a\n")
  const over = run(ARCH, ['--root', root])
  assert.equal(over.status, 1)
  assert.match(over.stderr, /typeOnly: 2 > ceiling 1/)
})

// -------------------------------------------------------------------- budgets ---

test('budgets gate: an oversized file, function, class method, grab-bag name and test file are each refused', (t) => {
  const root = scratch(t)
  put(root, 'src/big.ts', lines(600))
  put(root, 'src/fn.ts', `export function run(): void {\n${lines(121)}}\n`)
  put(root, 'src/cls.ts', `export class Thing {\n  do(): void {\n${lines(121)}  }\n}\n`)
  put(root, 'src/x/helpers.ts', 'export const x = 1\n')
  put(root, 'test/huge.test.ts', lines(600))
  const res = run(BUDGETS, ['--root', root])
  assert.equal(res.status, 1)
  assert.match(res.stderr, /src\/big\.ts: 601 lines > 600/)
  assert.match(res.stderr, /function src\/fn\.ts:run is 123 lines > 120 and has no ceiling/)
  assert.match(res.stderr, /function src\/cls\.ts:Thing\.do is 123 lines > 120 and has no ceiling/)
  assert.match(res.stderr, /src\/x\/helpers\.ts: grab-bag file name/)
  assert.match(res.stderr, /test\/huge\.test\.ts: 601 lines > 600 \(split by behaviour/)
})

test('budgets ratchet: --init works once, ceilings only go down, and nothing new is ever blessed', (t) => {
  const root = scratch(t)
  const fnFile = put(root, 'src/fn.ts', `export function run(): void {\n${lines(130)}}\n`)
  put(root, 'scripts/budgets-allowlist.json', '{ "files": {} }')
  assert.equal(run(BUDGETS, ['--root', root, '--init']).status, 1, '--init must not overwrite an existing allowlist')
  rmSync(budgetsAllowlist(root))
  const init = run(BUDGETS, ['--root', root, '--init'])
  assert.equal(init.status, 0, init.stderr)
  assert.equal(run(BUDGETS, ['--root', root]).status, 0, 'what --init recorded now passes')
  assert.equal(functionCeilings(root)['src/fn.ts:run'], 132)

  // Shrink it: the ratchet follows downward and locks the gain.
  writeFileSync(fnFile, `export function run(): void {\n${lines(120)}}\n`)
  const lowered = run(BUDGETS, ['--root', root, '--ratchet'])
  assert.equal(lowered.status, 0, lowered.stderr)
  assert.match(lowered.stdout, /lowered functions\[src\/fn\.ts:run\] 132 -> 122/)
  assert.equal(functionCeilings(root)['src/fn.ts:run'], 122)

  // Grow it back within the ORIGINAL ceiling: still a violation, because the gain was locked.
  writeFileSync(fnFile, `export function run(): void {\n${lines(125)}}\n`)
  const grew = run(BUDGETS, ['--root', root])
  assert.equal(grew.status, 1)
  assert.match(grew.stderr, /function src\/fn\.ts:run grew to 127 lines > ceiling 122 \(may only shrink\)/)
  const noRaise = run(BUDGETS, ['--root', root, '--ratchet'])
  assert.equal(noRaise.status, 0)
  assert.equal(functionCeilings(root)['src/fn.ts:run'], 122, '--ratchet must leave the ceiling where it was instead of raising it')

  // Something new and oversized can never be blessed by the tooling.
  put(root, 'src/other.ts', `export function fresh(): void {\n${lines(130)}}\n`)
  const refused = run(BUDGETS, ['--root', root, '--ratchet'])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /REFUSED to add functions\[src\/other\.ts:fresh\] = 132/)
  assert.equal('src/other.ts:fresh' in functionCeilings(root), false)

  // Clean it up and the stale entry is dropped rather than left to rot.
  put(root, 'src/fn.ts', 'export function run(): void {}\n')
  const dropped = run(BUDGETS, ['--root', root, '--ratchet'])
  assert.equal(dropped.status, 1, 'the still-oversized `fresh` keeps the ratchet red')
  assert.match(dropped.stdout, /dropped functions\[src\/fn\.ts:run\]/)
  put(root, 'src/other.ts', 'export function fresh(): void {}\n')
  assert.equal(run(BUDGETS, ['--root', root, '--ratchet']).status, 0)
  assert.deepEqual(functionCeilings(root), {})
})

// ------------------------------------------------------------------- hygiene ---

test('hygiene gate: a swallowed error (with or without a comment) and a direct test homedir() are refused', (t) => {
  const root = scratch(t)
  put(root, 'src/a.ts', 'export function f(): void {\n  try { g() } catch {}\n  try { g() } catch { /* best effort */ }\n}\nfunction g(): void {}\n')
  put(root, 'test/t.test.ts', "import { homedir } from 'node:os'\nexport const home = homedir()\n")
  const res = run(HYGIENE, ['--root', root])
  assert.equal(res.status, 1)
  assert.match(res.stderr, /src\/a\.ts: 2 swallowed error\(s\).*a new file starts at 0/)
  assert.match(res.stderr, /test\/t\.test\.ts: 1 direct os\.homedir\(\) call\(s\)/)
})

test('hygiene ratchet: --init works once, a file may only clean up, and a new file starts at zero', (t) => {
  const root = scratch(t)
  const src = put(root, 'src/a.ts', 'export function f(): void {\n  try { g() } catch {}\n}\nfunction g(): void {}\n')
  assert.equal(run(HYGIENE, ['--root', root, '--init']).status, 0)
  assert.equal(run(HYGIENE, ['--root', root]).status, 0)
  assert.equal(run(HYGIENE, ['--root', root, '--init']).status, 1, '--init must not overwrite an existing allowlist')

  // One more swallowed error in a file that already has one: refused.
  writeFileSync(src, 'export function f(): void {\n  try { g() } catch {}\n  try { g() } catch {}\n}\nfunction g(): void {}\n')
  const grew = run(HYGIENE, ['--root', root])
  assert.equal(grew.status, 1)
  assert.match(grew.stderr, /src\/a\.ts: 2 swallowed error\(s\).*> ceiling 1 \(may only go down\)/)

  // A different file has no ceiling, so a single swallowed error is already over.
  put(root, 'src/b.ts', 'export function h(): void {\n  try { g() } catch {}\n}\nfunction g(): void {}\n')
  assert.match(run(HYGIENE, ['--root', root]).stderr, /src\/b\.ts: 1 swallowed error\(s\).*a new file starts at 0/)

  // Cleaning a file drops its ceiling instead of leaving room to regress.
  writeFileSync(src, 'export function f(): void {\n  try { g() } catch { console.error(g) }\n}\nfunction g(): void {}\n')
  put(root, 'src/b.ts', 'export function h(): void {}\n')
  const cleaned = run(HYGIENE, ['--root', root, '--ratchet'])
  assert.equal(cleaned.status, 0, cleaned.stderr)
  assert.match(cleaned.stdout, /dropped silentCatch\[src\/a\.ts\]/)
  assert.equal(run(HYGIENE, ['--root', root]).status, 0)
})
