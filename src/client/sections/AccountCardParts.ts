// Sub-renderers split out of AccountsPanel.ts to keep account card assembly
// within the module line budget while preserving shared card/editor behavior.

import type { AccountModelDisplayItem } from '../../common/account-models.ts';
import type { AccountPoolData, ManagedAccount } from '../../common/pool-types.ts';
import type { QuotaFamily } from '../../common/quota-bench.ts';
import type { WarmupAccountState } from '../../common/warmup-types.ts';
import { effortLabel } from '../../common/reasoning.ts';
import { h } from '../react.ts';
import { uiIcon } from '../icons.ts';
import { Button } from '../ui/Button.ts';
import { Spinner } from '../ui/Spinner.ts';
import { renderInlineEditor } from './inline-editor.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { formatQuotaWindow } from './QuotaPanel.ts';

export interface AccountsPanelHandlers {
	moveAccount: (accId: string, delta: number) => Promise<void>;
	setActiveAccount: (id: string, family?: QuotaFamily) => Promise<void>;
	beginReauth?: (acc: ManagedAccount) => Promise<void>;
	removeAccount: (id: string, alias: string) => Promise<void>;
	toggleAccountEnabled: (acc: ManagedAccount) => Promise<void>;
	refreshQuota: (id?: string) => Promise<void>;
	warmupAccount: (id?: string) => Promise<void>;
	saveProxy: (id: string) => Promise<void>;
	saveAlias: (id: string) => Promise<void>;
	clearCooldown: (id?: string, family?: QuotaFamily) => Promise<void>;
}

export function renderActionButtons(t: Translator, acc: ManagedAccount, ctx: {
	isEditingProxy: boolean;
	isAuthRequired: boolean;
	isSyncing: boolean;
	isWarming: boolean;
	isWarmupQueued?: boolean;
	displayAlias: string;
	showRemove: boolean;
	pool: AccountPoolData | undefined;
	loadingAction: string | null;
	accountActionBusy: (acc: ManagedAccount, action: string) => boolean;
	handlers: AccountsPanelHandlers;
	setEditingProxyId: (id: string | null) => void;
}): unknown {
	const { isEditingProxy, isAuthRequired, isSyncing, isWarming, isWarmupQueued = false, displayAlias, showRemove, pool, loadingAction, accountActionBusy, handlers, setEditingProxyId } = ctx;
	const effectiveProxy = acc.proxyUrl || pool?.systemProxy;
	return h('div', {
		className: 'agy-card-actions',
		style: { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap', maxWidth: '100%', flexShrink: 0 },
	},
		h(Button, {
			variant: acc.enabled ? 'default' : 'primary', size: 'sm', className: 'agy-btn',
			style: { gap: '3px', fontSize: '11px', padding: '1px 6px', height: '22px' },
			title: acc.enabled ? t('account.disableTitle') : t('account.enableTitle'),
			disabled: accountActionBusy(acc, 'enable'),
			onClick: () => void handlers.toggleAccountEnabled(acc),
		}, ...(loadingAction === `enable:${acc.id}`
			? [Spinner(), acc.enabled ? t('account.disable') : t('account.enable')]
			: [uiIcon('power', 10, acc.enabled ? 'var(--agy-text-secondary)' : '#ffffff'), ` ${acc.enabled ? t('account.disable') : t('account.enable')}`])),
		h(Button, {
			variant: 'default', size: 'sm', className: 'agy-btn',
			style: { gap: '3px', fontSize: '11px', padding: '1px 6px', height: '22px', justifyContent: 'center' },
			title: t('account.syncTitle'),
			disabled: isSyncing,
			onClick: () => void handlers.refreshQuota(acc.id),
		}, ...(isSyncing ? [Spinner(), t('account.syncing')] : [uiIcon('refresh', 10), ` ${t('account.sync')}`])),
		// Re-login is ALWAYS available (not only after an auth failure): the user
		// may want to re-authenticate a healthy account, switch its Google
		// identity, or refresh a token that Google revoked server-side.
		handlers.beginReauth ? h(Button, {
			variant: isAuthRequired ? 'primary' : 'default', size: 'sm', className: 'agy-btn',
			style: { gap: '3px', fontSize: '11px', padding: '1px 6px', height: '22px' },
			title: t('account.reauthTitle'),
			disabled: accountActionBusy(acc, 'reauth'),
			onClick: () => void handlers.beginReauth!(acc),
		}, ...(loadingAction === `reauth:${acc.id}` ? [Spinner(), t('account.reauthing')] : [uiIcon('externalLink', 10, isAuthRequired ? '#ffffff' : 'var(--agy-text-secondary)'), ` ${t('account.reauth')}`])) : null,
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
		h(Button, {
			variant: isEditingProxy ? 'primary' : 'default', size: 'sm', className: 'agy-btn',
			style: { gap: '3px', fontSize: '11px', padding: '1px 6px', height: '22px' },
			title: effectiveProxy || t('proxy.placeholder'),
			disabled: accountActionBusy(acc, 'proxy'),
			onClick: () => setEditingProxyId(isEditingProxy ? null : acc.id),
		}, uiIcon('globe', 10), ` ${t('proxy.button')}`),
		(showRemove ? h(Button, {
			variant: 'danger', size: 'sm', className: 'agy-btn',
			style: { padding: '1px 6px', fontSize: '11px', height: '22px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
			title: t('account.removeTitle'),
			'aria-label': t('account.removeTitle'),
			disabled: accountActionBusy(acc, 'remove'),
			onClick: () => void handlers.removeAccount(acc.id, displayAlias),
		}, loadingAction === `remove:${acc.id}` ? Spinner() : uiIcon('trash', 11, 'var(--agy-danger-text)')) : null),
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

export function renderCardWarmupNote(
	t: Translator,
	state: WarmupAccountState | undefined,
	inLastRun: boolean,
): unknown {
	if (!state?.lastStatus) return null;
	if ((state.lastStatus === 'ok' || state.lastStatus === 'skipped') && !inLastRun) return null;
	const isFailed = state.lastStatus === 'failed';
	const isOk = state.lastStatus === 'ok';
	const rawErr = state.lastError?.trim() ?? '';
	const compactErr = rawErr.length > 76 ? `${rawErr.slice(0, 75)}…` : rawErr;
	const label = isFailed
		? (compactErr ? t('warmup.cardFailedWithError', { error: compactErr }) : t('warmup.cardFailed'))
		: isOk
			? t('warmup.cardOk')
			: t('warmup.cardSkipped', { reason: state.skipReason || '-' });
	const toneText = isFailed
		? 'var(--agy-quota-low-text)'
		: isOk
			? 'var(--agy-quota-high-text)'
			: 'var(--agy-text-secondary)';
	const toneBg = isFailed
		? 'var(--agy-quota-low-bg)'
		: isOk
			? 'var(--agy-quota-high-bg)'
			: 'var(--agy-bg-subbox)';
	const toneBorder = isFailed
		? 'var(--agy-quota-low-border)'
		: isOk
			? 'var(--agy-quota-high-border)'
			: 'var(--agy-border-box)';
	return h('div', {
		key: 'agy-card-warmup-note',
		className: `agy-card-warmup-note agy-card-warmup-${state.lastStatus}`,
		title: rawErr || label,
		style: {
			display: 'flex',
			alignItems: 'center',
			gap: '5px',
			margin: '2px 0 5px 0',
			padding: '3px 7px',
			borderRadius: '6px',
			fontSize: '10.5px',
			fontWeight: 600,
			color: toneText,
			background: toneBg,
			border: `1px solid ${toneBorder}`,
			wordBreak: 'break-word',
		},
	},
		uiIcon(isFailed ? 'alert' : isOk ? 'check' : 'flame', 10, toneText),
		h('span', null, label),
	);
}
