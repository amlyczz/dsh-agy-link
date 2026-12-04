// Account pool card list: per-account header (priority, status dot, actions,
// email/auth/dedicated-proxy badges) and per-family quota blocks (Gemini, Argon,
// Claude, GPT-OSS) where active selection and cooldown controls live.
//
// Rendering lives here; async actions come in as handlers from useAccounts so
// busy scoping and host-derived progress survive modal close/reopen.

import { accountHasFamilyAccess, buildAccountModelRows, type AccountModelDisplayItem } from '../../common/account-models.ts';
import { accountHasArgon, argonSharesGoogleGroup, type AccountPlanTier, type AccountPoolData, type ManagedAccount } from '../../common/pool-types.ts';
import { renderDuplicateBadge } from './duplicate-badge.ts';
import { resolveFamilyActiveIds, resolveFamilyPinnedIds } from './active-account-ids.ts';
import { accountDisplayAlias as aliasOf, type AliasTranslator } from './account-alias.ts';
import { resolveAccountPlanTier } from '../../common/plan-tier.ts';
import {
	QUOTA_FAMILIES,
	accountAuthState,
	isAccountFullyCooling,
	isFamilyCooling,
	type AccountAuthState,
	type QuotaFamily,
} from '../../common/quota-bench.ts';
import type { WarmupStatusSnapshot } from '../../common/warmup-types.ts';
import type { CatalogModelView } from '../status.ts';
import { h } from '../react.ts';
import { S } from '../styles.ts';
import { uiIcon } from '../icons.ts';
import { Button } from '../ui/Button.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { renderFamilyQuotaBar, renderQuotaUnavailableNote } from './QuotaPanel.ts';
import {
	renderActionButtons,
	renderAliasEditor,
	renderCardWarmupNote,
	renderChildModels,
	renderProxyEditor,
	type AccountsPanelHandlers,
} from './AccountCardParts.ts';

export type { AccountsPanelHandlers };

export interface AccountsPanelProps {
	t: Translator;
	pool: AccountPoolData | undefined;
	accounts: ManagedAccount[];
	accountModels?: Readonly<Record<string, ReadonlyArray<CatalogModelView>>>;
	loadingAction: string | null;
	/** Account ids the HOST reports as refreshing right now (survives modal close/reopen). */
	quotaRefreshing?: readonly string[];
	/** Live + last-run warmup status from the host. */
	warmupState?: WarmupStatusSnapshot | null;
	proxyInputs: Record<string, string>;
	setProxyInputs: (next: Record<string, string>) => void;
	editingProxyId: string | null;
	setEditingProxyId: (id: string | null) => void;
	aliasInputs: Record<string, string>;
	setAliasInputs: (next: Record<string, string>) => void;
	editingAliasId: string | null;
	setEditingAliasId: (id: string | null) => void;
	expandedModels: Record<string, boolean>;
	toggleExpand: (accId: string) => void;
	optimisticActiveId?: string | null;
	optimisticActiveByFamily?: Partial<Record<QuotaFamily, string>>;
	handlers: AccountsPanelHandlers;
}

function resolveCardWarmupState(
	warmupState: WarmupStatusSnapshot | null | undefined,
	loadingAction: string | null,
	accId: string,
) {
	const curIdx = warmupState?.currentAccountId ? warmupState.activeAccountIds.indexOf(warmupState.currentAccountId) : -1;
	const accIdx = warmupState?.running ? warmupState.activeAccountIds.indexOf(accId) : -1;
	const isWarming = loadingAction === `warmup:${accId}` || (
		warmupState?.running === true && (
			warmupState.currentAccountId ? warmupState.currentAccountId === accId : (warmupState.scope === accId && accIdx >= 0)
		)
	);
	const isWarmupQueued = !isWarming
		&& warmupState?.running === true
		&& warmupState.scope === 'all'
		&& accIdx >= 0
		&& (curIdx < 0 || accIdx > curIdx);
	const accWarmup = warmupState?.accountStates?.[accId];
	const unactivated = new Set(accWarmup?.unactivatedWindows ?? []);
	const inLastRun = Boolean(warmupState?.lastRun?.accounts?.some((a) => a.accountId === accId));
	return { isWarming, isWarmupQueued, accWarmup, unactivated, inLastRun };
}

/** One family's quota bar with its active/predicted/pinnable state resolved. */
function renderFamilyBar(params: {
	t: Translator
	label: string
	familyKey: QuotaFamily
	acc: ManagedAccount
	isSyncing: boolean
	now: number
	authRequired: boolean
	activeIds: Partial<Record<QuotaFamily, string>>
	pinnedIds: Partial<Record<QuotaFamily, string>>
	loadingAction: string | null
	unactivated: { has: (key: string) => boolean }
	handlers: AccountsPanelHandlers
}): unknown {
	const { t, label, familyKey, acc, isSyncing, now, authRequired, activeIds, pinnedIds, loadingAction, unactivated, handlers } = params
	const cooling = isFamilyCooling(acc, familyKey, now)
	const isFamActive = Boolean(acc.enabled && !authRequired && !cooling && activeIds[familyKey] === acc.id)
	const isFamPinned = Boolean(isFamActive && pinnedIds[familyKey] === acc.id)
	// A prediction must be pinnable, otherwise the account serves a family
	// with no way to confirm it.
	return renderFamilyQuotaBar(t, label, familyKey, acc, isSyncing, {
		isActive: isFamActive,
		predicted: Boolean(isFamActive && !isFamPinned),
		canSetActive: Boolean(acc.enabled && !authRequired && !cooling && !isFamPinned),
		settingActive: loadingAction === `active:${acc.id}:${familyKey}`,
		clearingCooldown: loadingAction === `clearCooldown:${acc.id}:${familyKey}`,
		unactivated5h: unactivated.has(`${familyKey}:5h`),
		unactivatedWeekly: unactivated.has(`${familyKey}:weekly`),
		onSetActive: () => void handlers.setActiveAccount(acc.id, familyKey),
		onClearCooldown: () => void handlers.clearCooldown(acc.id, familyKey),
	})
}

export function AccountsPanel(props: AccountsPanelProps): unknown {
	const {
		t, pool, accounts, accountModels, loadingAction, quotaRefreshing = [], warmupState,
		proxyInputs, setProxyInputs, editingProxyId, setEditingProxyId, aliasInputs, setAliasInputs,
		editingAliasId, setEditingAliasId, expandedModels, toggleExpand,
		optimisticActiveId, optimisticActiveByFamily, handlers,
	} = props;

	const accountActionBusy = (acc: ManagedAccount, action: string): boolean =>
		loadingAction === `${action}:${acc.id}`;

	const activeIds = resolveFamilyActiveIds(pool, optimisticActiveByFamily, optimisticActiveId);
	const pinnedIds = resolveFamilyPinnedIds(pool, optimisticActiveByFamily, optimisticActiveId);
	const now = Date.now();

	return accounts.map((acc: ManagedAccount, accIndex: number) => {
		const isPrimary = acc.id === pool?.primaryAccountId;
		const authState = accountAuthState(acc);
		const isAuthRequired = authState !== 'healthy';
		const isFullyCooling = isAccountFullyCooling(acc, now);
		const isSyncing = loadingAction === `refresh:${acc.id}` || (loadingAction === 'refresh:all' && acc.enabled) || quotaRefreshing.includes(acc.id);
		const { isWarming, isWarmupQueued, accWarmup, unactivated, inLastRun } = resolveCardWarmupState(warmupState, loadingAction, acc.id);
		// A real pin is "in use" (blue); an eligibility prediction uses a quieter accent.
		const frameFamilies = QUOTA_FAMILIES.filter((fam) =>
			(fam === 'google' || fam === 'argon') &&
			(fam !== 'argon' || (!argonSharesGoogleGroup(acc) && acc.quotas.argon !== undefined)) &&
			acc.enabled && !isAuthRequired && !isFamilyCooling(acc, fam, now) &&
			activeIds[fam] === acc.id,
		);
		const hasPinnedFamily = frameFamilies.some((fam) => pinnedIds[fam] === acc.id);
		const hasPredictedFamily = !hasPinnedFamily && frameFamilies.length > 0;
		const dotColor = accountDotColor(acc.enabled, authState, isAuthRequired, isFullyCooling);
		const isEditingProxy = editingProxyId === acc.id;
		const isEditingAlias = editingAliasId === acc.id;
		const isExpanded = expandedModels[acc.id] ?? false;

		const cardStyle = {
			...S.card!,
			cursor: 'default',
			padding: '10px 14px',
			marginBottom: '8px',
			...(hasPinnedFamily ? {
				borderColor: 'var(--dsw-alias-state-business-primary, #3b82f6)',
				boxShadow: 'var(--agy-shadow-card-primary)',
			} : hasPredictedFamily ? {
				// "预计使用": a quiet violet, no glow — never mistakable for "in use".
				borderColor: 'rgba(139, 92, 246, 0.45)',
			} : {}),
			...(!acc.enabled ? { opacity: 0.72 } : {}),
		};
		const displayAlias = accountDisplayAlias(acc, accIndex, t);

		const hasClaude = accountHasFamilyAccess(acc, 'anthropic', accountModels?.[acc.id], now);
		const hasOpenAi = accountHasFamilyAccess(acc, 'openai', accountModels?.[acc.id], now);
		// Argon is retired from the current line-up. A leftover `cooldowns.argon`
		// entry from a role model the account can never serve must not materialise
		// a phantom row (2026-12-04: Free card showed "Argon · — · 冷却中").
		const hasArgon = accountHasArgon(
			acc,
			undefined,
			accountModels?.[acc.id] !== undefined
				? { source: 'discovered', models: accountModels[acc.id] }
				: undefined,
		);
		const childModels = buildAccountModelRows(acc, accountModels?.[acc.id]);
		const canExpand = hasClaude || hasOpenAi || childModels.length > 0;
		const renderQuotaBar = (label: string, familyKey: QuotaFamily): unknown =>
			renderFamilyBar({ t, label, familyKey, acc, isSyncing, now, authRequired: isAuthRequired, activeIds, pinnedIds, loadingAction, unactivated, handlers });
		const collapsedCoolingNames = (['anthropic', 'openai'] as const)
			.filter((fam) => (fam === 'anthropic' ? hasClaude : hasOpenAi) && isFamilyCooling(acc, fam, now))
			.map((fam) => (fam === 'anthropic' ? 'Claude' : 'GPT-OSS'));

		return h('div', {
			key: acc.id,
			className: 'agy-card-hover',
			style: cardStyle,
		},
			renderCardHeader(t, acc, {
				isPrimary, isAuthRequired, authState, dotColor, isEditingProxy, isSyncing, isWarming, isWarmupQueued, isEditingAlias,
				displayAlias, accountModelIds: accountModels?.[acc.id]?.map((m) => m.id), accIndex, accounts, pool, loadingAction, accountActionBusy, handlers, setEditingProxyId, setEditingAliasId,
			}),
			h('div', { key: 'agy-body', style: S.quotaBox },
				renderQuotaUnavailableNote(t, acc),
				renderCardWarmupNote(t, accWarmup, inLastRun),
				renderQuotaBar('Gemini', 'google'),
				// Merged group: an extra argon row is not a second ledger (2026-11-25).
				// A stale cooldown alone is not evidence of an Argon book either (2026-12-04).
				(!argonSharesGoogleGroup(acc) && hasArgon) ? renderQuotaBar('Argon', 'argon') : null,
				canExpand ? h(Button, {
					variant: 'dashed',
					style: {
						color: isExpanded ? 'var(--dsw-alias-state-business-primary, #3b82f6)' : 'var(--agy-text-secondary)',
						padding: '3px 8px', fontSize: '11px', margin: '4px 0 2px 0', gap: '4px',
					},
					onClick: () => toggleExpand(acc.id),
				},
					uiIcon(isExpanded ? 'chevronUp' : 'chevronDown', 10),
					h('span', null, t((hasClaude || hasOpenAi) ? (isExpanded ? 'account.collapseOthers' : 'account.expandOthers') : (isExpanded ? 'account.collapseModels' : 'account.expandModels'))),
					!isExpanded && collapsedCoolingNames.length > 0
						? h('span', { style: { color: 'var(--agy-status-warn, #f59e0b)', fontWeight: 700 } }, t('account.collapsedCoolingHint', { families: collapsedCoolingNames.join(', ') }))
						: null,
				) : null,
				canExpand && isExpanded ? h('div', { key: 'expanded-details' },
					hasClaude ? renderQuotaBar('Claude', 'anthropic') : null,
					hasOpenAi ? renderQuotaBar('GPT-OSS', 'openai') : null,
					childModels.length > 0 ? renderChildModels(t, childModels) : null,
				) : null,
			),
			isEditingAlias ? renderAliasEditor(t, acc, aliasInputs, setAliasInputs, setEditingAliasId, displayAlias, accountActionBusy, handlers) : null,
			isEditingProxy ? renderProxyEditor(t, acc, pool, proxyInputs, setProxyInputs, setEditingProxyId, accountActionBusy, handlers) : null,
		);
	});
}

/** Theme-tokenized status dot color for an account card. */
function accountDotColor(enabled: boolean, authState: AccountAuthState, isAuthRequired: boolean, isFullyCooling: boolean): string {
	if (!enabled) return 'var(--agy-status-muted, #64748b)';
	if (authState === 'review' || isFullyCooling) return 'var(--agy-status-warn, #f59e0b)';
	if (isAuthRequired) return 'var(--agy-status-err, #ef4444)';
	return 'var(--agy-status-ok, #10b981)';
}

/** Card label: a generated default alias is re-rendered in the active locale. */
function accountDisplayAlias(acc: ManagedAccount, accIndex: number, t: Translator): string {
	return aliasOf(t as unknown as AliasTranslator, acc, accIndex);
}

interface CardHeaderCtx {
	isPrimary: boolean;
	isAuthRequired: boolean;
	authState: AccountAuthState;
	dotColor: string;
	isEditingProxy: boolean;
	isEditingAlias: boolean;
	isSyncing: boolean;
	isWarming: boolean;
	isWarmupQueued: boolean;
	displayAlias: string;
	accountModelIds?: readonly string[];
	accIndex: number;
	accounts: ManagedAccount[];
	pool: AccountPoolData | undefined;
	loadingAction: string | null;
	accountActionBusy: (acc: ManagedAccount, action: string) => boolean;
	handlers: AccountsPanelHandlers;
	setEditingProxyId: (id: string | null) => void;
	setEditingAliasId: (id: string | null) => void;
}

function extractActionUrl(text?: string): string | undefined {
	if (!text) return undefined;
	const m = text.match(/https:\/\/[^\s)\]>.,;"']+/);
	return m ? m[0] : undefined;
}

function renderPlanTierBadge(t: Translator, tier: AccountPlanTier | undefined): unknown {
	if (!tier || tier === 'unknown') return null;
	const palette: Record<Exclude<AccountPlanTier, 'unknown'>, { bg: string; text: string; border: string }> = {
		ultra: { bg: 'rgba(139, 92, 246, 0.14)', text: '#8b5cf6', border: 'rgba(139, 92, 246, 0.4)' },
		pro: { bg: 'rgba(59, 130, 246, 0.14)', text: '#3b82f6', border: 'rgba(59, 130, 246, 0.4)' },
		free: { bg: 'var(--agy-bg-subbox)', text: 'var(--agy-text-secondary)', border: 'var(--agy-border-subbox)' },
		enterprise: { bg: 'rgba(16, 185, 129, 0.14)', text: '#10b981', border: 'rgba(16, 185, 129, 0.4)' },
	};
	const c = palette[tier];
	const label = t(`plan.${tier}` as never);
	return h('span', {
		className: `agy-plan-badge agy-plan-${tier}`,
		title: label,
		style: {
			...S.badgeTag!,
			background: c.bg,
			color: c.text,
			borderColor: c.border,
			fontSize: '10px',
			fontWeight: 700,
			padding: '1px 6px',
			letterSpacing: '0.02em',
			whiteSpace: 'nowrap',
		},
	}, label);
}

function renderStatusBadges(t: Translator, acc: ManagedAccount, ctx: CardHeaderCtx): unknown[] {
	const { isAuthRequired, authState } = ctx;
	const planTier = resolveAccountPlanTier(acc, ctx.accountModelIds);
	// The badge must say which KIND of problem this is: only `relogin`/`tos` mean
	// "your login is gone". `review` is a flag awaiting proof, so it is amber and
	// tells the user the plugin is re-checking instead of begging for a re-login.
	const authLabel = authState === 'tos'
		? t('status.tosBanned')
		: authState === 'validation'
			? t('status.validationRequired')
			: authState === 'review'
				? t('status.authReview')
				: t('status.authRequired');
	const authColor = authState === 'review'
		? { color: 'var(--agy-auth-review-text, #b45309)', borderColor: 'var(--agy-auth-review-border, #fcd34d)', bg: 'var(--agy-auth-review-bg, rgba(245, 158, 11, 0.14))' }
		: { color: 'var(--agy-status-err, #ef4444)', borderColor: 'var(--agy-auth-err-border, #fca5a5)', bg: 'var(--agy-badge-email-bg)' };
	const authTitle = authState === 'review'
		? `${acc.authError || authLabel} · ${t('status.authReviewHint')}`
		: (acc.authError || authLabel);
	const actionUrl = isAuthRequired
		? (extractActionUrl(acc.authError) ?? (typeof acc.quotaUnavailable?.actionUrl === 'string' && acc.quotaUnavailable.actionUrl.startsWith('https://') ? acc.quotaUnavailable.actionUrl : undefined))
		: undefined;
	return [
		renderPlanTierBadge(t, planTier),
		acc.email ? h('span', {
			style: {
				...S.badgeTag!,
				background: 'var(--agy-badge-email-bg)',
				color: 'var(--agy-badge-email-text)',
				borderColor: 'var(--agy-badge-email-border)',
				gap: '4px',
				fontSize: '11px',
				padding: '1px 6px',
				whiteSpace: 'nowrap',
			},
			title: acc.email,
		}, uiIcon('mail', 10, 'var(--agy-badge-email-text)'), acc.email) : null,
		// Only render the dedicated-proxy pill when this account overrides the global proxy.
		acc.proxyUrl ? h('span', {
			style: {
				...S.badgeTag!,
				background: 'var(--agy-badge-proxy-bg)',
				color: 'var(--agy-badge-proxy-text)',
				borderColor: 'var(--agy-badge-proxy-border)',
				gap: '4px',
				fontSize: '10px',
				padding: '1px 5px',
			},
			title: acc.proxyUrl,
		}, uiIcon('globe', 10, 'var(--agy-badge-proxy-text)'), t('status.proxy')) : null,
		isAuthRequired ? h(actionUrl ? 'a' : 'span', {
			...(actionUrl ? { href: actionUrl, target: '_blank', rel: 'noopener noreferrer' } : {}),
			title: authTitle,
			style: {
				...S.badgeTag!,
				background: authColor.bg,
				color: authColor.color,
				borderColor: authColor.borderColor,
				gap: '3px',
				fontSize: '10px',
				padding: '1px 5px',
				fontWeight: 700,
				whiteSpace: 'nowrap',
				flexShrink: 0,
				textDecoration: actionUrl ? 'underline' : 'none',
			},
		}, uiIcon('alert', 10, authColor.color), authLabel) : null,
		!acc.enabled ? h('span', {
			style: {
				...S.badgeTag!,
				background: 'var(--agy-bg-subbox)',
				color: 'var(--agy-text-secondary)',
				borderColor: 'var(--agy-border-subbox)',
				gap: '3px',
				fontSize: '10px',
				padding: '1px 5px',
				fontWeight: 700,
			},
			title: t('status.disabled'),
		}, uiIcon('power', 10, 'var(--agy-status-muted, #64748b)'), t('status.disabled')) : null,
		renderDuplicateBadge(t, acc, ctx.accounts),
	];
}

function renderHeaderBadges(t: Translator, acc: ManagedAccount, ctx: CardHeaderCtx): unknown {
	const { isPrimary, dotColor, displayAlias, accIndex, accounts, handlers, isEditingAlias, setEditingAliasId } = ctx;
	return h('div', { className: 'agy-card-title-cluster', style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 } },
		h('span', {
			style: {
				...S.badgeTag!,
				fontWeight: 700,
				fontSize: '10.5px',
				padding: '1px 5px',
				background: isPrimary ? 'var(--agy-badge-primary-bg)' : 'var(--agy-badge-tag-bg)',
				color: isPrimary ? 'var(--agy-badge-primary-text)' : 'var(--agy-badge-tag-text)',
				borderColor: isPrimary ? 'var(--agy-badge-primary-border)' : 'var(--agy-badge-tag-border)',
			},
			title: t('account.priorityTitle', { num: accIndex + 1 }),
		}, `#${accIndex + 1}`),
		accounts.length > 1 ? h('div', {
			style: { display: 'inline-flex', gap: '2px', alignItems: 'center' },
		},
			accIndex > 0 ? h(Button, {
				variant: 'default', size: 'sm', className: 'agy-btn',
				style: { padding: '1px 4px', fontSize: '10px', lineHeight: 1, height: '18px' },
				title: t('account.moveUp'),
				'aria-label': t('account.moveUp'),
				onClick: () => void handlers.moveAccount(acc.id, -1),
			}, uiIcon('arrowUp', 10)) : null,
			accIndex < accounts.length - 1 ? h(Button, {
				variant: 'default', size: 'sm', className: 'agy-btn',
				style: { padding: '1px 4px', fontSize: '10px', lineHeight: 1, height: '18px' },
				title: t('account.moveDown'),
				'aria-label': t('account.moveDown'),
				onClick: () => void handlers.moveAccount(acc.id, 1),
			}, uiIcon('arrowDown', 10)) : null,
		) : null,
		h('span', {
			className: 'agy-pulse-dot',
			style: { color: dotColor, background: dotColor, boxShadow: '0 0 0 2px color-mix(in srgb, currentColor 22%, transparent)', marginLeft: '1px' },
		}),
		h('span', {
			className: 'agy-card-alias',
			style: {
				fontWeight: 700,
				fontSize: '13px',
				color: 'var(--agy-text-primary)',
				whiteSpace: 'nowrap',
				overflow: 'hidden',
				textOverflow: 'ellipsis',
				maxWidth: '100%',
				cursor: 'text',
				borderRadius: '4px',
				padding: '0 3px',
				margin: '0 -3px',
				borderBottom: isEditingAlias ? '1px dashed var(--agy-text-secondary)' : '1px dashed transparent',
			},
			title: `${t('account.renameTitle')} · ${displayAlias}`,
			// Inline rename: clicking the name itself opens the editor. No separate
			// button — the label IS the affordance.
			onClick: () => setEditingAliasId(isEditingAlias ? null : acc.id),
			onKeyDown: (e: { key?: string; preventDefault?: () => void }) => {
				if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault?.();
					setEditingAliasId(isEditingAlias ? null : acc.id);
				}
			},
			role: 'button',
			tabIndex: 0,
		}, displayAlias),
	);
}

function renderMetaRow(t: Translator, acc: ManagedAccount, ctx: CardHeaderCtx): unknown {
	const badges = renderStatusBadges(t, acc, ctx).filter(Boolean);
	if (badges.length === 0) return null;
	return h('div', {
		className: 'agy-card-meta',
		style: {
			display: 'flex',
			alignItems: 'center',
			gap: '5px',
			flexWrap: 'wrap',
			minWidth: 0,
			paddingLeft: '1px',
		},
	}, ...badges);
}

function renderCardHeader(t: Translator, acc: ManagedAccount, ctx: CardHeaderCtx): unknown {
	const {
		isEditingProxy, isAuthRequired, isSyncing, isWarming, isWarmupQueued, displayAlias, accounts, pool, loadingAction, accountActionBusy, handlers, setEditingProxyId,
	} = ctx;
	return h('div', {
		className: 'agy-card-header',
		style: {
			display: 'flex',
			flexDirection: 'column',
			gap: '5px',
			userSelect: 'none',
			marginBottom: '8px',
		},
	},
		h('div', {
			className: 'agy-card-head',
			style: {
				display: 'flex',
				alignItems: 'center',
				justifyContent: 'space-between',
				gap: '8px',
				flexWrap: 'wrap',
			},
		},
			renderHeaderBadges(t, acc, ctx),
			renderActionButtons(t, acc, {
				isEditingProxy, isAuthRequired, isSyncing, isWarming, isWarmupQueued, displayAlias,
				showRemove: accounts.length > 1, pool, loadingAction, accountActionBusy, handlers, setEditingProxyId,
			}),
		),
		renderMetaRow(t, acc, ctx),
	);
}
