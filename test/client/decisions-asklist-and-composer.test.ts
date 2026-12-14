import '../helpers/client-render.ts';
import { React } from '../helpers/client-render.ts';
import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import { createRequire } from 'node:module';
import {
	installDecisionChips,
	insertTextIntoChatComposer,
	scanAndEnhanceDecisions,
} from '../../src/client/decisions.ts';
import {
	cancelPendingComposerSubmits,
	triggerChatComposerSubmit,
} from '../../src/client/decisions-composer.ts';
import { clearAskListTimers, needsAskListRefresh } from '../../src/client/decisions-asklist.ts';
import {
	QuestionCardBody,
	clearQuestionSelectionCache,
	questionSelectionCacheSizeForTest,
} from '../../src/client/toolview/question-card.ts';

const nodeRequire = createRequire(import.meta.url);
const { JSDOM } = nodeRequire('jsdom') as { JSDOM: new (html?: string, options?: Record<string, unknown>) => any };
const ReactDOMClient = nodeRequire('react-dom/client') as any;
const { createElement } = React as any;
const act = async (fn: () => void | Promise<void>) => {
	const testUtils = nodeRequire('react-dom/test-utils') as any;
	await testUtils.act(fn);
};

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
g.HTMLInputElement = dom.window.HTMLInputElement;
g.Element = dom.window.Element;
g.Node = dom.window.Node;
g.MutationObserver = dom.window.MutationObserver;
g.Event = dom.window.Event;
g.InputEvent = dom.window.InputEvent;
g.KeyboardEvent = dom.window.KeyboardEvent;
g.IS_REACT_ACT_ENVIRONMENT = true;

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function mountComposerForm(initialValue = '', opts: { clearOnSubmit?: boolean; clearDelayMs?: number } = {}): {
	form: HTMLFormElement;
	ta: HTMLTextAreaElement;
	sendBtn: HTMLButtonElement;
	getClicks: () => number;
	getSubmittedValues: () => string[];
} {
	const clearOnSubmit = opts.clearOnSubmit ?? true;
	const clearDelayMs = opts.clearDelayMs ?? 0;
	const form = document.createElement('form');
	const ta = document.createElement('textarea');
	ta.setAttribute('data-composer-input', '');
	ta.value = initialValue;
	const sendBtn = document.createElement('button');
	sendBtn.type = 'submit';
	sendBtn.textContent = 'Send';
	let clicks = 0;
	const submittedValues: string[] = [];
	sendBtn.addEventListener('click', (e) => {
		e.preventDefault();
		clicks++;
		if (!clearOnSubmit) return;
		if (clearDelayMs > 0) {
			setTimeout(() => {
				submittedValues.push(ta.value);
				ta.value = '';
			}, clearDelayMs);
		} else {
			submittedValues.push(ta.value);
			ta.value = '';
		}
	});
	form.appendChild(ta);
	form.appendChild(sendBtn);
	document.body.appendChild(form);
	return { form, ta, sendBtn, getClicks: () => clicks, getSubmittedValues: () => submittedValues };
}

beforeEach(() => {
	cancelPendingComposerSubmits();
	clearAskListTimers();
	clearQuestionSelectionCache();
	document.body.innerHTML = '';
	delete (document as unknown as Record<string, unknown>).execCommand;
});

afterEach(() => {
	cancelPendingComposerSubmits();
	clearAskListTimers();
	clearQuestionSelectionCache();
});

test('insertTextIntoChatComposer syncs React 18 _valueTracker and uses native setter', () => {
	const ta = document.createElement('textarea');
	ta.setAttribute('data-composer-input', '');
	ta.value = 'old ';
	let trackedValue: string | undefined;
	(ta as unknown as { _valueTracker: { setValue: (v: string) => void } })._valueTracker = {
		setValue(v: string) { trackedValue = v; },
	};
	let inputEvents = 0;
	ta.addEventListener('input', () => { inputEvents++; });
	document.body.appendChild(ta);

	assert.equal(insertTextIntoChatComposer('[1] Option A', { replace: true }), true);
	assert.equal(trackedValue, 'old ');
	assert.equal(ta.value, '[1] Option A');
	assert.equal(inputEvents, 1);
});

test('insertTextIntoChatComposer autoSubmit clicks composer send button and reports true via callback', async () => {
	const { getClicks } = mountComposerForm();
	let reported: boolean | undefined;

	assert.equal(
		insertTextIntoChatComposer('Choice 1', {
			replace: true,
			autoSubmit: true,
			onSubmitResult: (ok) => { reported = ok; },
		}),
		true,
	);
	await wait(120);
	assert.equal(getClicks(), 1);
	assert.equal(reported, true);
});

test('REGRESSION: contenteditable execCommand failure returns false, keeps textContent intact, and skips autoSubmit', async () => {
	const wrap = document.createElement('div');
	wrap.setAttribute('data-composer', '');
	const editor = document.createElement('div');
	editor.setAttribute('role', 'textbox');
	editor.setAttribute('contenteditable', 'true');
	editor.textContent = 'Existing Lexical state';
	const sendBtn = document.createElement('button');
	sendBtn.type = 'submit';
	let clicked = false;
	sendBtn.addEventListener('click', () => { clicked = true; });
	wrap.appendChild(editor);
	wrap.appendChild(sendBtn);
	document.body.appendChild(wrap);

	(document as unknown as { execCommand: () => boolean }).execCommand = () => false;

	const ok = insertTextIntoChatComposer('[1] Replace me', { replace: true, autoSubmit: true });
	assert.equal(ok, false, 'failed execCommand must fail closed instead of mutating textContent');
	assert.equal(editor.textContent, 'Existing Lexical state');
	await wait(120);
	assert.equal(clicked, false, 'failed contenteditable insert must never autoSubmit');
});

test('REGRESSION: send button lookup stays inside composer scope and Enter fallback returns false when unhandled', async () => {
	const unrelatedForm = document.createElement('form');
	const unrelatedSubmit = document.createElement('button');
	unrelatedSubmit.type = 'submit';
	unrelatedSubmit.textContent = 'Save settings';
	let unrelatedClicks = 0;
	unrelatedSubmit.addEventListener('click', () => { unrelatedClicks++; });
	unrelatedForm.appendChild(unrelatedSubmit);
	document.body.appendChild(unrelatedForm);

	const composerWrap = document.createElement('div');
	composerWrap.setAttribute('data-composer', '');
	const ta = document.createElement('textarea');
	ta.setAttribute('data-composer-input', '');
	ta.value = 'Answer';
	composerWrap.appendChild(ta);
	document.body.appendChild(composerWrap);

	assert.equal(triggerChatComposerSubmit(ta), false, 'unhandled Enter with no composer send button must return false');
	assert.equal(unrelatedClicks, 0, 'unrelated page submit button must never be clicked');

	// A preventDefault()-only Enter listener that does NOT clear the input must still return false.
	ta.addEventListener('keydown', (e) => {
		if ((e as KeyboardEvent).key === 'Enter') e.preventDefault();
	});
	assert.equal(triggerChatComposerSubmit(ta), false, 'preventDefault without clearing composer must not report false success');

	// Only when the handler actually consumes/clears the composer value should it return true.
	ta.addEventListener('keydown', (e) => {
		if ((e as KeyboardEvent).key === 'Enter') ta.value = '';
	});
	assert.equal(triggerChatComposerSubmit(ta), true, 'consumed Enter clearing composer must report true');
});

test('REGRESSION: non-conversation DOM (settings, dialogs, articles, sections, .markdown-body) stays untouched', () => {
	document.body.innerHTML = [
		'<div class="agy-settings-root"><div class="_markdown_s"><ul><li>[1] Setting A</li><li>[2] Setting B</li></ul></div></div>',
		'<div role="dialog"><div class="_markdown_d"><ul><li>[1] Dialog A</li><li>[2] Dialog B</li></ul></div></div>',
		'<article><ul><li>[1] Article A</li><li>[2] Article B</li></ul></article>',
		'<section class="markdown-body"><ul><li>[1] Section A</li><li>[2] Section B</li></ul></section>',
	].join('');

	scanAndEnhanceDecisions();
	assert.equal(document.querySelectorAll('.agy-asklist').length, 0, 'non-conversation lists must never be enhanced');
	assert.equal(document.querySelectorAll('.agy-asklist-bar').length, 0, 'non-conversation areas must not get chat submit bars');
});

test('REGRESSION: nested conversation markdown containers isolate their own action bars and submit closures', () => {
	const { ta } = mountComposerForm();

	const outer = document.createElement('div');
	outer.className = '_markdown_outer';
	outer.innerHTML = [
		'<ul id="outer-list"><li>[1] Outer One</li><li>[2] Outer Two</li></ul>',
		'<div data-markdown-variant="nested" id="inner-md">',
		'<ul id="inner-list"><li>[1] Inner One</li><li>[2] Inner Two</li></ul>',
		'</div>',
	].join('');
	document.body.appendChild(outer);

	scanAndEnhanceDecisions();
	const bars = document.querySelectorAll('.agy-asklist-bar');
	assert.equal(bars.length, 2, 'outer and inner markdown containers must each own an isolated action bar');

	const innerMd = document.getElementById('inner-md')!;
	const innerBar = innerMd.querySelector('.agy-asklist-bar')!;
	const outerBar = Array.from(bars).find((b) => b !== innerBar)!;

	(document.querySelectorAll('#outer-list > li')[1] as HTMLElement).click();
	(document.querySelectorAll('#inner-list > li')[0] as HTMLElement).click();

	(outerBar.querySelector('[data-agy-asklist-fill]') as HTMLButtonElement).click();
	assert.equal(ta.value, '[2] Outer Two', 'outer bar must submit only outer selection');

	ta.value = '';
	(innerBar.querySelector('[data-agy-asklist-fill]') as HTMLButtonElement).click();
	assert.equal(ta.value, '[1] Inner One', 'inner bar must submit only inner selection');
});

test('REGRESSION: inline paragraph conversion preserves trailing lines and rich inline markup, and ignores non-question prose', () => {
	const md = document.createElement('div');
	md.className = '_markdown_para';
	md.innerHTML = [
		'<p id="q-para">Which approach do you prefer?<br>[1] Use <strong>fast</strong> <a href="https://example.com">link</a><br>[2] Keep <code>safe</code> mode<br>Note line 1 after options.<br>Note line 2 after options.</p>',
		'<p id="ref-para">References:<br>[1] Paper Alpha<br>[2] Paper Beta</p>',
		'<p id="prose-para">Summary notes:<br>[1] First fact<br>[2] Second fact</p>',
	].join('');
	document.body.appendChild(md);

	scanAndEnhanceDecisions();

	const lists = md.querySelectorAll('ul.agy-asklist');
	assert.equal(lists.length, 1, 'only genuine question paragraph should be converted');
	const items = lists[0]!.querySelectorAll('li.agy-asklist-item');
	assert.equal(items.length, 2);
	assert.ok(items[0]!.querySelector('strong'), 'strong formatting inside option must be preserved');
	assert.equal(items[0]!.querySelector('a')?.getAttribute('href'), 'https://example.com', 'link markup must be preserved');
	assert.ok(items[1]!.querySelector('code'), 'code markup inside option must be preserved');
	assert.ok((md.textContent ?? '').includes('Note line 1 after options.'), 'first trailing line must not be dropped');
	assert.ok((md.textContent ?? '').includes('Note line 2 after options.'), 'subsequent trailing lines must not be dropped');

	assert.ok(document.getElementById('ref-para'), 'References paragraph must stay untouched');
	assert.ok(document.getElementById('prose-para'), 'non-question prose paragraph must stay untouched');
});

test('REGRESSION: streaming growth on the same <li> and same-length <li> node replacement always emit live DOM text', () => {
	const { ta } = mountComposerForm();

	const md = document.createElement('div');
	md.className = '_markdown_stream';
	md.innerHTML = '<ul><li>[1] First</li><li>[2] Second</li></ul>';
	document.body.appendChild(md);

	scanAndEnhanceDecisions();
	const items = md.querySelectorAll<HTMLElement>('li.agy-asklist-item');
	assert.equal(items[0]!.getAttribute('aria-checked'), 'false', 'aria-checked must be initialized');
	items[1]!.click();
	assert.equal(items[1]!.getAttribute('aria-checked'), 'true');

	// 1. Same <li> node grows during streaming AFTER selection.
	items[1]!.textContent = '[2] Second option complete';
	const fillBtn = md.querySelector<HTMLButtonElement>('[data-agy-asklist-fill]')!;
	fillBtn.click();
	assert.equal(ta.value, '[2] Second option complete', 'payload must read live DOM text instead of stale closure');

	// 2. React replaces <li> with a brand-new node of the EXACT SAME text length.
	const ul = md.querySelector('ul')!;
	const oldLi1 = ul.children[0]!;
	const newLi1 = document.createElement('li');
	newLi1.textContent = '[1] Fxxxx'; // identical length (9) to '[1] First'
	ul.replaceChild(newLi1, oldLi1);

	scanAndEnhanceDecisions();
	assert.equal(newLi1.dataset.agyAskItemEnhanced, 'true', 'same-length replaced <li> must be re-bound');
	newLi1.click();
	ta.value = '';
	fillBtn.click();
	assert.equal(ta.value, '[1] Fxxxx');
});

test('REGRESSION: submit in-flight guard blocks duplicate submits, never claims false success, and protects existing draft', async () => {
	// (a) Duplicate clicks during the 60ms window queue at most one send.
	const { ta, getClicks } = mountComposerForm();
	const md = document.createElement('div');
	md.className = '_markdown_inflight';
	md.innerHTML = '<ul><li>[1] Option A</li><li>[2] Option B</li></ul>';
	document.body.appendChild(md);

	scanAndEnhanceDecisions();
	const modeBtn = md.querySelector<HTMLButtonElement>('[data-agy-asklist-mode]')!;
	const statusEl = md.querySelector<HTMLElement>('.agy-asklist-status')!;
	assert.equal(modeBtn.getAttribute('aria-pressed'), 'false');
	assert.equal(statusEl.getAttribute('aria-live'), 'polite');

	(md.querySelectorAll('li.agy-asklist-item')[0] as HTMLElement).click();
	const submitBtn = md.querySelector<HTMLButtonElement>('[data-agy-asklist-submit]')!;
	submitBtn.click();
	assert.equal(submitBtn.disabled, true, 'submit button must disable while submit is in flight');
	submitBtn.click();
	submitBtn.click();
	// Before the 60ms submit completes, button must not prematurely claim Submitted.
	assert.notEqual(submitBtn.textContent, '✓ Submitted');
	await wait(120);
	assert.equal(getClicks(), 1, 'repeated clicks must not queue duplicate 60ms submits');
	assert.equal(submitBtn.textContent, '✓ Submitted');

	// (b) Existing draft in composer must NOT be silently overwritten or auto-submitted.
	ta.value = 'User draft in progress';
	submitBtn.click();
	await wait(120);
	assert.equal(getClicks(), 1, 'submit with existing user draft must not auto-send');
	assert.ok(ta.value.includes('User draft in progress'), 'existing draft must be preserved');
	assert.ok(ta.value.includes('[1] Option A'), 'selected answer should be appended to draft');

	// (c) Without a send button or Enter handler, UI must never claim "✓ Submitted".
	document.body.innerHTML = '';
	const bareWrap = document.createElement('div');
	bareWrap.setAttribute('data-composer', '');
	const bareTa = document.createElement('textarea');
	bareTa.setAttribute('data-composer-input', '');
	bareWrap.appendChild(bareTa);
	const md2 = document.createElement('div');
	md2.className = '_markdown_nosend';
	md2.innerHTML = '<ul><li>[1] Only A</li><li>[2] Only B</li></ul>';
	document.body.appendChild(bareWrap);
	document.body.appendChild(md2);

	scanAndEnhanceDecisions();
	(md2.querySelectorAll('li.agy-asklist-item')[0] as HTMLElement).click();
	const submitBtn2 = md2.querySelector<HTMLButtonElement>('[data-agy-asklist-submit]')!;
	submitBtn2.click();
	await wait(120);
	assert.notEqual(submitBtn2.textContent, '✓ Submitted', 'unaccepted Enter fallback must not display Submitted');
});

test('REGRESSION: incremental MutationObserver enhances added conversation nodes and dispose cancels timers', async () => {
	const dispose = installDecisionChips();
	try {
		const md = document.createElement('div');
		md.className = '_markdown_mut';
		md.innerHTML = '<ul><li>[1] Live A</li><li>[2] Live B</li></ul>';
		document.body.appendChild(md);

		await wait(150);
		assert.equal(md.querySelectorAll('li.agy-asklist-item').length, 2, 'MutationObserver should incrementally enhance added container');
	} finally {
		dispose();
	}
});

test('streaming bracketed [1][2][3][4] list binds late items incrementally and maintains mutual exclusion', () => {
	const { ta } = mountComposerForm();

	const md = document.createElement('div');
	md.className = '_markdown_abc';
	md.innerHTML = '<ul><li>[1] First option</li><li>[2] Second option</li></ul>';
	document.body.appendChild(md);

	scanAndEnhanceDecisions();
	const itemsBefore = md.querySelectorAll<HTMLElement>('li.agy-asklist-item');
	assert.equal(itemsBefore.length, 2);
	itemsBefore[0]!.click();
	assert.equal(itemsBefore[0]!.classList.contains('agy-asklist-selected'), true);

	const ul = md.querySelector('ul')!;
	const li3 = document.createElement('li');
	li3.textContent = '[3] Third option';
	const li4 = document.createElement('li');
	li4.textContent = '[4] Fourth option';
	ul.appendChild(li3);
	ul.appendChild(li4);

	scanAndEnhanceDecisions();
	const itemsAfter = md.querySelectorAll<HTMLElement>('li.agy-asklist-item');
	assert.equal(itemsAfter.length, 4, 'late-streaming items [3][4] must be bound');
	itemsAfter[2]!.click();
	assert.equal(itemsAfter[0]!.classList.contains('agy-asklist-selected'), false, 'earlier selection must clear');
	assert.equal(itemsAfter[2]!.classList.contains('agy-asklist-selected'), true);

	const fillBtn = md.querySelector<HTMLButtonElement>('[data-agy-asklist-fill]')!;
	assert.equal(fillBtn.disabled, false);
	fillBtn.click();
	assert.ok(ta.value.includes('[3] Third option'));
});

test('extractOptionsFromList ignores nested sub-lists and preserves timestamps / hyphenated terms', () => {
	const md = document.createElement('div');
	md.className = '_markdown_nested';
	md.innerHTML = [
		'<h3>请选择方案</h3>',
		'<ol>',
		'<li>1. Wi-Fi 直连于 09:44 生效<ul><li>子说明 A</li><li>子说明 B</li></ul></li>',
		'<li>2. 中继回退方案<ul><li>子说明 C</li></ul></li>',
		'</ol>',
	].join('');
	document.body.appendChild(md);

	scanAndEnhanceDecisions();
	const chips = md.querySelectorAll<HTMLButtonElement>('.agy-decision-chip');
	assert.equal(chips.length, 2, 'nested <li> nodes must not inflate top-level option count');
	assert.ok((chips[0]!.textContent ?? '').includes('Wi-Fi 直连于 09:44 生效'));
});

test('QuestionCardBody: authoritative model.output overrides stale cache, fallback key includes options, and cache is bounded to 32', async () => {
	const { ta, getClicks } = mountComposerForm();
	const host = document.createElement('div');
	document.body.appendChild(host);

	const baseModel = {
		kind: 'question' as const,
		title: 'Confirm',
		questions: [{ question: 'Pick one', options: ['Alpha', 'Beta'], is_multi_select: false }],
		output: '',
	};

	// 1. User picks Beta (cached while output is empty), then unmounts.
	const root1 = ReactDOMClient.createRoot(host);
	await act(async () => { root1.render(createElement(QuestionCardBody, { model: baseModel, cardKey: 'call:q-auth-1' })); });
	const opts1 = host.querySelectorAll('.agy-tv-q-opt');
	assert.equal(opts1[0]!.getAttribute('aria-checked'), 'false');
	await act(async () => { (opts1[1] as HTMLButtonElement).click(); });
	assert.equal(opts1[1]!.getAttribute('aria-checked'), 'true');
	await act(async () => { root1.unmount(); });

	// 2. Remount with authoritative model.output = 'A1: Alpha' -> must win over stale cache 'Beta'.
	const root2 = ReactDOMClient.createRoot(host);
	await act(async () => {
		root2.render(createElement(QuestionCardBody, {
			model: { ...baseModel, output: 'A1: Alpha' },
			cardKey: 'call:q-auth-1',
		}));
	});
	const opts2 = host.querySelectorAll('.agy-tv-q-opt');
	assert.equal(opts2[0]!.classList.contains('selected'), true, 'authoritative output must win over cached selection');
	assert.equal(opts2[1]!.classList.contains('selected'), false, 'stale cached selection must not override output');
	await act(async () => { root2.unmount(); });

	// 3. Fallback key without cardKey includes options so distinct cards never collide.
	const root3 = ReactDOMClient.createRoot(host);
	await act(async () => {
		root3.render(createElement(QuestionCardBody, {
			model: {
				kind: 'question' as const,
				title: 'Same Title',
				questions: [{ question: 'Same Q', options: ['Opt1', 'Opt2'], is_multi_select: false }],
				output: '',
			},
		}));
	});
	await act(async () => { (host.querySelectorAll('.agy-tv-q-opt')[0] as HTMLButtonElement).click(); });
	await act(async () => { root3.unmount(); });

	const root4 = ReactDOMClient.createRoot(host);
	await act(async () => {
		root4.render(createElement(QuestionCardBody, {
			model: {
				kind: 'question' as const,
				title: 'Same Title',
				questions: [{ question: 'Same Q', options: ['OptX', 'OptY'], is_multi_select: false }],
				output: '',
			},
		}));
	});
	assert.equal(host.querySelectorAll('.agy-tv-q-opt.selected').length, 0, 'different options must not collide on fallback key');
	await act(async () => { root4.unmount(); });

	// 4. Direct submit works with in-flight guard and cleans up timers on unmount.
	const root5 = ReactDOMClient.createRoot(host);
	await act(async () => { root5.render(createElement(QuestionCardBody, { model: baseModel, cardKey: 'call:q-submit-1' })); });
	await act(async () => { (host.querySelectorAll('.agy-tv-q-opt')[1] as HTMLButtonElement).click(); });
	const submitBtn = host.querySelector('.agy-tv-q-submit-btn') as HTMLButtonElement;
	await act(async () => {
		submitBtn.click();
		submitBtn.click(); // duplicate click must be blocked
	});
	await act(async () => { await wait(160); });
	assert.equal(ta.value, '', 'submitted composer value should be cleared');
	assert.equal(getClicks(), 1, 'duplicate clicks on QuestionCardBody submit must fire once');
	assert.equal(submitBtn.textContent, '✓ Submitted');
	await act(async () => { root5.unmount(); });

	// 5. Bounded cache never exceeds 32 entries.
	clearQuestionSelectionCache();
	for (let i = 0; i < 40; i++) {
		const r = ReactDOMClient.createRoot(host);
		await act(async () => {
			r.render(createElement(QuestionCardBody, {
				model: baseModel,
				cardKey: `call:q-cap-${i}`,
			}));
		});
		await act(async () => { (host.querySelectorAll('.agy-tv-q-opt')[0] as HTMLButtonElement).click(); });
		await act(async () => { r.unmount(); });
	}
	assert.ok(questionSelectionCacheSizeForTest() <= 32, `cache size must be capped at 32, got ${questionSelectionCacheSizeForTest()}`);
});

test('multi-select toggle, multi-question payload, keyboard selection, and live QuestionCardBody output/draft protection', async () => {
	const { ta, getClicks } = mountComposerForm();
	const md = document.createElement('div');
	md.className = '_markdown_multi';
	md.innerHTML = [
		'<p>第一题（可多选）：</p>',
		'<ul><li>[1] 甲</li><li>[2] 乙</li></ul>',
		'<p>第二题：</p>',
		'<ul><li>[1] 丙</li><li>[2] 丁</li></ul>',
	].join('');
	document.body.appendChild(md);

	scanAndEnhanceDecisions();
	const modeBtn = md.querySelector<HTMLButtonElement>('[data-agy-asklist-mode]')!;
	assert.equal(modeBtn.getAttribute('aria-pressed'), 'true');
	const list1Items = md.querySelectorAll<HTMLElement>('ul:first-of-type > li');
	const list2Items = md.querySelectorAll<HTMLElement>('ul:last-of-type > li');

	// Select both items in multi-select list via click + keyboard Enter, then toggle off via Space.
	list1Items[0]!.click();
	list1Items[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
	list2Items[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));

	const fillBtn = md.querySelector<HTMLButtonElement>('[data-agy-asklist-fill]')!;
	fillBtn.click();
	assert.ok(ta.value.includes('[1] 甲; [2] 乙'));
	assert.ok(ta.value.includes('[2] 丁'));

	// Switching multi -> single collapses multi selections to a single kept choice.
	modeBtn.click();
	assert.equal(modeBtn.getAttribute('aria-pressed'), 'false');
	assert.equal(md.querySelectorAll('ul:first-of-type > li.agy-asklist-selected').length, 1);

	// QuestionCardBody: live JSON model.output supersedes state and preserves existing composer draft on submit.
	const host = document.createElement('div');
	document.body.appendChild(host);
	const qModel = {
		kind: 'question' as const,
		title: 'Multi',
		questions: [{ question: 'Pick any', options: ['One', 'Two'], is_multi_select: true }],
		output: '',
	};
	const root = ReactDOMClient.createRoot(host);
	await act(async () => { root.render(createElement(QuestionCardBody, { model: qModel, cardKey: 'call:q-live-json' })); });
	await act(async () => {
		(host.querySelectorAll('.agy-tv-q-opt')[0] as HTMLButtonElement).click();
		(host.querySelectorAll('.agy-tv-q-opt')[1] as HTMLButtonElement).click();
	});
	// Preserve existing composer draft when clicking Submit.
	ta.value = 'Keep my draft';
	await act(async () => { (host.querySelector('.agy-tv-q-submit-btn') as HTMLButtonElement).click(); });
	await act(async () => { await wait(120); });
	assert.equal(getClicks(), 0, 'QuestionCardBody submit must not auto-send over existing draft');
	assert.ok(ta.value.includes('Keep my draft') && ta.value.includes('One; Two'));

	// Authoritative JSON output arrives live while mounted.
	await act(async () => {
		root.render(createElement(QuestionCardBody, {
			model: { ...qModel, output: JSON.stringify({ answers: [{ selected: ['Two'] }] }) },
			cardKey: 'call:q-live-json',
		}));
	});
	assert.equal(host.querySelectorAll('.agy-tv-q-opt')[0]!.classList.contains('selected'), false);
	assert.equal(host.querySelectorAll('.agy-tv-q-opt')[1]!.classList.contains('selected'), true);
	await act(async () => { root.unmount(); });
});

test('REGRESSION (#339 blockers 1-4 + a11y/refs/links): no false Submitted, fresh legacy chips on same-length edit, collapsing ask-list teardown, textless media preserved', async () => {
	// Blocker 1: Send button exists & clicks, but fails to clear composer -> neither UI may show "✓ Submitted".
	const noOpForm = mountComposerForm('', { clearOnSubmit: false });
	const md1 = document.createElement('div');
	md1.className = '_markdown_b1';
	md1.innerHTML = '<p>Pick one:</p><ul><li>[1] Alpha <a href="https://example.com">docs</a></li><li>[2] Beta</li></ul>';
	document.body.appendChild(md1);

	scanAndEnhanceDecisions();
	const list1 = md1.querySelector('ul')!;
	assert.equal(list1.getAttribute('role'), 'radiogroup');
	assert.equal(list1.getAttribute('aria-label'), 'Pick one:');

	// Clicking an embedded link inside an option must NOT call preventDefault() or select the item.
	const link = md1.querySelector('a')!;
	const linkEv = new Event('click', { bubbles: true, cancelable: true });
	link.dispatchEvent(linkEv);
	assert.equal(linkEv.defaultPrevented, false, 'embedded option link must remain clickable');

	(md1.querySelectorAll('li.agy-asklist-item')[0] as HTMLElement).click();
	const askSubmit = md1.querySelector<HTMLButtonElement>('[data-agy-asklist-submit]')!;
	askSubmit.click();
	await wait(190);
	assert.equal(noOpForm.getClicks(), 1);
	assert.notEqual(askSubmit.textContent, '✓ Submitted', 'ask-list must not show Submitted when composer stays uncleared');

	// Also verify QuestionCardBody does not show false Submitted and exposes radiogroup semantics.
	noOpForm.ta.value = '';
	const host = document.createElement('div');
	document.body.appendChild(host);
	const qRoot = ReactDOMClient.createRoot(host);
	await act(async () => {
		qRoot.render(createElement(QuestionCardBody, {
			model: { kind: 'question', title: 'Q', questions: [{ question: 'Choose mode', options: ['Fast', 'Safe'], is_multi_select: false }], output: '' },
			cardKey: 'call:q-no-false-submit',
		}));
	});
	const optGroup = host.querySelector('.agy-tv-q-opts')!;
	assert.equal(optGroup.getAttribute('role'), 'radiogroup');
	assert.equal(optGroup.getAttribute('aria-label'), 'Choose mode');
	await act(async () => { (host.querySelectorAll('.agy-tv-q-opt')[0] as HTMLButtonElement).click(); });
	const qSubmit = host.querySelector('.agy-tv-q-submit-btn') as HTMLButtonElement;
	await act(async () => { qSubmit.click(); });
	await act(async () => { await wait(190); });
	assert.notEqual(qSubmit.textContent, '✓ Submitted', 'QuestionCardBody must not show Submitted when composer stays uncleared');
	await act(async () => { qRoot.unmount(); });

	// Async React-style clear after 25ms still settles to true.
	document.body.innerHTML = '';
	const asyncForm = mountComposerForm('', { clearOnSubmit: true, clearDelayMs: 25 });
	let asyncReported: boolean | undefined;
	insertTextIntoChatComposer('Async Choice', {
		replace: true,
		autoSubmit: true,
		onSubmitResult: (ok) => { asyncReported = ok; },
	});
	await wait(200);
	assert.equal(asyncReported, true);
	assert.deepEqual(asyncForm.getSubmittedValues(), ['Async Choice']);

	// Blocker 2: Legacy decision chips refresh on same-length text replacement and never insert stale text.
	document.body.innerHTML = '';
	const chipForm = mountComposerForm();
	const md2 = document.createElement('div');
	md2.className = '_markdown_b2';
	md2.innerHTML = '<h3>请选择方案</h3><ol><li>1. Foo</li><li>2. Bar</li></ol>';
	document.body.appendChild(md2);
	scanAndEnhanceDecisions();
	// Replace "1. Foo" with same-length "1. Baz" without changing option count.
	md2.querySelectorAll('ol > li')[0]!.textContent = '1. Baz';
	scanAndEnhanceDecisions();
	const firstChip = md2.querySelectorAll<HTMLButtonElement>('.agy-decision-chip')[0]!;
	assert.ok((firstChip.textContent ?? '').includes('Baz'), 'chip label must update on same-length replacement');
	firstChip.click();
	assert.ok(chipForm.ta.value.includes('Baz') && !chipForm.ta.value.includes('Foo'), 'chip click must emit live text');

	// Blocker 3: Collapsing ask-list (<2 options) tears down ghost action bar, metadata, and ARIA cleanly.
	const md3 = document.createElement('div');
	md3.className = '_markdown_b3';
	md3.innerHTML = '<p>Pick:</p><ul><li>[1] Stay</li><li>[2] Drop</li></ul>';
	document.body.appendChild(md3);
	scanAndEnhanceDecisions();
	assert.equal(md3.querySelectorAll('.agy-asklist-bar').length, 1);
	md3.querySelectorAll('li')[1]!.remove(); // Collapse to 1 option
	scanAndEnhanceDecisions();
	assert.equal(md3.querySelectorAll('.agy-asklist-bar').length, 0, 'ghost action bar must be removed on collapse');
	assert.equal(md3.querySelector('ul')!.classList.contains('agy-asklist'), false);
	assert.equal(md3.querySelector('li')!.getAttribute('role'), null);

	// Blocker 4: Lossless inline conversion preserves textless lead/tail elements (e.g. <img>) + skips References ul.
	const md4 = document.createElement('div');
	md4.className = '_markdown_b4';
	md4.innerHTML = [
		'<p><img id="lead-img" src="lead.png" alt=""><br>Which option do you prefer?<br>[1] Option One<br>[2] Option Two<br><img id="tail-img" src="tail.png" alt=""></p>',
		'<h3>References</h3><ul id="ref-ul"><li>[1] Citation One</li><li>[2] Citation Two</li></ul>',
	].join('');
	document.body.appendChild(md4);
	scanAndEnhanceDecisions();
	assert.ok(md4.querySelector('#lead-img'), 'textless lead <img> must be preserved');
	assert.ok(md4.querySelector('#tail-img'), 'textless tail <img> must be preserved');
	assert.equal(md4.querySelectorAll('ul.agy-asklist').length, 1, 'only the question block should be enhanced');
	assert.equal(md4.querySelector('#ref-ul')!.classList.contains('agy-asklist'), false, 'semantic References list must stay untouched');
});

test('mixed bracket and ordinary list reaches stable snapshot without repeated scans', () => {
	const md = document.createElement('div');
	md.className = '_markdown_mixed';
	md.innerHTML = '<p>Please choose:</p><ul><li>[1] Option A</li><li>ordinary note</li><li>[2] Option B</li></ul>';
	document.body.appendChild(md);

	scanAndEnhanceDecisions();

	const items = md.querySelectorAll<HTMLElement>('ul > li');
	assert.equal(items[0]!.dataset.agyAskItemEnhanced, 'true');
	assert.equal(items[1]!.dataset.agyAskItemEnhanced, undefined, 'ordinary note item must stay unenhanced');
	assert.equal(items[2]!.dataset.agyAskItemEnhanced, 'true');
	assert.equal(needsAskListRefresh(md), false, 'mixed list must reach stable snapshot immediately');

	// Verify subsequent rescans take the stable fingerprint fast path with zero DOM mutations.
	const bar = md.querySelector('.agy-asklist-bar')!;
	const status = bar.querySelector('.agy-asklist-status')!;
	let mutations = 0;
	const observer = new MutationObserver((records) => { mutations += records.length; });
	observer.observe(md, { childList: true, subtree: true, attributes: true, characterData: true });
	scanAndEnhanceDecisions();
	scanAndEnhanceDecisions();
	observer.disconnect();
	assert.equal(mutations, 0, 'stable mixed list must not churn DOM on subsequent scans');
	assert.equal(md.querySelector('.agy-asklist-status'), status);

	// If a previously enhanced option mutates into an ordinary item, refresh must still trigger teardown.
	items[2]!.textContent = 'no longer an option';
	assert.equal(needsAskListRefresh(md), true, 'tracked item turning ordinary must trigger refresh');
	scanAndEnhanceDecisions();
	assert.equal(md.querySelectorAll('.agy-asklist-bar').length, 0, 'collapsed mixed list must tear down action bar');
});

test('QuestionCardBody prunes stale streamed option text on update and remount', async () => {
	clearQuestionSelectionCache();
	const form = mountComposerForm();
	const host = document.createElement('div');
	document.body.appendChild(host);
	const root = ReactDOMClient.createRoot(host);

	const initialModel = {
		title: 'Ask',
		questions: [{ question: 'Pick one', options: ['Foo', 'Bar'] }],
	};
	await act(async () => {
		root.render(createElement(QuestionCardBody, { model: initialModel, cardKey: 'stream-card-1' }));
	});
	await act(async () => {
		(host.querySelectorAll('.agy-tv-q-opt')[0] as HTMLButtonElement).click();
	});
	assert.equal((host.querySelector('.agy-tv-q-submit-btn') as HTMLButtonElement).disabled, false);

	// Streamed edit mutates "Foo" -> "Foo complete": stale selection must be pruned & Submit disabled.
	const updatedModel = {
		title: 'Ask',
		questions: [{ question: 'Pick one', options: ['Foo complete', 'Bar'] }],
	};
	await act(async () => {
		root.render(createElement(QuestionCardBody, { model: updatedModel, cardKey: 'stream-card-1' }));
	});
	const submitBtn = host.querySelector('.agy-tv-q-submit-btn') as HTMLButtonElement;
	assert.equal(submitBtn.disabled, true, 'Submit must be disabled after selected option text mutates');
	await act(async () => {
		submitBtn.click();
	});
	await act(async () => {
		await wait(120);
	});
	assert.deepEqual(form.getSubmittedValues(), [], 'stale option text must never be submitted');

	// Remount with the same cardKey must not restore stale cached "Foo" against updated options.
	await act(async () => {
		root.unmount();
	});
	const host2 = document.createElement('div');
	document.body.appendChild(host2);
	const root2 = ReactDOMClient.createRoot(host2);
	await act(async () => {
		root2.render(createElement(QuestionCardBody, { model: updatedModel, cardKey: 'stream-card-1' }));
	});
	assert.equal((host2.querySelector('.agy-tv-q-submit-btn') as HTMLButtonElement).disabled, true);
	await act(async () => {
		root2.unmount();
	});
});

test('composer submit never treats disabled or disconnected input as proof of submission and cancel notifies callback', async () => {
	// 1) Handler disables composer without clearing text -> must report false
	const form1 = document.createElement('form');
	const ta1 = document.createElement('textarea');
	ta1.setAttribute('data-composer-input', '1');
	const btn1 = document.createElement('button');
	btn1.type = 'submit';
	btn1.textContent = 'Send';
	btn1.addEventListener('click', (e) => {
		e.preventDefault();
		ta1.setAttribute('disabled', 'disabled');
		ta1.setAttribute('aria-disabled', 'true');
	});
	form1.appendChild(ta1);
	form1.appendChild(btn1);
	document.body.appendChild(form1);

	let resDisabled: boolean | undefined;
	insertTextIntoChatComposer('Declined choice', {
		replace: true,
		autoSubmit: true,
		onSubmitResult: (ok) => { resDisabled = ok; },
	});
	await wait(200);
	assert.equal(resDisabled, false, 'disabled composer without cleared text must settle false');

	// 2) Composer disconnects during the 60ms delay -> must report false
	document.body.innerHTML = '';
	const form2 = mountComposerForm('', { clearOnSubmit: false });
	let resDetached: boolean | undefined;
	insertTextIntoChatComposer('Detached choice', {
		replace: true,
		autoSubmit: true,
		onSubmitResult: (ok) => { resDetached = ok; },
	});
	await wait(20);
	form2.form.remove();
	await wait(200);
	assert.equal(resDetached, false, 'disconnected composer must settle false');

	// 3) cancelPendingComposerSubmits invokes onSubmitResult(false) so callers do not stay latched
	document.body.innerHTML = '';
	mountComposerForm('', { clearOnSubmit: true });
	let resCancelled: boolean | undefined;
	insertTextIntoChatComposer('Cancelled choice', {
		replace: true,
		autoSubmit: true,
		onSubmitResult: (ok) => { resCancelled = ok; },
	});
	cancelPendingComposerSubmits();
	assert.equal(resCancelled, false, 'cancelling pending submit must notify callback with false');
});
