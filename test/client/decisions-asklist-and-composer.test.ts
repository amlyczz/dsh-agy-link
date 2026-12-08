import '../helpers/client-render.ts';
import { React } from '../helpers/client-render.ts';
import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { createRequire } from 'node:module';
import { insertTextIntoChatComposer, scanAndEnhanceDecisions } from '../../src/client/decisions.ts';
import { QuestionCardBody } from '../../src/client/toolview/question-card.ts';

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
g.Event = dom.window.Event;
g.InputEvent = dom.window.InputEvent;
g.KeyboardEvent = dom.window.KeyboardEvent;
g.IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
	document.body.innerHTML = '';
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

test('insertTextIntoChatComposer autoSubmit clicks composer send button', async () => {
	const form = document.createElement('form');
	const ta = document.createElement('textarea');
	ta.setAttribute('data-composer-input', '');
	const btn = document.createElement('button');
	btn.type = 'submit';
	btn.textContent = 'Send';
	let clicked = false;
	btn.addEventListener('click', () => { clicked = true; });
	form.appendChild(ta);
	form.appendChild(btn);
	document.body.appendChild(form);

	assert.equal(insertTextIntoChatComposer('Choice 1', { replace: true, autoSubmit: true }), true);
	await new Promise((r) => setTimeout(r, 120));
	assert.equal(clicked, true);
});

test('streaming bracketed [1][2][3][4] list binds late items incrementally and maintains mutual exclusion', () => {
	const ta = document.createElement('textarea');
	ta.setAttribute('data-composer-input', '');
	document.body.appendChild(ta);

	const md = document.createElement('div');
	md.className = '_markdown_abc';
	md.innerHTML = '<ul><li>[1] First option</li><li>[2] Second option</li></ul>';
	document.body.appendChild(md);

	scanAndEnhanceDecisions();
	const itemsBefore = md.querySelectorAll<HTMLElement>('li.agy-asklist-item');
	assert.equal(itemsBefore.length, 2);
	itemsBefore[0]!.click();
	assert.equal(itemsBefore[0]!.classList.contains('agy-asklist-selected'), true);

	// Stream arrives with [3] and [4]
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

test('QuestionCardBody caches selections across virtualizer remounts and supports direct submit', async () => {
	const form = document.createElement('form');
	const ta = document.createElement('textarea');
	ta.setAttribute('data-composer-input', '');
	const sendBtn = document.createElement('button');
	sendBtn.type = 'submit';
	let submitted = false;
	sendBtn.addEventListener('click', () => { submitted = true; });
	form.appendChild(ta);
	form.appendChild(sendBtn);
	document.body.appendChild(form);

	const host = document.createElement('div');
	document.body.appendChild(host);
	const model = {
		kind: 'question' as const,
		title: 'Confirm',
		questions: [{ question: 'Pick one', options: ['Alpha', 'Beta'], is_multi_select: false }],
		output: '',
	};

	const root1 = ReactDOMClient.createRoot(host);
	await act(async () => { root1.render(createElement(QuestionCardBody, { model, cardKey: 'call:q-cache-1' })); });
	await act(async () => { (host.querySelectorAll('.agy-tv-q-opt')[1] as HTMLButtonElement).click(); });
	await act(async () => { root1.unmount(); });

	// Remount with same cardKey — selection must persist
	const root2 = ReactDOMClient.createRoot(host);
	await act(async () => { root2.render(createElement(QuestionCardBody, { model, cardKey: 'call:q-cache-1' })); });
	assert.equal(host.querySelectorAll('.agy-tv-q-opt')[1]!.classList.contains('selected'), true);
	await act(async () => { (host.querySelector('.agy-tv-q-submit-btn') as HTMLButtonElement).click(); });
	await new Promise((r) => setTimeout(r, 120));
	assert.equal(ta.value, 'Beta');
	assert.equal(submitted, true);
	await act(async () => { root2.unmount(); });
});
