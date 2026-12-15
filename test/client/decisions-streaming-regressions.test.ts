import '../helpers/client-render.ts';
import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import { createRequire } from 'node:module';
import { installDecisionChips, scanAndEnhanceDecisions } from '../../src/client/decisions.ts';
import { cancelPendingComposerSubmits } from '../../src/client/decisions-composer.ts';

const nodeRequire = createRequire(import.meta.url);
const { JSDOM } = nodeRequire('jsdom') as { JSDOM: new (html?: string, options?: Record<string, unknown>) => any };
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

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
	cancelPendingComposerSubmits();
	document.body.innerHTML = '';
});

afterEach(() => {
	cancelPendingComposerSubmits();
});

test('text-node characterData updates trigger the incremental decision scanner', async () => {
	const dispose = installDecisionChips();
	try {
		const md = document.createElement('div');
		md.className = '_markdown_char';
		md.innerHTML = '<h3>请选择方案</h3><ol><li>Alpha</li><li>Beta</li></ol>';
		document.body.appendChild(md);
		await wait(150);
		const chips = md.querySelector<HTMLElement>('.agy-decision-chips');
		assert.ok(chips, 'initial childList mutation must inject decision chips');
		const firstOption = md.querySelector('li')!;
		firstOption.firstChild!.textContent = 'Alpha updated';
		await wait(150);
		const updated = md.querySelector<HTMLElement>('.agy-decision-chip-text');
		assert.ok(updated, 'characterData-only mutation must be observed');
		assert.ok(updated!.textContent!.includes('Alpha updated'), 'decision chips must refresh from the updated text node');
	} finally {
		dispose();
	}
});

test('inline paragraph conversion leaves React-owned DOM untouched', () => {
	const md = document.createElement('div');
	md.className = '_markdown_react_inline';
	md.innerHTML = '<p>Which approach do you prefer?<br>[1] Fast path<br>[2] Safe path</p>';
	document.body.appendChild(md);
	const p = md.querySelector('p')!;
	(p as unknown as Record<string, unknown>)['__reactFiber$test'] = { tag: 'p' };
	const before = md.innerHTML;
	scanAndEnhanceDecisions();
	assert.equal(md.innerHTML, before, 'React-managed paragraph must not be reparented or replaced');
	assert.equal(md.querySelector('ul, .agy-asklist-bar'), null);
});

test('static HTML inline paragraph conversion still works outside React ownership', () => {
	const md = document.createElement('div');
	md.className = '_markdown_static_inline';
	md.innerHTML = '<p>Which approach do you prefer?<br>[1] Fast path<br>[2] Safe path</p>';
	document.body.appendChild(md);
	scanAndEnhanceDecisions();
	assert.equal(md.querySelectorAll('li').length, 2, 'static inline bracket paragraphs keep converting to lists');
});

test('failed auto-submit rolls back its own payload so a retry cannot duplicate the selection', async () => {
	const form = document.createElement('form');
	const ta = document.createElement('textarea');
	ta.setAttribute('data-composer-input', '');
	const sendBtn = document.createElement('button');
	sendBtn.type = 'submit';
	sendBtn.textContent = 'Send';
	const sentValues: string[] = [];
	let clicks = 0;
	sendBtn.addEventListener('click', (e) => {
		e.preventDefault();
		clicks++;
		sentValues.push(ta.value);
	});
	form.appendChild(ta);
	form.appendChild(sendBtn);
	document.body.appendChild(form);
	const md = document.createElement('div');
	md.className = '_markdown_retry';
	md.innerHTML = '<ul><li>[1] Option A</li><li>[2] Option B</li></ul>';
	document.body.appendChild(md);
	scanAndEnhanceDecisions();
	(md.querySelectorAll('li.agy-asklist-item')[0] as HTMLElement).click();
	const submitBtn = md.querySelector<HTMLButtonElement>('[data-agy-asklist-submit]')!;
	submitBtn.click();
	await wait(200);
	assert.equal(clicks, 1, 'first attempt clicks the send button');
	assert.equal(ta.value, '', 'failed auto-submit must remove the payload it inserted');
	submitBtn.click();
	await wait(200);
	assert.equal(clicks, 2, 'retry must attempt another auto-submit, not just append a second copy');
	assert.equal(sentValues.length, 2);
	assert.equal(sentValues[1], sentValues[0], 'retry sends the same single selection, not a duplicated draft');
});

test('legacy decision card is removed when its option list disappears or becomes an ask-list', () => {
	const md = document.createElement('div');
	md.className = '_markdown_ghost';
	md.innerHTML = '<h3>请选择方案</h3><ol><li>Alpha</li><li>Beta</li></ol>';
	document.body.appendChild(md);
	scanAndEnhanceDecisions();
	assert.equal(md.querySelectorAll('.agy-decision-container').length, 1);
	md.querySelector('ol')!.remove();
	scanAndEnhanceDecisions();
	assert.equal(md.querySelector('.agy-decision-container'), null, 'card must not linger after its list is removed');
	const md2 = document.createElement('div');
	md2.className = '_markdown_ghost2';
	md2.innerHTML = '<h3>请选择方案</h3><ol><li>Alpha</li><li>Beta</li></ol>';
	document.body.appendChild(md2);
	scanAndEnhanceDecisions();
	assert.equal(md2.querySelectorAll('.agy-decision-container').length, 1);
	const list = md2.querySelector('ol')!;
	list.innerHTML = '<li>[1] Gamma</li><li>[2] Delta</li>';
	list.tagName; // keep reference; conversion mutates the list in place
	const ul = document.createElement('ul');
	ul.innerHTML = '<li>[1] Gamma</li><li>[2] Delta</li>';
	list.replaceWith(ul);
	scanAndEnhanceDecisions();
	assert.equal(md2.querySelector('.agy-decision-container'), null, 'card must not linger after its list becomes an ask-list');
});
