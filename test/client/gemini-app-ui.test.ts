import '../helpers/client-render.ts';
import { React, renderToStaticMarkup } from '../helpers/client-render.ts';
import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultConfig } from '../../src/common/types.ts';
import { defaultPoolData } from '../../src/common/pool-types.ts';
import { zh } from '../../src/client/locales/zh.ts';
import { renderConsoleTabContent, type ConsoleTabsProps } from '../../src/client/sections/ConsoleTabs.ts';
import {
	AddGeminiAppForm,
	GeminiAppCard,
	resolveAccountCapabilities,
	type GeminiAppPoolController,
} from '../../src/client/sections/GeminiAppPanel.ts';

const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement;

function makeTranslator(dict: Record<string, string>) {
	return ((key: string, vars?: Record<string, string | number>) => {
		const raw = dict[key] ?? key;
		return vars ? raw.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : raw;
	}) as never;
}

function makeController(overrides: Partial<GeminiAppPoolController['data']> = {}): GeminiAppPoolController {
	return {
		data: {
			ok: true,
			enabled: false,
			defaultDriverKind: 'local-macos',
			pool: { version: 1, policy: 'manual_order', accounts: [] },
			...overrides,
		},
		busy: null,
		refresh: async () => {},
		addAccount: async () => true,
		setEnabled: async () => true,
		setPolicy: async () => true,
		setActiveAccount: async () => true,
		toggleAccountEnabled: async () => true,
		removeAccount: async () => true,
		setAccountProxy: async () => true,
		clearCooldown: async () => true,
		reorderAccounts: async () => true,
	};
}

function baseProps(geminiApp?: GeminiAppPoolController): ConsoleTabsProps {
	const cfg = defaultConfig();
	const pool = {
		...defaultPoolData(),
		accounts: [{
			id: 'acc_1', alias: 'Primary', dir: '', enabled: true, createdAt: 1,
			cooldowns: {}, quotas: { google: { remainingFraction: 0.9, updatedAt: Date.now() } },
		}],
	};
	return {
		t: makeTranslator(zh),
		activeTab: 'accounts',
		onSelectTab: () => {},
		status: { ...cfg, version: '0.6.180', auth: { phase: 'ok' }, pool } as never,
		pool,
		accounts: pool.accounts,
		catalogModels: [],
		hiddenModelSet: new Set(),
		selectedModelSet: new Set(),
		loadingAction: null,
		effortLabels: { auto: 'auto', level: (x) => x },
		addAccountSection: null,
		proxyInputs: {},
		setProxyInputs: () => {},
		editingProxyId: null,
		setEditingProxyId: () => {},
		aliasInputs: {},
		setAliasInputs: () => {},
		editingAliasId: null,
		setEditingAliasId: () => {},
		expandedModels: {},
		toggleExpand: () => {},
		optimisticActiveByFamily: {},
		accountHandlers: {} as never,
		setCfg: async () => {},
		setMode: async () => {},
		setSelectedModels: async () => {},
		setHiddenModels: async () => {},
		copyImageCommand: () => {},
		showToast: () => {},
		...(geminiApp ? { geminiApp } : {}),
	};
}

test('hides Gemini App controls when disabled and empty so clean installs have no extra UI', () => {
	const ctrl = makeController({ enabled: false, pool: { version: 1, policy: 'manual_order', accounts: [] } });
	const html = renderToStaticMarkup(renderConsoleTabContent(baseProps(ctrl)));
	assert.equal(html.includes(zh['geminiApp.channelHeading']), false);
});

test('renders GeminiAppCard directly inside unified .agy-account-grid alongside OAuth cards', () => {
	const ctrl = makeController({
		enabled: true,
		pool: {
			version: 1,
			policy: 'manual_order',
			activeAccountId: 'gapp_1',
			accounts: [{
				id: 'gapp_1',
				alias: 'Desktop Main',
				driverKind: 'local-macos',
				email: 'desk@example.com',
				enabled: true,
				totalTasks: 3,
				successfulTasks: 2,
				failedTasks: 1,
				createdAt: 1,
			}],
		},
	});
	const tabHtml = renderToStaticMarkup(renderConsoleTabContent(baseProps(ctrl)));
	assert.ok(tabHtml.includes('Desktop Main'));
	assert.ok(tabHtml.includes('#2'), 'Gemini App card continues unified grid numbering after OAuth card #1');
	assert.ok(tabHtml.includes(zh['geminiApp.typeBadge']));
	assert.ok(tabHtml.includes('账号池 (2)'), 'Gemini App accounts count toward unified credential pool total');

	const gridStart = tabHtml.indexOf('class="agy-account-grid"');
	const scheduleStart = tabHtml.indexOf(zh['section.poolSchedule']);
	const appIdx = tabHtml.indexOf('Desktop Main');
	assert.ok(gridStart >= 0 && scheduleStart > gridStart);
	assert.ok(
		appIdx > gridStart && appIdx < scheduleStart,
		'Gemini App card must live inside .agy-account-grid above Pool Schedule',
	);
	assert.equal(
		tabHtml.includes(zh['geminiApp.channelHeading']),
		false,
		'redundant Gemini App channel on/off toggle must not render once accounts auto-enable it',
	);
	assert.equal(
		tabHtml.includes(zh['authMode.poolFallbackNoKeyHint']),
		false,
		'pool_fallback hint must not falsely claim OAuth-only when Gemini App accounts exist',
	);

	const readyCaps = { platform: 'darwin' as const, driverKind: 'local-macos' as const, taskMode: true, connectedFolders: true, backgroundDelivery: true, multiAccountMode: 'single' as const, maxConcurrentTasks: 15, supportsDynamicProxy: false, signedIn: true };
	const cardHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh), acc: ctrl.data!.pool!.accounts[0]!, unifiedIndex: 1, appIndex: 0, appTotal: 1,
		isActive: true, channelEnabled: true, geminiAppActive: true, capabilities: readyCaps, busy: null,
		onSetActive: async () => {}, onToggleEnabled: async () => {}, onClearCooldown: async () => {}, onRemove: async () => {}, onSaveProxy: async () => true,
	}));
	assert.ok(cardHtml.includes('desk@example.com'));
	assert.ok(cardHtml.includes(zh['status.inUse']), 'active Gemini App card shows 当前使用 badge');
	assert.ok(cardHtml.includes('⋯'), 'reuses OverflowMenu trigger');
	assert.equal(cardHtml.includes(zh['account.sync']), false, 'hides unsupported Sync button');
	assert.equal(cardHtml.includes(zh['account.warmup']), false, 'hides unsupported Warmup button');
	assert.equal(cardHtml.includes('local-macos'), false, 'must not leak internal driverKind tag to users');

	const inactiveHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh), acc: ctrl.data!.pool!.accounts[0]!, unifiedIndex: 1, appIndex: 0, appTotal: 2,
		isActive: false, channelEnabled: true, geminiAppActive: true, capabilities: readyCaps, busy: null,
		onSetActive: async () => {}, onToggleEnabled: async () => {}, onClearCooldown: async () => {}, onRemove: async () => {}, onSaveProxy: async () => true,
	}));
	assert.ok(inactiveHtml.includes(zh['account.setActive']), 'inactive Gemini App card shows 设为当前 button');

	const notOwnerHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh), acc: ctrl.data!.pool!.accounts[0]!, unifiedIndex: 1, appIndex: 0, appTotal: 1,
		isActive: false, channelEnabled: true, geminiAppActive: false, capabilities: readyCaps, busy: null,
		onSetActive: async () => {}, onToggleEnabled: async () => {}, onClearCooldown: async () => {}, onClaimRoute: async () => {}, onRemove: async () => {}, onSaveProxy: async () => true,
	}));
	assert.ok(notOwnerHtml.includes(zh['account.setActive']), 'channel on but OAuth owns the route: card offers 设为当前 to take it');
	assert.equal(notOwnerHtml.includes(zh['status.inUse']), false);

	// Isolated unprobed account must NEVER borrow the default instance's signedIn state.
	const isolatedAcc = { ...ctrl.data!.pool!.accounts[0]!, id: 'gapp_iso', email: undefined, profileDir: 'C:\\Profiles\\iso', driverKind: 'local-windows' as const };
	const defaultReady = { ...readyCaps, platform: 'win32' as const, driverKind: 'local-windows' as const, appVersion: '1.29.2', activeModel: 'Neon' };
	assert.equal(resolveAccountCapabilities({ capabilities: defaultReady, accountCapabilities: {} }, isolatedAcc), null);
	assert.equal(resolveAccountCapabilities({ capabilities: defaultReady, accountCapabilities: {} }, { ...isolatedAcc, profileDir: undefined }), defaultReady);
	const unprobedHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh), acc: isolatedAcc, unifiedIndex: 2, appIndex: 1, appTotal: 2,
		isActive: false, channelEnabled: true, geminiAppActive: true, capabilities: null, busy: null,
		onSetActive: async () => {}, onToggleEnabled: async () => {}, onClearCooldown: async () => {}, onLaunch: async () => {}, onRemove: async () => {}, onSaveProxy: async () => true,
	}));
	assert.ok(unprobedHtml.includes(zh['geminiApp.statusSignedOut']), 'unprobed isolated account fails closed as 未登录');
	assert.equal(unprobedHtml.includes(zh['account.setActive']), false, 'unprobed isolated account hides 设为当前');
	assert.ok(unprobedHtml.includes(zh['geminiApp.launchBtn']), 'unprobed isolated account offers 启动登录');

	const channelOffHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: ctrl.data!.pool!.accounts[0]!,
		unifiedIndex: 1,
		appIndex: 0,
		appTotal: 1,
		isActive: true,
		channelEnabled: false,
		busy: null,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onEnableChannel: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(channelOffHtml.includes(zh['geminiApp.channelDisabled']));
	assert.equal(channelOffHtml.includes(zh['config.on']), false, 'redundant channel-level 开启 button removed');
	assert.equal(channelOffHtml.includes(zh['credential.inactiveInStrategy']), false);

	const disabledAccHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: { ...ctrl.data!.pool!.accounts[0]!, enabled: false },
		unifiedIndex: 1,
		appIndex: 0,
		appTotal: 1,
		isActive: false,
		channelEnabled: true,
		busy: null,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onLaunch: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(disabledAccHtml.includes(zh['geminiApp.statusDisabled']), 'disabled card shows 已停用');
	assert.ok(disabledAccHtml.includes(zh['account.enable']), 'disabled card shows unified inline 启用 button');
	assert.equal(disabledAccHtml.includes(zh['geminiApp.launchBtn']), false, 'disabled card hides 启动登录');

	const disconnectedHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: { ...ctrl.data!.pool!.accounts[0]!, email: undefined },
		unifiedIndex: 1,
		appIndex: 0,
		appTotal: 1,
		isActive: true,
		channelEnabled: true,
		geminiAppActive: true,
		capabilities: {
			platform: 'darwin',
			driverKind: 'local-macos',
			taskMode: false,
			connectedFolders: false,
			backgroundDelivery: false,
			multiAccountMode: 'single',
			maxConcurrentTasks: 15,
			supportsDynamicProxy: true,
			diagnosticError: 'PERMISSION_DENIED: Accessibility needed',
		},
		busy: null,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(disconnectedHtml.includes(zh['geminiApp.statusDisconnected']));
	assert.ok(disconnectedHtml.includes('PERMISSION_DENIED'));
	assert.equal(disconnectedHtml.includes(zh['status.inUse']), false, 'disconnected card must not claim 当前使用');

	const awaitingLoginHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: {
			...ctrl.data!.pool!.accounts[0]!,
			driverKind: 'local-windows',
			profileDir: 'C:\\Profiles\\gapp_2',
			email: undefined,
		},
		unifiedIndex: 2,
		appIndex: 1,
		appTotal: 2,
		isActive: false,
		channelEnabled: true,
		geminiAppActive: false,
		capabilities: {
			platform: 'win32',
			driverKind: 'local-windows',
			taskMode: false,
			connectedFolders: false,
			backgroundDelivery: true,
			multiAccountMode: 'multi-profile',
			maxConcurrentTasks: 4,
			supportsDynamicProxy: true,
			appRunning: true,
			diagnosticError: '独立窗口已启动，请在 Gemini 窗口中完成 Google 登录',
		},
		busy: null,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(awaitingLoginHtml.includes(zh['geminiApp.statusSignedOut']), 'running isolated window awaiting sign-in shows 未登录');
	assert.equal(awaitingLoginHtml.includes(zh['geminiApp.statusDisconnected']), false, 'running isolated window must not show 未连接桌面端');
	assert.equal(awaitingLoginHtml.includes(zh['account.setActive']), false, 'unsigned-in card must not show contradictory 设为当前');

	const defaultAwaitingLoginHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: {
			...ctrl.data!.pool!.accounts[0]!,
			driverKind: 'local-windows',
			profileDir: undefined,
		},
		unifiedIndex: 1,
		appIndex: 0,
		appTotal: 2,
		isActive: false,
		channelEnabled: true,
		geminiAppActive: false,
		capabilities: {
			platform: 'win32',
			driverKind: 'local-windows',
			taskMode: false,
			connectedFolders: false,
			backgroundDelivery: true,
			multiAccountMode: 'multi-profile',
			maxConcurrentTasks: 4,
			supportsDynamicProxy: true,
			appRunning: true,
			signedIn: false,
			diagnosticError: 'OAuth 令牌交换超时，请检查代理后重新点击「启动登录」',
		},
		busy: null,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onClaimRoute: async () => {},
		onLaunch: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(defaultAwaitingLoginHtml.includes(zh['geminiApp.statusSignedOut']), 'running default window awaiting sign-in shows 未登录');
	assert.ok(defaultAwaitingLoginHtml.includes(zh['geminiApp.launchBtn']), 'running default window awaiting sign-in shows quick launch button');
	assert.equal(defaultAwaitingLoginHtml.includes(zh['account.setActive']), false, 'unsigned-in card must not show contradictory 设为当前');
	assert.equal(defaultAwaitingLoginHtml.includes(zh['geminiApp.statusDisconnected']), false, 'running default window must not show 未连接桌面端');

	const stoppedSignedOutHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: {
			...ctrl.data!.pool!.accounts[0]!,
			driverKind: 'local-windows',
			profileDir: 'C:\\Profiles\\gapp_2',
			email: undefined,
		},
		unifiedIndex: 2,
		appIndex: 1,
		appTotal: 2,
		isActive: false,
		channelEnabled: true,
		geminiAppActive: false,
		capabilities: {
			platform: 'win32',
			driverKind: 'local-windows',
			taskMode: false,
			connectedFolders: false,
			backgroundDelivery: true,
			multiAccountMode: 'multi-profile',
			maxConcurrentTasks: 4,
			supportsDynamicProxy: true,
			appVersion: '1.29.2',
			appRunning: false,
			signedIn: false,
		},
		busy: null,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onClaimRoute: async () => {},
		onLaunch: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(stoppedSignedOutHtml.includes(zh['geminiApp.statusSignedOut']), 'stopped unsigned-in profile shows 未登录');
	assert.equal(stoppedSignedOutHtml.includes(zh['geminiApp.statusReady']), false, 'stopped unsigned-in profile must not show 已登录');
	assert.equal(stoppedSignedOutHtml.includes(zh['account.setActive']), false, 'stopped unsigned-in profile must not show 设为当前');

	const launchingHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: {
			...ctrl.data!.pool!.accounts[0]!,
			driverKind: 'local-windows',
			profileDir: undefined,
		},
		unifiedIndex: 1,
		appIndex: 0,
		appTotal: 2,
		isActive: false,
		channelEnabled: true,
		geminiAppActive: false,
		capabilities: {
			platform: 'win32',
			driverKind: 'local-windows',
			taskMode: false,
			connectedFolders: false,
			backgroundDelivery: true,
			multiAccountMode: 'multi-profile',
			maxConcurrentTasks: 4,
			supportsDynamicProxy: true,
			appRunning: true,
		},
		busy: `launch:${ctrl.data!.pool!.accounts[0]!.id}`,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onProbe: async () => {},
		onLaunch: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(launchingHtml.includes('agy-spinner'), 'launch button shows loading spinner');
	assert.ok(launchingHtml.includes(zh['geminiApp.launching']), 'launch button shows 启动中…');
	assert.equal(launchingHtml.includes(zh['geminiApp.reprobe']), false, 're-probe lives inside the overflow menu instead of cluttering the card header');

	const probingHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: {
			...ctrl.data!.pool!.accounts[0]!,
			driverKind: 'local-windows',
			profileDir: undefined,
		},
		unifiedIndex: 1,
		appIndex: 0,
		appTotal: 2,
		isActive: false,
		channelEnabled: true,
		geminiAppActive: false,
		capabilities: {
			platform: 'win32',
			driverKind: 'local-windows',
			taskMode: false,
			connectedFolders: false,
			backgroundDelivery: true,
			multiAccountMode: 'multi-profile',
			maxConcurrentTasks: 4,
			supportsDynamicProxy: true,
			appRunning: true,
		},
		busy: null,
		probing: true,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onProbe: async () => {},
		onLaunch: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.equal(probingHtml.includes(zh['geminiApp.reprobe']), false, 'overflow-only re-probe does not render inline during background check');

	const liveConnectedHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: { ...ctrl.data!.pool!.accounts[0]!, email: undefined },
		unifiedIndex: 1,
		appIndex: 0,
		appTotal: 1,
		isActive: true,
		channelEnabled: true,
		geminiAppActive: true,
		capabilities: {
			platform: 'darwin',
			driverKind: 'local-macos',
			taskMode: true,
			connectedFolders: true,
			backgroundDelivery: true,
			multiAccountMode: 'single',
			maxConcurrentTasks: 15,
			supportsDynamicProxy: true,
			appVersion: '1.156.8.1774',
			appRunning: true,
			detectedAccountHint: 'user1 (q***19)',
			activeModel: 'Neon',
			connectedFolder: 'dsh-agy-link',
		},
		busy: null,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(liveConnectedHtml.includes('Gemini.app 1.156.8.1774'));
	assert.ok(liveConnectedHtml.includes('user1 (q***19)'));
	assert.ok(liveConnectedHtml.includes('Neon'));
	assert.ok(liveConnectedHtml.includes('dsh-agy-link'));
	assert.ok(liveConnectedHtml.includes(zh['geminiApp.statusReady']), 'signed-in card shows 已登录');
	assert.equal((liveConnectedHtml.match(/user1 \(q\*\*\*19\)/g) ?? []).length, 1, 'account hint appears only once in the badge, never duplicated in footer');
});

test('AddGeminiAppForm aligns with OAuth form (optional alias, global proxy inheritance, auto-detected email, no platform selector)', () => {
	const macHtml = renderToStaticMarkup(createElement(AddGeminiAppForm, {
		t: makeTranslator(zh),
		defaultDriverKind: 'local-macos',
		systemProxy: 'http://127.0.0.1:7890',
		detectedEmail: 'alice@gmail.com',
		busy: false,
		onSave: async () => true,
		onCancel: () => {},
	}));
	assert.ok(macHtml.includes(zh['account.aliasPlaceholder']));
	assert.ok(macHtml.includes(`${zh['account.proxyPlaceholder']} (http://127.0.0.1:7890)`));
	assert.ok(macHtml.includes('alice@gmail.com'));
	assert.ok(macHtml.includes(zh['geminiApp.addBtn']));
	assert.equal(macHtml.includes('必填'), false, 'alias must be optional like other forms');
	assert.equal(macHtml.includes('disabled=""'), false, 'submit button must be enabled when alias/email are blank on macOS');
	assert.equal(macHtml.includes('<select'), false, 'must not show a driver platform selector');
	assert.equal(macHtml.includes(zh['geminiApp.endpointPlaceholder']), false);
	assert.equal(macHtml.includes(zh['geminiApp.profilePlaceholder']), false);

	const winHtml = renderToStaticMarkup(createElement(AddGeminiAppForm, {
		t: makeTranslator(zh),
		defaultDriverKind: 'local-windows',
		busy: false,
		onSave: async () => true,
		onCancel: () => {},
	}));
	assert.ok(winHtml.includes(zh['geminiApp.profilePlaceholder']));
	assert.equal(winHtml.includes('<select'), false);

	const linuxHtml = renderToStaticMarkup(createElement(AddGeminiAppForm, {
		t: makeTranslator(zh),
		defaultDriverKind: 'remote-worker',
		busy: false,
		onSave: async () => true,
		onCancel: () => {},
	}));
	assert.ok(linuxHtml.includes(zh['geminiApp.endpointPlaceholder']));
	assert.equal(linuxHtml.includes('<select'), false);
});

test('Gemini-family 当前使用 is exclusive between OAuth credentials and the Gemini App channel', () => {
	const appPool = {
		version: 1 as const,
		policy: 'manual_order' as const,
		activeAccountId: 'gapp_1',
		accounts: [{
			id: 'gapp_1',
			alias: 'Desktop Main',
			driverKind: 'local-macos' as const,
			enabled: true,
			totalTasks: 0,
			successfulTasks: 0,
			failedTasks: 0,
			createdAt: 1,
		}],
	};
	const propsWith = (ctrl: GeminiAppPoolController): ConsoleTabsProps => {
		const props = baseProps(ctrl);
		const pool = {
			...props.pool!,
			activeAccountId: 'acc_1',
			activeAccountIds: { ...(props.pool!.activeAccountIds ?? {}), google: 'acc_1' },
		};
		return { ...props, pool, status: { ...props.status!, pool } as never };
	};
	// OAuth family badges render the label twice (title attr + text); the Gemini App badge only once.
	const countInUse = (html: string): number => html.split(zh['status.inUse']).length - html.split(`title="${zh['status.inUse']}"`).length;

	const readyCap = {
		platform: 'darwin' as const, driverKind: 'local-macos' as const, taskMode: true,
		connectedFolders: true, backgroundDelivery: true, multiAccountMode: 'single' as const,
		maxConcurrentTasks: 15, supportsDynamicProxy: false, signedIn: true,
	};
	const appActiveHtml = renderToStaticMarkup(renderConsoleTabContent(
		propsWith(makeController({ enabled: true, active: true, pool: appPool, capabilities: readyCap, accountCapabilities: { gapp_1: readyCap } })),
	));
	assert.equal(countInUse(appActiveHtml), 1, 'Gemini App owns the Gemini route: only its card says 当前使用');
	const appCardIdx = appActiveHtml.indexOf('Desktop Main');
	const inUseIdx = appActiveHtml.indexOf(zh['status.inUse']);
	assert.ok(inUseIdx > appCardIdx && appCardIdx >= 0, 'the single 当前使用 belongs to the Gemini App card');

	const oauthActiveHtml = renderToStaticMarkup(renderConsoleTabContent(
		propsWith(makeController({ enabled: true, active: false, pool: appPool, capabilities: readyCap, accountCapabilities: { gapp_1: readyCap } })),
	));
	assert.equal(countInUse(oauthActiveHtml), 1, 'OAuth owns the Gemini route: only the OAuth card says 当前使用');
	const oauthInUseIdx = oauthActiveHtml.indexOf(zh['status.inUse']);
	assert.ok(oauthInUseIdx >= 0 && oauthInUseIdx < oauthActiveHtml.indexOf('Desktop Main'));
});
