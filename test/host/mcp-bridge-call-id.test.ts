import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

test('bridge tool calls keep distinct persisted IDs across process restarts', async () => {
  const fixture = fileURLToPath(new URL('../fixtures/bridge-call-ids.mjs', import.meta.url))
  const results = await Promise.all(
    Array.from({ length: 2 }, () =>
      execFileAsync(process.execPath, ['--experimental-transform-types', fixture], { encoding: 'utf8' }),
    ),
  )
  const ids: string[] = []
  for (const { stdout } of results) {
    const calls: string[] = JSON.parse(stdout)
    assert.equal(calls.length, 2)
    for (const id of calls) assert.match(id, /^agy-mcp-.+/)
    ids.push(...calls)
  }
  assert.equal(new Set(ids).size, ids.length)
})
