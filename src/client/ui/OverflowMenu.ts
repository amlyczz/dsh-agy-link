// Shared compact `⋯` overflow menu with outside-click and Escape dismissal.
// Reused across OAuth account cards, Gemini API Key cards, and Gemini App cards.

import { win } from '../api.ts';
import { h, useEffect, useRef, useState } from '../react.ts';
import { Button } from './Button.ts';
import { registerEscapeHandler } from './Modal.ts';

export interface OverflowMenuItem {
	readonly kind?: 'item' | 'sep';
	readonly key: string;
	readonly label?: string;
	readonly rightHint?: string;
	readonly disabled?: boolean;
	readonly danger?: boolean;
	readonly ariaLabel?: string;
	readonly onClick?: () => void;
}

export interface OverflowMenuProps {
	readonly triggerTitle: string;
	readonly menuLabel: string;
	readonly items: ReadonlyArray<OverflowMenuItem | null | false | undefined>;
}

/** Shared `⋯` dropdown button used on every credential card header. */
export function OverflowMenu(props: OverflowMenuProps): unknown {
	const [open, setOpen] = useState(false);
	const wrapRef = useRef<HTMLElement | null>(null);

	useEffect(() => {
		if (!open) return () => undefined;
		const doc = (win as unknown as {
			document?: {
				addEventListener?: (type: string, fn: (e: unknown) => void) => void;
				removeEventListener?: (type: string, fn: (e: unknown) => void) => void;
			};
		}).document;
		const unregisterEscape = registerEscapeHandler(() => setOpen(false));
		const onKey = (e: unknown): void => {
			const ev = e as { key?: string; defaultPrevented?: boolean; preventDefault?: () => void; stopPropagation?: () => void } | null;
			if (ev?.key === 'Escape' && !ev.defaultPrevented) {
				ev.preventDefault?.();
				ev.stopPropagation?.();
				setOpen(false);
			}
		};
		const onDown = (e: unknown): void => {
			const target = (e as { target?: unknown } | null)?.target;
			const node = wrapRef.current as { contains?: (n: unknown) => boolean } | null;
			if (node && node.contains?.(target) !== true) setOpen(false);
		};
		doc?.addEventListener?.('keydown', onKey);
		doc?.addEventListener?.('mousedown', onDown);
		return () => {
			unregisterEscape();
			doc?.removeEventListener?.('keydown', onKey);
			doc?.removeEventListener?.('mousedown', onDown);
		};
	}, [open]);

	const entries = props.items.filter((x): x is OverflowMenuItem => Boolean(x));

	return h('div', {
		className: 'agy-overflow-wrap',
		ref: (el: HTMLElement | null) => { wrapRef.current = el; },
	},
		h(Button, {
			variant: 'default',
			size: 'sm',
			className: 'agy-btn',
			style: { padding: '1px 7px', fontSize: '12px', height: '22px', lineHeight: 1 },
			title: props.triggerTitle,
			'aria-label': props.triggerTitle,
			'aria-haspopup': 'menu',
			'aria-expanded': open,
			onClick: () => setOpen((v) => !v),
		}, '⋯'),
		open ? h('div', { className: 'agy-overflow-menu', role: 'menu', 'aria-label': props.menuLabel },
			...entries.map((entry) => {
				if (entry.kind === 'sep') {
					return h('div', { key: entry.key, className: 'agy-overflow-sep' });
				}
				return h('button', {
					key: entry.key,
					type: 'button',
					role: 'menuitem',
					className: 'agy-overflow-item',
					disabled: entry.disabled,
					...(entry.danger ? { 'data-danger': 'true' } : {}),
					...(entry.ariaLabel ? { 'aria-label': entry.ariaLabel } : {}),
					onClick: () => {
						setOpen(false);
						entry.onClick?.();
					},
				},
					h('span', null, entry.label ?? ''),
					entry.rightHint ? h('span', { style: { fontSize: '10.5px', color: 'var(--agy-text-tertiary)' } }, entry.rightHint) : null,
				);
			}),
		) : null,
	);
}
