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
import { fileURLToPath } from 'node:url'

const COMMENT = 'Per-file ceilings for swallowed errors (silentCatch) and direct os.homedir() calls in tests (testHomedir). They only ever go DOWN: after cleaning a file run `node scripts/check-hygiene.mjs --ratchet` to lock the gain. Never raise a number and never add an entry by hand — a new file starts at 0.'
const LABEL = {
  silentCatch: (n) => `${n} swallowed error(s) (\`catch\` with no statement)`,
  testHomedir: (n) => `${n} direct os.homedir() call(s)`,
}

function walk(dir, out) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

const sort = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)))

/** `[path, count]` for every file under `dir` where `countOf(sourceFile)` is > 0. */
function countPerFile(root, rel, dir, extension, rawFilter, countOf) {
  const out = []
  for (const file of walk(path.join(root, dir), []).filter((f) => f.endsWith(extension))) {
    const text = fs.readFileSync(file, 'utf8')
    if (!rawFilter.test(text)) continue
    const n = countOf(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true))
    if (n > 0) out.push([rel(file), n])
  }
  return out.sort(([a], [b]) => a.localeCompare(b))
}

export function runHygieneCheck(argv = []) {
  const rootIdx = argv.indexOf('--root')
  const root = rootIdx >= 0 && argv[rootIdx + 1] ? path.resolve(argv[rootIdx + 1]) : process.cwd()
  const ratchet = argv.includes('--ratchet')
  const init = argv.includes('--init')
  const rel = (p) => path.relative(root, p).replaceAll(path.sep, '/')
  const ALLOWLIST = path.join(root, 'scripts/hygiene-allowlist.json')
  const writeAllowlist = (out) => {
    fs.mkdirSync(path.dirname(ALLOWLIST), { recursive: true })
    fs.writeFileSync(ALLOWLIST, JSON.stringify(out, null, 2) + '\n')
  }

  const silentCatch = countPerFile(root, rel, 'src', '.ts', /\bcatch\b/, (sf) => {
    let n = 0
    const visit = (node) => {
      if (ts.isCatchClause(node) && node.block.statements.length === 0) n++
      ts.forEachChild(node, visit)
    }
    visit(sf)
    return n
  })
  const testHomedir = countPerFile(root, rel, 'test', '.ts', /\bhomedir\b/, (sf) => {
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

  if (init) {
    if (fs.existsSync(ALLOWLIST)) {
      return { status: 1, stdout: '', stderr: `refusing to --init: ${rel(ALLOWLIST)} already exists — use --ratchet\n` }
    }
    writeAllowlist({
      _comment: COMMENT,
      silentCatch: sort(Object.fromEntries(measured.silentCatch)),
      testHomedir: sort(Object.fromEntries(measured.testHomedir)),
    })
    return {
      status: 0,
      stdout: `initialised ${rel(ALLOWLIST)}: ${measured.silentCatch.length} silent-catch and ${measured.testHomedir.length} test-homedir ceilings\n`,
      stderr: '',
    }
  }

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
    const outLines = [...lowered.map((l) => 'lowered ' + l), ...dropped.map((d) => 'dropped ' + d)]
    const errLines = refused.map((r) => `REFUSED to add ${r} — this file had no ceiling; clean it instead of blessing it`)
    if (refused.length) {
      return { status: 1, stdout: outLines.length ? outLines.join('\n') + '\n' : '', stderr: errLines.join('\n') + '\n' }
    }
    outLines.push('ratchet updated')
    return { status: 0, stdout: outLines.join('\n') + '\n', stderr: '' }
  }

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
    return { status: 1, stdout: '', stderr: ['Hygiene violations:', ...problems.map((p) => '  ' + p)].join('\n') + '\n' }
  }
  const total = (bucket) => measured[bucket].reduce((sum, [, n]) => sum + n, 0)
  const outLines = [
    `hygiene ok: swallowed errors ${total('silentCatch')} across ${silentCatch.length} files, all within ceiling · direct test homedir() ${total('testHomedir')} across ${testHomedir.length} files, all within ceiling`,
  ]
  if (slack.length) {
    outLines.push('ratchet has slack — run `node scripts/check-hygiene.mjs --ratchet` to lock the gain:')
    for (const s of slack) outLines.push('  ' + s)
  }
  return { status: 0, stdout: outLines.join('\n') + '\n', stderr: '' }
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const res = runHygieneCheck(process.argv.slice(2))
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  process.exit(res.status)
}
