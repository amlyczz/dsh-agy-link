import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { defaultConfig, Err } from '../../src/common/types.ts'
import { runViaAdapter } from '../../src/features/image/adapter-runner.ts'
import { ImageService } from '../../src/features/image/service.ts'
import { GeminiKeyPoolManager } from '../../src/host/gemini-key-pool.ts'
import { runAgyOnce } from '../../src/host/oneshot.ts'
import { AccountPoolManager } from '../../src/host/pool.ts'
import { collect, makeAdapter, msg, opts } from '../helpers/adapter-fixtures.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-banner-auth-boundary-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binary = join(dir, 'agy.mjs')
  const cfg = { ...defaultConfig(), transport: 'cli' as const, workspaceRoot: dir, mcpBridge: false, timeoutMs: 5_000 }
  const pool = new AccountPoolManager(dir)
  const primary = pool.ensurePrimaryAccount()
  const next = pool.createAccountSlot('next')
  pool.setAccountProxy(primary.id, 'http://first.example.test:1234')
  pool.setAccountProxy(next.id, 'http://second.example.test:1234')
  pool.setActiveAccount(primary.id)
  const emit = (result: Record<string, unknown>, stderr = '') => writeFileSync(binary, [
    'process.stderr.write(' + JSON.stringify(stderr + (stderr ? '\n' : '')) + ')',
    'console.log(' + JSON.stringify(JSON.stringify({event: 'result', result: { conversation_id: 'auth-boundary', ...result }})) + ')',
  ].join('\n'))
  const poolMutations = () => [
    t.mock.method(pool, 'markAuthRequired'), t.mock.method(pool, 'noteAuthFailure'),
    t.mock.method(pool, 'recordFailure'), t.mock.method(pool, 'advanceAccount'),
  ]
  return { dir, binary, cfg, pool, primary, next, emit, poolMutations }
}

test('one-shot success ignores MCP credentials, validation prose and an unqualified 429', async (t) => {
  const f = fixture(t)
  const answer = 'The help page says to verify your account.'
  f.emit({status: 'OK', response: answer}, 'MCP plugin authentication failed: token revoked invalid_grant\nstatus 429')
  const mutations = f.poolMutations()
  const result = await runAgyOnce({cfg: () => f.cfg, bin: () => f.binary, pool: () => f.pool}, {prompt: 'hi', model: 'gemini-3.8-flash'})
  assert.equal(result.ok, true, result.error)
  assert.equal(result.text, answer)
  assert.deepEqual(mutations.map(fn => fn.mock.callCount()), [0, 0, 0, 0])
  assert.equal(f.pool.peekActiveAccountId('google'), f.primary.id)
})

test('CLI provider settles a real quota despite MCP auth noise and rejects an unqualified 429', async (t) => {
  const f = fixture(t)
  const { adapter } = makeAdapter(f.cfg, {pool: f.pool, bin: () => f.binary})
  const mutations = f.poolMutations()
  const request = () => collect(adapter.stream(opts([msg('user', 'hello')])))
  f.emit({ status: 'ERROR', error: 'request failed' }, 'status 429\nMCP plugin authentication failed: invalid_grant')
  const soft = await request()
  const softEnd = soft.at(-1)
  assert.ok(softEnd?.type === 'finish' && softEnd.reason.kind === 'error')
  assert.notEqual(softEnd.reason.failure.code, Err.RATE_LIMIT)
  assert.notEqual(softEnd.reason.failure.code, Err.AUTH)
  assert.deepEqual(mutations.map(fn => fn.mock.callCount()), [0, 0, 0, 0])
  f.emit({ status: 'ERROR', error: '⚠ agent executor error: API key not valid; unauthorized' })
  const keyOnly = (await request()).at(-1)
  assert.ok(keyOnly?.type === 'finish' && keyOnly.reason.kind === 'error')
  assert.notEqual(keyOnly.reason.failure.code, Err.AUTH)
  assert.deepEqual(mutations.map(fn => fn.mock.callCount()), [0, 0, 0, 0])
  f.emit({ status: 'ERROR', error: '⚠ agent executor error: HTTP error 429' }, 'MCP plugin authentication failed: invalid_grant')
  const hard = (await request()).at(-1)
  assert.ok(hard?.type === 'finish' && hard.reason.kind === 'error')
  assert.equal(hard.reason.failure.code, Err.RATE_LIMIT)
  assert.deepEqual(mutations.slice(0, 3).map(fn => fn.mock.callCount()), [0, 0, 1])
  assert.ok(f.pool.getAccount(f.primary.id)?.cooldowns.google)
})

test('one-shot and CLI Gemini routes invalidate keys only on key-specific evidence', async (t) => {
  for (const route of ['one-shot', 'provider'] as const) {
    const f = fixture(t)
    const keys = new GeminiKeyPoolManager(join(f.dir, route))
    const first = keys.addKey({alias: 'first', apiKey: 'fixture-gemini-auth-key-first'})
    keys.addKey({alias: 'next', apiKey: 'fixture-gemini-auth-key-next'})
    const cfg = { ...f.cfg, authMode: 'gemini_api_key' as const }
    const { adapter } = makeAdapter(cfg, {geminiKeys: keys, bin: () => f.binary})
    const run = () => route === 'one-shot'
      ? runAgyOnce({cfg: () => cfg, bin: () => f.binary, geminiKeys: () => keys}, {prompt: 'hi', model: 'gemini-3.8-flash'})
      : collect(adapter.stream(opts([msg('user', 'hello')])))
    const mark = t.mock.method(keys, 'markAuthInvalid')
    const advance = t.mock.method(keys, 'advanceKey')
    for (const error of [
      '⚠ agent executor error: invalid_grant',
      '⚠ agent executor error: proxyconnect: HTTP 407 Proxy Authentication Required',
    ]) {
      f.emit({ status: 'ERROR', error })
      await run()
      assert.notEqual(keys.getKey(first.id)?.authInvalid, true, route)
      assert.equal(mark.mock.callCount(), 0, route)
      assert.equal(advance.mock.callCount(), 0, route)
    }
    f.emit({ status: 'ERROR', error: route === 'one-shot' ? '⚠ agent executor error: HTTP error 401' : 'API_KEY_INVALID' })
    await run()
    assert.equal(keys.getKey(first.id)?.authInvalid, true, route)
    assert.ok(mark.mock.callCount() >= 1, route)
  }
})

test('image through the CLI provider keeps proxy auth on the egress and never cools the pool', async (t) => {
  const f = fixture(t)
  const { adapter } = makeAdapter(f.cfg, {pool: f.pool, bin: () => f.binary})
  f.emit({status: 'ERROR', error: 'HTTP 407 Proxy Authentication Required; RESOURCE_EXHAUSTED'})
  const mutations = f.poolMutations()
  let quotaHops = 0
  const service = new ImageService({
    cfg: () => ({ ...f.cfg, imageRetries: 0 }), bin: () => f.binary,
    run: call => runViaAdapter(adapter, call),
    onQuotaExhausted: () => { quotaHops++; return true },
  })
  const result = await service.generate({prompt: 'Draw a square', model: 'gemini-3.8-flash'})
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /407 Proxy Authentication Required/)
  assert.equal(quotaHops, 0)
  assert.deepEqual(mutations.map(fn => fn.mock.callCount()), [0, 0, 0, 0])
  assert.equal(f.pool.peekActiveAccountId('google'), f.primary.id)
})
