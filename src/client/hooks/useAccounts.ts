// Account-pool action handlers. All writes go through the existing /pool/*
// endpoints; busy state stays per-action so one action never disables every
// control on the panel (see test/busy-scoping.test.ts).

import type { ManagedAccount } from '../../common/pool-types.ts';
import type { QuotaFamily } from '../../common/quota-bench.ts';
import { moveUnifiedCredential, resolveUnifiedCredentialOrder } from '../../common/credential-order.ts';
import { postJson, postPool } from '../api.ts';
import type { StatusPayload } from '../status.ts';
import type { ShowToast } from '../ui/Toast.ts';
import type { Translator } from './useTranslation.ts';
import { accountDisplayAlias, type AliasTranslator } from '../sections/account-alias.ts';
import type { GeminiKeySavePayload, LlmGatewaySavePayload } from '../../common/routing-types.ts';

export interface AccountsDeps {
	status: StatusPayload | null;
	refresh: () => Promise<void>;
	showToast: ShowToast;
	setLoadingAction: (value: string | null) => void;
	t: Translator;
	proxyInputs: Record<string, string>;
	setEditingProxyId: (id: string | null) => void;
	aliasInputs: Record<string, string>;
	setEditingAliasId: (id: string | null) => void;
	setOptimisticActiveByFamily: (updater: (prev: Partial<Record<QuotaFamily, string>>) => Partial<Record<QuotaFamily, string>>) => void;
}

export interface AccountActions {
	reorderAccounts: (newIds: string[]) => Promise<void>;
	moveAccount: (accId: string, delta: number) => Promise<void>;
	reorderCredentials: (newTokens: string[]) => Promise<void>;
	moveCredential: (token: string, delta: number) => Promise<void>;
	setActiveAccount: (id: string, family?: QuotaFamily) => Promise<void>;
	removeAccount: (id: string, alias: string) => Promise<void>;
	toggleAccountEnabled: (acc: ManagedAccount) => Promise<void>;
	refreshQuota: (id?: string) => Promise<void>;
	warmupAccount: (id?: string) => Promise<void>;
	saveProxy: (id: string) => Promise<void>;
	saveAlias: (id: string) => Promise<void>;
	clearCooldown: (id?: string, family?: QuotaFamily) => Promise<void>;
	claimResetCard: (id: string, resetId: string) => Promise<void>;
	setAccountCreditsOverride: (id: string, useG1Credits: boolean | null) => Promise<void>;
	refreshAccountCredits: (id: string) => Promise<void>;
	saveGeminiKey: (payload: GeminiKeySavePayload) => Promise<boolean>;
	saveGateway: (payload: LlmGatewaySavePayload) => Promise<boolean>;
}

export function useAccounts(deps: AccountsDeps): AccountActions {
	const actionFailed = (): void => {
		deps.showToast(deps.t('api.genericError'), 'error');
	};
	return {
		...reorderActions(deps, actionFailed),
		...lifecycleActions(deps, actionFailed),
		...quotaActions(deps, actionFailed),
		...extrasActions(deps, actionFailed),
	};
}

function reorderActions(
	deps: AccountsDeps,
	actionFailed: () => void,
): Pick<AccountActions, 'reorderAccounts' | 'moveAccount' | 'reorderCredentials' | 'moveCredential'> {
	const { status, refresh, showToast, setLoadingAction, t } = deps;

	const reorderAccounts = async (newIds: string[]): Promise<void> => {
		setLoadingAction('pool:reorder');
		const res = await postPool('reorder', { ids: newIds });
		setLoadingAction(null);
		if (res && res.ok) {
			await refresh();
			showToast(t('account.reordered'), 'success');
		} else {
			actionFailed();
		}
	};

	const moveAccount = async (accId: string, delta: number): Promise<void> => {
		const ids = (status?.pool?.accounts ?? []).map((a) => a.id);
		const idx = ids.indexOf(accId);
		if (idx === -1) return;
		const newIdx = idx + delta;
		if (newIdx < 0 || newIdx >= ids.length) return;
		const [moved] = ids.splice(idx, 1);
		if (moved) ids.splice(newIdx, 0, moved);
		await reorderAccounts(ids);
	};

	const reorderCredentials = async (newTokens: string[]): Promise<void> => {
		setLoadingAction('pool:reorder');
		const res = await postJson('/plugins/agy-link/config', { key: 'credentialOrder', value: newTokens });
		setLoadingAction(null);
		if (res && res.ok) {
			await refresh();
			showToast(t('account.reordered'), 'success');
		} else {
			actionFailed();
		}
	};

	const moveCredential = async (token: string, delta: number): Promise<void> => {
		const hasGatewayToken = (status?.credentialOrder ?? []).includes('llm_gateway');
		const tokens = resolveUnifiedCredentialOrder(
			(status?.pool?.accounts ?? []).map((a) => a.id),
			(status?.geminiKeyPool?.keys ?? []).map((k) => k.id),
			status?.credentialOrder,
			hasGatewayToken,
		).map((r) => r.token);
		const next = moveUnifiedCredential(tokens, token, delta);
		if (!next) return;
		await reorderCredentials(next);
	};

	return { reorderAccounts, moveAccount, reorderCredentials, moveCredential };
}

function lifecycleActions(
	deps: AccountsDeps,
	actionFailed: () => void,
): Pick<AccountActions, 'setActiveAccount' | 'removeAccount' | 'toggleAccountEnabled' | 'saveAlias'> {
	const { refresh, showToast, setLoadingAction, t, setOptimisticActiveByFamily, aliasInputs, setEditingAliasId } = deps;

	const saveAlias = async (id: string): Promise<void> => {
		const alias = (aliasInputs[id] ?? '').trim();
		if (alias === '') {
			// An empty label would leave the card nameless; keep the editor open.
			showToast(t('account.renameEmpty'), 'error');
			return;
		}
		setLoadingAction(`alias:${id}`);
		try {
			const res = await postPool('alias', { id, alias });
			if (res === null || res?.ok === false) {
				actionFailed();
				return;
			}
			await refresh();
			setEditingAliasId(null);
			showToast(t('account.renamed'), 'success');
		} finally {
			setLoadingAction(null);
		}
	};

	const setActiveAccount = async (id: string, family: QuotaFamily = 'google'): Promise<void> => {
		setOptimisticActiveByFamily((prev) => ({ ...prev, [family]: id }));
		setLoadingAction(`active:${id}:${family}`);
		const clearOpt = () => {
			setOptimisticActiveByFamily((prev) => {
				if (prev[family] !== id) return prev;
				const next = { ...prev };
				delete next[family];
				return next;
			});
		};
		try {
			const res = await postPool('set-active', { id, family });
			if (res && res.ok) {
				await refresh();
				showToast(t('account.activeSet'), 'success');
			} else {
				clearOpt();
				showToast(res?.error || t('account.activeSetFailed'), 'error');
			}
		} catch {
			clearOpt();
			showToast(t('account.activeSetFailed'), 'error');
		} finally {
			clearOpt();
			setLoadingAction(null);
		}
	};

	const removeAccount = async (id: string, alias: string): Promise<void> => {
		setLoadingAction(`remove:${id}`);
		const res = await postPool('remove', { id });
		if (res === null || res?.ok === false) {
			setLoadingAction(null);
			actionFailed();
			return;
		}
		await refresh();
		setLoadingAction(null);
		showToast(t('account.removed', { alias }), 'info');
	};

	const toggleAccountEnabled = async (acc: ManagedAccount): Promise<void> => {
		const nextState = !acc.enabled;
		setLoadingAction(`enable:${acc.id}`);
		const res = await postPool('enable', { id: acc.id, enabled: nextState });
		if (res === null || res?.ok === false) {
			setLoadingAction(null);
			actionFailed();
			return;
		}
		await refresh();
		setLoadingAction(null);
		const accounts = deps.status?.pool?.accounts ?? [];
		const displayAlias = accountDisplayAlias(deps.t as unknown as AliasTranslator, acc, accounts.indexOf(acc));
		showToast(t(nextState ? 'account.enabledToast' : 'account.disabledToast', { alias: displayAlias }), 'success');
	};

	return { setActiveAccount, removeAccount, toggleAccountEnabled, saveAlias };
}

function quotaActions(
	deps: AccountsDeps,
	actionFailed: () => void,
): Pick<AccountActions, 'refreshQuota' | 'warmupAccount' | 'saveProxy' | 'clearCooldown'> {
	const { refresh, showToast, setLoadingAction, t, proxyInputs, setEditingProxyId } = deps;


	const refreshQuota = async (id?: string): Promise<void> => {
		setLoadingAction(id ? `refresh:${id}` : 'refresh:all');
		try {
			const res = await postPool('refresh-quota', { id });
			if (res === null || res?.ok === false) {
				actionFailed();
				return;
			}
			await refresh();
			// The host answers `alreadyRunning` when this key was still in flight.
			// Saying "已开始刷新" then was a lie: the click did nothing for up to
			// QUOTA_REFRESH_DEDUP_MS, which is why a slow pool looked stuck.
			if (res?.alreadyRunning === true) {
				showToast(t('quota.refreshInProgress'), 'info');
				return;
			}
			// The host answers immediately and refreshes in the background; the
			// 3s status poll delivers the new numbers. Saying "refreshed" here
			// used to be a lie (and the old blocking request left the spinner
			// spinning for the whole network cascade).
			showToast(res?.pending === true ? t('quota.refreshStarted') : t('quota.refreshed'), res?.pending === true ? 'info' : 'success');
		} finally {
			setLoadingAction(null);
		}
	};

	const warmupAccount = async (id?: string): Promise<void> => {
		setLoadingAction(id ? `warmup:${id}` : 'warmup:all');
		try {
			const res = await postPool('warmup', {
				...(id ? { id } : { all: true }),
				force: false,
				ignoreFailureBackoff: true,
			});
			if (res === null || res?.ok === false) {
				actionFailed();
				return;
			}
			await refresh();
			if (res?.alreadyRunning === true) {
				showToast(t('warmup.alreadyRunning'), 'info');
				return;
			}
			showToast(t('warmup.started'), 'info');
		} finally {
			setLoadingAction(null);
		}
	};

	const saveProxy = async (id: string): Promise<void> => {
		setLoadingAction(`proxy:${id}`);
		const proxyUrl = proxyInputs[id];
		const res = await postPool('proxy', { id, proxyUrl });
		if (res === null || res?.ok === false) {
			setLoadingAction(null);
			actionFailed();
			return;
		}
		setEditingProxyId(null);
		await refresh();
		setLoadingAction(null);
		showToast(t('proxy.saved'), 'success');
	};

	const clearCooldown = async (id?: string, family?: QuotaFamily): Promise<void> => {
		setLoadingAction(`clearCooldown:${id ?? 'all'}:${family ?? 'all'}`);
		const res = await postPool('clear-cooldown', {
			...(id ? { id } : {}),
			...(family ? { family } : {}),
		});
		if (res === null || res?.ok === false) {
			setLoadingAction(null);
			actionFailed();
			return;
		}
		await refresh();
		setLoadingAction(null);
		showToast(t('account.clearCooldownDone'), 'success');
	};

	return { refreshQuota, warmupAccount, saveProxy, clearCooldown };
}

function extrasActions(
	deps: AccountsDeps,
	actionFailed: () => void,
): Pick<AccountActions, 'claimResetCard' | 'setAccountCreditsOverride' | 'refreshAccountCredits' | 'saveGeminiKey' | 'saveGateway'> {
	const { refresh, showToast, setLoadingAction, t } = deps;

	const claimResetCard = async (id: string, resetId: string): Promise<void> => {
		setLoadingAction(`claimReset:${id}:${resetId}`);
		try {
			const res = await postPool('claim-reset', { id, resetId });
			if (res === null || res?.ok === false) {
				showToast(typeof res?.error === 'string' && res.error ? res.error : t('api.genericError'), 'error');
				return;
			}
			await refresh();
			showToast(t('account.resetClaimed'), 'success');
		} finally {
			setLoadingAction(null);
		}
	};

	const setAccountCreditsOverride = async (id: string, useG1Credits: boolean | null): Promise<void> => {
		setLoadingAction(`credits:${id}`);
		try {
			const res = await postPool('credits', { id, useG1Credits });
			if (res === null || res?.ok === false) {
				actionFailed();
				return;
			}
			await refresh();
			showToast(t('account.creditsSaved'), 'success');
		} finally {
			setLoadingAction(null);
		}
	};

	const refreshAccountCredits = async (id: string): Promise<void> => {
		setLoadingAction(`creditsCheck:${id}`);
		try {
			const res = await postPool('credits', { id, refresh: true });
			if (res === null || res?.ok === false) {
				actionFailed();
				return;
			}
			await refresh();
			showToast(
				typeof res.balance === 'number'
					? t('account.creditsBalanceToast', { count: res.balance })
					: t('account.creditsCheckUnavailable'),
				typeof res.balance === 'number' ? 'success' : 'info',
			);
		} finally {
			setLoadingAction(null);
		}
	};

	const saveGeminiKey = async (payload: GeminiKeySavePayload): Promise<boolean> => {
		setLoadingAction('config:geminiKey');
		try {
			const res = await postJson('/plugins/agy-link/config/gemini-key', payload as Record<string, unknown>);
			if (res === null || res?.ok === false) {
				showToast(typeof res?.error === 'string' && res.error ? res.error : t('api.genericError'), 'error');
				return false;
			}
			await refresh();
			const msg = payload.action === 'add'
				? t('geminiKey.keyAdded')
				: payload.action === 'remove'
					? t('geminiKey.keyRemoved')
					: payload.action === 'clear-cooldown'
						? t('geminiKey.cooldownCleared')
						: (payload.action === 'update' || payload.action === 'enable' || payload.action === 'set-active' || payload.action === 'reorder')
							? t('geminiKey.keyUpdated')
							: payload.clear ? t('geminiKey.cleared') : t('geminiKey.saved');
			showToast(msg, 'success');
			return true;
		} finally {
			setLoadingAction(null);
		}
	};

	const saveGateway = async (payload: LlmGatewaySavePayload): Promise<boolean> => {
		setLoadingAction('config:gateway');
		try {
			const res = await postJson('/plugins/agy-link/config/gateway', payload as Record<string, unknown>);
			if (res === null || res?.ok === false) {
				showToast(typeof res?.error === 'string' && res.error ? res.error : t('api.genericError'), 'error');
				return false;
			}
			await refresh();
			const msg = payload.action === 'clear-cooldown'
				? t('gateway.cooldownCleared')
				: payload.action === 'clear'
					? t('gateway.cleared')
					: t('gateway.saved');
			showToast(msg, 'success');
			return true;
		} finally {
			setLoadingAction(null);
		}
	};

	return { claimResetCard, setAccountCreditsOverride, refreshAccountCredits, saveGeminiKey, saveGateway };
}
