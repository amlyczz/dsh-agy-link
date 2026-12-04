// Issue #271 item 2: PTC folds a step's schemas to `run_code` alone. The bridge
// must unfold the real admitted tools for `/tools` + `/call`, without ever
// widening past what the step declared.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { isPtcCollapsedSchemas, resolveBridgeCallTarget, resolveStepSchemas } from '../../src/host/mcp-ptc.ts'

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
