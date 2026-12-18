import test from 'node:test'
import assert from 'node:assert/strict'
import { cacheKey } from '../../../src/features/translation/records.ts'
import { buildTranslationPrompt, buildTranslationRequest, buildTranslationSetup } from '../../../src/features/translation/prompt.ts'
import { TranslationService } from '../../../src/features/translation/service.ts'
import { defaultConfig } from '../../../src/common/types.ts'

test('translateStyle default leaves all three translator prompts unchanged', () => {
  assert.equal(buildTranslationPrompt('text', 'zh', 4000, 's', 'default'), buildTranslationPrompt('text', 'zh', 4000, 's'))
  assert.equal(buildTranslationRequest('text', 'zh', 4000, 'default'), buildTranslationRequest('text', 'zh', 4000))
  assert.equal(
    buildTranslationSetup({ sessionId: 's', targetLanguage: 'zh', style: 'default' }),
    buildTranslationSetup({ sessionId: 's', targetLanguage: 'zh' }),
  )
  assert.doesNotMatch(buildTranslationPrompt('text', 'zh', 4000), /完全不懂技术的小白/)
})

test('spoken and structured styles write for non-technical readers in all three prompt forms', () => {
  for (const style of ['spoken', 'structured'] as const) {
    const forms = [
      buildTranslationPrompt('text', 'zh', 4000, 's', style),
      buildTranslationRequest('text', 'zh', 4000, style),
      buildTranslationSetup({ sessionId: 's', targetLanguage: 'zh', style }),
    ]
    for (const text of forms) {
      assert.match(text, /完全不懂技术的小白/)
      assert.match(text, style === 'structured' ? /一句话：/ : /不要标题|别写成标题/)
      if (style === 'spoken') assert.doesNotMatch(text, /一句话：/)
    }
    // The source text is still fenced and the setup keeps the session header.
    assert.match(forms[0]!, /<content>\ntext\n<\/content>/)
    assert.match(forms[1]!, /<content>\ntext\n<\/content>/)
    assert.match(forms[2]!, /DSH 会话 id：s/)
  }
})

test('the translation cache keeps one entry per style', () => {
  const keys = new Set(['default', 'spoken', 'structured'].map((style) => cacheKey('m', 'low', 'zh', 'same', style)))
  assert.equal(keys.size, 3)
  assert.equal(cacheKey('m', 'low', 'zh', 'same'), cacheKey('m', 'low', 'zh', 'same', 'default'))
})

test('switching the style re-translates and forwards the style to prompt, request and setup', async () => {
  const cfg = defaultConfig()
  const calls: Array<{ prompt: string; text?: string; setup?: string }> = []
  const service = new TranslationService({
    cfg: () => cfg,
    catalog: () => ({ source: 'fallback', discoveredAt: 0, models: [{ id: cfg.translateModel, name: 'test', efforts: ['low'] }] }),
    getSession: () => ({ id: 's', log: [] }),
    run: async (req) => { calls.push(req); return { ok: true, text: cfg.translateStyle, durationMs: 1 } },
    appendRecord: () => null,
    log: () => {},
  })
  const req = { text: 'same source', sessionId: 's' }
  assert.equal((await service.translate(req)).cached, false)
  assert.equal((await service.translate(req)).cached, true)
  cfg.translateStyle = 'structured'
  const structured = await service.translate(req)
  assert.equal(structured.cached, false)
  assert.equal(structured.text, 'structured')
  assert.equal(calls.length, 2)
  assert.doesNotMatch(calls[0]!.prompt, /一句话：/)
  assert.match(calls[1]!.prompt, /一句话：/)
  assert.match(calls[1]!.text!, /一句话：/)
  assert.match(calls[1]!.setup!, /一句话：/)
  cfg.translateStyle = 'default'
  assert.equal((await service.translate(req)).cached, true, 'the default-style result is still cached')
})
