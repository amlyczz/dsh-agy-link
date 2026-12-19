// Elastic pointer-based live-insertion drag-and-drop for `.agy-account-grid`.
// Uses Pointer Events instead of native HTML5 drag so mouse-wheel scrolling
// works natively in Chromium/Electron while dragging. Neighboring cards glide
// out of the way via spring-eased FLIP; releasing auto-saves immediately.

import { h, useEffect, useRef, useState } from '../react.ts';
import {
	DRAG_THRESHOLD_PX,
	SWAP_COOLDOWN_MS,
	createFloatingGhost,
	findScrollParent,
	hitTestCardToken,
	isCardDragHandle,
	playFlipFromSnapshot,
	snapshotGridRects,
	stepAutoScroll,
	type FloatingGhost,
	type RectSnapshot,
} from './card-drag-dom.ts';

/** Move `fromToken` to `toToken`'s index; returns null when nothing changes. */
export function reorderCredentialTokens(
	tokens: readonly string[],
	fromToken: string,
	toToken: string,
): string[] | null {
	const fromIdx = tokens.indexOf(fromToken);
	const toIdx = tokens.indexOf(toToken);
	if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return null;
	const next = [...tokens];
	const [moved] = next.splice(fromIdx, 1);
	if (!moved) return null;
	next.splice(toIdx, 0, moved);
	return next;
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function findItemEl(grid: ParentNode | null, token: string): HTMLElement | null {
	if (!grid?.querySelectorAll) return null;
	for (const node of Array.from(grid.querySelectorAll('.agy-drag-item[data-credential-token]'))) {
		if (node.getAttribute('data-credential-token') === token) return node as HTMLElement;
	}
	return null;
}

interface ActiveSession {
	token: string;
	itemEl: HTMLElement;
	gridEl: ParentNode | null;
	scrollEl: Element | null;
	startX: number;
	startY: number;
	lastX: number;
	lastY: number;
	activated: boolean;
	ghost: FloatingGhost | null;
	rafId: number | null;
	prevUserSelect: string;
	prevCursor: string;
}

export interface CredentialDragState {
	/** Live order shown while dragging or awaiting persistence. */
	activeOrder: string[] | null;
	wrapCard: (token: string, cardNode: unknown, isEditing?: boolean) => unknown;
}

function restoreBodyStyles(s: ActiveSession): void {
	if (!s.activated || typeof document === 'undefined' || !document.body) return;
	document.body.style.userSelect = s.prevUserSelect;
	document.body.style.cursor = s.prevCursor;
}

function lockBodyStyles(s: ActiveSession): void {
	if (typeof document === 'undefined' || !document.body) return;
	s.prevUserSelect = document.body.style.userSelect;
	s.prevCursor = document.body.style.cursor;
	document.body.style.userSelect = 'none';
	document.body.style.cursor = 'grabbing';
}

function attachDragListeners(
	session: ActiveSession,
	cbs: {
		isCurrent: () => boolean;
		onActivate: () => void;
		onSwap: (targetHint?: unknown) => void;
		onFinish: (commit: boolean) => void;
	},
): () => void {
	const onMove = (ev: Event) => {
		const pe = ev as PointerEvent;
		if (!cbs.isCurrent()) return;
		session.lastX = pe.clientX ?? 0;
		session.lastY = pe.clientY ?? 0;
		if (!session.activated) {
			if (Math.hypot(session.lastX - session.startX, session.lastY - session.startY) < DRAG_THRESHOLD_PX) return;
			cbs.onActivate();
		}
		session.ghost?.move(session.lastX - session.startX, session.lastY - session.startY);
		cbs.onSwap(pe.target);
	};
	const onScroll = () => { if (cbs.isCurrent() && session.activated) cbs.onSwap(); };
	const onUp = () => { if (cbs.isCurrent()) cbs.onFinish(true); };
	const onCancel = () => { if (cbs.isCurrent()) cbs.onFinish(false); };
	const onKey = (ev: Event) => { if ((ev as KeyboardEvent).key === 'Escape' && cbs.isCurrent()) cbs.onFinish(false); };
	window.addEventListener('pointermove', onMove, { passive: true });
	window.addEventListener('scroll', onScroll, true);
	window.addEventListener('pointerup', onUp);
	window.addEventListener('pointercancel', onCancel);
	window.addEventListener('keydown', onKey);
	return () => {
		window.removeEventListener('pointermove', onMove);
		window.removeEventListener('scroll', onScroll, true);
		window.removeEventListener('pointerup', onUp);
		window.removeEventListener('pointercancel', onCancel);
		window.removeEventListener('keydown', onKey);
	};
}

function runGhostSettle(
	session: ActiveSession,
	ghost: FloatingGhost,
	settlingRef: { current: FloatingGhost | null },
	onSettled: () => void,
): void {
	settlingRef.current = ghost;
	const settle = () => {
		const targetEl = findItemEl(session.gridEl, session.token) ?? session.itemEl;
		ghost.settleTo(targetEl, () => {
			if (settlingRef.current === ghost) settlingRef.current = null;
			onSettled();
		});
	};
	if (typeof window !== 'undefined' && window.requestAnimationFrame) {
		window.requestAnimationFrame(settle);
	} else {
		settle();
	}
}

function createSession(
	token: string,
	itemEl: HTMLElement,
	x: number,
	y: number,
): ActiveSession {
	return {
		token,
		itemEl,
		gridEl: itemEl.parentNode ?? null,
		scrollEl: findScrollParent(itemEl),
		startX: x,
		startY: y,
		lastX: x,
		lastY: y,
		activated: false,
		ghost: null,
		rafId: null,
		prevUserSelect: '',
		prevCursor: '',
	};
}

function startAutoScrollLoop(
	s: ActiveSession,
	isCurrent: () => boolean,
	onSwap: () => void,
): void {
	if (typeof window === 'undefined' || !window.requestAnimationFrame) return;
	const tick = () => {
		if (!isCurrent() || !s.activated) return;
		if (stepAutoScroll(s.scrollEl, s.lastY)) onSwap();
		s.rafId = window.requestAnimationFrame(tick);
	};
	s.rafId = window.requestAnimationFrame(tick);
}

function stopSessionResources(s: ActiveSession, cleanupRef: { current: (() => void) | null }): void {
	if (s.rafId !== null && typeof window !== 'undefined') window.cancelAnimationFrame(s.rafId);
	s.rafId = null;
	cleanupRef.current?.();
	cleanupRef.current = null;
	restoreBodyStyles(s);
}

function buildDragCardWrapper(
	token: string,
	cardNode: unknown,
	draggable: boolean,
	isDragging: boolean,
	onStart: (token: string, e: { button?: number; clientX?: number; clientY?: number; target?: unknown; currentTarget?: unknown }) => void,
): unknown {
	if (!cardNode) return null;
	return h('div', {
		key: token,
		className: 'agy-drag-item',
		draggable: false,
		'data-credential-token': token,
		'data-can-drag': draggable ? 'true' : undefined,
		'data-dragging': isDragging ? 'true' : undefined,
		onDragStart: (e: { preventDefault?: () => void }) => e.preventDefault?.(),
		onPointerDown: draggable ? (e: { button?: number; clientX?: number; clientY?: number; target?: unknown; currentTarget?: unknown }) => onStart(token, e) : undefined,
	}, cardNode);
}

export function useCredentialDrag(
	tokens: readonly string[],
	canDrag: boolean,
	onReorder?: (newTokens: string[]) => Promise<void>,
): CredentialDragState {
	const [dragToken, setDragToken] = useState<string | null>(null);
	const [previewOrder, setPreviewOrder] = useState<string[] | null>(null);
	const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);

	const tokensRef = useRef(tokens);
	const onReorderRef = useRef(onReorder);
	tokensRef.current = tokens;
	onReorderRef.current = onReorder;

	const sessionRef = useRef<ActiveSession | null>(null);
	const previewOrderRef = useRef<string[] | null>(null);
	const lastSwapAtRef = useRef(0);
	const snapshotRef = useRef<RectSnapshot | null>(null);
	const gridRef = useRef<ParentNode | null>(null);
	const scrollRef = useRef<Element | null>(null);
	const cleanupRef = useRef<(() => void) | null>(null);
	const settlingRef = useRef<FloatingGhost | null>(null);

	useEffect(() => {
		const snap = snapshotRef.current;
		snapshotRef.current = null;
		playFlipFromSnapshot(gridRef.current, snap, scrollRef.current);
	}, [previewOrder]);

	useEffect(() => () => {
		cleanupRef.current?.();
		settlingRef.current?.remove();
		settlingRef.current = null;
		const s = sessionRef.current;
		if (s) { stopSessionResources(s, cleanupRef); s.ghost?.remove(); sessionRef.current = null; }
	}, []);

	const trySwapAt = (s: ActiveSession, targetHint?: unknown): void => {
		if (!s.activated) return;
		const targetToken = hitTestCardToken(s.gridEl, s.token, s.lastX, s.lastY, targetHint);
		if (!targetToken || Date.now() - lastSwapAtRef.current < SWAP_COOLDOWN_MS) return;
		const next = reorderCredentialTokens(previewOrderRef.current ?? tokensRef.current, s.token, targetToken);
		if (!next) return;
		gridRef.current = s.gridEl;
		scrollRef.current = s.scrollEl;
		snapshotRef.current = snapshotGridRects(s.gridEl, s.scrollEl);
		lastSwapAtRef.current = Date.now();
		previewOrderRef.current = next;
		setPreviewOrder(next);
	};

	const finishDrag = (s: ActiveSession, commit: boolean): void => {
		stopSessionResources(s, cleanupRef);
		sessionRef.current = null;
		if (!s.activated) { s.ghost?.remove(); return; }
		const liveOrder = previewOrderRef.current;
		const shouldSave = commit && liveOrder !== null && !sameOrder(liveOrder, tokensRef.current);
		if (!commit) {
			gridRef.current = s.gridEl;
			scrollRef.current = s.scrollEl;
			snapshotRef.current = snapshotGridRects(s.gridEl, s.scrollEl);
		}
		previewOrderRef.current = null;
		lastSwapAtRef.current = 0;
		setPreviewOrder(null);
		if (shouldSave && onReorderRef.current) {
			setPendingOrder(liveOrder);
			void onReorderRef.current(liveOrder).finally(() => setPendingOrder(null));
		}
		if (!s.ghost) { setDragToken(null); return; }
		runGhostSettle(s, s.ghost, settlingRef, () => setDragToken(null));
	};

	const activateSession = (s: ActiveSession): void => {
		s.activated = true;
		lockBodyStyles(s);
		s.ghost = createFloatingGhost(s.itemEl);
		gridRef.current = s.gridEl;
		scrollRef.current = s.scrollEl;
		lastSwapAtRef.current = 0;
		const initialOrder = [...tokensRef.current];
		previewOrderRef.current = initialOrder;
		setDragToken(s.token);
		setPreviewOrder(initialOrder);
		startAutoScrollLoop(s, () => sessionRef.current === s, () => trySwapAt(s));
	};

	const startPointerDrag = (token: string, e: { button?: number; clientX?: number; clientY?: number; target?: unknown; currentTarget?: unknown }): void => {
		if ((e.button !== undefined && e.button !== 0) || !isCardDragHandle(e.target, e.currentTarget)) return;
		if (sessionRef.current) finishDrag(sessionRef.current, false);
		settlingRef.current?.remove();
		settlingRef.current = null;
		const itemEl = e.currentTarget as HTMLElement | null;
		if (!itemEl || typeof window === 'undefined') return;
		const session = createSession(token, itemEl, e.clientX ?? 0, e.clientY ?? 0);
		sessionRef.current = session;
		cleanupRef.current = attachDragListeners(session, {
			isCurrent: () => sessionRef.current === session,
			onActivate: () => activateSession(session),
			onSwap: (hint) => trySwapAt(session, hint),
			onFinish: (commit) => finishDrag(session, commit),
		});
	};

	const wrapCard = (token: string, cardNode: unknown, isEditing = false): unknown =>
		buildDragCardWrapper(token, cardNode, canDrag && !isEditing, dragToken === token, startPointerDrag);

	return { activeOrder: previewOrder ?? pendingOrder, wrapCard };
}
