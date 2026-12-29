// Unified Gemini App (Task Mode) UI primitives: controller hook + per-account
// cards rendered inside AccountsPanel's unified credential grid.
// Imports ONLY src/common/* and src/client/* primitives.

import type {
	DriverCapabilities,
	GeminiAppAccount,
	GeminiAppDriverKind,
	GeminiAppPoolData,
	GeminiAppPoolPolicy,
} from '../../common/gemini-app-types.ts';
import { getJson, postJson, WRITE_TIMEOUT_MS } from '../api.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { activeCardAccentStyle, familyAccentColor, familyBadgeTone, uiIcon } from '../icons.ts';
import { h, useEffect, useRef, useState } from '../react.ts';
import { S } from '../styles.ts';
import { Button } from '../ui/Button.ts';
import { OverflowMenu } from '../ui/OverflowMenu.ts';
import { Spinner } from '../ui/Spinner.ts';
import type { ToastType } from '../ui/Toast.ts';
import {
	AddGeminiAppForm,
	formatCapabilitiesSummary,
	type AddGeminiAppAccountPayload,
	type AddGeminiAppFormProps,
} from './GeminiAppForm.ts';
import { hasGeminiAppUsageLimits, toSyntheticManagedAccount } from './gemini-app-quota-adapter.ts';
import { renderInlineEditor } from './inline-editor.ts';
import { normalizePlanTier, renderPlanTierBadge } from './plan-tier-badge.ts';
import { formatRemainingDuration, renderFamilyQuotaBar } from './QuotaPanel.ts';

export { AddGeminiAppForm, type AddGeminiAppAccountPayload, type AddGeminiAppFormProps };

const API_PREFIX = '/plugins/agy-link/gemini-app';

export interface GeminiAppStatusResponse {
	ok?: boolean;
	enabled?: boolean;
	/** The Gemini App channel currently owns the Gemini family route (exclusive with OAuth). */
	active?: boolean;
	defaultDriverKind?: GeminiAppDriverKind;
	systemProxy?: string;
	detectedEmail?: string;
	capabilities?: DriverCapabilities | null;
	accountCapabilities?: Readonly<Record<string, DriverCapabilities>>;
	pool?: GeminiAppPoolData;
	slot?: { activeAccountId: string | null; activeHolders: number };
	proxyGateway?: { running: boolean; port: number | null };
	error?: string;
}

export interface GeminiAppPoolController {
	data: GeminiAppStatusResponse | null;
	busy: string | null;
	autoProbing?: boolean;
	refresh: (probe?: boolean) => Promise<void>;
	addAccount: (payload: AddGeminiAppAccountPayload) => Promise<boolean>;
	setEnabled: (enabled: boolean) => Promise<boolean>;
	setPolicy: (policy: GeminiAppPoolPolicy) => Promise<boolean>;
	setActiveAccount: (id: string) => Promise<boolean>;
	toggleAccountEnabled: (id: string, enabled: boolean) => Promise<boolean>;
	removeAccount: (id: string) => Promise<boolean>;
	setAccountProxy: (id: string, proxyUrl: string) => Promise<boolean>;
	clearCooldown: (id: string) => Promise<boolean>;
	reorderAccounts: (ids: readonly string[]) => Promise<boolean>;
	launchAccount?: (id: string) => Promise<boolean>;
	moveToBackground?: (id: string) => Promise<boolean>;
}

export function resolveAccountCapabilities(
	data: GeminiAppStatusResponse | null,
	acc: GeminiAppAccount,
): DriverCapabilities | null {
	if (acc.driverKind === 'remote-worker') return null;
	if (data?.accountCapabilities && Object.prototype.hasOwnProperty.call(data.accountCapabilities, acc.id)) {
		return data.accountCapabilities[acc.id] ?? null;
	}
	// Isolated profiles MUST NEVER inherit the default instance's capabilities.
	return acc.profileDir ? null : (data?.capabilities ?? null);
}

function isLocalCapsReady(caps?: DriverCapabilities | null): boolean {
	if (!caps) return false;
	if (caps.signedIn === true) return true;
	if (caps.signedIn === false) return false;
	return caps.taskMode;
}

function hasUnprobedLocalAccount(data: GeminiAppStatusResponse | null): boolean {
	return (data?.pool?.accounts ?? []).some((acc) => {
		if (!acc.enabled || acc.driverKind === 'remote-worker') return false;
		const caps = resolveAccountCapabilities(data, acc);
		return !caps || caps.appRunning === undefined;
	});
}

let lastGeminiAppStatus: GeminiAppStatusResponse | null = null;

export function resetGeminiAppCacheForTest(): void {
	lastGeminiAppStatus = null;
}

/** Controller hook managing Gemini App accounts and channel state via plugin HTTP APIs. */
export function useGeminiAppPool(
	showToast: (text: string, type?: ToastType) => void,
	onChanged?: () => Promise<void> | void,
	seedData?: GeminiAppStatusResponse | null,
): GeminiAppPoolController {
	const [data, setDataRaw] = useState<GeminiAppStatusResponse | null>(() => seedData ?? lastGeminiAppStatus);
	const setData = (next: GeminiAppStatusResponse | null): void => {
		if (next && next.ok !== false) lastGeminiAppStatus = next;
		setDataRaw(next);
	};
	const [busy, setBusy] = useState<string | null>(null);
	const [autoProbing, setAutoProbing] = useState(false);
	const dataRef = useRef<GeminiAppStatusResponse | null>(data);
	const probingRef = useRef(false);
	dataRef.current = data;

	useEffect(() => {
		if (seedData && !dataRef.current) setData(seedData);
	}, [seedData]);

	const silentProbe = async (aliveRef?: { current: boolean }): Promise<void> => {
		if (probingRef.current) return;
		probingRef.current = true;
		setAutoProbing(true);
		try {
			const res = await getJson<GeminiAppStatusResponse>(`${API_PREFIX}/status?probe=1`, WRITE_TIMEOUT_MS);
			if ((!aliveRef || aliveRef.current) && res && res.ok !== false) setData(res);
		} finally {
			probingRef.current = false;
			if (!aliveRef || aliveRef.current) setAutoProbing(false);
		}
	};

	const refresh = async (probe = false): Promise<void> => {
		if (probe) setBusy('probe');
		try {
			const res = await getJson<GeminiAppStatusResponse>(
				`${API_PREFIX}/status${probe ? '?probe=1' : ''}`,
				probe ? WRITE_TIMEOUT_MS : undefined,
			);
			if (res && res.ok !== false) setData(res);
		} finally {
			if (probe) setBusy(null);
		}
	};

	useEffect(() => {
		const aliveRef = { current: true };
		void getJson<GeminiAppStatusResponse>(`${API_PREFIX}/status`).then((res) => {
			if (!aliveRef.current || !res || res.ok === false) return;
			setData(res);
			// Auto-probe at most once on initial open when enabled and a local account has never been probed.
			// Subsequent checks are strictly manual via the card's `⋯` → 检测 action.
			if (res.enabled === true && hasUnprobedLocalAccount(res)) void silentProbe(aliveRef);
		});
		return () => { aliveRef.current = false; };
	}, []);

	const postAction = async (key: string, subPath: string, body: Record<string, unknown>, okMsg?: string, timeoutMs?: number): Promise<boolean> => {
		setBusy(key);
		try {
			const res = (await postJson(`${API_PREFIX}${subPath}`, body, timeoutMs)) as GeminiAppStatusResponse | null;
			if (!res || res.ok === false) {
				showToast(!res ? '请求超时或网络异常' : (res.error === 'HTTP 404' ? 'HTTP 404：请完全重启 DSH 以加载新后端路由' : (res.error || '操作失败')), 'error');
				return false;
			}
			setData(res); await onChanged?.();
			if (okMsg) showToast(okMsg, 'success');
			return true;
		} finally { setBusy(null); }
	};

	return {
		data,
		busy,
		autoProbing,
		refresh,
		addAccount: (payload) => postAction('add', '/accounts/add', { ...payload }, undefined),
		setEnabled: (enabled) => postAction('cfg:enabled', '/config', { enabled }),
		setPolicy: (poolPolicy) => postAction('cfg:policy', '/config', { poolPolicy }),
		setActiveAccount: (id) => postAction(`act:${id}`, '/accounts/set-active', { id }),
		toggleAccountEnabled: (id, enabled) => postAction(`en:${id}`, '/accounts/enable', { id, enabled }),
		removeAccount: (id) => postAction(`rm:${id}`, '/accounts/remove', { id }),
		setAccountProxy: (id, proxyUrl) => postAction(`px:${id}`, '/accounts/proxy', { id, proxyUrl }),
		clearCooldown: (id) => postAction(`cd:${id}`, '/accounts/clear-cooldown', { id }),
		reorderAccounts: (ids) => postAction('reorder', '/accounts/reorder', { ids }),
		launchAccount: (id) => postAction(`launch:${id}`, '/accounts/launch', { id }, undefined, 35_000),
		moveToBackground: (id) => postAction(`bg:${id}`, '/accounts/background', { id }, undefined, 35_000),
	};
}

function appStatusMeta(
	t: Translator,
	acc: GeminiAppAccount,
	now: number,
	capabilities?: DriverCapabilities | null,
	probing?: boolean,
): { color: string; label: string; cooling: boolean; ready: boolean; hasError: boolean } {
	if (!acc.enabled) {
		return { color: 'var(--agy-status-muted, #64748b)', label: t('geminiApp.statusDisabled'), cooling: false, ready: false, hasError: false };
	}
	if (acc.authRequired) {
		return { color: 'var(--agy-status-err, #ef4444)', label: t('status.authRequired'), cooling: false, ready: false, hasError: true };
	}
	if (typeof acc.cooldownUntil === 'number' && acc.cooldownUntil > now) {
		return { color: 'var(--agy-status-warn, #f59e0b)', label: `${t('status.cooldown')} (${formatRemainingDuration(t, acc.cooldownUntil - now)})`, cooling: true, ready: false, hasError: false };
	}
	if (acc.driverKind === 'remote-worker') {
		return { color: 'var(--agy-status-ok, #10b981)', label: t('status.ready'), cooling: false, ready: true, hasError: false };
	}
	if (!capabilities) {
		return { color: 'var(--agy-status-warn, #f59e0b)', label: probing ? t('geminiApp.probing') : t('geminiApp.statusSignedOut'), cooling: false, ready: false, hasError: false };
	}
	if (!isLocalCapsReady(capabilities)) {
		if ((capabilities.signedIn === false && capabilities.backgroundDelivery) || capabilities.appRunning === true) {
			return { color: 'var(--agy-status-warn, #f59e0b)', label: t('geminiApp.statusSignedOut'), cooling: false, ready: false, hasError: Boolean(capabilities.diagnosticError) };
		}
		return { color: 'var(--agy-status-err, #ef4444)', label: t('geminiApp.statusDisconnected'), cooling: false, ready: false, hasError: Boolean(capabilities.diagnosticError) };
	}
	return { color: 'var(--agy-status-ok, #10b981)', label: t('geminiApp.statusReady'), cooling: false, ready: true, hasError: false };
}

export interface GeminiAppCardProps {
	t: Translator;
	acc: GeminiAppAccount;
	unifiedIndex: number;
	unifiedTotal?: number;
	appIndex: number;
	appTotal: number;
	isActive: boolean;
	channelEnabled: boolean;
	inactiveInStrategy?: boolean;
	capabilities?: DriverCapabilities | null;
	systemProxy?: string;
	busy: string | null;
	probing?: boolean;
	onSetActive: () => Promise<void>;
	onToggleEnabled: () => Promise<void>;
	onClearCooldown: () => Promise<void>;
	onEnableChannel?: () => Promise<void>;
	onClaimRoute?: () => Promise<void>;
	geminiAppActive?: boolean;
	onProbe?: () => Promise<void>;
	onLaunch?: () => Promise<void>;
	onMoveToBackground?: () => Promise<void>;
	onMove?: (delta: number) => Promise<void>;
	onMoveUnified?: (delta: number) => Promise<void>;
	onRemove: () => Promise<void>;
	onSaveProxy: (proxyUrl: string) => Promise<boolean>;
}

function renderGeminiAppActions(
	props: GeminiAppCardProps,
	meta: { cooling: boolean; ready: boolean },
	canActivate: boolean,
	hasQuotaBox: boolean,
	onToggleProxy: () => void,
): unknown {
	const { t, acc, unifiedIndex, unifiedTotal, appIndex, appTotal, busy, channelEnabled, onClaimRoute, onProbe, onLaunch, onMove, onMoveUnified } = props;
	const effectiveProxy = acc.proxyUrl || props.systemProxy;
	const needsClaim = Boolean(acc.enabled && channelEnabled && meta.ready && props.geminiAppActive !== true && onClaimRoute);
	const showPrimaryEnable = !acc.enabled;
	const showPrimarySetActive = Boolean(!hasQuotaBox && !showPrimaryEnable && (needsClaim || canActivate));
	const showPrimaryClear = Boolean(!hasQuotaBox && !showPrimaryEnable && !showPrimarySetActive && (meta.cooling || acc.authRequired));
	const showQuickLaunch = Boolean(!showPrimaryEnable && !showPrimarySetActive && !showPrimaryClear && onLaunch && acc.driverKind === 'local-windows' && !meta.ready);
	const isLaunching = busy === `launch:${acc.id}`;
	const isActivating = busy === `act:${acc.id}`;
	const isTogglingEn = busy === `en:${acc.id}`;
	const isClearing = busy === `cd:${acc.id}`;
	const isBg = props.capabilities?.desktop === 'background';
	const canMoveBg = Boolean(props.onMoveToBackground && acc.driverKind === 'local-windows' && !isBg);
	const btnStyle = { fontSize: '11px', padding: '1px 6px', height: '22px', gap: '4px', display: 'inline-flex', alignItems: 'center' };
	const useUnifiedMove = Boolean(onMoveUnified && (unifiedTotal ?? appTotal) > 1);
	const moveHandler = useUnifiedMove ? onMoveUnified : onMove;
	const movePos = useUnifiedMove ? unifiedIndex : appIndex;
	const moveLen = useUnifiedMove ? (unifiedTotal ?? appTotal) : appTotal;
	const showMove = Boolean(moveHandler && moveLen > 1);
	return h('div', { className: 'agy-card-actions', style: { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'nowrap', flexShrink: 0 } },
		showPrimaryEnable ? h(Button, {
			variant: 'primary', size: 'sm', className: 'agy-btn', style: { ...btnStyle, padding: '1px 7px' },
			disabled: busy !== null,
			onClick: () => void props.onToggleEnabled(),
		}, ...(isTogglingEn ? [Spinner(), t('account.enable')] : [t('account.enable')])) : null,
		showPrimarySetActive ? h(Button, {
			variant: needsClaim ? 'primary' : undefined, size: 'sm', className: 'agy-btn', style: { ...btnStyle, padding: '1px 7px' },
			disabled: busy !== null,
			onClick: () => void (needsClaim ? onClaimRoute!() : props.onSetActive()),
		}, ...(isActivating ? [Spinner(), t('account.setActive')] : [t('account.setActive')])) : null,
		showPrimaryClear ? h(Button, {
			size: 'sm', className: 'agy-btn', style: btnStyle,
			disabled: busy !== null,
			onClick: () => void props.onClearCooldown(),
		}, ...(isClearing ? [Spinner(), t('geminiKey.clearCooldown')] : [t('geminiKey.clearCooldown')])) : null,
		showQuickLaunch ? h(Button, {
			size: 'sm', className: 'agy-btn', style: btnStyle,
			disabled: busy !== null,
			onClick: () => void onLaunch!(),
		}, ...(isLaunching ? [Spinner(), t('geminiApp.launching')] : [t('geminiApp.launchBtn')])) : null,
		h(OverflowMenu, {
			triggerTitle: t('account.moreActions'),
			menuLabel: acc.alias,
			items: [
				(onLaunch && acc.driverKind !== 'remote-worker' && (!showQuickLaunch || isBg)) ? {
					key: 'launch',
					label: isBg ? t('geminiApp.showWindowBtn') : t('geminiApp.launchBtn'),
					disabled: busy !== null,
					onClick: () => void onLaunch(),
				} : null,
				canMoveBg ? {
					key: 'move-bg',
					label: t('geminiApp.moveBgBtn'),
					disabled: busy !== null,
					onClick: () => void props.onMoveToBackground!(),
				} : null,
				onProbe ? {
					key: 'probe',
					label: t('geminiApp.reprobe'),
					disabled: busy !== null,
					onClick: () => void onProbe(),
				} : null,
				{
					key: 'proxy',
					label: t('proxy.button'),
					rightHint: acc.proxyUrl ? t('status.proxy') : (effectiveProxy ? t('account.creditsInherit') : undefined),
					disabled: busy !== null,
					onClick: onToggleProxy,
				},
				showMove ? { kind: 'sep', key: 'sep1' } : null,
				showMove ? {
					key: 'move-up',
					label: t('account.moveUp'),
					disabled: movePos === 0 || busy !== null,
					ariaLabel: t('account.moveUp'),
					onClick: () => void moveHandler!(-1),
				} : null,
				showMove ? {
					key: 'move-down',
					label: t('account.moveDown'),
					disabled: movePos >= moveLen - 1 || busy !== null,
					ariaLabel: t('account.moveDown'),
					onClick: () => void moveHandler!(1),
				} : null,
				{ kind: 'sep', key: 'sep2' },
				{
					key: 'toggle-en',
					label: acc.enabled ? t('account.disable') : t('account.enable'),
					disabled: busy !== null,
					onClick: () => void props.onToggleEnabled(),
				},
				{
					key: 'remove',
					label: t('account.removeTitle'),
					danger: true,
					disabled: busy !== null,
					ariaLabel: t('account.removeTitle'),
					onClick: () => void props.onRemove(),
				},
			],
		}),
	);
}

function renderGeminiAppMeta(
	t: Translator,
	acc: GeminiAppAccount,
	meta: { color: string; label: string },
	isActiveCard: boolean,
	channelEnabled: boolean,
	capabilities?: DriverCapabilities | null,
	inactiveInStrategy?: boolean,
): unknown {
	const accountHint = acc.driverKind !== 'remote-worker' ? capabilities?.detectedAccountHint : undefined;
	return h('div', { className: 'agy-card-meta', style: { display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap', minWidth: 0, paddingLeft: '1px' } },
		h('span', {
			style: { ...S.badgeTag!, background: 'rgba(14, 165, 233, 0.14)', color: '#0284c7', border: '1px solid transparent', fontSize: '11px', fontWeight: 700, padding: '1px 6px' },
		}, t('geminiApp.typeBadge')),
		acc.driverKind === 'local-windows' ? h('span', { style: { ...S.badgeTag!, background: 'var(--agy-bg-subbox)', color: 'var(--agy-text-secondary)', border: '1px solid transparent', fontSize: '11px', padding: '1px 5px' }, title: acc.profileDir || undefined }, acc.profileDir ? t('geminiApp.profileIsolatedBadge') : t('geminiApp.profileDefaultBadge')) : null,
		acc.driverKind === 'local-windows' && capabilities?.desktop === 'background'
			? h('span', { style: { ...S.badgeTag!, background: 'rgba(16, 185, 129, 0.14)', color: '#059669', border: '1px solid transparent', fontSize: '11px', fontWeight: 700, padding: '1px 6px' }, title: t('geminiApp.desktopBgTitle') }, t('geminiApp.desktopBgBadge'))
			: (acc.driverKind === 'local-windows' && capabilities?.desktop === 'default'
				? h('span', { style: { ...S.badgeTag!, background: 'rgba(245, 158, 11, 0.14)', color: '#d97706', border: '1px solid transparent', fontSize: '11px', padding: '1px 6px' }, title: t('geminiApp.desktopDefaultTitle') }, t('geminiApp.desktopDefaultBadge'))
				: null),
		renderPlanTierBadge(t, normalizePlanTier(capabilities?.usageLimits?.tier)),
		acc.email ? h('span', {
			className: 'agy-card-email',
			style: {
				...S.badgeTag!, background: 'var(--agy-badge-email-bg)', color: 'var(--agy-badge-email-text)',
				border: '1px solid var(--agy-badge-email-border)', gap: '4px', fontSize: '11px', padding: '1px 6px', whiteSpace: 'nowrap',
			},
			title: acc.email,
		}, uiIcon('mail', 10, 'var(--agy-badge-email-text)'), acc.email) : (accountHint ? h('span', {
			className: 'agy-card-email',
			style: {
				...S.badgeTag!, background: 'var(--agy-badge-email-bg)', color: 'var(--agy-badge-email-text)',
				border: '1px solid var(--agy-badge-email-border)', fontSize: '11px', padding: '1px 6px', whiteSpace: 'nowrap',
			},
			title: t('geminiApp.localAccountHintTitle'),
		}, t('geminiApp.localAccountBadge', { hint: accountHint })) : null),
		acc.proxyUrl ? h('span', {
			style: {
				...S.badgeTag!, background: 'var(--agy-badge-proxy-bg)', color: 'var(--agy-badge-proxy-text)',
				border: '1px solid transparent', gap: '4px', fontSize: '11px', padding: '1px 5px',
			},
			title: acc.proxyUrl,
		}, uiIcon('globe', 10, 'var(--agy-badge-proxy-text)'), t('status.proxy')) : null,
		acc.workerEndpoint ? h('span', { style: S.badgeTag, title: acc.workerEndpoint }, acc.workerEndpoint) : null,
		h('span', { style: { fontSize: '11px', fontWeight: 600, color: meta.color }, title: acc.cooldownReason }, meta.label),
		(isActiveCard && !hasGeminiAppUsageLimits(capabilities)) ? h('span', { style: (() => { const tone = familyBadgeTone(familyAccentColor('google')); return { ...S.badgeReady!, background: tone.background, color: tone.color, border: tone.border }; })() }, t('status.inUse')) : null,
		!channelEnabled ? h('span', { style: { ...S.badgeTag!, background: 'var(--agy-bg-subbox)', color: 'var(--agy-text-tertiary)', border: '1px solid transparent', fontSize: '11px', padding: '1px 5px' } }, t('geminiApp.channelDisabled')) : null,
		(channelEnabled && inactiveInStrategy) ? h('span', { style: { ...S.badgeTag!, background: 'var(--agy-bg-subbox)', color: 'var(--agy-text-tertiary)', border: '1px solid transparent', fontSize: '11px', padding: '1px 5px' } }, t('credential.inactiveInStrategy')) : null,
	);
}

/**
 * Unified Gemini App card rendered directly inside AccountsPanel's `.agy-account-grid`
 * alongside OAuth and API Key cards, reusing shared badges, inline editor, and `⋯` menu.
 */
export function GeminiAppCard(props: GeminiAppCardProps): unknown {
	const { t, acc, unifiedIndex, isActive, channelEnabled, capabilities, systemProxy, busy } = props;
	const [editingProxy, setEditingProxy] = useState(false);
	const [proxyDraft, setProxyDraft] = useState(acc.proxyUrl ?? '');
	const meta = appStatusMeta(t, acc, Date.now(), capabilities, props.probing === true || busy === 'probe');
	const routeOwned = props.geminiAppActive === true;
	const isActiveCard = channelEnabled && routeOwned && isActive && meta.ready;
	const canActivate = channelEnabled && routeOwned && !isActive && meta.ready;
	const needsClaim = Boolean(acc.enabled && channelEnabled && meta.ready && !routeOwned && props.onClaimRoute);
	const hasQuotaBox = hasGeminiAppUsageLimits(capabilities);
	const hasAccountBadge = Boolean(acc.email || (acc.driverKind !== 'remote-worker' && capabilities?.detectedAccountHint));
	const probeSummary = acc.driverKind !== 'remote-worker'
		? formatCapabilitiesSummary(t, capabilities, { hideAccountHint: hasAccountBadge })
		: null;
	const now = Date.now();
	const familyBar = hasQuotaBox
		? renderFamilyQuotaBar(t, 'Gemini', 'google', toSyntheticManagedAccount(acc, capabilities, now), props.probing === true || busy === 'probe', {
			isActive: isActiveCard,
			canSetActive: Boolean(needsClaim || canActivate),
			settingActive: busy === `act:${acc.id}`,
			clearingCooldown: busy === `cd:${acc.id}`,
			onSetActive: () => void (needsClaim ? props.onClaimRoute!() : props.onSetActive()),
			onClearCooldown: () => void props.onClearCooldown(),
		})
		: null;

	const cardStyle = {
		...S.card!,
		cursor: 'default',
		padding: '10px 14px',
		marginBottom: '8px',
		...(isActiveCard ? activeCardAccentStyle([familyAccentColor('google')]) : {}),
		...((!acc.enabled || !channelEnabled || props.inactiveInStrategy) ? { opacity: 0.72 } : {}),
	};

	return h('div', { key: `gapp:${acc.id}`, className: 'agy-card-hover', style: cardStyle },
		h('div', { className: 'agy-card-header', style: { display: 'flex', flexDirection: 'column', gap: '5px', userSelect: 'none', marginBottom: '8px' } },
			h('div', { className: 'agy-card-head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
				h('div', { className: 'agy-card-title-cluster', style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 } },
					h('span', {
						style: { ...S.badgeTag!, border: '1px solid transparent', fontWeight: 700, fontSize: '11px', padding: '1px 5px' },
						title: t('account.priorityTitle', { num: unifiedIndex + 1 }),
					}, `#${unifiedIndex + 1}`),
					h('span', {
						className: 'agy-pulse-dot',
						style: { color: meta.color, background: meta.color, boxShadow: '0 0 0 2px color-mix(in srgb, currentColor 22%, transparent)', marginLeft: '1px' },
					}),
					h('span', { className: 'agy-card-alias', style: { fontWeight: 700, fontSize: '13px', color: 'var(--agy-text-primary)' } }, acc.alias),
				),
				renderGeminiAppActions(props, meta, canActivate, hasQuotaBox, () => {
					setProxyDraft(acc.proxyUrl ?? '');
					setEditingProxy((v) => !v);
				}),
			),
			renderGeminiAppMeta(t, acc, meta, isActiveCard, channelEnabled, capabilities, props.inactiveInStrategy),
		),
		(familyBar || probeSummary || editingProxy) ? h('div', { className: 'agy-card-body', style: S.quotaBox },
			familyBar,
			probeSummary ? h('div', { style: { fontSize: '11px', marginTop: familyBar ? '5px' : 0, color: meta.hasError ? 'var(--agy-status-err, #ef4444)' : 'var(--agy-text-tertiary)' } }, probeSummary) : null,
			editingProxy ? renderInlineEditor(t, {
				key: 'gapp-proxy-body',
				value: proxyDraft,
				placeholder: systemProxy ? `${t('proxy.placeholder')} (${systemProxy})` : t('proxy.placeholder'),
				ariaLabel: t('aria.proxyInput'),
				saveLabel: t('proxy.save'),
				cancelLabel: t('cancel'),
				busy: busy !== null,
				onChange: setProxyDraft,
				onSave: () => void props.onSaveProxy(proxyDraft.trim()).then((ok) => { if (ok) setEditingProxy(false); }),
				onCancel: () => setEditingProxy(false),
			}) : null,
		) : null,
	);
}

/** Build unified `.agy-account-grid` card element for one Gemini App account. */
export function renderSingleGeminiAppCard(opts: {
	t: Translator;
	state: GeminiAppPoolController;
	acc: GeminiAppAccount;
	unifiedIndex: number;
	unifiedTotal: number;
	appIndex: number;
	appTotal: number;
	routeOwned?: boolean;
	inactiveInStrategy?: boolean;
	systemProxy?: string;
	onMoveUnified?: (delta: number) => Promise<void>;
	onShowToast?: (text: string, type?: ToastType) => void;
}): unknown {
	const { t, state, acc, unifiedIndex, unifiedTotal, appIndex, appTotal, systemProxy, onShowToast } = opts;
	const accounts = state.data?.pool?.accounts ?? [];
	const channelEnabled = state.data?.enabled === true;
	const capabilities = resolveAccountCapabilities(state.data ?? null, acc);
	const activeId = state.data?.pool?.activeAccountId;
	const routeOwned = opts.routeOwned ?? state.data?.active === true;
	const effectiveSystemProxy = systemProxy ?? state.data?.systemProxy;
	const moveAccount = async (index: number, delta: number): Promise<void> => {
		const target = index + delta;
		if (target < 0 || target >= accounts.length) return;
		const ids = accounts.map((a) => a.id);
		const [moved] = ids.splice(index, 1);
		if (moved === undefined) return;
		ids.splice(target, 0, moved);
		await state.reorderAccounts(ids);
	};
	return h(GeminiAppCard, {
		key: `gapp:${acc.id}`, t, acc, unifiedIndex, unifiedTotal, appIndex, appTotal,
		isActive: acc.id === activeId && routeOwned, channelEnabled,
		...(opts.inactiveInStrategy ? { inactiveInStrategy: true } : {}),
		geminiAppActive: routeOwned, capabilities,
		...(effectiveSystemProxy ? { systemProxy: effectiveSystemProxy } : {}),
		busy: state.busy, ...(state.autoProbing ? { probing: true } : {}),
		onSetActive: () => state.setActiveAccount(acc.id).then((ok) => { if (ok) onShowToast?.(t('geminiApp.activated'), 'success'); }),
		onToggleEnabled: () => state.toggleAccountEnabled(acc.id, !acc.enabled).then(() => undefined),
		onClearCooldown: () => state.clearCooldown(acc.id).then((ok) => { if (ok) onShowToast?.(t('geminiApp.cooldownCleared'), 'success'); }),
		onEnableChannel: () => state.setEnabled(true).then(() => undefined),
		onClaimRoute: () => state.setActiveAccount(acc.id).then((ok) => { if (ok) onShowToast?.(t('geminiApp.activated'), 'success'); }),
		onProbe: () => state.refresh(true),
		...(state.launchAccount ? { onLaunch: () => state.launchAccount!(acc.id).then((ok) => { if (ok) onShowToast?.(t('geminiApp.launched'), 'success'); }) } : {}),
		...(state.moveToBackground ? { onMoveToBackground: () => state.moveToBackground!(acc.id).then((ok) => { if (ok) onShowToast?.(t('geminiApp.movedBg'), 'success'); }) } : {}),
		onMove: (delta: number) => moveAccount(appIndex, delta),
		...(opts.onMoveUnified ? { onMoveUnified: opts.onMoveUnified } : {}),
		onRemove: () => state.removeAccount(acc.id).then((ok) => { if (ok) onShowToast?.(t('geminiApp.removed'), 'success'); }),
		onSaveProxy: async (proxyUrl: string) => {
			const ok = await state.setAccountProxy(acc.id, proxyUrl);
			if (ok) onShowToast?.(t('geminiApp.proxySaved'), 'success');
			return ok;
		},
	});
}

/** Build unified `.agy-account-grid` card elements for all Gemini App accounts. */
export function renderGeminiAppGridCards(opts: {
	t: Translator;
	state?: GeminiAppPoolController;
	startIndex: number;
	systemProxy?: string;
	onShowToast?: (text: string, type?: ToastType) => void;
}): unknown[] {
	const { t, state, startIndex, systemProxy, onShowToast } = opts;
	const accounts = state?.data?.pool?.accounts ?? [];
	if (!state || accounts.length === 0) return [];
	return accounts.map((acc, appIndex) => renderSingleGeminiAppCard({
		t, state, acc, unifiedIndex: startIndex + appIndex, unifiedTotal: startIndex + accounts.length,
		appIndex, appTotal: accounts.length, ...(systemProxy ? { systemProxy } : {}), ...(onShowToast ? { onShowToast } : {}),
	}));
}
