// Shared body-level MutationObserver for conversation DOM scanners.
//
// Instead of attaching 6 independent subtree observers on document.body (every
// TanStack Virtualizer scroll frame waking 6 closures and scanning records), one
// observer gates on isInteractionLocked() first and fans mutations out only
// while the timeline is idle and unobstructed.
import { isInteractionLocked } from './scroll-guard.ts';

type MutationHandler = (mutations: readonly MutationRecord[]) => void;

const handlers = new Set<MutationHandler>();
const pendingReady = new Set<() => void>();
let sharedObserver: MutationObserver | null = null;
let observedBody: Element | null = null;
let readyBound = false;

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
		if (isInteractionLocked()) return;
		for (const fn of [...handlers]) {
			try {
				fn(mutations);
			} catch {
				// isolate individual scanner failures
			}
		}
	});
	try {
		observer.observe(document.body, { childList: true, subtree: true, characterData: true });
		sharedObserver = observer;
		observedBody = document.body;
	} catch {
		// host without observable body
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
	// Listen on both document and window so real browsers and jsdom tests that
	// dispatch DOMContentLoaded on either target both flush once cleanly.
	if (typeof document !== 'undefined') {
		document.addEventListener?.('DOMContentLoaded', flushReady, { once: true });
	}
	if (typeof window !== 'undefined') {
		window.addEventListener?.('DOMContentLoaded', flushReady, { once: true });
	}
}

/** Subscribe to shared document.body childList+subtree+characterData mutations. */
export function observeBodyMutations(
	handler: MutationHandler,
	onReady?: () => void,
	opts?: { deferWhileLoading?: boolean },
): () => void {
	if (typeof document === 'undefined') return () => {};
	handlers.add(handler);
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
		handlers.delete(handler);
		if (readyHook !== null) {
			pendingReady.delete(readyHook);
			readyHook = null;
		}
		if (handlers.size === 0) {
			unbindReady();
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
