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
async function waitFor(predicate: () => unknown, timeoutMs = 1500, stepMs = 20): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await wait(stepMs);
	}
	return Boolean(predicate());
}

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
	await waitFor(() => noOpForm.getClicks() === 1 && noOpForm.ta.value === '');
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
	await waitFor(() => asyncReported !== undefined);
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
	await waitFor(() => resDisabled !== undefined);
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
	await waitFor(() => resDetached !== undefined);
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

test('installed MutationObserver reaches quiet state with zero self-induced rescan loop', async () => {
	const dispose = installDecisionChips();
	try {
		const md = document.createElement('div');
		md.className = '_markdown_obs_quiet';
		md.innerHTML = '<p>Please choose:</p><ul><li>[1] Option A</li><li>ordinary note</li><li>[2] Option B</li></ul>';
		document.body.appendChild(md);

		// Allow initial observer debounce + enhancement pass to settle.
		await waitFor(() => md.querySelectorAll('.agy-asklist-bar').length === 1);
		assert.equal(md.querySelectorAll('.agy-asklist-bar').length, 1);

		let mutations = 0;
		const watcher = new MutationObserver((records) => { mutations += records.length; });
		watcher.observe(md, { childList: true, subtree: true, attributes: true, characterData: true });
		await wait(350);
		watcher.disconnect();
		assert.equal(mutations, 0, 'installed observer must not trigger self-induced syncBar DOM churn');
	} finally {
		dispose();
	}
});

test('collapse then regrowth unbinds stale listeners and binds cleanly to the new action bar', async () => {
	const form = mountComposerForm();
	const md = document.createElement('div');
	md.className = '_markdown_regrow';
	md.innerHTML = '<p>Choose:</p><ul><li>[1] First</li><li>[2] Second</li></ul>';
	document.body.appendChild(md);

	scanAndEnhanceDecisions();
	const oldBar = md.querySelector('.agy-asklist-bar')!;
	assert.ok(oldBar);

	// Collapse to 1 item -> tears down old bar & unbinds listeners + data-agy-ask-item-bound
	const ul = md.querySelector('ul')!;
	const secondLi = ul.querySelectorAll('li')[1]!;
	secondLi.remove();
	scanAndEnhanceDecisions();
	assert.equal(md.querySelectorAll('.agy-asklist-bar').length, 0);
	const firstLi = ul.querySelectorAll<HTMLElement>('li')[0]!;
	assert.equal(firstLi.dataset.agyAskItemBound, undefined, 'cleanup must clear bound marker');

	// Regrow back to 2 items -> new bar created; clicking firstLi must update the NEW bar and submit cleanly
	const newSecond = document.createElement('li');
	newSecond.textContent = '[2] Regrown Second';
	ul.appendChild(newSecond);
	scanAndEnhanceDecisions();
	const newBar = md.querySelector('.agy-asklist-bar')!;
	assert.ok(newBar && newBar !== oldBar);
	const submitBtn = newBar.querySelector<HTMLButtonElement>('[data-agy-asklist-submit]')!;
	assert.equal(submitBtn.disabled, true);

	firstLi.click();
	assert.equal(submitBtn.disabled, false, 'clicking regrown item must update the new action bar');
	submitBtn.click();
	await waitFor(() => form.getSubmittedValues().length > 0);
	assert.deepEqual(form.getSubmittedValues(), ['[1] First']);
});

test('multi-select hint does not leak across question list boundaries', () => {
	const md = document.createElement('div');
	md.className = '_markdown_multi_boundary';
	md.innerHTML = [
		'<p>第一题（可多选）：</p>',
		'<ul id="q1"><li>[1] 甲</li><li>[2] 乙</li></ul>',
		'<p>第二题：</p>',
		'<ul id="q2"><li>[1] 丙</li><li>[2] 丁</li></ul>',
	].join('');
	document.body.appendChild(md);

	scanAndEnhanceDecisions();
	assert.equal(md.querySelector<HTMLElement>('#q1')!.dataset.agyAsklistMulti, '1');
	assert.equal(md.querySelector<HTMLElement>('#q2')!.dataset.agyAsklistMulti, '0', 'second list must stay single-select');
});

test('degraded or removed selected option while >=2 options remain reconciles state and cleans item', () => {
	const md = document.createElement('div');
	md.className = '_markdown_reconcile';
	md.innerHTML = '<p>Pick:</p><ul><li>[1] Alpha</li><li>[2] Beta</li><li>[3] Gamma</li></ul>';
	document.body.appendChild(md);

	scanAndEnhanceDecisions();
	const items = md.querySelectorAll<HTMLElement>('ul > li');
	items[2]!.click();
	const submitBtn = md.querySelector<HTMLButtonElement>('[data-agy-asklist-submit]')!;
	assert.equal(submitBtn.disabled, false);

	// Degrade selected [3] into ordinary text while [1] and [2] remain (>= 2 options).
	items[2]!.textContent = 'ordinary note';
	assert.equal(needsAskListRefresh(md), true);
	scanAndEnhanceDecisions();
	assert.equal(items[2]!.dataset.agyAskItemEnhanced, undefined, 'degraded item must be cleaned');
	assert.equal(items[2]!.dataset.agyAskItemBound, undefined, 'degraded item listener marker must be cleared');
	assert.equal(needsAskListRefresh(md), false, 'cleaned degraded item must not loop refresh');
	assert.equal(submitBtn.disabled, true, 'removed selected option number must be pruned from selection state');
});

test('legacy decision chips tear down existing card when options drop below threshold', () => {
	const md = document.createElement('div');
	md.className = '_markdown_legacy_collapse';
	md.innerHTML = '<p>请选择方案：</p><ol><li>1. Plan A</li><li>2. Plan B</li></ol>';
	document.body.appendChild(md);

	scanAndEnhanceDecisions();
	assert.equal(md.querySelectorAll('.agy-decision-container').length, 1);

	// Drop to 1 option (below plain-paragraph minimum of 2) -> existing card must be removed.
	md.querySelectorAll('ol > li')[1]!.remove();
	scanAndEnhanceDecisions();
	assert.equal(md.querySelectorAll('.agy-decision-container').length, 0, 'stale legacy chip card must be removed on collapse');
});
