// Issue #409: ACP subprocess spawn env falls back to the detected system proxy
// when no proxy env is configured, keeping loopback out of the proxy.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applySystemProxyFallback } from '../../src/runtime/agy/env.ts'

test('#409: detection errors preserve the inherited env and log once', () => {
  const logs: string[] = []
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' }
  applySystemProxyFallback(env, () => { throw new Error('boom') }, (m) => logs.push(m), 'linux')
  applySystemProxyFallback(env, () => { throw new Error('boom') }, (m) => logs.push(m), 'linux')
  assert.deepEqual(env, { PATH: '/usr/bin' })
  assert.equal(logs.length, 1)
  assert.match(logs[0]!, /boom/)
})

test('#409: empty proxy env gets the detected system proxy plus loopback NO_PROXY', () => {
  const env: NodeJS.ProcessEnv = {}
  applySystemProxyFallback(env, () => 'http://127.0.0.1:7890', undefined, 'linux')
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890')
  assert.equal(env.https_proxy, 'http://127.0.0.1:7890')
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890')
  assert.equal(env.ALL_PROXY, 'http://127.0.0.1:7890')
  for (const host of ['127.0.0.1', 'localhost', '::1']) {
    assert.ok((env.NO_PROXY ?? '').split(',').includes(host), `NO_PROXY contains ${host}`)
  }
})

test('#409: any existing proxy variable is left untouched', () => {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const env: NodeJS.ProcessEnv = { [key]: 'http://explicit.local:3128' }
    const returned = applySystemProxyFallback(env, () => 'http://detected.local:7890', undefined, 'linux')
    assert.equal(returned, env)
    assert.deepEqual(env, { [key]: 'http://explicit.local:3128' })
  }
})

test('#409: no detected proxy leaves env unchanged', () => {
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' }
  applySystemProxyFallback(env, () => undefined, undefined, 'linux')
  assert.deepEqual(env, { PATH: '/usr/bin' })
})

test('#409: Windows env folds proxy variable casing and keeps loopback NO_PROXY', () => {
  const env: NodeJS.ProcessEnv = { https_proxy: '' }
  applySystemProxyFallback(env, () => 'http://127.0.0.1:7890', undefined, 'win32')
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890')
  assert.equal(Object.keys(env).filter((k) => k.toLowerCase() === 'https_proxy').length, 1)
  assert.ok((env.NO_PROXY ?? '').includes('127.0.0.1'))
})
