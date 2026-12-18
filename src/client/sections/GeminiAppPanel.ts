// Unified Gemini App (Task Mode) UI primitives: hooks into the main
// "+ Add Account" modal (AddGeminiAppForm) and renders per-account cards
// inside the unified AccountsPanel credential grid (GeminiAppCard).
// Imports ONLY src/common/* and src/client/* primitives.

import type {
	DriverCapabilities,
	GeminiAppAccount,
	GeminiAppDriverKind,
	GeminiAppPoolData,
	GeminiAppPoolPolicy,
} from '../../common/gemini-app-types.ts';
import { getJson, postJson } from '../api.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { uiIcon } from '../icons.ts';
import { h, useEffect, useState } from '../react.ts';
import { S } from '../styles.ts';
import { Button } from '../ui/Button.ts';
import { OverflowMenu } from '../ui/OverflowMenu.ts';
import { Spinner } from '../ui/Spinner.ts';
import type { ToastType } from '../ui/Toast.ts';
import { renderInlineEditor } from './inline-editor.ts';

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
	pool?: GeminiAppPoolData;
	slot?: { activeAccountId: string | null; activeHolders: number };
	proxyGateway?: { running: boolean; port: number | null };
	error?: string;
}

export interface AddGeminiAppAccountPayload {
	alias?: string;
	driverKind?: GeminiAppDriverKind;
	email?: string;
	proxyUrl?: string;
	workerEndpoint?: string;
	profileDir?: string;
}

export interface GeminiAppPoolController {
	data: GeminiAppStatusResponse | null;
	busy: string | null;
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
}

/** Controller hook managing Gemini App accounts and channel state via plugin HTTP APIs. */
export function useGeminiAppPool(showToast: (text: string, type?: ToastType) => void): GeminiAppPoolController {
	const [data, setData] = useState<GeminiAppStatusResponse | null>(null);
	const [busy, setBusy] = useState<string | null>(null);

	const refresh = async (probe = false): Promise<void> => {
		if (probe) setBusy('probe');
		try {
			const res = await getJson<GeminiAppStatusResponse>(`${API_PREFIX}/status${probe ? '?probe=1' : ''}`);
			if (res && res.ok !== false) setData(res);
		} finally {
			if (probe) setBusy(null);
		}
	};

	useEffect(() => {
		let alive = true;
		void getJson<GeminiAppStatusResponse>(`${API_PREFIX}/status`).then((res) => {
			if (alive && res && res.ok !== false) setData(res);
		});
		return () => { alive = false; };
	}, []);

	const postAction = async (
		key: string,
		subPath: string,
		body: Record<string, unknown>,
		okMsg?: string,
	): Promise<boolean> => {
		setBusy(key);
		try {
			const res = (await postJson(`${API_PREFIX}${subPath}`, body)) as GeminiAppStatusResponse | null;
			if (!res || res.ok === false) {
				showToast(res?.error || '操作失败', 'error');
				return false;
			}
			setData(res);
			if (okMsg) showToast(okMsg, 'success');
			return true;
		} finally {
			setBusy(null);
		}
	};

	return {
		data,
		busy,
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
	};
}

export interface AddGeminiAppFormProps {
	t: Translator;
	defaultDriverKind?: GeminiAppDriverKind;
	systemProxy?: string;
	detectedEmail?: string;
	capabilities?: DriverCapabilities | null;
	onRefreshProbe?: () => Promise<void>;
	busy: boolean;
	onSave: (payload: AddGeminiAppAccountPayload) => Promise<boolean>;
	onCancel: () => void;
}

function detectClientDriverKind(): GeminiAppDriverKind {
	const nav = (globalThis as { navigator?: { platform?: string; userAgent?: string } }).navigator;
	const raw = `${nav?.platform ?? ''} ${nav?.userAgent ?? ''}`.toLowerCase();
	if (raw.includes('win')) return 'local-windows';
	if (raw.includes('linux') && !raw.includes('android')) return 'remote-worker';
	return 'local-macos';
}

/** Add-credential sub-form embedded inside the unified "+ Add Account" modal. */
export function AddGeminiAppForm(props: AddGeminiAppFormProps): unknown {
	const { t, defaultDriverKind, systemProxy, detectedEmail, capabilities, onRefreshProbe, busy, onSave, onCancel } = props;
	const [alias, setAlias] = useState('');
	const [email, setEmail] = useState('');
	const [proxyUrl, setProxyUrl] = useState('');
	const [workerEndpoint, setWorkerEndpoint] = useState('');
	const [profileDir, setProfileDir] = useState('');

	const effectiveKind = defaultDriverKind ?? detectClientDriverKind();
	const canSubmit = !busy && (effectiveKind !== 'remote-worker' || workerEndpoint.trim() !== '');
	const proxyPlaceholder = systemProxy
		? `${t('account.proxyPlaceholder')} (${systemProxy})`
		: t('account.proxyPlaceholder');
	const emailPlaceholder = detectedEmail
		? t('geminiApp.emailDetectedPlaceholder', { email: detectedEmail })
		: (capabilities?.detectedAccountHint
			? t('geminiApp.emailHintPlaceholder', { hint: capabilities.detectedAccountHint })
			: t('geminiApp.emailPlaceholder'));
	const probeSummary = formatCapabilitiesSummary(t, capabilities);

	const submit = async (): Promise<void> => {
		if (!canSubmit) return;
		const ok = await onSave({
			...(alias.trim() ? { alias: alias.trim() } : {}),
			...(defaultDriverKind ? { driverKind: defaultDriverKind } : {}),
			...(email.trim() ? { email: email.trim() } : {}),
			...(proxyUrl.trim() ? { proxyUrl: proxyUrl.trim() } : {}),
			...(effectiveKind === 'remote-worker' && workerEndpoint.trim() ? { workerEndpoint: workerEndpoint.trim() } : {}),
			...(effectiveKind === 'local-windows' && profileDir.trim() ? { profileDir: profileDir.trim() } : {}),
		});
		if (ok) {
			setAlias('');
			setEmail('');
			setProxyUrl('');
			setWorkerEndpoint('');
			setProfileDir('');
			onCancel();
		}
	};

	return h('div', null,
		h('div', { style: { ...S.muted!, marginBottom: '8px' } }, t('geminiApp.desc')),
		probeSummary ? h('div', {
			style: {
				display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap',
				marginBottom: '8px', padding: '5px 8px', borderRadius: '6px', fontSize: '11px',
				background: capabilities?.taskMode ? 'var(--agy-bg-subbox)' : 'var(--agy-warn-bg)',
				color: capabilities?.taskMode ? 'var(--agy-text-secondary)' : 'var(--agy-warn-text)',
				border: `1px solid ${capabilities?.taskMode ? 'var(--agy-border-subbox)' : 'var(--agy-warn-border)'}`,
			},
		},
			h('span', null, probeSummary),
			onRefreshProbe ? h(Button, {
				size: 'sm', className: 'agy-btn', style: { height: '20px', fontSize: '10.5px', padding: '0 6px' },
				disabled: busy, onClick: () => void onRefreshProbe(),
			}, t('geminiApp.reprobe')) : null,
		) : null,
		h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '12px' } },
			h('input', {
				type: 'text',
				style: S.input,
				value: alias,
				placeholder: t('account.aliasPlaceholder'),
				'aria-label': t('aria.aliasInput'),
				onChange: (e: { target?: { value?: string } }) => setAlias(e?.target?.value ?? ''),
			}),
			h('input', {
				type: 'text',
				style: S.input,
				value: proxyUrl,
				placeholder: proxyPlaceholder,
				'aria-label': t('aria.proxyInput'),
				onChange: (e: { target?: { value?: string } }) => setProxyUrl(e?.target?.value ?? ''),
			}),
			h('input', {
				type: 'email',
				style: S.input,
				value: email,
				placeholder: emailPlaceholder,
				'aria-label': t('geminiApp.emailLabel'),
				onChange: (e: { target?: { value?: string } }) => setEmail(e?.target?.value ?? ''),
			}),
			effectiveKind === 'remote-worker' ? h('input', {
				type: 'url',
				style: S.input,
				value: workerEndpoint,
				placeholder: t('geminiApp.endpointPlaceholder'),
				'aria-label': t('geminiApp.endpointLabel'),
				onChange: (e: { target?: { value?: string } }) => setWorkerEndpoint(e?.target?.value ?? ''),
			}) : null,
			effectiveKind === 'local-windows' ? h('input', {
				type: 'text',
				style: S.input,
				value: profileDir,
				placeholder: t('geminiApp.profilePlaceholder'),
				'aria-label': t('geminiApp.profileLabel'),
				onChange: (e: { target?: { value?: string } }) => setProfileDir(e?.target?.value ?? ''),
			}) : null,
		),
		h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
			h(Button, { variant: 'primary', className: 'agy-btn', style: { gap: '4px' }, disabled: !canSubmit, onClick: () => void submit() },
				...(busy ? [Spinner(), t('proxy.save')] : [uiIcon('plus', 12, '#ffffff'), ` ${t('geminiApp.addBtn')}`])),
			h(Button, { variant: 'default', className: 'agy-btn', disabled: busy, onClick: onCancel }, t('cancel')),
		),
	);
}

function formatCapabilitiesSummary(t: Translator, caps?: DriverCapabilities | null): string | null {
	if (!caps) return null;
	if (!caps.taskMode) {
		return caps.diagnosticError || t('geminiApp.statusDisconnected');
	}
	const parts: string[] = [];
	if (caps.appVersion) parts.push(`Gemini.app ${caps.appVersion}`);
	if (caps.appRunning !== undefined) {
		parts.push(caps.appRunning ? t('geminiApp.running') : t('geminiApp.stopped'));
	}
	if (caps.detectedAccountHint) parts.push(t('geminiApp.localAccountShort', { hint: caps.detectedAccountHint }));
	if (caps.activeModel) parts.push(caps.activeModel);
	if (caps.connectedFolder) parts.push(caps.connectedFolder);
	return parts.length > 0 ? parts.join(' · ') : null;
}

function appStatusMeta(
	t: Translator,
	acc: GeminiAppAccount,
	now: number,
	capabilities?: DriverCapabilities | null,
): { color: string; label: string; cooling: boolean } {
	if (!acc.enabled) return { color: 'var(--agy-status-muted, #64748b)', label: t('geminiApp.statusDisabled'), cooling: false };
	if (acc.authRequired) return { color: 'var(--agy-status-err, #ef4444)', label: t('geminiApp.statusAuthRequired'), cooling: false };
	if (typeof acc.cooldownUntil === 'number' && acc.cooldownUntil > now) {
		const sec = Math.max(1, Math.ceil((acc.cooldownUntil - now) / 1000));
		const wait = sec < 60 ? `${sec}s` : `${Math.ceil(sec / 60)}m`;
		return { color: 'var(--agy-status-warn, #f59e0b)', label: `${t('geminiApp.statusCooling')} (${wait})`, cooling: true };
	}
	if (acc.driverKind !== 'remote-worker' && capabilities && !capabilities.taskMode) {
		return { color: 'var(--agy-status-err, #ef4444)', label: t('geminiApp.statusDisconnected'), cooling: false };
	}
	return { color: 'var(--agy-status-ok, #10b981)', label: t('geminiApp.statusReady'), cooling: false };
}

export interface GeminiAppCardProps {
	t: Translator;
	acc: GeminiAppAccount;
	unifiedIndex: number;
	appIndex: number;
	appTotal: number;
	isActive: boolean;
	channelEnabled: boolean;
	capabilities?: DriverCapabilities | null;
	systemProxy?: string;
	busy: string | null;
	onSetActive: () => Promise<void>;
	onToggleEnabled: () => Promise<void>;
	onClearCooldown: () => Promise<void>;
	onEnableChannel?: () => Promise<void>;
	onClaimRoute?: () => Promise<void>;
	geminiAppActive?: boolean;
	onProbe?: () => Promise<void>;
	onMove?: (delta: number) => Promise<void>;
	onRemove: () => Promise<void>;
	onSaveProxy: (proxyUrl: string) => Promise<boolean>;
}

function renderGeminiAppActions(
	props: GeminiAppCardProps,
	meta: { cooling: boolean },
	canActivate: boolean,
	onToggleProxy: () => void,
): unknown {
	const { t, acc, appIndex, appTotal, busy, channelEnabled, onEnableChannel, onClaimRoute, onProbe, onMove } = props;
	const effectiveProxy = acc.proxyUrl || props.systemProxy;
	return h('div', { className: 'agy-card-actions', style: { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'nowrap', flexShrink: 0 } },
		(!channelEnabled && onEnableChannel) ? h(Button, {
			variant: 'primary', size: 'sm', className: 'agy-btn', style: { fontSize: '11px', padding: '1px 7px', height: '22px' },
			disabled: busy !== null,
			onClick: () => void onEnableChannel(),
		}, t('config.on')) : null,
		(channelEnabled && props.geminiAppActive !== true && onClaimRoute) ? h(Button, {
			variant: 'primary', size: 'sm', className: 'agy-btn', style: { fontSize: '11px', padding: '1px 7px', height: '22px' },
			disabled: busy !== null,
			onClick: () => void onClaimRoute(),
		}, t('account.setActive')) : null,
		canActivate ? h(Button, {
			size: 'sm', className: 'agy-btn', style: { fontSize: '11px', padding: '1px 6px', height: '22px' },
			disabled: busy !== null,
			onClick: () => void props.onSetActive(),
		}, t('account.setActive')) : null,
		(meta.cooling || acc.authRequired) ? h(Button, {
			size: 'sm', className: 'agy-btn', style: { fontSize: '11px', padding: '1px 6px', height: '22px' },
			disabled: busy !== null,
			onClick: () => void props.onClearCooldown(),
		}, t('geminiKey.clearCooldown')) : null,
		h(OverflowMenu, {
			triggerTitle: t('account.moreActions'),
			menuLabel: acc.alias,
			items: [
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
				(appTotal > 1 && onMove) ? { kind: 'sep', key: 'sep1' } : null,
				(appTotal > 1 && onMove) ? {
					key: 'move-up',
					label: t('account.moveUp'),
					disabled: appIndex === 0 || busy !== null,
					ariaLabel: t('account.moveUp'),
					onClick: () => void onMove(-1),
				} : null,
				(appTotal > 1 && onMove) ? {
					key: 'move-down',
					label: t('account.moveDown'),
					disabled: appIndex >= appTotal - 1 || busy !== null,
					ariaLabel: t('account.moveDown'),
					onClick: () => void onMove(1),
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
): unknown {
	const accountHint = acc.driverKind !== 'remote-worker' ? capabilities?.detectedAccountHint : undefined;
	return h('div', { className: 'agy-card-meta', style: { display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap', minWidth: 0, paddingLeft: '1px' } },
		h('span', {
			style: { ...S.badgeTag!, background: 'rgba(14, 165, 233, 0.14)', color: '#0284c7', border: '1px solid rgba(14, 165, 233, 0.4)', fontSize: '10px', fontWeight: 700, padding: '1px 6px' },
		}, t('geminiApp.typeBadge')),
		acc.email ? h('span', {
			className: 'agy-card-email',
			style: {
				...S.badgeTag!,
				background: 'var(--agy-badge-email-bg)',
				color: 'var(--agy-badge-email-text)',
				border: '1px solid var(--agy-badge-email-border)',
				gap: '4px',
				fontSize: '11px',
				padding: '1px 6px',
				whiteSpace: 'nowrap',
			},
			title: acc.email,
		}, uiIcon('mail', 10, 'var(--agy-badge-email-text)'), acc.email) : (accountHint ? h('span', {
			className: 'agy-card-email',
			style: {
				...S.badgeTag!,
				background: 'var(--agy-badge-email-bg)',
				color: 'var(--agy-badge-email-text)',
				border: '1px solid var(--agy-badge-email-border)',
				fontSize: '11px',
				padding: '1px 6px',
				whiteSpace: 'nowrap',
			},
			title: t('geminiApp.localAccountHintTitle'),
		}, t('geminiApp.localAccountBadge', { hint: accountHint })) : null),
		acc.proxyUrl ? h('span', {
			style: {
				...S.badgeTag!,
				background: 'var(--agy-badge-proxy-bg)',
				color: 'var(--agy-badge-proxy-text)',
				border: '1px solid var(--agy-badge-proxy-border)',
				gap: '4px',
				fontSize: '10px',
				padding: '1px 5px',
			},
			title: acc.proxyUrl,
		}, uiIcon('globe', 10, 'var(--agy-badge-proxy-text)'), t('status.proxy')) : null,
		acc.workerEndpoint ? h('span', { style: S.badgeTag, title: acc.workerEndpoint }, acc.workerEndpoint) : null,
		h('span', { style: { fontSize: '10.5px', fontWeight: 600, color: meta.color }, title: acc.cooldownReason }, meta.label),
		isActiveCard ? h('span', { style: S.badgeReady }, t('status.inUse')) : null,
		!channelEnabled ? h('span', { style: { ...S.badgeTag!, fontSize: '10px', padding: '1px 5px' } }, t('geminiApp.channelDisabled')) : null,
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
	const meta = appStatusMeta(t, acc, Date.now(), capabilities);
	const disconnected = acc.driverKind !== 'remote-worker' && Boolean(capabilities && !capabilities.taskMode);
	const routeOwned = props.geminiAppActive === true;
	const isActiveCard = channelEnabled && routeOwned && isActive && acc.enabled && !acc.authRequired && !meta.cooling && !disconnected;
	const canActivate = channelEnabled && routeOwned && !isActive && acc.enabled && !acc.authRequired && !meta.cooling && !disconnected;
	const probeSummary = acc.driverKind !== 'remote-worker' ? formatCapabilitiesSummary(t, capabilities) : null;

	const cardStyle = {
		...S.card!,
		cursor: 'default',
		padding: '10px 14px',
		marginBottom: '8px',
		...(isActiveCard ? {
			border: '1px solid var(--dsw-alias-state-business-primary, #3b82f6)',
			boxShadow: 'var(--agy-shadow-card-primary)',
		} : {}),
		...((!acc.enabled || !channelEnabled) ? { opacity: 0.72 } : {}),
	};

	return h('div', { key: `gapp:${acc.id}`, className: 'agy-card-hover', style: cardStyle },
		h('div', { className: 'agy-card-header', style: { display: 'flex', flexDirection: 'column', gap: '5px', userSelect: 'none', marginBottom: '8px' } },
			h('div', { className: 'agy-card-head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
				h('div', { className: 'agy-card-title-cluster', style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 } },
					h('span', {
						style: { ...S.badgeTag!, fontWeight: 700, fontSize: '10.5px', padding: '1px 5px' },
						title: t('account.priorityTitle', { num: unifiedIndex + 1 }),
					}, `#${unifiedIndex + 1}`),
					h('span', {
						className: 'agy-pulse-dot',
						style: { color: meta.color, background: meta.color, boxShadow: '0 0 0 2px color-mix(in srgb, currentColor 22%, transparent)', marginLeft: '1px' },
					}),
					h('span', { className: 'agy-card-alias', style: { fontWeight: 700, fontSize: '13px', color: 'var(--agy-text-primary)' } }, acc.alias),
				),
				renderGeminiAppActions(props, meta, canActivate, () => {
					setProxyDraft(acc.proxyUrl ?? '');
					setEditingProxy((v) => !v);
				}),
			),
			renderGeminiAppMeta(t, acc, meta, isActiveCard, channelEnabled, capabilities),
		),
		h('div', { style: S.quotaBox },
			h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', fontSize: '11px', color: disconnected ? 'var(--agy-status-err, #ef4444)' : 'var(--agy-text-tertiary)' } },
				h('span', null, probeSummary ?? t('geminiApp.statsTasks', { ok: acc.successfulTasks, total: acc.totalTasks })),
				probeSummary ? h('span', { style: { color: 'var(--agy-text-tertiary)' } }, t('geminiApp.statsTasks', { ok: acc.successfulTasks, total: acc.totalTasks })) : null,
			),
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
		),
	);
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
	const channelEnabled = state.data?.enabled === true;
	const capabilities = state.data?.capabilities ?? null;
	const activeId = state.data?.pool?.activeAccountId;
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
	return accounts.map((acc, appIndex) => h(GeminiAppCard, {
		key: `gapp:${acc.id}`,
		t,
		acc,
		unifiedIndex: startIndex + appIndex,
		appIndex,
		appTotal: accounts.length,
		isActive: acc.id === activeId && state.data?.active === true,
		channelEnabled,
		geminiAppActive: state.data?.active === true,
		capabilities,
		...(effectiveSystemProxy ? { systemProxy: effectiveSystemProxy } : {}),
		busy: state.busy,
		onSetActive: () => state.setActiveAccount(acc.id).then((ok) => {
			if (ok) onShowToast?.(t('geminiApp.activated'), 'success');
		}),
		onToggleEnabled: () => state.toggleAccountEnabled(acc.id, !acc.enabled).then(() => undefined),
		onClearCooldown: () => state.clearCooldown(acc.id).then((ok) => {
			if (ok) onShowToast?.(t('geminiApp.cooldownCleared'), 'success');
		}),
		onEnableChannel: () => state.setEnabled(true).then(() => undefined),
		onClaimRoute: () => state.setActiveAccount(acc.id).then((ok) => {
			if (ok) onShowToast?.(t('geminiApp.activated'), 'success');
		}),
		onProbe: () => state.refresh(true),
		onMove: (delta: number) => moveAccount(appIndex, delta),
		onRemove: () => state.removeAccount(acc.id).then((ok) => {
			if (ok) onShowToast?.(t('geminiApp.removed'), 'success');
		}),
		onSaveProxy: async (proxyUrl: string) => {
			const ok = await state.setAccountProxy(acc.id, proxyUrl);
			if (ok) onShowToast?.(t('geminiApp.proxySaved'), 'success');
			return ok;
		},
	}));
}
