// Routing strategy, credential scheduling policy, AI Credits, warmup, and
// global Gemini Base URL rows grouped inside the Routing & Schedule card.
import type { GeminiAppPoolPolicy } from '../../common/gemini-app-types.ts';
import type { AuthMode, GeminiKeySavePayload } from '../../common/routing-types.ts';
import type { GeminiAppPoolController } from './GeminiAppPanel.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { uiIcon } from '../icons.ts';
import { h, useEffect, useState } from '../react.ts';
import type { StatusPayload } from '../status.ts';
import { S } from '../styles.ts';
import { Button } from '../ui/Button.ts';
import { Row, rowCaption } from '../ui/Row.ts';
import { segGroup } from '../ui/SegGroup.ts';
import { Select } from '../ui/Select.ts';
import type { ToastType } from '../ui/Toast.ts';
import { renderBoolConfigRow } from './RuntimeControlsRows.ts';
import { warmupConfigRows } from './WarmupConfigRows.ts';

export interface RoutingScheduleRowsProps {
	t: Translator;
	status: StatusPayload;
	curMode: AuthMode;
	loadingAction: string | null;
	setCfg: (key: string, value: unknown) => Promise<void>;
	showToast: (text: string, type?: ToastType) => void;
	geminiApp?: GeminiAppPoolController;
	onOpenAddApiKey?: () => void;
	onSaveGeminiKey: (payload: GeminiKeySavePayload) => Promise<unknown>;
}

function WarmupAdvancedBlock(props: {
	t: Translator;
	status: StatusPayload;
	loadingAction: string | null;
	setCfg: (key: string, value: unknown) => Promise<void>;
}): unknown {
	const { t, status, loadingAction, setCfg } = props;
	const [open, setOpen] = useState(false);
	const emptyModels = (status.warmupModels ?? []).length === 0;
	return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
		!open && status.autoWarmup === true && emptyModels ? h('div', {
			style: {
				padding: '6px 9px', borderRadius: '6px',
				background: 'var(--agy-warn-bg)', color: 'var(--agy-warn-text)',
				border: '1px solid var(--agy-warn-border)', fontSize: '11.5px', fontWeight: 600,
			},
		}, t('warmup.emptyModelsWarn')) : null,
		h('button', {
			type: 'button',
			className: 'agy-disclosure-btn',
			onClick: () => setOpen((v) => !v),
		}, `${t('config.warmupAdvanced')} ${open ? '▾' : '▸'}`),
		open ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px', paddingTop: '4px' } },
			...warmupConfigRows({ t, status, loadingAction, setCfg }),
		) : null,
	);
}

function GlobalGeminiBaseUrlRow(props: {
	t: Translator;
	savedBaseUrl: string;
	busy: boolean;
	onSave: (payload: GeminiKeySavePayload) => Promise<unknown>;
}): unknown {
	const { t, savedBaseUrl, busy, onSave } = props;
	const [draft, setDraft] = useState(savedBaseUrl);
	useEffect(() => { setDraft(savedBaseUrl); }, [savedBaseUrl]);
	return h(Row, {
		key: 'gemini-default-base-url',
		left: rowCaption(t('geminiKey.defaultBaseUrl')),
		right: h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', maxWidth: '100%' } },
			h('input', {
				type: 'url',
				style: { ...S.input, width: '210px', maxWidth: '100%' },
				value: draft,
				placeholder: t('geminiKey.baseUrlPlaceholder'),
				'aria-label': t('geminiKey.defaultBaseUrl'),
				onChange: (e: { target?: { value?: string } }) => setDraft(e?.target?.value ?? ''),
			}),
			h(Button, {
				size: 'sm',
				className: 'agy-btn',
				disabled: busy || draft.trim() === savedBaseUrl.trim(),
				onClick: () => void onSave({ baseUrl: draft.trim() }),
			}, t('proxy.save')),
		),
	});
}

function renderPolicyAndFallbackRows(p: RoutingScheduleRowsProps): unknown[] {
	const { t, status, curMode, loadingAction, setCfg } = p;
	const policy = status.poolSelectionPolicy ?? 'expiry_first';
	const policyBusy = loadingAction === 'config:poolSelectionPolicy';
	const order = status.poolFallbackOrder ?? 'credits_then_key';
	const orderBusy = loadingAction === 'config:poolFallbackOrder';
	return [
		h(Row, {
			key: 'poolSelectionPolicy',
			left: rowCaption(t('config.poolSelectionPolicy'), t('config.poolSelectionPolicyDesc')),
			right: segGroup([
				h(Button, {
					key: 'expiry_first',
					variant: policy === 'expiry_first' ? 'segActive' : 'seg',
					disabled: policyBusy,
					onClick: () => void setCfg('poolSelectionPolicy', 'expiry_first'),
				}, t('config.policyExpiryFirst')),
				h(Button, {
					key: 'manual_order',
					variant: policy === 'manual_order' ? 'segActive' : 'seg',
					disabled: policyBusy,
					onClick: () => void setCfg('poolSelectionPolicy', 'manual_order'),
				}, t('config.policyManualOrder')),
			]),
		}),
		(curMode === 'pool_fallback' && policy === 'expiry_first') ? h(Row, {
			key: 'poolFallbackOrder',
			left: rowCaption(t('config.poolFallbackOrder'), t('config.poolFallbackOrderDesc')),
			right: segGroup([
				h(Button, {
					key: 'credits_then_key',
					variant: order === 'credits_then_key' ? 'segActive' : 'seg',
					disabled: orderBusy,
					onClick: () => void setCfg('poolFallbackOrder', 'credits_then_key'),
				}, t('config.fallbackCreditsFirst')),
				h(Button, {
					key: 'key_then_credits',
					variant: order === 'key_then_credits' ? 'segActive' : 'seg',
					disabled: orderBusy,
					onClick: () => void setCfg('poolFallbackOrder', 'key_then_credits'),
				}, t('config.fallbackKeyFirst')),
			]),
		}) : null,
	];
}

function renderGeminiAppScheduleRows(t: Translator, geminiApp?: GeminiAppPoolController): unknown[] {
	const data = geminiApp?.data;
	if (!geminiApp || !data || (!data.enabled && (data.pool?.accounts?.length ?? 0) === 0)) {
		return [];
	}
	const accountsCount = data.pool?.accounts?.length ?? 0;
	return [
		h(Row, {
			key: 'gemini-app-channel',
			left: rowCaption(t('geminiApp.channelHeading'), t('geminiApp.desc')),
			right: segGroup([
				h(Button, {
					variant: data.enabled ? 'segActive' : 'seg',
					size: 'sm',
					disabled: geminiApp.busy !== null,
					onClick: () => void geminiApp.setEnabled(true),
				}, t('config.on')),
				h(Button, {
					variant: !data.enabled ? 'segActive' : 'seg',
					size: 'sm',
					disabled: geminiApp.busy !== null,
					onClick: () => void geminiApp.setEnabled(false),
				}, t('config.off')),
			]),
		}),
		...(accountsCount > 1 ? [h(Row, {
			key: 'gemini-app-policy',
			left: rowCaption(t('config.poolSelectionPolicy'), ''),
			right: segGroup([
				h(Button, {
					variant: (data.pool?.policy ?? 'manual_order') === 'manual_order' ? 'segActive' : 'seg',
					size: 'sm',
					disabled: geminiApp.busy !== null,
					onClick: () => void geminiApp.setPolicy('manual_order' as GeminiAppPoolPolicy),
				}, t('geminiApp.policyManual')),
				h(Button, {
					variant: data.pool?.policy === 'least_recently_used' ? 'segActive' : 'seg',
					size: 'sm',
					disabled: geminiApp.busy !== null,
					onClick: () => void geminiApp.setPolicy('least_recently_used' as GeminiAppPoolPolicy),
				}, t('geminiApp.policyLru')),
			]),
		})] : []),
	];
}

export function renderRoutingScheduleRows(p: RoutingScheduleRowsProps): unknown[] {
	const { t, status, curMode, loadingAction, setCfg, showToast, onOpenAddApiKey, onSaveGeminiKey } = p;
	const geminiKeys = status.geminiKeyPool?.keys ?? [];
	const hasAnyKey = geminiKeys.length > 0 || Boolean(status.geminiApiKey?.configured);
	const showGlobalBase = hasAnyKey || curMode !== 'google_pool';
	return [
		h(Row, {
			key: 'authMode',
			left: rowCaption(t('config.authMode'), t('config.authModeDesc')),
			right: h(Select, {
				ariaLabel: t('config.authMode'),
				value: curMode,
				disabled: loadingAction === 'config:authMode',
				onChange: (e: { target?: { value?: string } }) => {
					const next = (e?.target?.value ?? '') as AuthMode;
					if (!next || next === curMode) return;
					if (next === 'gemini_api_key' && !hasAnyKey) {
						showToast(t('authMode.needKeyFirst'), 'warn');
						onOpenAddApiKey?.();
						return;
					}
					void setCfg('authMode', next);
				},
				options: [
					{ value: 'google_pool', label: t('authMode.googlePool') },
					{ value: 'pool_fallback', label: t('authMode.poolFallback') },
					{ value: 'gemini_api_key', label: t('authMode.geminiKey') },
				],
			}),
		}),
		(curMode === 'pool_fallback' && !hasAnyKey) ? h('div', {
			key: 'pool-fallback-no-key-hint',
			style: {
				display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap',
				padding: '6px 9px', borderRadius: '6px',
				background: 'var(--agy-warn-bg)', color: 'var(--agy-warn-text)',
				border: '1px solid var(--agy-warn-border)', fontSize: '11.5px', fontWeight: 600,
			},
		},
			h('span', null, t('authMode.poolFallbackNoKeyHint')),
			onOpenAddApiKey ? h(Button, {
				size: 'sm', className: 'agy-btn', style: { height: '22px', padding: '1px 8px', fontSize: '11px' },
				onClick: onOpenAddApiKey,
			}, uiIcon('plus', 11), ` ${t('geminiKey.addBtn')}`) : null,
		) : null,
		...renderGeminiAppScheduleRows(t, p.geminiApp),
		...(curMode !== 'gemini_api_key' ? [
			...renderPolicyAndFallbackRows(p),
			renderBoolConfigRow({
				t,
				title: t('config.useG1Credits'),
				desc: t('config.useG1CreditsDesc'),
				cfgKey: 'useG1Credits',
				value: status.useG1Credits === true,
				loadingAction,
				setCfg,
			}),
			renderBoolConfigRow({
				t,
				title: t('config.lowQuotaCooldown'),
				desc: t('config.lowQuotaCooldownDesc'),
				cfgKey: 'lowQuotaCooldown',
				value: status.lowQuotaCooldown !== false,
				loadingAction,
				setCfg,
			}),
			renderBoolConfigRow({
				t,
				title: t('config.autoWarmup'),
				desc: t('config.autoWarmupDesc'),
				cfgKey: 'autoWarmup',
				value: status.autoWarmup === true,
				loadingAction,
				setCfg,
			}),
			h(WarmupAdvancedBlock, { key: 'warmup-adv', t, status, loadingAction, setCfg }),
		] : []),
		showGlobalBase ? h(GlobalGeminiBaseUrlRow, {
			key: 'gemini-base-url',
			t,
			savedBaseUrl: status.geminiBaseUrl ?? '',
			busy: loadingAction === 'config:geminiKey',
			onSave: onSaveGeminiKey,
		}) : null,
	];
}
