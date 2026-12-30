#!/usr/bin/env node
// Size ratchet. Oversized things may only shrink: every legacy offender carries
// its current ceiling in scripts/budgets-allowlist.json, and anything new must
// fit the normal budget.
//
//   files      src/**/*.{ts,mjs}                        <= 600 lines
//   functions  named top-level functions AND class      <= 120 lines
//              methods, everywhere under src/
//   names      grab-bag file names (helpers / shared / misc / extra-ops /
//              utils): the existing four are grandfathered, new ones are
//              refused — "where does the overflow go" is not a module boundary
//   testFiles  test/**/*.test.ts                         <= 600 lines
//
// Ceilings only ever go DOWN:
//   node scripts/check-budgets.mjs --ratchet
// rewrites the allowlist to today's values. It refuses to raise an entry, never
// ADDS a file / function / test entry (a new oversized thing must be refactored,
// not blessed) and drops entries whose subject is gone or now within budget.
//
// `--init` seeds the allowlist ONCE, and only while the file does not exist.
//
// Usage: node scripts/check-budgets.mjs [--root <dir>] [--ratchet | --init]
import ts from 'typescript'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const FILE_BUDGET = 600
const FN_BUDGET = 120
const TEST_FILE_BUDGET = 600
const GRAB_BAG_NAME_RE = /(?:^|[-./])(?:helpers?|misc|extra-ops|utils)\.ts$|[-/]shared\.ts$/
const COMMENT = 'Ceilings for things that are over budget today. They only ever go DOWN: run `node scripts/check-budgets.mjs --ratchet` after shrinking something to lock the gain. Never raise a number and never add an entry by hand — split the file/function/test instead.'

function walk(dir, out) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

const linesOf = (text) => text.split('\n').length
const sort = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)))

/** Named top-level functions and class methods over `FN_BUDGET`, as `[key, lines]`. */
function oversizedFunctions(file, text, rel) {
  const out = []
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const span = (node) => {
    const start = sf.getLineAndCharacterOfPosition(node.getStart()).line
    return sf.getLineAndCharacterOfPosition(node.getEnd()).line - start + 1
  }
  sf.forEachChild((n) => {
    if (ts.isFunctionDeclaration(n) && n.name) {
      const size = span(n)
      if (size > FN_BUDGET) out.push([`${rel(file)}:${n.name.text}`, size])
    }
    if (ts.isClassDeclaration(n) && n.name) {
      for (const m of n.members) {
        if (!ts.isMethodDeclaration(m) || !m.name) continue
        const size = span(m)
        if (size > FN_BUDGET) out.push([`${rel(file)}:${n.name.text}.${m.name.getText(sf)}`, size])
      }
    }
  })
  return out
}

export function runBudgetsCheck(argv = []) {
  const rootIdx = argv.indexOf('--root')
  const root = rootIdx >= 0 && argv[rootIdx + 1] ? path.resolve(argv[rootIdx + 1]) : process.cwd()
  const ratchet = argv.includes('--ratchet')
  const init = argv.includes('--init')
  const rel = (p) => path.relative(root, p).replaceAll(path.sep, '/')
  const ALLOWLIST = path.join(root, 'scripts/budgets-allowlist.json')
  const writeAllowlist = (out) => {
    fs.mkdirSync(path.dirname(ALLOWLIST), { recursive: true })
    fs.writeFileSync(ALLOWLIST, JSON.stringify(out, null, 2) + '\n')
  }

  const srcFiles = walk(path.join(root, 'src'), []).filter((f) => f.endsWith('.ts') || f.endsWith('.mjs'))
  const testFiles = walk(path.join(root, 'test'), []).filter((f) => f.endsWith('.test.ts'))
  const allow = fs.existsSync(ALLOWLIST) ? JSON.parse(fs.readFileSync(ALLOWLIST, 'utf8')) : {}
  const ceil = {
    files: allow.files ?? {},
    functions: allow.functions ?? {},
    names: allow.names ?? [],
    testFiles: allow.testFiles ?? {},
  }

  const measured = { files: [], functions: [], names: [], testFiles: [] }
  for (const file of srcFiles) {
    const r = rel(file)
    const text = fs.readFileSync(file, 'utf8')
    const lines = linesOf(text)
    if (lines > FILE_BUDGET) measured.files.push([r, lines])
    if (file.endsWith('.ts')) measured.functions.push(...oversizedFunctions(file, text, rel))
    if (GRAB_BAG_NAME_RE.test(r)) measured.names.push(r)
  }
  for (const file of testFiles) {
    const lines = linesOf(fs.readFileSync(file, 'utf8'))
    if (lines > TEST_FILE_BUDGET) measured.testFiles.push([rel(file), lines])
  }

  if (init) {
    if (fs.existsSync(ALLOWLIST)) {
      return { status: 1, stdout: '', stderr: `refusing to --init: ${rel(ALLOWLIST)} already exists — use --ratchet\n` }
    }
    const out = {
      _comment: COMMENT,
      files: sort(Object.fromEntries(measured.files)),
      functions: sort(Object.fromEntries(measured.functions)),
      names: [...measured.names].sort(),
      testFiles: sort(Object.fromEntries(measured.testFiles)),
    }
    writeAllowlist(out)
    return {
      status: 0,
      stdout: `initialised ${rel(ALLOWLIST)}: ${Object.keys(out.files).length} file, ${Object.keys(out.functions).length} function, ${Object.keys(out.testFiles).length} test-file ceilings, ${out.names.length} grab-bag names\n`,
      stderr: '',
    }
  }

  if (ratchet) {
    const next = { files: { ...ceil.files }, functions: { ...ceil.functions }, names: [...ceil.names], testFiles: { ...ceil.testFiles } }
    const refused = []
    const lowered = []
    const dropped = []
    const apply = (bucket, current) => {
      const seen = new Set(current.map(([key]) => key))
      for (const [key, size] of current) {
        const existing = next[bucket][key]
        if (existing === undefined) {
          refused.push(`${bucket}[${key}] = ${size}`)
          continue
        }
        if (size < existing) { next[bucket][key] = size; lowered.push(`${bucket}[${key}] ${existing} -> ${size}`) }
      }
      for (const key of Object.keys(next[bucket])) {
        if (!seen.has(key)) { delete next[bucket][key]; dropped.push(`${bucket}[${key}]`) }
      }
    }
    apply('files', measured.files)
    apply('functions', measured.functions)
    apply('testFiles', measured.testFiles)
    for (const name of next.names) if (!measured.names.includes(name)) dropped.push(`names[${name}]`)
    next.names = next.names.filter((name) => measured.names.includes(name))
    writeAllowlist({ _comment: COMMENT, files: sort(next.files), functions: sort(next.functions), names: [...next.names].sort(), testFiles: sort(next.testFiles) })
    const outLines = [...lowered.map((l) => 'lowered ' + l), ...dropped.map((d) => 'dropped ' + d), `ratchet updated: ${Object.keys(next.functions).length} function, ${Object.keys(next.files).length} file, ${Object.keys(next.testFiles).length} test-file ceilings`]
    const errLines = refused.map((r) => `REFUSED to add ${r} — it is new and over budget; split it instead of blessing it`)
    return {
      status: refused.length ? 1 : 0,
      stdout: outLines.join('\n') + '\n',
      stderr: errLines.length ? errLines.join('\n') + '\n' : '',
    }
  }

  const problems = []
  const slack = []
  const within = (bucket, [key, size], label) => {
    const ceiling = ceil[bucket][key]
    if (ceiling === undefined) problems.push(`${label} ${key} is ${size} lines > ${FN_BUDGET} and has no ceiling — split it (ceilings are never added by hand)`)
    else if (size > ceiling) problems.push(`${label} ${key} grew to ${size} lines > ceiling ${ceiling} (may only shrink)`)
    else if (size < ceiling) slack.push(`${bucket}[${key}] ${ceiling} -> ${size}`)
  }
  for (const [key, size] of measured.files) {
    const ceiling = ceil.files[key]
    if (ceiling === undefined) problems.push(`${key}: ${size} lines > ${FILE_BUDGET}`)
    else if (size > ceiling) problems.push(`${key}: ${size} lines > ratchet ceiling ${ceiling}`)
    else if (size < ceiling) slack.push(`files[${key}] ${ceiling} -> ${size}`)
  }
  for (const entry of measured.functions) within('functions', entry, 'function')
  for (const key of measured.names) if (!ceil.names.includes(key)) problems.push(`${key}: grab-bag file name (helpers/shared/misc/extra-ops/utils) — name the module after its responsibility`)
  for (const [key, size] of measured.testFiles) {
    const ceiling = ceil.testFiles[key]
    if (ceiling === undefined) problems.push(`${key}: ${size} lines > ${TEST_FILE_BUDGET} (split by behaviour, see .spec/testing.md)`)
    else if (size > ceiling) problems.push(`${key}: ${size} lines > ratchet ceiling ${ceiling}`)
    else if (size < ceiling) slack.push(`testFiles[${key}] ${ceiling} -> ${size}`)
  }

  if (problems.length) {
    return { status: 1, stdout: '', stderr: ['Budget violations:', ...problems.map((p) => '  ' + p)].join('\n') + '\n' }
  }
  const outLines = [
    `budgets ok: ${srcFiles.length} src files, ${measured.files.length} oversized (${Object.keys(ceil.files).length} ceilings) · functions ${measured.functions.length} oversized, all within ceiling · grab-bag names ${measured.names.length}, all grandfathered · ${testFiles.length} test files, ${measured.testFiles.length} oversized within ceiling`,
  ]
  if (slack.length) {
    outLines.push('ratchet has slack — run `node scripts/check-budgets.mjs --ratchet` to lock the gain:')
    for (const s of slack) outLines.push('  ' + s)
  }
  return { status: 0, stdout: outLines.join('\n') + '\n', stderr: '' }
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const res = runBudgetsCheck(process.argv.slice(2))
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  process.exit(res.status)
}
