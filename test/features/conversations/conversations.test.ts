// Regression tests for agy 1.5.20 `conversations <list|clean|compact>` service,
// `/agy conversations` command handler, and HTTP storage routes.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig } from '../../../src/common/types.ts'
import {
  cleanAgyConversations,
  compactAgyConversations,
  isValidConversationId,
  isValidDurationArg,
  isValidMinSizeArg,
  listAgyConversations,
  parseConversationsList,
  type ConversationsRunnerDeps,
} from '../../../src/features/conversations/service.ts'
import { dispatchCommand } from '../../../src/host/commands/registry.ts'
import type { CommandDeps } from '../../../src/host/commands/command-context.ts'
import { fakeReq, invoke, setup } from '../../transport/http-contract-helpers.ts'

function fakeDeps(
  run: NonNullable<ConversationsRunnerDeps['run']>,
): ConversationsRunnerDeps {
  return {
    bin: () => 'agy',
    cfg: () => defaultConfig(),
    run,
  }
}

test('parseConversationsList parses summary header and tabular rows', () => {
  const sample = [
    'Saved conversations: 456 (total 3.03 GB)',
    '',
    'ID                                    SIZE      MODIFIED          STATUS  TITLE',
    'd21f12a7-1e93-412b-a1b7-b272e90caa50  329.7 MB  2026-11-28 17:15  idle    Bad Bunny Pizza Great Escape',
    '9481a9e4-7d8b-4f94-9200-151444a8bbc3  160.7 MB  2026-11-28 17:18  active  Review Session',
    '',
    'Showing 2 of 456 conversations (use --limit 0 to show all).',
  ].join('\n')

  const parsed = parseConversationsList(sample)
  assert.equal(parsed.totalCount, 456)
  assert.equal(parsed.totalSize, '3.03 GB')
  assert.equal(parsed.items.length, 2)
  assert.deepEqual(parsed.items[0], {
    id: 'd21f12a7-1e93-412b-a1b7-b272e90caa50',
    size: '329.7 MB',
    modified: '2026-11-28 17:15',
    status: 'idle',
    title: 'Bad Bunny Pizza Great Escape',
  })
  assert.equal(parsed.items[1]?.status, 'active')
})

test('conversation argument validators accept valid values and reject traversal/flags', () => {
  assert.equal(isValidConversationId('d21f12a7-1e93-412b-a1b7-b272e90caa50'), true)
  assert.equal(isValidConversationId('--help'), false)
  assert.equal(isValidConversationId('../etc'), false)
  assert.equal(isValidDurationArg('30d'), true)
  assert.equal(isValidDurationArg('2w'), true)
  assert.equal(isValidDurationArg('30days'), false)
  assert.equal(isValidMinSizeArg('50MB'), true)
  assert.equal(isValidMinSizeArg('1.5 GB'), true)
  assert.equal(isValidMinSizeArg('50XB'), false)
})

test('listAgyConversations, cleanAgyConversations, and compactAgyConversations forward validated args', async () => {
  const calls: string[][] = []
  const deps = fakeDeps(async (_bin, args) => {
    calls.push([...args])
    return {
      code: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      capped: false,
      stdout: 'Saved conversations: 1 (total 12 MB)\nID SIZE MODIFIED STATUS TITLE\nabc-1 12 MB 2026-12-01 10:00 idle Test',
      stderrTail: '',
      durationMs: 10,
    }
  })

  const listed = await listAgyConversations(deps, { limit: 10, sort: 'age' })
  assert.equal(listed.ok, true)
  assert.deepEqual(calls[0], ['conversations', 'list', '--limit', '10', '--sort', 'age'])

  // Missing filter criteria is refused before spawning agy.
  const emptyClean = await cleanAgyConversations(deps, { dryRun: true })
  assert.equal(emptyClean.ok, false)
  assert.match(emptyClean.error ?? '', /specify ids, olderThan, minSize, or keepRecent/)

  // clean defaults to --dry-run unless dryRun: false.
  const dryClean = await cleanAgyConversations(deps, { olderThan: '30d', minSize: '50 MB', keepRecent: 5 })
  assert.equal(dryClean.ok, true)
  assert.equal(dryClean.dryRun, true)
  assert.deepEqual(calls[1], ['conversations', 'clean', '--dry-run', '--keep-recent', '5', '--min-size', '50MB', '--older-than', '30d'])

  const applyClean = await cleanAgyConversations(deps, { dryRun: false, ids: ['abc-1'] })
  assert.equal(applyClean.ok, true)
  assert.equal(applyClean.dryRun, false)
  assert.deepEqual(calls[2], ['conversations', 'clean', '--yes', 'abc-1'])

  const badClean = await cleanAgyConversations(deps, { ids: ['../evil'] })
  assert.equal(badClean.ok, false)

  const compacted = await compactAgyConversations(deps, { undo: true, ids: ['abc-1'] })
  assert.equal(compacted.ok, true)
  assert.deepEqual(calls[3], ['conversations', 'compact', '--yes', '--undo', 'abc-1'])
})

test('/agy conversations command dispatches list, clean, compact, and help', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-conv-cmd-'))
  try {
    const fakeBin = join(dir, 'fake-agy.mjs')
    writeFileSync(
      fakeBin,
      [
        'const args = process.argv.slice(2);',
        'if (args[1] === "list") { console.log("Saved conversations: 1 (total 5.0 MB)\\nc1 5.0 MB 2026-12-01 12:00 idle Demo"); }',
        'else { console.log("ok: " + args.join(" ")); }',
      ].join('\n'),
      'utf8',
    )
    const deps: CommandDeps = {
      cfg: () => defaultConfig(),
      bin: () => fakeBin,
      version: () => '1.5.20',
      auth: () => null,
      catalog: () => ({} as never),
      store: () => ({} as never),
      lastRun: () => null,
      setOverride: () => {},
      runDoctor: async () => '',
    }

    const helpRes = await dispatchCommand(deps, { sub: 'conversations', arg: 'help', parts: ['conversations', 'help'], raw: '/agy conversations help' })
    assert.equal(helpRes.kind, 'success')
    assert.match(helpRes.text ?? '', /\/agy conversations list/)

    const listRes = await dispatchCommand(deps, { sub: 'convs', arg: 'list', parts: ['convs', 'list'], raw: '/agy convs list' })
    assert.equal(listRes.kind, 'success')
    assert.match(listRes.text ?? '', /Saved agy Conversations/)
    assert.match(listRes.text ?? '', /c1/)

    const cleanRes = await dispatchCommand(deps, {
      sub: 'conversations',
      arg: 'clean',
      parts: ['conversations', 'clean', '--older-than', '30d'],
      raw: '/agy conversations clean --older-than 30d',
    })
    assert.equal(cleanRes.kind, 'success')
    assert.match(cleanRes.text ?? '', /Dry Run/)
    assert.match(cleanRes.text ?? '', /--dry-run/)

    const compactRes = await dispatchCommand(deps, {
      sub: 'conversations',
      arg: 'compact',
      parts: ['conversations', 'compact', '--dry-run', 'c1'],
      raw: '/agy conversations compact --dry-run c1',
    })
    assert.equal(compactRes.kind, 'success')
    assert.match(compactRes.text ?? '', /Compact \(Dry Run\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTTP /conversations routes enforce GET/POST methods and validate request payloads', async () => {
  const s = setup()
  const listRoute = s.route('/plugins/agy-link/conversations/list')
  const cleanRoute = s.route('/plugins/agy-link/conversations/clean')
  const compactRoute = s.route('/plugins/agy-link/conversations/compact')

  const badListMethod = await invoke(listRoute, fakeReq('POST', '/'))
  assert.equal(badListMethod.status(), 405)
  assert.deepEqual(badListMethod.json(), { error: 'GET only' })

  const badCleanMethod = await invoke(cleanRoute, fakeReq('GET', '/'))
  assert.equal(badCleanMethod.status(), 405)
  assert.deepEqual(badCleanMethod.json(), { error: 'POST only' })

  const badCompactMethod = await invoke(compactRoute, fakeReq('GET', '/'))
  assert.equal(badCompactMethod.status(), 405)

  const badCleanIds = await invoke(cleanRoute, fakeReq('POST', '/', { ids: 'not-array' }))
  assert.equal(badCleanIds.status(), 400)

  const badCompactIds = await invoke(compactRoute, fakeReq('POST', '/', { ids: [42] }))
  assert.equal(badCompactIds.status(), 400)

  const noBinList = await invoke(listRoute, fakeReq('GET', '/?limit=10&sort=age'))
  assert.equal(noBinList.status(), 502)
  assert.equal((noBinList.json() as { error?: string }).error, 'agy binary not found')
})
