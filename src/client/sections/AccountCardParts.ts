// Sub-renderers split out of AccountsPanel.ts to keep account card assembly
// within the module line budget while preserving shared card/editor behavior.

import type { AccountModelDisplayItem } from '../../common/account-models.ts';
import type { AccountPoolData, ManagedAccount } from '../../common/pool-types.ts';
import { isFamilyCooling, type QuotaFamily } from '../../common/quota-bench.ts';
import type { WarmupAccountState } from '../../common/warmup-types.ts';
import { effortLabel } from '../../common/reasoning.ts';
import { h } from '../react.ts';
import { S } from '../styles.ts';
import { uiIcon } from '../icons.ts';
import { Button } from '../ui/Button.ts';
import { Spinner } from '../ui/Spinner.ts';
import { renderInlineEditor } from './inline-editor.ts';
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

export function renderActiveFamilyPill(
	t: Translator,
	pinnedFamilies: readonly QuotaFamily[],
	predictedFamilies: readonly QuotaFamily[],
): unknown {
	if (pinnedFamilies.length > 0) {
		const families = pinnedFamilies.map((f) => FAMILY_DISPLAY_NAME[f]).join(' / ');
		return h('span', {
			title: t('account.activeFamiliesTitle', { families }),
			style: {
				...S.badgeTag!,
				background: 'rgba(37, 99, 235, 0.12)',
				color: 'var(--dsw-alias-state-business-primary, #2563eb)',
				border: '1px solid rgba(59, 130, 246, 0.45)',
				gap: '3px',
				fontSize: '10px',
				fontWeight: 700,
				padding: '1px 6px',
				whiteSpace: 'nowrap',
			},
		}, uiIcon('zap', 10, 'var(--dsw-alias-state-business-primary, #2563eb)'), t('account.activeFamiliesBadge', { families }));
	}
	if (predictedFamilies.length > 0) {
		const families = predictedFamilies.map((f) => FAMILY_DISPLAY_NAME[f]).join(' / ');
		return h('span', {
			title: t('account.predictedFamiliesTitle', { families }),
			style: {
				...S.badgeTag!,
				background: 'rgba(139, 92, 246, 0.10)',
				color: '#8b5cf6',
				border: '1px dashed rgba(139, 92, 246, 0.45)',
				fontSize: '10px',
				fontWeight: 600,
				padding: '1px 6px',
				whiteSpace: 'nowrap',
			},
		}, t('account.predictedFamiliesBadge', { families }));
	}
	return null;
}

export function renderCollapsedHints(opts: {
	t: Translator;
	acc: ManagedAccount;
	hasClaude: boolean;
	hasOpenAi: boolean;
	isExpanded: boolean;
	isAuthRequired: boolean;
	inactiveInStrategy: boolean;
	pinnedIds: Partial<Record<QuotaFamily, string>>;
	activeIds: Partial<Record<QuotaFamily, string>>;
	now: number;
}): unknown[] {
	const { t, acc, hasClaude, hasOpenAi, isExpanded, isAuthRequired, inactiveInStrategy, pinnedIds, activeIds, now } = opts;
	if (isExpanded) return [];
	const collapsed = (['anthropic', 'openai'] as const).filter((f) => (f === 'anthropic' ? hasClaude : hasOpenAi));
	const cooling = collapsed.filter((f) => isFamilyCooling(acc, f, now)).map((f) => FAMILY_DISPLAY_NAME[f]);
	const ready = !inactiveInStrategy && acc.enabled && !isAuthRequired
		? collapsed.filter((f) => !isFamilyCooling(acc, f, now) && activeIds[f] === acc.id)
		: [];
	const pinned = ready.filter((f) => pinnedIds[f] === acc.id).map((f) => FAMILY_DISPLAY_NAME[f]);
	const predicted = ready.filter((f) => pinnedIds[f] !== acc.id).map((f) => FAMILY_DISPLAY_NAME[f]);
	return [
		cooling.length > 0 ? h('span', { key: 'c-cool', style: { color: 'var(--agy-status-warn, #f59e0b)', fontWeight: 700 } }, t('account.collapsedCoolingHint', { families: cooling.join(', ') })) : null,
		pinned.length > 0 ? h('span', { key: 'c-act', style: { color: 'var(--dsw-alias-state-business-primary, #2563eb)', fontWeight: 700 } }, t('account.collapsedActiveHint', { families: pinned.join(', ') }))
			: predicted.length > 0 ? h('span', { key: 'c-pred', style: { color: '#8b5cf6', fontWeight: 600 } }, t('account.collapsedPredictedHint', { families: predicted.join(', ') })) : null,
	];
}

export function localizeWarmupSkipReason(t: Translator, reason: string | undefined): string {
	const raw = (reason ?? '').trim();
	if (!raw) return '-';
	if (/all weekly quota windows in cooldown or not yet due/i.test(raw)) return t('warmup.skipNotDue');
	if (/already active|no unactivated/i.test(raw)) return t('warmup.skipAlreadyActive');
	return raw;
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

export function renderCardWarmupNote(
	t: Translator,
	state: WarmupAccountState | undefined,
	inLastRun: boolean,
): unknown {
	if (!state?.lastStatus) return null;
	if ((state.lastStatus === 'ok' || state.lastStatus === 'skipped') && !inLastRun) return null;
	const isFailed = state.lastStatus === 'failed';
	const isOk = state.lastStatus === 'ok';
	const isSkipped = !isFailed && !isOk;
	const rawErr = state.lastError?.trim() ?? '';
	const compactErr = rawErr.length > 76 ? `${rawErr.slice(0, 75)}…` : rawErr;
	const localizedSkip = isSkipped ? localizeWarmupSkipReason(t, state.skipReason) : '';
	const label = isFailed
		? (compactErr ? t('warmup.cardFailedWithError', { error: compactErr }) : t('warmup.cardFailed'))
		: isOk
			? t('warmup.cardOk')
			: t('warmup.cardSkipped', { reason: localizedSkip });
	const rawTitle = isSkipped && state.skipReason && localizedSkip !== state.skipReason.trim()
		? `${label} (${state.skipReason.trim()})`
		: (rawErr || label);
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
		title: rawTitle,
		style: {
			display: 'flex',
			alignItems: 'center',
			gap: '5px',
			minWidth: 0,
			margin: '2px 0 5px 0',
			padding: '3px 7px',
			borderRadius: '6px',
			fontSize: '10.5px',
			fontWeight: isSkipped ? 500 : 600,
			color: toneText,
			background: toneBg,
			border: `1px solid ${toneBorder}`,
			...(isSkipped ? {} : { wordBreak: 'break-word' }),
		},
	},
		uiIcon(isFailed ? 'alert' : isOk ? 'check' : 'flame', 10, toneText),
		h('span', isSkipped ? { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 } } : null, label),
	);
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
