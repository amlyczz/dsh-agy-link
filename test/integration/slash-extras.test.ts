import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agySlashCommandDefinitions } from '../../src/host/agy-slash-commands.ts'
import { createOneShotModelGuard, createSessionExtraDirsStore } from '../../src/host/session-slash-state.ts'
import { resolveAttemptEffort } from '../../src/provider/effort-policy.ts'
import { defaultConfig } from '../../src/common/types.ts'
import type { CommandDeps } from '../../src/host/commands/shared.ts'
import type { Catalog } from '../../src/domain/models/parse.ts'

function makeCatalog(): Catalog {
  return {
    source: 'discovered',
    discoveredAt: Date.now(),
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] },
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['medium', 'high'] },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: null },
    ],
  }
}

function makeDeps(catalog: Catalog): CommandDeps {
  return {
    cfg: () => defaultConfig(),
    catalog: () => ({ get: () => catalog }),
    store: () => ({ get: () => ({ conversationId: 'conv-1', lastMessageCount: 3, updatedAt: Date.now(), model: 'gemini-4-neon', lastInputTokens: 1200 }) }),
    lastRun: () => ({ processOk: true, processCode: 'ok', toolErrors: [], durationMs: 500, model: 'gemini-4-neon', tokenSpeed: { lastTps: 45, avgTps: 42.5, outputTokens: 300, measuredSteps: 1, generatingMs: 7000 } }),
  } as unknown as CommandDeps
}

test('new direct slash commands /aworkflow, /aui, /aguide dispatch expected Antigravity commands', async () => {
  const followups: string[] = []
  const deps = makeDeps(makeCatalog())
  const defs = agySlashCommandDefinitions({ deps: () => deps, armForcedPlan: () => {} })
  const byName = new Map(defs.map((d) => [d.name, d]))

  const agent = {
    id: 'sess-1',
    options: { provider: 'antigravity', model: 'gemini-4-neon' },
    followup: (msg: { content: Array<{ type: string; text?: string }> }) => {
      followups.push(msg.content.find((b) => b.type === 'text')?.text ?? '')
    },
  }

  for (const [cmd, raw, expected] of [
    ['aworkflow', 'audit modules', '/run-workflow audit modules'],
    ['aui', 'pricing slider', '/generative_ui pricing slider'],
    ['aguide', 'how does swarm work', '/antigravity-guide how does swarm work'],
  ] as const) {
    const res = await byName.get(cmd)!.handler({
      commandId: cmd as never,
      agent: agent as never,
      rawInput: raw,
      attachments: [],
      signal: new AbortController().signal,
    })
    assert.equal(res.kind, 'success')
    assert.equal(followups.at(-1), expected)
  }
})

test('/amodel arms a one-shot override, clears on non-agy dispatch failure, and effort-policy falls back gracefully', async () => {
  const cat = makeCatalog()
  const deps = makeDeps(cat)
  const guard = createOneShotModelGuard()
  const followups: string[] = []
  const defs = agySlashCommandDefinitions({
    deps: () => deps,
    armForcedPlan: () => {},
    armOneShotModel: guard.arm,
    clearOneShotModel: guard.clear,
  })
  const amodel = defs.find((d) => d.name === 'amodel')!

  // List subcommand works without mutating state
  const listRes = await amodel.handler({
    commandId: 'amodel' as never,
    agent: { id: 'sess-2', options: { provider: 'antigravity' } } as never,
    rawInput: 'list',
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(listRes.kind, 'success')
  assert.ok(String((listRes as { text?: string }).text).includes('gemini-4-carbon'))

  // Rejected on non-agy provider and clears the armed slot
  const rejected = await amodel.handler({
    commandId: 'amodel' as never,
    agent: { id: 'sess-2', options: { provider: 'deepseek' }, followup: () => {} } as never,
    rawInput: 'carbon check this',
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(rejected.kind, 'error')
  assert.equal(guard.consume('sess-2'), null, 'failed dispatch must clear armed one-shot model')

  // Valid agy session arms one-shot override and consumes once
  const okRes = await amodel.handler({
    commandId: 'amodel' as never,
    agent: {
      id: 'sess-2',
      options: { provider: 'antigravity', model: 'gemini-4-neon' },
      followup: (msg: { content: Array<{ type: string; text?: string }> }) => {
        followups.push(msg.content.find((b) => b.type === 'text')?.text ?? '')
      },
    } as never,
    rawInput: 'carbon review this diff',
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(okRes.kind, 'success')
  assert.equal(followups[0], 'review this diff')
  assert.equal(guard.consume('sess-2'), 'gemini-4-carbon')
  assert.equal(guard.consume('sess-2'), null, 'override is strictly one-shot')

  // Effort fallback when one-shot target model does not support the session effort
  const cfg = { ...defaultConfig(), defaultEffort: 'high' as const }
  const carbonEntry = cat.models[1]!
  const claudeEntry = cat.models[2]!
  assert.equal(
    resolveAttemptEffort({
      model: 'gemini-4-carbon',
      cfg,
      entry: carbonEntry,
      requestedEffort: 'low',
      suppressEffort: false,
      pinLowEffort: false,
      isOneShotOverride: true,
      isEffortUnsupported: () => false,
    }),
    'high',
  )
  assert.equal(
    resolveAttemptEffort({
      model: 'claude-sonnet-4-6',
      cfg,
      entry: claudeEntry,
      requestedEffort: 'medium',
      suppressEffort: false,
      pinLowEffort: false,
      isOneShotOverride: true,
      isEffortUnsupported: () => false,
    }),
    undefined,
  )
})

test('/aadddir manages session extra directories and /acontext reports session breakdown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-aadddir-'))
  const store = createSessionExtraDirsStore()
  const deps = makeDeps(makeCatalog())
  const defs = agySlashCommandDefinitions({
    deps: () => deps,
    armForcedPlan: () => {},
    extraDirsStore: store,
  })
  const aadddir = defs.find((d) => d.name === 'aadddir')!
  const acontext = defs.find((d) => d.name === 'acontext')!

  const agent = {
    id: 'sess-ctx-1',
    options: { provider: 'antigravity', model: 'gemini-4-neon' },
    session: {
      header: { cwd: tmpdir() },
      messages: [
        { role: 'user', content: 'hello world' },
        { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] },
        { role: 'tool', content: 'output payload' },
      ],
    },
  }

  const addRes = await aadddir.handler({
    commandId: 'aadddir' as never,
    agent: agent as never,
    rawInput: dir,
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(addRes.kind, 'success')
  assert.deepEqual(store.list('sess-ctx-1'), [dir])

  const ctxRes = await acontext.handler({
    commandId: 'acontext' as never,
    agent: agent as never,
    rawInput: '',
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(ctxRes.kind, 'success')
  const ctxText = String((ctxRes as { text?: string }).text)
  assert.ok(ctxText.includes('gemini-4-neon'))
  assert.ok(ctxText.includes('3 total'))
  assert.ok(ctxText.includes(dir))

  const rmRes = await aadddir.handler({
    commandId: 'aadddir' as never,
    agent: agent as never,
    rawInput: `rm ${dir}`,
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(rmRes.kind, 'success')
  assert.deepEqual(store.list('sess-ctx-1'), [])
})
