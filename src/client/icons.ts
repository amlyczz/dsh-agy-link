// Icons for the Antigravity UI: brand marks (Gemini / Claude), the
// clean Lucide-style outline set, and the Antigravity orbit logo. Also owns
// the settings-nav icon injection that swaps the generic gear for the brand
// mark in the DSH settings dialog.

import { BRAND_COLORS, BRAND_PATHS, UI_PATHS } from './brand-icons.ts';
import { h } from './react.ts';
import { isScrollActive, onScrollIdle } from './scroll-guard.ts';

export type BrandKey = keyof typeof BRAND_PATHS;
export type UiIconKey = keyof typeof UI_PATHS;

/** Inline brand logo (Gemini / Claude) as a crisp SVG mark. */
export function brandIcon(key: BrandKey, size = 13): unknown {
	return h('svg', {
		viewBox: '0 0 24 24',
		width: size,
		height: size,
		'aria-hidden': true,
		style: { display: 'inline-block', verticalAlign: '-2px', flexShrink: 0 },
	}, h('path', { d: BRAND_PATHS[key], fill: BRAND_COLORS[key] }));
}

/** Clean outline/filled SVG icon (Lucide-style), zero emoji dependency. */
export function uiIcon(key: UiIconKey, size = 12, color = 'currentColor'): unknown {
	const p = UI_PATHS[key];
	const isFilled = key === 'star';
	return h('svg', {
		viewBox: '0 0 24 24',
		width: size,
		height: size,
		'aria-hidden': true,
		style: { display: 'inline-block', verticalAlign: '-1.5px', flexShrink: 0 },
	}, h('path', {
		d: p,
		fill: isFilled ? color : 'none',
		stroke: isFilled ? 'none' : color,
		strokeWidth: isFilled ? undefined : 2,
		strokeLinecap: isFilled ? undefined : 'round',
		strokeLinejoin: isFilled ? undefined : 'round',
	}));
}

export const FAMILY_BRAND: Record<'google' | 'anthropic', BrandKey> = {
	google: 'gemini',
	anthropic: 'claude',
};

/** Hex brand accent per quota family, shared by icons, borders, and in-use badges. */
export function familyAccentColor(familyKey: 'google' | 'anthropic'): string {
	return BRAND_COLORS[FAMILY_BRAND[familyKey]];
}

/** Theme-adaptive badge tint derived from a family brand color. */
export function familyBadgeTone(color: string): { background: string; color: string; border: string; iconColor: string } {
	const text = `color-mix(in srgb, ${color} 82%, var(--agy-text-primary))`;
	return {
		background: `color-mix(in srgb, ${color} 13%, transparent)`,
		color: text,
		border: `1px solid color-mix(in srgb, ${color} 45%, transparent)`,
		iconColor: text,
	};
}

/**
 * Outer border/glow style for an active account card tinted to its pinned
 * family brand color(s). One distinct color uses a crisp solid ring; multiple
 * colors render a subtle diagonal gradient border across all pinned families.
 */
export function activeCardAccentStyle(colors: readonly string[]): Record<string, string> {
	const unique = [...new Set(colors)];
	if (unique.length === 0) return {};
	const primary = unique[0]!;
	if (unique.length === 1) {
		return {
			'--agy-card-accent': primary,
			border: `1px solid ${primary}`,
			boxShadow: `inset 0 0 0 1px ${primary}, 0 4px 12px color-mix(in srgb, ${primary} 16%, transparent)`,
		};
	}
	const last = unique[unique.length - 1]!;
	return {
		'--agy-card-accent': primary,
		border: '1.5px solid transparent',
		backgroundImage: `linear-gradient(var(--agy-bg-card), var(--agy-bg-card)), linear-gradient(135deg, ${unique.join(', ')})`,
		backgroundOrigin: 'border-box',
		backgroundClip: 'padding-box, border-box',
		boxShadow: `0 4px 12px color-mix(in srgb, ${primary} 12%, color-mix(in srgb, ${last} 12%, transparent))`,
	};
}

/**
 * Antigravity logo mark: 3D orbit sphere with specular highlight, luminous front/back rings
 * and twin satellite nodes matching the official assets/icon.svg.
 */
export function agyIcon(size = 16): unknown {
	// Deterministic ID by size keeps SVG <linearGradient> defs stable across
	// re-renders instead of tearing down and re-creating gradient URLs on every render.
	const uid = 'agy-logo-' + size;
	return h('svg', {
		viewBox: '0 0 36 36',
		width: size,
		height: size,
		fill: 'none',
		'aria-hidden': true,
		style: { display: 'inline-block', verticalAlign: '-2.5px', flexShrink: 0 },
	},
		h('defs', null,
			h('linearGradient', { id: `${uid}-orb`, x1: '12', y1: '11', x2: '25', y2: '25', gradientUnits: 'userSpaceOnUse' },
				h('stop', { offset: '0%', stopColor: '#38BDF8' }),
				h('stop', { offset: '45%', stopColor: '#6366F1' }),
				h('stop', { offset: '85%', stopColor: '#9333EA' }),
				h('stop', { offset: '100%', stopColor: '#C026D3' }),
			),
			h('linearGradient', { id: `${uid}-rf`, x1: '6', y1: '24', x2: '31', y2: '12', gradientUnits: 'userSpaceOnUse' },
				h('stop', { offset: '0%', stopColor: '#00D2FF' }),
				h('stop', { offset: '40%', stopColor: '#38BDF8' }),
				h('stop', { offset: '70%', stopColor: '#818CF8' }),
				h('stop', { offset: '100%', stopColor: '#F43F5E' }),
			),
			h('linearGradient', { id: `${uid}-rb`, x1: '7', y1: '12', x2: '29', y2: '24', gradientUnits: 'userSpaceOnUse' },
				h('stop', { offset: '0%', stopColor: '#38BDF8', stopOpacity: '0.4' }),
				h('stop', { offset: '100%', stopColor: '#A855F7', stopOpacity: '0.4' }),
			),
			h('linearGradient', { id: `${uid}-hl`, x1: '14', y1: '12', x2: '19', y2: '18', gradientUnits: 'userSpaceOnUse' },
				h('stop', { offset: '0%', stopColor: '#FFFFFF', stopOpacity: '0.65' }),
				h('stop', { offset: '100%', stopColor: '#FFFFFF', stopOpacity: '0.05' }),
			),
		),
		h('path', {
			d: 'M 6.8 14.2 C 8.2 9.6 17.8 7.2 26.2 10.8 C 28.0 11.6 29.3 12.6 30.2 13.8',
			stroke: `url(#${uid}-rb)`,
			strokeWidth: '2.4',
			strokeLinecap: 'round',
		}),
		h('circle', { cx: 18, cy: 18, r: 7.5, fill: `url(#${uid}-orb)` }),
		h('path', {
			d: 'M 13.2 15.2 A 5.5 5.5 0 0 1 21.0 13.0 A 6.2 6.2 0 0 0 14.0 18.0 Z',
			fill: `url(#${uid}-hl)`,
		}),
		h('path', {
			d: 'M 30.2 13.8 C 31.4 18.2 21.8 26.2 12.8 24.2 C 9.4 23.4 7.4 21.8 6.6 19.6',
			stroke: `url(#${uid}-rf)`,
			strokeWidth: '2.6',
			strokeLinecap: 'round',
		}),
		h('circle', { cx: 8.2, cy: 18.2, r: 2.2, fill: '#00D2FF' }),
		h('circle', { cx: 8.2, cy: 18.2, r: 1.0, fill: '#FFFFFF' }),
		h('circle', { cx: 28.4, cy: 20.4, r: 1.8, fill: '#F43F5E' }),
		h('circle', { cx: 28.4, cy: 20.4, r: 0.8, fill: '#FFFFFF' }),
	);
}

/**
 * Settings dialog navigation icon replacement for Antigravity.
 * DSH settings shell projects nav glyphs from a closed list and falls back to a generic gear
 * for third-party sections. We dynamically inject a stylesheet matching Antigravity's section
 * row to display the custom Antigravity brand logo.
 */
const NAV_ICON_MARKER = 'data-dsh-agy-nav-icon';
const NAV_ROW_SELECTOR = '[role="dialog"] nav button, [role="dialog"] nav a, [role="dialog"] aside button, .dsh-settings-nav button';

const AGY_NAV_LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36" fill="none">'
	+ '<defs>'
	+ '<linearGradient id="an-orb" x1="12" y1="11" x2="25" y2="25" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38BDF8"/><stop offset="45%" stop-color="#6366F1"/><stop offset="85%" stop-color="#9333EA"/><stop offset="100%" stop-color="#C026D3"/></linearGradient>'
	+ '<linearGradient id="an-rf" x1="6" y1="24" x2="31" y2="12" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#00D2FF"/><stop offset="40%" stop-color="#38BDF8"/><stop offset="70%" stop-color="#818CF8"/><stop offset="100%" stop-color="#F43F5E"/></linearGradient>'
	+ '<linearGradient id="an-rb" x1="7" y1="12" x2="29" y2="24" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38BDF8" stop-opacity="0.4"/><stop offset="100%" stop-color="#A855F7" stop-opacity="0.4"/></linearGradient>'
	+ '<linearGradient id="an-hl" x1="14" y1="12" x2="19" y2="18" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.65"/><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.05"/></linearGradient>'
	+ '</defs>'
	+ '<path d="M 6.8 14.2 C 8.2 9.6 17.8 7.2 26.2 10.8 C 28.0 11.6 29.3 12.6 30.2 13.8" stroke="url(#an-rb)" stroke-width="2.4" stroke-linecap="round"/>'
	+ '<circle cx="18" cy="18" r="7.5" fill="url(#an-orb)"/>'
	+ '<path d="M 13.2 15.2 A 5.5 5.5 0 0 1 21.0 13.0 A 6.2 6.2 0 0 0 14.0 18.0 Z" fill="url(#an-hl)"/>'
	+ '<path d="M 30.2 13.8 C 31.4 18.2 21.8 26.2 12.8 24.2 C 9.4 23.4 7.4 21.8 6.6 19.6" stroke="url(#an-rf)" stroke-width="2.6" stroke-linecap="round"/>'
	+ '<circle cx="8.2" cy="18.2" r="2.2" fill="#00D2FF"/>'
	+ '<circle cx="8.2" cy="18.2" r="1.0" fill="#FFFFFF"/>'
	+ '<circle cx="28.4" cy="20.4" r="1.8" fill="#F43F5E"/>'
	+ '<circle cx="28.4" cy="20.4" r="0.8" fill="#FFFFFF"/>'
	+ '</svg>';

function agyNavLogoUrl(): string {
	return `data:image/svg+xml,${encodeURIComponent(AGY_NAV_LOGO_SVG)}`;
}

function isOwnNavRow(rowText: string | null | undefined, wantedLabel: string): boolean {
	const wanted = String(wantedLabel ?? '').trim().toLowerCase();
	const text = String(rowText ?? '').trim().toLowerCase();
	if (!wanted && !text) return false;
	return text === wanted || text.includes('antigravity');
}

function navIconCss(logoUrl: string): string {
	return [
		// A DESCENDANT match, not a child combinator (issue #266): the host wraps
		// the default gear in a container whose class carries no `icon` token, and
		// that nesting depth changes between DSH builds. Matching any <svg> under
		// the marked row is safe because the row's label is text and our logo is a
		// background image on ::before — nothing the row should still paint is an
		// inline SVG. Hiding only the glyph (never the row or its label) keeps the
		// failure mode cosmetic if a future host adds an unrelated icon there.
		`[${NAV_ICON_MARKER}] svg { display: none !important; }`,
		`[${NAV_ICON_MARKER}] > span:has(svg),`,
		`[${NAV_ICON_MARKER}] > span[class*="navIcon"] { display: none !important; }`,
		`[${NAV_ICON_MARKER}]::before {`,
		`  content: '';`,
		`  flex: none;`,
		`  width: 16px;`,
		`  height: 16px;`,
		`  background-image: url("${logoUrl}");`,
		`  background-repeat: no-repeat;`,
		`  background-position: center;`,
		`  background-size: 16px 16px;`,
		`  opacity: 0.92;`,
		`  transition: opacity 0.15s ease, transform 0.15s ease;`,
		`}`,
		`[${NAV_ICON_MARKER}]:hover::before,`,
		`[${NAV_ICON_MARKER}][aria-selected="true"]::before,`,
		`[${NAV_ICON_MARKER}].active::before,`,
		`[${NAV_ICON_MARKER}][data-state="active"]::before {`,
		`  opacity: 1;`,
		`  transform: scale(1.08);`,
		`}`,
	].join('\n');
}

const NAV_SYNC_DEBOUNCE_MS = 150;
const NAV_CONTAINER_SELECTOR = '[role="dialog"], .dsh-settings-nav';

function hasRelevantNavMutation(mutations: readonly MutationRecord[]): boolean {
	if (mutations.length === 0) return false;
	for (let i = 0; i < mutations.length; i++) {
		const m = mutations[i];
		if (!m) continue;
		if (m.type === 'attributes') return true;
		const t = m.target as Node | null | undefined;
		const el = t && t.nodeType === 1 ? (t as Element) : t?.parentElement ?? null;
		if (el && typeof el.closest === 'function') {
			if (el.closest('[data-conversation-scroll]') !== null) continue;
			if (el.closest(NAV_CONTAINER_SELECTOR) !== null) return true;
		}
		for (let j = 0; j < m.addedNodes.length; j++) {
			const added = m.addedNodes[j];
			if (!added || added.nodeType !== 1) continue;
			const node = added as Element;
			if (
				node.matches?.(NAV_CONTAINER_SELECTOR) ||
				node.querySelector?.(NAV_CONTAINER_SELECTOR) !== null
			) {
				return true;
			}
		}
	}
	return false;
}

export function installSettingsNavIcon(_ctx: unknown, resolveLabel: () => string): () => void {
	if (typeof document === 'undefined') return () => {};
	const tag = document.createElement('style');
	tag.dataset.plugin = 'dsh-agy-link';
	tag.dataset.pluginCss = 'dsh-agy-link/settings-nav-icon';
	tag.textContent = navIconCss(agyNavLogoUrl());
	const head = document.head ?? document.documentElement;
	if (head) head.appendChild(tag);
	let disposed = false;
	let syncTimer: ReturnType<typeof setTimeout> | null = null;
	let unbindScrollIdle: (() => void) | null = null;
	const sync = () => {
		syncTimer = null;
		if (disposed || isScrollActive()) return;
		const wanted = resolveLabel();
		// Only touch the DOM when the marker is not already correct. Unconditional
		// writes made every sync pass enqueue another sync pass (the observer
		// watches this very attribute), which turned a single host re-render into
		// a self-sustaining loop during streaming/scroll reflows (2026-10-23).
		for (const row of Array.from(document.querySelectorAll(NAV_ROW_SELECTOR))) {
			const shouldMark = isOwnNavRow(row.textContent, wanted);
			const marked = row.hasAttribute(NAV_ICON_MARKER);
			if (shouldMark === marked) continue;
			if (shouldMark) row.setAttribute(NAV_ICON_MARKER, '');
			else row.removeAttribute(NAV_ICON_MARKER);
		}
	};
	const schedule = (mutations?: readonly MutationRecord[]) => {
		if (disposed) return;
		if (mutations && !hasRelevantNavMutation(mutations)) return;
		if (isScrollActive()) {
			if (unbindScrollIdle === null) {
				unbindScrollIdle = onScrollIdle(() => {
					const unbind = unbindScrollIdle;
					unbindScrollIdle = null;
					unbind?.();
					if (!disposed) schedule();
				});
			}
			return;
		}
		if (syncTimer !== null) return;
		syncTimer = setTimeout(sync, NAV_SYNC_DEBOUNCE_MS);
	};
	sync();
	let observer: MutationObserver | null = null;
	const setupObserver = () => {
		if (disposed || !document.body) return;
		try {
			observer = new MutationObserver((mutations) => schedule(mutations));
			// attributeFilter is load-bearing: sync() writes NAV_ICON_MARKER, and an
			// unfiltered subtree observer re-fires on its own writes (measured 5
			// self-induced passes per host mutation). characterData is deliberately
			// NOT observed — label text changes arrive as childList of the row, and
			// watching every text node made the host's streaming output drive full
			// nav sweeps.
			observer.observe(document.body, {
				childList: true,
				subtree: true,
				attributeFilter: [NAV_ICON_MARKER],
			});
		} catch (err) {
			console.warn('[dsh-agy-link] nav icon observer setup failed:', err);
		}
	};
	if (document.readyState === 'loading') {
		window.addEventListener('DOMContentLoaded', setupObserver, { once: true });
	} else {
		setupObserver();
	}
	return () => {
		disposed = true;
		if (syncTimer !== null) {
			clearTimeout(syncTimer);
			syncTimer = null;
		}
		if (unbindScrollIdle !== null) {
			unbindScrollIdle();
			unbindScrollIdle = null;
		}
		window.removeEventListener('DOMContentLoaded', setupObserver);
		if (observer !== null) {
			observer.disconnect();
			observer = null;
		}
		for (const row of Array.from(document.querySelectorAll(`[${NAV_ICON_MARKER}]`))) {
			row.removeAttribute(NAV_ICON_MARKER);
		}
		tag.remove();
	};
}
