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
// 1. images/lightbox
// ---------------------------------------------------------------------------

test('lightbox: opens with title/alt, zoom controls and closes through the button', async () => {
	openLightbox('/plugins/agy-link/media?path=%2Ftmp%2Fa.png', 'My Image', '/tmp/a.png');
	const overlay = document.querySelector('.agy-lightbox-backdrop') as HTMLElement;
	assert.ok(overlay, 'overlay mounted');
	assert.equal(document.querySelectorAll('.agy-lightbox-backdrop').length, 1);
	assert.equal((document.querySelector('.agy-lightbox-title') as HTMLElement).textContent, 'My Image');
	const img = document.querySelector('.agy-lightbox-img') as HTMLImageElement;
	assert.equal(img.alt, 'My Image');
	assert.ok(img.src.includes('/plugins/agy-link/media'));
	assert.ok(document.querySelector('.agy-lightbox-btn-close'), 'close button');
	assert.ok(document.querySelector('.agy-lightbox-actions'), 'actions');
	// Copy-path button only exists when a raw path is supplied.
	const copyBtn = Array.from(document.querySelectorAll('.agy-lightbox-btn')).find((b) => (b.textContent ?? '').includes('Copy path')) as HTMLButtonElement;
	assert.ok(copyBtn, 'copy path button');
	await act(() => { copyBtn.click(); });
	await wait(0);
	assert.deepEqual(getClipboardWrites(), ['/tmp/a.png']);
	assert.ok(copyBtn.textContent?.includes('Copied'));

	// Zoom in / out / reset mutate the wrapper transform.
	const wrap = document.querySelector('.agy-lightbox-img-wrap') as HTMLElement;
	const btn = (label: string) => Array.from(document.querySelectorAll('.agy-lightbox-btn')).find((b) => (b.textContent ?? '').includes(label)) as HTMLButtonElement;
	await act(() => { btn('🔍+').click(); });
	assert.match(wrap.style.transform, /scale\(1\.3\)/);
	await act(() => { btn('🔍-').click(); });
	await act(() => { btn('1:1').click(); });
	assert.match(wrap.style.transform, /scale\(1\)/);

	// Wheel zoom (with preventDefault).
	await act(() => { wrap.parentElement!.dispatchEvent(new (window as any).WheelEvent('wheel', { deltaY: -10, bubbles: true, cancelable: true })); });

	await act(() => { (document.querySelector('.agy-lightbox-btn-close') as HTMLButtonElement).click(); });
	await wait(230);
	assert.equal(document.querySelector('.agy-lightbox-backdrop'), null, 'removed after close timer');
});

test('lightbox: default alt, backdrop click and Escape close it', async () => {
	openLightbox('/x.png');
	assert.equal((document.querySelector('.agy-lightbox-img') as HTMLImageElement).alt, 'Image Preview');
	assert.equal(
		Array.from(document.querySelectorAll('.agy-lightbox-btn')).some((b) => (b.textContent ?? '').includes('复制路径')),
		false,
		'no copy-path button without a raw path',
	);
	const overlay = document.querySelector('.agy-lightbox-backdrop') as HTMLElement;
	await act(() => { overlay.click(); });
	await wait(230);
	assert.equal(document.querySelector('.agy-lightbox-backdrop'), null);

	openLightbox('/y.png', 'Second');
	await act(() => { window.dispatchEvent(new (window as any).KeyboardEvent('keydown', { key: 'Escape' })); });
	await wait(230);
	assert.equal(document.querySelector('.agy-lightbox-backdrop'), null);

	// Opening again replaces the previous overlay (no stacking).
	openLightbox('/z1.png');
	openLightbox('/z2.png');
	assert.equal(document.querySelectorAll('.agy-lightbox-backdrop').length, 1);
});

test('lightbox: drag/pan updates the transform', async () => {
	openLightbox('/drag.png');
	const body = document.querySelector('.agy-lightbox-body') as HTMLElement;
	const wrap = document.querySelector('.agy-lightbox-img-wrap') as HTMLElement;
	await act(() => {
		body.dispatchEvent(new (window as any).MouseEvent('mousedown', { clientX: 10, clientY: 10, bubbles: true }));
		window.dispatchEvent(new (window as any).MouseEvent('mousemove', { clientX: 40, clientY: 30, bubbles: true }));
	});
	assert.ok(body.classList.contains('grabbing'));
	await act(() => { window.dispatchEvent(new (window as any).MouseEvent('mouseup', { bubbles: true })); });
	assert.equal(body.classList.contains('grabbing'), false);
	assert.match(wrap.style.transform, /translate\(/);
});

test('lightbox: Copy image button and Cmd/Ctrl+C write image/png to clipboard', async () => {
	const copiedItems: Array<Record<string, Blob>> = [];
	class FakeClipboardItem {
		items: Record<string, Blob>;
		constructor(items: Record<string, Blob>) { this.items = items; }
	}
	setGlobal('ClipboardItem', FakeClipboardItem);
	Object.defineProperty(window.navigator, 'clipboard', {
		configurable: true,
		value: {
			writeText: async (text: string) => { getClipboardWrites().push(text); },
			write: async (items: FakeClipboardItem[]) => {
				for (const item of items) copiedItems.push(item.items);
			},
		},
	});
	const pngBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
	setGlobal('fetch', async () => ({ ok: true, status: 200, blob: async () => pngBlob }));

	openLightbox('/plugins/agy-link/media?path=%2Ftmp%2Fchart.png', 'Chart', '/tmp/chart.png');
	const copyImgBtn = document.querySelector('.agy-lightbox-btn[data-agy-action="copy-image"]') as HTMLButtonElement;
	assert.ok(copyImgBtn, 'copy-image button mounted');
	await act(async () => { copyImgBtn.click(); await wait(5); });
	assert.equal(copiedItems.length, 1);
	assert.equal(copiedItems[0]?.['image/png'], pngBlob);
	assert.ok(copyImgBtn.textContent?.includes('Copied'));
	assert.ok((document.querySelector('.agy-toast')?.textContent ?? '').includes('Image copied'));

	// Cmd+C / Ctrl+C triggers the same copy path when no text is selected.
	await act(async () => {
		window.dispatchEvent(new (window as any).KeyboardEvent('keydown', { key: 'c', metaKey: true, cancelable: true }));
		await wait(5);
	});
	assert.equal(copiedItems.length, 2);

	// Video lightbox omits the Copy image button.
	openLightbox('/plugins/agy-link/media?path=%2Ftmp%2Fclip.mp4', 'Clip', '/tmp/clip.mp4');
	assert.equal(document.querySelector('.agy-lightbox-btn[data-agy-action="copy-image"]'), null);
});

test('lightbox: Copy image converts non-PNG blobs via canvas and handles errors gracefully', async () => {
	const copiedItems: Array<Record<string, Blob>> = [];
	class FakeClipboardItem {
		items: Record<string, Blob>;
		constructor(items: Record<string, Blob>) { this.items = items; }
	}
	setGlobal('ClipboardItem', FakeClipboardItem);
	Object.defineProperty(window.navigator, 'clipboard', {
		configurable: true,
		value: {
			writeText: async (text: string) => { getClipboardWrites().push(text); },
			write: async (items: FakeClipboardItem[]) => {
				for (const item of items) copiedItems.push(item.items);
			},
		},
	});
	const convertedPng = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
	const origCreateElement = document.createElement.bind(document);
	let drewImage = false;
	document.createElement = ((tag: string) => {
		const el = origCreateElement(tag);
		if (tag.toLowerCase() === 'canvas') {
			(el as any).getContext = () => ({ drawImage: () => { drewImage = true; } });
			(el as any).toBlob = (cb: (b: Blob | null) => void) => cb(convertedPng);
		}
		return el;
	}) as typeof document.createElement;
	setGlobal('createImageBitmap', async () => ({ width: 32, height: 16, close: () => {} }));
	const webpBlob = new Blob([new Uint8Array([82, 73, 70, 70])], { type: 'image/webp' });
	setGlobal('fetch', async () => ({ ok: true, status: 200, blob: async () => webpBlob }));

	openLightbox('/plugins/agy-link/media?path=%2Ftmp%2Fshot.webp', 'Shot', '/tmp/shot.webp');
	const copyImgBtn = document.querySelector('.agy-lightbox-btn[data-agy-action="copy-image"]') as HTMLButtonElement;
	await act(async () => { copyImgBtn.click(); await wait(5); });
	assert.equal(drewImage, true, 'non-PNG blob rasterized onto canvas');
	assert.equal(copiedItems.length, 1);
	assert.equal(copiedItems[0]?.['image/png'], convertedPng);

	// Failed HTTP fetch surfaces an error toast instead of throwing.
	setGlobal('fetch', async () => ({ ok: false, status: 404 }));
	await act(async () => { copyImgBtn.click(); await wait(5); });
	assert.ok((document.querySelector('.agy-toast')?.textContent ?? '').includes('HTTP 404'));
});

// ---------------------------------------------------------------------------
// 2. images/scanner
// ---------------------------------------------------------------------------

test('image scanner: rewrites markdown image spans into image cards (idempotent)', () => {
	const container = markdownWithImageSpan('![pic](/home/user/pic.png)', 'pic');
	scanAndEnhanceImages();
	const card = container.querySelector('.agy-image-card') as HTMLElement;
	assert.ok(card, 'image card injected');
	const img = card.querySelector('.agy-image-thumb') as HTMLImageElement;
	assert.ok(img.src.includes('/plugins/agy-link/media?path='));
	assert.equal(img.alt, 'pic');
	assert.equal((card.querySelector('.agy-image-caption') as HTMLElement).textContent, 'pic');
	assert.equal((container.querySelector('.imageAlt_abc') as HTMLElement).style.display, 'none');

	scanAndEnhanceImages();
	assert.equal(container.querySelectorAll('.agy-image-card').length, 1, 'idempotent');
});

test('image scanner: rewrites legacy 127.0.0.1 media srcs to the current origin', () => {
	const img = document.createElement('img');
	img.setAttribute('src', 'http://127.0.0.1:9/plugins/agy-link/media?path=%2Fx.png');
	document.body.appendChild(img);
	scanAndEnhanceImages();
	assert.ok((img.getAttribute('src') ?? '').startsWith('http://example.com/plugins/agy-link/media'));
});

test('image scanner: enhances file:// image links with native icon, sidebar open, lightbox fallback, and contextmenu', async () => {
	const opened: Array<{ url: string; options?: any }> = [];
	const menuCalls: Array<{ target: any; point: any }> = [];
	const PREVIEW = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview';
	const makeCtx = () => ({
		sidebarRight: {
			mounted: { getSnapshot: () => 'sess-img-1' },
			openResource: (url: string, options?: any) => { opened.push({ url, options }); },
		},
		sessions: {
			list: { getSnapshot: () => ({ byId: { 'sess-img-1': { cwd: '/home/user' } } }) },
		},
		sidebarRightTabs: {
			entries: () => [{ id: PREVIEW }],
			get: (kind: string) => (kind === 'text' ? { id: PREVIEW } : undefined),
		},
		contextMenus: {
			open: (target: any, point: any) => { menuCalls.push({ target, point }); },
		},
	});

	const imgLink = document.createElement('a');
	imgLink.setAttribute('href', 'file:///home/user/pic.png');
	const globeSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	globeSvg.setAttribute('class', 'GRA1Wq_linkIcon');
	imgLink.appendChild(globeSvg);
	imgLink.appendChild(document.createTextNode('pic.png'));
	document.body.appendChild(imgLink);

	const txtLink = document.createElement('a');
	txtLink.setAttribute('href', 'file:///home/user/notes.txt');
	txtLink.textContent = 'notes';
	document.body.appendChild(txtLink);

	setClientContext(makeCtx());
	scanAndEnhanceImages();
	assert.equal(imgLink.dataset.agyLinkEnhanced, 'true');
	assert.equal(imgLink.querySelector('.agy-image-link-icon'), null, 'no redundant preview pill injected');
	assert.equal(imgLink.dataset.agyNativeIcon, 'true', 'globe icon replaced with native image glyph');
	assert.equal(globeSvg.querySelectorAll('path').length, 3, 'DSH PhotoGlyph has 3 paths');
	assert.equal(imgLink.onclick, null, 'native link onclick is NOT hijacked');
	assert.equal(txtLink.dataset.agyFileEnhanced, 'true', 'marked as file enhanced');
	assert.equal(txtLink.textContent, 'notes', 'link text is left untouched');

	// Left-click opens in DSH right sidebar (no lightbox modal opened)
	imgLink.click();
	assert.equal(opened.length, 1);
	assert.equal(opened[0]?.url, 'dsh-resource://file/session/sess-img-1//home/user/pic.png');
	assert.equal(document.querySelector('.agy-lightbox-backdrop'), null);

	// Right-click delegates to native contextMenus.open with kind: 'file'
	const cm = new (window as any).MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 34 });
	imgLink.dispatchEvent(cm);
	assert.equal(cm.defaultPrevented, true);
	assert.equal(menuCalls.length, 1);
	assert.equal(menuCalls[0]?.target?.kind, 'file');
	assert.equal(menuCalls[0]?.target?.value?.path, '/home/user/pic.png');

	// .agy-image-card click opens in right sidebar when available
	const container = markdownWithImageSpan('![cardpic](/home/user/card.png)', 'cardpic');
	scanAndEnhanceImages();
	const thumbWrap = container.querySelector('.agy-image-thumb-wrap') as HTMLElement;
	assert.ok(thumbWrap);
	thumbWrap.click();
	assert.equal(opened.length, 2);
	assert.equal(opened[1]?.url, 'dsh-resource://file/session/sess-img-1//home/user/card.png');
	assert.equal(document.querySelector('.agy-lightbox-backdrop'), null);

	// Without sidebar context, clicking image falls back to lightbox
	setClientContext(null);
	imgLink.click();
	assert.ok(document.querySelector('.agy-lightbox-backdrop'), 'falls back to lightbox when no sidebar exists');
	await act(() => { window.dispatchEvent(new (window as any).KeyboardEvent('keydown', { key: 'Escape' })); });
	await wait(230);

	scanAndEnhanceImages();
	assert.equal(imgLink.querySelectorAll('.agy-image-link-icon').length, 0, 'idempotent: still no pill');
});

test('image scanner: marks web links as scanned without enhancing and skips re-scanning', () => {
	const webLink = document.createElement('a');
	webLink.setAttribute('href', 'https://github.com/amlyczz/dsh-agy-link');
	webLink.textContent = 'GitHub Repo';
	document.body.appendChild(webLink);

	scanAndEnhanceImages();
	assert.equal(webLink.dataset.agyLinkScanned, 'true', 'web link marked as scanned');
	assert.equal(webLink.dataset.agyLinkEnhanced, undefined, 'not marked as image');
	assert.equal(webLink.dataset.agyVideoEnhanced, undefined, 'not marked as video');
	assert.equal(webLink.dataset.agyFileEnhanced, undefined, 'not marked as file');
	assert.equal(webLink.querySelectorAll('.agy-image-link-icon').length, 0);

	const unscanned = document.querySelectorAll(
		'a[href]:not([data-agy-link-scanned]):not([data-agy-link-enhanced]):not([data-agy-video-enhanced]):not([data-agy-file-enhanced])',
	);
	assert.equal(unscanned.length, 0, 'no unscanned links remain');

	document.body.removeChild(webLink);
});

test('image scanner: marks non-matching alt spans as scanned to avoid redundant markdown passes', () => {
	const container = document.createElement('div');
	container.className = '_markdown_abc';
	(container as unknown as Record<string, unknown>).__reactProps$test = { text: '![web pic](https://example.com/pic.png)' };
	const span = document.createElement('span');
	span.className = 'imageAlt_web';
	span.textContent = 'web pic';
	container.appendChild(span);
	document.body.appendChild(container);

	scanAndEnhanceImages();
	assert.equal(span.dataset.agyAltScanned, 'true', 'non-local alt span marked as scanned');
	assert.equal(span.dataset.agyEnhanced, undefined, 'not enhanced as local image card');
	assert.equal(container.querySelector('.agy-image-card'), null, 'no card created');

	const unenhanced = document.querySelectorAll(
		'span[class*="imageAlt"]:not([data-agy-alt-scanned]):not([data-agy-enhanced]), span[class*="_imageAlt_"]:not([data-agy-alt-scanned]):not([data-agy-enhanced])',
	);
	assert.equal(unenhanced.length, 0, 'zero unenhanced spans remain');

	document.body.removeChild(container);
});

test('image scanner: a markdown text change re-evaluates previously scanned alt spans (streaming)', () => {
	// PR #110 stamps non-matching alt spans as "scanned" to skip them on later
	// passes. Streaming markdown grows while tokens arrive: if the first pass
	// only had a web image and the local image link appears one chunk later,
	// the span must NOT stay skipped forever.
	const container = markdownWithImageSpan('![pic](https://example.com/pic.png)', 'pic');
	scanAndEnhanceImages();
	assert.equal(container.querySelector('.agy-image-card'), null, 'no card for a web image');
	const span = container.querySelector<HTMLElement>('span[class*="imageAlt"]');
	assert.equal(span?.dataset.agyAltScanned, 'true');

	(container as unknown as Record<string, unknown>).__reactProps$test = { text: '![pic](/home/user/pic.png)' };
	scanAndEnhanceImages();
	assert.ok(container.querySelector('.agy-image-card'), 'the local image card must appear once markdown text changes');
	document.body.removeChild(container);
});

test('image scanner: image load error restores the alt span', () => {
	const container = markdownWithImageSpan('![pic](/home/user/pic.png)', 'pic');
	scanAndEnhanceImages();
	const img = container.querySelector('.agy-image-thumb') as HTMLImageElement;
	awaitImageError(img);
	const card = container.querySelector('.agy-image-card') as HTMLElement;
	const span = container.querySelector('.imageAlt_abc') as HTMLElement;
	assert.equal(card.style.display, 'none');
	assert.equal(span.style.display, '');
});

function awaitImageError(img: HTMLImageElement): void {
	(img as unknown as { onerror: (() => void) | null }).onerror?.();
}

test('image scanner: is gated while scrolling or while an overlay owns the screen', () => {
	markdownWithImageSpan('![pic](/home/user/pic.png)', 'pic');
	setScrollActiveForTest(true);
	scanAndEnhanceImages();
	assert.equal(document.querySelector('.agy-image-card'), null, 'skipped while scrolling');
	setScrollActiveForTest(false);
	setOverlaySuspended(true);
	scanAndEnhanceImages();
	assert.equal(document.querySelector('.agy-image-card'), null, 'skipped while overlay open');
	setOverlaySuspended(false);
	scanAndEnhanceImages();
	assert.ok(document.querySelector('.agy-image-card'), 'runs once unlocked');
});

test('image scanner: install wires the observer and disposes cleanly (idempotent install)', async () => {
	Object.defineProperty(document, 'readyState', { configurable: true, value: 'complete' });
	markdownWithImageSpan('![pic](/home/user/pic.png)', 'pic');
	const dispose1 = installImageEnhancer();
	assert.equal(typeof dispose1, 'function');
	// A second install must replace, not stack.
	const dispose2 = installImageEnhancer();
	dispose1();
	// Mutations schedule a scan after the 100ms debounce.
	const container = document.createElement('div');
	container.className = '_markdown_abc';
	(container as unknown as Record<string, unknown>).__reactProps$late = { text: '![late](/home/user/late.png)' };
	const span = document.createElement('span');
	span.className = 'imageAlt_late';
	span.textContent = 'late';
	container.appendChild(span);
	document.body.appendChild(container);
	await wait(140);
	assert.ok(document.querySelector('.agy-image-card'), 'observer scan ran');
	dispose2();
});

test('image scanner: install early-returns without a window/document', () => {
	delete (globalThis as unknown as Record<string, unknown>).window;
	delete (globalThis as unknown as Record<string, unknown>).document;
	const dispose = installImageEnhancer();
	assert.equal(typeof dispose, 'function');
	dispose();
});

