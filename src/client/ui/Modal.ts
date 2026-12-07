// Modal machinery: the global open-state store, the multi-header host manager
// (exactly one mounted session header hosts the dialog), the body portal, and
// the generic overlay shell (escape + non-passive wheel/touch isolation).
//
// OVERLAY ISOLATION CONTRACT (2026-10-28 — "打开控制台后滚动闪屏"): an open
// console must FREEZE the page behind it, not merely draw on top. setOpen
// suspends the plugin's DOM scanners and toggles `agy-modal-open` on <html> so
// CSS locks the conversation scroller.

import { h, useEffect, useRef, reactDom } from '../react.ts';
import { win } from '../api.ts';
import { uiIcon } from '../icons.ts';
import { setOverlaySuspended } from '../scroll-guard.ts';

export const portalToBody = (node: unknown): unknown => {
	const body = win.document?.body ?? (typeof document !== 'undefined' ? document.body : null);
	if (body && reactDom && typeof reactDom.createPortal === 'function') {
		return reactDom.createPortal(node, body);
	}
	return node;
};

/** Global modal state for opening the Antigravity console dialog from the footer shortcut or header status. */
export const agyModalStore = {
	open: false,
	listeners: new Set<() => void>(),
	setOpen(v: boolean) {
		if (agyModalStore.open === v) return;
		agyModalStore.open = v;
		setOverlaySuspended(v);
		if (typeof document !== 'undefined' && document.documentElement) {
			document.documentElement.classList.toggle('agy-modal-open', v);
		}
		agyModalStore.listeners.forEach((fn) => fn());
	},
	subscribe(fn: () => void) {
		agyModalStore.listeners.add(fn);
		return () => {
			agyModalStore.listeners.delete(fn);
		};
	},
};

/**
 * Global modal host manager: ensures exactly one mounted session header hosts
 * the modal dialog portal reactively. The most recently focused or mounted
 * header is prioritized immediately to prevent host handoff flicker when
 * opened. If the primary header unmounts, the next available header is
 * seamlessly notified.
 */
export const modalHostManager = {
	listeners: new Map<string, (isPrimary: boolean) => void>(),
	activeId: null as string | null,

	register(id: string, onChange: (isPrimary: boolean) => void) {
		modalHostManager.listeners.set(id, onChange);
		// The first mounted session header takes priority as the active host.
		// Never steal activeId if a host is already assigned (prevents unmount/remount
		// thrashing during multi-header updates or quota sync).
		if (modalHostManager.activeId === null) {
			modalHostManager.activeId = id;
		}
		onChange(modalHostManager.activeId === id);

		return () => {
			modalHostManager.listeners.delete(id);
			if (modalHostManager.activeId === id) {
				const next = modalHostManager.listeners.keys().next().value ?? null;
				modalHostManager.activeId = next;
				if (next) {
					try { modalHostManager.listeners.get(next)?.(true); } catch {}
				}
			}
		};
	},

	claim(id: string) {
		if (modalHostManager.activeId !== id) {
			const prev = modalHostManager.activeId;
			modalHostManager.activeId = id;
			if (prev && prev !== id) {
				try { modalHostManager.listeners.get(prev)?.(false); } catch {}
			}
			try { modalHostManager.listeners.get(id)?.(true); } catch {}
		}
	},
};

export interface ModalProps {
	heading: unknown;
	closeLabel: string;
	onClose: () => void;
	ariaLabelledby?: string;
	children: unknown;
}

function attachWheelBlock(el: HTMLElement | null): () => void {
	if (!el || typeof el.addEventListener !== 'function') return () => {};
	const block = (e: Event): void => {
		e?.preventDefault?.();
	};
	el.addEventListener('wheel', block, { passive: false });
	el.addEventListener('touchmove', block, { passive: false });
	return () => {
		el.removeEventListener?.('wheel', block);
		el.removeEventListener?.('touchmove', block);
	};
}

const escapeHandlers: Array<() => void> = [];

/** Register a higher-priority Escape consumer (e.g. an open dropdown inside the modal). */
export function registerEscapeHandler(close: () => void): () => void {
	escapeHandlers.push(close);
	return () => {
		const idx = escapeHandlers.lastIndexOf(close);
		if (idx >= 0) escapeHandlers.splice(idx, 1);
	};
}

/** Generic full-screen console overlay: scrim + panel + header + scroll body. */
export function Modal({ heading, closeLabel, onClose, ariaLabelledby, children }: ModalProps): unknown {
	const scrimRef = useRef<HTMLElement | null>(null);
	const headRef = useRef<HTMLElement | null>(null);

	useEffect(() => {
		const onKey = (e: any) => {
			if (e.key === 'Escape') {
				if (e.defaultPrevented) return;
				e.preventDefault?.();
				e.stopPropagation();
				const top = escapeHandlers[escapeHandlers.length - 1];
				if (top) {
					top();
					return;
				}
				onClose();
			}
		};
		win.addEventListener?.('keydown', onKey, true);
		return () => win.removeEventListener?.('keydown', onKey, true);
	}, []);

	// Isolate wheel/touch chaining ONLY on the full-bleed backdrop scrim and
	// modal header — NEVER on document or any ancestor of `.agy-modal-body`.
	// That keeps Chromium GPU compositor-thread scrolling enabled inside `.agy-modal-body`
	// while overscroll-behavior:contain stops edge momentum leakage.
	useEffect(() => {
		const offScrim = attachWheelBlock(scrimRef.current);
		const offHead = attachWheelBlock(headRef.current);
		return () => {
			offScrim();
			offHead();
		};
	}, []);

	return h('div', {
		className: 'agy-modal-backdrop',
		onClick: (e: { target: unknown; currentTarget: unknown }) => {
			if (e.target === e.currentTarget) onClose();
		},
	},
		h('div', {
			className: 'agy-modal-scrim',
			'aria-hidden': true,
			ref: (el: HTMLElement | null) => { scrimRef.current = el; },
			onClick: onClose,
		}),
		h('div', { className: 'agy-modal-panel', role: 'dialog', 'aria-modal': true, ...(ariaLabelledby ? { 'aria-labelledby': ariaLabelledby } : {}) },
			h('div', {
				className: 'agy-modal-head',
				ref: (el: HTMLElement | null) => { headRef.current = el; },
				style: {
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'space-between',
					padding: '14px 18px',
					boxSizing: 'border-box',
					borderBottom: '1px solid var(--agy-border-card)',
					background: 'var(--agy-bg-header)',
					color: 'var(--agy-text-primary)',
				},
			},
				heading,
				h('button', {
					type: 'button',
					title: closeLabel,
					'aria-label': closeLabel,
					style: {
						background: 'var(--agy-bg-btn)',
						border: '1px solid var(--agy-border-btn)',
						color: 'var(--agy-text-btn)',
						cursor: 'pointer',
						padding: '4px 8px',
						borderRadius: '6px',
						display: 'inline-flex',
						alignItems: 'center',
					},
					onClick: onClose,
				}, uiIcon('x', 14, 'var(--agy-text-btn)')),
			),
			h('div', { className: 'agy-modal-body', style: { overflowY: 'auto', overscrollBehavior: 'contain', overflowAnchor: 'none', padding: '0 14px 18px 14px', boxSizing: 'border-box', flex: '1', minHeight: 0, background: 'var(--agy-bg-panel)' } },
				...(Array.isArray(children) ? children : [children]),
			),
		),
	);
}
