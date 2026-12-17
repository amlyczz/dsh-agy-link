import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineAgyAskTool } from '../../src/host/ask-tool.ts'
import { resolveConfig } from '../../src/common/config.ts'
import { defaultConfig, type PluginConfig } from '../../src/common/types.ts'
import type { Catalog } from '../../src/domain/models/parse.ts'

const catalog: Catalog = {
  source: 'fallback',
  discoveredAt: 0,
  models: [
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: null },
  ],
}

test('askDefaultEffort is empty by default and every layer can set it', () => {
  assert.equal(defaultConfig().askDefaultEffort, '')
  assert.equal(resolveConfig({ askDefaultEffort: 'low' }, {}, {}).askDefaultEffort, 'low')
  assert.equal(resolveConfig({}, {}, { askDefaultEffort: 'medium' }).askDefaultEffort, 'medium')
  assert.equal(resolveConfig({ askDefaultEffort: 'low' }, { DSH_AGY_ASK_DEFAULT_EFFORT: '' }, {}).askDefaultEffort, '', 'env wins last')
})

test('agy_ask uses askDefaultEffort only when the call names no level', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ask-effort-'))
  const fakeBin = join(dir, 'fake-ask-agy.mjs')
  const logFile = join(dir, 'invocations.jsonl')
  writeFileSync(fakeBin, [
    'import { appendFileSync } from "node:fs"',
    'appendFileSync(process.env.FAKE_ASK_LOG, JSON.stringify(process.argv.slice(2)) + "\\n")',
    'console.log(JSON.stringify({ event: "result", result: { conversation_id: "c-ask", status: "OK", response: "ok" } }))',
  ].join('\n'))
  const prevLog = process.env.FAKE_ASK_LOG
  process.env.FAKE_ASK_LOG = logFile
  t.after(() => {
    if (prevLog === undefined) delete process.env.FAKE_ASK_LOG
    else process.env.FAKE_ASK_LOG = prevLog
    rmSync(dir, { recursive: true, force: true })
  })

  const efforts = async (cfgPatch: Partial<PluginConfig>, args: Record<string, unknown>): Promise<string | null> => {
    writeFileSync(logFile, '')
    const cfg: PluginConfig = { ...defaultConfig(), agyBin: fakeBin, workspaceRoot: dir, timeoutMs: 10_000, mcpBridge: false, ...cfgPatch }
    const tool = defineAgyAskTool({ cfg: () => cfg, bin: () => fakeBin, catalog: () => catalog } as never) as unknown as {
      execute: (a: Record<string, unknown>, exec: { signal: AbortSignal }) => Promise<string>
    }
    await tool.execute({ prompt: 'x', ...args }, { signal: new AbortController().signal })
    const argv = JSON.parse(readFileSync(logFile, 'utf8').trim().split('\n')[0]!) as string[]
    const at = argv.indexOf('--effort')
    const modelAt = argv.indexOf('--model')
    assert.ok(modelAt >= 0 && argv[modelAt + 1], 'outgoing --model must be populated')
    return at < 0 ? null : argv[at + 1]!
  }

  assert.equal(await efforts({}, { model: 'flash' }), 'high', 'unset: the shared high-first default')
  assert.equal(await efforts({ askDefaultEffort: 'low' }, { model: 'flash' }), 'low')
  assert.equal(await efforts({ askDefaultEffort: 'low', defaultEffort: 'medium' }, { model: 'flash' }), 'low', 'wins over defaultEffort for agy_ask')
  assert.equal(await efforts({ askDefaultEffort: 'low' }, { model: 'flash', effort: 'high' }), 'high', 'an explicit effort argument wins')
  assert.equal(await efforts({ askDefaultEffort: 'low' }, { model: 'gemini medium' }), 'medium', 'a level in the model word wins')
  assert.equal(await efforts({ askDefaultEffort: 'ultra', defaultEffort: 'medium' }, { model: 'flash' }), 'medium', 'a level the model does not offer falls back to defaultEffort')
  assert.equal(await efforts({ askDefaultEffort: 'low' }, { model: 'claude' }), null, 'fixed-effort models get no flag')
})
