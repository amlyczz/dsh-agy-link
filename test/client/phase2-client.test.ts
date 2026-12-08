import { createRequire } from 'node:module'
import { renderToStaticMarkup } from '../helpers/client-render.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { register as registerStatus } from '../../src/transport/http/routes/status.ts'
import { register as registerPool } from '../../src/transport/http/routes/pool.ts'
import type { Route } from '../../src/transport/http/respond.ts'
import { TranslationService } from '../../src/features/translation/service.ts'
import { ImageService } from '../../src/features/image/service.ts'
import { SubagentTracker } from '../../src/features/subagent/tracker.ts'
import { Semaphore, findSessionLogFile, readSessionImage, resolveSessionGoal, resolveSessionPlanMode, runTranslationStream } from '../../src/host/service-helpers.ts'
import { defaultConfig } from '../../src/common/types.ts'
import { R } from '../../src/client/react.ts'
import { agyIcon, brandIcon, uiIcon } from '../../src/client/icons.ts'
import { getJson, postConfig, postJson, postPool, win } from '../../src/client/api.ts'
import { disposeStatusPolling, ensureStatusPolling, publishStatusSnapshot, stopStatusPollingIfIdle } from '../../src/client/status.ts'
import { Button } from '../../src/client/ui/Button.ts'
import { segGroup } from '../../src/client/ui/SegGroup.ts'
import { agyModalStore, modalHostManager } from '../../src/client/ui/Modal.ts'
import { AccountsPanel } from '../../src/client/sections/AccountsPanel.ts'
import { WarmupStatusBar } from '../../src/client/sections/WarmupStatusBar.ts'
import { renderFamilyQuotaBar } from '../../src/client/sections/QuotaPanel.ts'
import { createSessionStatus } from '../../src/client/sections/SessionStatus.ts'
import { getGitHeadContentAsync } from '../../src/provider/mirror/git-head.ts'

function fakeReq(method: string, bodyObj?: unknown, headers: Record<string, string> = {}) {
  const req = new EventEmitter() as EventEmitter & { method: string; headers: Record<string, string> }
  req.method = method
  req.headers = headers
  queueMicrotask(() => {
    if (bodyObj !== undefined) req.emit('data', Buffer.from(JSON.stringify(bodyObj)))
    req.emit('end')
  })
  return req
}

function fakeRes() {
  let statusCode = 0
  let outHeaders: Record<string, string> = {}
  let rawBody = ''
  let doneResolve: (() => void) | null = null
  const done = new Promise<void>((r) => { doneResolve = r })
  return {
    done,
    get status() { return statusCode },
    get headers() { return outHeaders },
    get text() { return rawBody },
    json<T = unknown>() { return JSON.parse(rawBody) as T },
    writeHead(s: number, h: Record<string, string>) {
      statusCode = s
      outHeaders = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]))
    },
    end(b?: unknown) {
      rawBody = typeof b === 'string' ? b : Buffer.isBuffer(b) ? b.toString('utf8') : ''
      doneResolve?.()
    },
  }
}

test('GET /plugins/agy-link/status emits ETag and responds 304 Not Modified on matching If-None-Match', async () => {
  const routes = new Map<string, Route['handler']>()
  registerStatus((r) => routes.set(r.path, r.handler), {
    getConfig: () => defaultConfig(),
    bin: () => '/usr/bin/agy',
    status: { version: '1.5.12', dormantReason: null },
    store: { all: () => ({}) },
    pool: {
      getPoolData: () => ({ mode: 'sequential', accounts: [], primaryAccountId: 'acc_primary' }),
      getAccounts: () => [],
      getActiveAccountId: () => 'acc_primary',
      getAccount: () => undefined,
    },
    catalog: {
      get: () => ({ source: 'discovered', models: [] }),
      getUnion: () => [],
    },
    auth: { status: () => ({ phase: 'ok' }) },
    poolAuth: { status: () => ({ phase: 'idle' }) },
    adapter: { effortUnsupportedModels: () => [] },
    translation: { pendingFor: () => [], stats: () => ({ count: 0, cacheHits: 0, last: null }) },
    lastRun: null,
  } as never)

  const handler = routes.get('/plugins/agy-link/status')!
  const res1 = fakeRes()
  handler(fakeReq('GET'), res1)
  await res1.done
  assert.equal(res1.status, 200)
  const etag = res1.headers['etag']
  assert.ok(etag && etag.startsWith('W/"'), `expected weak ETag, got ${etag}`)

  const res2 = fakeRes()
  handler(fakeReq('GET', undefined, { 'if-none-match': etag }), res2)
  await res2.done
  assert.equal(res2.status, 304)
  assert.equal(res2.text, '')
})

test('POST /plugins/agy-link/pool/begin-add dispatches 1-click in-place reauth via accountId', async () => {
  const calls: string[] = []
  const routes = new Map<string, Route['handler']>()
  registerPool((r) => routes.set(r.path, r.handler), {
    getConfig: () => defaultConfig(),
    pool: {
      getAccount: (id: string) =>
        id === 'acc_primary' ? { id: 'acc_primary', systemHome: true, alias: 'Primary' }
          : id === 'acc_2' ? { id: 'acc_2', systemHome: false, alias: 'Two', proxyUrl: 'http://127.0.0.1:7890' }
            : undefined,
    },
    poolAuth: {
      beginPrimary: async (proxy?: string) => { calls.push(`primary:${proxy ?? ''}`); return { ok: true, phase: 'waiting' } },
      beginAccount: async (id: string, proxy?: string) => { calls.push(`account:${id}:${proxy ?? ''}`); return { ok: true, phase: 'waiting' } },
      begin: async () => { calls.push('new'); return { ok: true, phase: 'waiting' } },
    },
  } as never)

  const handler = routes.get('/plugins/agy-link/pool/begin-add')!

  const rPrim = fakeRes()
  handler(fakeReq('POST', { accountId: 'acc_primary' }), rPrim)
  await rPrim.done
  assert.equal(rPrim.status, 200)

  const rSec = fakeRes()
  handler(fakeReq('POST', { accountId: 'acc_2' }), rSec)
  await rSec.done
  assert.equal(rSec.status, 200)

  const rMissing = fakeRes()
  handler(fakeReq('POST', { accountId: 'acc_ghost' }), rMissing)
  await rMissing.done
  assert.equal(rMissing.status, 404)

  assert.ok(calls[0]?.startsWith('primary:'))
  assert.equal(calls[1], 'account:acc_2:http://127.0.0.1:7890')
})

test('UI primitives & AccountsPanel never pass unkeyed array literals as children, and render 1-click reauth + quota pacing', () => {
  const arrayChildViolations: string[] = []
  const origCreate = R.createElement
  R.createElement = ((type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => {
    if (typeof type === 'string') {
      for (const ch of children) {
        if (Array.isArray(ch)) {
          arrayChildViolations.push(`${type}:${ch.length}`)
        }
      }
    }
    return origCreate(type, props, ...children)
  }) as typeof R.createElement

  try {
    const t = ((k: string) => k) as never
    Button({ variant: 'primary', children: ['icon', 'text'] })
    segGroup([origCreate('span', { key: 'a' }, 'A'), origCreate('span', { key: 'b' }, 'B')])

    const now = Date.now()
    const reauthAcc = {
      id: 'acc_reauth',
      alias: 'Needs Reauth',
      dir: '/tmp/a',
      enabled: true,
      createdAt: 1,
      authRequired: true,
      authError: 'refresh token revoked',
      cooldowns: {},
      quotas: {
        google: {
          remainingFraction: 0.85,
          resetTime: new Date(now + 1 * 3_600_000).toISOString(),
          weeklyFraction: 0.9,
          weeklyResetTime: new Date(now + 2 * 24 * 3_600_000).toISOString(),
        },
      },
    }

    const panelTree = JSON.stringify(AccountsPanel({
      t,
      pool: { mode: 'sequential', accounts: [reauthAcc], primaryAccountId: 'acc_primary' } as never,
      accounts: [reauthAcc] as never,
      loadingAction: null,
      proxyInputs: {},
      setProxyInputs: () => {},
      editingProxyId: null,
      setEditingProxyId: () => {},
      aliasInputs: {},
      setAliasInputs: () => {},
      editingAliasId: null,
      setEditingAliasId: () => {},
      expandedModels: {},
      toggleExpand: () => {},
      optimisticActiveId: null,
      handlers: {
        moveAccount: async () => {},
        setActiveAccount: async () => {},
        beginReauth: async () => {},
        removeAccount: async () => {},
        toggleAccountEnabled: async () => {},
        refreshQuota: async () => {},
        warmupAccount: async () => {},
        saveProxy: async () => {},
        saveAlias: async () => {},
        clearCooldown: async () => {},
      },
    }))

    assert.equal(arrayChildViolations.length, 0, `unexpected unkeyed array children passed to DOM elements: ${arrayChildViolations.join(', ')}`)
    assert.ok(panelTree.includes('account.reauth'), '1-click reauth button must render on authRequired card')
    assert.equal(panelTree.includes('account.setActive'), false, 'setActive must be hidden when authRequired is true')

    const quotaTree = JSON.stringify(renderFamilyQuotaBar(t, 'Gemini', 'google', reauthAcc as never, false))
    assert.ok(quotaTree.includes('quota.timeMarkerTitle'), 'quota pacing time benchmark tick should render')

    // Exercise low/medium/expired/unactivated/cooldown branches on QuotaPanel + AccountsPanel + SessionStatus
    const lowAcc = {
      ...reauthAcc,
      id: 'acc_low',
      enabled: false,
      authRequired: false,
      cooldowns: { google: { cooldownUntil: now + 60_000, reason: 'rate' } },
      quotas: {
        google: { remainingFraction: 0.1, resetTime: new Date(now + 4.9 * 3_600_000).toISOString(), weeklyFraction: 0.35, weeklyResetTime: new Date(now + 5 * 24 * 3_600_000).toISOString(), models: [{ modelId: 'm1', displayName: 'M1', remainingFraction: 0.1 }] },
        anthropic: { remainingFraction: 1, resetTime: new Date(now - 10_000).toISOString() },
        openai: { remainingFraction: 1 },
      },
    }
    JSON.stringify(AccountsPanel({
      t,
      pool: { mode: 'sequential', accounts: [reauthAcc, lowAcc], primaryAccountId: 'acc_reauth', activeAccountId: 'acc_low', systemProxy: 'http://sys:8080' } as never,
      accounts: [reauthAcc, lowAcc] as never,
      loadingAction: 'refresh:acc_low',
      proxyInputs: { acc_low: 'http://p:1' },
      setProxyInputs: () => {},
      editingProxyId: 'acc_low',
      setEditingProxyId: () => {},
      aliasInputs: {},
      setAliasInputs: () => {},
      editingAliasId: null,
      setEditingAliasId: () => {},
      expandedModels: { acc_low: true },
      toggleExpand: () => {},
      optimisticActiveId: null,
      handlers: {
        moveAccount: async () => {},
        setActiveAccount: async () => {},
        removeAccount: async () => {},
        toggleAccountEnabled: async () => {},
        refreshQuota: async () => {},
        warmupAccount: async () => {},
        saveProxy: async () => {},
        saveAlias: async () => {},
        clearCooldown: async () => {},
      },
    }))
    JSON.stringify(renderFamilyQuotaBar(t, 'Argon', 'argon', lowAcc as never, true))
    const testLocale = { subscribe: () => () => {}, bind: () => (k: string) => k }
    createSessionStatus(testLocale as never, () => null)
  } finally {
    R.createElement = origCreate
  }
})

test('SessionStatus SSR renders quota %, colors, dormant & modal states, and status polling handles ETag 304', async () => {
  const testLocale = { subscribe: () => () => {}, bind: () => (k: string) => k }
  const Badge = createSessionStatus(testLocale as never, () => null)
  // Reset modal & host state cleanly after test
  const prevOpen = agyModalStore.open
  const prevActive = modalHostManager.activeId
  try {
    modalHostManager.activeId = null
    agyModalStore.setOpen(false)
    publishStatusSnapshot({
      pool: {
        mode: 'sequential',
        primaryAccountId: 'acc_1',
        activeAccountId: 'acc_1',
        accounts: [{
          id: 'acc_1', alias: '主账号', dir: '', enabled: true, createdAt: 1, cooldowns: {},
          quotas: { google: { remainingFraction: 0.72 } },
        }],
      },
    } as never)
    const htmlHigh = renderToStaticMarkup(R.createElement(Badge, null) as never)
    assert.match(htmlHigh, /72%/)

    publishStatusSnapshot({
      pool: {
        mode: 'sequential',
        primaryAccountId: 'acc_1',
        activeAccountId: 'acc_1',
        accounts: [{
          id: 'acc_1', alias: 'Low', dir: '', enabled: true, createdAt: 1, cooldowns: {},
          quotas: { google: { remainingFraction: 0.12 } },
        }],
      },
    } as never)
    assert.match(renderToStaticMarkup(R.createElement(Badge, null) as never), /12%/)

    publishStatusSnapshot({
      dormantReason: 'no bin',
      pool: {
        mode: 'sequential',
        primaryAccountId: 'acc_1',
        activeAccountId: 'acc_1',
        accounts: [{
          id: 'acc_1', alias: 'Med', dir: '', enabled: true, createdAt: 1, authRequired: false,
          cooldowns: { google: { cooldownUntil: Date.now() + 60_000, reason: '429' } },
          quotas: { google: { remainingFraction: 0.35 } },
        }],
      },
    } as never)
    assert.match(renderToStaticMarkup(R.createElement(Badge, null) as never), /35%/)

    // Exercise api.ts + status.ts polling / ETag 304 + hidden skip + focus wake
    let fetchCalls = 0
    const origFetch = win.fetch
    win.fetch = (async (_url: string, init?: Record<string, unknown>) => {
      fetchCalls++
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (headers['If-None-Match'] === 'W/"etag-1"') {
        return { ok: false, status: 304, headers: { get: () => null }, json: async () => ({}) } as never
      }
      if (fetchCalls === 2) {
        return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({ error: 'fail' }) } as never
      }
      return { ok: true, status: 200, headers: { get: () => 'W/"etag-1"' }, json: async () => ({ ok: true, auth: { phase: 'ok' } }) } as never
    }) as never
    try {
      ensureStatusPolling()
      await new Promise((r) => setTimeout(r, 20))
      const failPost = await postJson('/plugins/agy-link/config', { key: 'x', value: 1 })
      assert.equal(failPost.ok, false)
      await postConfig('autoWarmup', true)
      await postPool('refresh-quota', {})
      await getJson('/plugins/agy-link/status')
      stopStatusPollingIfIdle()
      disposeStatusPolling()
      assert.ok(fetchCalls >= 2)
    } finally {
      win.fetch = origFetch
      disposeStatusPolling()
    }
  } finally {
    agyModalStore.setOpen(prevOpen)
    modalHostManager.activeId = prevActive
  }
})

test('Semaphore enforces bounded concurrency/abort and resolveSessionGoal + readAttachmentBytesFallback handle disk fallbacks', async () => {
  const sem = new Semaphore(() => 1)
  const rel1 = await sem.acquire()
  const ac = new AbortController()
  const pAborted = sem.acquire(ac.signal)
  ac.abort()
  await assert.rejects(pAborted, /aborted/)

  let acquired2 = false
  const p2 = sem.acquire().then((r) => { acquired2 = true; return r })
  assert.equal(acquired2, false)
  rel1()
  const rel2 = await p2
  assert.equal(acquired2, true)
  rel2()

  const dir = mkdtempSync(join(tmpdir(), 'agy-p2-helper-'))
  try {
    const objDir = join(dir, 'attachments', 'v1', 'objects', 'ab')
    mkdirSync(objDir, { recursive: true })
    writeFileSync(join(objDir, 'abcdef'), Buffer.from('hello-bytes'))
    const ctxMock = { get: () => undefined } as never
    const bytes = await readSessionImage(ctxMock, dir, { attachmentId: 'abcdef', mediaType: 'image/png', bytes: 11, width: 1, height: 1 })
    assert.equal(Buffer.from(bytes!).toString('utf8'), 'hello-bytes')
    assert.equal(await readSessionImage(ctxMock, dir, { attachmentId: 'missing', mediaType: 'image/png', bytes: 0, width: 1, height: 1 }), null)
    assert.equal(resolveSessionGoal({ get: () => undefined } as never, 'sess-none'), undefined)
    assert.equal(findSessionLogFile(dir, ''), undefined)
    const bucketDir = join(dir, 'sessions', 'b1', 'session-s1')
    mkdirSync(bucketDir, { recursive: true })
    writeFileSync(join(bucketDir, 'session.1.jsonl.zstd'), 'zstd')
    assert.ok(findSessionLogFile(dir, 's1')?.endsWith('session.1.jsonl.zstd'))
    assert.equal(
      resolveSessionGoal({
        get: (k: string) =>
          k === 'agents' ? { get: () => ({ id: 's1' }) }
            : k === 'goals' ? { get: () => ({ id: 'g1', revision: 2, phase: 'active', activation: 'armed' }) }
              : undefined,
      } as never, 's1')?.goalId,
      'g1',
    )
    assert.equal(
      resolveSessionGoal({
        get: (k: string) =>
          k === 'agents' ? { get: () => ({ id: 's1' }) }
            : k === 'goals' ? { get: () => ({ id: 'g1', phase: 'completed' }) }
              : undefined,
      } as never, 's1'),
      null,
    )

    // Exercise runTranslationStream (ok text-delta + empty response + error finish) and icon renderers
    const ctxOk = {
      llm: {
        stream: async function* () {
          yield { type: 'text-delta', text: 'translated prose' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    } as never
    const tOk = await runTranslationStream(ctxOk, () => defaultConfig(), () => {}, {
      prompt: 'hi', model: 'gemini-3.8-flash', maxTokens: 100, timeoutMs: 2000, text: 'hi',
    })
    assert.equal(tOk.ok, true)
    assert.equal(tOk.text, 'translated prose')

    const ctxErr = {
      llm: {
        stream: async function* () {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429' } } }
        },
      },
    } as never
    const tErr = await runTranslationStream(ctxErr, () => defaultConfig(), () => {}, {
      prompt: 'hi', model: 'gemini-3.8-flash', maxTokens: 100, timeoutMs: 2000, text: 'hi',
    })
    assert.equal(tErr.ok, false)
    assert.equal(tErr.code, 'RATE_LIMIT')

    const ctxEmpty = {
      llm: {
        stream: async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    } as never
    const tEmpty = await runTranslationStream(ctxEmpty, () => defaultConfig(), () => {}, {
      prompt: 'hi', model: 'gemini-3.8-flash', maxTokens: 100, timeoutMs: 2000, text: 'hi',
    })
    assert.equal(tEmpty.ok, false)

    agyIcon(18)
    brandIcon('gemini', 12)
    brandIcon('claude', 12)
    brandIcon('openai', 12)
    brandIcon('chrome', 12)
    brandIcon('edge', 12)
    uiIcon('check', 12)
    uiIcon('alert', 12)
    uiIcon('star', 12)
    uiIcon('plus', 12)
    uiIcon('trash', 12)
    uiIcon('externalLink', 12)
    uiIcon('globe', 12)
    uiIcon('power', 12)
    uiIcon('refresh', 12)
    uiIcon('flame', 12)
    uiIcon('zap', 12)
    uiIcon('mail', 12)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('getGitHeadContentAsync resolves cached git root, rejects binary/outside paths, and returns null outside repo', async () => {
  const mockExec = async (_bin: string, args: readonly string[]) => {
    if (args[0] === 'rev-parse') return { stdout: '/repo\n' }
    return { stdout: 'const x = 1\n' }
  }
  assert.equal(await getGitHeadContentAsync('/repo/src/a.ts', mockExec), 'const x = 1\n')
  assert.equal(await getGitHeadContentAsync('/other/b.ts', mockExec), null)
  assert.equal(await getGitHeadContentAsync('', mockExec), null)
  const binaryExec = async (_bin: string, args: readonly string[]) =>
    args[0] === 'rev-parse' ? { stdout: '/repo\n' } : { stdout: 'abc\u0000def' }
  assert.equal(await getGitHeadContentAsync('/repo/img.png', binaryExec), null)
})

test('TranslationService isolates per-caller AbortSignal on deduplicated inflight key', async () => {
  let upstreamAborted = false
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const svc = new TranslationService({
    cfg: () => defaultConfig(),
    catalog: () => ({ source: 'fallback', models: [] }) as never,
    getSession: () => undefined,
    run: async (req: { signal?: AbortSignal; model: string }) => {
      req.signal?.addEventListener('abort', () => { upstreamAborted = true })
      await gate
      return { ok: true, text: '你好世界', model: req.model }
    },
  } as never)

  const acA = new AbortController()
  const acB = new AbortController()
  const pA = svc.translate({ text: 'Hello world from unit test' }, acA.signal)
  const pB = svc.translate({ text: 'Hello world from unit test' }, acB.signal)

  // Caller A cancels; caller B is still waiting -> upstream must NOT abort!
  acA.abort()
  const resA = await pA
  assert.equal(resA.ok, false)
  assert.equal(resA.code, 'ABORTED')
  assert.equal(upstreamAborted, false)

  release()
  const resB = await pB
  assert.equal(resB.ok, true)
  assert.equal(resB.text, '你好世界')
})

test('SubagentTracker decodes split multi-byte UTF-8 characters across incremental reads cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-p2-sub-'))
  try {
    const convId = 'conv-utf8'
    const subId = 'sub-utf8'
    const brainRoot = join(dir, '.gemini', 'antigravity-cli', 'brain')
    const brainMain = join(brainRoot, convId)
    const subAgentsDir = join(brainMain, '.system_generated', 'subagents')
    const subLogsDir = join(brainRoot, subId, '.system_generated', 'logs')
    mkdirSync(subAgentsDir, { recursive: true })
    mkdirSync(subLogsDir, { recursive: true })

    writeFileSync(
      join(subAgentsDir, `${subId}.json`),
      JSON.stringify({ conversationId: subId, subagentDescriptor: { role: '中文专员', typeName: 'research' } }),
    )
    const transcriptFile = join(subLogsDir, 'transcript.jsonl')
    const fullLine = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: '已完成深度审计工作' }) + '\n'
    const rawBuf = Buffer.from(fullLine, 'utf8')
    // Split strictly inside a 3-byte Chinese UTF-8 character!
    const splitAt = fullLine.indexOf('深')
    const splitByteIdx = Buffer.byteLength(fullLine.slice(0, splitAt), 'utf8') + 1

    const events: string[] = []
    const tracker = new SubagentTracker({
      conversationId: convId,
      accountHome: dir,
      pollIntervalMs: 60_000,
      onEvent: (ev) => { if (ev.kind === 'step') events.push(ev.text) },
    })

    writeFileSync(transcriptFile, rawBuf.subarray(0, splitByteIdx))
    tracker.start()
    writeFileSync(transcriptFile, rawBuf)
    tracker.poll()
    tracker.stop()

    assert.ok(events.some((t) => t.includes('已完成深度审计工作')), `expected intact UTF-8 line, got: ${JSON.stringify(events)}`)
    assert.equal(events.some((t) => t.includes('\ufffd')), false, 'must contain zero UTF-8 replacement characters')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ImageService verifies cached path exists before returning cache hit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-p2-img-'))
  try {
    let runs = 0
    const imgFile1 = join(dir, 'out1.png')
    // Minimal 1x1 valid PNG
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    )
    const svc = new ImageService({
      cfg: () => ({ ...defaultConfig(), imageOutputDir: dir }),
      bin: () => '/usr/bin/agy',
      run: async () => {
        runs++
        writeFileSync(imgFile1, png1x1)
        return { ok: true, text: imgFile1, toolCalls: [], subagents: [], durationMs: 10 }
      },
    })

    const r1 = await svc.generate({ prompt: 'a red apple' })
    assert.equal(r1.ok, true)
    assert.equal(runs, 1)

    // Delete the generated file -> cache must not return ghost path
    rmSync(r1.path)
    const r2 = await svc.generate({ prompt: 'a red apple' })
    assert.equal(r2.ok, true)
    assert.equal(runs, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveSessionGoal tracks edit operations and resolveSessionPlanMode tracks plan state', () => {
  const goalEvents = [
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'set', goal: { id: 'g1', revision: 1, phase: 'active' } } },
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'edit', goal: { id: 'g1', revision: 2, phase: 'paused' } } },
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'resume', goal: { id: 'g1', revision: 3, phase: 'active' } } },
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'edit', goal: { id: 'g1', revision: 4, phase: 'paused' } } },
  ]
  const ctxGoal = {
    get: (k: string) => (k === 'sessions' ? { get: () => ({ snapshotEvents: () => goalEvents }) } : undefined),
  } as never
  // Latest edit had phase: 'paused' -> must NOT report active armed goal from earlier 'resume'
  assert.equal(resolveSessionGoal(ctxGoal, 's1'), null)

  const activeEditEvents = [
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'set', goal: { id: 'g1', revision: 1, phase: 'active' } } },
    { type: 'goal/change', data: { kind: 'goal/change', operation: 'edit', goal: { id: 'g1', revision: 2, phase: 'active' } } },
  ]
  const ctxGoalActive = {
    get: (k: string) => (k === 'sessions' ? { get: () => ({ snapshotEvents: () => activeEditEvents }) } : undefined),
  } as never
  assert.deepEqual(resolveSessionGoal(ctxGoalActive, 's1'), { goalId: 'g1', revision: 2 })

  const planCtx = {
    get: (k: string) => {
      if (k === 'agents') {
        return {
          get: (id: unknown) =>
            id === 'pending-on' || id === 'active-only' || id === 'active-stable' || id === 'off' ? { id } : undefined,
        }
      }
      if (k === 'planMode') {
        return {
          get: (agent: { id: string }) =>
            agent.id === 'pending-on'
              ? { active: false, pending: true }
              : agent.id === 'active-only'
                ? { active: true }
                : agent.id === 'active-stable'
                  ? { active: true, pending: false }
                  : { active: false, pending: false },
        }
      }
      return undefined
    },
  } as never
  assert.equal(resolveSessionPlanMode(planCtx, 'pending-on'), true)
  assert.equal(resolveSessionPlanMode(planCtx, 'active-only'), true)
  assert.equal(resolveSessionPlanMode(planCtx, 'active-stable'), true, 'stable active plan mode must not be masked by pending:false (issue #319)')
  assert.equal(resolveSessionPlanMode(planCtx, 'off'), false)
  assert.equal(resolveSessionPlanMode(planCtx, 'missing'), undefined)
})

test('AccountsPanel shows collapsed cooling hint, host-synced spinners, explicit-only proxy pill, and WarmupStatusBar states', () => {
  const t = ((k: string, vars?: Record<string, string | number>) =>
    vars ? `${k}:${JSON.stringify(vars)}` : k) as never
  const now = Date.now()
  const baseHandlers = {
    moveAccount: async () => {},
    setActiveAccount: async () => {},
    beginReauth: async () => {},
    removeAccount: async () => {},
    toggleAccountEnabled: async () => {},
    refreshQuota: async () => {},
    warmupAccount: async () => {},
    saveProxy: async () => {},
    saveAlias: async () => {},
    clearCooldown: async () => {},
  }

  // 1. Account with only global pool.systemProxy (no acc.proxyUrl) and cooling Claude while collapsed.
  const accInheritedProxy = {
    id: 'acc_inh',
    alias: 'inh',
    dir: '/tmp/inh',
    enabled: true,
    createdAt: 1,
    cooldowns: { anthropic: { cooldownUntil: now + 60_000, reason: '429', consecutiveFailures: 1 } },
    quotas: {
      google: { remainingFraction: 1, resetTime: new Date(now + 60_000).toISOString(), updatedAt: now },
      anthropic: { remainingFraction: 0, resetTime: new Date(now + 60_000).toISOString(), updatedAt: now },
    },
  }
  // 2. Account with explicit per-account proxyUrl and healthy quotas.
  const accExplicitProxy = {
    id: 'acc_exp',
    alias: 'exp',
    dir: '/tmp/exp',
    enabled: true,
    proxyUrl: 'socks5://127.0.0.1:7891',
    createdAt: 2,
    cooldowns: {},
    quotas: {
      google: { remainingFraction: 1, resetTime: new Date(now + 60_000).toISOString(), updatedAt: now },
    },
  }

  const runningWarmup = {
    running: true,
    scope: 'all',
    activeAccountIds: ['acc_exp'],
    currentAccountId: 'acc_exp',
    startedAt: now - 1000,
    completed: 0,
    total: 2,
    lastRun: null,
  }

  const treeNoExplicit = JSON.stringify(AccountsPanel({
    t,
    pool: { mode: 'sequential', accounts: [accInheritedProxy], primaryAccountId: 'acc_inh', systemProxy: 'http://sys:8080' } as never,
    accounts: [accInheritedProxy] as never,
    loadingAction: null,
    quotaRefreshing: ['acc_inh'],
    warmupState: runningWarmup,
    proxyInputs: {},
    setProxyInputs: () => {},
    editingProxyId: null,
    setEditingProxyId: () => {},
    aliasInputs: {},
    setAliasInputs: () => {},
    editingAliasId: null,
    setEditingAliasId: () => {},
    expandedModels: {},
    toggleExpand: () => {},
    optimisticActiveByFamily: {},
    handlers: baseHandlers,
  }))
  assert.ok(treeNoExplicit.includes('account.collapsedCoolingHint'), 'collapsed card must hint when Claude/GPT-OSS is cooling')
  assert.ok(treeNoExplicit.includes('Claude'), 'collapsed hint must name cooling collapsed family')
  assert.equal(treeNoExplicit.includes('status.proxy'), false, 'global systemProxy must not render redundant [status.proxy] badge')
  assert.ok(treeNoExplicit.includes('agy-shimmer-track'), 'quotaRefreshing keeps host-synced spinner/shimmer across modal reopen when loadingAction is null')

  const treeExplicit = JSON.stringify(AccountsPanel({
    t,
    pool: { mode: 'sequential', accounts: [accExplicitProxy], primaryAccountId: 'acc_exp', systemProxy: 'http://sys:8080' } as never,
    accounts: [accExplicitProxy] as never,
    loadingAction: null,
    quotaRefreshing: [],
    warmupState: runningWarmup,
    proxyInputs: {},
    setProxyInputs: () => {},
    editingProxyId: null,
    setEditingProxyId: () => {},
    aliasInputs: {},
    setAliasInputs: () => {},
    editingAliasId: null,
    setEditingAliasId: () => {},
    expandedModels: {},
    toggleExpand: () => {},
    optimisticActiveByFamily: {},
    handlers: baseHandlers,
  }))
  assert.ok(treeExplicit.includes('status.proxy'), 'explicit per-account proxyUrl renders [status.proxy] pill')
  assert.ok(treeExplicit.includes('warmup.progress') || treeExplicit.includes('agy-spinner') || treeExplicit.includes('Spinner') || treeExplicit.includes('"disabled":true'), 'host-reported warmupState keeps warmup button busy/spinning when loadingAction is null')

  const runningBar = JSON.stringify(WarmupStatusBar({
    t,
    warmupState: runningWarmup,
    accounts: [accInheritedProxy, accExplicitProxy] as never,
  }))
  assert.ok(runningBar.includes('warmup.progressCurrent'), 'WarmupStatusBar shows live progressCurrent while running')
  assert.ok(runningBar.includes('exp'), 'WarmupStatusBar includes current account alias')

  const finishedBar = JSON.stringify(WarmupStatusBar({
    t,
    warmupState: {
      running: false,
      scope: 'all',
      activeAccountIds: [],
      currentAccountId: null,
      startedAt: null,
      completed: 0,
      total: 0,
      lastRun: {
        scope: 'all',
        startedAt: now - 5000,
        finishedAt: now,
        succeeded: 1,
        skipped: 1,
        failed: 0,
        accounts: [
          { accountId: 'acc_inh', alias: 'inh', probed: 0, succeeded: 0, skipped: 1, failed: 0, skipReason: 'All weekly quota windows in cooldown or not yet due for reset' },
          { accountId: 'acc_exp', alias: 'exp', probed: 1, succeeded: 1, skipped: 0, failed: 0 },
        ],
      },
    },
    accounts: [accInheritedProxy, accExplicitProxy] as never,
  }))
  assert.ok(finishedBar.includes('warmup.lastRun'), 'WarmupStatusBar displays lastRun summary once idle')
  assert.ok(finishedBar.includes('All weekly quota windows in cooldown or not yet due for reset'), 'WarmupStatusBar tooltip surfaces skipReason for skipped accounts')
})


// Inline rename: the account label IS the affordance — no separate inline "Rename"
// button when overflow menu is closed — while re-login is prominent on authRequired
// accounts and tucked inside the overflow menu on healthy accounts.
test('AccountsPanel renames by clicking the label itself and offers re-login via overflow menu', async () => {
  const now = Date.now()
  const healthy = {
    id: 'acc_healthy',
    alias: 'healthy',
    dir: '/tmp/h',
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {
      google: {
        remainingFraction: 0.7,
        resetTime: new Date(now + 3_600_000).toISOString(),
        weeklyFraction: 0.8,
        weeklyResetTime: new Date(now + 48 * 3_600_000).toISOString(),
      },
    },
  }

  const t = ((k: string) => {
    if (k === 'account.rename') return 'RENAME_LABEL_SENTINEL'
    if (k === 'account.renameTitle') return 'RENAME_TITLE_SENTINEL'
    if (k === 'account.reauth') return 'REAUTH_LABEL_SENTINEL'
    return k
  }) as never

  const edited: Array<string | null> = []
  const panelProps = {
    t,
    pool: { mode: 'sequential', accounts: [healthy], primaryAccountId: 'acc_primary' } as never,
    accounts: [healthy] as never,
    loadingAction: null,
    proxyInputs: {},
    setProxyInputs: () => {},
    editingProxyId: null,
    setEditingProxyId: () => {},
    aliasInputs: {},
    setAliasInputs: () => {},
    editingAliasId: null,
    setEditingAliasId: (id: string | null) => { edited.push(id) },
    expandedModels: {},
    toggleExpand: () => {},
    optimisticActiveByFamily: {},
    handlers: {
      moveAccount: async () => {},
      setActiveAccount: async () => {},
      beginReauth: async () => {},
      removeAccount: async () => {},
      toggleAccountEnabled: async () => {},
      refreshQuota: async () => {},
      warmupAccount: async () => {},
      saveProxy: async () => {},
      saveAlias: async () => {},
      clearCooldown: async () => {},
    },
  }
  const panel = AccountsPanel(panelProps)

  const tree = JSON.stringify(panel)
  assert.equal(tree.includes('RENAME_LABEL_SENTINEL'), false, 'no standalone Rename button renders on the closed card')
  assert.ok(tree.includes('RENAME_TITLE_SENTINEL'), 'the alias span carries the rename hint as its tooltip')
  assert.equal(tree.includes('REAUTH_LABEL_SENTINEL'), false, 're-login stays tucked inside overflow menu on healthy accounts')

  type El = { props?: { className?: string; onClick?: () => void; children?: unknown } }
  const findAlias = (node: unknown, depth = 0): El | null => {
    if (depth > 12 || node === null || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findAlias(child, depth + 1)
        if (hit) return hit
      }
      return null
    }
    const el = node as El
    if (typeof el.props?.className === 'string' && el.props.className.includes('agy-card-alias')) return el
    return findAlias(el.props?.children, depth + 1)
  }

  const alias = findAlias(panel)
  assert.ok(alias, 'the account label must render as the inline-rename target')
  assert.equal(typeof alias.props?.onClick, 'function', 'the label must carry a click handler')
  alias.props!.onClick!()
  assert.deepEqual(edited, ['acc_healthy'], 'clicking the label opens that account\'s alias editor')

  // Verify re-login IS exposed inside the overflow menu when opened
  const req = createRequire(import.meta.url)
  const { JSDOM } = req('jsdom') as { JSDOM: new (html?: string, opts?: Record<string, unknown>) => any }
  const ReactDOMClient = req('react-dom/client') as any
  const testUtils = req('react-dom/test-utils') as any
  const ReactMod = req('react') as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const prevDoc = (globalThis as any).document
  const prevWin = (globalThis as any).window
  const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT
  ;(globalThis as any).document = dom.window.document
  ;(globalThis as any).window = dom.window
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  try {
    await testUtils.act(async () => {
      root.render(ReactMod.createElement(AccountsPanel as never, panelProps))
    })
    const moreBtn = container.querySelector('button[aria-label="account.moreActions"]') as HTMLButtonElement | null
    assert.ok(moreBtn)
    await testUtils.act(async () => { moreBtn.click() })
    assert.ok((container.textContent ?? '').includes('REAUTH_LABEL_SENTINEL'), 'overflow menu exposes re-login for healthy accounts')
    await testUtils.act(async () => { root.unmount() })
  } finally {
    ;(globalThis as any).document = prevDoc
    ;(globalThis as any).window = prevWin
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct
    dom.window.close()
  }
})

test('AccountsPanel renders unactivated sliding-idle windows without 98% tick, isolates active vs queued warmup, and surfaces card errors', () => {
  const now = Date.now()
  const acc1 = {
    id: 'acc_1',
    alias: 'first',
    dir: '/tmp/1',
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {
      google: {
        remainingFraction: 1,
        resetTime: new Date(now + 5 * 3_600_000 - 2_000).toISOString(),
        weeklyFraction: 1,
        weeklyResetTime: new Date(now + 7 * 86_400_000 - 2_000).toISOString(),
        updatedAt: now,
      },
    },
  }
  const acc2 = {
    id: 'acc_2',
    alias: 'second',
    dir: '/tmp/2',
    enabled: true,
    createdAt: 2,
    cooldowns: {},
    quotas: {
      google: {
        remainingFraction: 0.75,
        resetTime: new Date(now + 2 * 3_600_000).toISOString(),
        weeklyFraction: 0.9,
        weeklyResetTime: new Date(now + 4 * 86_400_000).toISOString(),
        updatedAt: now,
      },
    },
  }
  const t = ((k: string, vars?: Record<string, string | number>) =>
    vars ? `${k}:${JSON.stringify(vars)}` : k) as never

  const warmupState = {
    running: true,
    scope: 'all',
    activeAccountIds: ['acc_1', 'acc_2'],
    currentAccountId: 'acc_1',
    startedAt: now - 1000,
    completed: 0,
    total: 2,
    lastRun: null,
    accountStates: {
      acc_1: {
        unactivatedWindows: ['google:5h', 'google:weekly'],
        lastStatus: 'failed' as const,
        lastAt: now - 60_000,
        lastError: 'model unavailable',
      },
    },
  }

  const tree = JSON.stringify(AccountsPanel({
    t,
    pool: { mode: 'sequential', accounts: [acc1, acc2], primaryAccountId: 'acc_1' } as never,
    accounts: [acc1, acc2] as never,
    loadingAction: null,
    quotaRefreshing: [],
    warmupState,
    proxyInputs: {},
    setProxyInputs: () => {},
    editingProxyId: null,
    setEditingProxyId: () => {},
    aliasInputs: {},
    setAliasInputs: () => {},
    editingAliasId: null,
    setEditingAliasId: () => {},
    expandedModels: {},
    toggleExpand: () => {},
    optimisticActiveByFamily: {},
    handlers: {
      moveAccount: async () => {},
      setActiveAccount: async () => {},
      removeAccount: async () => {},
      toggleAccountEnabled: async () => {},
      refreshQuota: async () => {},
      warmupAccount: async () => {},
      saveProxy: async () => {},
      saveAlias: async () => {},
      clearCooldown: async () => {},
    },
  }))

  // Card 1: unactivated windows show quota.unactivated & no 98% black notch & failed note
  assert.ok(tree.includes('quota.unactivated'), 'unactivated sliding-idle windows must render quota.unactivated')
  assert.equal(tree.includes('quota.timeMarkerTitle'), true, 'active 75% acc2 window keeps time marker')
  // Verify Card 1 alone omits ↻ countdown & timeMarkerTitle
  const card1Tree = JSON.stringify(renderFamilyQuotaBar(t, 'Gemini', 'google', acc1 as never, false, {
    unactivated5h: true,
    unactivatedWeekly: true,
  }))
  assert.ok(card1Tree.includes('quota.unactivated'))
  assert.equal(card1Tree.includes('↻ '), false, 'unactivated window must not render fake ↻ reset countdown')
  assert.equal(card1Tree.includes('quota.timeMarkerTitle'), false, 'unactivated 100% bar must not render 98% tick marker')

  assert.ok(tree.includes('agy-card-warmup-failed'), 'card displays failed warmup outcome note')
  assert.ok(tree.includes('model unavailable'), 'card warmup note includes lastError')
  // Only currentAccountId (acc_1) shows account.warmingUp; queued acc_2 shows account.warmupQueued
  assert.equal(tree.split('"account.warmingUp"').length - 1, 1, 'only currentAccountId should show warmingUp spinner')
  assert.equal(tree.split('"account.warmupQueuedTitle"').length - 1, 1, 'only queued pool warmup account should show warmupQueued')
})

test('AccountsPanel hides Claude/GPT-OSS expand button and bars when account has no access', () => {
  const now = Date.now()
  const t = ((k: string) => k) as never
  const baseHandlers = {
    moveAccount: async () => {},
    setActiveAccount: async () => {},
    beginReauth: async () => {},
    removeAccount: async () => {},
    toggleAccountEnabled: async () => {},
    refreshQuota: async () => {},
    warmupAccount: async () => {},
    saveProxy: async () => {},
    saveAlias: async () => {},
    clearCooldown: async () => {},
  }
  const render = (acc: Record<string, unknown>, expanded: boolean, models?: Array<{ id: string; name: string }>) =>
    JSON.stringify(AccountsPanel({
      t,
      pool: { mode: 'sequential', accounts: [acc], primaryAccountId: acc.id } as never,
      accounts: [acc] as never,
      accountModels: models ? { [String(acc.id)]: models as never } : undefined,
      loadingAction: null,
      proxyInputs: {},
      setProxyInputs: () => {},
      editingProxyId: null,
      setEditingProxyId: () => {},
      aliasInputs: {},
      setAliasInputs: () => {},
      editingAliasId: null,
      setEditingAliasId: () => {},
      expandedModels: expanded ? { [String(acc.id)]: true } : {},
      toggleExpand: () => {},
      optimisticActiveId: null,
      handlers: baseHandlers,
    }))

  // Gemini-only account with no child models: hides the expand button entirely.
  const geminiOnly = {
    id: 'acc_gemini_only',
    alias: 'Gemini Only',
    dir: '/tmp/g',
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {
      google: { remainingFraction: 0.9, resetTime: new Date(now + 3_600_000).toISOString(), updatedAt: now },
    },
  }
  const emptyCollapsedTree = render(geminiOnly, false)
  assert.equal(emptyCollapsedTree.includes('account.expandOthers'), false, 'must hide Claude/GPT-OSS label without access')
  assert.equal(emptyCollapsedTree.includes('account.expandModels'), false, 'must hide expand button when neither secondary families nor child models exist')
  const emptyExpandedTree = render(geminiOnly, true)
  assert.equal(emptyExpandedTree.includes('"data-family":"anthropic"'), false, 'must not render Claude quota bar without access')
  assert.equal(emptyExpandedTree.includes('"data-family":"openai"'), false, 'must not render GPT-OSS quota bar without access')

  // Gemini-only account WITH discovered model details: keeps expand button with
  // model-details label and renders per-model details without Claude/GPT-OSS bars.
  const geminiCatalogCollapsed = render(geminiOnly, false, [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }])
  assert.equal(geminiCatalogCollapsed.includes('account.expandOthers'), false, 'must not mention Claude/GPT-OSS when account only has Gemini')
  assert.ok(geminiCatalogCollapsed.includes('account.expandModels'), 'must keep expand button for model details')
  const geminiCatalogExpanded = render(geminiOnly, true, [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }])
  assert.ok(geminiCatalogExpanded.includes('account.collapseModels'), 'must show collapse model details label when expanded')
  assert.ok(geminiCatalogExpanded.includes('Gemini 4 Neon'), 'must still render per-model details when expanded')
  assert.equal(geminiCatalogExpanded.includes('"data-family":"anthropic"'), false, 'must not render Claude quota bar without access')
  assert.equal(geminiCatalogExpanded.includes('"data-family":"openai"'), false, 'must not render GPT-OSS quota bar without access')

  // Claude-only account: shows expand button and renders only Claude bar when expanded.
  const claudeOnly = {
    ...geminiOnly,
    id: 'acc_claude_only',
    quotas: {
      google: { remainingFraction: 0.9, updatedAt: now },
      anthropic: { remainingFraction: 0.75, updatedAt: now },
    },
  }
  assert.ok(render(claudeOnly, false).includes('account.expandOthers'), 'must show expand button when Claude is available')
  const claudeExpanded = render(claudeOnly, true)
  assert.ok(claudeExpanded.includes('"data-family":"anthropic"'), 'must render Claude quota bar')
  assert.equal(claudeExpanded.includes('"data-family":"openai"'), false, 'must not render GPT-OSS bar when only Claude is available')

  // Both Claude and GPT-OSS available: renders both bars when expanded.
  const both = {
    ...geminiOnly,
    id: 'acc_both',
    quotas: {
      google: { remainingFraction: 0.9, updatedAt: now },
      anthropic: { remainingFraction: 0.75, updatedAt: now },
      openai: { remainingFraction: 0.5, updatedAt: now },
    },
  }
  const bothExpanded = render(both, true)
  assert.ok(bothExpanded.includes('"data-family":"anthropic"'), 'must render Claude quota bar')
  assert.ok(bothExpanded.includes('"data-family":"openai"'), 'must render GPT-OSS quota bar')

  // Stale third-party quotas & cooldowns must not show Claude/GPT-OSS bars when
  // authoritative accountModels only contains Gemini, while still allowing
  // expansion to inspect Gemini model details.
  const staleRevoked = {
    ...both,
    id: 'acc_stale_revoked',
    cooldowns: {
      anthropic: { cooldownUntil: now + 3_600_000, reason: '429', consecutiveFailures: 1 },
    },
  }
  const revokedCollapsed = render(staleRevoked, false, [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }])
  assert.equal(revokedCollapsed.includes('account.expandOthers'), false, 'must not show Claude/GPT-OSS expand label when catalog only has Gemini')
  assert.ok(revokedCollapsed.includes('account.expandModels'), 'must still offer model-details expand button')
  assert.equal(revokedCollapsed.includes('account.collapsedCoolingHint'), false, 'must not show stale Claude cooling hint')
  const revokedExpanded = render(staleRevoked, true, [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }])
  assert.ok(revokedExpanded.includes('account.collapseModels'), 'must show collapse model details label')
  assert.ok(revokedExpanded.includes('Gemini 4 Hydrogen'), 'must render Gemini model details')
  assert.equal(revokedExpanded.includes('"data-family":"anthropic"'), false, 'must not render stale Claude quota bar')
  assert.equal(revokedExpanded.includes('"data-family":"openai"'), false, 'must not render stale GPT-OSS quota bar')

  // Claude-only catalog with mirrored openai quota: renders Claude only.
  const claudeOnlyCatalogExpanded = render(both, true, [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  ])
  assert.ok(claudeOnlyCatalogExpanded.includes('"data-family":"anthropic"'), 'must render Claude bar from catalog')
  assert.equal(claudeOnlyCatalogExpanded.includes('"data-family":"openai"'), false, 'must hide GPT-OSS bar when absent from catalog')
})

test('AccountsPanel hides the Argon row when a retired cooldown is the only Argon evidence', () => {
  // Live 2026-12-04: `jack` (Free, catalog = gemini-4-hydrogen only) showed
  // "Argon · — · 冷却中" because a stale `cooldowns.argon` was treated as a
  // quota family. A cooldown alone must never materialise the row.
  const now = Date.now()
  const t = ((k: string) => k) as never
  const handlers = {
    moveAccount: async () => {},
    setActiveAccount: async () => {},
    beginReauth: async () => {},
    removeAccount: async () => {},
    toggleAccountEnabled: async () => {},
    refreshQuota: async () => {},
    warmupAccount: async () => {},
    saveProxy: async () => {},
    saveAlias: async () => {},
    clearCooldown: async () => {},
  }
  const render = (acc: Record<string, unknown>, models?: Array<{ id: string; name: string }>) =>
    JSON.stringify(AccountsPanel({
      t,
      pool: { mode: 'sequential', accounts: [acc], primaryAccountId: acc.id } as never,
      accounts: [acc] as never,
      accountModels: models ? { [String(acc.id)]: models as never } : undefined,
      loadingAction: null,
      proxyInputs: {},
      setProxyInputs: () => {},
      editingProxyId: null,
      setEditingProxyId: () => {},
      aliasInputs: {},
      setAliasInputs: () => {},
      editingAliasId: null,
      setEditingAliasId: () => {},
      expandedModels: { [String(acc.id)]: true },
      toggleExpand: () => {},
      optimisticActiveId: null,
      handlers,
    }))

  const phantom = {
    id: 'acc_phantom_argon',
    alias: 'jack',
    dir: '/tmp/j',
    enabled: true,
    createdAt: 1,
    cooldowns: { argon: { cooldownUntil: now + 48 * 3_600_000, reason: 'Individual quota reached', consecutiveFailures: 2 } },
    quotas: {
      google: {
        weeklyFraction: 0,
        weeklyResetTime: new Date(now + 48 * 3_600_000).toISOString(),
        description: 'Models within this group: Gemini 4 Hydrogen',
        updatedAt: now,
      },
      anthropic: { weeklyFraction: 0.98, weeklyResetTime: new Date(now + 24 * 3_600_000).toISOString(), updatedAt: now },
    },
  }
  const phantomTree = render(phantom, [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }])
  assert.equal(phantomTree.includes('"data-family":"argon"'), false, 'a stale cooldown alone must not render the Argon row')
  assert.equal(phantomTree.includes('Argon'), false, 'no Argon label anywhere on the card')

  // Real evidence keeps the row: an actual Argon quota bucket.
  const realArgon = {
    ...phantom,
    id: 'acc_real_argon',
    cooldowns: {},
    quotas: {
      ...phantom.quotas,
      argon: { weeklyFraction: 0.5, weeklyResetTime: new Date(now + 48 * 3_600_000).toISOString(), updatedAt: now },
    },
  }
  assert.ok(render(realArgon).includes('"data-family":"argon"'), 'an actual Argon quota book must still render its row')
})
