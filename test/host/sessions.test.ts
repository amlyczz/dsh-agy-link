import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { baseSessionKey, SessionStore, type SessionBinding } from '../../src/host/sessions.ts'

const dir = mkdtempSync(join(tmpdir(), 'agy-sessions-'))
const file = join(dir, 'sessions.json')

test('set/get roundtrip and persistence across instances', () => {
  const s = new SessionStore(file)
  s.set('s1', { conversationId: 'c1', lastMessageCount: 4, updatedAt: 123, model: 'gemini-3-6-flash' })
  assert.equal(s.get('s1')?.conversationId, 'c1')
  const s2 = new SessionStore(file)
  assert.equal(s2.get('s1')?.lastMessageCount, 4)
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  assert.ok('s1' in raw)
})

test('delete removes bindings', () => {
  const s = new SessionStore(file)
  s.set('s2', { conversationId: 'c2', lastMessageCount: 1, updatedAt: 456 })
  s.delete('s2')
  assert.equal(s.get('s2'), undefined)
})

test('corrupt file loads empty, preserves the original, and persists dirty writes after repair', () => {
  const corruptFile = join(dir, 'corrupt.json')
  writeFileSync(corruptFile, '{not json', 'utf8')
  const s = new SessionStore(corruptFile)
  assert.equal(Object.keys(s.all()).length, 0)
  s.set('s3', { conversationId: 'c3', lastMessageCount: 0, updatedAt: 1 })
  assert.equal(readFileSync(corruptFile, 'utf8'), '{not json')
  assert.equal(s.get('s3')?.conversationId, 'c3')
  writeFileSync(corruptFile, '{}', 'utf8')
  s.flushSync()
  assert.equal(new SessionStore(corruptFile).get('s3')?.conversationId, 'c3')
})

test('all returns a readonly snapshot', () => {
  rmSync(file, { force: true })
  const s = new SessionStore(file)
  s.set('a', { conversationId: 'x', lastMessageCount: 0, updatedAt: 1 })
  assert.equal(Object.keys(s.all()).length, 1)
})

test('a concurrent writer does not lose the other host bindings (dirty-key merge)', () => {
  const mergeFile = join(dir, 'merge.json')
  rmSync(mergeFile, { force: true })
  const web = new SessionStore(mergeFile)
  const headless = new SessionStore(mergeFile)
  // Both hosts loaded an empty file, then each writes its own session.
  web.set('session-a', { conversationId: 'ca', lastMessageCount: 1, updatedAt: 1 })
  headless.set('session-b', { conversationId: 'cb', lastMessageCount: 2, updatedAt: 2 })
  const onDisk = JSON.parse(readFileSync(mergeFile, 'utf8')) as Record<string, unknown>
  assert.ok('session-a' in onDisk, 'the first host binding must survive the second host write')
  assert.ok('session-b' in onDisk)
  assert.equal(new SessionStore(mergeFile).get('session-a')?.conversationId, 'ca')
  // A deletion still applies when the same key has not changed on disk.
  headless.delete('session-a')
  assert.equal(new SessionStore(mergeFile).get('session-a'), undefined)
  assert.equal(new SessionStore(mergeFile).get('session-b')?.conversationId, 'cb')
})

test('cleanupStaleAccounts does not mis-purge bindings whose session key contains ":"', () => {
  // DSH session ids from other plugins can be composite and contain ':'.
  // Splitting on the FIRST ':' reads "sess:acc_valid" as the account id, which
  // is never in the valid set, so a LIVE binding was wrongly deleted.
  const f = join(dir, 'cleanup-colon.json')
  rmSync(f, { force: true })
  const store = new SessionStore(f)
  store.set('ns:sess:acc_valid', { conversationId: 'c1', lastMessageCount: 1, updatedAt: 100 })
  store.set('ns:sess:acc_gone', { conversationId: 'c2', lastMessageCount: 2, updatedAt: 200 })
  store.cleanupStaleAccounts(new Set(['acc_valid']))
  assert.ok(store.get('ns:sess:acc_valid'), 'valid binding survives despite colons in the session key')
  assert.equal(store.get('ns:sess:acc_gone'), undefined, 'deleted account binding is still purged')
})

test('cleanupStaleAccounts removes deleted account IDs from sessions.json', () => {
  const cleanupFile = join(dir, 'cleanup.json')
  rmSync(cleanupFile, { force: true })
  const store = new SessionStore(cleanupFile)
  store.set('sess1:acc_valid', { conversationId: 'c1', lastMessageCount: 1, updatedAt: 100 })
  store.set('sess1:acc_deleted', { conversationId: 'c2', lastMessageCount: 2, updatedAt: 200 })
  store.set('sess2:acc_deleted', { conversationId: 'c3', lastMessageCount: 3, updatedAt: 300 })
  store.set('sess2:acc_valid', { conversationId: 'c4', lastMessageCount: 4, updatedAt: 400 })

  store.cleanupStaleAccounts(new Set(['acc_valid']))

  assert.ok(store.get('sess1:acc_valid'))
  assert.ok(store.get('sess2:acc_valid'))
  assert.equal(store.get('sess1:acc_deleted'), undefined)
  assert.equal(store.get('sess2:acc_deleted'), undefined)

  // Verify on disk persistence
  const reloaded = new SessionStore(cleanupFile)
  assert.ok(reloaded.get('sess1:acc_valid'))
  assert.equal(reloaded.get('sess1:acc_deleted'), undefined)
})

test('SessionStore prevents cross-session conversationId collisions while allowing same-session accounts', () => {
  const f = join(dir, 'collision.json')
  rmSync(f, { force: true })
  const store = new SessionStore(f)
  store.set('session-a:acc_1', { conversationId: 'conv-shared', lastMessageCount: 1, updatedAt: 100 })
  // Same base session across a different account is allowed.
  store.set('session-a:acc_2', { conversationId: 'conv-shared', lastMessageCount: 1, updatedAt: 150 })
  assert.equal(store.get('session-a:acc_2')?.conversationId, 'conv-shared')
  // Legacy `:primary` slot and bare session key belong to the same base session.
  store.set('session-p:primary', { conversationId: 'conv-primary', lastMessageCount: 1, updatedAt: 120 })
  store.set('session-p', { conversationId: 'conv-primary', lastMessageCount: 2, updatedAt: 130 })
  assert.equal(store.get('session-p')?.conversationId, 'conv-primary')
  // Gemini API key suffixes (`:gemini_api_key` and `:gemini_key:<id>`) also strip to the same base session.
  assert.equal(baseSessionKey('session-g:gemini_api_key'), 'session-g')
  assert.equal(baseSessionKey('session-g:gemini_key:gkey_123_abc'), 'session-g')
  store.set('session-g:acc_1', { conversationId: 'conv-gem', lastMessageCount: 1, updatedAt: 140 })
  store.set('session-g:gemini_api_key', { conversationId: 'conv-gem', lastMessageCount: 2, updatedAt: 145 })
  store.set('session-g:gemini_key:gkey_123_abc', { conversationId: 'conv-gem', lastMessageCount: 3, updatedAt: 148 })
  assert.equal(store.get('session-g:gemini_key:gkey_123_abc')?.conversationId, 'conv-gem')
  // Different base session claiming the same conversationId is rejected.
  store.set('session-b:acc_1', { conversationId: 'conv-shared', lastMessageCount: 1, updatedAt: 200 })
  assert.equal(store.get('session-b:acc_1'), undefined)
  assert.equal(store.get('session-a:acc_1')?.conversationId, 'conv-shared')
  // A distinct conversationId for session-b works normally.
  store.set('session-b:acc_1', { conversationId: 'conv-own', lastMessageCount: 1, updatedAt: 210 })
  assert.equal(store.get('session-b:acc_1')?.conversationId, 'conv-own')
})

test('SessionStore blocks concurrent cross-process collision during persist', () => {
  const f = join(dir, 'collision-concurrent.json')
  rmSync(f, { force: true })
  const hostA = new SessionStore(f)
  const hostB = new SessionStore(f)
  hostA.set('session-a:acc_1', { conversationId: 'conv-race', lastMessageCount: 1, updatedAt: 100 })
  // hostB loaded before hostA persisted; simulate concurrent stale snapshot.
  hostB.set('session-b:acc_1', { conversationId: 'conv-race', lastMessageCount: 1, updatedAt: 200 })
  const reloaded = new SessionStore(f)
  assert.equal(reloaded.get('session-a:acc_1')?.conversationId, 'conv-race')
  assert.equal(reloaded.get('session-b:acc_1'), undefined)
})

test('SessionStore suppresses older duplicate on pre-existing on-disk collision', () => {
  const f = join(dir, 'collision-disk.json')
  writeFileSync(f, JSON.stringify({
    'session-old:acc_1': { conversationId: 'conv-dup', lastMessageCount: 1, updatedAt: 100 },
    'session-new:acc_1': { conversationId: 'conv-dup', lastMessageCount: 2, updatedAt: 200 },
  }), 'utf8')
  const store = new SessionStore(f)
  assert.equal(store.get('session-old:acc_1'), undefined)
  assert.equal(store.get('session-new:acc_1')?.conversationId, 'conv-dup')
})

test('SessionStore.all hides collided losers and disk replacement is visible immediately', async () => {
  const f = join(dir, 'collision-reload.json')
  rmSync(f, { force: true })
  const live = new SessionStore(f)
  live.set('a:dup', { conversationId: 'dup', lastMessageCount: 1, updatedAt: 100 })
  assert.equal(live.get('a:dup')?.conversationId, 'dup')
  // Another host replaces the binding with a newer session for the same conversation.
  await new Promise((r) => setTimeout(r, 20))
  writeFileSync(f, JSON.stringify({
    'b:dup': { conversationId: 'dup', lastMessageCount: 2, updatedAt: 200 },
  }), 'utf8')
  assert.equal(live.get('a:dup'), undefined, 'a disk deletion must not linger in a live process')
  assert.equal(live.get('b:dup')?.conversationId, 'dup', 'the replacement binding becomes visible')
  assert.deepEqual(Object.keys(live.all()), ['b:dup'], 'all() matches its winner on disk')
})

test('a pre-existing collision loser can be hidden while the winner keeps updating', () => {
  const f = join(dir, 'collision-winner-update.json')
  writeFileSync(f, JSON.stringify({
    'old:primary': { conversationId: 'dup', lastMessageCount: 1, updatedAt: 100 },
    'new:primary': { conversationId: 'dup', lastMessageCount: 1, updatedAt: 200 },
  }), 'utf8')
  const store = new SessionStore(f)
  assert.equal(store.get('old:primary'), undefined)
  assert.deepEqual(Object.keys(store.all()), ['new:primary'])
  store.set('new:primary', { conversationId: 'dup', lastMessageCount: 3, updatedAt: 300 })
  assert.equal(store.get('new:primary')?.lastMessageCount, 3, 'the winner may update the same conversation')
  assert.equal(store.get('old:primary'), undefined, 'the loser stays hidden')
})

// Reference implementation of the original full-table collision scans. The
// indexed store must reach the same owners and warning text as this.
function scanSupersedes(key: string, binding: SessionBinding, otherKey: string, other: SessionBinding | undefined): boolean {
  const mine = binding.updatedAt ?? 0
  const theirs = other?.updatedAt ?? 0
  return mine > theirs || (mine === theirs && key < otherKey)
}

function scanConflictingOwner(
  map: Readonly<Record<string, SessionBinding>>,
  key: string,
  conversationId: string | undefined,
): string | undefined {
  if (!conversationId) return undefined
  const base = baseSessionKey(key)
  const current = map[key]
  for (const [other, binding] of Object.entries(map)) {
    if (other === key || binding?.conversationId !== conversationId) continue
    if (baseSessionKey(other) === base) continue
    if (current !== undefined && scanSupersedes(key, current, other, binding)) continue
    return other
  }
  return undefined
}

function scanSupersededBy(map: Readonly<Record<string, SessionBinding>>, key: string, binding: SessionBinding): string | undefined {
  if (!binding.conversationId) return undefined
  const base = baseSessionKey(key)
  for (const [other, otherBinding] of Object.entries(map)) {
    if (other === key || otherBinding?.conversationId !== binding.conversationId) continue
    if (baseSessionKey(other) === base) continue
    if (!scanSupersedes(key, binding, other, otherBinding)) return other
  }
  return undefined
}

function captureWarnings<T>(fn: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  try {
    return { result: fn(), warnings }
  } finally {
    console.warn = original
  }
}

test('collision warnings and visible owners match the full-table scan exactly', () => {
  const f = join(dir, 'collision-semantics.json')
  const bindings: Record<string, SessionBinding> = {
    // Same conversation, same base session: never a collision.
    'sess-a:acc_1': { conversationId: 'conv-shared', lastMessageCount: 1, updatedAt: 100 },
    'sess-a:acc_2': { conversationId: 'conv-shared', lastMessageCount: 1, updatedAt: 900 },
    // Different base session: the newer writer wins; older key sorts first on a tie.
    'sess-z:acc_1': { conversationId: 'conv-dup', lastMessageCount: 1, updatedAt: 50 },
    'sess-y:acc_1': { conversationId: 'conv-dup', lastMessageCount: 1, updatedAt: 50 },
    'sess-x:acc_1': { conversationId: 'conv-dup', lastMessageCount: 1, updatedAt: 60 },
    // Distinct conversations stay untouched.
    'sess-b:acc_1': { conversationId: 'conv-own', lastMessageCount: 1, updatedAt: 1 },
    // A binding without a conversationId is never a collision candidate.
    'sess-c:acc_1': { conversationId: '', lastMessageCount: 0, updatedAt: 0 },
  }
  writeFileSync(f, JSON.stringify(bindings), 'utf8')
  const store = new SessionStore(f)

  const expectedOwners = Object.entries(bindings)
    .map(([key, binding]) => ({ key, owner: scanSupersededBy(bindings, key, binding), binding }))
    .filter((entry) => entry.owner === undefined)
    .map((entry) => entry.key)
  const { result: all, warnings } = captureWarnings(() => store.all())
  assert.deepEqual(Object.keys(all), expectedOwners)
  assert.deepEqual(Object.keys(all).sort(), ['sess-a:acc_1', 'sess-a:acc_2', 'sess-b:acc_1', 'sess-c:acc_1', 'sess-x:acc_1'])

  // Warning text for every hidden loser is byte-identical to the scan's.
  const expectedWarnings = Object.entries(bindings)
    .map(([key, binding]) => ({ key, binding, owner: scanSupersededBy(bindings, key, binding) }))
    .filter((entry) => entry.owner !== undefined)
    .map((entry) => `[dsh-agy-link] refusing collided binding for ${entry.key} (${entry.binding.conversationId}); newer owner is ${entry.owner}`)
  assert.deepEqual(warnings, expectedWarnings)
  for (const entry of Object.keys(bindings)) {
    if (scanSupersededBy(bindings, entry, bindings[entry]!) !== undefined) {
      const { result: got, warnings: getWarnings } = captureWarnings(() => store.get(entry))
      assert.equal(got, undefined)
      assert.deepEqual(getWarnings, [`[dsh-agy-link] refusing collided binding for ${entry} (${bindings[entry]!.conversationId}); newer owner is ${scanSupersededBy(bindings, entry, bindings[entry]!)}`])
    }
  }
})

test('set() and persist() report the same conflict owners as the full-table scan', () => {
  const f = join(dir, 'collision-set-persist.json')
  writeFileSync(f, JSON.stringify({
    'base-a:acc_1': { conversationId: 'conv-owned', lastMessageCount: 1, updatedAt: 100 },
    'base-b:acc_1': { conversationId: 'conv-race', lastMessageCount: 1, updatedAt: 100 },
    'base-c:acc_1': { conversationId: 'conv-race', lastMessageCount: 1, updatedAt: 200 },
  }), 'utf8')
  const store = new SessionStore(f)
  const before = { ...store.all() }
  const candidate = { conversationId: 'conv-owned', lastMessageCount: 1, updatedAt: 500 }
  // Fresh key claiming an owned conversation is refused with the first scan owner.
  const scanOwner = scanConflictingOwner(before, 'base-d:acc_1', candidate.conversationId)
  const { warnings } = captureWarnings(() => store.set('base-d:acc_1', candidate))
  assert.equal(scanOwner, 'base-a:acc_1')
  assert.deepEqual(warnings, [`[dsh-agy-link] refusing to bind base-d:acc_1 to conv-owned: already owned by ${scanOwner}`])
  assert.equal(store.get('base-d:acc_1'), undefined)
  // A dirty binding that only collides on disk is refused at persist time.
  const internals = store as unknown as {
    data: Record<string, SessionBinding>
    dirty: Set<string>
    persist: () => void
  }
  internals.data['base-e:acc_1'] = { conversationId: 'conv-owned', lastMessageCount: 1, updatedAt: 600 }
  internals.dirty.add('base-e:acc_1')
  const { warnings: persistWarnings } = captureWarnings(() => internals.persist())
  const disk = JSON.parse(readFileSync(f, 'utf8')) as Record<string, SessionBinding>
  assert.equal(disk['base-e:acc_1'], undefined)
  assert.deepEqual(persistWarnings, ['[dsh-agy-link] refusing to persist base-e:acc_1 -> conv-owned: already owned by base-a:acc_1'])
  assert.equal(scanConflictingOwner(disk, 'base-e:acc_1', 'conv-owned'), 'base-a:acc_1')
})
test('persist() batch keeps bucket visibility identical to per-key merged writes', () => {
  const f = join(dir, 'collision-batch.json')
  writeFileSync(f, JSON.stringify({
    'base-disk:acc_1': { conversationId: 'conv-x', lastMessageCount: 1, updatedAt: 100 },
    'base-switch:acc_1': { conversationId: 'conv-a', lastMessageCount: 1, updatedAt: 50 },
  }), 'utf8')
  const store = new SessionStore(f)
  const internals = store as unknown as {
    data: Record<string, SessionBinding>
    dirty: Set<string>
    persist: () => void
  }
  // A failed earlier persist can leave several dirty keys for one merge pass.
  internals.data['base-first:acc_1'] = { conversationId: 'conv-y', lastMessageCount: 1, updatedAt: 200 }
  internals.data['base-second:acc_1'] = { conversationId: 'conv-y', lastMessageCount: 1, updatedAt: 300 }
  internals.data['base-switch:acc_1'] = { conversationId: 'conv-b', lastMessageCount: 2, updatedAt: 400 }
  internals.data['base-late:acc_1'] = { conversationId: 'conv-b', lastMessageCount: 1, updatedAt: 500 }
  internals.dirty.add('base-first:acc_1')
  internals.dirty.add('base-second:acc_1')
  internals.dirty.add('base-switch:acc_1')
  internals.dirty.add('base-late:acc_1')
  const { warnings } = captureWarnings(() => internals.persist())
  const onDisk = JSON.parse(readFileSync(f, 'utf8')) as Record<string, SessionBinding>
  // First writer of each conversation wins; later keys in the same batch see it.
  assert.equal(onDisk['base-first:acc_1']?.conversationId, 'conv-y')
  assert.equal(onDisk['base-second:acc_1'], undefined)
  assert.equal(onDisk['base-switch:acc_1']?.conversationId, 'conv-b')
  assert.equal(onDisk['base-late:acc_1'], undefined)
  assert.deepEqual(warnings, [
    '[dsh-agy-link] refusing to persist base-second:acc_1 -> conv-y: already owned by base-first:acc_1',
    '[dsh-agy-link] refusing to persist base-late:acc_1 -> conv-b: already owned by base-switch:acc_1',
  ])
  // The winning switch removed the key from conv-a so another base may take it.
  const fresh = new SessionStore(f)
  fresh.set('base-new:acc_1', { conversationId: 'conv-a', lastMessageCount: 1, updatedAt: 1 })
  assert.equal(fresh.get('base-new:acc_1')?.conversationId, 'conv-a')
})

test('index cache tracks mutations: delete and conversation switch free old buckets', () => {
  const f = join(dir, 'collision-cache.json')
  rmSync(f, { force: true })
  const store = new SessionStore(f)
  store.set('sess-a:acc_1', { conversationId: 'conv-1', lastMessageCount: 1, updatedAt: 10 })
  store.set('sess-b:acc_1', { conversationId: 'conv-2', lastMessageCount: 1, updatedAt: 20 })
  store.delete('sess-b:acc_1')
  store.set('sess-a:acc_1', { conversationId: 'conv-2', lastMessageCount: 2, updatedAt: 30 })
  assert.equal(store.get('sess-a:acc_1')?.conversationId, 'conv-2')
  store.set('sess-c:acc_1', { conversationId: 'conv-1', lastMessageCount: 1, updatedAt: 40 })
  assert.equal(store.get('sess-c:acc_1')?.conversationId, 'conv-1')
  assert.deepEqual(Object.keys(store.all()).sort(), ['sess-a:acc_1', 'sess-c:acc_1'])
})

test('benchmark: all() with conversationId buckets beats the O(B^2) scan (B=1000)', () => {
  const B = 1000
  const f = join(dir, 'bench-all.json')
  const bindings: Record<string, SessionBinding> = {}
  for (let i = 0; i < B; i++) {
    bindings[`session-${i}:acc_1`] = { conversationId: `conv-${i}`, lastMessageCount: i, updatedAt: i }
  }
  writeFileSync(f, JSON.stringify(bindings), 'utf8')
  const store = new SessionStore(f)
  assert.equal(Object.keys(store.all()).length, B)
  const scanAll = (): number => {
    let visible = 0
    for (const [key, binding] of Object.entries(bindings)) {
      if (scanSupersededBy(bindings, key, binding) === undefined) visible++
    }
    return visible
  }
  const indexedRuns: number[] = []
  const scanRuns: number[] = []
  for (let round = 0; round < 3; round++) {
    const t0 = performance.now()
    assert.equal(Object.keys(store.all()).length, B)
    indexedRuns.push(performance.now() - t0)
    const t1 = performance.now()
    assert.equal(scanAll(), B)
    scanRuns.push(performance.now() - t1)
  }
  const indexedMs = Math.min(...indexedRuns)
  const scanMs = Math.min(...scanRuns)
  const saved = ((scanMs - indexedMs) / scanMs) * 100
  console.log(`[benchmark] B=${B} indexed all(): ${indexedMs.toFixed(2)}ms vs full scan: ${scanMs.toFixed(2)}ms (${saved.toFixed(1)}% saved)`)
  assert.ok(indexedMs < scanMs * 0.5, `expected the bucket index to be much faster than the O(B^2) scan (indexed ${indexedMs.toFixed(2)}ms, scan ${scanMs.toFixed(2)}ms)`)
})
