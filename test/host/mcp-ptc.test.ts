// Issue #271 item 2: PTC folds a step's schemas to `run_code` alone. The bridge
// must unfold the real admitted tools for `/tools` + `/call`, without ever
// widening past what the step declared.
import assert from 'node:assert/strict'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import ts from 'typescript'

import { buildPtcCallProgram, extractBridgeContentBlocks, hostToolSchemas, isPtcCollapsedSchemas, resolveBridgeCallTarget, resolveStepSchemas } from '../../src/host/mcp-ptc.ts'

const schema = (name: string) => ({ name, description: '', parameters: { type: 'object', properties: {} } })

function step(overrides: Record<string, unknown> = {}) {
  const admitted = new Map([['read', {}], ['edit', {}], ['subagent', {}]])
  return {
    agent: { session: { id: 's1' } },
    toolSet: { view: () => admitted },
    schemas: [schema('run_code')],
    ...overrides,
  } as never
}

test('only a single-run_code list is the PTC-collapsed shape', () => {
  assert.equal(isPtcCollapsedSchemas([schema('run_code')]), true)
  assert.equal(isPtcCollapsedSchemas([schema('run_code'), schema('read')]), false)
  assert.equal(isPtcCollapsedSchemas([schema('read')]), false)
  assert.equal(isPtcCollapsedSchemas(undefined), false)
})

test('a collapsed step unfolds through the tools service, filtered to admitted tools', () => {
  const svc = {
    schemas: () => [schema('read'), schema('edit'), schema('undeclared_tool')],
  }
  const out = resolveStepSchemas(step(), svc)
  assert.deepEqual(out.map(t => t.name), ['read', 'edit'], 'undeclared tools never become callable')
})

test('a normal step keeps its declared schemas even when run_code is present', () => {
  const normal = step({ schemas: [schema('run_code'), schema('read')] })
  const svc = { schemas: () => [schema('read'), schema('edit')] }
  assert.deepEqual(resolveStepSchemas(normal, svc).map(t => t.name), ['run_code', 'read'])
})

test('PTC calls are wrapped in a run_code program; normal calls pass through', () => {
  const wrapped = resolveBridgeCallTarget(step(), 'read', { path: 'a.txt' })
  assert.equal(wrapped.name, 'run_code')
  assert.match((wrapped.args as { code: string }).code, /read/)
  const passthrough = resolveBridgeCallTarget(step({ schemas: [schema('read')] }), 'read', { path: 'a.txt' })
  assert.deepEqual(passthrough, { name: 'read', args: { path: 'a.txt' } })
})

test('issue #303: buildPtcCallProgram emits top-level-return-free JS/Python compatible with scoped-repl and inspect', async () => {
  const jsProg = buildPtcCallProgram('read', { path: 'a.txt' })
  const stripped = stripTypeScriptTypes(jsProg.code)
  const sf = ts.createSourceFile('ptc.ts', stripped, ts.ScriptTarget.ESNext, true)
  const hasTopLevelReturn = sf.statements.some((st) => ts.isReturnStatement(st))
  assert.equal(hasTopLevelReturn, false, 'JS PTC program must not emit a top-level return')

  // Execute twice inside one shared async scope (simulating persistent scoped-repl):
  // must emit via inspect(...) when present, fall back to console.log when absent,
  // and never re-declare top-level `const __r`.
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (tools: Record<string, (a: unknown) => Promise<unknown>>, inspect?: (v: unknown) => void, console?: { log: (s: string) => void }) => Promise<void>
  const runTwice = new AsyncFunction('tools', 'inspect', 'console', `${stripped}\n${buildPtcCallProgram('edit', { ok: true }).code}`)
  const inspected: unknown[] = []
  await runTwice(
    {
      read: async (a) => ({ kind: 'image', data: 'abc', input: a }),
      edit: async () => 'edited',
    },
    (v) => inspected.push(v),
    { log: () => { throw new Error('should prefer inspect when defined') } },
  )
  assert.deepEqual(inspected, [{ kind: 'image', data: 'abc', input: { path: 'a.txt' } }, 'edited'])

  const logged: string[] = []
  await runTwice(
    {
      read: async () => ({ count: 2 }),
      edit: async () => undefined,
    },
    undefined,
    { log: (s) => logged.push(s) },
  )
  assert.deepEqual(logged, ['{"count":2}'])

  const pyProg = buildPtcCallProgram('read', { path: 'a.txt', ok: true }, 'Python run_code')
  assert.equal(/\breturn\b/.test(pyProg.code), false, 'Python PTC program must not emit a top-level return')
  assert.match(pyProg.code, /json\.loads\(/)
  assert.match(pyProg.code, /inspect/)
})

test('registry projection keeps the current step and drops new or replaced entries', () => {
  const active = schema('lookup')
  const old = schema('edit')
  const late = schema('late')
  const toolSet = { view: () => new Map([[active.name, active], [old.name, old]]) }
  const svc = { getAll: () => [active, schema('edit'), late] }
  const declared = step({ schemas: [active, old, late], toolSet })
  assert.deepEqual(resolveStepSchemas(declared, svc), [active])
  assert.deepEqual(resolveStepSchemas(declared, { getAll: () => [] }), [])
})

test('registry inspection projects schema fields without exposing host callbacks', () => {
  const root = { ...schema('read'), execute: () => 'host', internal: 'private' }
  const agent = {}
  const registry = { getAll: (scope: unknown) => { assert.equal(scope, agent); return [root] } }
  assert.deepEqual(hostToolSchemas(registry, agent), [schema('read')])
  assert.throws(() => hostToolSchemas({}, agent), /no registry or schema reader/)
})


test('issue #362: DSH 0.3 attachment image blocks resolve to MCP image data', async () => {
  const ref = { attachmentId: 'img-1', mediaType: 'image/jpeg', bytes: 3, width: 1, height: 1 }
  const result = { content: [
    { type: 'text', text: '<path>/tmp/a.jpg</path>\n<type>image</type>' },
    { type: 'image', attachment: ref },
  ] }
  let reads = 0
  const blocks = await extractBridgeContentBlocks(result, async received => {
    reads++
    assert.deepEqual(received, ref)
    return new Uint8Array([1, 2, 3])
  })
  assert.equal(reads, 1)
  assert.deepEqual(blocks, [
    { type: 'text', text: '<path>/tmp/a.jpg</path>\n<type>image</type>' },
    { type: 'image', data: 'AQID', mimeType: 'image/jpeg' },
  ])
})

test('issue #362: legacy inline image blocks still pass through without a reader', async () => {
  assert.deepEqual(await extractBridgeContentBlocks({ content: [
    { type: 'image', data: 'AQID', mimeType: 'image/png' },
  ] }), [{ type: 'image', data: 'AQID', mimeType: 'image/png' }])
})

test('issue #362: attachment images in additionalContexts are forwarded and unreadable images fail closed', async () => {
  const ref = { attachmentId: 'img-2', mediaType: 'image/png', bytes: 2, width: 1, height: 1 }
  const result = { additionalContexts: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }] }
  assert.deepEqual(await extractBridgeContentBlocks(result, async () => new Uint8Array([4, 5])), [
    { type: 'image', data: 'BAU=', mimeType: 'image/png' },
  ])
  assert.equal(await extractBridgeContentBlocks(result, async () => null), undefined)
})
