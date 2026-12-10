import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AcpProcess } from '../../../src/features/acp/index.ts'
import { collectAdvertisedModelIds, collectAdvertisedModels } from '../../../src/features/acp/session-models.ts'
import { ModelCatalog } from '../../../src/host/models.ts'

test('collectAdvertisedModels extracts slugs and display labels across ACP shapes, deduping by slug', () => {
  const models = collectAdvertisedModels({
    models: {
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
        { id: 'gemini-4-carbon-medium', display_name: 'Gemini 4 Carbon (Medium)' },
        { modelId: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
        { modelId: 'claude-opus-5-5-high', title: 'Claude Opus 5.5 (High)' },
        { modelId: 'gemini-pro-orchestrator-neon' },
        'gemini-pro-orchestrator',
        // Duplicate slug after labeled entry must not downgrade the readable label;
        // duplicate slug after bare entry should upgrade when a label arrives.
        { modelId: 'gemini-4-neon-high', name: 'gemini-4-neon-high' },
        { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        // Blank / malformed entries are skipped safely.
        '',
        null,
        {},
        { modelId: '   ', name: 'Blank' },
      ],
    },
  })

  assert.deepEqual(models, [
    { slug: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { slug: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
    { slug: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
    { slug: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
    { slug: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { slug: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { slug: 'gemini-pro-orchestrator', label: 'gemini-pro-orchestrator' },
  ])
})

test('collectAdvertisedModelIds keeps returning the exact Set of advertised slugs', () => {
  const ids = collectAdvertisedModelIds({
    models: {
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        'gemini-pro-orchestrator',
      ],
    },
  })
  assert.deepEqual([...ids], ['gemini-4-neon-high', 'gemini-pro-orchestrator'])
})

test('AcpProcess.advertisedModels propagates display labels into ModelCatalog.ingestAcpModels', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-models-'))
  const bin = join(dir, 'mock-agy.mjs')
  writeFileSync(bin, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
  else if (msg.method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {
    sessionId: 'sess-1',
    models: { availableModels: [
      { modelId: 'gemini-5-nova-high', name: 'Gemini 5 Nova (High)' },
      { modelId: 'gemini-5-nova-low', name: 'Gemini 5 Nova (Low)' },
    ] },
  } }) + '\\n');
  else process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
});
`)
  chmodSync(bin, 0o755)
  const proc = new AcpProcess({ bin, cwd: dir, permissionMode: 'skip', preemptAutoUpdate: false })
  try {
    await proc.openSession({ cwd: dir, model: 'gemini-5-nova', mode: 'skip' })
    assert.deepEqual(proc.advertisedModels, [
      { slug: 'gemini-5-nova-high', label: 'Gemini 5 Nova (High)' },
      { slug: 'gemini-5-nova-low', label: 'Gemini 5 Nova (Low)' },
    ])
    const catalog = new ModelCatalog(async () => ({ stdout: '', stderr: '' }), [], 300_000)
    catalog.ingestAcpModels(proc.advertisedModels)
    const nova = catalog.get().models.find((m) => m.id === 'gemini-5-nova')
    assert.equal(nova?.name, 'Gemini 5 Nova')
    assert.deepEqual(nova?.efforts, ['low', 'high'])
  } finally {
    if (proc.isAlive()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000)
        timer.unref?.()
        proc.once('exit', () => { clearTimeout(timer); resolve() })
        proc.close()
      })
    } else {
      proc.close()
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})
