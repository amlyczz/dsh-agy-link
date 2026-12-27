// Shared body-level MutationObserver for conversation DOM scanners.
//
// Instead of attaching 6 independent subtree observers on document.body (every
// TanStack Virtualizer scroll frame waking 6 closures and scanning records), one
// observer gates on isInteractionLocked() first, batches mutation bursts into a
// single requestAnimationFrame pass (falling back to queueMicrotask when rAF is
// unavailable), collapses hidden-tab or >256-record bursts into an O(1)
// needsFullRescan flag (no detached DOM retention), and filters characterData /
// href attribute records per subscriber.
import { isInteractionLocked, onScrollSettle } from './scroll-guard.ts';

type MutationHandler = (mutations: readonly MutationRecord[]) => void;

export interface ObserveBodyOptions {
	deferWhileLoading?: boolean;
	/** Only deliver `childList` records with non-empty `addedNodes` (plus `attributes` if `observeHref`). */
	childListOnly?: boolean;
	/** Also deliver `attributes` records for `href` changes. */
	observeHref?: boolean;
	/** Optional full-rescan callback invoked when hidden-tab / >256 overflow coalesces records. */
	onFullRescan?: () => void;
}

interface HandlerEntry {
	fn: MutationHandler;
	childListOnly: boolean;
	observeHref: boolean;
	onFullRescan: (() => void) | null;
}

const MAX_PENDING_RECORDS = 256;

const handlers = new Set<HandlerEntry>();
const pendingReady = new Set<() => void>();
let sharedObserver: MutationObserver | null = null;
let observedBody: Element | null = null;
let readyBound = false;
let visibilityBound = false;
let unbindSettle: (() => void) | null = null;
let pendingRecords: MutationRecord[] = [];
let needsFullRescan = false;
let flushScheduled = false;
let flushRafId: number | null = null;

function isDocHidden(): boolean {
	return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function flushPendingMutations(): void {
	flushScheduled = false;
	flushRafId = null;
	if (isDocHidden()) {
		if (pendingRecords.length > 0) {
			pendingRecords = [];
			needsFullRescan = true;
		}
		return;
	}
	const fullRescan = needsFullRescan;
	const batch = pendingRecords;
	needsFullRescan = false;
	pendingRecords = [];
	if (!fullRescan && batch.length === 0) return;
	if (handlers.size === 0) return;
	if (isInteractionLocked()) {
		needsFullRescan = true;
		return;
	}

	if (fullRescan) {
		for (const entry of [...handlers]) {
			if (!handlers.has(entry)) continue;
			try {
				if (entry.onFullRescan !== null) entry.onFullRescan();
				else entry.fn([]);
			} catch {
				// isolate individual scanner failures
			}
		}
		return;
	}

	for (const entry of [...handlers]) {
		let records: readonly MutationRecord[] = batch;
		if (entry.childListOnly || !entry.observeHref) {
			const filtered = batch.filter((m) => {
				if (m.type === 'attributes') return entry.observeHref && m.attributeName === 'href';
				if (entry.childListOnly) return m.type === 'childList' && m.addedNodes && m.addedNodes.length > 0;
				return true;
			});
			if (filtered.length === 0) continue;
			records = filtered;
		}
		try {
			entry.fn(records);
		} catch {
			// isolate individual scanner failures
		}
	}
}

function scheduleFlush(): void {
	if (flushScheduled || isDocHidden()) return;
	flushScheduled = true;
	if (typeof requestAnimationFrame === 'function') {
		flushRafId = requestAnimationFrame(() => {
			flushPendingMutations();
		});
	} else if (typeof queueMicrotask === 'function') {
		queueMicrotask(() => {
			flushPendingMutations();
		});
	} else {
		Promise.resolve().then(() => {
			flushPendingMutations();
		});
	}
}

function cancelScheduledFlush(): void {
	if (flushRafId !== null && typeof cancelAnimationFrame === 'function') {
		cancelAnimationFrame(flushRafId);
	}
	flushRafId = null;
	flushScheduled = false;
	pendingRecords = [];
	needsFullRescan = false;
}

function onVisibilityChange(): void {
	if (!isDocHidden() && (needsFullRescan || pendingRecords.length > 0)) {
		scheduleFlush();
	}
}

function bindVisibility(): void {
	if (visibilityBound || typeof document === 'undefined') return;
	visibilityBound = true;
	document.addEventListener?.('visibilitychange', onVisibilityChange);
}

function unbindVisibility(): void {
	if (!visibilityBound || typeof document === 'undefined') return;
	visibilityBound = false;
	document.removeEventListener?.('visibilitychange', onVisibilityChange);
}

function attachObserver(): void {
	if (handlers.size === 0) return;
	if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.body) return;
	if (sharedObserver !== null && observedBody === document.body) return;
	if (sharedObserver !== null) {
		sharedObserver.disconnect();
		sharedObserver = null;
		observedBody = null;
	}
	const observer = new MutationObserver((mutations) => {
		if (isInteractionLocked()) {
			pendingRecords = [];
			needsFullRescan = true;
			return;
		}
		// Hidden tab or burst overflow: drop record references immediately (O(1) memory).
		if (isDocHidden() || needsFullRescan || pendingRecords.length + mutations.length > MAX_PENDING_RECORDS) {
			pendingRecords = [];
			needsFullRescan = true;
			scheduleFlush();
			return;
		}
		for (let i = 0; i < mutations.length; i++) {
			const m = mutations[i];
			if (m) pendingRecords.push(m);
		}
		scheduleFlush();
	});
	try {
		observer.observe(document.body, {
			childList: true,
			subtree: true,
			characterData: true,
			attributes: true,
			attributeFilter: ['href'],
		});
		sharedObserver = observer;
		observedBody = document.body;
		unbindSettle ??= onScrollSettle(() => {
			if (needsFullRescan && !isInteractionLocked()) scheduleFlush();
		});
		bindVisibility();
	} catch (err) {
		void err;
	}
}

function unbindReady(): void {
	if (!readyBound) return;
	readyBound = false;
	if (typeof document !== 'undefined') {
		document.removeEventListener?.('DOMContentLoaded', flushReady);
	}
	if (typeof window !== 'undefined') {
		window.removeEventListener?.('DOMContentLoaded', flushReady);
	}
}

function flushReady(): void {
	unbindReady();
	attachObserver();
	for (const fn of [...pendingReady]) {
		pendingReady.delete(fn);
		if (handlers.size === 0) continue;
		try {
			fn();
		} catch {
			// isolate individual ready hook failures
		}
	}
}

function bindReady(): void {
	if (readyBound) return;
	readyBound = true;
	if (typeof document !== 'undefined') {
		document.addEventListener?.('DOMContentLoaded', flushReady, { once: true });
	}
	if (typeof window !== 'undefined') {
		window.addEventListener?.('DOMContentLoaded', flushReady, { once: true });
	}
}

/** Subscribe to shared document.body mutations with rAF batching and O(1) overflow coalescing. */
export function observeBodyMutations(
	handler: MutationHandler,
	onReady?: () => void,
	opts?: ObserveBodyOptions,
): () => void {
	if (typeof document === 'undefined') return () => {};
	const entry: HandlerEntry = {
		fn: handler,
		childListOnly: opts?.childListOnly === true,
		observeHref: opts?.observeHref === true,
		onFullRescan: opts?.onFullRescan ?? onReady ?? null,
	};
	handlers.add(entry);
	let readyHook: (() => void) | null = onReady ?? null;
	let disposed = false;
	const deferWhileLoading = opts?.deferWhileLoading !== false;

	if (!document.body || (deferWhileLoading && document.readyState === 'loading')) {
		if (readyHook !== null) pendingReady.add(readyHook);
		bindReady();
	} else {
		attachObserver();
		if (readyHook !== null) {
			const run = readyHook;
			readyHook = null;
			run();
		}
	}

	return () => {
		if (disposed) return;
		disposed = true;
		handlers.delete(entry);
		if (readyHook !== null) {
			pendingReady.delete(readyHook);
			readyHook = null;
		}
		if (handlers.size === 0) {
			unbindReady();
			unbindVisibility();
			unbindSettle?.();
			unbindSettle = null;
			cancelScheduledFlush();
			if (sharedObserver !== null) {
				sharedObserver.disconnect();
				sharedObserver = null;
				observedBody = null;
			}
		}
	};
}

/** Test seam: number of active document.body MutationObservers (0 or 1). */
export function activeBodyObserverCountForTest(): number {
	return sharedObserver === null ? 0 : 1;
}

/** Test seam: inspect pending record buffer length and full-rescan flag. */
export function observerBufferStateForTest(): { pendingCount: number; needsFullRescan: boolean } {
	return { pendingCount: pendingRecords.length, needsFullRescan };
}
