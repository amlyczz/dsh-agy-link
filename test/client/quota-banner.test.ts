import '../helpers/client-render.ts';
import { React, renderToStaticMarkup } from '../helpers/client-render.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

import { formatRemainingDuration, renderQuotaUnavailableNote, resetDismissedQuotaWarningsForTest } from '../../src/client/sections/quota-banner.ts';
import { renderCardWarmupNote } from '../../src/client/sections/AccountCardParts.ts';
import { reorderCredentialTokens } from '../../src/client/sections/card-drag.ts';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom') as { JSDOM: new (html: string, opts?: { url?: string }) => { window: any } };
const ReactDOMClient = require('react-dom/client');
const testUtils = require('react-dom/test-utils');
const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement;

const zhT = (key: string, vars?: Record<string, string | number>): string => {
	const map: Record<string, string> = {
		'duration.day': '天',
		'duration.hour': '小时',
		'duration.minute': '分钟',
		'quota.unavailableTitle': '配额刷新失败',
		'quota.unavailable.no_license': '此账号无有效许可',
		'quota.dismissWarning': '关闭提示',
		'warmup.cardFailed': '最近预热失败',
		'warmup.cardFailedWithError': '最近预热失败: {error}',
	};
	const raw = map[key] ?? key;
	return vars ? raw.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : raw;
};

test('formatRemainingDuration unifies minutes, hours, and days cleanly', () => {
	assert.equal(formatRemainingDuration(zhT as never, 45 * 60_000), '45分钟');
	assert.equal(formatRemainingDuration(zhT as never, 1102 * 60_000), '18小时 22分钟');
	assert.equal(formatRemainingDuration(zhT as never, 120 * 60_000), '2小时');
	assert.equal(formatRemainingDuration(zhT as never, 7878 * 60_000), '5天 11小时');
	assert.equal(formatRemainingDuration(zhT as never, 24 * 60 * 60_000), '1天');
});

test('reorderCredentialTokens moves dragged card to target slot and ignores no-ops', () => {
	assert.deepEqual(reorderCredentialTokens(['a', 'b', 'c'], 'a', 'c'), ['b', 'c', 'a']);
	assert.deepEqual(reorderCredentialTokens(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b']);
	assert.equal(reorderCredentialTokens(['a', 'b'], 'a', 'a'), null);
	assert.equal(reorderCredentialTokens(['a', 'b'], 'x', 'a'), null);
});

test('quota-unavailable warning banner can be dismissed and reappears for a new error timestamp', async () => {
	resetDismissedQuotaWarningsForTest();
	const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
	const prevWin = (globalThis as Record<string, unknown>).window;
	const prevDoc = (globalThis as Record<string, unknown>).document;
	const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
	(globalThis as Record<string, unknown>).window = dom.window;
	(globalThis as Record<string, unknown>).document = dom.window.document;
	(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

	const account = {
		id: 'jack',
		alias: 'jack',
		dir: '',
		enabled: true,
		createdAt: 0,
		cooldowns: {},
		quotas: {},
		quotaUnavailable: { reason: 'no_license', since: 100, retryAfter: 200 },
	};

	const container = dom.window.document.createElement('div');
	dom.window.document.body.appendChild(container);
	const root = ReactDOMClient.createRoot(container);
	try {
		await testUtils.act(async () => {
			root.render(createElement('div', null, renderQuotaUnavailableNote(zhT as never, account as never)));
		});
		const btn = container.querySelector('button[aria-label="关闭提示"]') as HTMLButtonElement | null;
		assert.ok(btn, 'dismiss button must render');
		await testUtils.act(async () => { btn!.click(); });
		assert.equal(container.textContent, '', 'banner disappears immediately after clicking dismiss');
		assert.equal(renderQuotaUnavailableNote(zhT as never, account as never), null, 'dismissed banner stays hidden on rerender');

		const newerHtml = renderToStaticMarkup(renderQuotaUnavailableNote(zhT as never, {
			...account,
			quotaUnavailable: { reason: 'no_license', since: 999, retryAfter: 1200 },
		} as never) as never);
		assert.ok(newerHtml.includes('配额刷新失败'), 'new error timestamp must reappear');

		const failState = { lastStatus: 'failed' as const, lastAt: 500, lastError: 'Eligibility check failed' };
		await testUtils.act(async () => {
			root.render(createElement('div', null, renderCardWarmupNote(zhT as never, failState, 'jack')));
		});
		const warmupDismiss = container.querySelector('button[aria-label="关闭提示"]') as HTMLButtonElement | null;
		assert.ok(warmupDismiss, 'red warmup failure banner must expose dismiss button');
		await testUtils.act(async () => { warmupDismiss!.click(); });
		assert.equal(renderCardWarmupNote(zhT as never, failState, 'jack'), null, 'dismissed warmup failure stays hidden');
		const newerWarmupHtml = renderToStaticMarkup(renderCardWarmupNote(zhT as never, { ...failState, lastAt: 600 }, 'jack') as never);
		assert.ok(newerWarmupHtml.includes('最近预热失败'), 'newer warmup failure must reappear');
	} finally {
		await testUtils.act(async () => { root.unmount(); });
		(globalThis as Record<string, unknown>).window = prevWin;
		(globalThis as Record<string, unknown>).document = prevDoc;
		(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct;
		dom.window.close();
	}
});
