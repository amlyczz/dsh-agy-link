// Modular console tabs and card-grouped panels for SettingsSection.
// Separates high-frequency account/quota controls from model/orchestrator setup,
// translation/image assistants, and low-frequency runtime/ecosystem settings.
import type { AccountPoolData, ManagedAccount } from '../../common/pool-types.ts';
import type { AuthMode } from '../../common/routing-types.ts';
import type { QuotaFamily } from '../../common/quota-bench.ts';
import { isOrchestratorModel } from '../../common/orchestrator.ts';
import { modelMatches } from '../../common/pool-types.ts';
import {
	catalogEfforts,
	geminiCatalogModels,
	translateEffortOptions,
	translateModelOptions,
	type EffortLabels,
} from '../config-options.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { h, useState } from '../react.ts';
import { isUiVisible, type CatalogModelView, type StatusPayload } from '../status.ts';
import { S } from '../styles.ts';
import { uiIcon } from '../icons.ts';
import { Button } from '../ui/Button.ts';
import { Row, rowCaption } from '../ui/Row.ts';
import { segGroup } from '../ui/SegGroup.ts';
import { Select } from '../ui/Select.ts';
import { Spinner } from '../ui/Spinner.ts';
import type { ToastType } from '../ui/Toast.ts';
import { AccountsPanel, type AccountsPanelHandlers } from './AccountsPanel.ts';
import { renderBtwRow } from './BtwSettingsRows.ts';
import { renderPoolWideCatalogRow } from './CatalogRows.ts';
import { ConversationsStorageRow } from './ConversationsStorageRow.ts';
import { EcosystemPanel } from './EcosystemPanel.ts';
import { type GeminiAppPoolController } from './GeminiAppPanel.ts';
import { renderImageRow } from './ImageSettingsRows.ts';
import { filterGeminiAppLineup } from '../../common/gemini-app-models.ts';
import { ModelsPanel } from './ModelsPanel.ts';
import { renderOrchestratorRows } from './OrchestratorSettingsRows.ts';
import { renderRoutingScheduleRows } from './RoutingPolicyRows.ts';
import {
	RuntimeControlsSection,
	renderBoolConfigRow,
	renderImageToolRow,
	renderSyncCustomizationsRow,
} from './RuntimeControlsRows.ts';
import { renderHeaderBadgeRow, renderOrchestrationVisibilityRows, renderTranslateVisibilityRows } from './VisibilityRows.ts';
import { WarmupStatusBar } from './WarmupStatusBar.ts';

export type ConsoleTabId = 'accounts' | 'models' | 'features' | 'runtime';

export interface ConsoleTabsProps {
	t: Translator;
	activeTab: ConsoleTabId;
	onSelectTab: (tab: ConsoleTabId) => void;
	status: StatusPayload;
	pool: AccountPoolData | undefined;
	accounts: ManagedAccount[];
	accountModels?: Readonly<Record<string, ReadonlyArray<CatalogModelView>>>;
	catalogModels: ReadonlyArray<CatalogModelView>;
	hiddenModelSet: Set<string>;
	selectedModelSet: Set<string>;
	loadingAction: string | null;
	effortLabels: EffortLabels;
	addAccountSection: unknown;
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
	optimisticActiveByFamily: Partial<Record<QuotaFamily, string>>;
	accountHandlers: AccountsPanelHandlers;
	setCfg: (key: string, value: unknown) => Promise<void>;
	setMode: (mode: string) => Promise<void>;
	setSelectedModels: (ids: ReadonlyArray<string>) => Promise<void>;
	setHiddenModels: (ids: ReadonlyArray<string>) => Promise<void>;
	copyImageCommand: () => void;
	showToast: (text: string, type?: ToastType) => void;
	addingAccount?: boolean;
	isWarmupAllBusy?: boolean;
	isRefreshAllBusy?: boolean;
	onAddAccount?: () => void;
	onAddApiKey?: () => void;
	onWarmupAll?: () => void;
	onRefreshAll?: () => void;
	geminiApp?: GeminiAppPoolController;
}

function sectionCard(key: string, title: string, children: unknown[], rightHead?: unknown): unknown {
	return h('div', { key, style: S.sectionCard },
		h('div', { style: S.sectionCardHead },
			h('span', { style: S.sectionCardTitle }, title),
			rightHead ?? null,
		),
		...children,
	);
}

function visibleModelCount(
	catalogModels: ReadonlyArray<CatalogModelView>,
	hiddenModelSet: Set<string>,
	selectedModelSet: Set<string>,
): number {
	if (catalogModels.length === 0) return 0;
	const unrestricted = selectedModelSet.size === 0;
	const hidden = Array.from(hiddenModelSet);
	const selected = Array.from(selectedModelSet);
	return catalogModels.filter((m) =>
		!hidden.some((h) => modelMatches(h, m.id)) && (unrestricted || selected.some((w) => modelMatches(w, m.id))),
	).length;
}

export function renderConsoleTabBar(params: {
	t: Translator;
	activeTab: ConsoleTabId;
	onSelectTab: (tab: ConsoleTabId) => void;
	accountCount: number;
	visibleModels: number;
	totalModels: number;
}): unknown {
	const { t, activeTab, onSelectTab, accountCount, visibleModels, totalModels } = params;
	const tabs: Array<{ id: ConsoleTabId; label: string; badge?: string }> = [
		{ id: 'accounts', label: t('tab.accounts'), badge: String(accountCount) },
		{
			id: 'models',
			label: t('tab.models'),
			...(totalModels > 0 ? { badge: `${visibleModels}/${totalModels}` } : {}),
		},
		{ id: 'features', label: t('tab.features') },
		{ id: 'runtime', label: t('tab.runtime') },
	];
	return h('div', { className: 'agy-console-tabs', role: 'tablist', 'aria-label': t('console.title'), style: S.tabBar },
		...tabs.map((tab, idx) => {
			const active = activeTab === tab.id;
			const onKeyDown = (e: { key?: string; preventDefault?: () => void; currentTarget?: unknown }) => {
				let nextIdx: number | null = null;
				if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
				else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
				else if (e.key === 'Home') nextIdx = 0;
				else if (e.key === 'End') nextIdx = tabs.length - 1;
				if (nextIdx === null) return;
				e.preventDefault?.();
				const nextTab = tabs[nextIdx]!;
				onSelectTab(nextTab.id);
				const parent = (e.currentTarget as { parentElement?: { querySelector?: (sel: string) => { focus?: () => void } | null } } | null)?.parentElement;
				parent?.querySelector?.(`[data-tab="${nextTab.id}"]`)?.focus?.();
			};
			return h('button', {
				key: tab.id,
				id: `agy-tab-${tab.id}`,
				type: 'button',
				role: 'tab',
				'aria-selected': active,
				'aria-controls': `agy-tabpanel-${tab.id}`,
				tabIndex: active ? 0 : -1,
				'data-tab': tab.id,
				style: active ? S.tabBtnActive : S.tabBtn,
				onClick: () => onSelectTab(tab.id),
				onKeyDown,
			},
				h('span', null, tab.label),
				tab.badge !== undefined ? h('span', { style: S.tabCount }, tab.badge) : null,
			);
		}),
	);
}

function SlashDocsDisclosure(props: { t: Translator }): unknown {
	const { t } = props;
	const [open, setOpen] = useState(false);
	return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
		h('button', {
			type: 'button',
			className: 'agy-disclosure-btn',
			onClick: () => setOpen((v) => !v),
		}, `${t('slash.docsToggle')} ${open ? '▾' : '▸'}`),
		open ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
			h(Row, {
				key: 'slash-direct',
				left: rowCaption(t('slash.directTitle'), t('slash.directDesc')),
				right: h('code', { style: { fontSize: '11px', color: 'var(--agy-text-secondary)', wordBreak: 'break-word' } }, t('slash.directList')),
			}),
			h(Row, {
				key: 'slash-meta',
				left: rowCaption(t('slash.metaTitle'), t('slash.metaDesc')),
				right: h('code', { style: { fontSize: '11px', color: 'var(--agy-text-secondary)', wordBreak: 'break-word' } }, t('slash.metaList')),
			}),
		) : null,
	);
}

function renderAccountsToolbar(p: ConsoleTabsProps): unknown {
	const { t } = p;
	return h('div', { className: 'agy-toolbar' },
		h('div', { className: 'agy-header-actions', style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', maxWidth: '100%' } },
			(!p.addingAccount && p.onAddAccount) ? h(Button, {
				variant: 'primary', size: 'sm', className: 'agy-btn',
				style: { gap: '5px', height: '28px', padding: '3px 10px', fontSize: '12px' },
				onClick: p.onAddAccount,
			}, uiIcon('plus', 12, '#ffffff'), ` ${t('account.addCredential')}`) : null,
			p.onWarmupAll ? h(Button, {
				variant: 'default', size: 'sm', className: 'agy-btn',
				style: { gap: '5px', height: '28px', padding: '3px 10px', fontSize: '12px' },
				disabled: p.isWarmupAllBusy === true,
				onClick: p.onWarmupAll,
			}, ...(p.isWarmupAllBusy ? [Spinner(), t('header.warmingUp')] : [uiIcon('flame', 12, '#f97316'), ` ${t('header.warmup')}`])) : null,
			p.onRefreshAll ? h(Button, {
				variant: 'default', size: 'sm', className: 'agy-btn',
				style: { gap: '5px', height: '28px', padding: '3px 10px', fontSize: '12px' },
				disabled: p.isRefreshAllBusy === true,
				onClick: p.onRefreshAll,
			}, ...(p.isRefreshAllBusy ? [Spinner(), t('header.refreshing')] : [uiIcon('refresh', 12, 'var(--agy-text-btn)'), ` ${t('header.refreshQuota')}`])) : null,
		),
	);
}

function renderAccountsTab(p: ConsoleTabsProps): unknown {
	const { t, status, pool, accounts, loadingAction, setCfg } = p;
	const curMode: AuthMode = status.authMode === 'gemini_api_key'
		? 'gemini_api_key'
		: (status.authMode === 'pool_fallback' ? 'pool_fallback' : 'google_pool');
	const geminiKeys = status.geminiKeyPool?.keys ?? [];
	const activeGeminiKeyId = status.geminiKeyPool?.activeKeyId ?? status.geminiKeyPool?.resolvedActiveKeyId;
	const pinnedGeminiKeyId = status.geminiKeyPool?.activeKeyId;
	const geminiKeyManualPinAt = status.geminiKeyPool?.manualPinAt;
	const geminiAppCount = p.geminiApp?.data?.enabled === true ? (p.geminiApp.data.pool?.accounts?.length ?? 0) : 0;
	const totalCredentials = accounts.length + geminiKeys.length + geminiAppCount;

	return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
		renderAccountsToolbar(p),
		p.addAccountSection,
		h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 2px', gap: '8px', flexWrap: 'wrap' } },
			h('span', { style: { fontWeight: 700, fontSize: '12.5px', color: 'var(--agy-text-primary)' } },
				t('account.poolHeading', { count: totalCredentials })),
			h(WarmupStatusBar, { t, warmupState: status.warmupState ?? null, accounts }),
		),
		h(AccountsPanel, {
			t, pool, accounts, accountModels: p.accountModels, loadingAction,
			lowQuotaCooldown: status.lowQuotaCooldown !== false,
			quotaRefreshing: status.quotaRefreshing ?? [],
			warmupState: status.warmupState ?? null,
			proxyInputs: p.proxyInputs, setProxyInputs: p.setProxyInputs,
			editingProxyId: p.editingProxyId, setEditingProxyId: p.setEditingProxyId,
			aliasInputs: p.aliasInputs, setAliasInputs: p.setAliasInputs,
			editingAliasId: p.editingAliasId, setEditingAliasId: p.setEditingAliasId,
			expandedModels: p.expandedModels, toggleExpand: p.toggleExpand,
			optimisticActiveByFamily: p.optimisticActiveByFamily,
			geminiKeys,
			...(activeGeminiKeyId !== undefined ? { activeGeminiKeyId } : {}),
			...(pinnedGeminiKeyId !== undefined ? { pinnedGeminiKeyId } : {}),
			...(geminiKeyManualPinAt !== undefined ? { geminiKeyManualPinAt } : {}),
			...(status.poolSelectionPolicy !== undefined ? { poolSelectionPolicy: status.poolSelectionPolicy } : {}),
			...(status.credentialOrder !== undefined ? { credentialOrder: status.credentialOrder } : {}),
			authMode: curMode,
			...(p.geminiApp ? { geminiApp: p.geminiApp } : {}),
			onShowToast: p.showToast,
			handlers: p.accountHandlers,
		}),
		sectionCard('pool-schedule', t('section.poolSchedule'), renderRoutingScheduleRows({
			t,
			status,
			curMode,
			loadingAction,
			setCfg,
			showToast: p.showToast,
			...(p.geminiApp ? { geminiApp: p.geminiApp } : {}),
			...(p.onAddApiKey ? { onOpenAddApiKey: p.onAddApiKey } : {}),
			onSaveGeminiKey: (payload) => (p.accountHandlers.saveGeminiKey ? p.accountHandlers.saveGeminiKey(payload) : Promise.resolve(false)),
		})),
	);
}

function renderDefaultEffortRow(p: ConsoleTabsProps, visibleCatalog: ReadonlyArray<CatalogModelView>): unknown {
	const { t, status, loadingAction, setCfg, effortLabels } = p;
	const value = status.defaultEffort ?? '';
	const levels = catalogEfforts(visibleCatalog);
	const configured = value.trim().toLowerCase();
	const shown = configured !== '' && !levels.includes(configured) ? [...levels, configured] : levels;
	return h(Row, {
		key: 'default-effort',
		left: rowCaption(t('config.defaultEffort'), t('config.defaultEffortDesc')),
		right: segGroup([
			h(Button, {
				variant: value === '' ? 'segActive' : 'seg',
				disabled: loadingAction === 'config:defaultEffort',
				onClick: () => void setCfg('defaultEffort', ''),
			}, t('effort.auto')),
			...shown.map((level) => h(Button, {
				key: level,
				variant: value === level ? 'segActive' : 'seg',
				disabled: loadingAction === 'config:defaultEffort',
				onClick: () => void setCfg('defaultEffort', level),
			}, effortLabels.level(level))),
		]),
	});
}

function renderModelsTab(p: ConsoleTabsProps, visibleCatalog: ReadonlyArray<CatalogModelView>): unknown {
	const { t, status, hiddenModelSet, selectedModelSet, loadingAction, setCfg } = p;
	const showOrch = isUiVisible(status, 'showOrchestration');
	return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
		sectionCard('model-catalog', t('section.modelCatalog'), [
			renderPoolWideCatalogRow({ t, status, loadingAction, setCfg }),
			h('div', { key: 'div', style: { borderTop: '1px solid var(--agy-border-divider)', paddingTop: '8px' } },
				h(ModelsPanel, {
					t, catalogModels: visibleCatalog, hiddenModelSet, selectedModelSet, loadingAction,
					setSelectedModels: p.setSelectedModels, setHiddenModels: p.setHiddenModels,
				}),
			),
		]),
		sectionCard('thinking-orch', t('section.thinkingOrchestrator'), [
			renderDefaultEffortRow(p, visibleCatalog),
			...(showOrch ? renderOrchestratorRows(t, status, visibleCatalog, loadingAction, setCfg, p.effortLabels) : []),
		]),
	);
}

function renderExperimentalSection(t: Translator, geminiApp?: GeminiAppPoolController): unknown {
	if (!geminiApp) return null;
	return sectionCard('experimental', t('section.experimental'), [
		h(Row, {
			key: 'gemini-app-experimental',
			left: h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 } },
				h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
					h('span', { style: { fontWeight: 600, fontSize: '12.5px', color: 'var(--agy-text-primary)' } }, t('geminiApp.experimentalTitle')),
					h('span', {
						style: {
							...S.badgeTag!,
							background: 'var(--agy-warn-bg)',
							color: 'var(--agy-warn-text)',
							border: '1px solid var(--agy-warn-border)',
							fontSize: '10px',
							fontWeight: 700,
							padding: '1px 6px',
							whiteSpace: 'nowrap',
						},
					}, t('geminiApp.experimentalBadge')),
				),
				h('div', { style: { fontSize: '11.5px', color: 'var(--agy-text-tertiary)', lineHeight: 1.45 } }, t('geminiApp.experimentalDesc')),
			),
			right: segGroup([
				h(Button, {
					key: 'on',
					variant: geminiApp.data?.enabled === true ? 'segActive' : 'seg',
					disabled: geminiApp.busy === 'cfg:enabled',
					onClick: () => void geminiApp.setEnabled(true),
				}, t('config.on')),
				h(Button, {
					key: 'off',
					variant: geminiApp.data?.enabled !== true ? 'segActive' : 'seg',
					disabled: geminiApp.busy === 'cfg:enabled',
					onClick: () => void geminiApp.setEnabled(false),
				}, t('config.off')),
			]),
		}),
	]);
}

function renderFeaturesTab(p: ConsoleTabsProps, visibleCatalog: ReadonlyArray<CatalogModelView>): unknown {
	const { t, status, loadingAction, setCfg, effortLabels } = p;
	return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
		sectionCard('translation', t('section.translation'), [
			h(Row, {
				key: 'auto-tsl',
				style: { gap: '8px 10px' },
				left: rowCaption(t('config.autoTranslate'), t('config.autoTranslateDesc')),
				right: h('div', { style: S.cfgRowRight },
					segGroup([
						h(Button, {
							variant: status.autoTranslate === true ? 'segActive' : 'seg',
							disabled: loadingAction === 'config:autoTranslate',
							onClick: () => void setCfg('autoTranslate', true),
						}, t('config.on')),
						h(Button, {
							variant: status.autoTranslate !== true ? 'segActive' : 'seg',
							disabled: loadingAction === 'config:autoTranslate',
							onClick: () => void setCfg('autoTranslate', false),
						}, t('config.off')),
					]),
					h(Select, {
						value: status.translateModel ?? '',
						ariaLabel: t('config.translateModel'),
						title: t('config.translateModelDesc'),
						disabled: loadingAction === 'config:translateModel',
						onChange: (e: { target?: { value?: string } }) => void setCfg('translateModel', e?.target?.value ?? ''),
						options: translateModelOptions(status.translateModel ?? '', geminiCatalogModels(visibleCatalog), t('config.translateModelAuto')),
					}),
					h(Select, {
						value: status.translateEffort ?? '',
						ariaLabel: t('config.translateEffort'),
						title: t('config.translateEffortDesc'),
						style: { minWidth: '78px', maxWidth: '110px' },
						disabled: loadingAction === 'config:translateEffort',
						onChange: (e: { target?: { value?: string } }) => void setCfg('translateEffort', e?.target?.value ?? ''),
						options: translateEffortOptions(status.translateEffort ?? '', effortLabels, status.translateModel ?? '', visibleCatalog),
					}),
				),
			}),
			...renderTranslateVisibilityRows({ t, status, loadingAction, setCfg }),
			renderBoolConfigRow({
				t,
				title: t('config.tslEnabled'),
				desc: t('config.tslEnabledDesc'),
				cfgKey: 'tslEnabled',
				value: status.tslEnabled !== false,
				loadingAction,
				setCfg,
			}),
		]),
		sectionCard('image-gen', t('section.imageGen'), [
			renderImageRow(t, status, visibleCatalog, loadingAction, setCfg, p.copyImageCommand, effortLabels),
			renderImageToolRow({ t, status, loadingAction, setCfg }),
		]),
		sectionCard('btw', t('section.btw'), [
			renderBtwRow(t, status, visibleCatalog, loadingAction, setCfg, effortLabels),
			renderBoolConfigRow({
				t,
				title: t('config.btwEnabled'),
				desc: t('config.btwEnabledDesc'),
				cfgKey: 'btwEnabled',
				value: status.btwEnabled !== false,
				loadingAction,
				setCfg,
			}),
		]),
		sectionCard('slash-commands', t('section.slashCommands'), [
			renderBoolConfigRow({
				t,
				title: t('config.slashCommandsEnabled'),
				desc: t('config.slashCommandsEnabledDesc'),
				cfgKey: 'slashCommandsEnabled',
				value: status.slashCommandsEnabled !== false,
				loadingAction,
				setCfg,
			}),
			h(SlashDocsDisclosure, { t }),
		]),
		sectionCard('ui-display', t('section.uiDisplay'), [
			renderHeaderBadgeRow({ t, status, loadingAction, setCfg }),
			...renderOrchestrationVisibilityRows({ t, status, loadingAction, setCfg }),
		]),
		renderExperimentalSection(t, p.geminiApp),
	);
}

function renderRuntimeTab(p: ConsoleTabsProps): unknown {
	const { t, status, loadingAction, setCfg, showToast } = p;
	return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
		sectionCard('execution', t('section.execution'), [
			h(RuntimeControlsSection, {
				t, status, loadingAction, setCfg,
				exclude: { imageTool: true, syncCustomizations: true },
			}),
		]),
		sectionCard('ecosystem', t('section.ecosystem'), [
			renderSyncCustomizationsRow({ t, status, loadingAction, setCfg }),
			h(EcosystemPanel, {
				t, currentAgent: status.agent ?? '', loadingAction, setCfg, showToast,
				defaultExpanded: false,
			}),
			h(ConversationsStorageRow, { t, showToast }),
		]),
	);
}

/**
 * The model universe this console lists is already resolved on the host by
 * `resolveUnifiedCatalogSnapshot` (active OAuth account, active Gemini API Key,
 * active Gemini App account, or pool-wide union when `poolWideCatalog` is on).
 * When the host didn't provide models yet and Gemini App owns the active route,
 * fall back to `GEMINI_APP_MODEL_LINEUP`.
 */
export function resolveConsoleCatalogModels(p: ConsoleTabsProps): ReadonlyArray<CatalogModelView> {
	if (p.catalogModels.length > 0) return p.catalogModels;
	if (p.geminiApp?.data?.enabled === true && p.geminiApp?.data?.active === true) {
		const pool = p.geminiApp.data.pool;
		const activeAcc = (pool?.activeAccountId ? pool.accounts.find((a) => a.id === pool.activeAccountId) : undefined) ?? pool?.accounts.find((a) => a.enabled);
		const caps = activeAcc ? (p.geminiApp.data.accountCapabilities?.[activeAcc.id] ?? (!activeAcc.profileDir ? p.geminiApp.data.capabilities : undefined)) : p.geminiApp.data.capabilities;
		const avail = caps?.availableModels ?? activeAcc?.availableModels ?? caps?.usageLimits?.availableModels;
		return filterGeminiAppLineup(avail).map((m) => ({ id: m.id, name: m.name }));
	}
	return p.catalogModels;
}

export function renderConsoleTabContent(p: ConsoleTabsProps): unknown {
	const showOrch = isUiVisible(p.status, 'showOrchestration');
	const catalogModels = resolveConsoleCatalogModels(p);
	const visibleCatalog = showOrch
		? catalogModels
		: catalogModels.filter((m) => !isOrchestratorModel(m.id));
	const visible = visibleModelCount(visibleCatalog, p.hiddenModelSet, p.selectedModelSet);
	const bar = renderConsoleTabBar({
		t: p.t,
		activeTab: p.activeTab,
		onSelectTab: p.onSelectTab,
		accountCount: p.accounts.length + (p.status.geminiKeyPool?.keys?.length ?? 0) + (p.geminiApp?.data?.enabled === true ? (p.geminiApp.data.pool?.accounts?.length ?? 0) : 0),
		visibleModels: visible,
		totalModels: visibleCatalog.length,
	});
	const body = p.activeTab === 'models'
		? renderModelsTab(p, visibleCatalog)
		: p.activeTab === 'features'
			? renderFeaturesTab(p, visibleCatalog)
			: p.activeTab === 'runtime'
				? renderRuntimeTab(p)
				: renderAccountsTab(p);
	return h('div', { style: { display: 'flex', flexDirection: 'column' } },
		h('div', { className: 'agy-console-tabs-wrap' }, bar),
		h('div', {
			role: 'tabpanel',
			id: `agy-tabpanel-${p.activeTab}`,
			'aria-labelledby': `agy-tab-${p.activeTab}`,
			tabIndex: 0,
		}, body),
	);
}
