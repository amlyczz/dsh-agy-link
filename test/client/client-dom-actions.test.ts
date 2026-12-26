import "../helpers/client-render.ts";
import { renderToStaticMarkup } from "../helpers/client-render.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  act, createElement, getClipboardWrites, installDom, markdownWithImageSpan, mount, registerDomHooks, setGlobal, track, wait,
} from "../helpers/client-dom-harness.ts";
import { openLightbox } from '../../src/client/images/lightbox.ts';
import { hasRelevantMutation } from '../../src/client/images/mutation-filter.ts';
import { installImageEnhancer, openInRightSidebar, scanAndEnhanceImages, setClientContext } from '../../src/client/images/scanner.ts';
import { installDecisionChips, insertTextIntoChatComposer, scanAndEnhanceDecisions } from '../../src/client/decisions.ts';
import {
	buildCompactionRow,
	installCompactionCard,
	scanAndEnhanceCompactionCards,
} from '../../src/client/compaction.ts';
import { scan as scanMermaidBlocks } from '../../src/client/mermaid-render.ts';
import {
	disposeScrollListener,
	ensureScrollListener,
	isInteractionLocked,
	isOverlaySuspended,
	isScrollActive,
	onScrollSettle,
	setOverlaySuspended,
	setScrollActiveForTest,
	settleScrollForTest,
} from '../../src/client/scroll-guard.ts';
import { actionStateOf, setActionState, TranslateAction } from '../../src/client/translate-state.ts';
import { disposeStatusPolling, publishStatusSnapshot } from '../../src/client/status.ts';
import { TranslationCard } from '../../src/client/translate-card.ts';
import { QuestionCardBody } from '../../src/client/toolview/question-card.ts';
import { clearExpandedToolBlockKeysForTest, expandToolBlockKeyForTest } from '../../src/client/toolview/toggle.ts';
import { AgyCodeToolView, AgyRunCodeToolView, runCodeModel } from '../../src/client/toolview/run-code-view.ts';
import { createSessionStatus } from '../../src/client/sections/SessionStatus.ts';
import { defaultPoolData } from '../../src/common/pool-types.ts';
registerDomHooks();
// ---------------------------------------------------------------------------
// 5. translate action + card (click / state transitions / copy / collapse)
// ---------------------------------------------------------------------------

const ACTION_KEY = 'sess-dom\u0000msg-dom';

test('translate action: click posts, transitions to done, and early-returns while working', async () => {
	let postCalls = 0;
	let stateCalls = 0;
	setGlobal('fetch', async (url: unknown) => {
		const path = String(url);
		if (path.includes('/translate/state')) {
			stateCalls++;
			return { ok: true, status: 200, json: async () => ({ state: 'idle' }) };
		}
		// The action now subscribes to the shared status snapshot (issue #105);
		// its poll is a GET and must not be counted as a translate POST.
		if (path.includes('/plugins/agy-link/status')) {
			return { ok: true, status: 200, json: async () => ({ showTranslateAction: true }) };
		}
		postCalls++;
		return { ok: true, status: 200, json: async () => ({ ok: true }) };
	});
	setActionState(ACTION_KEY, 'idle');
	// Pre-create the singleton tooltip node: jsdom's `isConnected` is a getter,
	// so the module's fallback `created.isConnected = true` would throw. A real
	// connected node short-circuits that branch (browser behaviour is identical).
	const tip = document.createElement('div');
	tip.id = 'dsh-agy-link-tsl-tip';
	tip.setAttribute('role', 'tooltip');
	document.body.appendChild(tip);
	const { container, root } = await mount(createElement(TranslateAction, { messageId: 'msg-dom', sessionId: 'sess-dom' }));
	const btn = () => container.querySelector('.agy-tsl-icon') as HTMLButtonElement;
	assert.equal(btn().getAttribute('data-state'), 'idle');
	await act(async () => { btn().click(); await Promise.resolve(); });
	await wait(10);
	assert.equal(btn().getAttribute('data-state'), 'done');
	assert.equal(postCalls, 1, 'exactly one POST to /translate (no double submit)');
	assert.ok(stateCalls >= 1, 'at least one state probe on mount');
	assert.equal(actionStateOf(ACTION_KEY), 'done');

	// External state publication re-renders the action and disables it.
	await act(async () => { setActionState(ACTION_KEY, 'working'); await Promise.resolve(); });
	assert.equal(btn().getAttribute('data-state'), 'working');
	assert.equal(btn().disabled, true, 'working disables the button');
	assert.equal(postCalls, 1, 'no extra POST was issued');
	await act(() => { root.unmount(); });
	setActionState(ACTION_KEY, 'idle');
});

test('translate action: a reply busy on mount (auto-translate) keeps probing and settles, no stuck spinner', async () => {
	const replies = ['busy', 'busy', 'ready'];
	let stateCalls = 0;
	setGlobal('fetch', async (url: unknown) => {
		if (String(url).includes('/translate/state')) {
			const state = replies[Math.min(stateCalls, replies.length - 1)];
			stateCalls++;
			return { ok: true, status: 200, json: async () => ({ state }) };
		}
		return { ok: true, status: 200, json: async () => ({ showTranslateAction: true }) };
	});
	// Capture only the busy re-probe (3 s); everything else keeps real timers.
	const realSetTimeout = globalThis.setTimeout;
	const pending: Array<() => void> = [];
	setGlobal('setTimeout', (fn: () => void, ms?: number, ...rest: unknown[]) => {
		if (ms === 3_000) { pending.push(fn); return 0; }
		return realSetTimeout(fn, ms, ...rest);
	});
	const fire = async (): Promise<void> => {
		await act(async () => { pending.splice(0).forEach((fn) => fn()); await wait(5); });
	};
	setActionState(ACTION_KEY, 'idle');
	const { container, root } = await mount(createElement(TranslateAction, { messageId: 'msg-dom', sessionId: 'sess-dom' }));
	await act(async () => { await wait(5); });
	const btn = () => container.querySelector('.agy-tsl-icon') as HTMLButtonElement;
	assert.equal(btn().getAttribute('data-state'), 'working', 'host busy on mount shows the spinner');
	assert.equal(pending.length, 1, 'a re-probe is scheduled while busy');
	await fire();
	assert.equal(btn().getAttribute('data-state'), 'working');
	await fire();
	assert.equal(btn().getAttribute('data-state'), 'done', 'the spinner settles once the record lands');
	assert.equal(stateCalls, 3);
	assert.equal(pending.length, 0, 'probing stops once settled');
	await act(() => { root.unmount(); });

	// The host finishing without a record (failed) releases the spinner.
	replies.splice(0, replies.length, 'busy', 'idle');
	stateCalls = 0;
	setActionState(ACTION_KEY, 'idle');
	const second = await mount(createElement(TranslateAction, { messageId: 'msg-dom', sessionId: 'sess-dom' }));
	await act(async () => { await wait(5); });
	await fire();
	assert.equal((second.container.querySelector('.agy-tsl-icon') as HTMLButtonElement).getAttribute('data-state'), 'idle');
	await act(() => { second.root.unmount(); });
	setActionState(ACTION_KEY, 'idle');
});

test('status publish is deferred mid-scroll, flushed on settle, and re-binds after teardown', async () => {
	setGlobal('fetch', async () => ({ ok: true, status: 200, json: async () => ({ showTranslateAction: true }) }));
	setActionState(ACTION_KEY, 'idle');
	publishStatusSnapshot({ showTranslateAction: true });
	const { container, root } = await mount(createElement(TranslateAction, { messageId: 'msg-scroll-defer', sessionId: 'sess-scroll-defer' }));
	assert.ok(container.querySelector('.agy-tsl-icon'), 'the action starts visible');

	// A poll that lands mid-gesture must not re-render the console tree.
	setScrollActiveForTest(true);
	publishStatusSnapshot({ showTranslateAction: false });
	await act(async () => { await Promise.resolve(); });
	assert.ok(container.querySelector('.agy-tsl-icon'), 'mid-scroll publish must be deferred');

	// Settling the gesture flushes the newest snapshot once.
	await act(async () => { settleScrollForTest(); await Promise.resolve(); });
	assert.equal(container.querySelector('.agy-tsl-icon'), null, 'settle must deliver the deferred snapshot');

	// Teardown clears the scroll listeners; the next deferred publish must
	// re-subscribe instead of leaving a permanently stale console.
	disposeStatusPolling();
	disposeScrollListener();
	setScrollActiveForTest(true);
	publishStatusSnapshot({ showTranslateAction: true });
	await act(async () => { settleScrollForTest(); await Promise.resolve(); });
	assert.ok(container.querySelector('.agy-tsl-icon'), 'a deferred publish after teardown re-binds the idle listener');

	await act(() => { root.unmount(); });
	setScrollActiveForTest(false);
	disposeStatusPolling();
	setActionState(ACTION_KEY, 'idle');
});

test('translate action: hidden by showTranslateAction=false and restored live (issue #105)', async () => {
	let visible = false;
	setGlobal('fetch', async () => ({ ok: true, status: 200, json: async () => ({ showTranslateAction: visible }) }));
	setActionState(ACTION_KEY, 'idle');
	publishStatusSnapshot({ showTranslateAction: false });
	const { container, root } = await mount(createElement(TranslateAction, { messageId: 'msg-dom', sessionId: 'sess-dom' }));
	assert.equal(container.querySelector('.agy-tsl-icon'), null, 'an explicit false must remove the whole action');

	visible = true;
	await act(async () => { publishStatusSnapshot({ showTranslateAction: true }); await Promise.resolve(); });
	assert.ok(container.querySelector('.agy-tsl-icon'), 're-enabling must restore the button without a remount');
	await act(() => { root.unmount(); });
	setActionState(ACTION_KEY, 'idle');
});

test('translate card: copy, collapse and show-original handlers', async () => {
	const { container, root } = await mount(createElement(TranslationCard, {
		node: { data: { text: '译文正文', original: 'source text' } },
		t: (key: string) => ({ 'tsl.copy': '复制', 'tsl.copied': '已复制', 'tsl.collapse': '收起', 'tsl.expand': '展开', 'tsl.showOriginal': '显示原文', 'tsl.hideOriginal': '隐藏原文', 'tsl.badge': 'Gemini 译文' } as Record<string, string>)[key] ?? key,
	}));
	const buttons = () => Array.from(container.querySelectorAll('.agy-tsl-btn')) as HTMLButtonElement[];
	const copy = buttons().find((b) => (b.textContent ?? '').includes('复制'))!;
	await act(async () => { copy.click(); await Promise.resolve(); });
	assert.deepEqual(getClipboardWrites(), ['译文正文']);
	assert.ok(copy.textContent?.includes('已复制'));

	const show = buttons().find((b) => (b.textContent ?? '').includes('显示原文'))!;
	await act(() => { show.click(); });
	assert.ok(container.querySelector('.agy-tsl-original'), 'original revealed');
	assert.equal((container.querySelector('.agy-tsl-original') as HTMLElement).textContent, 'source text');

	const collapse = buttons().find((b) => (b.textContent ?? '').includes('收起'))!;
	await act(() => { collapse.click(); });
	assert.equal(container.querySelector('.agy-tsl-body'), null, 'body collapsed');
	await act(async () => { await wait(10); }); // wait for react render
	await act(() => { root.unmount(); });
});

test('translate card: replace mode reads as the reply and flips back to the original', async () => {
	setGlobal('fetch', async () => ({ ok: true, status: 200, json: async () => ({ translateDisplay: 'replace' }) }));
	publishStatusSnapshot({ translateDisplay: 'replace' });
	const { container, root } = await mount(createElement(TranslationCard, {
		node: { data: { text: '译文正文', original: 'source text' } },
		t: (key: string) => ({ 'tsl.copy': '复制', 'tsl.showOriginal': '查看原文', 'tsl.showTranslation': '显示译文', 'tsl.badge': 'Gemini 译文' } as Record<string, string>)[key] ?? key,
	}));
	const card = () => container.querySelector('.agy-tsl-card') as HTMLElement;
	const buttons = () => Array.from(container.querySelectorAll('.agy-tsl-btn')) as HTMLButtonElement[];
	assert.equal(card().getAttribute('data-display'), 'replace');
	assert.equal(card().getAttribute('data-show-original'), 'false', 'the stylesheet hides the reply seat only in this state');
	assert.equal(container.querySelector('.agy-tsl-head'), null, 'no card banner in replace mode');
	assert.equal(container.querySelector('.agy-tsl-body')?.textContent, '译文正文');
	assert.equal(container.querySelector('.agy-tsl-original'), null, 'the original comes back from DSH, not the capped copy');

	await act(() => { buttons().find((b) => b.textContent === '查看原文')!.click(); });
	assert.equal(card().getAttribute('data-show-original'), 'true');
	assert.equal(container.querySelector('.agy-tsl-body'), null, 'translation steps aside while the original shows');
	assert.ok(buttons().some((b) => b.textContent === '显示译文'));

	await act(() => { buttons().find((b) => b.textContent === '显示译文')!.click(); });
	assert.equal(card().getAttribute('data-show-original'), 'false');
	await act(() => { root.unmount(); });
	publishStatusSnapshot({});
});

// ---------------------------------------------------------------------------
// 6. toolview question-card + run_code view branches
// ---------------------------------------------------------------------------

test('question card: options + insert button fill the composer', async () => {
	const ta = document.createElement('textarea');
	ta.setAttribute('data-composer-input', '');
	document.body.appendChild(ta);
	const model = {
		kind: 'question',
		title: 'Pick',
		questions: [{ question: 'Pick one', options: ['A', 'B'], is_multi_select: true }],
		output: '',
	};
	const { container, root } = await mount(createElement(QuestionCardBody, { model }));
	assert.equal(container.querySelectorAll('.agy-tv-q-opt').length, 2);
	const insert = container.querySelector('.agy-tv-q-insert-btn') as HTMLButtonElement;
	assert.equal(insert.disabled, true, 'disabled with no selection');
	await act(() => { (container.querySelectorAll('.agy-tv-q-opt')[0] as HTMLButtonElement).click(); });
	await act(() => { (container.querySelector('.agy-tv-q-insert-btn') as HTMLButtonElement).click(); });
	assert.ok((ta as HTMLTextAreaElement).value.includes('A'));
	assert.ok((container.querySelector('.agy-tv-q-insert-btn') as HTMLElement).textContent?.includes('Inserted'));
	await act(async () => { await wait(10); }); // wait for react render
	await act(() => { root.unmount(); });
});

test('run_code view: SSR covers code-card fields and the mirror wrapper', () => {
	const codeBlock = { kind: 'tool-result', call: { name: 'run_code', argsRaw: JSON.stringify({ code: 'print(1)', description: 'demo' }) }, content: [], isError: false };
	assert.deepEqual(runCodeModel(codeBlock as never), { code: 'print(1)', title: 'demo' });

	clearExpandedToolBlockKeysForTest();
	expandToolBlockKeyForTest('call:rc-dom');
	const expanded = renderToStaticMarkup(createElement(AgyCodeToolView, { block: codeBlock, callId: 'rc-dom', inspect: () => {} }));
	assert.match(expanded, /data-kind="code"/);
	assert.match(expanded, /agy-tv-card-content/);
	assert.ok(expanded.includes('print(1)'));
	assert.match(expanded, /agy-tv-inspect-btn/);

	const mirrorCode = "// dsh-agy-link mirror: replay recorded agy tool step 4 (view_file)\nreturn await tools['agy_tool']({\"run\":\"r\",\"step\":4})";
	const mirrorBlock = { kind: 'tool-result', call: { name: 'run_code', argsRaw: JSON.stringify({ code: mirrorCode, description: 'replay' }) }, content: [], isError: false };
	const collapsed = renderToStaticMarkup(createElement(AgyRunCodeToolView, { block: mirrorBlock }));
	assert.match(collapsed, /data-kind="read"/);
	assert.match(collapsed, /agy-tv-root/);
});

test('decisions: insertTextIntoChatComposer handles textarea and contenteditable fallback', () => {
	const ta = document.createElement('textarea');
	document.body.appendChild(ta);
	assert.equal(insertTextIntoChatComposer('hello'), true);
	assert.ok((ta as HTMLTextAreaElement).value.includes('hello'));
	document.body.removeChild(ta);

	const editable = document.createElement('div');
	editable.setAttribute('role', 'textbox');
	editable.setAttribute('contenteditable', 'true');
	document.body.appendChild(editable);
	assert.equal(insertTextIntoChatComposer('world'), true);
	assert.ok((editable.textContent ?? '').includes('world'));
	assert.equal(insertTextIntoChatComposer(''), false);
});

test('session status header badge: hidden when showHeaderBadge=false and restored live (issue #105)', async () => {
	publishStatusSnapshot({ showHeaderBadge: false, pool: defaultPoolData() });
	const locale = { subscribe: () => () => {}, bind: () => (k: string) => k };
	const AgySessionStatus = createSessionStatus(locale as never, () => null);
	const { container, root } = await mount(createElement(AgySessionStatus as never));
	assert.equal(container.querySelector('.agy-session-status-btn'), null, 'header button must be hidden when showHeaderBadge=false');

	await act(async () => { publishStatusSnapshot({ showHeaderBadge: true, pool: defaultPoolData() }); await Promise.resolve(); });
	assert.ok(container.querySelector('.agy-session-status-btn'), 'header button restored when showHeaderBadge=true');
	await act(() => { root.unmount(); });
});

test('openInRightSidebar: opens file in DSH native right sidebar with absolute path and line options', () => {
	// Without context, returns false
	setClientContext(null);
	assert.equal(openInRightSidebar('D:/proj/test.md'), false);

	const opened: Array<{ url: string; options?: any }> = [];
	const mockSidebarRight = {
		mounted: { getSnapshot: () => 'session-alpha-1' },
		openResource: (url: string, options?: any) => {
			opened.push({ url, options });
		},
	};
	const mockSessions = {
		list: {
			getSnapshot: () => ({
				byId: {
					'session-alpha-1': { cwd: 'D:/proj/zombie-madness' },
				},
			}),
		},
	};
	// DSH's registry is keyed by tab KIND; `entries()` carries the type ids.
	// The old mock keyed get() by id, which encoded the very bug issue #141
	// reports — keeping it would let a regression pass.
	const PREVIEW = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview';
	const mockTabs = {
		entries: () => [{ id: 'browser' }, { id: PREVIEW }],
		get: (kind: string) => (kind === 'text' ? { id: PREVIEW } : undefined),
	};

	setClientContext({ sidebarRight: mockSidebarRight, sessions: mockSessions, sidebarRightTabs: mockTabs });

	// 1. File inside cwd preserves its absolute path (DSH workspaceFiles requires absolute paths)
	opened.length = 0;
	assert.equal(openInRightSidebar('file:///D:/proj/zombie-madness/zombie_madness_reconstruction_masterplan.md'), true);
	assert.equal(opened.length, 1);
	assert.equal(opened[0]?.url, 'dsh-resource://file/session/session-alpha-1/D:/proj/zombie-madness/zombie_madness_reconstruction_masterplan.md');
	assert.equal(opened[0]?.options, undefined);

	// 2. Line number hash is extracted into options.params.line
	opened.length = 0;
	assert.equal(openInRightSidebar('file:///D:/proj/zombie-madness/src/main.ts#L42'), true);
	assert.equal(opened.length, 1);
	assert.equal(opened[0]?.url, 'dsh-resource://file/session/session-alpha-1/D:/proj/zombie-madness/src/main.ts');
	assert.deepEqual(opened[0]?.options, { params: { line: 42 } });

	// 3. File outside cwd retains full normalized path
	opened.length = 0;
	assert.equal(openInRightSidebar('C:/Users/zand/documents/notes.md'), true);
	assert.equal(opened.length, 1);
	assert.equal(opened[0]?.url, 'dsh-resource://file/session/session-alpha-1/C:/Users/zand/documents/notes.md');

	// 4. Backslash spellings and `file://` with one slash also normalize
	opened.length = 0;
	assert.equal(openInRightSidebar('file://D:\\proj\\zombie-madness\\docs\\plan.md'), true);
	assert.equal(opened[0]?.url, 'dsh-resource://file/session/session-alpha-1/D:/proj/zombie-madness/docs/plan.md');

	// 5. Relative paths are resolved against session cwd
	opened.length = 0;
	assert.equal(openInRightSidebar('./docs/guide.md#L10'), true);
	assert.equal(opened[0]?.url, 'dsh-resource://file/session/session-alpha-1/D:/proj/zombie-madness/docs/guide.md');
	assert.deepEqual(opened[0]?.options, { params: { line: 10 } });

	// Clean up
	setClientContext(null);
});

test('openInRightSidebar: declines when no preview tab type can claim the address', () => {
	const opened: string[] = [];
	const sidebarRight = {
		mounted: { getSnapshot: () => 'session-gamma-3' },
		openResource: (url: string) => {
			opened.push(url);
		},
	};
	setClientContext({ sidebarRight, sidebarRightTabs: { get: () => undefined } });
	assert.equal(openInRightSidebar('D:/proj/plan.md'), false, 'no preview tab type → caller falls back');
	assert.equal(opened.length, 0, 'nothing was opened');
	setClientContext(null);
});

test('file links scanner: clicking a local file link opens the native sidebar (no badge injected)', () => {
	const opened: Array<{ url: string; options?: any }> = [];
	const mockSidebarRight = {
		mounted: { getSnapshot: () => 'session-beta-2' },
		openResource: (url: string, options?: any) => {
			opened.push({ url, options });
		},
	};
	const mockSessions = {
		list: {
			getSnapshot: () => ({
				byId: {
					'session-beta-2': { cwd: 'D:/workspace' },
				},
			}),
		},
	};
	setClientContext({
		sidebarRight: mockSidebarRight,
		sessions: mockSessions,
		sidebarRightTabs: {
			entries: () => [{ id: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview' }],
			get: (kind: string) => (kind === 'text' ? { id: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview' } : undefined),
		},
	});

	const a = document.createElement('a');
	a.href = 'file:///D:/workspace/plan.md';
	a.textContent = 'plan.md';
	document.body.appendChild(a);

	scanAndEnhanceImages();

	assert.equal(a.querySelector('.agy-file-link-icon'), null, 'no badge is injected any more');
	assert.equal(a.textContent, 'plan.md', 'link text is left untouched');

	// Clicking the link text itself opens the native right Sidebar.
	opened.length = 0;
	a.click();
	assert.equal(opened.length, 1);
	assert.equal(opened[0]?.url, 'dsh-resource://file/session/session-beta-2/D:/workspace/plan.md');

	// The click is consumed: no navigation and the address is not opened twice.
	assert.equal(a.dataset.agyFileEnhanced, 'true');
	opened.length = 0;
	a.click();
	assert.equal(opened.length, 1);

	document.body.removeChild(a);
	setClientContext(null);
});

test('scanners stamp non-matching paragraphs, non-mermaid blocks, and settled alt containers so repeated mutations stay O(1)', () => {
	const p = document.createElement('p');
	p.textContent = 'ordinary history paragraph';
	document.body.appendChild(p);
	scanAndEnhanceCompactionCards(document);
	assert.equal(p.getAttribute('data-agy-compaction-scanned'), 'true');
	assert.equal(p.getAttribute('data-agy-compaction-rendered'), null);

	const codeBlock = document.createElement('div');
	codeBlock.className = 'md-code-block';
	const content = document.createElement('div');
	content.setAttribute('data-code-block-content', '');
	const code = document.createElement('code');
	code.className = 'language-typescript';
	code.textContent = 'const x = 1\nconst y = 2';
	content.appendChild(code);
	codeBlock.appendChild(content);
	document.body.appendChild(codeBlock);
	scanMermaidBlocks();
	assert.equal(codeBlock.getAttribute('data-agy-mermaid-skip'), 'true');

	const imgContainer = markdownWithImageSpan('![pic](/home/user/pic.png)', 'pic');
	scanAndEnhanceImages();
	assert.ok(imgContainer.querySelector('.agy-image-card'));
	assert.equal(imgContainer.getAttribute('data-agy-alt-md'), null, 'settled container clears alt fingerprint so it stops re-hashing');

	document.body.removeChild(p);
	document.body.removeChild(codeBlock);
	document.body.removeChild(imgContainer);
});

test('image mutation filter: ignores self-injected overlays, removals outside tracked markdown, and timer ticks', () => {
	const card = document.createElement('div');
	card.className = 'agy-image-card';
	const innerImg = document.createElement('img');
	card.appendChild(innerImg);
	document.body.appendChild(card);

	const timerSpan = document.createElement('span');
	timerSpan.className = 'timer';
	const timerText = document.createTextNode('00:12');
	timerSpan.appendChild(timerText);
	document.body.appendChild(timerSpan);

	const unrelatedDiv = document.createElement('div');
	unrelatedDiv.textContent = 'plain status';

	// 1. Self-injected card mutation & timer text update & unrelated removal -> false
	assert.equal(
		hasRelevantMutation([
			{ type: 'childList', target: card, addedNodes: [innerImg] as any, removedNodes: [] as any },
			{ type: 'characterData', target: timerText, addedNodes: [] as any, removedNodes: [] as any },
			{ type: 'childList', target: document.body, addedNodes: [] as any, removedNodes: [unrelatedDiv] as any },
			{ type: 'childList', target: document.body, addedNodes: [card] as any, removedNodes: [] as any },
		] as unknown as MutationRecord[]),
		false,
	);

	// 2. Adding an element containing a link / image / markdown container -> true
	const msg = document.createElement('div');
	msg.className = '_markdown_msg';
	const link = document.createElement('a');
	link.setAttribute('href', 'file:///tmp/x.png');
	msg.appendChild(link);
	assert.equal(
		hasRelevantMutation([
			{ type: 'childList', target: document.body, addedNodes: [msg] as any, removedNodes: [] as any },
		] as unknown as MutationRecord[]),
		true,
	);

	// 3. Streaming text inside a tracked [data-agy-alt-md] markdown container -> true
	const trackedMd = document.createElement('div');
	trackedMd.setAttribute('data-agy-alt-md', '10:123');
	const span = document.createElement('span');
	assert.equal(
		hasRelevantMutation([
			{ type: 'childList', target: trackedMd, addedNodes: [span] as any, removedNodes: [] as any },
		] as unknown as MutationRecord[]),
		true,
	);

	document.body.removeChild(card);
	document.body.removeChild(timerSpan);
});
