#!/usr/bin/env node
// Hygiene ratchet: two habits that never stand out in a diff review but decide
// whether the next incident can be diagnosed at all.
//
//   silentCatch  a `catch` block with no statement swallows the error
//                (engineering rule 5: 禁止吞错 — "no unbounded retries and no
//                swallowed errors"). Counted per source file. A comment inside
//                the block still counts: the error is swallowed either way; the
//                comment only tells the next reader why.
//   testHomedir  a test that calls os.homedir() directly is reaching for the
//                developer's REAL home instead of its sandbox (.spec/testing.md
//                rule 4: route HOME through helpers/sandbox-env.ts). Counted
//                per test file.
//
// Both live in scripts/hygiene-allowlist.json and only ever go DOWN:
//   node scripts/check-hygiene.mjs --ratchet
// lowers each ceiling to today's value, refuses to raise one, never adds an
// entry for a file that had none (a new file starts at 0), and drops entries
// whose file is gone or is now clean.
//
// `--init` seeds the allowlist ONCE, and only while the file does not exist.
//
// Usage: node scripts/check-hygiene.mjs [--root <dir>] [--ratchet | --init]
import ts from 'typescript'
import fs from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
const rootIdx = argv.indexOf('--root')
const root = rootIdx >= 0 && argv[rootIdx + 1] ? path.resolve(argv[rootIdx + 1]) : process.cwd()
const ratchet = argv.includes('--ratchet')
const init = argv.includes('--init')
const rel = (p) => path.relative(root, p).replaceAll(path.sep, '/')
const ALLOWLIST = path.join(root, 'scripts/hygiene-allowlist.json')
const COMMENT = 'Per-file ceilings for swallowed errors (silentCatch) and direct os.homedir() calls in tests (testHomedir). They only ever go DOWN: after cleaning a file run `node scripts/check-hygiene.mjs --ratchet` to lock the gain. Never raise a number and never add an entry by hand — a new file starts at 0.'

function walk(dir, out) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

/** `[path, count]` for every file under `dir` where `countOf(sourceFile)` is > 0. */
function countPerFile(dir, extension, countOf) {
  const out = []
  for (const file of walk(path.join(root, dir), []).filter((f) => f.endsWith(extension))) {
    const n = countOf(ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true))
    if (n > 0) out.push([rel(file), n])
  }
  return out.sort(([a], [b]) => a.localeCompare(b))
}

const silentCatch = countPerFile('src', '.ts', (sf) => {
  let n = 0
  const visit = (node) => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) n++
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return n
})
const testHomedir = countPerFile('test', '.ts', (sf) => {
  let n = 0
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'homedir') n++
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return n
})

const allow = fs.existsSync(ALLOWLIST) ? JSON.parse(fs.readFileSync(ALLOWLIST, 'utf8')) : {}
const ceil = { silentCatch: allow.silentCatch ?? {}, testHomedir: allow.testHomedir ?? {} }
const measured = { silentCatch, testHomedir }
const LABEL = {
  silentCatch: (n) => `${n} swallowed error(s) (\`catch\` with no statement)`,
  testHomedir: (n) => `${n} direct os.homedir() call(s)`,
}

const sort = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)))
const writeAllowlist = (out) => {
  fs.mkdirSync(path.dirname(ALLOWLIST), { recursive: true })
  fs.writeFileSync(ALLOWLIST, JSON.stringify(out, null, 2) + '\n')
}

// ---- init: seed the allowlist once, only while it does not exist ---------------------
if (init) {
  if (fs.existsSync(ALLOWLIST)) {
    console.error(`refusing to --init: ${rel(ALLOWLIST)} already exists — use --ratchet`)
    process.exit(1)
  }
  writeAllowlist({
    _comment: COMMENT,
    silentCatch: sort(Object.fromEntries(measured.silentCatch)),
    testHomedir: sort(Object.fromEntries(measured.testHomedir)),
  })
  console.log(`initialised ${rel(ALLOWLIST)}: ${measured.silentCatch.length} silent-catch and ${measured.testHomedir.length} test-homedir ceilings`)
  process.exit(0)
}

// ---- ratchet ---------------------------------------------------------------------------
if (ratchet) {
  const next = { silentCatch: { ...ceil.silentCatch }, testHomedir: { ...ceil.testHomedir } }
  const refused = []
  const lowered = []
  const dropped = []
  for (const bucket of ['silentCatch', 'testHomedir']) {
    const seen = new Set(measured[bucket].map(([key]) => key))
    for (const [key, size] of measured[bucket]) {
      const existing = next[bucket][key]
      if (existing === undefined) refused.push(`${bucket}[${key}] = ${size}`)
      else if (size < existing) { next[bucket][key] = size; lowered.push(`${bucket}[${key}] ${existing} -> ${size}`) }
    }
    for (const key of Object.keys(next[bucket])) {
      if (!seen.has(key)) { delete next[bucket][key]; dropped.push(`${bucket}[${key}]`) }
    }
  }
  writeAllowlist({ _comment: COMMENT, silentCatch: sort(next.silentCatch), testHomedir: sort(next.testHomedir) })
  for (const l of lowered) console.log('lowered ' + l)
  for (const d of dropped) console.log('dropped ' + d)
  for (const r of refused) console.error(`REFUSED to add ${r} — this file had no ceiling; clean it instead of blessing it`)
  if (refused.length) process.exit(1)
  console.log('ratchet updated')
  process.exit(0)
}

// ---- check -------------------------------------------------------------------------------
const problems = []
const slack = []
for (const bucket of ['silentCatch', 'testHomedir']) {
  for (const [key, size] of measured[bucket]) {
    const ceiling = ceil[bucket][key]
    if (ceiling === undefined) problems.push(`${key}: ${LABEL[bucket](size)} — a new file starts at 0 (${bucket})`)
    else if (size > ceiling) problems.push(`${key}: ${LABEL[bucket](size)} > ceiling ${ceiling} (may only go down)`)
    else if (size < ceiling) slack.push(`${bucket}[${key}] ${ceiling} -> ${size}`)
  }
}
if (problems.length) {
  console.error('Hygiene violations:')
  for (const p of problems) console.error('  ' + p)
  process.exit(1)
}
const total = (bucket) => measured[bucket].reduce((sum, [, n]) => sum + n, 0)
console.log(`hygiene ok: swallowed errors ${total('silentCatch')} across ${silentCatch.length} files, all within ceiling · direct test homedir() ${total('testHomedir')} across ${testHomedir.length} files, all within ceiling`)
if (slack.length) {
  console.log('ratchet has slack — run `node scripts/check-hygiene.mjs --ratchet` to lock the gain:')
  for (const s of slack) console.log('  ' + s)
}
