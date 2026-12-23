// Sub-renderers split out of AccountsPanel.ts to keep account card assembly
// within the module line budget while preserving shared card/editor behavior.

import type { AccountModelDisplayItem } from '../../common/account-models.ts';
import type { AccountPoolData, ManagedAccount } from '../../common/pool-types.ts';
import { isFamilyCooling, type QuotaFamily } from '../../common/quota-bench.ts';
import type { WarmupAccountState } from '../../common/warmup-types.ts';
import { effortLabel } from '../../common/reasoning.ts';
import { h, useState } from '../react.ts';
import { S } from '../styles.ts';
import { uiIcon } from '../icons.ts';
import { Button } from '../ui/Button.ts';
import { Spinner } from '../ui/Spinner.ts';
import { renderInlineEditor } from './inline-editor.ts';
import { DismissBannerButton, dismissWarning, isWarningDismissed } from './quota-banner.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { formatQuotaWindow } from './QuotaPanel.ts';
import { AccountOverflowMenu, type AccountsPanelHandlers } from './AccountOverflowMenu.ts';

export type { AccountsPanelHandlers };

export const FAMILY_DISPLAY_NAME: Record<QuotaFamily, string> = {
	google: 'Gemini',
	argon: 'Argon',
	anthropic: 'Claude',
	openai: 'GPT-OSS',
};

export function renderCollapsedHints(opts: {
	t: Translator;
	acc: ManagedAccount;
	hasClaude: boolean;
	hasOpenAi: boolean;
	isExpanded: boolean;
	now: number;
	lowQuotaCooldown?: boolean;
}): unknown[] {
	const { t, acc, hasClaude, hasOpenAi, isExpanded, now, lowQuotaCooldown = false } = opts;
	if (isExpanded) return [];
	const collapsed = (['anthropic', 'openai'] as const).filter((f) => (f === 'anthropic' ? hasClaude : hasOpenAi));
	const cooling = collapsed.filter((f) => isFamilyCooling(acc, f, now, lowQuotaCooldown)).map((f) => FAMILY_DISPLAY_NAME[f]);
	return cooling.length > 0
		? [h('span', { key: 'c-cool', style: { color: 'var(--agy-status-warn, #f59e0b)', fontWeight: 700 } }, t('account.collapsedCoolingHint', { families: cooling.join(', ') }))]
		: [];
}

export function renderActionButtons(t: Translator, acc: ManagedAccount, ctx: {
	accIndex: number;
	unifiedIndex?: number;
	unifiedTotal?: number;
	accounts: ManagedAccount[];
	isEditingProxy: boolean;
	isEditingAlias: boolean;
	isAuthRequired: boolean;
	isSyncing: boolean;
	isWarming: boolean;
	isWarmupQueued?: boolean;
	displayAlias: string;
	pool: AccountPoolData | undefined;
	loadingAction: string | null;
	accountActionBusy: (acc: ManagedAccount, action: string) => boolean;
	handlers: AccountsPanelHandlers;
	setEditingProxyId: (id: string | null) => void;
	setEditingAliasId: (id: string | null) => void;
}): unknown {
	const {
		accIndex, unifiedIndex, unifiedTotal, accounts, isEditingProxy, isEditingAlias, isAuthRequired, isSyncing,
		isWarming, isWarmupQueued = false, displayAlias, pool, loadingAction, accountActionBusy,
		handlers, setEditingProxyId, setEditingAliasId,
	} = ctx;
	return h('div', {
		className: 'agy-card-actions',
		style: { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'nowrap', maxWidth: '100%', flexShrink: 0 },
	},
		!acc.enabled ? h(Button, {
			variant: 'primary', size: 'sm', className: 'agy-btn',
			style: { gap: '4px', fontSize: '11px', padding: '1px 7px', height: '22px', display: 'inline-flex', alignItems: 'center' },
			disabled: accountActionBusy(acc, 'enable'),
			onClick: () => void handlers.toggleAccountEnabled(acc),
		}, ...(loadingAction === `enable:${acc.id}` ? [Spinner(), t('account.enable')] : [t('account.enable')])) : null,
		isAuthRequired && handlers.beginReauth ? h(Button, {
			variant: 'primary', size: 'sm', className: 'agy-btn',
			style: { gap: '3px', fontSize: '11px', padding: '1px 6px', height: '22px' },
			title: t('account.reauthTitle'),
			disabled: accountActionBusy(acc, 'reauth'),
			onClick: () => void handlers.beginReauth!(acc),
		}, ...(loadingAction === `reauth:${acc.id}` ? [Spinner(), t('account.reauthing')] : [uiIcon('externalLink', 10, '#ffffff'), ` ${t('account.reauth')}`])) : null,
		h(Button, {
			variant: 'default', size: 'sm', className: 'agy-btn',
			style: { gap: '3px', fontSize: '11px', padding: '1px 6px', height: '22px', justifyContent: 'center' },
			title: t('account.syncTitle'),
			disabled: isSyncing,
			onClick: () => void handlers.refreshQuota(acc.id),
		}, ...(isSyncing ? [Spinner(), t('account.syncing')] : [uiIcon('refresh', 10), ` ${t('account.sync')}`])),
		acc.enabled && !isAuthRequired ? h(Button, {
			variant: 'default', size: 'sm', className: 'agy-btn',
			style: { gap: '3px', fontSize: '11px', padding: '1px 6px', height: '22px', justifyContent: 'center' },
			title: isWarmupQueued ? t('account.warmupQueuedTitle') : t('account.warmupTitle'),
			disabled: isWarming || isWarmupQueued,
			onClick: () => void handlers.warmupAccount(acc.id),
		}, ...(isWarming
			? [Spinner(), t('account.warmingUp')]
			: isWarmupQueued
				? [uiIcon('flame', 10, 'var(--agy-text-tertiary)'), ` ${t('account.warmupQueued')}`]
				: [uiIcon('flame', 10, 'var(--agy-status-warm, #f97316)'), ` ${t('account.warmup')}`])) : null,
		h(AccountOverflowMenu, {
			t, acc, accIndex,
			...(unifiedIndex !== undefined ? { unifiedIndex } : {}),
			...(unifiedTotal !== undefined ? { unifiedTotal } : {}),
			accounts, pool, displayAlias, isEditingProxy, isEditingAlias,
			loadingAction, accountActionBusy, handlers, setEditingProxyId, setEditingAliasId,
		}),
	);
}

export function renderChildModels(t: Translator, childModels: readonly AccountModelDisplayItem[]): unknown {
	return h('div', {
		style: {
			marginTop: '6px',
			paddingTop: '6px',
			borderTop: '1px solid var(--agy-border-box)',
		},
	},
		h('div', { style: { color: 'var(--agy-text-secondary)', marginBottom: '6px', fontWeight: 600, fontSize: '11px' } }, `${t('account.models')} (${childModels.length})`),
		childModels.map((model) => {
			const hasPct = typeof model.remainingFraction === 'number';
			const pct = hasPct ? Math.round((model.remainingFraction ?? 0) * 100) : null;
			const w = formatQuotaWindow(t, model.resetTime);
			const pColor = pct === null ? 'var(--agy-text-secondary)' : pct <= 20 ? 'var(--agy-quota-low-text)' : pct <= 50 ? 'var(--agy-quota-med-text)' : 'var(--agy-quota-high-text)';
			const effortTag = model.efforts.length > 0 ? model.efforts.map(effortLabel).join('/') : '';
			return h('div', { key: `${model.family}-${model.id}`, className: 'agy-submodel-row' },
				h('div', { key: 'left', style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flexWrap: 'wrap', flex: '1 1 140px' } },
					h('span', { key: 'label', style: { fontWeight: 500, color: 'var(--agy-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }, title: `[${model.familyLabel}] ${model.name}` }, `[${model.familyLabel}] ${model.name}`),
					effortTag ? h('span', { key: 'efforts', style: { color: 'var(--agy-text-tertiary)', fontSize: '10px' } }, effortTag) : null,
				),
				h('div', { key: 'right', style: { display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 } },
					pct !== null ? h('span', { key: 'pct', style: { color: pColor, fontWeight: 700 } }, `${pct}%`) : null,
					w.resetText ? h('span', { key: 'reset', style: { color: 'var(--agy-text-tertiary)', fontSize: '10.5px' } }, `↻ ${w.resetText}`) : null,
				),
			);
		}),
	);
}

export function renderAliasEditor(
	t: Translator,
	acc: ManagedAccount,
	aliasInputs: Record<string, string>,
	setAliasInputs: (next: Record<string, string>) => void,
	setEditingAliasId: (id: string | null) => void,
	displayAlias: string,
	accountActionBusy: (acc: ManagedAccount, action: string) => boolean,
	handlers: AccountsPanelHandlers,
): unknown {
	return renderInlineEditor(t, {
		key: 'alias-body',
		value: aliasInputs[acc.id] ?? displayAlias,
		placeholder: t('account.renamePlaceholder'),
		ariaLabel: t('aria.aliasInput'),
		saveLabel: t('proxy.save'),
		cancelLabel: t('cancel'),
		busy: accountActionBusy(acc, 'alias'),
		onChange: (next) => setAliasInputs({ ...aliasInputs, [acc.id]: next }),
		onSave: () => void handlers.saveAlias(acc.id),
		onCancel: () => setEditingAliasId(null),
	});
}

export function renderProxyEditor(
	t: Translator,
	acc: ManagedAccount,
	pool: AccountPoolData | undefined,
	proxyInputs: Record<string, string>,
	setProxyInputs: (next: Record<string, string>) => void,
	setEditingProxyId: (id: string | null) => void,
	accountActionBusy: (acc: ManagedAccount, action: string) => boolean,
	handlers: AccountsPanelHandlers,
): unknown {
	return renderInlineEditor(t, {
		key: 'proxy-body',
		value: proxyInputs[acc.id] ?? acc.proxyUrl ?? '',
		placeholder: pool?.systemProxy ? `${t('proxy.placeholder')} (${pool.systemProxy})` : t('proxy.placeholder'),
		ariaLabel: t('aria.proxyInput'),
		saveLabel: t('proxy.save'),
		cancelLabel: t('cancel'),
		busy: accountActionBusy(acc, 'proxy'),
		onChange: (next) => setProxyInputs({ ...proxyInputs, [acc.id]: next }),
		onSave: () => void handlers.saveProxy(acc.id),
		onCancel: () => setEditingProxyId(null),
	});
}

function CardWarmupFailedBanner(props: {
	t: Translator;
	state: WarmupAccountState;
	sig: string;
}): unknown {
	const { t, state, sig } = props;
	const [dismissed, setDismissed] = useState(() => isWarningDismissed(sig));
	if (dismissed) return null;
	const rawErr = state.lastError?.trim() ?? '';
	const compactErr = rawErr.length > 76 ? `${rawErr.slice(0, 75)}…` : rawErr;
	const label = compactErr ? t('warmup.cardFailedWithError', { error: compactErr }) : t('warmup.cardFailed');
	const toneText = 'var(--agy-quota-low-text)';
	return h('div', {
		key: 'agy-card-warmup-note',
		className: 'agy-card-warmup-note agy-card-warmup-failed',
		title: rawErr || label,
		style: {
			display: 'flex',
			alignItems: 'flex-start',
			justifyContent: 'space-between',
			gap: '6px',
			minWidth: 0,
			margin: '2px 0 5px 0',
			padding: '4px 8px',
			borderRadius: '6px',
			fontSize: '10.5px',
			fontWeight: 500,
			lineHeight: 1.4,
			color: toneText,
			background: 'var(--agy-quota-low-bg)',
			border: '1px solid color-mix(in srgb, var(--agy-quota-low-border) 75%, transparent)',
			wordBreak: 'break-word',
		},
	},
		h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '5px', flex: 1, minWidth: 0 } },
			h('span', { style: { marginTop: '2px', display: 'inline-flex', flexShrink: 0 } }, uiIcon('alert', 10, toneText)),
			h('span', null, label),
		),
		h(DismissBannerButton, {
			label: t('quota.dismissWarning'),
			toneText,
			onDismiss: () => {
				dismissWarning(sig);
				setDismissed(true);
			},
		}),
	);
}

export function renderCardWarmupNote(
	t: Translator,
	state: WarmupAccountState | undefined,
	accId?: string,
): unknown {
	if (state?.lastStatus !== 'failed') return null;
	const sig = `warmup:${accId ?? 'unknown'}:${state.lastAt ?? 0}:${(state.lastError ?? '').slice(0, 64)}`;
	if (isWarningDismissed(sig)) return null;
	return h(CardWarmupFailedBanner, { t, state, sig });
}

export function renderBankedResetsBar(
	t: Translator,
	acc: ManagedAccount,
	loadingAction: string | null,
	handlers: AccountsPanelHandlers,
): unknown {
	const resets = (acc.bankedResets ?? []).filter((r) => (r.remainingCount ?? 0) > 0 || r.claimable === true);
	if (resets.length === 0) return null;
	return h('div', {
		key: 'agy-banked-resets',
		style: {
			display: 'flex',
			flexWrap: 'wrap',
			alignItems: 'center',
			justifyContent: 'space-between',
			gap: '6px',
			margin: '2px 0 5px 0',
			padding: '4px 7px',
			borderRadius: '6px',
			background: 'var(--agy-bg-subbox)',
			border: '1px solid var(--agy-border-box)',
			fontSize: '11px',
		},
	},
		...resets.map((r) => {
			const busy = loadingAction === `claimReset:${acc.id}:${r.resetId}`;
			const label = r.displayLabel || t('account.resetCardDefault');
			const countText = r.remainingCount !== undefined ? ` ×${r.remainingCount}` : '';
			return h('div', {
				key: r.resetId,
				style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flex: '1 1 180px' },
			},
				h('span', { style: { color: 'var(--agy-text-primary)', fontWeight: 600 } }, `${label}${countText}`),
				handlers.claimResetCard ? h(Button, {
					variant: 'default',
					size: 'sm',
					className: 'agy-btn',
					style: { height: '20px', padding: '1px 7px', fontSize: '10.5px' },
					disabled: busy || r.claimable === false,
					title: r.claimable === false ? (r.ineligibleReason || t('account.resetIneligible')) : t('account.resetClaimTitle'),
					onClick: () => void handlers.claimResetCard!(acc.id, r.resetId),
				}, ...(busy ? [Spinner(), t('account.resetClaim')] : [uiIcon('zap', 10), ` ${t('account.resetClaim')}`])) : null,
			);
		}),
	);
}
