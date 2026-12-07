// Collapsible, on-demand agy conversation storage inspector & cleaner for Tab 4.
// Performs ZERO network calls until the user expands/scans so opening settings stays lightweight.
import { getJson, postJson } from '../api.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { h, useState } from '../react.ts';
import { S } from '../styles.ts';
import { Button } from '../ui/Button.ts';
import { Spinner } from '../ui/Spinner.ts';
import type { ToastType } from '../ui/Toast.ts';

interface ConvItem {
	id: string;
	size: string;
	modified?: string;
	status?: string;
	title?: string;
}

interface ConvListRes {
	ok: boolean;
	totalCount?: number;
	totalSize?: string;
	items?: ConvItem[];
	error?: string;
}

interface ConvActionRes {
	ok?: boolean;
	dryRun?: boolean;
	stdout?: string;
	stderr?: string;
	error?: string;
}

interface CleanPreview {
	text: string;
	count: number;
}

function parseCleanPreview(res: ConvActionRes | null | undefined): CleanPreview | null {
	const text = [res?.stdout, res?.stderr].filter((s): s is string => typeof s === 'string' && s.trim() !== '').join('\n').trim();
	if (!text) return null;
	if (/^(?:nothing to clean|no (?:stale |orphan )?conversations|0 conversations)/im.test(text)) return null;
	const summaryMatch = /(\d+)\s+conversations?/i.exec(text);
	if (summaryMatch) {
		const n = Number(summaryMatch[1]);
		if (n === 0) return null;
		return { text, count: n };
	}
	const itemLines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !/^(?:dry[- ]?run|would (?:clean|remove)|saved conversations)/i.test(l));
	return { text, count: itemLines.length > 0 ? itemLines.length : 1 };
}

function renderStorageBody(t: Translator, data: ConvListRes | null, preview: CleanPreview | null): unknown {
	if (!data?.ok && !preview) return null;
	const items = data?.items ?? [];
	const totalCount = data?.totalCount ?? items.length;
	const totalSize = data?.totalSize && data.totalSize.trim() !== '' ? data.totalSize : '0 B';
	return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
		data?.ok ? h('span', { style: S.muted }, totalCount > 0 || items.length > 0
			? t('convs.summary', { count: totalCount, size: totalSize })
			: t('convs.empty')) : null,
		...(data?.ok ? items.slice(0, 5).map((it) => h('div', {
			key: it.id,
			style: {
				display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
				padding: '3px 7px', borderRadius: '5px', background: 'var(--agy-bg-subbox)', fontSize: '11px',
			},
		},
			h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--agy-text-primary)' }, title: it.id }, it.title || it.id),
			h('span', { style: { color: 'var(--agy-text-secondary)', fontFamily: 'ui-monospace, monospace', flexShrink: 0 } }, it.size || '0 B'),
		)) : []),
		preview ? h('pre', {
			style: {
				margin: '2px 0 0', padding: '6px 8px', borderRadius: '5px',
				background: 'var(--agy-bg-subbox)', color: 'var(--agy-text-secondary)',
				fontFamily: 'ui-monospace, monospace', fontSize: '10.5px', lineHeight: 1.35,
				maxHeight: '110px', overflowY: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
			},
		}, preview.text) : null,
	);
}

export function ConversationsStorageRow(props: {
	t: Translator;
	showToast: (text: string, type?: ToastType) => void;
}): unknown {
	const { t, showToast } = props;
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState<'scan' | 'preview' | 'clean' | 'compact' | null>(null);
	const [data, setData] = useState<ConvListRes | null>(null);
	const [preview, setPreview] = useState<CleanPreview | null>(null);

	const scan = async (): Promise<void> => {
		setBusy('scan');
		try {
			const res = await getJson<ConvListRes>('/plugins/agy-link/conversations/list?limit=30&sort=size');
			setData(res);
			setPreview(null);
			if (!res || !res.ok) showToast(res?.error || t('convs.error'), 'warn');
		} finally {
			setBusy(null);
		}
	};

	const previewClean = async (): Promise<void> => {
		setBusy('preview');
		try {
			const res = await postJson('/plugins/agy-link/conversations/clean', { dryRun: true, keepRecent: 20 }) as ConvActionRes | null;
			if (!res || !res.ok) {
				showToast(typeof res?.error === 'string' ? res.error : t('convs.error'), 'warn');
				return;
			}
			const parsed = parseCleanPreview(res);
			setPreview(parsed);
			if (!parsed) showToast(t('convs.empty'), 'info');
		} finally {
			setBusy(null);
		}
	};

	const runClean = async (): Promise<void> => {
		setBusy('clean');
		try {
			const res = await postJson('/plugins/agy-link/conversations/clean', { dryRun: false, keepRecent: 20 }) as ConvActionRes | null;
			if (!res || !res.ok) {
				showToast(typeof res?.error === 'string' ? res.error : t('convs.error'), 'warn');
				return;
			}
			showToast(t('convs.cleaned'), 'success');
			setPreview(null);
			await scan();
		} finally {
			setBusy(null);
		}
	};

	const runCompact = async (): Promise<void> => {
		setBusy('compact');
		try {
			const res = await postJson('/plugins/agy-link/conversations/compact', { dryRun: false }) as ConvActionRes | null;
			if (!res || !res.ok) {
				showToast(typeof res?.error === 'string' ? res.error : t('convs.error'), 'warn');
				return;
			}
			showToast(t('convs.compacted'), 'success');
			await scan();
		} finally {
			setBusy(null);
		}
	};

	return h('div', { style: { borderTop: '1px solid var(--agy-border-divider)', paddingTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' } },
		h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
			h('button', { type: 'button', className: 'agy-disclosure-btn', onClick: () => setOpen((v) => !v) }, `${t('convs.heading')} ${open ? '▾' : '▸'}`),
			open ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
				h(Button, { variant: 'default', size: 'sm', className: 'agy-btn', disabled: busy !== null, onClick: () => void scan() },
					...(busy === 'scan' ? [Spinner(), t('convs.scanning')] : [t('convs.scan')])),
				h(Button, { variant: 'default', size: 'sm', className: 'agy-btn', disabled: busy !== null, onClick: () => void previewClean() },
					t('convs.previewClean')),
				preview ? h(Button, { variant: 'danger', size: 'sm', className: 'agy-btn', disabled: busy !== null, onClick: () => void runClean() },
					t('convs.confirmClean', { count: preview.count })) : null,
				h(Button, { variant: 'default', size: 'sm', className: 'agy-btn', disabled: busy !== null, onClick: () => void runCompact() },
					t('convs.compact')),
			) : null,
		),
		open ? renderStorageBody(t, data, preview) : null,
	);
}
