// Per-account secondary actions menu (`⋯`): keeps card headers to 3 compact
// controls (`Sync`, `Warmup` / `Re-auth`, `⋯`) while keeping Rename, Re-login,
// Proxy, AI Credits override/check, Reorder, Enable/Disable, and Remove one tap away.
import type { AccountPoolData, ManagedAccount } from '../../common/pool-types.ts';
import type { QuotaFamily } from '../../common/quota-bench.ts';
import { win } from '../api.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { h, useEffect, useRef, useState } from '../react.ts';
import { Button } from '../ui/Button.ts';
import type { GeminiKeySavePayload, LlmGatewaySavePayload } from '../../common/routing-types.ts';
import { registerEscapeHandler } from '../ui/Modal.ts';

export interface AccountsPanelHandlers {
	moveAccount: (accId: string, delta: number) => Promise<void>;
	moveCredential?: (token: string, delta: number) => Promise<void>;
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
	saveGateway?: (payload: LlmGatewaySavePayload) => Promise<unknown>;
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

function renderOverflowItem(
	setOpen: (v: boolean) => void,
	key: string,
	label: string,
	onClick: () => void,
	opts?: { rightHint?: string; disabled?: boolean; danger?: boolean; ariaLabel?: string },
): unknown {
	return h('button', {
		key,
		type: 'button',
		role: 'menuitem',
		className: 'agy-overflow-item',
		disabled: opts?.disabled,
		...(opts?.danger ? { 'data-danger': 'true' } : {}),
		...(opts?.ariaLabel ? { 'aria-label': opts.ariaLabel } : {}),
		onClick: () => {
			setOpen(false);
			onClick();
		},
	},
		h('span', null, label),
		opts?.rightHint ? h('span', { style: { fontSize: '10.5px', color: 'var(--agy-text-tertiary)' } }, opts.rightHint) : null,
	);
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
	const [open, setOpen] = useState(false);
	const wrapRef = useRef<HTMLElement | null>(null);

	useEffect(() => {
		if (!open) return () => undefined;
		const doc = (win as unknown as {
			document?: {
				addEventListener?: (type: string, fn: (e: unknown) => void) => void;
				removeEventListener?: (type: string, fn: (e: unknown) => void) => void;
			};
		}).document;
		const unregisterEscape = registerEscapeHandler(() => setOpen(false));
		const onKey = (e: unknown): void => {
			const ev = e as { key?: string; defaultPrevented?: boolean; preventDefault?: () => void; stopPropagation?: () => void } | null;
			if (ev?.key === 'Escape' && !ev.defaultPrevented) {
				ev.preventDefault?.();
				ev.stopPropagation?.();
				setOpen(false);
			}
		};
		const onDown = (e: unknown): void => {
			const target = (e as { target?: unknown } | null)?.target;
			const node = wrapRef.current as { contains?: (n: unknown) => boolean } | null;
			if (node && node.contains?.(target) !== true) setOpen(false);
		};
		doc?.addEventListener?.('keydown', onKey);
		doc?.addEventListener?.('mousedown', onDown);
		return () => {
			unregisterEscape();
			doc?.removeEventListener?.('keydown', onKey);
			doc?.removeEventListener?.('mousedown', onDown);
		};
	}, [open]);

	const effectiveProxy = acc.proxyUrl || pool?.systemProxy;
	const creditsState = acc.useG1Credits === undefined
		? t('account.creditsInherit')
		: acc.useG1Credits ? t('config.on') : t('config.off');
	const menuBtn = (
		key: string,
		label: string,
		onClick: () => void,
		opts?: { rightHint?: string; disabled?: boolean; danger?: boolean; ariaLabel?: string },
	): unknown => renderOverflowItem(setOpen, key, label, onClick, opts);

	return h('div', {
		className: 'agy-overflow-wrap',
		ref: (el: HTMLElement | null) => { wrapRef.current = el; },
	},
		h(Button, {
			variant: 'default',
			size: 'sm',
			className: 'agy-btn',
			style: { padding: '1px 7px', fontSize: '12px', height: '22px', lineHeight: 1 },
			title: t('account.moreActions'),
			'aria-label': t('account.moreActions'),
			'aria-haspopup': 'menu',
			'aria-expanded': open,
			onClick: () => setOpen((v) => !v),
		}, '⋯'),
		open ? h('div', { className: 'agy-overflow-menu', role: 'menu', 'aria-label': displayAlias },
			menuBtn('rename', t('account.rename'), () => setEditingAliasId(isEditingAlias ? null : acc.id)),
			handlers.beginReauth ? menuBtn('reauth', t('account.reauth'), () => void handlers.beginReauth!(acc), {
				disabled: accountActionBusy(acc, 'reauth'),
			}) : null,
			menuBtn('proxy', t('proxy.button'), () => setEditingProxyId(isEditingProxy ? null : acc.id), {
				rightHint: acc.proxyUrl ? t('status.proxy') : (effectiveProxy ? t('account.creditsInherit') : undefined),
				disabled: accountActionBusy(acc, 'proxy'),
			}),
			handlers.setAccountCreditsOverride ? menuBtn(
				'credits-ov',
				t('account.creditsOverride'),
				() => void handlers.setAccountCreditsOverride!(acc.id, nextCreditsOverride(acc.useG1Credits)),
				{ rightHint: creditsState, disabled: loadingAction === `credits:${acc.id}` },
			) : null,
			handlers.refreshAccountCredits ? menuBtn(
				'credits-check',
				t('account.creditsCheck'),
				() => void handlers.refreshAccountCredits!(acc.id),
				{
					rightHint: acc.aiCreditsBalance !== undefined ? String(acc.aiCreditsBalance) : undefined,
					disabled: loadingAction === `creditsCheck:${acc.id}`,
				},
			) : null,
			totalItems > 1 ? h('div', { key: 'sep1', className: 'agy-overflow-sep' }) : null,
			totalItems > 1 ? menuBtn('move-up', t('account.moveUp'), () => moveBy(-1), {
				disabled: itemIndex === 0 || loadingAction === 'pool:reorder',
				ariaLabel: t('account.moveUp'),
			}) : null,
			totalItems > 1 ? menuBtn('move-down', t('account.moveDown'), () => moveBy(1), {
				disabled: itemIndex >= totalItems - 1 || loadingAction === 'pool:reorder',
				ariaLabel: t('account.moveDown'),
			}) : null,
			h('div', { key: 'sep2', className: 'agy-overflow-sep' }),
			menuBtn('toggle-en', acc.enabled ? t('account.disable') : t('account.enable'), () => void handlers.toggleAccountEnabled(acc), {
				disabled: accountActionBusy(acc, 'enable'),
			}),
			(accounts.length > 1 || totalItems > 1) ? menuBtn('remove', t('account.removeTitle'), () => void handlers.removeAccount(acc.id, displayAlias), {
				danger: true,
				disabled: accountActionBusy(acc, 'remove'),
				ariaLabel: t('account.removeTitle'),
			}) : null,
		) : null,
	);
}
