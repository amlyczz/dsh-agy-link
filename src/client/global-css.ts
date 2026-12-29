// Global stylesheet for the Antigravity console and plugins-page dashboard.
// Kept as one template literal: the theme tokens, keyframes, modal-isolation
// rules and the phone-web overrides all target the same `agy-*` class names.

import { MODAL_CSS } from './modal-css.ts'
import { RESPONSIVE_CSS } from './responsive-css.ts'

export const GLOBAL_CSS = `${MODAL_CSS}

@keyframes agy-spin {
	0% { transform: rotate(0deg); }
	100% { transform: rotate(360deg); }
}
@keyframes agy-live-pulse {
	0%, 100% { opacity: 1; }
	50% { opacity: 0.38; }
}

:root, body {
	--agy-font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif);
	--agy-bg-panel: var(--dsw-alias-bg-layer-2, #ffffff);
	--agy-bg-card: var(--dsw-alias-bg-layer-2, #ffffff);
	--agy-bg-card-primary: #f0f7ff;
	--agy-bg-header: var(--dsw-alias-bg-layer-1, #f8fafc);
	--agy-bg-box: var(--dsw-alias-bg-layer-1, #f8fafc);
	--agy-bg-subbox: var(--dsw-alias-bg-layer-3, #f1f5f9);
	--agy-bg-input: var(--dsw-alias-bg-layer-1, #ffffff);
	--agy-bg-btn: var(--dsw-alias-bg-layer-3, #f1f5f9);
	--agy-bg-btn-hover: var(--dsw-alias-interactive-bg-hover, #e2e8f0);
	--agy-bg-btn-primary: var(--dsw-alias-state-business-primary, #2563eb);
	--agy-bg-progress-track: var(--dsw-alias-bg-layer-3, #e2e8f0);

	--agy-border-card: var(--dsw-alias-border-l2, #e2e8f0);
	--agy-border-card-primary: var(--dsw-alias-state-business-primary, #2563eb);
	--agy-border-box: var(--dsw-alias-border-l1, #e2e8f0);
	--agy-border-subbox: var(--dsw-alias-border-l2, #cbd5e1);
	--agy-border-input: var(--dsw-alias-border-l2, #cbd5e1);
	--agy-border-input-focus: var(--dsw-alias-state-business-primary, #2563eb);
	--agy-border-btn: var(--dsw-alias-border-l2, #cbd5e1);
	--agy-border-btn-primary: var(--dsw-alias-state-business-primary, #2563eb);
	--agy-border-divider: var(--dsw-alias-border-l2, #e2e8f0);

	--agy-text-primary: var(--dsw-alias-label-primary, #0f172a);
	--agy-text-secondary: var(--dsw-alias-label-secondary, #334155);
	--agy-text-tertiary: var(--dsw-alias-label-tertiary, #64748b);
	--agy-text-muted: var(--dsw-alias-label-caption, #94a3b8);
	--agy-text-btn: var(--dsw-alias-label-primary, #0f172a);
	--agy-text-btn-primary: #ffffff;
	--agy-text-window-label: var(--dsw-alias-state-business-primary, #2563eb);

	/* Account & indicator status tokens */
	--agy-status-ok: #10b981;
	--agy-status-warn: #f59e0b;
	--agy-status-err: #ef4444;
	--agy-status-muted: #64748b;
	--agy-status-warm: #f97316;
	--agy-auth-review-text: #b45309;
	--agy-auth-review-border: #fcd34d;
	--agy-auth-review-bg: rgba(245, 158, 11, 0.14);
	--agy-auth-err-border: #fca5a5;

	--agy-shadow-card: 0 1px 3px rgba(0, 0, 0, 0.05);
	--agy-shadow-card-hover: 0 4px 12px rgba(0, 0, 0, 0.08);
	--agy-shadow-card-primary: inset 0 0 0 1px var(--agy-border-card-primary), var(--agy-shadow-card);
	--agy-shadow-modal: 0 20px 50px rgba(0, 0, 0, 0.18);
	--agy-modal-backdrop: rgba(15, 23, 42, 0.5);

	/* Badges */
	--agy-badge-primary-bg: #dbeafe;
	--agy-badge-primary-text: #1e40af;
	--agy-badge-primary-border: #60a5fa;

	--agy-badge-tag-bg: var(--dsw-alias-bg-layer-3, #f1f5f9);
	--agy-badge-tag-text: var(--dsw-alias-label-secondary, #334155);
	--agy-badge-tag-border: var(--dsw-alias-border-l2, #cbd5e1);

	--agy-badge-email-bg: #eff6ff;
	--agy-badge-email-text: #1d4ed8;
	--agy-badge-email-border: #bfdbfe;

	--agy-badge-proxy-bg: #ecfdf5;
	--agy-badge-proxy-text: #047857;
	--agy-badge-proxy-border: #a7f3d0;

	--agy-badge-ready-bg: #ecfdf5;
	--agy-badge-ready-text: #047857;
	--agy-badge-ready-border: #a7f3d0;

	--agy-badge-unready-bg: #eff6ff;
	--agy-badge-unready-text: #1d4ed8;
	--agy-badge-unready-border: #bfdbfe;

	/* Quota status pills */
	--agy-quota-high-bg: #ecfdf5;
	--agy-quota-high-text: #047857;
	--agy-quota-high-border: #a7f3d0;
	--agy-quota-med-bg: #fffbeb;
	--agy-quota-med-text: #b45309;
	--agy-quota-med-border: #fde68a;
	--agy-quota-low-bg: #fef2f2;
	--agy-quota-low-text: #b91c1c;
	--agy-quota-low-border: #fecaca;
	--agy-quota-none-bg: #f1f5f9;
	--agy-quota-none-text: #64748b;
	--agy-quota-none-border: #cbd5e1;

	/* Danger button */
	--agy-danger-bg: #fef2f2;
	--agy-danger-text: #b91c1c;
	--agy-danger-border: #fecaca;
	--agy-danger-hover-bg: #fee2e2;

	/* Warning banner */
	--agy-warn-bg: #fffbeb;
	--agy-warn-text: #92400e;
	--agy-warn-border: #fcd34d;
	--agy-warn-btn-bg: #fef3c7;
	--agy-warn-btn-text: #92400e;
	--agy-warn-btn-border: #f59e0b;

	/* Toast notices */
	--agy-toast-success-bg: #ecfdf5;
	--agy-toast-success-text: #065f46;
	--agy-toast-success-border: #6ee7b7;
	--agy-toast-info-bg: #eff6ff;
	--agy-toast-info-text: #1e40af;
	--agy-toast-info-border: #93c5fd;
	--agy-toast-warn-bg: #fffbeb;
	--agy-toast-warn-text: #92400e;
	--agy-toast-warn-border: #fcd34d;
	--agy-toast-error-bg: #fef2f2;
	--agy-toast-error-text: #991b1b;
	--agy-toast-error-border: #fca5a5;

	/* Auth Modal / Box */
	--agy-auth-box-bg: #f0f7ff;
	--agy-auth-box-border: #3b82f6;

	/* Segment control */
	--agy-seg-group-bg: var(--dsw-alias-bg-layer-1, #f1f5f9);
	--agy-seg-group-border: var(--dsw-alias-border-l2, #cbd5e1);
	--agy-seg-btn-text: var(--dsw-alias-label-secondary, #475569);
	--agy-seg-btn-active-bg: var(--dsw-alias-state-business-primary, #2563eb);
	--agy-seg-btn-active-text: #ffffff;
	--agy-seg-danger-bg: #dc2626;
	--agy-seg-danger-text: #ffffff;
	--agy-seg-danger-border: #b91c1c;
}

body[data-ds-dark-theme],
body.dark,
[data-theme="dark"] {
	--agy-bg-panel: var(--dsw-alias-bg-layer-2, #0f172a);
	--agy-bg-card: var(--dsw-alias-bg-layer-2, #1e293b);
	--agy-bg-card-primary: #111d33;
	--agy-bg-header: var(--dsw-alias-bg-layer-1, #1e293b);
	--agy-bg-box: var(--dsw-alias-bg-layer-1, #0f172a);
	--agy-bg-subbox: var(--dsw-alias-bg-layer-3, #090d16);
	--agy-bg-input: var(--dsw-alias-bg-layer-3, #090d16);
	--agy-bg-btn: var(--dsw-alias-bg-layer-3, #334155);
	--agy-bg-btn-hover: var(--dsw-alias-interactive-bg-hover, #475569);
	--agy-bg-btn-primary: var(--dsw-alias-state-business-primary, #2563eb);
	--agy-bg-progress-track: var(--dsw-alias-bg-layer-3, #1e293b);

	--agy-border-card: var(--dsw-alias-border-l2, #334155);
	--agy-border-card-primary: var(--dsw-alias-state-business-primary, #3b82f6);
	--agy-border-box: var(--dsw-alias-border-l1, #1e293b);
	--agy-border-subbox: var(--dsw-alias-border-l2, #334155);
	--agy-border-input: var(--dsw-alias-border-l2, #334155);
	--agy-border-input-focus: var(--dsw-alias-state-business-primary, #3b82f6);
	--agy-border-btn: var(--dsw-alias-border-l2, #475569);
	--agy-border-btn-primary: var(--dsw-alias-state-business-primary, #3b82f6);
	--agy-border-divider: var(--dsw-alias-border-l2, #334155);

	--agy-text-primary: var(--dsw-alias-label-primary, #f8fafc);
	--agy-text-secondary: var(--dsw-alias-label-secondary, #cbd5e1);
	--agy-text-tertiary: var(--dsw-alias-label-tertiary, #94a3b8);
	--agy-text-muted: var(--dsw-alias-label-caption, #64748b);
	--agy-text-btn: var(--dsw-alias-label-primary, #ffffff);
	--agy-text-btn-primary: #ffffff;
	--agy-text-window-label: var(--dsw-alias-state-business-primary, #93c5fd);

	/* Account & indicator status tokens */
	--agy-status-ok: #34d399;
	--agy-status-warn: #fbbf24;
	--agy-status-err: #f87171;
	--agy-status-muted: #94a3b8;
	--agy-status-warm: #fb923c;
	--agy-auth-review-text: #fde68a;
	--agy-auth-review-border: #d97706;
	--agy-auth-review-bg: rgba(245, 158, 11, 0.18);
	--agy-auth-err-border: #ef4444;

	--agy-shadow-card: 0 2px 8px rgba(0, 0, 0, 0.3);
	--agy-shadow-card-hover: 0 6px 16px rgba(0, 0, 0, 0.4);
	--agy-shadow-card-primary: inset 0 0 0 1px var(--agy-border-card-primary), var(--agy-shadow-card);
	--agy-shadow-modal: 0 25px 60px rgba(0, 0, 0, 0.8);
	--agy-modal-backdrop: rgba(0, 0, 0, 0.75);

	/* Badges */
	--agy-badge-primary-bg: #1e3a8a;
	--agy-badge-primary-text: #93c5fd;
	--agy-badge-primary-border: #3b82f6;

	--agy-badge-tag-bg: var(--dsw-alias-bg-layer-3, #0f172a);
	--agy-badge-tag-text: var(--dsw-alias-label-secondary, #cbd5e1);
	--agy-badge-tag-border: var(--dsw-alias-border-l2, #334155);

	--agy-badge-email-bg: #1e293b;
	--agy-badge-email-text: #93c5fd;
	--agy-badge-email-border: #3b82f6;

	--agy-badge-proxy-bg: #064e3b;
	--agy-badge-proxy-text: #6ee7b7;
	--agy-badge-proxy-border: #059669;

	--agy-badge-ready-bg: rgba(16, 185, 129, 0.15);
	--agy-badge-ready-text: #34d399;
	--agy-badge-ready-border: rgba(16, 185, 129, 0.35);

	--agy-badge-unready-bg: rgba(59, 130, 246, 0.15);
	--agy-badge-unready-text: #93c5fd;
	--agy-badge-unready-border: rgba(59, 130, 246, 0.35);

	/* Quota status pills */
	--agy-quota-high-bg: #064e3b;
	--agy-quota-high-text: #6ee7b7;
	--agy-quota-high-border: #059669;
	--agy-quota-med-bg: #451a03;
	--agy-quota-med-text: #fde68a;
	--agy-quota-med-border: #d97706;
	--agy-quota-low-bg: #450a0a;
	--agy-quota-low-text: #fca5a5;
	--agy-quota-low-border: #dc2626;
	--agy-quota-none-bg: #1e293b;
	--agy-quota-none-text: #94a3b8;
	--agy-quota-none-border: #475569;

	/* Danger button */
	--agy-danger-bg: #450a0a;
	--agy-danger-text: #fca5a5;
	--agy-danger-border: #ef4444;
	--agy-danger-hover-bg: #5f1313;

	/* Warning banner */
	--agy-warn-bg: #451a03;
	--agy-warn-text: #fde68a;
	--agy-warn-border: #d97706;
	--agy-warn-btn-bg: #78350f;
	--agy-warn-btn-text: #fde68a;
	--agy-warn-btn-border: #d97706;

	/* Toast notices */
	--agy-toast-success-bg: #064e3b;
	--agy-toast-success-text: #6ee7b7;
	--agy-toast-success-border: #059669;
	--agy-toast-info-bg: #1e3a8a;
	--agy-toast-info-text: #93c5fd;
	--agy-toast-info-border: #3b82f6;
	--agy-toast-warn-bg: #451a03;
	--agy-toast-warn-text: #fde68a;
	--agy-toast-warn-border: #d97706;
	--agy-toast-error-bg: #450a0a;
	--agy-toast-error-text: #fca5a5;
	--agy-toast-error-border: #dc2626;

	/* Auth Modal / Box */
	--agy-auth-box-bg: #0f223a;
	--agy-auth-box-border: #3b82f6;

	/* Segment control */
	--agy-seg-group-bg: var(--dsw-alias-bg-layer-1, #0f172a);
	--agy-seg-group-border: var(--dsw-alias-border-l2, #334155);
	--agy-seg-btn-text: var(--dsw-alias-label-secondary, #94a3b8);
	--agy-seg-btn-active-bg: var(--dsw-alias-state-business-primary, #2563eb);
	--agy-seg-btn-active-text: #ffffff;
	--agy-seg-danger-bg: #7f1d1d;
	--agy-seg-danger-text: #fca5a5;
	--agy-seg-danger-border: #ef4444;
}

.agy-spinner {
	display: inline-block;
	width: 11px;
	height: 11px;
	border: 1.5px solid currentColor;
	border-top-color: transparent;
	border-radius: 50%;
	animation: agy-spin 0.75s linear infinite;
	vertical-align: middle;
	margin-right: 4px;
	flex-shrink: 0;
	box-sizing: border-box;
}
.agy-btn > .agy-spinner {
	margin-right: 0;
}
.agy-pulse-dot {
	display: inline-block;
	width: 8px;
	height: 8px;
	border-radius: 50%;
}
.agy-live-dot {
	display: inline-block;
	width: 5.5px;
	height: 5.5px;
	border-radius: 50%;
	flex-shrink: 0;
	animation: agy-live-pulse 2s ease-in-out infinite;
}
.agy-card-hover {
	contain: layout style;
	min-height: 112px;
	transition: border-color 0.22s ease, box-shadow 0.26s ease, background 0.26s ease, opacity 0.26s ease, transform 0.42s cubic-bezier(0.22, 1.24, 0.36, 1);
}
html:not(.agy-scrolling) .agy-card-hover:hover {
	border-color: var(--agy-card-accent, var(--agy-border-card-primary, #3b82f6)) !important;
}
.agy-drag-item {
	min-width: 0;
	display: flex;
	flex-direction: column;
	transition: opacity 0.26s ease, transform 0.5s cubic-bezier(0.22, 1.28, 0.36, 1);
}
.agy-drag-item > .agy-card-hover {
	margin-bottom: 0 !important;
	flex: 1 1 auto;
}
.agy-drag-item[data-can-drag="true"] .agy-card-header {
	cursor: grab;
	user-select: none;
	touch-action: pan-y;
}
.agy-drag-item[data-can-drag="true"] .agy-card-header:active {
	cursor: grabbing;
}
.agy-drag-item[data-dragging="true"] > .agy-card-hover {
	opacity: 0.38;
	transform: scale(0.972);
	border-style: dashed !important;
	border-color: var(--dsw-alias-state-business-primary, #3b82f6) !important;
	background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b82f6) 6%, var(--agy-bg-card)) !important;
}
.agy-drag-ghost-wrap {
	position: fixed;
	z-index: 2147483000;
	pointer-events: none;
	margin: 0;
	will-change: transform;
}
.agy-drag-ghost-card {
	margin: 0 !important;
	width: 100%;
	height: 100%;
	box-sizing: border-box;
	transform-origin: center center;
	transition: transform 0.28s cubic-bezier(0.22, 1.28, 0.36, 1), box-shadow 0.28s ease, opacity 0.22s ease, border-color 0.22s ease;
}
.agy-drag-ghost-card[data-lifted="true"] {
	transform: scale(1.028);
	opacity: 0.96;
	border-color: var(--dsw-alias-state-business-primary, #3b82f6) !important;
	box-shadow: 0 20px 44px -10px rgba(15, 23, 42, 0.34), 0 8px 18px -6px rgba(59, 130, 246, 0.22);
}

.agy-btn {
	transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease, opacity 0.12s ease;
	user-select: none;
}
.agy-btn:hover:not(:disabled) {
	opacity: 0.9;
}
.agy-btn:active:not(:disabled) {
	opacity: 0.78;
}

.agy-progress-fill {
	transition: width 0.4s cubic-bezier(0.16, 1, 0.3, 1);
}
@keyframes agy-shimmer {
	0% { background-position: 200% 0; }
	100% { background-position: -200% 0; }
}
.agy-shimmer-track {
	position: relative;
	overflow: hidden;
	/* No contain: paint / transform: translateZ(0) / isolation: isolate here:
	   forcing GPU layer promotion on quota tracks inside a scrolling settings
	   menu/modal triggers Chromium/Electron backing-layer drop flicker. */
}
.agy-shimmer-track::after {
	content: '';
	position: absolute;
	top: 0; left: 0; right: 0; bottom: 0;
	background: linear-gradient(90deg, transparent 0%, rgba(255, 255, 255, 0.22) 50%, transparent 100%);
	background-size: 200% 100%;
	/* Paint-only background-position sweep avoids per-bar GPU transform layer
	   promotion/teardown during quota refreshes and page scrolls; also no
	   will-change: transform so no idle compositor layer is pinned. */
	animation: agy-shimmer 1.8s infinite ease-in-out;
	pointer-events: none;
}
.agy-console {
	max-width: 100%;
	box-sizing: border-box;
	overflow-x: clip;
	overflow-clip-margin: 10px;
	overflow-anchor: none;
	padding: 0 4px 4px 4px;
}
.agy-console *, .agy-console *::before, .agy-console *::after {
	box-sizing: border-box;
}
/* Settings row: label absorbs squeeze with ellipsis; right controls wrap before overflowing. */
.agy-row { min-width: 0; }
.agy-row > :first-child { min-width: 0; overflow: hidden; }
.agy-row > :last-child { max-width: 100%; }

.agy-submodel-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: 4px 8px;
	font-size: 11px;
	border-radius: 5px;
	background: var(--agy-bg-subbox);
	border: 1px solid var(--agy-border-box);
	margin: 2px 0;
	color: var(--agy-text-primary);
}

/* Native dropdowns: the closed control carries inline colours, but the popup
   list follows color-scheme, so mirror the shell theme here too. */
select.agy-select { color-scheme: light; }
body[data-ds-dark-theme] select.agy-select { color-scheme: dark; }

@media (prefers-reduced-motion: reduce) {
	.agy-spinner,
	.agy-live-dot,
	.agy-shimmer-track::after {
		animation: none !important;
	}
}

${RESPONSIVE_CSS}
`;
