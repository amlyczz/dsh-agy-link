// Recovery for rewritten `/plugins/agy-link/media?path=...` markdown images
// when an initial 127.0.0.1 request fails (e.g. desktop `dsh-app://` 401 or
// remote tunnel) and DSH replaces the <img> with a failed-image alt span.
import { registerDomHooks, track, wait } from '../helpers/client-dom-harness.ts'
import { localImageMatches, pickLocalImage } from '../../src/client/images/alt-span-match.ts'
import { installImageEnhancer, scanAndEnhanceImages } from '../../src/client/images/scanner.ts'
import assert from 'node:assert/strict'
import test from 'node:test'

registerDomHooks()

test('enhancer recovers multi-image replies when later rewritten loopback images fail into imageAlt spans', () => {
  const md = [
    '![First](http://127.0.0.1:60324/plugins/agy-link/media?path=D%3A%2Fwork%2Ffirst.png)',
    '![Second](http://127.0.0.1:60324/plugins/agy-link/media?path=D%3A%2Fwork%2Fsecond.png)',
    '![Third](http://127.0.0.1:60324/plugins/agy-link/media?path=D%3A%2Fwork%2Fthird.png)',
  ].join('\n\n')

  const container = document.createElement('div')
  container.className = '_markdown_abc'
  ;(container as unknown as Record<string, unknown>).__reactProps$test = { text: md }

  // First image rendered fine; second and third raced a 401 and fell back to alt spans.
  const okImg = document.createElement('img')
  okImg.src = 'http://example.com/plugins/agy-link/media?path=D%3A%2Fwork%2Ffirst.png'
  okImg.dataset.agyOriginRewritten = 'true'
  container.appendChild(okImg)

  for (const label of ['图片无法预览 · Second', '图片无法预览 · Third']) {
    const span = document.createElement('span')
    span.className = 'imageAlt_abc'
    span.textContent = label
    container.appendChild(span)
  }
  document.body.appendChild(container)

  scanAndEnhanceImages()

  const cards = container.querySelectorAll('.agy-image-card')
  assert.equal(cards.length, 2, 'both failed rewritten images should be recovered')

  const imgs = container.querySelectorAll<HTMLImageElement>('.agy-image-thumb')
  assert.equal(imgs[0]?.src, 'http://example.com/plugins/agy-link/media?path=D%3A%2Fwork%2Fsecond.png')
  assert.equal(imgs[0]?.alt, 'Second')
  assert.equal(imgs[1]?.src, 'http://example.com/plugins/agy-link/media?path=D%3A%2Fwork%2Fthird.png')
  assert.equal(imgs[1]?.alt, 'Third')
})

test('localImageMatches extracts media route paths, handles empty alt matching, and ignores unrelated external URLs', () => {
  const firstUrl = 'http://127.0.0.1:60324/plugins/agy-link/media?path=D%3A%2Fwork%2Fa.png'
  const secondUrl = 'http://127.0.0.1:60324/plugins/agy-link/media?path=D%3A%2Fwork%2Fb.png'
  const relUrl = '/plugins/agy-link/media?path=%2Ftmp%2Fc.png'
  const externalUrl = 'https://cdn.example.com/assets/pic.png?path=D%3A%2Fsecret.png'

  const md = [
    `![](${firstUrl})`,
    `![](${secondUrl})`,
    `![Rel](${relUrl})`,
    `![Ext](${externalUrl})`,
  ].join('\n')

  const matches = localImageMatches(md)
  assert.equal(matches.length, 3, 'external URL must not be matched as a local media route')
  assert.equal(matches[0]?.target, 'D:/work/a.png')
  assert.equal(matches[1]?.target, 'D:/work/b.png')
  assert.equal(matches[2]?.target, '/tmp/c.png')

  // When only the second empty-alt image fails, DSH falls back to `${failed} · ${destination}`.
  const picked = pickLocalImage(matches, `Image failed · ${secondUrl}`, 0)
  assert.equal(picked?.target, 'D:/work/b.png')
})

test('installImageEnhancer rewrites loopback media img src immediately before the 100ms scan debounce', async () => {
  track(installImageEnhancer())

  const img = document.createElement('img')
  img.src = 'http://127.0.0.1:60324/plugins/agy-link/media?path=D%3A%2Fwork%2Ffast.png'
  document.body.appendChild(img)

  // Wait longer than the rAF batch but well short of the 100ms scan debounce.
  await wait(35)
  assert.equal(img.src, 'http://example.com/plugins/agy-link/media?path=D%3A%2Fwork%2Ffast.png')
  assert.equal(img.dataset.agyOriginRewritten, 'true')
})
