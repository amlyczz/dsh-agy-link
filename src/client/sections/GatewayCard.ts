// Card & inline editor for the Internal LLM Gateway (`AGY_LLM_GATEWAY_*`)
// rendered inside AccountsPanel alongside Google OAuth and Gemini API Key cards.
import type { LlmGatewaySavePayload, LlmGatewaySummary } from '../../common/routing-types.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { h, useEffect, useState } from '../react.ts';
import { S } from '../styles.ts';
import { Button } from '../ui/Button.ts';

export interface GatewayCardProps {
	t: Translator;
	gateway: LlmGatewaySummary;
	isPrimaryTier: boolean;
	inactiveInStrategy: boolean;
	busy: boolean;
	onSave: (payload: LlmGatewaySavePayload) => Promise<unknown>;
}

function formatWait(until: number, now: number): string {
	const sec = Math.max(1, Math.ceil((until - now) / 1000));
	return sec < 60 ? `${sec}s` : `${Math.ceil(sec / 60)}m`;
}

function gatewayStatusMeta(t: Translator, gw: LlmGatewaySummary, now: number): { color: string; label: string; cooling: boolean } {
	if (!gw.configured) return { color: 'var(--agy-status-muted, #64748b)', label: t('gateway.statusUnconfigured'), cooling: false };
	if (!gw.enabled) return { color: 'var(--agy-status-muted, #64748b)', label: t('gateway.statusDisabled'), cooling: false };
	if (gw.authInvalid) return { color: 'var(--agy-status-err, #ef4444)', label: t('gateway.statusInvalid'), cooling: false };
	if (typeof gw.cooldownUntil === 'number' && gw.cooldownUntil > now) {
		return { color: 'var(--agy-status-warn, #f59e0b)', label: `${t('gateway.statusCooling')} (${formatWait(gw.cooldownUntil, now)})`, cooling: true };
	}
	return { color: 'var(--agy-status-ok, #10b981)', label: t('gateway.statusReady'), cooling: false };
}

function sourceBadgeLabel(t: Translator, source: LlmGatewaySummary['source']): string | null {
	if (source === 'env') return t('gateway.sourceEnv');
	if (source === 'config') return t('gateway.sourceConfig');
	if (source === 'mixed') return t('gateway.sourceMixed');
	return null;
}

function renderGatewayEditor(opts: {
	t: Translator;
	gateway: LlmGatewaySummary;
	busy: boolean;
	urlDraft: string; setUrlDraft: (v: string) => void;
	keyDraft: string; setKeyDraft: (v: string) => void;
	protoDraft: string; setProtoDraft: (v: string) => void;
	modelsDraft: string; setModelsDraft: (v: string) => void;
	proxyDraft: string; setProxyDraft: (v: string) => void;
	onSubmit: () => void;
	onClear: () => void;
}): unknown {
	const { t, gateway, busy, urlDraft, setUrlDraft, keyDraft, setKeyDraft, protoDraft, setProtoDraft, modelsDraft, setModelsDraft, proxyDraft, setProxyDraft, onSubmit, onClear } = opts;
	const labelStyle = { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', fontWeight: 600, color: 'var(--agy-text-secondary)' };
	const fieldStyle = { ...S.input, width: '100%', boxSizing: 'border-box' };
	const valOf = (e: { target?: { value?: string } }): string => e?.target?.value ?? '';
	return h('div', { style: { marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '8px', borderTop: '1px solid var(--agy-border-subtle, rgba(148,163,184,0.2))' } },
		h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '8px' } },
			h('label', { style: labelStyle }, t('gateway.urlLabel'), h('input', { type: 'url', style: fieldStyle, value: urlDraft, placeholder: t('gateway.urlPlaceholder'), onChange: (e: { target?: { value?: string } }) => setUrlDraft(valOf(e)) })),
			h('label', { style: labelStyle }, t('gateway.keyLabel'), h('input', { type: 'password', autoComplete: 'off', style: fieldStyle, value: keyDraft, placeholder: t('gateway.keyPlaceholder'), onChange: (e: { target?: { value?: string } }) => setKeyDraft(valOf(e)) })),
			h('label', { style: labelStyle }, t('gateway.wireProtocolLabel'), h('input', { type: 'text', style: fieldStyle, value: protoDraft, placeholder: 'openai / anthropic / gemini', onChange: (e: { target?: { value?: string } }) => setProtoDraft(valOf(e)) })),
			h('label', { style: labelStyle }, t('gateway.proxyLabel'), h('input', { type: 'text', style: fieldStyle, value: proxyDraft, placeholder: t('geminiKey.proxyPlaceholder'), onChange: (e: { target?: { value?: string } }) => setProxyDraft(valOf(e)) })),
		),
		h('label', { style: labelStyle }, t('gateway.modelsLabel'), h('input', { type: 'text', style: fieldStyle, value: modelsDraft, placeholder: t('gateway.modelsPlaceholder'), onChange: (e: { target?: { value?: string } }) => setModelsDraft(valOf(e)) })),
		h('div', { style: { display: 'flex', gap: '6px', justifyContent: 'flex-end' } },
			(gateway.source === 'config' || gateway.source === 'mixed') ? h(Button, { size: 'sm', className: 'agy-btn', disabled: busy, onClick: onClear }, t('geminiKey.clearBtn')) : null,
			h(Button, { size: 'sm', variant: 'primary', className: 'agy-btn', disabled: busy, onClick: onSubmit }, t('proxy.save')),
		),
	);
}

export function GatewayCard(props: GatewayCardProps): unknown {
	const { t, gateway, isPrimaryTier, inactiveInStrategy, busy, onSave } = props;
	const [editing, setEditing] = useState(!gateway.configured);
	const [urlDraft, setUrlDraft] = useState(gateway.url);
	const [keyDraft, setKeyDraft] = useState('');
	const [protoDraft, setProtoDraft] = useState(gateway.wireProtocol);
	const [modelsDraft, setModelsDraft] = useState(gateway.models);
	const [proxyDraft, setProxyDraft] = useState(gateway.proxyUrl);

	useEffect(() => {
		setUrlDraft(gateway.url);
		setProtoDraft(gateway.wireProtocol);
		setModelsDraft(gateway.models);
		setProxyDraft(gateway.proxyUrl);
	}, [gateway.url, gateway.wireProtocol, gateway.models, gateway.proxyUrl]);

	const now = Date.now();
	const meta = gatewayStatusMeta(t, gateway, now);
	const srcLabel = sourceBadgeLabel(t, gateway.source);
	const hasUnsupported = (gateway.unsupportedModels?.length ?? 0) > 0;
	const hasIssue = meta.cooling || gateway.authInvalid === true || hasUnsupported;
	const cardStyle = {
		...S.card!,
		cursor: 'default',
		padding: '10px 14px',
		marginBottom: '8px',
		...(isPrimaryTier && !inactiveInStrategy && gateway.configured && gateway.enabled && !hasIssue ? {
			border: '1px solid var(--dsw-alias-state-business-primary, #3b82f6)',
			boxShadow: 'var(--agy-shadow-card-primary)',
		} : {}),
		...((!gateway.enabled || inactiveInStrategy) ? { opacity: 0.72 } : {}),
	};

	const submitEdit = async (): Promise<void> => {
		const nextUrl = urlDraft.trim();
		const nextProto = protoDraft.trim();
		const nextModels = modelsDraft.trim();
		const nextProxy = proxyDraft.trim();
		const payload: LlmGatewaySavePayload = {
			action: 'save',
			...(nextUrl !== gateway.url || !gateway.configured ? { url: nextUrl } : {}),
			...(keyDraft.trim() !== '' ? { apiKey: keyDraft.trim() } : {}),
			...(nextProto !== gateway.wireProtocol ? { wireProtocol: nextProto } : {}),
			...(nextModels !== gateway.models ? { models: nextModels } : {}),
			...(nextProxy !== gateway.proxyUrl ? { proxyUrl: nextProxy } : {}),
		};
		const res = await onSave(payload);
		if (res !== false) {
			setKeyDraft('');
			setEditing(false);
		}
	};

	return h('div', { key: 'llm_gateway', className: 'agy-card-hover', style: cardStyle },
		h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
			h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flexWrap: 'wrap' } },
				h('span', { style: { width: '8px', height: '8px', borderRadius: '50%', background: meta.color, flexShrink: 0 } }),
				h('span', { style: { fontWeight: 700, fontSize: '13px', color: 'var(--agy-text-primary)' } }, gateway.alias || t('gateway.heading')),
				h('span', { style: { fontSize: '11px', fontWeight: 600, padding: '1px 6px', borderRadius: '4px', background: 'rgba(59,130,246,0.12)', color: '#3b82f6' } }, meta.label),
				srcLabel ? h('span', { style: { fontSize: '10.5px', padding: '1px 6px', borderRadius: '4px', background: 'var(--agy-bg-subtle, rgba(148,163,184,0.14))', color: 'var(--agy-text-secondary)' } }, srcLabel) : null,
			),
			h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
				hasIssue ? h(Button, { size: 'sm', className: 'agy-btn', disabled: busy, onClick: () => void onSave({ action: 'clear-cooldown' }) }, t('gateway.clearCooldown')) : null,
				gateway.configured ? h(Button, { size: 'sm', className: 'agy-btn', disabled: busy, onClick: () => void onSave({ action: 'enable', enabled: !gateway.enabled }) }, gateway.enabled ? t('account.disable') : t('account.enable')) : null,
				h(Button, { size: 'sm', className: 'agy-btn', disabled: busy, onClick: () => setEditing((v) => !v) }, editing ? t('cancel') : t('geminiKey.editBtn')),
			),
		),
		gateway.configured ? h('div', { style: { fontSize: '11.5px', color: 'var(--agy-text-secondary)', marginTop: '6px', display: 'flex', flexWrap: 'wrap', gap: '8px' } },
			h('span', null, gateway.url),
			gateway.wireProtocol ? h('span', null, `· ${gateway.wireProtocol}`) : null,
			gateway.maskedApiKey ? h('span', null, `· ${gateway.maskedApiKey}`) : null,
		) : null,
		(gateway.authError || gateway.cooldownReason || hasUnsupported) ? h('div', { style: { fontSize: '11px', color: 'var(--agy-status-warn, #f59e0b)', marginTop: '4px', wordBreak: 'break-word' } },
			gateway.authError || gateway.cooldownReason || `${t('gateway.unsupportedModels')}${(gateway.unsupportedModels ?? []).join(', ')}`,
		) : null,
		editing ? renderGatewayEditor({
			t, gateway, busy, urlDraft, setUrlDraft, keyDraft, setKeyDraft, protoDraft, setProtoDraft, modelsDraft, setModelsDraft, proxyDraft, setProxyDraft,
			onSubmit: () => void submitEdit(),
			onClear: () => void onSave({ action: 'clear' }).then((ok) => { if (ok !== false) { setKeyDraft(''); setEditing(false); } }),
		}) : null,
	);
}
