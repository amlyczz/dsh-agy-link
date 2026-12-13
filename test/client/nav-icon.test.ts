// Settings-nav icon regression (issue #266): the host renders a default gear
// <svg> for a settings row and the plugin hides it in favour of an injected
// ::before logo. Newer DSH builds wrap that <svg> in a container carrying no
// `icon` class, so the former child-combinator rules missed it and the row
// showed BOTH glyphs. Verified through jsdom's real stylesheet cascade rather
// than by asserting on CSS text, so a selector that merely looks broader (but
// still misses a wrapper depth) cannot pass.
import '../helpers/client-render.ts';

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { after, afterEach, before } from 'node:test';

const nodeRequire = createRequire(import.meta.url);
const { JSDOM } = nodeRequire('jsdom') as { JSDOM: new (html?: string, opts?: Record<string, unknown>) => any };

let dom: any;
const saved: Array<[string, PropertyDescriptor | undefined]> = [];
const GLOBALS = [
	'document', 'navigator', 'MutationObserver', 'Node', 'Element',
	'HTMLElement', 'Event', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
] as const;

function setGlobal(key: string, value: unknown): void {
	saved.push([key, Object.getOwnPropertyDescriptor(globalThis, key)]);
	Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

before(() => {
	dom = new JSDOM('<!doctype html><html lang="en"><body></body></html>', {
		pretendToBeVisual: true,
		url: 'http://127.0.0.1:4100/',
	});
	const w = dom.window;
	setGlobal('window', w);
	for (const key of GLOBALS) setGlobal(key, (w as any)[key]);
	// installSettingsNavIcon defers observer setup by readyState; jsdom reports
	// 'loading' until parsing finishes, so force the interactive path.
	Object.defineProperty(w.document, 'readyState', { value: 'complete', configurable: true });
});

after(() => {
	for (const [key, desc] of saved.reverse()) {
		if (desc === undefined) delete (globalThis as any)[key];
		else Object.defineProperty(globalThis, key, desc);
	}
	dom?.window?.close();
});

// Imported after the globals exist: installSettingsNavIcon reads `document` and
// `window` when it is called, and the plugin's scroll guard runs at install too.
const { installSettingsNavIcon } = (await import('../../src/client/icons.ts')) as {
	installSettingsNavIcon: (ctx: unknown, resolveLabel: () => string) => () => void;
};

const MARKER = 'data-dsh-agy-nav-icon';
const STYLE_SELECTOR = 'style[data-plugin-css="dsh-agy-link/settings-nav-icon"]';

// Depth is what issue #266 is about: 1 = direct child (old host), 2 = the
// documented `.icon` wrapper, 3 = the new wrapper with NO icon class.
const GEAR_SHAPES: ReadonlyArray<[label: string, depth: number, html: string]> = [
	['depth 1: bare <svg> (older host)', 1, '<svg aria-hidden="true"><path d="M0 0"></path></svg>'],
	['depth 2: <svg> inside an .icon container', 2, '<span class="icon icon-gear"><svg aria-hidden="true"><path d="M0 0"></path></svg></span>'],
	[
		'depth 3: <svg> inside a wrapper with NO icon class (issue #266)',
		3,
		'<span class="truncate flex items-center gap-2"><span class="size-4"><svg aria-hidden="true"><path d="M0 0"></path></svg></span></span>',
	],
];

function buildRow(iconHtml: string, label = 'Antigravity'): HTMLElement {
	const dialog = document.createElement('div');
	dialog.setAttribute('role', 'dialog');
	const nav = document.createElement('nav');
	const row = document.createElement('button');
	// The fixture html IS the row's icon slot: its top-level node becomes a
	// direct child of the row, so its own nesting is exactly the wrapper depth
	// the selector has to survive.
	const holder = document.createElement('div');
	holder.innerHTML = iconHtml;
	while (holder.firstChild !== null) row.appendChild(holder.firstChild);
	const text = document.createElement('span');
	text.className = 'row-label';
	text.textContent = label;
	row.appendChild(text);
	nav.appendChild(row);
	dialog.appendChild(nav);
	document.body.appendChild(dialog);
	return row;
}

function mark(row: HTMLElement): void {
	row.setAttribute(MARKER, '');
}

afterEach(() => {
	document.querySelectorAll(`[${MARKER}]`).forEach((r) => r.removeAttribute(MARKER));
	document.querySelectorAll(STYLE_SELECTOR).forEach((s) => s.remove());
	document.querySelectorAll('[role="dialog"]').forEach((d) => d.remove());
});

test('issue #266: the host gear is hidden at every wrapper depth once the row is marked', () => {
	const dispose = installSettingsNavIcon({}, () => 'Antigravity');
	try {
		for (const [label, , html] of GEAR_SHAPES) {
			const row = buildRow(html);
			mark(row);
			const svg = row.querySelector('svg');
			assert.ok(svg !== null, label + ': fixture must contain the gear svg');
			const display = getComputedStyle(svg).display;
			assert.equal(display, 'none', `${label}: host gear must be hidden, got display: ${display}`);
		}
	} finally {
		dispose();
	}
});

test('issue #266: the row and its label stay visible when the gear is hidden', () => {
	const dispose = installSettingsNavIcon({}, () => 'Antigravity');
	try {
		for (const [label, , html] of GEAR_SHAPES) {
			const row = buildRow(html);
			mark(row);
			assert.notEqual(getComputedStyle(row).display, 'none', label + ': the row must stay visible');
			const text = row.querySelector('.row-label');
			assert.ok(text !== null);
			assert.notEqual(getComputedStyle(text!).display, 'none', label + ': the label must stay visible');
		}
	} finally {
		dispose();
	}
});

test('issue #357: the emptied host navIcon slot is removed from flex layout', () => {
	const dispose = installSettingsNavIcon({}, () => 'Antigravity');
	try {
		const row = buildRow('<span class="navIcon"><svg aria-hidden="true"><path d="M0 0"></path></svg></span>');
		mark(row);
		const slot = row.querySelector<HTMLElement>('.navIcon');
		assert.ok(slot !== null);
		assert.equal(getComputedStyle(slot!).display, 'none', 'the zero-width icon slot must not consume a second flex gap');
		assert.notEqual(getComputedStyle(row.querySelector('.row-label')!).display, 'none');
	} finally {
		dispose();
	}
});

test('the injected logo is a ::before rule on the marked row', () => {
	const dispose = installSettingsNavIcon({}, () => 'Antigravity');
	try {
		const css = document.querySelector(STYLE_SELECTOR)?.textContent ?? '';
		// jsdom does not resolve pseudo-element computed styles, so the logo's
		// contract is asserted on the emitted rule while the gear/label rules
		// above are asserted through the real cascade.
		assert.match(css, new RegExp(`\\[${MARKER}\\]::before\\s*\\{[^}]*content: '';`), 'row::before must be generated');
		assert.match(css, new RegExp(`\\[${MARKER}\\]::before\\s*\\{[^}]*width: 16px;`));
		assert.match(css, new RegExp(`\\[${MARKER}\\]::before\\s*\\{[^}]*background-image: url\\(`));
	} finally {
		dispose();
	}
});

test('a row that is not the Antigravity row keeps its gear and gains no logo', () => {
	const dispose = installSettingsNavIcon({}, () => 'Antigravity');
	try {
		const row = buildRow(GEAR_SHAPES[2]![2], 'General');
		assert.equal(row.hasAttribute(MARKER), false, 'unrelated row is never marked');
		assert.notEqual(getComputedStyle(row.querySelector('svg')!).display, 'none', 'unrelated row keeps its gear');
	} finally {
		dispose();
	}
});

test('install marks the Antigravity row and dispose hands the gear back', () => {
	const ours = buildRow(GEAR_SHAPES[0]![2], 'Antigravity');
	const other = buildRow(GEAR_SHAPES[0]![2], 'General');
	const dispose = installSettingsNavIcon({}, () => 'Antigravity');
	assert.equal(ours.hasAttribute(MARKER), true, 'install marks the Antigravity row synchronously');
	assert.equal(other.hasAttribute(MARKER), false, 'a neighbour row is left alone');
	assert.equal(getComputedStyle(ours.querySelector('svg')!).display, 'none', 'the gear is hidden while installed');
	dispose();
	assert.equal(ours.hasAttribute(MARKER), false, 'dispose removes the marker');
	assert.notEqual(getComputedStyle(ours.querySelector('svg')!).display, 'none', 'the gear returns after dispose');
});
