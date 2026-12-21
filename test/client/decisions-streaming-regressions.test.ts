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

test('issue #414: explanatory lists, prose paragraphs, and non-final sections do not get decision cards', () => {
	// 1. Heading followed by explanatory lead-in <p> + <ul>, then <hr> and a second heading + <ul>.
	const md1 = document.createElement('div');
	md1.className = '_markdown_414_a';
	md1.innerHTML = [
		'<h3>1. How to choose a vaccine</h3>',
		'<p>In clinic practice, vaccines fall into two categories:</p>',
		'<ul><li><strong>Category A (non-covered)</strong>: explanatory paragraph.</li><li><strong>Category B (covered)</strong>: explanatory paragraph.</li></ul>',
		'<hr>',
		'<h3>2. Next steps</h3>',
		'<ul><li>Point one</li><li>Point two</li></ul>',
	].join('');
	document.body.appendChild(md1);
	scanAndEnhanceDecisions();
	assert.equal(md1.querySelectorAll('.agy-decision-container').length, 0, 'explanatory multi-section answer must not inject quick-fill cards');

	// 2. Non-interrogative / explanatory plain <p> with decision keyword followed by <ol>.
	const md2 = document.createElement('div');
	md2.className = '_markdown_414_b';
	md2.innerHTML = [
		'<p>关于后续怎么处理，目前主要有两种分类。</p>',
		'<ol><li>第一类：常规观察</li><li>第二类：复查随访</li></ol>',
	].join('');
	document.body.appendChild(md2);
	scanAndEnhanceDecisions();
	assert.equal(md2.querySelectorAll('.agy-decision-container').length, 0, 'declarative paragraph without prompt punctuation must not inject card');

	// 3. Plain <p> with explanatory lead-in ending in colon followed by <ol>.
	const md3 = document.createElement('div');
	md3.className = '_markdown_414_c';
	md3.innerHTML = [
		'<p>临床上请确认以下两类分类：</p>',
		'<ol><li>非免疫规划疫苗</li><li>免疫规划疫苗</li></ol>',
	].join('');
	document.body.appendChild(md3);
	scanAndEnhanceDecisions();
	assert.equal(md3.querySelectorAll('.agy-decision-container').length, 0, 'explanatory lead-in paragraph must not inject card');

	// 4. Only the final explicit decision block gets a card when an earlier matching heading + list exists.
	const md4 = document.createElement('div');
	md4.className = '_markdown_414_d';
	md4.innerHTML = [
		'<h3>1. 请确认两种情况</h3>',
		'<p>在实际接种时，请确认以下两类：</p>',
		'<ul><li><strong>类型 A</strong>：说明</li><li><strong>类型 B</strong>：说明</li></ul>',
		'<hr>',
		'<h3>请选择下一步：</h3>',
		'<ul><li>方案 A：展开说明</li><li>方案 B：查看时间表</li></ul>',
	].join('');
	document.body.appendChild(md4);
	scanAndEnhanceDecisions();
	const cards = md4.querySelectorAll('.agy-decision-container');
	assert.equal(cards.length, 1, 'only the final decision block should receive a card');
	assert.ok((cards[0]!.textContent ?? '').includes('方案 A'), 'card must attach to the final choice block');

	// 5. Genuine heading followed by explanatory <p> + <ul> (even as final block) must not hijack the list.
	const md5 = document.createElement('div');
	md5.className = '_markdown_414_e';
	md5.innerHTML = [
		'<h3>Next steps:</h3>',
		'<p>In clinic practice, vaccines fall into two categories:</p>',
		'<ul><li><strong>Category A</strong>: details</li><li><strong>Category B</strong>: details</li></ul>',
	].join('');
	document.body.appendChild(md5);
	scanAndEnhanceDecisions();
	assert.equal(md5.querySelectorAll('.agy-decision-container').length, 0, 'intervening explanatory paragraph must prevent hijacking following list');

	// 6. Streaming: an earlier card is removed once a subsequent section arrives.
	const md6 = document.createElement('div');
	md6.className = '_markdown_414_f';
	md6.innerHTML = '<h3>请选择方案</h3><ol><li>Alpha</li><li>Beta</li></ol>';
	document.body.appendChild(md6);
	scanAndEnhanceDecisions();
	assert.equal(md6.querySelectorAll('.agy-decision-container').length, 1);
	md6.insertAdjacentHTML('beforeend', '<hr><h3>2. 总结</h3><ul><li>Note 1</li><li>Note 2</li></ul>');
	scanAndEnhanceDecisions();
	assert.equal(md6.querySelectorAll('.agy-decision-container').length, 0, 'non-final decision card must be torn down when a later section streams in');
});
