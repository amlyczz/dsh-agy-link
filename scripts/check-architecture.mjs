#!/usr/bin/env node
// Dependency-direction guard. Zero runtime deps: uses the TypeScript compiler
// API that is already a devDependency.
//
// Rules (the target modular-monolith layering):
//   common   -> nothing but common + node builtins
//   domain   -> common
//   runtime  -> common, domain
//   provider -> common, domain, runtime
//   features -> common, domain, runtime, provider
//   host     -> common, domain, runtime, provider, features, transport
//   transport-> common, domain, runtime, provider, features
//   client   -> common ONLY (never host/provider/transport/index)
//   index    -> everything (composition root)
//
// Two classes of rule:
//
//   HARD (below) — the boundaries that must never regress. Any hit fails.
//
//   RATCHETED (scripts/arch-ratchet.json) — target directions the code base
//   violates today. `provider -> host`, `features -> host` and
//   `provider -> features` predate the target layering; moving ~100 imports in
//   one sweep would be a conflict-heavy change with no behaviour value, so the
//   counts are frozen at today's level and may only go DOWN. Raising a ceiling
//   is not an escape hatch: fix the direction instead, or (for a pure type
//   reference) turn the import into `import type`, which is tracked separately
//   because it is compile-time coupling only.
//
// Usage: node scripts/check-architecture.mjs [--root <dir>]
import ts from 'typescript'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** [from prefix, to prefix, rule name] — target directions, enforced by ratchet. */
const RATCHET_RULES = [
  ['src/provider', 'src/host', 'provider may not import host'],
  ['src/features', 'src/host', 'features may not import host'],
  ['src/provider', 'src/features', 'provider may not import features'],
]

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (p.endsWith('.ts') || p.endsWith('.mjs')) out.push(p)
  }
}

function resolveImport(from, spec) {
  if (!spec.startsWith('.')) return null
  const base = path.resolve(path.dirname(from), spec)
  for (const cand of [base, base + '.ts', base + '.mjs', path.join(base, 'index.ts')]) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand
  }
  return null
}

/** True when an import/export declaration erases at runtime (`import type`, or only `type` specifiers). */
function isTypeOnlyDependency(n) {
  if (ts.isExportDeclaration(n)) return n.isTypeOnly
  if (!ts.isImportDeclaration(n) || !n.importClause) return false
  const c = n.importClause
  if (c.isTypeOnly) return true
  if (c.name) return false
  const nb = c.namedBindings
  if (!nb || !ts.isNamedImports(nb) || nb.elements.length === 0) return false
  return nb.elements.every((e) => e.isTypeOnly)
}

export function runArchitectureCheck(argv = []) {
  const rootIdx = argv.indexOf('--root')
  const root = rootIdx >= 0 && argv[rootIdx + 1] ? path.resolve(argv[rootIdx + 1]) : process.cwd()
  const srcRoot = path.join(root, 'src')
  const files = []
  walk(srcRoot, files)

  const graph = new Map()
  const rel = (p) => path.relative(root, p).replaceAll(path.sep, '/')
  const edgeCounts = new Map(RATCHET_RULES.map(([f, t]) => [`${f} -> ${t}`, { runtime: 0, typeOnly: 0 }]))

  for (const file of files) {
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    const deps = []
    sf.forEachChild((n) => {
      if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
        const to = resolveImport(file, n.moduleSpecifier.text)
        if (!to) return
        deps.push(to)
        const f = rel(file)
        const t = rel(to)
        for (const [fromPrefix, toPrefix] of RATCHET_RULES) {
          if (f.startsWith(fromPrefix + '/') && t.startsWith(toPrefix + '/')) {
            edgeCounts.get(`${fromPrefix} -> ${toPrefix}`)[isTypeOnlyDependency(n) ? 'typeOnly' : 'runtime']++
          }
        }
      }
    })
    graph.set(file, deps)
  }

  const violations = []
  for (const [from, deps] of graph) {
    const f = rel(from)
    for (const to of deps) {
      const t = rel(to)
      if (f.startsWith('src/client/') && (t.startsWith('src/host/') || t.startsWith('src/provider/') || t.startsWith('src/transport/') || t.startsWith('src/cli/') || t === 'src/index.ts')) {
        violations.push(`${f} -> ${t} (client may only import common/*)`)
      }
      if (f.startsWith('src/common/') && (t.startsWith('src/host/') || t.startsWith('src/client/') || t.startsWith('src/provider/') || t.startsWith('src/transport/') || t.startsWith('src/cli/') || t === 'src/index.ts')) {
        violations.push(`${f} -> ${t} (common must stay a leaf)`)
      }
      if (f.startsWith('src/domain/') && !t.startsWith('src/common/') && !t.startsWith('src/domain/')) {
        violations.push(`${f} -> ${t} (domain may only import common/*)`)
      }
      if (f.startsWith('src/runtime/') && !t.startsWith('src/common/') && !t.startsWith('src/domain/') && !t.startsWith('src/runtime/')) {
        violations.push(`${f} -> ${t} (runtime may only import common/* and domain/*)`)
      }
      if (f.startsWith('src/host/') && t === 'src/index.ts') {
        violations.push(`${f} -> ${t} (host must not import the composition root)`)
      }
    }
  }

  // cycle detection
  const WHITE = 0, GRAY = 1, BLACK = 2
  const color = new Map()
  const stack = []
  const cycles = []
  function dfs(node) {
    color.set(node, GRAY); stack.push(node)
    for (const next of graph.get(node) ?? []) {
      const c = color.get(next) ?? WHITE
      if (c === GRAY) cycles.push([...stack.slice(stack.indexOf(next)), next].map(rel).join(' -> '))
      else if (c === WHITE) dfs(next)
    }
    stack.pop(); color.set(node, BLACK)
  }
  for (const node of graph.keys()) if ((color.get(node) ?? WHITE) === WHITE) dfs(node)

  // ratcheted target directions: may only go down
  const ratchetFile = path.join(root, 'scripts/arch-ratchet.json')
  const ratchet = fs.existsSync(ratchetFile)
    ? JSON.parse(fs.readFileSync(ratchetFile, 'utf8')).edges ?? {}
    : {}
  const ratchetProblems = []
  const ratchetSummary = []
  const canLower = []
  for (const [key, actual] of edgeCounts) {
    const ceiling = ratchet[key]
    const limit = { runtime: ceiling?.runtime ?? 0, typeOnly: ceiling?.typeOnly ?? 0 }
    for (const kind of ['runtime', 'typeOnly']) {
      if (actual[kind] > limit[kind]) {
        ratchetProblems.push(`${key} ${kind}: ${actual[kind]} > ceiling ${limit[kind]} (${key.replace(' -> ', ' must not import ')})`)
      } else if (actual[kind] < limit[kind]) {
        canLower.push(`${key} ${kind}: ${limit[kind]} -> ${actual[kind]}`)
      }
    }
    ratchetSummary.push(`${key.replaceAll('src/', '')} runtime ${actual.runtime}/${limit.runtime}, type-only ${actual.typeOnly}/${limit.typeOnly}`)
  }

  const errLines = []
  if (cycles.length) {
    errLines.push('Import cycles:')
    for (const c of cycles) errLines.push('  ' + c)
  }
  if (violations.length) {
    errLines.push('Dependency-direction violations:')
    for (const v of violations) errLines.push('  ' + v)
  }
  if (ratchetProblems.length) {
    errLines.push('Layer ratchet exceeded (directions may only be removed, never added):')
    for (const p of ratchetProblems) errLines.push('  ' + p)
  }
  if (errLines.length) {
    return {
      status: 1,
      stdout: '',
      stderr: errLines.join('\n') + `\n\n${cycles.length} cycle(s), ${violations.length} hard violation(s), ${ratchetProblems.length} ratchet violation(s)\n`,
    }
  }
  const outLines = [
    `architecture ok: ${graph.size} modules, 0 cycles, 0 hard violations`,
    `layer ratchet (actual/ceiling): ${ratchetSummary.join(' · ')}`,
  ]
  if (canLower.length) {
    outLines.push('ratchet has slack — lower scripts/arch-ratchet.json to lock the gain:')
    for (const c of canLower) outLines.push('  ' + c)
  }
  return { status: 0, stdout: outLines.join('\n') + '\n', stderr: '' }
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const res = runArchitectureCheck(process.argv.slice(2))
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  process.exit(res.status)
}
