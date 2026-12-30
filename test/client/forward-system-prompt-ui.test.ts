// Issue #471: forwardSystemPrompt toggle in Settings -> Runtime Controls GUI.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { React, renderToStaticMarkup } from '../helpers/client-render.ts'
import { defaultConfig } from '../../src/common/types.ts'
import { validateConfigValue } from '../../src/transport/http/routes/config.ts'
import { zh } from '../../src/client/locales/zh.ts'
import { en } from '../../src/client/locales/en.ts'
import { es } from '../../src/client/locales/es.ts'
import { ptBR } from '../../src/client/locales/ptBR.ts'
import { RuntimeControlsSection } from '../../src/client/sections/RuntimeControlsRows.ts'

const createElement = (React as { createElement: (type: unknown, props?: unknown) => unknown }).createElement

interface VNode {
  type?: unknown
  props?: Record<string, unknown>
  children?: unknown[]
}

function findByKey(node: unknown, targetKey: string): VNode | null {
  if (node === null || node === undefined || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findByKey(item, targetKey)
      if (hit) return hit
    }
    return null
  }
  const v = node as VNode
  if ((v.props as { key?: unknown } | undefined)?.key === targetKey || (v as { key?: unknown }).key === targetKey) {
    return v
  }
  const kids = v.props?.children
  if (kids !== undefined) {
    const hit = findByKey(kids, targetKey)
    if (hit) return hit
  }
  return v.children !== undefined ? findByKey(v.children, targetKey) : null
}

function collectButtons(node: unknown, out: VNode[] = []): VNode[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectButtons(item, out)
    return out
  }
  const v = node as VNode
  if (typeof v.props?.onClick === 'function') out.push(v)
  if (v.props?.children !== undefined) collectButtons(v.props.children, out)
  if (v.children !== undefined) collectButtons(v.children, out)
  return out
}

test('forwardSystemPrompt defaults false, validates booleans only, and has 4-locale ASCII-safe copy (#471)', () => {
  assert.equal(defaultConfig().forwardSystemPrompt, false)
  assert.equal(validateConfigValue('forwardSystemPrompt', true), null)
  assert.equal(validateConfigValue('forwardSystemPrompt', false), null)
  assert.notEqual(validateConfigValue('forwardSystemPrompt', 'yes'), null)

  for (const dict of [zh, en, es, ptBR] as Array<Record<string, string>>) {
    assert.ok(dict['config.forwardSystemPrompt'] && dict['config.forwardSystemPrompt'].trim() !== '')
    assert.ok(dict['config.forwardSystemPromptDesc'] && dict['config.forwardSystemPromptDesc'].trim() !== '')
  }
  assert.match(en['config.forwardSystemPrompt']!, /^[\x20-\x7e]+$/)
  assert.match(en['config.forwardSystemPromptDesc']!, /^[\x20-\x7e]+$/)
})

test('RuntimeControlsSection renders forwardSystemPrompt row in both off/on states and dispatches setCfg (#471)', () => {
  const calls: Array<[string, unknown]> = []
  const setCfg = async (key: string, value: unknown) => {
    calls.push([key, value])
  }

  for (const enabled of [false, true]) {
    const html = renderToStaticMarkup(createElement(RuntimeControlsSection as never, {
      t: (k: string) => k,
      status: { ...defaultConfig(), forwardSystemPrompt: enabled },
      loadingAction: null,
      setCfg,
    }))
    assert.ok(html.includes('config.forwardSystemPrompt'), 'renders forwardSystemPrompt title')
    assert.ok(html.includes('config.forwardSystemPromptDesc'), 'renders forwardSystemPrompt description')
  }

  const captureTree = (forwardSystemPrompt: boolean): unknown => {
    let tree: unknown = null
    const Probe = () => {
      tree = RuntimeControlsSection({
        t: (k: string) => k,
        status: { ...defaultConfig(), forwardSystemPrompt },
        loadingAction: null,
        setCfg,
      })
      return tree
    }
    renderToStaticMarkup(createElement(Probe))
    return tree
  }

  const rowOff = findByKey(captureTree(false), 'cfg-forwardSystemPrompt')
  assert.ok(rowOff, 'cfg-forwardSystemPrompt row exists when false')
  const btnsOff = collectButtons(rowOff.props?.right)
  assert.equal(btnsOff.length, 2)
  assert.equal(btnsOff[0]!.props?.variant, 'seg')
  assert.equal(btnsOff[1]!.props?.variant, 'segActive')
  ;(btnsOff[0]!.props!.onClick as () => void)()
  ;(btnsOff[1]!.props!.onClick as () => void)()
  assert.deepEqual(calls, [['forwardSystemPrompt', true], ['forwardSystemPrompt', false]])

  const rowOn = findByKey(captureTree(true), 'cfg-forwardSystemPrompt')
  assert.ok(rowOn, 'cfg-forwardSystemPrompt row exists when true')
  const btnsOn = collectButtons(rowOn.props?.right)
  assert.equal(btnsOn[0]!.props?.variant, 'segActive')
  assert.equal(btnsOn[1]!.props?.variant, 'seg')
})
