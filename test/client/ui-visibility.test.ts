// Issue #105: the header status badge and the per-message "translate to plain
// language" button are user-hideable. These tests drive the real components
// (SSR for the header, jsdom-free pure helpers for the visibility rule) instead
// of string-matching a bundle, so a refactor cannot silently drop the switch.
import '../helpers/client-render.ts';
import { React, renderToStaticMarkup } from '../helpers/client-render.ts';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	disposeStatusPolling,
	isUiVisible,
	publishStatusSnapshot,
	type StatusPayload,
} from '../../src/client/status.ts';
import { createSessionStatus } from '../../src/client/sections/SessionStatus.ts';
import {
	renderDecisionChipsVisibilityRow,
	renderOrchestrationVisibilityRows,
	renderVisibilityRows,
} from '../../src/client/sections/VisibilityRows.ts';
import { defaultConfig } from '../../src/common/types/config-defaults.ts';

const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement;

const locale = {
	subscribe: () => () => {},
	bind: () => (key: string) => key,
};

const SettingsSection = () => null;

function renderBadge(): string {
	const Badge = createSessionStatus(locale, SettingsSection);
	return renderToStaticMarkup(createElement(Badge));
}

test('isUiVisible is opt-out: only an explicit false hides an affordance', () => {
	assert.equal(isUiVisible(null, 'showHeaderBadge'), true, 'no status yet (startup) stays visible')
	assert.equal(isUiVisible(undefined, 'showTranslateAction'), true)
	assert.equal(isUiVisible({}, 'showHeaderBadge'), true, 'older hosts without the field stay visible')
	assert.equal(isUiVisible({ showTranslateAction: true }, 'showTranslateAction'), true)
	assert.equal(isUiVisible({ showTranslateAction: false }, 'showTranslateAction'), false)
	assert.equal(isUiVisible({ showHeaderBadge: false }, 'showHeaderBadge'), false)
	// The switches are independent and cover showOrchestration / nativeSubagents (#258).
	assert.equal(isUiVisible({ showHeaderBadge: false }, 'showTranslateAction'), true)
	assert.equal(isUiVisible(null, 'showOrchestration'), true)
	assert.equal(isUiVisible({ showOrchestration: false }, 'showOrchestration'), false)
	assert.equal(isUiVisible(undefined, 'nativeSubagents'), true)
	assert.equal(isUiVisible({ nativeSubagents: false }, 'nativeSubagents'), false)
	// Markdown decision quick-fill chips are an independent opt-out (#404).
	assert.equal(isUiVisible(null, 'showDecisionChips'), true)
	assert.equal(isUiVisible({}, 'showDecisionChips'), true)
	assert.equal(isUiVisible({ showDecisionChips: false }, 'showDecisionChips'), false)
	assert.equal(isUiVisible({ showHeaderBadge: false }, 'showDecisionChips'), true)
})

test('orchestration visibility rows render showOrchestration and nativeSubagents switches (#258)', () => {
	const written: Array<[string, unknown]> = []
	const rows = renderOrchestrationVisibilityRows({
		t: ((key: string) => key) as never,
		status: { showOrchestration: false, nativeSubagents: true },
		loadingAction: 'config:showOrchestration',
		setCfg: async (key, value) => { written.push([key, value]) },
	}) as Array<{ props: { right: { props: { children: Array<{ props: { onClick: () => void; disabled: boolean; variant: string } }> } } } }>
	assert.equal(rows.length, 2)
	const html = renderToStaticMarkup(createElement('div', null, ...rows))
	assert.match(html, /config\.showOrchestration/)
	assert.match(html, /config\.nativeSubagents/)
	for (const row of rows) {
		for (const button of row.props.right.props.children) button.props.onClick()
	}
	assert.deepEqual(written, [
		['showOrchestration', true], ['showOrchestration', false],
		['nativeSubagents', true], ['nativeSubagents', false],
	])
})

test('visibility rows: both switches render and write the correct config keys', () => {
	const written: Array<[string, unknown]> = []
	const rows = renderVisibilityRows({
		t: ((key: string) => key) as never,
		status: { showHeaderBadge: false, showTranslateAction: true },
		loadingAction: 'config:showHeaderBadge',
		setCfg: async (key, value) => { written.push([key, value]) },
	}) as Array<{ props: { right: { props: { children: Array<{ props: { onClick: () => void; disabled: boolean; variant: string } }> } } } }>
	assert.equal(rows.length, 4)
	const html = renderToStaticMarkup(createElement('div', null, ...rows))
	assert.match(html, /config\.showHeaderBadge/)
	assert.match(html, /config\.showTranslateAction/)
	assert.match(html, /config\.translateDisplay/)
	assert.match(html, /config\.showDecisionChips/)

	// The hidden row marks "off" active and disables its buttons while a write
	// is in flight; the visible row marks "on" active.
	const headerButtons = rows[0]!.props.right.props.children
	assert.equal(headerButtons[0]!.props.variant, 'seg')
	assert.equal(headerButtons[1]!.props.variant, 'segActive')
	assert.equal(headerButtons[0]!.props.disabled, true)
	const translateButtons = rows[1]!.props.right.props.children
	assert.equal(translateButtons[0]!.props.variant, 'segActive')
	assert.equal(translateButtons[0]!.props.disabled, false)
	// Display mode defaults to the card when the status omits it.
	const displayButtons = rows[2]!.props.right.props.children
	assert.equal(displayButtons[0]!.props.variant, 'segActive')
	assert.equal(displayButtons[1]!.props.variant, 'seg')

	for (const row of rows) {
		for (const button of row.props.right.props.children) button.props.onClick()
	}
	assert.deepEqual(written, [
		['showHeaderBadge', true], ['showHeaderBadge', false],
		['showTranslateAction', true], ['showTranslateAction', false],
		['translateDisplay', 'card'], ['translateDisplay', 'replace'],
		['showDecisionChips', true], ['showDecisionChips', false],
	])
})

test('issue #404: showDecisionChips row toggles the Markdown quick-fill chips', () => {
	const written: Array<[string, unknown]> = []
	const row = renderDecisionChipsVisibilityRow({
		t: ((key: string) => key) as never,
		status: { showDecisionChips: false },
		loadingAction: null,
		setCfg: async (key, value) => { written.push([key, value]) },
	}) as { props: { right: { props: { children: Array<{ props: { onClick: () => void; disabled: boolean; variant: string } }> } } } }
	assert.match(renderToStaticMarkup(createElement('div', null, row)), /config\.showDecisionChips/)
	// Off-state: the "off" button is active and the "on" button would re-enable.
	assert.equal(row.props.right.props.children[0]!.props.variant, 'seg')
	assert.equal(row.props.right.props.children[1]!.props.variant, 'segActive')
	for (const button of row.props.right.props.children) button.props.onClick()
	assert.deepEqual(written, [['showDecisionChips', true], ['showDecisionChips', false]])

	// Opt-in default: config defaults to false and missing status renders off.
	assert.equal(defaultConfig().showDecisionChips, false)
	const defaultRow = renderDecisionChipsVisibilityRow({
		t: ((key: string) => key) as never,
		status: {},
		loadingAction: null,
		setCfg: async () => {},
	}) as { props: { right: { props: { children: Array<{ props: { variant: string } }> } } } }
	assert.equal(defaultRow.props.right.props.children[0]!.props.variant, 'seg')
	assert.equal(defaultRow.props.right.props.children[1]!.props.variant, 'segActive')
})

test('issue #105: an explicit status opt-out removes the header badge but keeps the console portal', () => {
	try {
		publishStatusSnapshot({ showHeaderBadge: true, showTranslateAction: true } satisfies StatusPayload)
		assert.match(renderBadge(), /agy-session-status-btn/, 'badge is visible by default')

		publishStatusSnapshot({ showHeaderBadge: false } satisfies StatusPayload)
		assert.doesNotMatch(renderBadge(), /agy-session-status-btn/, 'badge must not render when hidden')

		publishStatusSnapshot({ showHeaderBadge: true } satisfies StatusPayload)
		assert.match(renderBadge(), /agy-session-status-btn/, 'turning the switch back on restores the badge')
	} finally {
		publishStatusSnapshot({ showHeaderBadge: true, showTranslateAction: true } satisfies StatusPayload)
		disposeStatusPolling()
	}
})
