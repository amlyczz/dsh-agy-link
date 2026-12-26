import "../helpers/client-render.ts";
import { renderToStaticMarkup } from "../helpers/client-render.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  act, createElement, getClipboardWrites, installDom, mount, registerDomHooks, setGlobal, track, wait, waitFor,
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
// 3a. decisions scanner
// ---------------------------------------------------------------------------

function decisionContainer(headingText = '请您拍板', options = ['方案A：先做后端', '方案B：先做前端']): HTMLElement {
	const container = document.createElement('div');
	container.className = '_markdown_dec';
	const heading = document.createElement('h3');
	heading.textContent = headingText;
	container.appendChild(heading);
	const list = document.createElement('ul');
	for (const option of options) {
		const li = document.createElement('li');
		li.textContent = option;
		list.appendChild(li);
	}
	container.appendChild(list);
	document.body.appendChild(container);
	return container;
}

test('decisions: injects a chip toolbar once per container', () => {
	const container = decisionContainer();
	scanAndEnhanceDecisions();
	const box = container.querySelector('.agy-decision-container') as HTMLElement;
	assert.ok(box, 'toolbar injected');
	assert.equal(container.querySelectorAll('.agy-decision-chip').length, 2);
	assert.equal(container.dataset.agyDecisionsScanned, 'true');
	assert.equal((container.querySelector('.agy-decision-chip-num') as HTMLElement).textContent?.trim(), '1.');

	scanAndEnhanceDecisions();
	assert.equal(container.querySelectorAll('.agy-decision-container').length, 1, 'idempotent');
});

test('decisions: skips locked DOM, non-matching headings and existing toolbars', () => {
	const locked = decisionContainer();
	setScrollActiveForTest(true);
	scanAndEnhanceDecisions();
	assert.equal(locked.querySelector('.agy-decision-container'), null, 'locked → skip');
	setScrollActiveForTest(false);

	const irrelevant = decisionContainer('random heading');
	scanAndEnhanceDecisions();
	assert.equal(irrelevant.querySelector('.agy-decision-container'), null, 'non-decision heading skipped');

	const existing = decisionContainer();
	const preexisting = document.createElement('div');
	preexisting.className = 'agy-decision-container';
	existing.appendChild(preexisting);
	scanAndEnhanceDecisions();
	assert.equal(existing.dataset.agyDecisionsScanned, 'true');
	assert.equal(existing.querySelectorAll('.agy-decision-container').length, 1, 'no duplicate toolbar');
});

test('decisions: chip click inserts the selected option and marks the chip', async () => {
	const ta = document.createElement('textarea');
	document.body.appendChild(ta);
	const container = decisionContainer();
	scanAndEnhanceDecisions();
	const chip = container.querySelector('.agy-decision-chip') as HTMLButtonElement;
	await act(() => { chip.click(); });
	// No locale service is installed here, so the English fallback copy is used
	// (issue #153: the payload must follow the host language).
	assert.ok((ta as HTMLTextAreaElement).value.includes('I choose'), 'the inserted payload is localized');
	assert.ok(chip.classList.contains('selected'));
	await act(async () => { await wait(10); }); // flush after click
});

test('decisions: p>strong headings, option parsing and empty lists', () => {
	const container = document.createElement('div');
	container.className = '_markdown_dec';
	const p = document.createElement('p');
	const strong = document.createElement('strong');
	strong.textContent = '请选择下一步';
	p.appendChild(strong);
	container.appendChild(p);
	const ol = document.createElement('ol');
	const li = document.createElement('li');
	li.textContent = '1. 继续';
	ol.appendChild(li);
	container.appendChild(ol);
	document.body.appendChild(container);
	scanAndEnhanceDecisions();
	// A `p > strong` heading attaches to the `<ol>` sibling of its `<p>` parent.
	assert.notEqual(container.querySelector('.agy-decision-container'), null);

	const noList = document.createElement('div');
	noList.className = '_markdown_dec';
	const pOnly = document.createElement('p');
	const strongOnly = document.createElement('strong');
	strongOnly.textContent = '请选择下一步';
	pOnly.appendChild(strongOnly);
	noList.appendChild(pOnly);
	document.body.appendChild(noList);
	scanAndEnhanceDecisions();
	assert.equal(noList.querySelector('.agy-decision-container'), null, 'heading without list sibling skipped');

	const empty = document.createElement('div');
	empty.className = '_markdown_dec';
	const h = document.createElement('h2');
	h.textContent = '请您决定';
	empty.appendChild(h);
	const ul = document.createElement('ul');
	empty.appendChild(ul);
	document.body.appendChild(empty);
	scanAndEnhanceDecisions();
	assert.equal(empty.querySelector('.agy-decision-container'), null, 'empty option list skipped');
});

test('decisions: installer observes (complete + loading paths) and disposes', async () => {
	Object.defineProperty(document, 'readyState', { configurable: true, value: 'complete' });
	const dispose1 = installDecisionChips();
	assert.equal(typeof dispose1, 'function');
	const dispose2 = installDecisionChips();
	dispose1();
	decisionContainer();
	await waitFor(() => document.querySelector('.agy-decision-container'));
	assert.ok(document.querySelector('.agy-decision-container'), 'observer scan ran');
	dispose2();

	Object.defineProperty(document, 'readyState', { configurable: true, value: 'loading' });
	const dispose3 = installDecisionChips();
	document.dispatchEvent(new (window as any).Event('DOMContentLoaded'));
	assert.ok(document.querySelector('.agy-decision-container'));
	dispose3();
});

// ---------------------------------------------------------------------------
// 3b. compaction scanner + row
// ---------------------------------------------------------------------------

test('compaction: modern markdown anchor is replaced by an interactive card', async () => {
	const p = document.createElement('p');
	const a = document.createElement('a');
	a.setAttribute('href', '#agy-compaction?before=1000&after=250&items=3&summary=hello%20there');
	a.textContent = 'compacted';
	p.appendChild(a);
	document.body.appendChild(p);
	scanAndEnhanceCompactionCards(document);
	const card = document.querySelector('.agy-compaction-card') as HTMLElement;
	assert.ok(card, 'card injected');
	const row = card.querySelector('.agy-compaction-row') as HTMLElement;
	assert.ok(row, 'row built');
	const button = row.querySelector('.agy-compaction-button') as HTMLButtonElement;
	assert.equal(row.getAttribute('data-state'), 'collapsed');
	await act(() => { button.click(); });
	assert.equal(row.getAttribute('data-state'), 'expanded');
	assert.equal(button.getAttribute('aria-expanded'), 'true');
	await act(() => { button.click(); });
	assert.equal(row.getAttribute('data-state'), 'collapsed');

	scanAndEnhanceCompactionCards(document);
	assert.equal(document.querySelectorAll('.agy-compaction-card').length, 1, 'idempotent');
});

test('compaction: legacy card and escaped paragraph branches', () => {
	const legacy = document.createElement('div');
	legacy.className = 'agy-compaction-card';
	legacy.dataset.before = '500';
	legacy.dataset.after = '100';
	legacy.dataset.summary = 'x';
	document.body.appendChild(legacy);
	scanAndEnhanceCompactionCards(document);
	assert.ok(legacy.querySelector('.agy-compaction-row'), 'legacy card filled');
	assert.equal(legacy.getAttribute('data-agy-compaction-rendered'), 'true');

	const escaped = document.createElement('p');
	escaped.textContent = 'class="agy-compaction-card" data-before="500" data-after="100" data-summary="y"';
	document.body.appendChild(escaped);
	const quote = document.createElement('blockquote');
	quote.textContent = '</div>';
	document.body.appendChild(quote);
	scanAndEnhanceCompactionCards(document);
	assert.ok(document.querySelectorAll('.agy-compaction-card').length >= 2);
	assert.equal(document.body.contains(quote), false, 'trailing blockquote removed');
});

test('compaction: locked DOM is skipped; buildCompactionRow title follows lang', () => {
	const p = document.createElement('p');
	const a = document.createElement('a');
	a.setAttribute('href', '#agy-compaction?before=10&after=5');
	p.appendChild(a);
	document.body.appendChild(p);
	setScrollActiveForTest(true);
	scanAndEnhanceCompactionCards(document);
	assert.equal(document.querySelector('.agy-compaction-card'), null, 'locked → skip');
	setScrollActiveForTest(false);

	document.documentElement.lang = 'en';
	const en = buildCompactionRow({ beforeTokens: 100, afterTokens: 40 });
	assert.ok((en.querySelector('.agy-compaction-title') as HTMLElement).textContent?.includes('Context compacted'));
	document.documentElement.lang = 'zh';
	const zh = buildCompactionRow({ beforeTokens: 100, afterTokens: 40 });
	// No locale binding is installed in these DOM tests, so the English default
	// is expected regardless of `document.documentElement.lang` (issue #153).
	assert.ok((zh.querySelector('.agy-compaction-title') as HTMLElement).textContent?.includes('Context compacted'));
});

test('compaction: installer (complete + loading) and dispose', async () => {
	Object.defineProperty(document, 'readyState', { configurable: true, value: 'complete' });
	const dispose1 = installCompactionCard();
	const dispose2 = installCompactionCard();
	dispose1();
	const p = document.createElement('p');
	const a = document.createElement('a');
	a.setAttribute('href', '#agy-compaction?before=9&after=3');
	p.appendChild(a);
	document.body.appendChild(p);
	await waitFor(() => document.querySelector('.agy-compaction-card'));
	assert.ok(document.querySelector('.agy-compaction-card'), 'observer scan ran');
	dispose2();

	Object.defineProperty(document, 'readyState', { configurable: true, value: 'loading' });
	const dispose3 = installCompactionCard();
	document.dispatchEvent(new (window as any).Event('DOMContentLoaded'));
	assert.ok(document.querySelector('.agy-compaction-card'));
	dispose3();
});

test('compaction: huge characterData nodes are ignored by the mutation filter', async () => {
	Object.defineProperty(document, 'readyState', { configurable: true, value: 'complete' });
	setScrollActiveForTest(true);
	const anchorP = document.createElement('p');
	const anchor = document.createElement('a');
	anchor.setAttribute('href', '#agy-compaction?before=5000&after=100&items=2&summary=big-node-guard');
	anchor.textContent = 'compacted';
	anchorP.appendChild(anchor);
	document.body.appendChild(anchorP);
	const holder = document.createElement('div');
	const textNode = document.createTextNode('seed');
	holder.appendChild(textNode);
	document.body.appendChild(holder);
	const cardsBefore = document.querySelectorAll('.agy-compaction-card').length;
	const dispose = installCompactionCard();
	setScrollActiveForTest(false);
	try {
		textNode.data = `${'x'.repeat(5000)} #agy-compaction-card?before=1`;
		await wait(150);
		assert.equal(anchorP.isConnected, true, 'oversized characterData must not trigger a scan');
		assert.equal(document.querySelectorAll('.agy-compaction-card').length, cardsBefore);

		textNode.data = '#agy-compaction';
		await wait(180);
		assert.equal(anchorP.isConnected, false, 'small characterData marker triggers the scan');
		assert.equal(document.querySelectorAll('.agy-compaction-card').length, cardsBefore + 1);
	} finally {
		dispose();
		setScrollActiveForTest(false);
		anchorP.remove();
		holder.remove();
		for (const card of Array.from(document.querySelectorAll('.agy-compaction-card'))) {
			if ((card as HTMLElement).dataset.before === '5000' && (card as HTMLElement).dataset.summary === 'big-node-guard') {
				card.remove();
			}
		}
	}
});

// ---------------------------------------------------------------------------
// 4. scroll-guard
// ---------------------------------------------------------------------------

test('scroll guard: scroll activity arms a settle timer and fires listeners once', async () => {
	disposeScrollListener();
	setScrollActiveForTest(false);
	let settled = 0;
	const unbind = onScrollSettle(() => { settled++; });
	ensureScrollListener();
	assert.equal(isScrollActive(), false);
	window.dispatchEvent(new (window as any).Event('scroll'));
	assert.equal(isScrollActive(), true);
	await wait(190);
	assert.equal(isScrollActive(), false);
	assert.equal(settled, 1, 'settle listener fired once');
	window.dispatchEvent(new (window as any).Event('wheel'));
	await wait(190);
	assert.equal(settled, 2);
	unbind();
});

test('scroll guard: overlay suspend/resume locks interaction and fires catch-up once', () => {
	disposeScrollListener();
	setScrollActiveForTest(false);
	let settled = 0;
	const unbind = onScrollSettle(() => { settled++; });
	assert.equal(isInteractionLocked(), false);
	setOverlaySuspended(true);
	setOverlaySuspended(true); // no-op branch
	assert.equal(isOverlaySuspended(), true);
	assert.equal(isInteractionLocked(), true);
	assert.equal(settled, 0, 'suspend does not fire settle');
	setOverlaySuspended(false);
	assert.equal(isOverlaySuspended(), false);
	assert.equal(isInteractionLocked(), false);
	assert.equal(settled, 1, 'resume fires one catch-up');
	unbind();
});

test('scroll guard: dispose clears listener and timer; ensure is idempotent', async () => {
	disposeScrollListener();
	let settled = 0;
	onScrollSettle(() => { settled++; });
	ensureScrollListener();
	ensureScrollListener();
	window.dispatchEvent(new (window as any).Event('scroll'));
	disposeScrollListener();
	assert.equal(isScrollActive(), false);
	await wait(190);
	assert.equal(settled, 0, 'dispose cleared the pending settle timer');
	disposeScrollListener(); // second dispose is a no-op
	assert.equal(isScrollActive(), false);
});

test('scroll guard: no-window branches are safe', () => {
	delete (globalThis as unknown as Record<string, unknown>).window;
	ensureScrollListener();
	disposeScrollListener();
	assert.equal(isScrollActive(), false);
});
