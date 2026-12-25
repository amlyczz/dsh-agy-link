import '../helpers/client-render.ts';
import { React } from '../helpers/client-render.ts';
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { createRequire } from 'node:module';
import { GLOBAL_CSS } from '../../src/client/global-css.ts';
import { hasRelevantCompactionMutation } from '../../src/client/compaction.ts';
import { installSettingsNavIcon } from '../../src/client/icons.ts';
import { useSessionView } from '../../src/client/session-view.ts';
import { injectStyles as injectTranslateStyles } from '../../src/client/translate-card.ts';
import { injectStyles as injectImageStyles } from '../../src/client/images/styles.ts';
import { mirrorCardModel } from '../../src/client/toolview/card-model.ts';
import { parseArgs } from '../../src/client/toolview/args.ts';
import { installAgyToolView } from '../../src/client/toolview/register.ts';
import { runCodeModel } from '../../src/client/toolview/run-code-view.ts';
import type { ToolBlock } from '../../src/client/toolview/types.ts';
import { registerRoutes } from '../../src/transport/http/router.ts';
import { cacheMetrics } from '../../src/host/cache-metrics.ts';
import { fakeReq, fakeServices, fakeWebServer, invoke, routeFor } from '../transport/http-contract-helpers.ts';

const nodeRequire = createRequire(import.meta.url);
const { JSDOM } = nodeRequire('jsdom') as { JSDOM: new (html?: string, options?: Record<string, unknown>) => any };
const ReactDOMClient = nodeRequire('react-dom/client') as any;
const testUtils = nodeRequire('react-dom/test-utils') as any;
const h = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement;

const GLOBAL_KEYS = ['window', 'document', 'MutationObserver', 'HTMLElement', 'Element', 'Node', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'] as const;
let saved: Array<[string, PropertyDescriptor | undefined]> = [];
let activeDom: any;
let disposers: Array<() => void> = [];
let mountedRoots: Array<{ unmount: () => void }> = [];

function setGlobal(key: string, value: unknown): void {
	if (!saved.some(([k]) => k === key)) saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
	Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

function setupDom(): any {
	const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
		pretendToBeVisual: true,
		url: 'http://127.0.0.1:4100/',
	});
	activeDom = dom;
	const w = dom.window;
	setGlobal('window', w);
	setGlobal('document', w.document);
	setGlobal('MutationObserver', w.MutationObserver);
	setGlobal('HTMLElement', w.HTMLElement);
	setGlobal('Element', w.Element);
	setGlobal('Node', w.Node);
	setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
	return w;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

afterEach(async () => {
	for (const d of disposers.splice(0).reverse()) {
		try { d(); } catch { /* ignore */ }
	}
	for (const r of mountedRoots.splice(0).reverse()) {
		try { await testUtils.act(async () => { r.unmount(); }); } catch { /* ignore */ }
	}
	for (const [key, desc] of saved.reverse()) {
		if (desc !== undefined) Object.defineProperty(globalThis, key, desc);
		else delete (globalThis as Record<string, unknown>)[key];
	}
	saved = [];
	if (activeDom !== undefined) {
		try { activeDom.window.close(); } catch { /* ignore */ }
		activeDom = undefined;
	}
});

test('perf: mirrorCardModel, parseArgs, and runCodeModel memoize per ToolBlock and invalidate on mutation', () => {
	const block = {
		kind: 'tool-result',
		call: {
			name: 'agy_tool',
			argsRaw: JSON.stringify({ tool: 'run_command', input: { CommandLine: 'echo hi' }, run: 'r1', step: 1 }),
		},
		content: [{ type: 'text', text: '{"content":[{"type":"text","text":"hi"}]}' }],
	} as unknown as ToolBlock;

	const a1 = parseArgs(block);
	const a2 = parseArgs(block);
	assert.strictEqual(a1, a2, 'parseArgs must reuse cached object for unchanged ToolBlock');

	const m1 = mirrorCardModel(block, '/repo', '/home');
	const m2 = mirrorCardModel(block, '/repo', '/home');
	assert.strictEqual(m1, m2, 'mirrorCardModel must return identical cached object on unchanged block');
	assert.equal(m1.output, 'hi');

	// Mutating output invalidates the cache immediately
	(block as unknown as { content: Array<{ type: string; text: string }> }).content = [{ type: 'text', text: 'updated' }];
	const m3 = mirrorCardModel(block, '/repo', '/home');
	assert.notStrictEqual(m3, m1);
	assert.equal(m3.output, 'updated');

	const codeBlock = {
		kind: 'tool-call',
		argsRaw: JSON.stringify({ code: 'console.log(1)', description: 'demo' }),
	} as unknown as ToolBlock;
	assert.strictEqual(runCodeModel(codeBlock), runCodeModel(codeBlock), 'runCodeModel must cache per ToolBlock');
});

test('perf: installAgyToolView registers React.memo-wrapped views for agy_tool and run_code', () => {
	const registered = new Map<string, unknown>();
	installAgyToolView({
		slots: {
			inject(_name, reg) { reg(); },
			register(opts, C) {
				if (opts.key) registered.set(opts.key, C);
				return () => {};
			},
		},
	});
	const agyTool = registered.get('agy_tool') as { $$typeof?: symbol } | undefined;
	const runCode = registered.get('run_code') as { $$typeof?: symbol } | undefined;
	assert.ok(agyTool && typeof agyTool === 'object', 'agy_tool slot should be wrapped in React.memo');
	assert.ok(runCode && typeof runCode === 'object', 'run_code slot should be wrapped in React.memo');
	assert.equal(String(agyTool.$$typeof), 'Symbol(react.memo)');
	assert.equal(String(runCode.$$typeof), 'Symbol(react.memo)');
});

test('perf: compaction mutation filter never reads textContent on large added div subtrees', () => {
	setupDom();
	const bigDiv = document.createElement('div');
	for (let i = 0; i < 6; i++) {
		const child = document.createElement('p');
		child.textContent = `Normal streaming paragraph ${i}`;
		bigDiv.appendChild(child);
	}
	let textReads = 0;
	Object.defineProperty(bigDiv, 'textContent', {
		configurable: true,
		get() {
			textReads++;
			return 'expensive subtree text';
		},
	});

	const relevantBig = hasRelevantCompactionMutation([
		{ type: 'childList', target: document.body, addedNodes: [bigDiv], removedNodes: [] } as unknown as MutationRecord,
	]);
	assert.equal(relevantBig, false);
	assert.equal(textReads, 0, 'large added <div> must never trigger full-subtree textContent flattening');

	// Modern anchor and legacy leaf <p> still match
	const anchorWrap = document.createElement('div');
	anchorWrap.innerHTML = '<p><a href="#agy-compaction?before=100&after=50">compacted</a></p>';
	assert.equal(
		hasRelevantCompactionMutation([
			{ type: 'childList', target: document.body, addedNodes: [anchorWrap], removedNodes: [] } as unknown as MutationRecord,
		]),
		true,
	);

	const legacyP = document.createElement('p');
	legacyP.textContent = '<div class="agy-compaction-card" data-before="100" data-after="40">';
	assert.equal(
		hasRelevantCompactionMutation([
			{ type: 'childList', target: document.body, addedNodes: [legacyP], removedNodes: [] } as unknown as MutationRecord,
		]),
		true,
	);
});

test('perf: installSettingsNavIcon ignores sidebar/header mutations outside settings dialogs', async () => {
	setupDom();
	const sidebar = document.createElement('aside');
	document.body.appendChild(sidebar);

	let navQueries = 0;
	const origQsa = document.querySelectorAll.bind(document);
	document.querySelectorAll = ((sel: string) => {
		if (sel.includes('.dsh-settings-nav')) navQueries++;
		return origQsa(sel);
	}) as typeof document.querySelectorAll;

	const dispose = installSettingsNavIcon({}, () => 'Antigravity');
	disposers.push(dispose);
	navQueries = 0;

	// Mutating unrelated sidebar/header DOM must trigger 0 nav sweeps.
	const dot = document.createElement('span');
	dot.className = 'sidebar-dot';
	sidebar.appendChild(dot);
	await wait(200);
	assert.equal(navQueries, 0, 'unrelated sidebar mutations must not scan settings nav rows');

	// Opening a dialog containing nav buttons DOES trigger marking.
	const dialog = document.createElement('div');
	dialog.setAttribute('role', 'dialog');
	const nav = document.createElement('nav');
	const btn = document.createElement('button');
	btn.textContent = 'Antigravity';
	nav.appendChild(btn);
	dialog.appendChild(nav);
	document.body.appendChild(dialog);

	const deadline = Date.now() + 1500;
	while (!btn.hasAttribute('data-dsh-agy-nav-icon') && Date.now() < deadline) await wait(20);
	assert.equal(btn.hasAttribute('data-dsh-agy-nav-icon'), true, 'opening settings dialog must mark Antigravity row');
});

test('perf: useSessionView sends If-None-Match and skips JSON parse and re-render on 304', async (t) => {
	setupDom();
	let fetches = 0;
	let jsonCalls = 0;
	const sentEtags: Array<string | null> = [];
	setGlobal('fetch', async (_url: unknown, init?: { headers?: Record<string, string> }) => {
		fetches++;
		const inm = init?.headers?.['If-None-Match'] ?? null;
		sentEtags.push(inm);
		if (inm === 'W/"sv-1"') {
			return { ok: false, status: 304, headers: { get: () => 'W/"sv-1"' }, json: async () => { jsonCalls++; return {}; } };
		}
		return {
			ok: true,
			status: 200,
			headers: { get: () => 'W/"sv-1"' },
			json: async () => {
				jsonCalls++;
				return {
					model: 'gemini-4-neon', family: 'google', accountId: 'acc_1', alias: 'Main', email: 'a@b.com',
					defaultAlias: false, systemHome: false, source: 'session', percent: 88, window: 'five-hour',
					stale: false, cooling: false, eligible: true,
				};
			},
		};
	});

	t.mock.timers.enable({ apis: ['setInterval'] });
	try {
		let renders = 0;
		const Probe = () => {
			renders++;
			const view = useSessionView('sess-etag-1');
			return h('div', null, view?.alias ?? 'loading');
		};
		const container = document.createElement('div');
		document.body.appendChild(container);
		const root = ReactDOMClient.createRoot(container);
		mountedRoots.push(root);
		await testUtils.act(async () => { root.render(h(Probe)); });
		await testUtils.act(async () => { await wait(15); });
		assert.equal(fetches, 1);
		assert.equal(jsonCalls, 1);
		assert.equal(sentEtags[0], null);
		const settledRenders = renders;

		t.mock.timers.tick(2500);
		await testUtils.act(async () => { await wait(15); });
		assert.equal(fetches, 2);
		assert.equal(sentEtags[1], 'W/"sv-1"', 'second poll must send cached ETag');
		assert.equal(jsonCalls, 1, '304 response must skip JSON parsing');
		assert.equal(renders, settledRenders, '304 response must not trigger a React re-render');
	} finally {
		t.mock.timers.reset();
	}
});

test('perf: /status ETag ignores volatile cacheStats/lastRun changes and serves 304 while 200 still includes them', async () => {
	cacheMetrics.reset();
	const webServer = fakeWebServer();
	const svc = fakeServices();
	registerRoutes(webServer, svc);
	const route = routeFor(webServer.routes, '/plugins/agy-link/status');

	const first = await invoke(route, fakeReq('GET'));
	assert.equal(first.status(), 200);
	const etag1 = first.headers().ETag;
	assert.ok(etag1, '/status must emit an ETag');
	assert.ok('cacheStats' in (first.json() as Record<string, unknown>));

	// Mutate diagnostic-only cacheStats and lastRun without touching any UI field
	cacheMetrics.record({
		at: Date.now(),
		reason: 'none',
		stats: { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 50, contextTokens: 1000, hitPercent: 90 },
		model: 'm1',
	});
	(svc as { lastRun: unknown }).lastRun = { processOk: true, processCode: '0', durationMs: 123, model: 'm1', toolErrors: [] };

	const secondReq = { ...(fakeReq('GET', '/plugins/agy-link/status') as Record<string, unknown>), headers: { 'if-none-match': etag1 } };
	const second = await invoke(route, secondReq);
	assert.equal(second.status(), 304, 'changing only cacheStats/lastRun must return 304 Not Modified');
	assert.equal(second.headers().ETag, etag1);

	// A fresh uncached request (no If-None-Match) still receives the updated diagnostic fields
	const fresh = await invoke(route, fakeReq('GET'));
	assert.equal(fresh.status(), 200);
	const freshBody = fresh.json() as { cacheStats?: { today?: { turns?: number } }; lastRun?: { durationMs?: number } };
	assert.equal(freshBody.cacheStats?.today?.turns, 1);
	assert.equal(freshBody.lastRun?.durationMs, 123);
	cacheMetrics.reset();
});

test('perf: infinite client CSS animations honor prefers-reduced-motion', () => {
	assert.match(GLOBAL_CSS, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.agy-spinner[\s\S]*\.agy-live-dot[\s\S]*\.agy-shimmer-track::after[\s\S]*animation:\s*none/);
	setupDom();
	injectTranslateStyles();
	injectImageStyles();
	const tslCss = document.getElementById('dsh-agy-link-tsl-css-v2')?.textContent ?? '';
	const imgCss = document.getElementById('dsh-agy-link-images-css')?.textContent ?? '';
	assert.match(tslCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.agy-tsl-spinner[\s\S]*animation:\s*none/);
	assert.match(imgCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.agy-lightbox-spinner-ring[\s\S]*\.agy-sidebar-media-spinner[\s\S]*animation:\s*none/);
});
