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
	assert.ok(
		tabHtml.indexOf(zh['geminiApp.channelHeading']) > scheduleStart,
		'Channel on/off toggle lives inside Pool Schedule, not as a separate section below the grid',
	);

	const cardHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: ctrl.data!.pool!.accounts[0]!,
		unifiedIndex: 1,
		appIndex: 0,
		appTotal: 1,
		isActive: true,
		channelEnabled: true,
		geminiAppActive: true,
		busy: null,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(cardHtml.includes('desk@example.com'));
	assert.ok(cardHtml.includes(zh['status.inUse']), 'active Gemini App card shows 当前使用 badge');
	assert.ok(cardHtml.includes('⋯'), 'reuses OverflowMenu trigger');
	assert.equal(cardHtml.includes(zh['account.sync']), false, 'hides unsupported Sync button');
	assert.equal(cardHtml.includes(zh['account.warmup']), false, 'hides unsupported Warmup button');
	assert.equal(cardHtml.includes('local-macos'), false, 'must not leak internal driverKind tag to users');

	const inactiveHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: ctrl.data!.pool!.accounts[0]!,
		unifiedIndex: 1,
		appIndex: 0,
		appTotal: 2,
		isActive: false,
		channelEnabled: true,
		geminiAppActive: true,
		busy: null,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(inactiveHtml.includes(zh['account.setActive']), 'inactive Gemini App card shows 设为当前 button');

	const notOwnerHtml = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: ctrl.data!.pool!.accounts[0]!,
		unifiedIndex: 1,
		appIndex: 0,
		appTotal: 1,
		isActive: false,
		channelEnabled: true,
		geminiAppActive: false,
		busy: null,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onClaimRoute: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(notOwnerHtml.includes(zh['account.setActive']), 'channel on but OAuth owns the route: card offers 设为当前 to take it');
	assert.equal(notOwnerHtml.includes(zh['status.inUse']), false);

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
	assert.ok(channelOffHtml.includes(zh['config.on']));
	assert.equal(channelOffHtml.includes(zh['credential.inactiveInStrategy']), false);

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

	const appActiveHtml = renderToStaticMarkup(renderConsoleTabContent(
		propsWith(makeController({ enabled: true, active: true, pool: appPool })),
	));
	assert.equal(countInUse(appActiveHtml), 1, 'Gemini App owns the Gemini route: only its card says 当前使用');
	const appCardIdx = appActiveHtml.indexOf('Desktop Main');
	const inUseIdx = appActiveHtml.indexOf(zh['status.inUse']);
	assert.ok(inUseIdx > appCardIdx && appCardIdx >= 0, 'the single 当前使用 belongs to the Gemini App card');

	const oauthActiveHtml = renderToStaticMarkup(renderConsoleTabContent(
		propsWith(makeController({ enabled: true, active: false, pool: appPool })),
	));
	assert.equal(countInUse(oauthActiveHtml), 1, 'OAuth owns the Gemini route: only the OAuth card says 当前使用');
	const oauthInUseIdx = oauthActiveHtml.indexOf(zh['status.inUse']);
	assert.ok(oauthInUseIdx >= 0 && oauthInUseIdx < oauthActiveHtml.indexOf('Desktop Main'));
});
