// Peer card & add-form for Gemini Developer API Keys rendered alongside
// Google OAuth accounts inside the unified AccountsPanel credential grid.
import { credentialTokenForKey } from '../../common/credential-order.ts';
import type { GeminiKeySavePayload, GeminiKeySummary } from '../../common/routing-types.ts';
import { win } from '../api.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { uiIcon } from '../icons.ts';
import { h, useEffect, useRef, useState } from '../react.ts';
import { S } from '../styles.ts';
import { Button } from '../ui/Button.ts';
import { registerEscapeHandler } from '../ui/Modal.ts';
import { Spinner } from '../ui/Spinner.ts';

export interface AddGeminiKeyFormProps {
	t: Translator;
	busy: boolean;
	onSave: (payload: GeminiKeySavePayload) => Promise<unknown>;
	onCancel: () => void;
}

export interface GeminiKeyCardProps {
	t: Translator;
	entry: GeminiKeySummary;
	unifiedIndex: number;
	unifiedTotal: number;
	isActive: boolean;
	isPinned?: boolean;
	inactiveInStrategy: boolean;
	busy: boolean;
	reorderBusy: boolean;
	onSave: (payload: GeminiKeySavePayload) => Promise<unknown>;
	onMove?: (token: string, delta: number) => Promise<void>;
}

function formatKeyWait(until: number, now: number): string {
	const sec = Math.max(1, Math.ceil((until - now) / 1000));
	if (sec < 60) return `${sec}s`;
	return `${Math.ceil(sec / 60)}m`;
}

function keyStatusMeta(t: Translator, key: GeminiKeySummary, now: number): { color: string; label: string; cooling: boolean } {
	if (!key.enabled) return { color: 'var(--agy-status-muted, #64748b)', label: t('geminiKey.statusDisabled'), cooling: false };
	if (key.authInvalid) return { color: 'var(--agy-status-err, #ef4444)', label: t('geminiKey.statusInvalid'), cooling: false };
	if (typeof key.cooldownUntil === 'number' && key.cooldownUntil > now) {
		return { color: 'var(--agy-status-warn, #f59e0b)', label: `${t('geminiKey.statusCooling')} (${formatKeyWait(key.cooldownUntil, now)})`, cooling: true };
	}
	return { color: 'var(--agy-status-ok, #10b981)', label: t('geminiKey.statusReady'), cooling: false };
}

function KeyDraftFields(opts: {
	t: Translator;
	aliasDraft: string;
	setAliasDraft: (v: string) => void;
	keyDraft: string;
	setKeyDraft: (v: string) => void;
	baseDraft: string;
	setBaseDraft: (v: string) => void;
	proxyDraft: string;
	setProxyDraft: (v: string) => void;
	isEdit: boolean;
}): unknown {
	const { t, isEdit } = opts;
	const labelStyle = { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', fontWeight: 600, color: 'var(--agy-text-secondary)' };
	return h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '8px' } },
		h('label', { style: labelStyle }, t('geminiKey.aliasLabel'), h('input', {
			type: 'text',
			style: { ...S.input, width: '100%', boxSizing: 'border-box' },
			value: opts.aliasDraft,
			placeholder: t('geminiKey.aliasPlaceholder'),
			onChange: (e: { target?: { value?: string } }) => opts.setAliasDraft(e?.target?.value ?? ''),
		})),
		h('label', { style: labelStyle }, t('geminiKey.keyLabel'), h('input', {
			type: 'password',
			autoComplete: 'off',
			style: { ...S.input, width: '100%', boxSizing: 'border-box' },
			value: opts.keyDraft,
			placeholder: isEdit ? t('geminiKey.replaceKeyPlaceholder') : t('geminiKey.keyPlaceholder'),
			'aria-label': t('geminiKey.keyLabel'),
			onChange: (e: { target?: { value?: string } }) => opts.setKeyDraft(e?.target?.value ?? ''),
		})),
		h('label', { style: labelStyle }, t('geminiKey.baseUrlLabel'), h('input', {
			type: 'url',
			style: { ...S.input, width: '100%', boxSizing: 'border-box' },
			value: opts.baseDraft,
			placeholder: t('geminiKey.baseUrlPlaceholder'),
			onChange: (e: { target?: { value?: string } }) => opts.setBaseDraft(e?.target?.value ?? ''),
		})),
		h('label', { style: labelStyle }, t('geminiKey.proxyLabel'), h('input', {
			type: 'text',
			style: { ...S.input, width: '100%', boxSizing: 'border-box' },
			value: opts.proxyDraft,
			placeholder: t('geminiKey.proxyPlaceholder'),
			onChange: (e: { target?: { value?: string } }) => opts.setProxyDraft(e?.target?.value ?? ''),
		})),
	);
}

/** Add-credential sub-form for creating a new Gemini API Key card. */
export function AddGeminiKeyForm(props: AddGeminiKeyFormProps): unknown {
	const { t, busy, onSave, onCancel } = props;
	const [aliasDraft, setAliasDraft] = useState('');
	const [keyDraft, setKeyDraft] = useState('');
	const [baseDraft, setBaseDraft] = useState('');
	const [proxyDraft, setProxyDraft] = useState('');
	const canSubmit = !busy && keyDraft.trim() !== '';

	const submit = async (): Promise<void> => {
		if (!canSubmit) return;
		const res = await onSave({
			action: 'add',
			apiKey: keyDraft.trim(),
			alias: aliasDraft.trim(),
			baseUrl: baseDraft.trim(),
			proxyUrl: proxyDraft.trim(),
		});
		if (res !== false) {
			setAliasDraft('');
			setKeyDraft('');
			setBaseDraft('');
			setProxyDraft('');
			onCancel();
		}
	};

	return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
		h('div', { style: S.muted }, t('geminiKey.desc')),
		KeyDraftFields({
			t,
			aliasDraft, setAliasDraft,
			keyDraft, setKeyDraft,
			baseDraft, setBaseDraft,
			proxyDraft, setProxyDraft,
			isEdit: false,
		}),
		h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
			h(Button, { variant: 'primary', className: 'agy-btn', disabled: !canSubmit, onClick: () => void submit() },
				...(busy ? [Spinner(), t('proxy.save')] : [uiIcon('plus', 12, '#ffffff'), ` ${t('geminiKey.addBtn')}`])),
			h(Button, { variant: 'default', className: 'agy-btn', disabled: busy, onClick: onCancel }, t('cancel')),
		),
	);
}

function KeyCardOverflowMenu(props: {
	t: Translator;
	entry: GeminiKeySummary;
	unifiedIndex: number;
	unifiedTotal: number;
	busy: boolean;
	reorderBusy: boolean;
	editing: boolean;
	onToggleEdit: () => void;
	onSave: (payload: GeminiKeySavePayload) => Promise<unknown>;
	onMove?: (token: string, delta: number) => Promise<void>;
}): unknown {
	const { t, entry, unifiedIndex, unifiedTotal, busy, reorderBusy, onToggleEdit, onSave, onMove } = props;
	const [open, setOpen] = useState(false);
	const wrapRef = useRef<HTMLElement | null>(null);
	const token = credentialTokenForKey(entry.id);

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

	const item = (
		key: string,
		label: string,
		onClick: () => void,
		opts?: { disabled?: boolean; danger?: boolean; ariaLabel?: string },
	): unknown => h('button', {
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
	}, h('span', null, label));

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
		open ? h('div', { className: 'agy-overflow-menu', role: 'menu', 'aria-label': entry.alias },
			item('edit', t('geminiKey.editBtn'), onToggleEdit, { disabled: busy }),
			(unifiedTotal > 1 && onMove) ? h('div', { key: 'sep1', className: 'agy-overflow-sep' }) : null,
			(unifiedTotal > 1 && onMove) ? item('move-up', t('account.moveUp'), () => void onMove(token, -1), {
				disabled: unifiedIndex === 0 || reorderBusy,
				ariaLabel: t('account.moveUp'),
			}) : null,
			(unifiedTotal > 1 && onMove) ? item('move-down', t('account.moveDown'), () => void onMove(token, 1), {
				disabled: unifiedIndex >= unifiedTotal - 1 || reorderBusy,
				ariaLabel: t('account.moveDown'),
			}) : null,
			h('div', { key: 'sep2', className: 'agy-overflow-sep' }),
			item('toggle-en', entry.enabled ? t('account.disable') : t('account.enable'),
				() => void onSave({ action: 'enable', id: entry.id, enabled: !entry.enabled }), { disabled: busy }),
			item('remove', t('account.removeTitle'),
				() => void onSave({ action: 'remove', id: entry.id }),
				{ danger: true, disabled: busy, ariaLabel: t('account.removeTitle') }),
		) : null,
	);
}

/** Peer credential card for a single Gemini API Key in the unified credential grid. */
export function GeminiKeyCard(props: GeminiKeyCardProps): unknown {
	const { t, entry, unifiedIndex, unifiedTotal, isActive, isPinned, inactiveInStrategy, busy, reorderBusy, onSave, onMove } = props;
	const now = Date.now();
	const meta = keyStatusMeta(t, entry, now);
	const isActiveCard = isActive && !inactiveInStrategy && entry.enabled && !entry.authInvalid && !meta.cooling;
	const isPinnedCard = (isPinned ?? isActive) && !inactiveInStrategy && entry.enabled && !entry.authInvalid && !meta.cooling;
	const canActivate = entry.enabled && !entry.authInvalid && !meta.cooling && !isPinnedCard && !inactiveInStrategy;
	const [editing, setEditing] = useState(false);
	const [aliasDraft, setAliasDraft] = useState(entry.alias);
	const [keyDraft, setKeyDraft] = useState('');
	const [baseDraft, setBaseDraft] = useState(entry.baseUrl ?? '');
	const [proxyDraft, setProxyDraft] = useState(entry.proxyUrl ?? '');

	const openEditor = (): void => {
		if (editing) { setEditing(false); return; }
		setAliasDraft(entry.alias);
		setKeyDraft('');
		setBaseDraft(entry.baseUrl ?? '');
		setProxyDraft(entry.proxyUrl ?? '');
		setEditing(true);
	};

	const saveEdit = async (): Promise<void> => {
		const res = await onSave({
			action: 'update',
			id: entry.id,
			alias: aliasDraft.trim(),
			baseUrl: baseDraft.trim(),
			proxyUrl: proxyDraft.trim(),
			...(keyDraft.trim() !== '' ? { apiKey: keyDraft.trim() } : {}),
		});
		if (res !== false) setEditing(false);
	};

	const cardStyle = {
		...S.card!,
		cursor: 'default',
		padding: '10px 14px',
		marginBottom: '8px',
		...(isActiveCard ? {
			border: '1px solid var(--dsw-alias-state-business-primary, #3b82f6)',
			boxShadow: 'var(--agy-shadow-card-primary)',
		} : {}),
		...((!entry.enabled || inactiveInStrategy) ? { opacity: 0.72 } : {}),
	};

	return h('div', { key: `gkey:${entry.id}`, className: 'agy-card-hover', style: cardStyle },
		h('div', { className: 'agy-card-header', style: { display: 'flex', flexDirection: 'column', gap: '5px', userSelect: 'none', marginBottom: '8px' } },
			h('div', { className: 'agy-card-head', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
				h('div', { className: 'agy-card-title-cluster', style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 } },
					h('span', {
						style: { ...S.badgeTag!, fontWeight: 700, fontSize: '10.5px', padding: '1px 5px' },
						title: t('account.priorityTitle', { num: unifiedIndex + 1 }),
					}, `#${unifiedIndex + 1}`),
					h('span', {
						className: 'agy-pulse-dot',
						style: { color: meta.color, background: meta.color, boxShadow: '0 0 0 2px color-mix(in srgb, currentColor 22%, transparent)', marginLeft: '1px' },
					}),
					h('span', { className: 'agy-card-alias', style: { fontWeight: 700, fontSize: '13px', color: 'var(--agy-text-primary)' } }, entry.alias),
				),
				h('div', { className: 'agy-card-actions', style: { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'nowrap', flexShrink: 0 } },
					canActivate ? h(Button, {
						size: 'sm', className: 'agy-btn', style: { fontSize: '11px', padding: '1px 6px', height: '22px' }, disabled: busy,
						onClick: () => void onSave({ action: 'set-active', id: entry.id }),
					}, t('geminiKey.setActive')) : null,
					(meta.cooling || entry.authInvalid) ? h(Button, {
						size: 'sm', className: 'agy-btn', style: { fontSize: '11px', padding: '1px 6px', height: '22px' }, disabled: busy,
						onClick: () => void onSave({ action: 'clear-cooldown', id: entry.id }),
					}, t('geminiKey.clearCooldown')) : null,
					h(Button, {
						size: 'sm', className: 'agy-btn', style: { fontSize: '11px', padding: '1px 6px', height: '22px' }, disabled: busy,
						onClick: openEditor,
					}, t('geminiKey.editBtn')),
					h(KeyCardOverflowMenu, {
						t, entry, unifiedIndex, unifiedTotal, busy, reorderBusy, editing,
						onToggleEdit: openEditor, onSave, ...(onMove ? { onMove } : {}),
					}),
				),
			),
			h('div', { className: 'agy-card-meta', style: { display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap', minWidth: 0, paddingLeft: '1px' } },
				h('span', {
					style: { ...S.badgeTag!, background: 'rgba(139, 92, 246, 0.14)', color: '#8b5cf6', border: '1px solid rgba(139, 92, 246, 0.4)', fontSize: '10px', fontWeight: 700, padding: '1px 6px' },
				}, t('credential.typeApiKey')),
				h('code', { style: { fontSize: '11px', color: 'var(--agy-text-secondary)' } }, entry.masked),
				h('span', { style: { fontSize: '10.5px', fontWeight: 600, color: meta.color }, title: entry.authError || entry.cooldownReason }, meta.label),
				(isActive && !inactiveInStrategy) ? h('span', { style: S.badgeReady }, t('geminiKey.activeBadge')) : null,
				inactiveInStrategy ? h('span', { style: { ...S.badgeTag!, fontSize: '10px', padding: '1px 5px' } }, t('credential.inactiveInStrategy')) : null,
				entry.baseUrl ? h('span', { style: S.badgeTag, title: entry.baseUrl }, 'URL') : null,
				entry.proxyUrl ? h('span', { style: S.badgeTag, title: entry.proxyUrl }, t('status.proxy')) : null,
			),
		),
		h('div', { style: S.quotaBox },
			h('div', { style: { fontSize: '11px', color: 'var(--agy-text-tertiary)' } }, t('geminiKey.cardScopeHint')),
			editing ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' } },
				KeyDraftFields({
					t,
					aliasDraft, setAliasDraft,
					keyDraft, setKeyDraft,
					baseDraft, setBaseDraft,
					proxyDraft, setProxyDraft,
					isEdit: true,
				}),
				h('div', { style: { display: 'flex', gap: '6px' } },
					h(Button, { variant: 'primary', size: 'sm', className: 'agy-btn', disabled: busy, onClick: () => void saveEdit() }, t('proxy.save')),
					h(Button, { variant: 'default', size: 'sm', className: 'agy-btn', disabled: busy, onClick: () => setEditing(false) }, t('cancel')),
				),
			) : null,
		),
	);
}
