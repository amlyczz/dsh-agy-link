import '../helpers/client-render.ts'
import { React, renderToStaticMarkup } from '../helpers/client-render.ts'
import test from 'node:test'
import assert from 'node:assert/strict'

import { effortLabel } from '../../src/common/reasoning.ts'
import { isOrchestratorRoleModel } from '../../src/common/orchestrator.ts'
import {
  orchestratorEffortOptions,
  orchestratorRoleModels,
  orchestratorRoleModelsFor,
  resolveDefaultOrchestratorEffort,
  resolveDefaultOrchestratorRoleModel,
  type EffortLabels,
} from '../../src/client/config-options.ts'
import { renderOrchestratorRows } from '../../src/client/sections/OrchestratorSettingsRows.ts'
import { zh } from '../../src/client/locales/zh.ts'
import { en } from '../../src/client/locales/en.ts'

const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement
const EFFORT_LABELS: EffortLabels = { auto: 'Auto', level: (id) => effortLabel(id) }

test('issue #204: the Planner/Executor dropdown reflects agy 1.6.1 roles and future-proofs new models', () => {
  const catalog = [
    { id: 'gemini-4-neon', name: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', name: 'Gemini Carbon', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-4-argon', name: 'Gemini Argon', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-helium', name: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  ]
  assert.deepEqual(
    orchestratorRoleModelsFor('planner', catalog).map((m) => m.id),
    ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'claude-opus-5-5'],
  )
  assert.deepEqual(
    orchestratorRoleModelsFor('executor', catalog).map((m) => m.id),
    ['gemini-4-neon', 'gemini-helium', 'gemini-4-hydrogen', 'claude-sonnet-5-5'],
  )
  // Effort suffixes and the agy/ prefix are presentation variants of the same id.
  assert.equal(isOrchestratorRoleModel('planner', 'gemini-4-neon-xhigh'), true)
  assert.equal(isOrchestratorRoleModel('planner', 'agy/gemini-4-neon-high'), true)
  assert.equal(isOrchestratorRoleModel('planner', 'claude-opus-5-5@default'), true)
  assert.equal(isOrchestratorRoleModel('executor', 'gemini-helium'), true)
  assert.equal(isOrchestratorRoleModel('executor', 'gemini-4-neon'), true)
  assert.equal(isOrchestratorRoleModel('planner', 'gemini-helium'), false)
  assert.equal(isOrchestratorRoleModel('planner', 'gemini-3.8-flash'), false)
  // Newly discovered modern models remain selectable before a plugin release.
  assert.equal(isOrchestratorRoleModel('executor', 'gemini-5-nova'), true)
  assert.equal(isOrchestratorRoleModel('planner', 'gemini-5-nova'), true)
  // Legacy/non-chat models remain excluded.
  assert.equal(isOrchestratorRoleModel('executor', 'gpt-oss-120b-medium'), false)
  assert.equal(isOrchestratorRoleModel('planner', 'claude-sonnet-4-6'), false)
  assert.equal(isOrchestratorRoleModel('executor', 'gemini-3.1-flash-image'), false)
  // The Btw dropdown is NOT role-scoped and keeps every worker model.
  assert.equal(orchestratorRoleModels(catalog).includes(catalog[7]!), true)
})

test('resolveDefaultOrchestratorRoleModel and resolveDefaultOrchestratorEffort mirror agy 1.6.1 defaults', () => {
  const catalog = [
    { id: 'gemini-4-neon', name: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', name: 'Gemini Carbon', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-helium', name: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
  ]
  assert.equal(resolveDefaultOrchestratorRoleModel('planner', catalog)?.id, 'gemini-4-neon')
  assert.equal(resolveDefaultOrchestratorRoleModel('executor', catalog)?.id, 'gemini-4-hydrogen')
  const withoutHydrogen = catalog.filter((m) => m.id !== 'gemini-4-hydrogen')
  assert.equal(resolveDefaultOrchestratorRoleModel('executor', withoutHydrogen)?.id, 'gemini-helium')

  assert.equal(resolveDefaultOrchestratorEffort({ id: 'm', efforts: ['low', 'medium', 'high', 'xhigh'] }), 'high')
  assert.equal(resolveDefaultOrchestratorEffort({ id: 'm', efforts: ['low', 'medium'] }), 'medium')
  assert.equal(resolveDefaultOrchestratorEffort({ id: 'm', efforts: [] }), undefined)
  assert.equal(resolveDefaultOrchestratorEffort(undefined), undefined)
})

test('client orchestratorRoleModels, orchestratorEffortOptions, and OrchestratorSettingsRows UI work across locales', () => {
  const catalog = [
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { id: 'gemini-4-neon', name: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-helium', name: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)', efforts: [] },
  ]
  assert.deepEqual(orchestratorRoleModels(catalog).map((m) => m.id), ['gemini-4-neon', 'gemini-helium', 'gemini-4-hydrogen', 'gpt-oss-120b-medium'])
  assert.deepEqual(orchestratorEffortOptions('', EFFORT_LABELS, '', catalog), [{ value: '', label: 'Auto' }])
  assert.deepEqual(
    orchestratorEffortOptions('', EFFORT_LABELS, '', catalog, catalog[3], (e) => `Default · ${e}`).map((o) => o.label),
    ['Default · High', 'Low', 'Medium', 'High', 'Extra'],
  )
  assert.deepEqual(orchestratorEffortOptions('', EFFORT_LABELS, 'gpt-oss-120b-medium', catalog), [{ value: '', label: 'Auto' }])
  assert.deepEqual(
    orchestratorEffortOptions('xhigh', EFFORT_LABELS, 'gemini-4-neon', catalog).map((o) => o.value),
    ['', 'low', 'medium', 'high', 'xhigh'],
  )

  for (const dict of [zh, en]) {
    const t = (key: string, params?: Record<string, unknown>) => {
      let s = (dict as Record<string, string>)[key] ?? key
      if (params) {
        for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v))
      }
      return s
    }
    const rows = renderOrchestratorRows(
      t as never,
      {
        orchestratorPlannerModel: '',
        orchestratorPlannerEffort: '',
        orchestratorExecutorModel: '',
        orchestratorExecutorEffort: '',
      },
      catalog,
      null,
      async () => undefined,
      EFFORT_LABELS,
    )
    const html = renderToStaticMarkup(createElement('div', null, ...rows))
    assert.ok(html.includes(dict['config.orchestratorPlanner']))
    assert.ok(html.includes(dict['config.orchestratorExecutor']))
    assert.equal(html.includes('gemini-pro-orchestrator-neon'), false, 'orchestrator slug must not offer itself as planner/executor')
    assert.ok(html.includes('gemini-4-neon'))
    assert.ok(html.includes('Gemini Helium'))
    assert.equal(html.includes('CLI --settings'), false, 'outdated CLI --settings hint removed')
    if (dict === zh) {
      assert.ok(html.includes('默认 · Gemini Neon'))
      assert.ok(html.includes('默认 · Gemini Hydrogen'))
      assert.ok(html.includes('默认 · High'))
      assert.equal(html.includes('上级'), false)
      assert.equal(html.includes('下级'), false)
    }
  }
})
