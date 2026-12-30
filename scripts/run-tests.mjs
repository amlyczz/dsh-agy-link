#!/usr/bin/env node
// Bounded-concurrency test runner with persistent V8 compile cache.
// Keeps full per-file process isolation while avoiding repeated TS/JS parsing
// across the 390+ test files on every run.
import { spawnSync } from 'node:child_process'
import { availableParallelism, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const rawArgs = process.argv.slice(2)
const coverage = rawArgs.includes('--coverage')
const forwarded = rawArgs.filter((arg) => arg !== '--coverage')
const concurrency = process.env.DSH_TEST_CONCURRENCY
  || (coverage ? '4' : String(Math.min(6, Math.max(4, availableParallelism() - 2))))
const cacheDir = process.env.NODE_COMPILE_CACHE || join(tmpdir(), 'dsh-agy-link-node-compile-cache')

const nodeArgs = [
  '--experimental-transform-types',
  '--test',
  `--test-concurrency=${concurrency}`,
]
if (coverage) {
  nodeArgs.push(
    '--experimental-test-coverage',
    '--test-coverage-lines=85',
    '--test-coverage-branches=80',
    '--test-coverage-functions=80',
  )
}
nodeArgs.push(...(forwarded.length > 0 ? forwarded : ['test/**/*.test.ts']))

const res = spawnSync(process.execPath, nodeArgs, {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, NODE_COMPILE_CACHE: cacheDir },
})
process.exit(res.status ?? 1)
