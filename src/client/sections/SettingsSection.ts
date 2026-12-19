// Antigravity settings console: header, OAuth form, and tabbed module router.

import { win, WRITE_TIMEOUT_MS } from '../api.ts';
import type { AccountPoolData } from '../../common/pool-types.ts';
import type { QuotaFamily } from '../../common/quota-bench.ts';
import { type EffortLabels } from '../config-options.ts';
import { resolveConsoleHealth, type ConsoleHealth } from '../health.ts';
import { effortLabel } from '../../common/reasoning.ts';
import { useAgyTranslation, type LocaleLike, type Translator } from '../hooks/useTranslation.ts';
import { useAccounts } from '../hooks/useAccounts.ts';
import { useAuthFlow } from '../hooks/useAuthFlow.ts';
import { useConfig } from '../hooks/useConfig.ts';
import { agyIcon, uiIcon } from '../icons.ts';
import { h, useEffect, useMemo, useRef, useState } from '../react.ts';
import { acquireOverlaySuspend, isScrollActive } from '../scroll-guard.ts';
import { useAgyStatus } from '../status.ts';
import { S } from '../styles.ts';
import { Button } from '../ui/Button.ts';
import { Spinner } from '../ui/Spinner.ts';
import { Toast, type ToastNotice, type ToastType } from '../ui/Toast.ts';
import type { GeminiKeySavePayload } from '../../common/routing-types.ts';
import { renderConsoleTabContent, type ConsoleTabId } from './ConsoleTabs.ts';
import { AddGeminiAppForm, useGeminiAppPool, type AddGeminiAppAccountPayload, type GeminiAppPoolController } from './GeminiAppPanel.ts';
import { AddGeminiKeyForm } from './GeminiKeyCard.ts';
import { IMAGE_CLI_SAMPLE } from './ImageSettingsRows.ts';

let rememberedConsoleTab: ConsoleTabId = 'accounts';

export function resetConsoleTabForTest(): void {
	rememberedConsoleTab = 'accounts';
}

/** Bound any action busy flag so a stalled fetch never leaves a spinner stuck. */
function useBusyAction(): [string | null, (value: string | null) => void] {
	const [loadingAction, setLoadingAction] = useState<string | null>(null);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const set = (value: string | null): void => {
		setLoadingAction(value);
		if (timerRef.current !== null) clearTimeout(timerRef.current);
		timerRef.current = value === null ? null : setTimeout(() => {
			timerRef.current = null;
			setLoadingAction(null);
		}, BUSY_TIMEOUT_MS);
	};
	useEffect(() => () => {
		if (timerRef.current !== null) clearTimeout(timerRef.current);
	}, []);
	return [loadingAction, set];
}

/** Slightly longer than a bounded write, so a normal failure still shows its own toast. */
const BUSY_TIMEOUT_MS = WRITE_TIMEOUT_MS + 5_000;

function useConsoleToast(): {
	toast: ToastNotice | null;
	clearToast: () => void;
	showToast: (text: string, type?: ToastType) => void;
} {
	const [toast, setToast] = useState<ToastNotice | null>(null);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		// Unmount must not leave a pending timer writing state into a dead
		// component; a second same-text toast also used to be cleared early
		// by the FIRST toast's leftover timer.
		if (timerRef.current !== null) clearTimeout(timerRef.current);
	}, []);
	const showToast = (text: string, type: ToastType = 'info') => {
		setToast({ text, type, id: Date.now() });
		if (timerRef.current !== null) clearTimeout(timerRef.current);
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			setToast((prev) => (prev !== null && prev.text === text ? null : prev));
		}, 6000);
	};
	return { toast, clearToast: () => setToast(null), showToast };
}

export interface SettingsSectionProps {
	isModal?: boolean;
	stacked?: boolean;
	onClose?: () => void;
}

export interface SettingsSectionOptions {
	stacked?: boolean;
}

export function createSettingsSection(
	locale: LocaleLike,
	options?: SettingsSectionOptions,
): (props?: SettingsSectionProps) => unknown {
	return function AgySettingsSection(_props?: SettingsSectionProps): unknown {
		const t = useAgyTranslation(locale);
		const { status, refresh } = useAgyStatus();
		const { toast, clearToast, showToast } = useConsoleToast();

		const [loadingAction, setLoadingAction] = useBusyAction();
		const [proxyInputs, setProxyInputs] = useState<Record<string, string>>({});
		const [editingProxyId, setEditingProxyId] = useState<string | null>(null);
		const [aliasInputs, setAliasInputs] = useState<Record<string, string>>({});
		const [editingAliasId, setEditingAliasId] = useState<string | null>(null);
		const [expandedModels, setExpandedModels] = useState<Record<string, boolean>>({});
		const [optimisticActiveByFamily, setOptimisticActiveByFamily] = useState<Partial<Record<QuotaFamily, string>>>({});
		const [activeTab, setActiveTabState] = useState<ConsoleTabId>(() => rememberedConsoleTab);
		const [addTab, setAddTab] = useState<'browser' | 'token' | 'api_key' | 'gemini_app'>('browser');

		const selectTab = (tab: ConsoleTabId): void => {
			rememberedConsoleTab = tab;
			setActiveTabState(tab);
		};

		// Embedded Plugins-page views (`isModal: false`) live in the workspace
		// scroll flow rather than floating above a conversation timeline, so only
		// true overlays (Modal or DSH Settings dialog) suspend background scanners
		// and toggle `html.agy-scrolling` during scroll gestures.
		const isOverlay = _props?.isModal !== false;
		useEffect(() => (isOverlay ? acquireOverlaySuspend() : undefined), [isOverlay]);

		// Cooldown expiry and quota countdowns are Date.now()-derived while the
		// payload itself does NOT change when they lapse — tick every 30s (skipped mid-scroll).
		const [, setTimeTick] = useState(0);
		useEffect(() => {
			const timer = setInterval(() => {
				if (!isScrollActive()) setTimeTick((n) => n + 1);
			}, 30_000);
			(timer as unknown as { unref?: () => void })?.unref?.();
			return () => clearInterval(timer);
		}, []);

		const hiddenModelSet = useMemo(() => new Set(status?.hiddenModels ?? []), [status?.hiddenModels]);
		const selectedModelSet = useMemo(() => new Set(status?.selectedModels ?? []), [status?.selectedModels]);

		const auth = useAuthFlow({ status, refresh, showToast, setLoadingAction, t });
		const config = useConfig({ status, refresh, showToast, setLoadingAction, t });
		const geminiApp = useGeminiAppPool(showToast, refresh, status?.geminiApp);
		const geminiAppIds = useMemo(
			() => (geminiApp.data?.pool?.accounts ?? []).map((a) => a.id),
			[geminiApp.data?.pool?.accounts],
		);
		const accountActions = useAccounts({
			status, refresh, showToast, setLoadingAction, t,
			proxyInputs, setEditingProxyId, aliasInputs, setEditingAliasId, setOptimisticActiveByFamily,
			onActiveChanged: () => geminiApp.refresh(),
			geminiAppIds,
		});

		const copyImageCommand = (): void => {
			const clip = win.navigator?.clipboard;
			if (clip?.writeText === undefined) {
				showToast(t('config.imageCopyFailed'), 'warn');
				return;
			}
			void clip.writeText(IMAGE_CLI_SAMPLE)
				.then(() => showToast(t('config.imageCopied'), 'success'))
				.catch(() => showToast(t('config.imageCopyFailed'), 'warn'));
		};

		const isStacked = _props?.stacked ?? options?.stacked === true;
		const consoleClassName = isStacked ? 'agy-console agy-console-stacked' : 'agy-console';
		const toggleExpand = (accId: string) => setExpandedModels((prev) => ({ ...prev, [accId]: !prev[accId] }));
		if (!status) {
			return h('div', { className: consoleClassName, style: S.container },
				h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '16px', color: 'var(--agy-text-muted)', fontSize: '12.5px' } },
					h(Spinner, { size: 14 }),
					h('span', null, t('status.loading')),
				),
			);
		}
		const pool: AccountPoolData | undefined = status.pool ?? undefined;
		const accounts = pool?.accounts ?? [];
		const catalogModels = status.catalogModels ?? [];
		const health = resolveConsoleHealth(status);
		const isWarmupAllBusy = loadingAction === 'warmup:all' || (status.warmupState?.running === true && status.warmupState.scope === 'all');
		const isRefreshAllBusy = loadingAction === 'refresh:all' || status.quotaRefreshAll === true;

		return h('div', { className: consoleClassName, style: S.container },
			_props?.isModal === true ? null : renderHeader(t, health),
			h(Toast, { toast, onClose: clearToast, t }),
			renderConsoleTabContent({
				t, activeTab, onSelectTab: selectTab, status, pool, accounts,
				accountModels: status.accountModels, catalogModels,
				hiddenModelSet,
				selectedModelSet,
				loadingAction, effortLabels: effortLabels(t),
				addAccountSection: renderAddAccountSection(t, auth, pool, loadingAction, addTab, setAddTab, accountActions.saveGeminiKey, geminiApp, showToast),
				proxyInputs, setProxyInputs, editingProxyId, setEditingProxyId,
				aliasInputs, setAliasInputs, editingAliasId, setEditingAliasId,
				expandedModels, toggleExpand, optimisticActiveByFamily,
				accountHandlers: { ...accountActions, beginReauth: auth.handleBeginReauth },
				setCfg: config.setCfg, setMode: config.setMode, setSelectedModels: config.setSelectedModels,
				setHiddenModels: (ids: ReadonlyArray<string>) => config.setCfg('hiddenModels', [...ids]),
				copyImageCommand, showToast,
				addingAccount: auth.addingAccount,
				isWarmupAllBusy,
				isRefreshAllBusy,
				geminiApp,
				onAddAccount: () => { selectTab('accounts'); setAddTab('browser'); auth.setImportMode(false); auth.setAddingAccount(true); },
				onAddApiKey: () => { selectTab('accounts'); setAddTab('api_key'); auth.setAddingAccount(true); },
				onWarmupAll: () => void accountActions.warmupAccount(),
				onRefreshAll: () => void accountActions.refreshQuota(),
			}),
		);
	};
}

function renderHeader(t: Translator, health: ConsoleHealth): unknown {
	const badgeLabel = health.isReady
		? t('status.ready')
		: (health.state === 'warn' ? t('status.cooldown') : t('status.needsAuth'));
	return h('div', { style: S.headerCard },
		h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
			agyIcon(18),
			h('span', { style: { fontWeight: 700, fontSize: '14px', color: 'var(--agy-text-primary)' } }, 'Antigravity'),
			h('span', { style: health.isReady ? S.badgeReady : S.badgeUnready },
				h('span', { style: { display: 'inline-block', width: '6px', height: '6px', borderRadius: '50%', background: health.color } }),
				badgeLabel,
			),
		),
	);
}

function renderTokenImportForm(
	t: Translator,
	auth: ReturnType<typeof useAuthFlow>,
	pool: AccountPoolData | undefined,
	loadingAction: string | null,
): unknown {
	const busy = loadingAction === 'pool:importToken';
	return h('div', null,
		h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '12px' } },
			h('textarea', {
				style: { ...S.input, minHeight: '68px', resize: 'vertical', fontFamily: 'monospace', fontSize: '11px' },
				value: auth.tokenInput,
				placeholder: t('auth.tokenPlaceholder'),
				'aria-label': t('auth.tokenPlaceholder'),
				onChange: (e: { target: { value: string } }) => auth.setTokenInput(e.target.value),
			}),
			h('input', {
				style: S.input,
				value: auth.aliasInput,
				placeholder: t('account.aliasPlaceholder'),
				'aria-label': t('aria.aliasInput'),
				onChange: (e: { target: { value: string } }) => auth.setAliasInput(e.target.value),
			}),
			h('input', {
				style: S.input,
				value: auth.addProxyInput,
				placeholder: pool?.systemProxy ? `${t('account.proxyPlaceholder')} (${pool.systemProxy})` : t('account.proxyPlaceholder'),
				'aria-label': t('aria.proxyInput'),
				onChange: (e: { target: { value: string } }) => auth.setAddProxyInput(e.target.value),
			}),
		),
		h('div', { style: { display: 'flex', gap: '8px' } },
			h(Button, {
				variant: 'primary', className: 'agy-btn',
				style: { gap: '4px' },
				disabled: busy || !auth.tokenInput.trim(),
				onClick: () => void auth.handleImportToken(),
			}, ...(busy ? [Spinner(), t('auth.importingToken')] : [uiIcon('arrowDown', 12, '#ffffff'), ` ${t('auth.importToken')}`])),
			h(Button, {
				variant: 'default', className: 'agy-btn',
				onClick: () => void auth.handleCancelAddAccount(),
			}, t('cancel')),
		),
	);
}

function renderBrowserOAuthForm(
	t: Translator,
	auth: ReturnType<typeof useAuthFlow>,
	pool: AccountPoolData | undefined,
	loadingAction: string | null,
): unknown {
	const { flowPhase, poolAuth } = auth;
	const busy = loadingAction === 'pool:beginAdd';
	return h('div', null,
		h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '12px' } },
			h('input', {
				style: S.input,
				value: auth.aliasInput,
				placeholder: t('account.aliasPlaceholder'),
				'aria-label': t('aria.aliasInput'),
				onChange: (e: { target: { value: string } }) => auth.setAliasInput(e.target.value),
			}),
			h('input', {
				style: S.input,
				value: auth.addProxyInput,
				placeholder: pool?.systemProxy ? `${t('account.proxyPlaceholder')} (${pool.systemProxy})` : t('account.proxyPlaceholder'),
				'aria-label': t('aria.proxyInput'),
				onChange: (e: { target: { value: string } }) => auth.setAddProxyInput(e.target.value),
			}),
		),
		h('div', { style: { display: 'flex', gap: '8px' } },
			h(Button, {
				variant: 'primary', className: 'agy-btn',
				style: { gap: '4px' },
				disabled: busy,
				onClick: () => void auth.handleBeginAddAccount(),
			}, ...(busy ? [Spinner(), t('auth.openingBrowser')] : [uiIcon('externalLink', 12, '#ffffff'), ` ${t('auth.openBrowser')}`])),
			h(Button, {
				variant: 'default', className: 'agy-btn',
				onClick: () => void auth.handleCancelAddAccount(),
			}, t('cancel')),
		),
		flowPhase === 'failed' ? h('div', {
			style: { ...S.muted!, color: 'var(--agy-danger-text)', marginTop: '8px', display: 'flex', alignItems: 'center', gap: '5px', fontWeight: 600 },
		}, uiIcon('alert', 12, 'var(--agy-danger-text)'), auth.safeMessage(poolAuth?.code)) : null,
	);
}

function renderWaitingCodeForm(
	t: Translator,
	auth: ReturnType<typeof useAuthFlow>,
	loadingAction: string | null,
): unknown {
	const { flowPhase, poolAuth } = auth;
	const busy = loadingAction === 'pool:completeAdd';
	return h('div', null,
		h('div', { style: { display: 'flex', alignItems: 'center', color: 'var(--agy-text-secondary)', marginBottom: '8px', lineHeight: 1.5, fontSize: '12px' } },
			Spinner(),
			flowPhase === 'exchanging' ? t('auth.exchanging') : t('auth.waiting'),
		),
		poolAuth?.url ? h('div', { style: { marginBottom: '8px' } },
			h('a', {
				href: poolAuth.url,
				target: '_blank',
				style: { color: 'var(--dsw-alias-state-business-primary, #2563eb)', textDecoration: 'underline', fontSize: '12px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '4px' },
			}, uiIcon('externalLink', 12, 'currentColor'), t('auth.openManual')),
		) : null,
		h('div', { style: { color: 'var(--agy-text-tertiary)', marginBottom: '6px', fontSize: '11px', fontWeight: 500 } },
			t('auth.pasteHint'),
		),
		h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
			h('input', {
				style: S.input,
				value: auth.authCodeInput,
				placeholder: t('auth.codePlaceholder'),
				'aria-label': t('aria.authCodeInput'),
				onChange: (e: { target: { value: string } }) => auth.setAuthCodeInput(e.target.value),
			}),
			h(Button, {
				variant: 'primary', className: 'agy-btn',
				style: { gap: '4px' },
				disabled: busy || !auth.authCodeInput.trim(),
				onClick: () => void auth.handleCompleteAddAccount(),
			}, ...(busy ? [Spinner(), t('auth.activating')] : [uiIcon('check', 12, '#ffffff'), ` ${t('auth.activate')}`])),
			h(Button, {
				variant: 'default', className: 'agy-btn',
				onClick: () => void auth.handleCancelAddAccount(),
			}, t('cancel')),
		),
	);
}

function renderAddAccountSection(
	t: Translator,
	auth: ReturnType<typeof useAuthFlow>,
	pool: AccountPoolData | undefined,
	loadingAction: string | null,
	addTab: 'browser' | 'token' | 'api_key' | 'gemini_app',
	setAddTab: (tab: 'browser' | 'token' | 'api_key' | 'gemini_app') => void,
	saveGeminiKey: (payload: GeminiKeySavePayload) => Promise<boolean>,
	geminiApp: GeminiAppPoolController,
	showToast: (text: string, type?: ToastType) => void,
): unknown {
	const { addingAccount, flowActive } = auth;
	if (!addingAccount) return null;
	const geminiAppEnabled = geminiApp.data?.enabled === true;
	const activeAddTab = flowActive ? 'browser' : (addTab === 'gemini_app' && !geminiAppEnabled ? 'browser' : addTab);
	const heading = activeAddTab === 'api_key'
		? t('geminiKey.addBtn')
		: (activeAddTab === 'gemini_app' ? t('geminiApp.addBtn') : t('account.add'));
	return h('div', { style: S.authModal, role: 'group', 'aria-label': t('account.addCredential') },
		h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' } },
			h('div', { style: { fontWeight: 700, fontSize: '13.5px', display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--agy-text-primary)' } },
				uiIcon('plus', 13, 'var(--agy-bg-btn-primary)'),
				heading,
			),
			!flowActive ? h('div', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } },
				h(Button, {
					variant: activeAddTab === 'browser' ? 'primary' : 'default',
					size: 'sm', className: 'agy-btn',
					style: { height: '22px', fontSize: '11px', padding: '1px 8px' },
					onClick: () => { setAddTab('browser'); auth.setImportMode(false); },
				}, t('auth.browserTab')),
				h(Button, {
					variant: activeAddTab === 'token' ? 'primary' : 'default',
					size: 'sm', className: 'agy-btn',
					style: { height: '22px', fontSize: '11px', padding: '1px 8px' },
					onClick: () => { setAddTab('token'); auth.setImportMode(true); },
				}, t('auth.tokenTab')),
				h(Button, {
					variant: activeAddTab === 'api_key' ? 'primary' : 'default',
					size: 'sm', className: 'agy-btn',
					style: { height: '22px', fontSize: '11px', padding: '1px 8px' },
					onClick: () => { setAddTab('api_key'); },
				}, t('auth.apiKeyTab')),
				geminiAppEnabled ? h(Button, {
					variant: activeAddTab === 'gemini_app' ? 'primary' : 'default',
					size: 'sm', className: 'agy-btn',
					style: { height: '22px', fontSize: '11px', padding: '1px 8px' },
					onClick: () => { setAddTab('gemini_app'); },
				}, t('auth.geminiAppTab')) : null,
			) : null,
		),
		!flowActive
			? (activeAddTab === 'api_key'
				? h(AddGeminiKeyForm, {
					t,
					busy: loadingAction === 'config:geminiKey',
					onSave: saveGeminiKey,
					onCancel: () => { setAddTab('browser'); auth.setAddingAccount(false); },
				})
				: activeAddTab === 'gemini_app'
					? h(AddGeminiAppForm, {
						t,
						...(geminiApp.data?.defaultDriverKind ? { defaultDriverKind: geminiApp.data.defaultDriverKind } : {}),
						existingLocalCount: (geminiApp.data?.pool?.accounts ?? []).filter((a) => a.driverKind !== 'remote-worker').length,
						...(pool?.systemProxy ?? geminiApp.data?.systemProxy
							? { systemProxy: pool?.systemProxy ?? geminiApp.data?.systemProxy }
							: {}),
						...(geminiApp.data?.detectedEmail ? { detectedEmail: geminiApp.data.detectedEmail } : {}),
						...(geminiApp.data?.capabilities !== undefined ? { capabilities: geminiApp.data.capabilities } : {}),
						onRefreshProbe: () => geminiApp.refresh(true),
						busy: geminiApp.busy === 'add' || geminiApp.busy === 'probe',
						onSave: async (payload: AddGeminiAppAccountPayload) => {
							const ok = await geminiApp.addAccount(payload);
							if (ok) {
								if (geminiApp.data?.enabled !== true) {
									await geminiApp.setEnabled(true);
								}
								showToast(t('geminiApp.added'), 'success');
							}
							return ok;
						},
						onCancel: () => { setAddTab('browser'); auth.setAddingAccount(false); },
					})
					: (activeAddTab === 'token' || auth.importMode)
						? renderTokenImportForm(t, auth, pool, loadingAction)
						: renderBrowserOAuthForm(t, auth, pool, loadingAction))
			: renderWaitingCodeForm(t, auth, loadingAction),
	);
}

/**
 * Effort labels for the dropdowns. Localised when the locale defines the id,
 * otherwise agy's own English name (Low/Medium/High/Extra/Max) — the same
 * names the host's model menu shows, so both surfaces read identically.
 */
function effortLabels(t: Translator): EffortLabels {
	return {
		auto: t('config.translateEffortAuto'),
		level: (id: string) => {
			const key = ('effort.' + id) as Parameters<Translator>[0];
			const localised = t(key);
			return localised === key ? effortLabel(id) : localised;
		},
	};
}
