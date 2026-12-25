import '../helpers/client-render.ts';
import { React, renderToStaticMarkup } from '../helpers/client-render.ts';
import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultConfig } from '../../src/common/types.ts';
import { defaultPoolData } from '../../src/common/pool-types.ts';
import { zh } from '../../src/client/locales/zh.ts';
import { renderConsoleTabContent, type ConsoleTabsProps } from '../../src/client/sections/ConsoleTabs.ts';
import { parseGeminiResetTimeIso, toSyntheticManagedAccount } from '../../src/client/sections/gemini-app-quota-adapter.ts';
import { AddGeminiAppForm, GeminiAppCard, type GeminiAppPoolController } from '../../src/client/sections/GeminiAppPanel.ts';

const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement;

function makeTranslator(dict: Record<string, string>) {
	return ((key: string, vars?: Record<string, string | number>) => {
		const raw = dict[key] ?? key;
		return vars ? raw.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : raw;
	}) as never;
}

test('parseGeminiResetTimeIso parses English and Chinese Gemini reset texts into ISO timestamps', () => {
	const now = new Date('2026-12-19T18:23:00+08:00').getTime();
	const iso5h = parseGeminiResetTimeIso('Resets at 7:57 PM', now);
	const isoWk = parseGeminiResetTimeIso('Resets Dec 22 at 10:57 AM', now);
	const isoZh = parseGeminiResetTimeIso('12月22日 10:57 重置', now);
	assert.ok(iso5h && new Date(iso5h).getTime() > now);
	assert.equal(isoWk, isoZh);
	assert.equal(new Date(isoWk!).getMonth(), 11);
	assert.equal(new Date(isoWk!).getDate(), 22);

	const synthetic = toSyntheticManagedAccount(
		{ id: 'g1', alias: 'q98', enabled: true, driverKind: 'local-windows', totalTasks: 1, successfulTasks: 1, failedTasks: 0, createdAt: now },
		{
			platform: 'win32', driverKind: 'local-windows', taskMode: true, connectedFolders: true,
			backgroundDelivery: true, multiAccountMode: 'multi-profile', maxConcurrentTasks: 15, supportsDynamicProxy: true,
			usageLimits: { tier: 'PRO', currentPercent: 11, currentResetText: 'Resets at 7:57 PM', weeklyPercent: 4, weeklyResetText: 'Resets Dec 22 at 10:57 AM', updatedAt: now },
		},
		now,
	);
	assert.equal(synthetic.quotas.google?.remainingFraction, 0.89);
	assert.equal(synthetic.quotas.google?.weeklyFraction, 0.96);
});

test('GeminiAppCard reuses shared QuotaPanel renderFamilyQuotaBar when usageLimits are present', () => {
	const html = renderToStaticMarkup(createElement(GeminiAppCard, {
		t: makeTranslator(zh),
		acc: {
			id: 'gapp_q',
			alias: 'q98',
			driverKind: 'local-windows',
			enabled: true,
			totalTasks: 8,
			successfulTasks: 6,
			failedTasks: 2,
			createdAt: 1,
		},
		unifiedIndex: 4,
		appIndex: 0,
		appTotal: 2,
		isActive: false,
		channelEnabled: true,
		geminiAppActive: true,
		capabilities: {
			platform: 'win32',
			driverKind: 'local-windows',
			taskMode: true,
			connectedFolders: true,
			backgroundDelivery: true,
			multiAccountMode: 'multi-profile',
			maxConcurrentTasks: 15,
			supportsDynamicProxy: true,
			appRunning: true,
			signedIn: true,
			usageLimits: {
				tier: 'PRO',
				currentPercent: 11,
				currentResetText: 'Resets at 7:57 PM',
				weeklyPercent: 4,
				weeklyResetText: 'Resets Dec 22 at 10:57 AM',
				updatedAt: Date.now(),
			},
		},
		busy: null,
		onSetActive: async () => {},
		onToggleEnabled: async () => {},
		onClearCooldown: async () => {},
		onRemove: async () => {},
		onSaveProxy: async () => true,
	}));
	assert.ok(html.includes('data-family="google"'), 'reuses shared family quota box');
	assert.ok(html.includes(zh['quota.fiveHour']), 'uses unified 5 小时额度 label');
	assert.ok(html.includes(zh['quota.weekly']), 'uses unified 周额度 label');
	assert.ok(html.includes('89%') && html.includes('96%'), 'shows remaining percentage pills');
	assert.ok(html.includes('↻ '), 'formats reset countdown with unified ↻ prefix');
	assert.equal(html.includes('Resets at 7:57 PM'), false, 'never leaks raw English reset string');
	assert.equal(html.includes('完成 6/8'), false, 'omits redundant task completion counter');
	assert.equal((html.match(new RegExp(zh['account.setActive'], 'g')) ?? []).length, 2, 'single 设为当前 button (title + label) inside family box only');
});

test('experimental Gemini App toggle gates account grid, pool count, features tab, and form notice', () => {
	const ctrl: GeminiAppPoolController = {
		data: {
			ok: true,
			enabled: false,
			defaultDriverKind: 'local-windows',
			pool: {
				version: 1,
				policy: 'manual_order',
				accounts: [{
					id: 'gapp_hidden',
					alias: 'Hidden Desktop',
					driverKind: 'local-windows',
					enabled: true,
					totalTasks: 0,
					successfulTasks: 0,
					failedTasks: 0,
					createdAt: 1,
				}],
			},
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
	const cfg = defaultConfig();
	const pool = {
		...defaultPoolData(),
		accounts: [{
			id: 'acc_1', alias: 'Primary', dir: '', enabled: true, createdAt: 1,
			cooldowns: {}, quotas: { google: { remainingFraction: 0.9, updatedAt: Date.now() } },
		}],
	};
	const makeProps = (activeTab: 'accounts' | 'features'): ConsoleTabsProps => ({
		t: makeTranslator(zh),
		activeTab,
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
		geminiApp: ctrl,
	});

	const accountsHtml = renderToStaticMarkup(renderConsoleTabContent(makeProps('accounts')));
	assert.equal(accountsHtml.includes('Hidden Desktop'), false, 'disabled experimental channel hides Gemini App cards');
	assert.ok(accountsHtml.includes('账号池 (1)'), 'disabled experimental channel excludes saved Gemini App accounts from count');

	const featuresHtml = renderToStaticMarkup(renderConsoleTabContent(makeProps('features')));
	assert.ok(featuresHtml.includes(zh['section.experimental']));
	assert.ok(featuresHtml.includes(zh['geminiApp.experimentalTitle']));
	assert.ok(featuresHtml.includes(zh['geminiApp.experimentalBadge']));
	assert.ok(featuresHtml.includes(zh['geminiApp.experimentalDesc']));
	assert.ok(featuresHtml.includes(zh['config.mediaTool']));
	assert.ok(featuresHtml.includes(zh['config.researchTool']));
	assert.equal(featuresHtml.includes(zh['config.paidMediaFallback']), false, 'paidMediaFallback stays hidden without a Gemini API Key');
	assert.equal(featuresHtml.includes(zh['config.experimentalToolNoBackend']), false, 'no warning while experimental tools are off');

	// Turning on mediaTool without an authorized backend shows an inline readiness hint;
	// adding a Gemini API Key in google_pool mode progressively reveals the paidMediaFallback Cost Gate toggle.
	const withKeyAndMedia = makeProps('features');
	withKeyAndMedia.status = {
		...withKeyAndMedia.status,
		authMode: 'google_pool',
		mediaTool: true,
		researchTool: false,
		paidMediaFallback: false,
		geminiApiKey: { configured: true, masked: 'AIza...1234', baseUrl: '' },
		mediaCapabilities: { authorized: [], available: ['image', 'video', 'music', 'tts', 'deep_research'] },
	};
	const gatedHtml = renderToStaticMarkup(renderConsoleTabContent(withKeyAndMedia));
	assert.ok(gatedHtml.includes(zh['config.paidMediaFallback']), 'paidMediaFallback appears when a Gemini API Key exists in non-standalone mode');
	assert.ok(gatedHtml.includes(zh['config.experimentalToolNoBackend']), 'inline readiness hint explains why enabled tool is not yet exposed');

	// Once an authorized backend is ready (and in standalone gemini_api_key mode), hint & redundant paid fallback disappear.
	const readyStandalone = makeProps('features');
	readyStandalone.status = {
		...readyStandalone.status,
		authMode: 'gemini_api_key',
		mediaTool: true,
		researchTool: true,
		paidMediaFallback: false,
		geminiApiKey: { configured: true, masked: 'AIza...1234', baseUrl: '' },
		mediaCapabilities: { authorized: ['image', 'video', 'music', 'tts', 'deep_research'], available: ['image', 'video', 'music', 'tts', 'deep_research'] },
	};
	const readyHtml = renderToStaticMarkup(renderConsoleTabContent(readyStandalone));
	assert.equal(readyHtml.includes(zh['config.paidMediaFallback']), false, 'standalone gemini_api_key mode omits redundant paidMediaFallback toggle');
	assert.equal(readyHtml.includes(zh['config.experimentalToolNoBackend']), false, 'no missing-backend warning when authorized backends are ready');

	const formHtml = renderToStaticMarkup(createElement(AddGeminiAppForm, {
		t: makeTranslator(zh),
		defaultDriverKind: 'local-windows',
		busy: false,
		onSave: async () => true,
		onCancel: () => {},
	}));
	assert.ok(formHtml.includes(zh['geminiApp.experimentalNotice']), 'form shows experimental harness caveat');
});
