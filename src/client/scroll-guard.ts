// Global scroll activity coordinator (dsh-agy-link).
//
// Dynamic measurement virtual lists (TanStack Virtualizer in DSH) continuously
// mount and unmount DOM nodes at high frequency during scroll gestures. If any
// client scanner mutates the DOM, injects nodes, or simulates clicks while
// scrolling is in progress, the virtualizer's item height measurements change
// mid-motion, triggering anchor compensation (scrollTop rewrite) and causing
// violent screen flickering / jumping.
//
// This coordinator provides a single source of truth for active scrolling:
// observers and scanners suppress layout-altering operations while scrolling
// is active and settle cleanly once scrolling stops (150ms quiet).

let isScrolling = false;
let scrollTimer: ReturnType<typeof setTimeout> | null = null;
let listenerAttached = false;
const settleListeners = new Set<() => void>();
/**
 * Listeners that must hear "the gesture ended" even while an overlay owns the
 * screen. Scanners must NOT run then (they would mutate the conversation behind
 * the overlay), but in-overlay work - e.g. delivering a status snapshot the poll
 * deferred during the scroll - is exactly what should resume.
 */
const idleListeners = new Set<() => void>();

// An overlay (the Antigravity console) can own the screen without the page
// scrolling. While it is open we must ALSO stop the overlay scanners from
// mutating the conversation behind it: every injected node changes layout, and
// with a full-screen compositing layer on top that turns into visible flashing.
// This flag is the single source of truth for "an overlay owns the screen".
let overlaySuspended = false;
let overlaySuspendRefs = 0;
let scrollClassApplied = false;

/**
 * Publish "a scroll gesture is active" to CSS while an overlay/console is open.
 *
 * Decorative animation (the quota shimmer, progress transitions) keeps the
 * compositor repainting its subtree every frame; under a moving scroller with a
 * rounded, shadowed panel that is the observable "scrolling the console flashes"
 * symptom. Toggling on <html> ONLY when a console/overlay is actually mounted
 * avoids pointless root class mutations (and style invalidation) while
 * scrolling the conversation timeline.
 */
function syncScrollClass(active: boolean): void {
	if (typeof document === 'undefined' || !document.documentElement) return;
	try {
		document.documentElement.classList.toggle('agy-scrolling', active);
		scrollClassApplied = active;
	} catch {
		/* a host without classList must not break scrolling */
	}
}

function onScrollActivity(): void {
	if (!isScrolling) {
		isScrolling = true;
		if ((overlaySuspended || overlaySuspendRefs > 0) && !scrollClassApplied) {
			syncScrollClass(true);
		}
	}
	if (scrollTimer !== null) clearTimeout(scrollTimer);
	scrollTimer = setTimeout(() => {
		isScrolling = false;
		scrollTimer = null;
		if (scrollClassApplied) syncScrollClass(false);
		for (const fn of idleListeners) {
			try { fn(); } catch { /* ignore listener errors */ }
		}
		if (overlaySuspended || overlaySuspendRefs > 0) return;
		for (const fn of settleListeners) {
			try { fn(); } catch { /* ignore listener errors */ }
		}
	}, 150);
}

export function isScrollActive(): boolean {
	return isScrolling;
}

/**
 * Suspend every overlay scanner while a modal/overlay owns the screen.
 *
 * Opening the Antigravity console must freeze the conversation behind it: any
 * DOM the scanners inject while the panel composites on top becomes visible
 * flashing, and the modal's own periodic re-renders keep waking the global
 * observers. On resume we fire the settle listeners once so scanners catch up
 * on anything that changed while they were held back.
 */
export function setOverlaySuspended(active: boolean): void {
	if (overlaySuspended === active) return;
	overlaySuspended = active;
	if (!active && overlaySuspendRefs === 0) {
		if (scrollClassApplied) syncScrollClass(false);
		for (const fn of settleListeners) {
			try { fn(); } catch { /* ignore listener errors */ }
		}
	}
}

/** Ref-counted suspend for mounted Settings views (e.g. DSH native Settings dialog). */
export function acquireOverlaySuspend(): () => void {
	overlaySuspendRefs += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		overlaySuspendRefs = Math.max(0, overlaySuspendRefs - 1);
		if (!overlaySuspended && overlaySuspendRefs === 0) {
			if (scrollClassApplied) syncScrollClass(false);
			for (const fn of settleListeners) {
				try { fn(); } catch { /* ignore listener errors */ }
			}
		}
	};
}

export function isOverlaySuspended(): boolean {
	return overlaySuspended || overlaySuspendRefs > 0;
}

/**
 * The one predicate every overlay scanner should gate on: may I mutate the DOM
 * right now? False during an active scroll gesture AND while an overlay owns
 * the screen. Scanners must not act while this is true.
 */
export function isInteractionLocked(): boolean {
	return isScrolling || overlaySuspended || overlaySuspendRefs > 0;
}

/** Set scroll active state explicitly (useful for testing or programmatic scrolls). */
export function setScrollActiveForTest(active: boolean): void {
	isScrolling = active;
	syncScrollClass(active);
}

/** Register a callback to run once scrolling has settled. Returns an unregister function. */
export function onScrollSettle(fn: () => void): () => void {
	ensureScrollListener();
	settleListeners.add(fn);
	return () => {
		settleListeners.delete(fn);
	};
}

/**
 * Register a callback for "the scroll gesture has ended", fired regardless of
 * whether an overlay is open. Use this for work that belongs to the OVERLAY
 * itself; use `onScrollSettle` for conversation-DOM scanners.
 */
/** Run the end-of-gesture callbacks (test seam for the 150ms settle timer). */
export function settleScrollForTest(): void {
	syncScrollClass(false);
	for (const fn of idleListeners) {
		try { fn(); } catch { /* ignore listener errors */ }
	}
	if (overlaySuspended || overlaySuspendRefs > 0) return;
	for (const fn of settleListeners) {
		try { fn(); } catch { /* ignore listener errors */ }
	}
}

export function onScrollIdle(fn: () => void): () => void {
	ensureScrollListener();
	idleListeners.add(fn);
	return () => {
		idleListeners.delete(fn);
	};
}

export function ensureScrollListener(): void {
	if (typeof window === 'undefined' || typeof window.addEventListener !== 'function' || listenerAttached) return;
	listenerAttached = true;
	window.addEventListener('scroll', onScrollActivity, { passive: true, capture: true });
	window.addEventListener('wheel', onScrollActivity, { passive: true, capture: true });
	window.addEventListener('touchmove', onScrollActivity, { passive: true, capture: true });
}

export function disposeScrollListener(): void {
	if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function' || !listenerAttached) return;
	window.removeEventListener('scroll', onScrollActivity, true);
	window.removeEventListener('wheel', onScrollActivity, true);
	window.removeEventListener('touchmove', onScrollActivity, true);
	listenerAttached = false;
	if (scrollTimer !== null) {
		clearTimeout(scrollTimer);
		scrollTimer = null;
	}
	settleListeners.clear();
	idleListeners.clear();
	isScrolling = false;
	syncScrollClass(false);
	overlaySuspended = false;
	overlaySuspendRefs = 0;
}
