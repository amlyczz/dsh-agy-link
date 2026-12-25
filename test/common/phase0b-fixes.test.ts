// Regression tests for Phase 0-B runtime/config/schema/client P0 fixes.
import assert from 'node:assert/strict'
import { test } from 'node:test'
// @ts-expect-error jsdom ships no bundled .d.ts
import { JSDOM } from 'jsdom'
import { resolveConfig } from '../../src/common/config.ts'
import { DEFAULT_FALLBACK_MODELS } from '../../src/common/model-lineup.ts'
import { enforceArrayItems, findArraysMissingItems, sanitizeMcpSchema } from '../../src/host/mcp-schema.ts'
import { resolveAttemptEffort } from '../../src/provider/effort-policy.ts'
import { scanAndEnhanceDecisions } from '../../src/client/decisions.ts'
import { defaultConfig } from '../../src/common/types.ts'

test('Phase 0-B: DSH_AGY_PROMPT_MAX_BYTES works independently of DSH_AGY_CONTEXT_WINDOW', () => {
  const cfg = resolveConfig({}, { DSH_AGY_PROMPT_MAX_BYTES: '64000' }, {})
  assert.equal(cfg.promptMaxBytes, 64_000)

  // Explicit empty string in runtime overrides clears a non-empty entry setting.
  const cleared = resolveConfig({ agent: 'reviewer', agySettings: '{"a":1}' }, {}, { agent: '', agySettings: '' })
  assert.equal(cleared.agent, '')
  assert.equal(cleared.agySettings, '')
})

test('Phase 0-B: enforceArrayItems and findArraysMissingItems do not corrupt a tool parameter named "items"', () => {
  const schema = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: { type: 'string' },
      },
      type: {
        type: 'string',
      },
      brokenArr: {
        type: 'array',
      },
    },
    required: ['items'],
  }

  assert.deepEqual(findArraysMissingItems(schema), ['properties.brokenArr'])
  const sanitized = enforceArrayItems(sanitizeMcpSchema(schema))
  const props = sanitized.properties as Record<string, unknown>
  assert.deepEqual(props.type, { type: 'string' }, 'properties.type must remain the parameter schema, not "array"')
  assert.deepEqual((props.brokenArr as Record<string, unknown>).items, { type: 'string' })
  assert.deepEqual(findArraysMissingItems(sanitized), [])
})

test('Phase 0-B: DEFAULT_FALLBACK_MODELS includes gemini-4-hydrogen xhigh and orchestrator variants', () => {
  const hydrogen = DEFAULT_FALLBACK_MODELS.find((m) => m.id === 'gemini-4-hydrogen')
  assert.ok(hydrogen?.efforts?.includes('xhigh'), 'gemini-4-hydrogen must include xhigh')
  assert.ok(DEFAULT_FALLBACK_MODELS.some((m) => m.id === 'gemini-pro-orchestrator-neon'))
  assert.ok(DEFAULT_FALLBACK_MODELS.some((m) => m.id === 'gemini-pro-orchestrator'))
  assert.equal(DEFAULT_FALLBACK_MODELS.some((m) => m.id === 'gemini-pro-orchestrator-argon'), false)
})

test('Phase 0-B: scanAndEnhanceDecisions detects streaming updates and p > strong decision headings', () => {
  const dom = new JSDOM('<!doctype html><html><body><div class="x_markdown_y"><p>Streaming intro...</p></div></body></html>')
  const prevDoc = globalThis.document
  ;(globalThis as unknown as { document: Document }).document = dom.window.document
  try {
    const md = dom.window.document.querySelector('div')!
    // First pass during early stream: no decisions yet.
    scanAndEnhanceDecisions()
    assert.equal(md.querySelectorAll('.agy-decision-container').length, 0)

    // Later stream chunk arrives with a `p > strong` decision heading + list.
    md.insertAdjacentHTML(
      'beforeend',
      '<p><strong>请您拍板：选择方案</strong></p><ol><li><strong>方案 A</strong>：保留现有接口</li><li><strong>方案 B</strong>：重构为新协议</li></ol>',
    )
    scanAndEnhanceDecisions()
    assert.equal(md.querySelectorAll('.agy-decision-container').length, 1)
    assert.equal(md.querySelectorAll('.agy-decision-chip').length, 2)
  } finally {
    ;(globalThis as unknown as { document: Document }).document = prevDoc
    dom.window.close()
  }
})

test('Phase 0-B: resolveAttemptEffort honours reasoningEffort for Claude 5.5 and Gemini', () => {
  const cfg = defaultConfig()
  const claudeEntry = { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'max'] }
  assert.equal(
    resolveAttemptEffort({
      model: 'claude-opus-5-5',
      cfg,
      entry: claudeEntry,
      requestedEffort: 'max',
      suppressEffort: false,
      pinLowEffort: false,
      isEffortUnsupported: () => false,
    }),
    'max',
  )
  assert.equal(
    resolveAttemptEffort({
      model: 'gemini-4-neon',
      cfg,
      entry: undefined,
      requestedEffort: 'high',
      suppressEffort: false,
      pinLowEffort: false,
      isEffortUnsupported: () => false,
    }),
    'high',
  )
})
