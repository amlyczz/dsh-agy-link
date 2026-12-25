// Scroll & render performance regression suite for dsh-agy-link client modules.
// Pins all P0/P1/P2 invariants: zero getComputedStyle reflow on scroll toggles,
// scrim/header-only wheel blocking, overlay-scoped agy-scrolling class, shared
// document.body observer, scroll-idle/selector gating for TranslateAction and
// tool-seats, and ETag/dedup polling on /orchestration.
import '../helpers/client-render.ts';
import { React } from '../helpers/client-render.ts';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import test, { afterEach, beforeEach } from 'node:test';

const nodeRequire = createRequire(import.meta.url);
const { JSDOM } = nodeRequire('jsdom') as { JSDOM: new (html?: string, options?: Record<string, unknown>) => any };
const ReactDOMClient = nodeRequire('react-dom/client') as any;
const testUtils = nodeRequire('react-dom/test-utils') as any;

import { activeBodyObserverCountForTest, observeBodyMutations } from '../../src/client/dom-observer.ts';
import { installAgentEmbedRenderer } from '../../src/client/embed.ts';
import { installSettingsNavIcon } from '../../src/client/icons.ts';
import { installAutoExpandReasoning, disposeAutoExpandReasoning } from '../../src/client/reasoning.ts';
import { installMermaidRendering, disposeMermaidRendering } from '../../src/client/mermaid.ts';
import { installDecisionChips } from '../../src/client/decisions.ts';
import { installCompactionCard } from '../../src/client/compaction.ts';
import { installImageEnhancer } from '../../src/client/images/scanner.ts';
import {
	disposeScrollListener,
	ensureScrollListener,
	isOverlaySuspended,
	setOverlaySuspended,
	setScrollActiveForTest,
	settleScrollForTest,
} from '../../src/client/scroll-guard.ts';
import { disposeStatusPolling, publishStatusSnapshot, useAgyStatus } from '../../src/client/status.ts';
import { createSettingsSection } from '../../src/client/sections/SettingsSection.ts';
import { setActionState, TranslateAction } from '../../src/client/translate-state.ts';
import {
	resetToolSeatsClientForTests,
	subscribeToolSeats,
	toolSeatFor,
} from '../../src/client/orchestration/seats.ts';
import {
	resetOrchestrationDataForTests,
	useOrchestration,
} from '../../src/client/orchestration/data.ts';
import { Modal } from '../../src/client/ui/Modal.ts';
import { setServicesContext } from '../../src/client/services.ts';
import { resetTranslatorForTest } from '../../src/client/i18n-bridge.ts';
import { register as registerOrchestration } from '../../src/transport/http/routes/orchestration.ts';
import type { Route } from '../../src/transport/http/respond.ts';

const h = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement;

const GLOBAL_KEYS = [
	'window', 'document', 'navigator', 'MutationObserver',
	'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLAnchorElement', 'HTMLImageElement',
	'Node', 'Element', 'Event', 'InputEvent', 'KeyboardEvent', 'MouseEvent', 'WheelEvent', 'CustomEvent',
	'URL', 'URLSearchParams', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
	'IS_REACT_ACT_ENVIRONMENT',
] as const;

let dom: any;
let saved: Array<[string, PropertyDescriptor | undefined]> = [];
const disposers: Array<() => void> = [];
const mountedRoots: any[] = [];
const trackedTimers = new Set<any>();
const origSetTimeout = globalThis.setTimeout;
const origClearTimeout = globalThis.clearTimeout;
const wait = (ms: number): Promise<void> => new Promise((r) => origSetTimeout(r, ms));
async function waitFor(predicate: () => unknown, timeoutMs = 1500): Promise<void> {
	for (const deadline = Date.now() + timeoutMs; Date.now() < deadline && !predicate(); ) await wait(20);
}

function setGlobal(key: string, value: unknown): void {
	saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
	Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

function installDom(): any {
	saved = [];
	dom = new JSDOM('<!doctype html><html lang="en"><body></body></html>', {
		pretendToBeVisual: true,
		url: 'http://127.0.0.1:4100/',
	});
	const w = dom.window;
	globalThis.setTimeout = ((cb: any, ms?: number, ...args: any[]) => {
		const id = origSetTimeout((...cbArgs: any[]) => {
			trackedTimers.delete(id);
			cb(...cbArgs);
		}, ms, ...args);
		trackedTimers.add(id);
		return id;
	}) as typeof globalThis.setTimeout;
	globalThis.clearTimeout = ((id: any) => {
		trackedTimers.delete(id);
		origClearTimeout(id);
	}) as typeof globalThis.clearTimeout;
	w.setTimeout = globalThis.setTimeout;
	w.clearTimeout = globalThis.clearTimeout;
	for (const key of GLOBAL_KEYS) {
		if (key !== 'window' && key !== 'document' && key !== 'navigator' && key !== 'requestAnimationFrame' && key !== 'cancelAnimationFrame') {
			setGlobal(key, (w as any)[key]);
		}
	}
	setGlobal('window', w);
	setGlobal('document', w.document);
	setGlobal('navigator', w.navigator);
	setGlobal('requestAnimationFrame', (cb: (t: number) => void) => origSetTimeout(() => cb(0), 0) as unknown as number);
	setGlobal('cancelAnimationFrame', (id: number) => origClearTimeout(id));
	setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
	return w;
}

async function act(fn: () => void | Promise<void>): Promise<void> {
	await testUtils.act(async () => { await fn(); });
}

async function mount(element: unknown): Promise<{ container: HTMLElement; unmount: () => Promise<void> }> {
	const container = document.createElement('div');
	document.body.appendChild(container);
	const root = ReactDOMClient.createRoot(container);
	mountedRoots.push(root);
	await act(() => { root.render(element); });
	return { container, unmount: async () => { await act(() => { root.unmount(); }); } };
}

beforeEach(() => {
	setScrollActiveForTest(false);
	setOverlaySuspended(false);
	resetToolSeatsClientForTests();
	resetOrchestrationDataForTests();
	installDom();
	publishStatusSnapshot({ showHeaderBadge: true, showTranslateAction: true });
});

afterEach(async () => {
	for (const root of mountedRoots.splice(0)) {
		try { await act(() => { root.unmount(); }); } catch { /* ignore */ }
	}
	for (const d of disposers.splice(0)) {
		try { d(); } catch { /* ignore */ }
	}
	disposeAutoExpandReasoning();
	disposeMermaidRendering();
	disposeStatusPolling();
	disposeScrollListener();
	resetToolSeatsClientForTests();
	resetOrchestrationDataForTests();
	setServicesContext(null);
	resetTranslatorForTest();
	for (const id of trackedTimers) {
		try { origClearTimeout(id); } catch { /* ignore */ }
	}
	trackedTimers.clear();
	globalThis.setTimeout = origSetTimeout;
	globalThis.clearTimeout = origClearTimeout;
	for (const [key, desc] of saved.reverse()) {
		if (desc !== undefined) Object.defineProperty(globalThis, key, desc);
		else delete (globalThis as Record<string, unknown>)[key];
	}
	saved = [];
	if (dom !== undefined) {
		try { dom.window.close(); } catch { /* ignore */ }
		dom = undefined;
	}
});

test('perf P0-1: embed themeObserver does zero getComputedStyle reads on 0 frames or agy-scrolling toggles', async () => {
	let csCalls = 0;
	const origCs = window.getComputedStyle;
	setGlobal('getComputedStyle', (el: Element) => {
		csCalls++;
		return origCs(el);
	});

	const dispose = installAgentEmbedRenderer();
	disposers.push(dispose);

	// 1. With 0 embed iframes, changing theme/scroll classes must never call getComputedStyle.
	document.documentElement.classList.toggle('agy-scrolling', true);
	document.documentElement.classList.toggle('agy-scrolling', false);
	document.documentElement.setAttribute('data-theme', 'dark');
	await wait(25);
	assert.equal(csCalls, 0, '0 embeds must incur 0 getComputedStyle calls');

	// 2. Even WITH an active embed iframe, transient scroll/modal class toggles stay a no-op.
	const link = document.createElement('a');
	link.setAttribute('href', 'http://127.0.0.1:4100/plugins/agy-link/embed?path=%2Ftmp%2Fw.html');
	link.textContent = 'Widget: w.html';
	document.body.appendChild(link);
	await waitFor(() => document.querySelector('iframe.agy-embed-frame'));
	assert.ok(document.querySelector('iframe.agy-embed-frame'), 'embed iframe mounted');
	csCalls = 0;

	document.documentElement.classList.add('agy-scrolling', 'agy-modal-open');
	await wait(25);
	document.documentElement.classList.remove('agy-scrolling', 'agy-modal-open');
	await wait(25);
	assert.equal(csCalls, 0, 'transient agy-scrolling / agy-modal-open toggles must not call getComputedStyle');

	// Real theme changes DO sync via rAF.
	document.documentElement.setAttribute('data-theme', 'light');
	await waitFor(() => csCalls >= 1);
	assert.equal(csCalls, 1, 'real theme attribute change syncs theme once');
});

test('perf P0-2: Modal wheel isolation blocks scrim/header locally while keeping .agy-modal-body native', async () => {
	const view = await mount(h(Modal, {
		heading: 'Console',
		closeLabel: 'Close',
		onClose: () => {},
		children: h('div', { className: 'agy-inner-scroll-target' }, 'body'),
	}));
	const scrim = document.querySelector('.agy-modal-scrim') as HTMLElement;
	const head = document.querySelector('.agy-modal-head') as HTMLElement;
	const inner = document.querySelector('.agy-inner-scroll-target') as HTMLElement;
	assert.ok(scrim && head && inner);

	const evScrim = new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 });
	scrim.dispatchEvent(evScrim);
	assert.equal(evScrim.defaultPrevented, true, 'scrim must block wheel chaining');

	const evHead = new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 });
	head.dispatchEvent(evHead);
	assert.equal(evHead.defaultPrevented, true, 'header must block wheel chaining');

	const evBody = new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 });
	inner.dispatchEvent(evBody);
	assert.equal(evBody.defaultPrevented, false, 'wheel inside .agy-modal-body must not hit a non-passive blocker');

	await view.unmount();
});

test('perf P0-3: scroll-guard only toggles html.agy-scrolling when an overlay or settings view is active', async () => {
	disposeScrollListener();
	setOverlaySuspended(false);
	ensureScrollListener();

	window.dispatchEvent(new window.Event('wheel'));
	assert.equal(document.documentElement.classList.contains('agy-scrolling'), false, 'timeline scrolling must not dirty html classList');
	await wait(180);

	setOverlaySuspended(true);
	window.dispatchEvent(new window.Event('wheel'));
	assert.equal(document.documentElement.classList.contains('agy-scrolling'), true, 'overlay scrolling pauses animations via html.agy-scrolling');
	await wait(180);
	assert.equal(document.documentElement.classList.contains('agy-scrolling'), false, 'scroll settle removes html.agy-scrolling');
});

test('perf P0-4: installSettingsNavIcon ignores conversation scroll mutations and defers during active scroll', async () => {
	const scroller = document.createElement('div');
	scroller.setAttribute('data-conversation-scroll', '');
	document.body.appendChild(scroller);

	const dialog = document.createElement('div');
	dialog.setAttribute('role', 'dialog');
	const nav = document.createElement('nav');
	const firstTab = document.createElement('a');
	firstTab.setAttribute('role', 'tab');
	firstTab.textContent = 'Antigravity';
	nav.appendChild(firstTab);
	dialog.appendChild(nav);
	document.body.appendChild(dialog);

	let navQueries = 0;
	const origQsa = document.querySelectorAll.bind(document);
	document.querySelectorAll = ((sel: string) => {
		if (sel.includes('aside')) navQueries++;
		return origQsa(sel);
	}) as typeof document.querySelectorAll;

	const dispose = installSettingsNavIcon({}, () => 'Antigravity');
	disposers.push(dispose);
	assert.equal(firstTab.hasAttribute('data-dsh-agy-nav-icon'), true);
	navQueries = 0;

	// 1. Virtualizer mutations inside [data-conversation-scroll] must trigger 0 nav sweeps.
	const msg = document.createElement('p');
	msg.textContent = 'History message row';
	scroller.appendChild(msg);
	await wait(190);
	assert.equal(navQueries, 0, 'conversation scroll mutations must never scan nav rows');

	// 2. Nav mutations while scrolling defer until idle.
	setScrollActiveForTest(true);
	const secondTab = document.createElement('a');
	secondTab.setAttribute('role', 'tab');
	secondTab.textContent = 'Antigravity';
	nav.appendChild(secondTab);
	await wait(190);
	assert.equal(navQueries, 0, 'active scroll must defer nav sync');
	assert.equal(secondTab.hasAttribute('data-dsh-agy-nav-icon'), false);

	setScrollActiveForTest(false);
	settleScrollForTest();
	await wait(190);
	assert.equal(secondTab.hasAttribute('data-dsh-agy-nav-icon'), true, 'nav row is marked after scroll settles + debounce');
});

test('perf P1-1: all 6 DOM scanners share one body observer and gate callbacks when interaction-locked', async () => {
	assert.equal(activeBodyObserverCountForTest(), 0);
	let dispatches = 0;
	const unsub = observeBodyMutations(() => { dispatches++; });
	disposers.push(unsub);
	assert.equal(activeBodyObserverCountForTest(), 1);

	// Installing all 6 production scanners keeps a single shared document.body observer.
	disposers.push(installAutoExpandReasoning());
	disposers.push(installMermaidRendering());
	disposers.push(installImageEnhancer());
	disposers.push(installDecisionChips());
	disposers.push(installCompactionCard());
	disposers.push(installAgentEmbedRenderer());
	assert.equal(activeBodyObserverCountForTest(), 1, 'multiple scanners share one document.body MutationObserver');

	setScrollActiveForTest(true);
	document.body.appendChild(document.createElement('div'));
	await Promise.resolve();
	assert.equal(dispatches, 0, 'interaction lock suppresses shared observer dispatch mid-scroll');

	setScrollActiveForTest(false);
	document.body.appendChild(document.createElement('div'));
	await Promise.resolve();
	assert.equal(dispatches, 1, 'shared observer resumes dispatch once unlocked');
});

test('perf P0-5: TranslateAction skips hidden/scrolled-past probes, caches settled probes, and ignores unrelated status ticks', async () => {
	let stateFetches = 0;
	let statusVisible = false;
	setGlobal('fetch', async (url: unknown) => {
		if (String(url).includes('/translate/state')) {
			stateFetches++;
			return { ok: true, status: 200, json: async () => ({ state: 'idle' }) };
		}
		return { ok: true, status: 200, json: async () => ({ showTranslateAction: statusVisible }) };
	});

	// (a) Hidden action issues 0 probes.
	setActionState('s-hid\u0000m-hid', 'idle');
	publishStatusSnapshot({ showTranslateAction: false });
	const hid = await mount(h(TranslateAction, { sessionId: 's-hid', messageId: 'm-hid' }));
	await wait(15);
	assert.equal(stateFetches, 0, 'hidden action must not fetch /translate/state');
	await hid.unmount();

	// (b) Scrolling past and unmounting before settle issues 0 probes.
	statusVisible = true;
	publishStatusSnapshot({ showTranslateAction: true });
	setActionState('s-scr\u0000m-scr', 'idle');
	setScrollActiveForTest(true);
	const scr = await mount(h(TranslateAction, { sessionId: 's-scr', messageId: 'm-scr' }));
	await wait(15);
	assert.equal(stateFetches, 0, 'mid-scroll mount must defer probe');
	await scr.unmount();
	setScrollActiveForTest(false);
	settleScrollForTest();
	await wait(15);
	assert.equal(stateFetches, 0, 'unmounted before settle must never fire deferred probe');

	// (c) Remounting a settled message reuses TTL cache without re-fetching.
	setActionState('s-cache\u0000m-cache', 'idle');
	const first = await mount(h(TranslateAction, { sessionId: 's-cache', messageId: 'm-cache' }));
	await wait(15);
	assert.equal(stateFetches, 1);
	await first.unmount();
	const second = await mount(h(TranslateAction, { sessionId: 's-cache', messageId: 'm-cache' }));
	await wait(15);
	assert.equal(stateFetches, 1, 'cached probe avoids duplicate fetch on virtualizer remount');
	await second.unmount();
	setActionState('s-cache\u0000m-cache', 'idle');

	// (d) Unrelated status snapshots do not re-render TranslateAction.
	let renders = 0;
	const Tracked = (p: Record<string, unknown>) => {
		renders++;
		return TranslateAction(p);
	};
	setActionState('s-sel\u0000m-sel', 'idle');
	const selView = await mount(h(Tracked, { sessionId: 's-sel', messageId: 'm-sel' }));
	await wait(15);
	const baselineRenders = renders;
	await act(async () => {
		publishStatusSnapshot({ showTranslateAction: true, defaultModel: 'changed-unrelated-field' });
		await Promise.resolve();
	});
	assert.equal(renders, baselineRenders, 'unrelated status field must not re-render TranslateAction');
	await selView.unmount();
	setActionState('s-sel\u0000m-sel', 'idle');
});

test('perf P0-5: tool-seats scopes notifications per run and defers mid-scroll fetches', async () => {
	const fetches: string[] = [];
	setGlobal('fetch', async (url: unknown) => {
		const run = new URL(String(url), 'http://127.0.0.1:4100').searchParams.get('run') ?? '';
		fetches.push(run);
		return { ok: true, status: 200, json: async () => ({ ok: true, seats: { 1: { seat: 'executor' } } }) };
	});

	let callsA = 0;
	let callsB = 0;
	const unsubA = subscribeToolSeats(() => { callsA++; }, 'run-A');
	const unsubB = subscribeToolSeats(() => { callsB++; }, 'run-B');
	disposers.push(unsubA, unsubB);

	assert.equal(toolSeatFor('run-A', 1), undefined);
	await wait(20);
	assert.equal(callsA, 1, 'run-A listener notified');
	assert.equal(callsB, 0, 'run-B listener must NOT be notified when run-A updates');

	// Mid-scroll request for run-C with no active run-C listener is dropped on settle.
	setScrollActiveForTest(true);
	toolSeatFor('run-C', 1);
	toolSeatFor('run-B', 1);
	assert.deepEqual(fetches, ['run-A'], 'no fetches mid-scroll');
	setScrollActiveForTest(false);
	settleScrollForTest();
	await wait(20);
	assert.deepEqual(fetches, ['run-A', 'run-B'], 'only subscribed runs fetch when scroll settles');
});

test('perf P2: /orchestration emits ETag/304 and orchestration client skips unchanged payloads', async (t) => {
	// 1. Server route ETag + 304 check
	const routes = new Map<string, Route['handler']>();
	// The route consults `showOrchestration` (issue #269), so the fixture must
	// answer `getConfig()` like the real HostServices does.
	registerOrchestration(
		(r) => routes.set(r.path, r.handler),
		{ getConfig: () => ({ showOrchestration: true }) } as never,
	);
	const handler = routes.get('/plugins/agy-link/orchestration')!;

	const invokeRoute = async (headers: Record<string, string> = {}) => {
		const req = new EventEmitter() as EventEmitter & { url: string; headers: Record<string, string> };
		req.url = '/plugins/agy-link/orchestration?session=s1';
		req.headers = headers;
		let status = 0;
		let outHeaders: Record<string, string> = {};
		let body = '';
		let doneResolve: () => void = () => {};
		const done = new Promise<void>((r) => { doneResolve = r; });
		handler(req, {
			writeHead(s: number, h: Record<string, string>) {
				status = s;
				outHeaders = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
			},
			end(b?: unknown) {
				body = typeof b === 'string' ? b : '';
				doneResolve();
			},
		});
		await done;
		return { status, headers: outHeaders, body };
	};

	const r1 = await invokeRoute();
	assert.equal(r1.status, 200);
	assert.ok(r1.headers.etag?.startsWith('W/"'));
	const r2 = await invokeRoute({ 'if-none-match': r1.headers.etag! });
	assert.equal(r2.status, 304);
	assert.equal(r2.body, '');

	// 2. Client store dedup on identical 200 and 304
	let fetchCount = 0;
	let return304 = false;
	const sentIfNoneMatch: Array<string | null> = [];
	setGlobal('fetch', async (_url: unknown, init?: { headers?: Record<string, string> }) => {
		fetchCount++;
		sentIfNoneMatch.push(init?.headers?.['If-None-Match'] ?? null);
		if (return304) return { ok: false, status: 304, headers: { get: () => 'W/"s1"' } };
		return {
			ok: true,
			status: 200,
			headers: { get: (name: string) => (name.toLowerCase() === 'etag' ? 'W/"s1"' : null) },
			json: async () => ({
				ok: true,
				orchestration: { session: 's1', conversationId: 'c1', live: false, seats: [], steps: [], todos: [], context: {}, subagents: [], background: [], updatedAt: 1 },
			}),
		};
	});

	let renders = 0;
	let refreshFn: () => void = () => {};
	const Harness = () => {
		renders++;
		const st = useOrchestration('s1');
		refreshFn = st.refresh;
		return h('div', null, st.loaded ? 'loaded' : 'loading');
	};
	t.mock.timers.enable({ apis: ['setTimeout'] });
	try {
		const view = await mount(h(Harness));
		await wait(20);
		assert.equal(fetchCount, 1);
		const afterLoadRenders = renders;

		// Scheduled poll sends If-None-Match and skips render cleanly on 304.
		return304 = true;
		t.mock.timers.tick(5_000);
		await act(async () => { await wait(20); });
		assert.equal(fetchCount, 2);
		assert.equal(sentIfNoneMatch[1], 'W/"s1"', 'scheduled poll must send cached ETag');
		assert.equal(renders, afterLoadRenders, '304 Not Modified must skip re-render');

		// Identical 200 payload (on manual refresh which omits ETag) also skips re-render.
		return304 = false;
		await act(async () => {
			refreshFn();
			await wait(20);
		});
		assert.equal(fetchCount, 3);
		assert.equal(renders, afterLoadRenders, 'identical snapshot JSON must skip redundant re-render');

		await view.unmount();
	} finally {
		t.mock.timers.reset();
	}
});

test('perf P1-4: embedded Plugins-page SettingsSection (isModal=false) does not suspend scanners or toggle html.agy-scrolling', async () => {
	disposeScrollListener();
	setOverlaySuspended(false);
	ensureScrollListener();
	publishStatusSnapshot({ auth: { phase: 'ok' }, pool: { accounts: [] }, catalogModels: [], hiddenModels: [], selectedModels: [] } as never);
	setGlobal('fetch', async () => ({
		ok: true,
		status: 200,
		headers: { get: () => 'W/"s-emb"' },
		json: async () => ({ auth: { phase: 'ok' }, pool: { accounts: [] }, catalogModels: [], hiddenModels: [], selectedModels: [] }),
	}));

	const locale = { bind: () => (k: string) => k, subscribe: () => () => {} };
	const AgySettingsSection = createSettingsSection(locale as never);

	// 1. Embedded Plugins page (`isModal: false`): must NOT acquire overlay suspend or toggle html.agy-scrolling
	const embedded = await mount(h(AgySettingsSection, { isModal: false }));
	assert.equal(isOverlaySuspended(), false, 'embedded Plugins-page section must not acquire overlay suspend');
	window.dispatchEvent(new window.Event('wheel'));
	assert.equal(document.documentElement.classList.contains('agy-scrolling'), false, 'embedded Plugins-page scroll must not toggle html.agy-scrolling');
	await wait(180);
	await embedded.unmount();

	// 2. Overlay Settings dialog (`isModal: undefined`) / Modal (`isModal: true`): DOES acquire overlay suspend
	const overlay = await mount(h(AgySettingsSection));
	assert.equal(isOverlaySuspended(), true, 'overlay Settings dialog must acquire overlay suspend');
	await overlay.unmount();
	assert.equal(isOverlaySuspended(), false, 'unmounting overlay Settings releases suspend');
});

test('perf P1-5: status polling ignores diagnostic-only cacheStats/lastRun changes to avoid re-renders', async () => {
	let renders = 0;
	let refreshFn: () => Promise<void> = async () => {};
	let tick = 1;
	setGlobal('fetch', async () => ({
		ok: true,
		status: 200,
		headers: { get: () => `W/"tick-${tick}"` },
		json: async () => ({
			auth: { phase: 'ok' },
			pool: { accounts: [] },
			cacheStats: { today: { date: '2026-12-01', turns: tick } },
			lastRun: { processOk: true, processCode: '0', durationMs: tick * 10, model: 'm', toolErrors: [] },
		}),
	}));

	const Harness = () => {
		renders++;
		const { refresh } = useAgyStatus();
		refreshFn = refresh;
		return h('div', null, 'ok');
	};
	const view = await mount(h(Harness));
	await wait(25);
	const afterInitial = renders;

	tick = 2;
	await act(async () => {
		await refreshFn();
		await wait(25);
	});
	assert.equal(renders, afterInitial, 'diagnostic-only cacheStats/lastRun changes must not re-render UI consumers');
	await view.unmount();
});
