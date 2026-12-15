// Issue #369: DSH 0.3 failed-image fallback emits `${failed} · ${alt}` spans
// for hybrid `</D:/...>` destinations. The client enhancer must recognise both
// the angle-bracketed path and the localized failure prefix to recover the card.
import { registerDomHooks, markdownWithImageSpan } from '../helpers/client-dom-harness.ts'
import { scanAndEnhanceImages } from '../../src/client/images/scanner.ts'
import assert from 'node:assert/strict'
import test from 'node:test'

registerDomHooks()

test('image enhancer recovers angle-bracketed leading-slash Windows images from failed alt spans', () => {
  const container = markdownWithImageSpan('![demo](</D:/work/project/preview.png>)', '图片无法预览 · demo')
  scanAndEnhanceImages()
  const card = container.querySelector('.agy-image-card') as HTMLElement
  assert.ok(card, 'local image card injected despite the localized failed-image prefix')
  const img = card.querySelector('.agy-image-thumb') as HTMLImageElement
  assert.ok(img.src.includes('path=D%3A%2Fwork%2Fproject%2Fpreview.png'), `normalized Windows path in ${img.src}`)
  assert.equal(img.alt, 'demo')
  assert.equal((container.querySelector('.imageAlt_abc') as HTMLElement).style.display, 'none')
})

test('image enhancer resolves bare leading-slash Windows images too', () => {
  const container = markdownWithImageSpan('![shot](/D:/work/project/shot.png)', 'shot')
  scanAndEnhanceImages()
  const img = container.querySelector('.agy-image-thumb') as HTMLImageElement | null
  assert.ok(img, 'local image card injected for (/D:/...)')
  assert.ok(img!.src.includes('path=D%3A%2Fwork%2Fproject%2Fshot.png'))
})
