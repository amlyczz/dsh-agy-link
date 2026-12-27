import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { afterEach, beforeEach } from 'node:test'
import { installDecisionChips } from '../../src/client/decisions.ts'
import { observeBodyMutations, observerBufferStateForTest } from '../../src/client/dom-observer.ts'
import { installAgentEmbedRenderer } from '../../src/client/embed.ts'
import { installMermaidRendering } from '../../src/client/mermaid.ts'
import { acquireOverlaySuspend, setScrollActiveForTest, settleScrollForTest } from '../../src/client/scroll-guard.ts'

const nodeRequire = createRequire(import.meta.url)
const { JSDOM } = nodeRequire('jsdom') as { JSDOM: new (html?: string, options?: Record<string, unknown>) => any }

let dom: any
let disposers: Array<() => void> = []
let savedRaf: unknown
let savedCancelRaf: unknown

beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  savedRaf = (globalThis as Record<string, unknown>).requestAnimationFrame
  savedCancelRaf = (globalThis as Record<string, unknown>).cancelAnimationFrame
  ;(globalThis as Record<string, unknown>).window = win
  ;(globalThis as Record<string, unknown>).document = win.document
  ;(globalThis as Record<string, unknown>).MutationObserver = win.MutationObserver
  ;(globalThis as Record<string, unknown>).HTMLElement = win.HTMLElement
  ;(globalThis as Record<string, unknown>).Element = win.Element
  ;(globalThis as Record<string, unknown>).Node = win.Node
  ;(globalThis as Record<string, unknown>).MessageEvent = win.MessageEvent
  delete (globalThis as Record<string, unknown>).requestAnimationFrame
  delete (globalThis as Record<string, unknown>).cancelAnimationFrame
  setScrollActiveForTest(false)
  disposers = []
})

afterEach(() => {
  for (const d of disposers.reverse()) d()
  disposers = []
  setScrollActiveForTest(false)
  if (savedRaf === undefined) delete (globalThis as Record<string, unknown>).requestAnimationFrame
  else (globalThis as Record<string, unknown>).requestAnimationFrame = savedRaf
  if (savedCancelRaf === undefined) delete (globalThis as Record<string, unknown>).cancelAnimationFrame
  else (globalThis as Record<string, unknown>).cancelAnimationFrame = savedCancelRaf
  dom.window.close()
})

test('locked mutations and already queued batches rescan once on final unlock; disposed subscribers stay detached', async () => {
  const calls = [0, 0, 0]
  for (const i of [0, 1, 2]) disposers.push(observeBodyMutations(() => assert.fail(), undefined,
    { onFullRescan: () => { calls[i] = calls[i]! + 1 } }))
  const release = acquireOverlaySuspend()
  for (let i = 0; i < 270; i++) document.body.appendChild(document.createElement('span'))
  await Promise.resolve()
  assert.deepEqual(observerBufferStateForTest(), { pendingCount: 0, needsFullRescan: true })
  disposers.pop()!()
  setScrollActiveForTest(true)
  release()
  await Promise.resolve()
  assert.deepEqual(calls, [0, 0, 0])
  setScrollActiveForTest(false); settleScrollForTest()
  await Promise.resolve()
  assert.deepEqual(calls, [1, 1, 0])
  document.body.appendChild(document.createElement('span'))
  await Promise.resolve()
  setScrollActiveForTest(true)
  await Promise.resolve()
  setScrollActiveForTest(false); settleScrollForTest()
  await Promise.resolve()
  assert.deepEqual(calls, [2, 2, 0])
})

test('dom-observer batches multiple mutations into one rAF pass', async () => {
  const rafQueue: Array<() => void> = []
  ;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
    rafQueue.push(cb)
    return rafQueue.length
  }
  ;(globalThis as Record<string, unknown>).cancelAnimationFrame = () => {}

  let calls = 0
  let totalRecords = 0
  disposers.push(observeBodyMutations((records) => {
    calls++
    totalRecords += records.length
  }))

  document.body.appendChild(document.createElement('div'))
  document.body.appendChild(document.createElement('span'))
  document.body.appendChild(document.createElement('p'))
  // Let MutationObserver microtask enqueue records, without firing rAF yet.
  await Promise.resolve()
  assert.equal(calls, 0, 'mutations must wait for scheduled rAF batch')
  assert.equal(rafQueue.length, 1, 'multiple mutations share one rAF request')

  rafQueue.shift()!()
  assert.equal(calls, 1, 'all records in the burst deliver in a single batched callback')
  assert.ok(totalRecords >= 3)
})

test('dom-observer filters characterData noise for childListOnly subscribers', async () => {
  const p = document.createElement('p')
  const txt = document.createTextNode('init')
  p.appendChild(txt)
  document.body.appendChild(p)

  let allCalls = 0
  let childListCalls = 0
  disposers.push(observeBodyMutations(() => { allCalls++ }))
  disposers.push(observeBodyMutations(() => { childListCalls++ }, undefined, { childListOnly: true }))

  txt.nodeValue = 'streaming update'
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(allCalls, 1, 'general subscriber still receives characterData')
  assert.equal(childListCalls, 0, 'childListOnly subscriber skips pure characterData bursts')

  document.body.appendChild(document.createElement('div'))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(childListCalls, 1, 'childListOnly subscriber fires when an element is added')
})

test('embed renderer ignores unrelated mutations and only upgrades embed links', async () => {
  const origQsa = document.querySelectorAll.bind(document)
  let embedScans = 0
  document.querySelectorAll = ((sel: string) => {
    if (sel.includes('/plugins/agy-link/embed')) embedScans++
    return origQsa(sel)
  }) as typeof document.querySelectorAll

  disposers.push(installAgentEmbedRenderer())
  const baselineScans = embedScans

  // Irrelevant DOM addition + text mutation should NOT schedule embed scans.
  const unrelated = document.createElement('div')
  unrelated.textContent = 'plain streaming text'
  document.body.appendChild(unrelated)
  await new Promise((r) => setTimeout(r, 140))
  assert.equal(embedScans, baselineScans, 'unrelated mutations must not trigger embed querySelectorAll')

  // Adding an actual embed link DOES trigger scan + upgrade.
  const link = document.createElement('a')
  link.href = 'http://localhost/plugins/agy-link/embed?path=foo.html'
  link.textContent = 'Widget: Demo'
  document.body.appendChild(link)
  await new Promise((r) => setTimeout(r, 150))
  assert.ok(embedScans > baselineScans, 'embed link addition triggers scan')
  assert.ok(document.querySelector('.agy-embed-card'), 'embed card is mounted')
})

test('decisions observer deduplicates nested addedNodes subtree scans', async () => {
  const origElQsa = Element.prototype.querySelectorAll
  let elQsaCalls = 0
  Element.prototype.querySelectorAll = function (this: Element, sel: string) {
    if (sel.includes('_markdown_')) elQsaCalls++
    return origElQsa.call(this, sel)
  }
  try {
    disposers.push(installDecisionChips())
    const parent = document.createElement('div')
    const child = document.createElement('span')
    const grand = document.createElement('em')
    child.appendChild(grand)
    parent.appendChild(child)
    // Append parent, child, and grandchild inside the same microtask batch.
    document.body.appendChild(parent)
    parent.appendChild(child)
    child.appendChild(grand)
    await Promise.resolve()
    await Promise.resolve()
    // Without subtree deduplication, querySelectorAll would run on parent, child, AND grand (3x).
    assert.ok(elQsaCalls <= 2, `expected deduplicated subtree scans (got ${elQsaCalls})`)
  } finally {
    Element.prototype.querySelectorAll = origElQsa
  }
})

test('dom-observer collapses hidden-tab and >256 burst records into O(1) full rescan on visibilitychange', async () => {
  let hidden = true
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') })

  let rescans = 0
  let batchCalls = 0
  disposers.push(observeBodyMutations(
    () => { batchCalls++ },
    () => { rescans++ },
  ))
  const baselineRescans = rescans

  for (let i = 0; i < 10; i++) {
    document.body.appendChild(document.createElement('div'))
  }
  await Promise.resolve()
  await Promise.resolve()
  const hiddenState = observerBufferStateForTest()
  assert.equal(hiddenState.pendingCount, 0, 'hidden tab must not retain MutationRecords')
  assert.equal(hiddenState.needsFullRescan, true, 'hidden tab collapses mutations into needsFullRescan')
  assert.equal(batchCalls, 0)

  hidden = false
  document.dispatchEvent(new dom.window.Event('visibilitychange'))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(rescans, baselineRescans + 1, 'becoming visible triggers one coalesced full rescan')
  assert.equal(observerBufferStateForTest().needsFullRescan, false)

  // Overflow >256 records on a visible tab also collapses cleanly.
  const rafQueue: Array<() => void> = []
  ;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
    rafQueue.push(cb)
    return rafQueue.length
  }
  for (let i = 0; i < 270; i++) {
    document.body.appendChild(document.createElement('span'))
  }
  await Promise.resolve()
  const overflowState = observerBufferStateForTest()
  assert.equal(overflowState.pendingCount, 0, 'overflow drops pending record array')
  assert.equal(overflowState.needsFullRescan, true, 'overflow flips needsFullRescan')
  assert.ok(rafQueue.length >= 1)
  rafQueue.shift()!()
  assert.equal(rescans, baselineRescans + 2, 'overflow flushes as a single full rescan')
})

test('embed renderer catches late-assigned href attributes and mermaid receives characterData updates', async () => {
  disposers.push(installAgentEmbedRenderer())
  const a = document.createElement('a')
  a.textContent = 'Widget: Late'
  document.body.appendChild(a)
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(document.querySelector('.agy-embed-card'), null)

  // Mutate href attribute after insertion.
  a.setAttribute('href', 'http://localhost/plugins/agy-link/embed?path=late.html')
  await new Promise((r) => setTimeout(r, 140))
  assert.ok(document.querySelector('.agy-embed-card'), 'late href assignment must trigger embed scan')

  // Verify mermaid receives in-place characterData mutations inside .md-code-block.
  const block = document.createElement('div')
  block.className = 'md-code-block'
  const code = document.createElement('code')
  const txt = document.createTextNode('graph TD; A-->B')
  code.appendChild(txt)
  block.appendChild(code)
  document.body.appendChild(block)

  let sawCharData = false
  disposers.push(observeBodyMutations((records) => {
    if (records.some((m) => m.type === 'characterData')) sawCharData = true
  }))
  disposers.push(installMermaidRendering())
  txt.nodeValue = 'graph TD; A-->C'
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(sawCharData, true, 'mermaid observer path receives characterData mutations')
})
