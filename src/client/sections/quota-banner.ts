// Shared remaining-duration formatter and dismissible quota-unavailable banner.
// Extracted from QuotaPanel.ts so duration formatting stays unified across all
// credential cards and the module remains within the line budget.

import { bindVerificationAccountHint } from '../../common/action-url.ts';
import type { ManagedAccount } from '../../common/pool-types.ts';
import type { AgyLocaleKey } from '../locales.ts';
import { uiIcon } from '../icons.ts';
import { h, useState } from '../react.ts';

/**
 * Format a remaining millisecond span using the shared localized units
 * (`X天 Y小时` / `X小时 Y分钟` / `X分钟`), omitting zero trailing units.
 */
export function formatRemainingDuration(
	t: (key: AgyLocaleKey) => string,
	diffMs: number,
): string {
	const totalMins = Math.max(1, Math.ceil(diffMs / 60_000));
	const days = Math.floor(totalMins / 1440);
	const hours = Math.floor((totalMins % 1440) / 60);
	const mins = totalMins % 60;
	if (days > 0) {
		return hours > 0
			? `${days}${t('duration.day')} ${hours}${t('duration.hour')}`
			: `${days}${t('duration.day')}`;
	}
	if (hours > 0) {
		return mins > 0
			? `${hours}${t('duration.hour')} ${mins}${t('duration.minute')}`
			: `${hours}${t('duration.hour')}`;
	}
	return `${mins}${t('duration.minute')}`;
}

/** Short absolute stamp for "this data is from …" notes (past tense). */
export function formatSnapshotStamp(ms: number): string {
	const d = new Date(ms);
	const hh = d.getHours().toString().padStart(2, '0');
	const mm = d.getMinutes().toString().padStart(2, '0');
	return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

function CopyVerifyLinkButton(props: {
	t: (key: AgyLocaleKey, vars?: Record<string, string | number>) => string;
	url: string;
	toneText: string;
}): unknown {
	const { t, url, toneText } = props;
	const [copied, setCopied] = useState(false);
	const copy = () => {
		const clip = (globalThis as { navigator?: { clipboard?: { writeText(text: string): Promise<void> } } }).navigator?.clipboard;
		if (!clip) return;
		void clip.writeText(url).then(() => {
			setCopied(true);
			setTimeout(() => setCopied(false), 1800);
		}).catch(() => undefined);
	};
	return h('button', {
		type: 'button',
		onClick: copy,
		title: t('quota.copyVerifyLink'),
		style: {
			background: 'transparent',
			border: `1px solid ${toneText}`,
			borderRadius: '4px',
			color: toneText,
			cursor: 'pointer',
			fontSize: '10px',
			fontWeight: 600,
			lineHeight: 1.2,
			padding: '1px 5px',
		},
	}, copied ? t('quota.verifyLinkCopied') : t('quota.copyVerifyLink'));
}

const DISMISSED_QUOTA_KEY = 'dsh-agy-link:dismissed-quota-warns';
const dismissedQuotaWarnKeys = new Set<string>();
let dismissedQuotaHydrated = false;

function loadDismissedQuotaKeys(): void {
	if (dismissedQuotaHydrated) return;
	dismissedQuotaHydrated = true;
	try {
		const raw = (globalThis as { localStorage?: { getItem(k: string): string | null } }).localStorage?.getItem(DISMISSED_QUOTA_KEY);
		if (!raw) return;
		const arr = JSON.parse(raw);
		if (Array.isArray(arr)) {
			for (const item of arr) if (typeof item === 'string') dismissedQuotaWarnKeys.add(item);
		}
	} catch {
		return;
	}
}

function saveDismissedQuotaKey(sig: string): void {
	dismissedQuotaWarnKeys.add(sig);
	try {
		const list = Array.from(dismissedQuotaWarnKeys).slice(-60);
		(globalThis as { localStorage?: { setItem(k: string, v: string): void } }).localStorage?.setItem(DISMISSED_QUOTA_KEY, JSON.stringify(list));
	} catch {
		return;
	}
}

export function isWarningDismissed(sig: string): boolean {
	loadDismissedQuotaKeys();
	return dismissedQuotaWarnKeys.has(sig);
}

export function dismissWarning(sig: string): void {
	saveDismissedQuotaKey(sig);
}

export function DismissBannerButton(props: {
	label: string;
	toneText: string;
	onDismiss: () => void;
}): unknown {
	const { label, toneText, onDismiss } = props;
	return h('button', {
		type: 'button',
		onClick: onDismiss,
		title: label,
		'aria-label': label,
		style: {
			display: 'inline-flex',
			alignItems: 'center',
			justifyContent: 'center',
			flexShrink: 0,
			width: '18px',
			height: '18px',
			margin: '-1px -2px -1px 0',
			padding: 0,
			border: 'none',
			borderRadius: '4px',
			background: 'transparent',
			color: toneText,
			opacity: 0.65,
			cursor: 'pointer',
		},
	}, uiIcon('x', 11, toneText));
}

function QuotaUnavailableBanner(props: {
	t: (key: AgyLocaleKey, vars?: Record<string, string | number>) => string;
	acc: ManagedAccount;
	sig: string;
}): unknown {
	const { t, acc, sig } = props;
	const [dismissed, setDismissed] = useState(() => dismissedQuotaWarnKeys.has(sig));
	const state = acc.quotaUnavailable;
	if (!state || dismissed) return null;
	const stamps = Object.values(acc.quotas).map((q) => q?.updatedAt ?? 0).filter((ts) => ts > 0);
	const oldest = stamps.length > 0 ? Math.min(...stamps) : 0;
	// The 5h reading only counts as evidence while it is NEWER than the refusal.
	const has5hEvidence = Object.values(acc.quotas).some(
		(q) => typeof q?.remainingFraction === 'number' && (q?.updatedAt ?? 0) > state.since,
	);
	const reasonKey = state.reason === 'no_summary_access' && has5hEvidence
		? 'quota.unavailable.no_summary_access_paid'
		: `quota.unavailable.${state.reason}`;
	const reason = t(reasonKey as AgyLocaleKey);
	const isCritical = state.reason === 'validation_required' || state.reason === 'tos_violation';
	const toneText = isCritical ? 'var(--agy-quota-low-text)' : 'var(--agy-quota-med-text)';
	const toneBg = isCritical ? 'var(--agy-quota-low-bg)' : 'var(--agy-quota-med-bg)';
	const toneBorder = isCritical ? 'var(--agy-quota-low-border)' : 'var(--agy-quota-med-border)';
	const rawActionUrl = typeof state.actionUrl === 'string' && state.actionUrl.startsWith('https://') ? state.actionUrl : undefined;
	const actionUrl = rawActionUrl ? bindVerificationAccountHint(rawActionUrl, acc.email) : undefined;
	const dismiss = (): void => {
		saveDismissedQuotaKey(sig);
		setDismissed(true);
	};
	return h('div', {
		key: 'agy-quota-unavailable',
		style: {
			display: 'flex',
			alignItems: 'flex-start',
			justifyContent: 'space-between',
			gap: '6px',
			margin: '2px 0 6px 0',
			padding: '5px 8px',
			borderRadius: '6px',
			fontSize: '11px',
			lineHeight: 1.4,
			color: toneText,
			background: toneBg,
			border: `1px solid color-mix(in srgb, ${toneBorder} 75%, transparent)`,
		},
	},
		h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '5px', flex: 1, minWidth: 0, flexWrap: 'wrap' } },
			h('span', { style: { marginTop: '2px', display: 'inline-flex', flexShrink: 0 } }, uiIcon('alert', 11, toneText)),
			h('span', { style: { fontWeight: 600 } }, `${t('quota.unavailableTitle')} · ${reason}`),
			actionUrl
				? h('a', {
					href: actionUrl,
					target: '_blank',
					rel: 'noopener noreferrer',
					style: { color: toneText, textDecoration: 'underline', fontWeight: 700 },
				}, t('quota.verifyNow'))
				: null,
			actionUrl
				? h(CopyVerifyLinkButton, { t, url: actionUrl, toneText })
				: null,
			oldest > 0
				? h('span', { style: { fontWeight: 400, opacity: 0.78 } }, t('quota.unavailableSince', { time: formatSnapshotStamp(oldest) }))
				: null,
		),
		h(DismissBannerButton, { label: t('quota.dismissWarning'), toneText, onDismiss: dismiss }),
	);
}

/**
 * Dismissible warning banner for an account whose last quota refresh produced
 * no authoritative snapshot. Dismissal is keyed by account + reason + timestamp
 * so a new failure reappears automatically.
 */
export function renderQuotaUnavailableNote(
	t: (key: AgyLocaleKey, vars?: Record<string, string | number>) => string,
	acc: ManagedAccount,
): unknown {
	const state = acc.quotaUnavailable;
	if (!state) return null;
	loadDismissedQuotaKeys();
	const sig = `${acc.id}:${state.reason}:${state.since}`;
	if (dismissedQuotaWarnKeys.has(sig)) return null;
	return h(QuotaUnavailableBanner, { t, acc, sig });
}

/** Test-only helper to reset the in-memory dismissed warning set. */
export function resetDismissedQuotaWarningsForTest(): void {
	dismissedQuotaWarnKeys.clear();
	dismissedQuotaHydrated = false;
}
