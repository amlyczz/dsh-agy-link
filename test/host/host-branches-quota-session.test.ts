// Branch-coverage additions for low-branch host/domain units.
//
// Everything here uses fakes/stubs: no agy spawn, no external network. Platform
// branches (win32/darwin) are simulated by temporarily redefining
// `process.platform` and restored in a finally block.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { SessionStore, SENT_IMAGE_IDS_MAX } from '../../src/host/sessions.ts'
import { mergeSentImageIds } from '../../src/provider/finalize.ts'
import { runBootHygiene } from '../../src/host/boot-hygiene.ts'
import { runMaintenancePass } from '../../src/host/boot-maintenance.ts'
import type { HostServices } from '../../src/host/services.ts'
import { selectSessionAccount } from '../../src/provider/account-selection.ts'
import type { AccountPoolManager } from '../../src/host/pool.ts'
import { agyFetch } from '../../src/host/net.ts'
import { defineAgyAskTool, resolveAskModel } from '../../src/host/ask-tool.ts'
import { resolveTranslateTarget } from '../../src/features/translation/target.ts'
import { defaultConfig, type PluginConfig } from '../../src/common/types.ts'
import type { ManagedAccount } from '../../src/common/pool-types.ts'
import type { Catalog } from '../../src/host/models.ts'
import {
  getStoredToken,
  getValidAccessToken,
  isAccessTokenFresh,
  isCurrentAccountGrant,
  persistRefreshedToken,
  quotaTokenFilePath,
  readLinuxSecretToken,
  readMacKeychainToken,
  readSystemKeychainToken,
  readWindowsCredentialToken,
  type QuotaTokenDeps,
} from '../../src/features/quota/token.ts'
import { extractStepThoughts, extractToolInfo } from '../../src/runtime/agy/db/extract.ts'
import { fetchQuotaSummary, fetchUserQuota, type QuotaHttpDeps } from '../../src/features/quota/http.ts'
import { AGY_ENDPOINTS } from '../../src/host/oauth.ts'
import { handleGoal, handleSession, handleClear } from '../../src/host/commands/session.ts'
import type { CommandDeps, CommandContext } from '../../src/host/commands/command-context.ts'
import { ensureIsolatedKeychain, purgeStaleIsolatedKeychain } from '../../src/runtime/agy/keychain.ts'

// ---- small helpers --------------------------------------------------------

function setPlatform(platform: NodeJS.Platform): () => void {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  return () => Object.defineProperty(process, 'platform', { value: original, configurable: true })
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * Redirect the "system HOME" for one test and return a restore callback.
 *
 * `os.homedir()` reads USERPROFILE on Windows and HOME on POSIX, so a test that
 * only sets HOME silently keeps reading the developer's real home on Windows —
 * which both failed the assertion and risked touching the live token file.
 */
function setSystemHome(home: string): () => void {
  const keys = ['HOME', 'USERPROFILE'] as const
  const saved = keys.map((key) => process.env[key])
  for (const key of keys) process.env[key] = home
  return () => {
    keys.forEach((key, index) => {
      const previous = saved[index]
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
}

function account(id: string, over: Partial<ManagedAccount> = {}): ManagedAccount {
  return { id, alias: id, dir: '', enabled: true, createdAt: 0, cooldowns: {}, quotas: {}, ...over }
}

// ===== 7. db/extract ======================================================

function vi(n: number): Buffer {
  const out: number[] = []
  let v = n >>> 0
  do {
    let b = v & 0x7f
    v >>>= 7
    if (v > 0) b |= 0x80
    out.push(b)
  } while (v > 0)
  return Buffer.from(out)
}
const pbTag = (field: number, wire: number): Buffer => vi((field << 3) | wire)
const pbLen = (field: number, buf: Buffer): Buffer => Buffer.concat([pbTag(field, 2), vi(buf.length), buf])
const pbVarint = (field: number, val: number): Buffer => Buffer.concat([pbTag(field, 0), vi(val)])
const pbFixed = (field: number, wire: 1 | 5): Buffer => Buffer.concat([pbTag(field, wire), Buffer.alloc(wire === 1 ? 8 : 4)])

test('extractStepThoughts: JSON toolAction inside field 20.3 becomes an action candidate', () => {
  const json = JSON.stringify({ toolAction: 'Run the test suite', toolSummary: 'all green' })
  const payload = pbLen(20, pbLen(3, Buffer.from(json)))
  assert.equal(extractStepThoughts(payload), 'Run the test suite — all green')
})

test('extractStepThoughts: raw-buffer toolAction/toolSummary fallback scan', () => {
  const payload = Buffer.from('junk "toolAction":"Read the file" mid "toolSummary":"done" tail')
  assert.equal(extractStepThoughts(payload), 'Read the file — done')
})

test('extractStepThoughts: field filter branches (system/plan/uuid/bot) and prose selection', () => {
  const prose = 'This is a real human sentence with enough words to count.'
  const parts = [
    pbLen(20, pbLen(3, Buffer.from('SYSTEM ROLE please ignore me entirely'))),
    pbLen(20, pbLen(3, Buffer.from('/plan do the thing'))),
    pbLen(20, pbLen(3, Buffer.from('123e4567-e89b-12d3-a456-426614174000'))),
    pbLen(20, pbLen(3, Buffer.from('bot-1234567890'))),
    pbLen(20, pbLen(3, Buffer.from('call_abcdefghij'))),
    pbLen(20, pbLen(3, Buffer.from(prose))),
  ]
  const payload = Buffer.concat(parts)
  assert.equal(extractStepThoughts(payload), prose)
})

test('extractStepThoughts: field 20 non-length wire types and unknown wire terminate cleanly', () => {
  const inner = Buffer.concat([pbVarint(1, 5), pbFixed(2, 1), pbFixed(3, 5), pbTag(4, 3)])
  const payload = Buffer.concat([pbLen(20, inner), pbVarint(1, 1), pbFixed(2, 1), pbFixed(3, 5), pbTag(4, 3)])
  assert.equal(extractStepThoughts(payload), null)
  // A run of continuation bytes with no terminator exhausts readVarint.
  assert.equal(extractStepThoughts(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80])), null)
})

test('extractStepThoughts: empty/garbage payload yields null', () => {
  assert.equal(extractStepThoughts(Buffer.alloc(0)), null)
  assert.equal(extractStepThoughts(Buffer.from('short')), null)
})

test('extractToolInfo: deterministic field 2/3 sequence extracts name + args', () => {
  const payload = Buffer.concat([
    pbLen(2, Buffer.from('write_to_file')),
    pbLen(3, Buffer.from('{"CodeContent":"hi"}')),
  ])
  assert.deepEqual(extractToolInfo(payload), { name: 'write_to_file', args: { CodeContent: 'hi' } })
})

test('extractToolInfo: invalid name, non-{ args and malformed JSON fall through to the scan', () => {
  // An invalid tool name is rejected by the deterministic scan, but the embedded
  // JSON object still contains a known tool key, so the fallback scan recovers it.
  const badName = Buffer.concat([pbLen(2, Buffer.from('bad name!')), pbLen(3, Buffer.from('{"CodeContent":"x"}'))])
  assert.deepEqual(extractToolInfo(badName), { name: '', args: { CodeContent: 'x' } })
  const nonBrace = Buffer.concat([pbLen(2, Buffer.from('write_to_file')), pbLen(3, Buffer.from('not-json'))])
  assert.equal(extractToolInfo(nonBrace), null)
  const malformed = Buffer.concat([pbLen(2, Buffer.from('write_to_file')), pbLen(3, Buffer.from('{bad'))])
  assert.equal(extractToolInfo(malformed), null)
})

test('extractToolInfo: fallback scan handles escapes, unclosed/invalid braces and picks the richest object', () => {
  const payload = Buffer.from(
    'aaa {"TargetFile":"a\\\\b"} ' +
    'bbb {"TargetFile":"unclosed" ' +
    'ccc {"TargetFile":"bad", } ' +
    'ddd {"TargetFile":"f","CommandLine":"ls","Query":"q"} zzz',
  )
  const out = extractToolInfo(payload)
  assert.ok(out)
  assert.equal(out?.name, '')
  assert.equal((out?.args as Record<string, unknown>).Query, 'q')
  assert.equal(extractToolInfo(Buffer.from('no braces at all')), null)
})

// ===== 8. quota/http ======================================================

function fakeResponse(status: number, body: unknown, opts: { jsonThrows?: boolean } = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (opts.jsonThrows) throw new Error('bad json')
      return body
    },
    text: async () => '',
  } as unknown as Response
}

function httpDeps(handlers: {
  summary?: Array<() => Promise<Response>>
  userQuota?: Array<() => Promise<Response>>
}) {
  const sets: number[] = []
  let preferred = 0
  let si = 0
  let ui = 0
  const deps: QuotaHttpDeps = {
    agyVersion: () => null,
    getPreferredEndpointIndex: () => preferred,
    setPreferredEndpointIndex: (i) => { preferred = i; sets.push(i) },
    fetchSummaryEndpoint: async () => {
      const h = handlers.summary?.[si++]
      if (!h) throw new Error('exhausted')
      return h()
    },
    fetchUserQuotaEndpoint: async () => {
      const h = handlers.userQuota?.[ui++]
      if (!h) throw new Error('exhausted')
      return h()
    },
  }
  return { deps, sets }
}

test('fetchQuotaSummary: first-endpoint gemini summary returns immediately', async () => {
  const summary = { groups: [{ displayName: 'Gemini Models', buckets: [] }] }
  const { deps, sets } = httpDeps({ summary: [async () => fakeResponse(200, summary)] })
  assert.deepEqual(await fetchQuotaSummary(deps, 'tok'), summary)
  assert.deepEqual(sets, [])
})

test('fetchQuotaSummary: a later gemini endpoint wins and records the preferred index', async () => {
  const summary = { groups: [{ displayName: 'Gemini Models', buckets: [] }] }
  const { deps, sets } = httpDeps({
    summary: [
      async () => fakeResponse(200, {}), // no gemini, no groups → partial stays null
      async () => fakeResponse(200, summary),
    ],
  })
  assert.deepEqual(await fetchQuotaSummary(deps, 'tok'), summary)
  assert.deepEqual(sets, [AGY_ENDPOINTS.indexOf(AGY_ENDPOINTS[1]!)])
})

test('fetchQuotaSummary: merges 3P groups from an earlier partial summary', async () => {
  const partial = { groups: [{ displayName: 'Claude Models', buckets: [] }] }
  const gemini = { groups: [{ displayName: 'Gemini Models', buckets: [] }] }
  const { deps } = httpDeps({
    summary: [async () => fakeResponse(200, partial), async () => fakeResponse(200, gemini)],
  })
  const out = await fetchQuotaSummary(deps, 'tok')
  assert.equal(out?.groups?.length, 2)
  assert.equal(out?.groups?.some((g) => g.displayName === 'Claude Models'), true)
  assert.equal(out?.groups?.some((g) => g.displayName === 'Gemini Models'), true)
})

test('fetchQuotaSummary: 401/403 breaks; thrown endpoints and unparsable JSON fall through to null', async () => {
  const forbidden = httpDeps({ summary: [async () => fakeResponse(403, {})] })
  assert.equal(await fetchQuotaSummary(forbidden.deps, 'tok'), null)

  const throwing = httpDeps({
    summary: [
      async () => { throw new Error('net') },
      async () => fakeResponse(200, { groups: [{ displayName: 'Gemini Models', buckets: [] }] }),
    ],
  })
  assert.ok(await fetchQuotaSummary(throwing.deps, 'tok'))

  const badJson = httpDeps({ summary: [async () => fakeResponse(200, null, { jsonThrows: true })] })
  assert.equal(await fetchQuotaSummary(badJson.deps, 'tok'), null)

  const empty = httpDeps({ summary: [async () => fakeResponse(200, undefined)] })
  assert.equal(await fetchQuotaSummary(empty.deps, 'tok'), null)
})

test('fetchUserQuota: ok returns json, 401 breaks, throws fall through, all-fail is null', async () => {
  const okBody = { buckets: [{ modelId: 'm', remainingFraction: 0.5 }] }
  const okDeps = httpDeps({ userQuota: [async () => fakeResponse(200, okBody)] })
  assert.deepEqual(await fetchUserQuota(okDeps.deps, 'tok'), okBody)

  const forbidden = httpDeps({ userQuota: [async () => fakeResponse(401, {})] })
  assert.equal(await fetchUserQuota(forbidden.deps, 'tok'), null)

  const retry = httpDeps({
    userQuota: [
      async () => { throw new Error('net') },
      async () => fakeResponse(200, okBody),
    ],
  })
  assert.deepEqual(await fetchUserQuota(retry.deps, 'tok'), okBody)

  const serverErr = httpDeps({ userQuota: [async () => fakeResponse(500, {})] })
  assert.equal(await fetchUserQuota(serverErr.deps, 'tok'), null)
})

// ===== 9. commands/session ===============================================

function fakeStore(initial: Record<string, { conversationId: string; lastMessageCount: number; updatedAt: number; model?: string }> = {}) {
  const data = { ...initial }
  return {
    all: () => data,
    delete: (k: string) => { delete (data as Record<string, unknown>)[k] },
    data,
  }
}

function cmdDeps(store: ReturnType<typeof fakeStore>, sessions?: { get(id: unknown): unknown }): CommandDeps {
  return { store: () => store as never, sessions: () => sessions } as unknown as CommandDeps
}

function ctx(arg: string, agent?: { id?: string; session?: unknown }): CommandContext {
  return { sub: 'goal', arg, parts: [], raw: '', ...(agent === undefined ? {} : { invocation: { agent } as never }) }
}

function goalSession(events: unknown[], append?: (t: string, d: unknown) => void) {
  return { events, ...(append === undefined ? {} : { append }) } as never
}

function goalEvent(over: Partial<{ operation: string; phase: string; kind: string; blocked: boolean; maxRounds: number }> = {}) {
  return {
    type: 'goal/change',
    data: {
      kind: over.kind ?? 'goal/change',
      operation: over.operation ?? 'active',
      goal: {
        id: 'g1',
        revision: 2,
        objective: 'ship it',
        phase: over.phase ?? 'active',
        ...(over.maxRounds === undefined ? {} : { maxGoalRounds: over.maxRounds }),
        ...(over.blocked ? { blockedReason: { message: 'needs input' } } : {}),
      },
      roundsStarted: 4,
      createdAt: 1000,
    },
  }
}

test('handleGoal: no session / no active goal / unknown action', () => {
  const store = fakeStore()
  assert.equal(handleGoal(cmdDeps(store), ctx('status')).kind, 'error')
  assert.equal(handleGoal(cmdDeps(store), ctx('status', { id: 's1', session: goalSession([]) })).kind, 'success')
  assert.match((handleGoal(cmdDeps(store), ctx('status', { id: 's1', session: goalSession([]) })).text ?? ''), /No active goal/)
  assert.match((handleGoal(cmdDeps(store), ctx('bogus', { id: 's1', session: goalSession([]) })).text ?? ''), /Unknown goal action/)
})

test('handleGoal: status renders phase, rounds, id and a blocked reason', () => {
  const session = goalSession([goalEvent({ phase: 'blocked', blocked: true, maxRounds: 10 })])
  const out = handleGoal(cmdDeps(fakeStore()), ctx('status', { id: 's1', session }))
  assert.equal(out.kind, 'success')
  assert.match(out.text ?? '', /🚫/)
  assert.match(out.text ?? '', /g1/)
  assert.match(out.text ?? '', /4 \/ 10/)
  assert.match(out.text ?? '', /needs input/)
})

test('handleGoal: an unknown phase falls back to the neutral emoji and the clear operation hides the goal', () => {
  const odd = goalSession([goalEvent({ phase: 'weird' })])
  assert.match(handleGoal(cmdDeps(fakeStore()), ctx('status', { id: 's1', session: odd })).text ?? '', /⚪/)
  const cleared = goalSession([goalEvent({ operation: 'clear' })])
  assert.match(handleGoal(cmdDeps(fakeStore()), ctx('status', { id: 's1', session: cleared })).text ?? '', /No active goal/)
})

test('handleGoal: complete/pause/resume error without a goal or without append', () => {
  for (const [action, startPhase] of [['complete', 'active'], ['pause', 'active'], ['resume', 'paused']] as const) {
    assert.equal(handleGoal(cmdDeps(fakeStore()), ctx(action, { id: 's1', session: goalSession([]) })).kind, 'error')
    const noAppend = goalSession([goalEvent({ phase: startPhase })])
    assert.match(handleGoal(cmdDeps(fakeStore()), ctx(action, { id: 's1', session: noAppend })).text ?? '', /cannot append/)
  }
})

test('handleGoal: complete/pause/resume/clear append the right transition', () => {
  for (const [action, startPhase, phase] of [
    ['complete', 'active', 'complete'],
    ['pause', 'active', 'paused'],
    ['resume', 'paused', 'active'],
  ] as const) {
    const appended: Array<{ t: string; d: Record<string, unknown> }> = []
    const session = goalSession([goalEvent({ phase: startPhase })], (t, d) => appended.push({ t, d: d as Record<string, unknown> }))
    const out = handleGoal(cmdDeps(fakeStore()), ctx(action, { id: 's1', session }))
    assert.equal(out.kind, 'success')
    assert.equal(appended[0]?.t, 'goal/change')
    const goal = appended[0]?.d.goal as { phase: string; revision: number }
    assert.equal(goal.phase, phase)
    assert.equal(goal.revision, 3)
  }

  const appended: Array<Record<string, unknown>> = []
  const clearSession = goalSession([goalEvent()], (_t, d) => appended.push(d as Record<string, unknown>))
  const clearOut = handleGoal(cmdDeps(fakeStore()), ctx('clear', { id: 's1', session: clearSession }))
  assert.equal(clearOut.kind, 'success')
  assert.equal(appended[0]?.operation, 'clear')
  assert.equal((appended[0]?.cleared as { id: string }).id, 'g1')
})

test('handleGoal: clear without a goal is a no-op success; clear without append is an error', () => {
  assert.match(handleGoal(cmdDeps(fakeStore()), ctx('clear', { id: 's1', session: goalSession([]) })).text ?? '', /No active goal to clear/)
  const noAppend = goalSession([goalEvent()])
  assert.match(handleGoal(cmdDeps(fakeStore()), ctx('clear', { id: 's1', session: noAppend })).text ?? '', /cannot append/)
})

test('handleGoal: session falls back to the session store and ignores non-goal events', () => {
  const session = goalSession([{ type: 'other', data: {} }, { type: 'goal/change', data: { kind: 'nope' } }])
  const sessions = { get: () => session }
  const out = handleGoal(cmdDeps(fakeStore(), sessions), ctx('status', { id: 's1' }))
  assert.match(out.text ?? '', /No active goal/)
})

test('handleSession: info shows bindings/cwd/events or the no-identifier branch', () => {
  const store = fakeStore({ sess1: { conversationId: 'c1', lastMessageCount: 3, updatedAt: 5, model: 'm1' } })
  const session = { header: { cwd: '/work' }, events: [1, 2] }
  const info = handleSession(cmdDeps(store), ctx('info', { id: 'sess1', session }))
  assert.match(info.text ?? '', /sess1/)
  assert.match(info.text ?? '', /\/work/)
  assert.match(info.text ?? '', /c1/)
  assert.match(info.text ?? '', /m1/)
  assert.match(info.text ?? '', /Total Session Events/)

  const noBinding = handleSession(cmdDeps(fakeStore()), ctx('info', { id: 'sess2', session: { header: {} } }))
  assert.match(noBinding.text ?? '', /none - next turn starts fresh/)

  const noId = handleSession(cmdDeps(fakeStore()), ctx('info'))
  assert.match(noId.text ?? '', /could not be identified/)
})

test('handleSession: clear without an id drops the most-recent binding; with an id drops matches', () => {
  assert.match(handleSession(cmdDeps(fakeStore()), ctx('clear')).text ?? '', /No conversation bindings yet/)

  const store = fakeStore({
    old: { conversationId: 'cold', lastMessageCount: 0, updatedAt: 1 },
    recent: { conversationId: 'cnew', lastMessageCount: 0, updatedAt: 9 },
  })
  const cleared = handleSession(cmdDeps(store), ctx('clear'))
  assert.match(cleared.text ?? '', /recent/)
  assert.equal(store.data.recent, undefined)

  const store2 = fakeStore({
    'sess:acc': { conversationId: 'c1', lastMessageCount: 0, updatedAt: 1 },
    other: { conversationId: 'c2', lastMessageCount: 0, updatedAt: 2 },
  })
  const out = handleSession(cmdDeps(store2), ctx('clear', { id: 'sess' }))
  assert.match(out.text ?? '', /Dropped 1 agy conversation binding/)
  assert.equal(store2.data['sess:acc'], undefined)

  const none = handleSession(cmdDeps(fakeStore({ other: { conversationId: 'c', lastMessageCount: 0, updatedAt: 1 } })), ctx('clear', { id: 'nope' }))
  assert.match(none.text ?? '', /Dropped any agy conversation binding/)
  assert.match(handleSession(cmdDeps(fakeStore()), ctx('nope')).text ?? '', /Unknown session action/)
})

test('handleClear: drops the session binding, else the most recent, else reports none', () => {
  const withSession = fakeStore({ 's1:acc': { conversationId: 'c1', lastMessageCount: 0, updatedAt: 1 } })
  assert.match(handleClear(cmdDeps(withSession), ctx('', { id: 's1' })).text ?? '', /Dropped binding for session/)
  assert.equal(withSession.data['s1:acc'], undefined)

  const fallback = fakeStore({ only: { conversationId: 'c', lastMessageCount: 0, updatedAt: 1 } })
  assert.match(handleClear(cmdDeps(fallback), ctx('', { id: 's2' })).text ?? '', /only/)
  assert.equal(fallback.data.only, undefined)

  assert.match(handleClear(cmdDeps(fakeStore()), ctx('')).text ?? '', /No conversation bindings yet/)
})


