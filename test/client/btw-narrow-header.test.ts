// Regression tests for issue #440: /atw BtwCard header responsiveness on
// narrow mobile viewports (wrapping + status ellipsis + right-aligned actions).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { win } from '../../src/client/api.ts'
import { BTW_STYLE_ID, injectBtwStyles } from '../../src/client/btw-styles.ts'

test('issue #440: BtwCard header wraps and shrinks status on narrow viewports so Collapse/Dismiss never clip', () => {
  const nodes: Array<{ id: string; textContent: string }> = []
  const fakeDoc = {
    getElementById: (id: string) => nodes.find((n) => n.id === id) ?? null,
    createElement: () => ({ id: '', textContent: '' }),
    head: { appendChild: (n: { id: string; textContent: string }) => { nodes.push(n) } },
  }
  const prevDoc = (win as Record<string, unknown>).document
  ;(win as Record<string, unknown>).document = fakeDoc
  try {
    injectBtwStyles()
    const styleEl = fakeDoc.getElementById(BTW_STYLE_ID)
    assert.ok(styleEl?.textContent, 'BTW stylesheet must be injected into document')
    const css = styleEl.textContent
    const headRule = /\.agy-btw-head\s*\{([^}]+)\}/.exec(css)?.[1] ?? ''
    const statusRule = /\.agy-btw-status\s*\{([^}]+)\}/.exec(css)?.[1] ?? ''
    const actionsRule = /\.agy-btw-actions\s*\{([^}]+)\}/.exec(css)?.[1] ?? ''

    assert.match(headRule, /flex-wrap:\s*wrap/, '.agy-btw-head must allow wrapping on narrow viewports')
    assert.match(statusRule, /min-width:\s*0/, '.agy-btw-status must be allowed to shrink')
    assert.match(statusRule, /text-overflow:\s*ellipsis/, '.agy-btw-status must truncate long model labels with ellipsis')
    assert.match(actionsRule, /margin-left:\s*auto/, '.agy-btw-actions must stay right-aligned even when wrapped')
    assert.match(actionsRule, /flex-wrap:\s*wrap/, '.agy-btw-actions must wrap instead of clipping Collapse/Dismiss')
    assert.match(actionsRule, /max-width:\s*100%/, '.agy-btw-actions must never overflow card width')
    assert.match(css, /@media\s*\(max-width:\s*560px\)/, 'narrow-screen media query must tighten padding and gaps')
  } finally {
    if (prevDoc === undefined) delete (win as Record<string, unknown>).document
    else (win as Record<string, unknown>).document = prevDoc
  }
})
