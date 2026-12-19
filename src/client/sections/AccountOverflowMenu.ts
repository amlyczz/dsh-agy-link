// Per-account secondary actions menu (`⋯`): keeps card headers to 3 compact
// controls (`Sync`, `Warmup` / `Re-auth`, `⋯`) while keeping Rename, Re-login,
// Proxy, AI Credits override/check, Reorder, Enable/Disable, and Remove one tap away.
import type { AccountPoolData, ManagedAccount } from '../../common/pool-types.ts';
import type { QuotaFamily } from '../../common/quota-bench.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { h } from '../react.ts';
import type { GeminiKeySavePayload } from '../../common/routing-types.ts';
import { OverflowMenu } from '../ui/OverflowMenu.ts';

export interface AccountsPanelHandlers {
	moveAccount: (accId: string, delta: number) => Promise<void>;
	moveCredential?: (token: string, delta: number) => Promise<void>;
	reorderCredentials?: (newTokens: string[]) => Promise<void>;
	setActiveAccount: (id: string, family?: QuotaFamily) => Promise<void>;
	beginReauth?: (acc: ManagedAccount) => Promise<void>;
	removeAccount: (id: string, alias: string) => Promise<void>;
	toggleAccountEnabled: (acc: ManagedAccount) => Promise<void>;
	refreshQuota: (id?: string) => Promise<void>;
	warmupAccount: (id?: string) => Promise<void>;
	saveProxy: (id: string) => Promise<void>;
	saveAlias: (id: string) => Promise<void>;
	clearCooldown: (id?: string, family?: QuotaFamily) => Promise<void>;
	claimResetCard?: (id: string, resetId: string) => Promise<void>;
	setAccountCreditsOverride?: (id: string, useG1Credits: boolean | null) => Promise<void>;
	refreshAccountCredits?: (id: string) => Promise<void>;
	saveGeminiKey?: (payload: GeminiKeySavePayload) => Promise<unknown>;
}

export interface AccountOverflowMenuProps {
	t: Translator;
	acc: ManagedAccount;
	accIndex: number;
	unifiedIndex?: number;
	unifiedTotal?: number;
	accounts: ManagedAccount[];
	pool: AccountPoolData | undefined;
	displayAlias: string;
	isEditingProxy: boolean;
	isEditingAlias: boolean;
	loadingAction: string | null;
	accountActionBusy: (acc: ManagedAccount, action: string) => boolean;
	handlers: AccountsPanelHandlers;
	setEditingProxyId: (id: string | null) => void;
	setEditingAliasId: (id: string | null) => void;
}

function nextCreditsOverride(cur: boolean | undefined): boolean | null {
	if (cur === undefined) return true;
	if (cur === true) return false;
	return null;
}

export function AccountOverflowMenu(props: AccountOverflowMenuProps): unknown {
	const {
		t, acc, accIndex, unifiedIndex, unifiedTotal, accounts, pool, displayAlias, isEditingProxy, isEditingAlias,
		loadingAction, accountActionBusy, handlers, setEditingProxyId, setEditingAliasId,
	} = props;
	const itemIndex = unifiedIndex ?? accIndex;
	const totalItems = unifiedTotal ?? accounts.length;
	const moveBy = (delta: number): void => {
		if (handlers.moveCredential) void handlers.moveCredential(acc.id, delta);
		else void handlers.moveAccount(acc.id, delta);
	};

	const effectiveProxy = acc.proxyUrl || pool?.systemProxy;
	const creditsState = acc.useG1Credits === undefined
		? t('account.creditsInherit')
		: acc.useG1Credits ? t('config.on') : t('config.off');

	return h(OverflowMenu, {
		triggerTitle: t('account.moreActions'),
		menuLabel: displayAlias,
		items: [
			{ key: 'rename', label: t('account.rename'), onClick: () => setEditingAliasId(isEditingAlias ? null : acc.id) },
			handlers.beginReauth ? {
				key: 'reauth',
				label: t('account.reauth'),
				onClick: () => void handlers.beginReauth!(acc),
				disabled: accountActionBusy(acc, 'reauth'),
			} : null,
			{
				key: 'proxy',
				label: t('proxy.button'),
				onClick: () => setEditingProxyId(isEditingProxy ? null : acc.id),
				rightHint: acc.proxyUrl ? t('status.proxy') : (effectiveProxy ? t('account.creditsInherit') : undefined),
				disabled: accountActionBusy(acc, 'proxy'),
			},
			handlers.setAccountCreditsOverride ? {
				key: 'credits-ov',
				label: t('account.creditsOverride'),
				onClick: () => void handlers.setAccountCreditsOverride!(acc.id, nextCreditsOverride(acc.useG1Credits)),
				rightHint: creditsState,
				disabled: loadingAction === `credits:${acc.id}`,
			} : null,
			handlers.refreshAccountCredits ? {
				key: 'credits-check',
				label: t('account.creditsCheck'),
				onClick: () => void handlers.refreshAccountCredits!(acc.id),
				rightHint: acc.aiCreditsBalance !== undefined ? String(acc.aiCreditsBalance) : undefined,
				disabled: loadingAction === `creditsCheck:${acc.id}`,
			} : null,
			totalItems > 1 ? { kind: 'sep', key: 'sep1' } : null,
			totalItems > 1 ? {
				key: 'move-up',
				label: t('account.moveUp'),
				onClick: () => moveBy(-1),
				disabled: itemIndex === 0 || loadingAction === 'pool:reorder',
				ariaLabel: t('account.moveUp'),
			} : null,
			totalItems > 1 ? {
				key: 'move-down',
				label: t('account.moveDown'),
				onClick: () => moveBy(1),
				disabled: itemIndex >= totalItems - 1 || loadingAction === 'pool:reorder',
				ariaLabel: t('account.moveDown'),
			} : null,
			{ kind: 'sep', key: 'sep2' },
			{
				key: 'toggle-en',
				label: acc.enabled ? t('account.disable') : t('account.enable'),
				onClick: () => void handlers.toggleAccountEnabled(acc),
				disabled: accountActionBusy(acc, 'enable'),
			},
			(accounts.length > 1 || totalItems > 1) ? {
				key: 'remove',
				label: t('account.removeTitle'),
				onClick: () => void handlers.removeAccount(acc.id, displayAlias),
				danger: true,
				disabled: accountActionBusy(acc, 'remove'),
				ariaLabel: t('account.removeTitle'),
			} : null,
		],
	});
}
