// DOM helpers for elastic FLIP card reordering, crisp floating drag preview,
// and scroll-friendly pointer hit-testing. Separated from card-drag.ts so both
// files stay compact and well under function/module size budgets.

export const FLIP_MS = 500;
export const FLIP_EASING = 'cubic-bezier(0.22, 1.28, 0.36, 1)';
export const DROP_SETTLE_MS = 460;
export const DROP_SETTLE_EASING = 'cubic-bezier(0.22, 1.22, 0.36, 1)';
export const DRAG_FADE_MS = 260;
export const SWAP_COOLDOWN_MS = 220;
export const DRAG_THRESHOLD_PX = 5;
export const AUTO_SCROLL_EDGE_PX = 60;
export const AUTO_SCROLL_MAX_PX = 14;

export interface RectSnapshot {
	rects: Map<string, DOMRect>;
	scrollTop: number;
	scrollLeft: number;
}

export interface FloatingGhost {
	wrap: HTMLElement;
	card: HTMLElement;
	startLeft: number;
	startTop: number;
	move: (dx: number, dy: number) => void;
	settleTo: (targetEl: HTMLElement | null, onDone: () => void) => void;
	remove: () => void;
}

export function isInteractiveDragTarget(target: unknown): boolean {
	const el = target as { closest?: (sel: string) => unknown } | null;
	return Boolean(el?.closest?.('input, textarea, select, button, a, [contenteditable="true"]'));
}

export function isCardDragHandle(target: unknown, wrapper: unknown): boolean {
	if (isInteractiveDragTarget(target)) return false;
	if (target === wrapper) return true;
	const el = target as { closest?: (sel: string) => unknown; classList?: { contains?: (cls: string) => boolean } } | null;
	if (!el) return false;
	if (el.closest?.('.agy-card-header')) return true;
	return Boolean(el.classList?.contains?.('agy-card-hover'));
}

export function findScrollParent(el: Element | null | undefined): Element | null {
	let cur = el?.parentElement ?? null;
	while (cur) {
		const style = typeof window !== 'undefined' && window.getComputedStyle ? window.getComputedStyle(cur) : null;
		const oy = style?.overflowY ?? '';
		if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && cur.scrollHeight > cur.clientHeight + 2) {
			return cur;
		}
		cur = cur.parentElement;
	}
	return typeof document !== 'undefined' ? (document.scrollingElement ?? document.documentElement) : null;
}

function readScroll(scrollEl: Element | null): { top: number; left: number } {
	if (!scrollEl) return { top: 0, left: 0 };
	return { top: scrollEl.scrollTop || 0, left: scrollEl.scrollLeft || 0 };
}

export function snapshotGridRects(
	container: ParentNode | null | undefined,
	scrollEl: Element | null,
): RectSnapshot {
	const rects = new Map<string, DOMRect>();
	const scroll = readScroll(scrollEl);
	if (!container?.querySelectorAll) return { rects, scrollTop: scroll.top, scrollLeft: scroll.left };
	for (const el of Array.from(container.querySelectorAll('.agy-drag-item[data-credential-token]'))) {
		const token = el.getAttribute('data-credential-token');
		if (!token) continue;
		rects.set(token, el.getBoundingClientRect());
	}
	return { rects, scrollTop: scroll.top, scrollLeft: scroll.left };
}

export function playFlipFromSnapshot(
	container: ParentNode | null | undefined,
	snapshot: RectSnapshot | null,
	scrollEl: Element | null,
): void {
	if (!container?.querySelectorAll || !snapshot || snapshot.rects.size === 0) return;
	const items = Array.from(container.querySelectorAll('.agy-drag-item[data-credential-token]')) as HTMLElement[];
	// Reset inline transform first so getBoundingClientRect reads exact resting
	// layout slots even when interrupting an in-flight glide.
	for (const el of items) {
		el.style.transition = 'none';
		el.style.transform = '';
	}
	const scroll = readScroll(scrollEl);
	const dScrollX = scroll.left - snapshot.scrollLeft;
	const dScrollY = scroll.top - snapshot.scrollTop;
	const moved: HTMLElement[] = [];
	for (const el of items) {
		const token = el.getAttribute('data-credential-token');
		if (!token) continue;
		const prev = snapshot.rects.get(token);
		if (!prev) continue;
		const cur = el.getBoundingClientRect();
		const dx = (prev.left - dScrollX) - cur.left;
		const dy = (prev.top - dScrollY) - cur.top;
		if (Math.abs(dx) < 0.75 && Math.abs(dy) < 0.75) continue;
		el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
		moved.push(el);
	}
	if (moved.length === 0) {
		for (const el of items) el.style.transition = '';
		return;
	}
	// Force single reflow so the inverse offset commits before springing home.
	void moved[0]!.offsetWidth;
	const transition = `opacity ${DRAG_FADE_MS}ms ease, transform ${FLIP_MS}ms ${FLIP_EASING}`;
	for (const el of moved) {
		el.style.transition = transition;
		el.style.transform = '';
		const clearStyle = (ev: Event) => {
			if ((ev as TransitionEvent).propertyName !== 'transform') return;
			el.style.transition = '';
			el.removeEventListener('transitionend', clearStyle);
		};
		el.addEventListener('transitionend', clearStyle);
		window.setTimeout(() => {
			el.removeEventListener('transitionend', clearStyle);
			if (el.style.transition === transition) el.style.transition = '';
		}, FLIP_MS + 100);
	}
	for (const el of items) {
		if (!moved.includes(el)) el.style.transition = '';
	}
}

export function hitTestCardToken(
	container: ParentNode | null | undefined,
	dragToken: string,
	clientX: number,
	clientY: number,
	eventTarget?: unknown,
): string | null {
	if (!container?.querySelectorAll) return null;
	const items = Array.from(container.querySelectorAll('.agy-drag-item[data-credential-token]')) as HTMLElement[];
	let sawSizedRect = false;
	for (const el of items) {
		const token = el.getAttribute('data-credential-token');
		if (!token || token === dragToken) continue;
		const r = el.getBoundingClientRect();
		if (r.width > 0 || r.height > 0) sawSizedRect = true;
		if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
			return token;
		}
	}
	if (!sawSizedRect && eventTarget) {
		const closest = (eventTarget as { closest?: (sel: string) => Element | null }).closest?.('.agy-drag-item[data-credential-token]');
		const tok = closest?.getAttribute('data-credential-token');
		if (tok && tok !== dragToken) return tok;
	}
	return null;
}

export function stepAutoScroll(scrollEl: Element | null, clientY: number): boolean {
	if (!scrollEl || typeof window === 'undefined') return false;
	const isRoot = scrollEl === document.documentElement || scrollEl === document.scrollingElement || scrollEl === document.body;
	const top = isRoot ? 0 : scrollEl.getBoundingClientRect().top;
	const bottom = isRoot ? window.innerHeight : scrollEl.getBoundingClientRect().bottom;
	let delta = 0;
	if (clientY < top + AUTO_SCROLL_EDGE_PX) {
		const ratio = Math.min(1, Math.max(0, (top + AUTO_SCROLL_EDGE_PX - clientY) / AUTO_SCROLL_EDGE_PX));
		delta = -Math.round(AUTO_SCROLL_MAX_PX * ratio * ratio);
	} else if (clientY > bottom - AUTO_SCROLL_EDGE_PX) {
		const ratio = Math.min(1, Math.max(0, (clientY - (bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX));
		delta = Math.round(AUTO_SCROLL_MAX_PX * ratio * ratio);
	}
	if (delta === 0) return false;
	const before = scrollEl.scrollTop;
	scrollEl.scrollTop = before + delta;
	return scrollEl.scrollTop !== before;
}

export function createFloatingGhost(itemEl: HTMLElement): FloatingGhost | null {
	if (typeof document === 'undefined' || !document.body) return null;
	const source = (itemEl.querySelector('.agy-card-hover') as HTMLElement | null) ?? itemEl;
	const rect = source.getBoundingClientRect();
	if (rect.width === 0 && rect.height === 0) return null;
	const wrap = document.createElement('div');
	wrap.className = 'agy-drag-ghost-wrap';
	wrap.style.left = `${rect.left}px`;
	wrap.style.top = `${rect.top}px`;
	wrap.style.width = `${rect.width}px`;
	wrap.style.height = `${rect.height}px`;
	wrap.style.transform = 'translate3d(0px, 0px, 0px)';

	const card = source.cloneNode(true) as HTMLElement;
	card.removeAttribute('id');
	card.removeAttribute('data-dragging');
	card.classList.add('agy-drag-ghost-card');
	wrap.appendChild(card);
	document.body.appendChild(wrap);
	// Trigger smooth lift animation on next frame without delaying pointer tracking.
	void card.offsetWidth;
	card.setAttribute('data-lifted', 'true');

	let removed = false;
	const remove = () => {
		if (removed) return;
		removed = true;
		wrap.remove();
	};
	const move = (dx: number, dy: number) => {
		wrap.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
	};
	const settleTo = (targetEl: HTMLElement | null, onDone: () => void) => {
		const finish = () => {
			remove();
			onDone();
		};
		if (!targetEl) {
			finish();
			return;
		}
		const targetSource = (targetEl.querySelector('.agy-card-hover') as HTMLElement | null) ?? targetEl;
		const dest = targetSource.getBoundingClientRect();
		const dx = dest.left - rect.left;
		const dy = dest.top - rect.top;
		wrap.style.transition = `transform ${DROP_SETTLE_MS}ms ${DROP_SETTLE_EASING}`;
		wrap.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
		card.setAttribute('data-lifted', 'false');
		const timer = window.setTimeout(finish, DROP_SETTLE_MS + 60);
		wrap.addEventListener('transitionend', (ev) => {
			if (ev.propertyName !== 'transform') return;
			window.clearTimeout(timer);
			finish();
		}, { once: true });
	};

	return { wrap, card, startLeft: rect.left, startTop: rect.top, move, settleTo, remove };
}
