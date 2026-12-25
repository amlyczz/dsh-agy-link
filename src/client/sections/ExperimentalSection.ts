// Experimental features section (Features tab):
// - Gemini App Desktop Channel (opt-in, off by default)
// - agy_media tool (video/music/tts, opt-in, off by default; gated on authorized backend)
// - agy_research tool (Deep Research, opt-in, off by default; gated on authorized backend)
// - Paid Gemini API Key media fallback (Cost Gate, progressively disclosed when relevant)
import type { Translator } from '../hooks/useTranslation.ts';
import { h } from '../react.ts';
import type { StatusPayload } from '../status.ts';
import { S } from '../styles.ts';
import { Button } from '../ui/Button.ts';
import { Row } from '../ui/Row.ts';
import { segGroup } from '../ui/SegGroup.ts';
import type { GeminiAppPoolController } from './GeminiAppPanel.ts';
import { renderBoolConfigRow } from './RuntimeControlsRows.ts';

export interface ExperimentalSectionProps {
	t: Translator;
	status: StatusPayload;
	loadingAction: string | null;
	setCfg: (key: string, value: unknown) => Promise<void>;
	geminiApp?: GeminiAppPoolController;
}

function renderExperimentalToolRow(opts: {
	t: Translator;
	title: string;
	desc: string;
	cfgKey: 'mediaTool' | 'researchTool';
	value: boolean;
	missingBackend: boolean;
	loadingAction: string | null;
	setCfg: (key: string, value: unknown) => Promise<void>;
}): unknown {
	return h(Row, {
		key: 'cfg-' + opts.cfgKey,
		left: h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 } },
			h('span', { style: { fontWeight: 600, fontSize: '12.5px', color: 'var(--agy-text-primary)' } }, opts.title),
			h('div', { style: { fontSize: '11.5px', color: 'var(--agy-text-tertiary)', lineHeight: 1.45 } }, opts.desc),
			opts.value && opts.missingBackend
				? h('div', { style: { fontSize: '11px', color: 'var(--agy-warn-text)', lineHeight: 1.4 } }, opts.t('config.experimentalToolNoBackend'))
				: null,
		),
		right: segGroup([
			h(Button, {
				key: 'on',
				variant: opts.value ? 'segActive' : 'seg',
				disabled: opts.loadingAction === 'config:' + opts.cfgKey,
				onClick: () => void opts.setCfg(opts.cfgKey, true),
			}, opts.t('config.on')),
			h(Button, {
				key: 'off',
				variant: !opts.value ? 'segActive' : 'seg',
				disabled: opts.loadingAction === 'config:' + opts.cfgKey,
				onClick: () => void opts.setCfg(opts.cfgKey, false),
			}, opts.t('config.off')),
		]),
	});
}

function renderGeminiAppExperimentalRow(t: Translator, geminiApp: GeminiAppPoolController): unknown {
	return h(Row, {
		key: 'gemini-app-experimental',
		left: h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 } },
			h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
				h('span', { style: { fontWeight: 600, fontSize: '12.5px', color: 'var(--agy-text-primary)' } }, t('geminiApp.experimentalTitle')),
				h('span', {
					style: {
						...S.badgeTag!,
						background: 'var(--agy-warn-bg)',
						color: 'var(--agy-warn-text)',
						border: '1px solid var(--agy-warn-border)',
						fontSize: '10px',
						fontWeight: 700,
						padding: '1px 6px',
						whiteSpace: 'nowrap',
					},
				}, t('geminiApp.experimentalBadge')),
			),
			h('div', { style: { fontSize: '11.5px', color: 'var(--agy-text-tertiary)', lineHeight: 1.45 } }, t('geminiApp.experimentalDesc')),
		),
		right: segGroup([
			h(Button, {
				key: 'on',
				variant: geminiApp.data?.enabled === true ? 'segActive' : 'seg',
				disabled: geminiApp.busy === 'cfg:enabled',
				onClick: () => void geminiApp.setEnabled(true),
			}, t('config.on')),
			h(Button, {
				key: 'off',
				variant: geminiApp.data?.enabled !== true ? 'segActive' : 'seg',
				disabled: geminiApp.busy === 'cfg:enabled',
				onClick: () => void geminiApp.setEnabled(false),
			}, t('config.off')),
		]),
	});
}

export function renderExperimentalRows(props: ExperimentalSectionProps): unknown[] {
	const { t, status, loadingAction, setCfg, geminiApp } = props;
	const authCaps = status.mediaCapabilities?.authorized;
	const mediaBackendMissing = Array.isArray(authCaps)
		&& !authCaps.some((c) => c === 'video' || c === 'music' || c === 'tts');
	const researchBackendMissing = Array.isArray(authCaps)
		&& !authCaps.includes('deep_research');
	const hasGeminiKey = status.geminiApiKey?.configured === true
		|| (status.geminiKeyPool?.keys?.length ?? 0) > 0;
	const showPaidFallback = status.paidMediaFallback === true
		|| (hasGeminiKey && status.authMode !== 'gemini_api_key');

	const rows: unknown[] = [];
	if (geminiApp) rows.push(renderGeminiAppExperimentalRow(t, geminiApp));
	rows.push(renderExperimentalToolRow({
		t,
		title: t('config.mediaTool'),
		desc: t('config.mediaToolDesc'),
		cfgKey: 'mediaTool',
		value: status.mediaTool === true,
		missingBackend: mediaBackendMissing,
		loadingAction,
		setCfg,
	}));
	rows.push(renderExperimentalToolRow({
		t,
		title: t('config.researchTool'),
		desc: t('config.researchToolDesc'),
		cfgKey: 'researchTool',
		value: status.researchTool === true,
		missingBackend: researchBackendMissing,
		loadingAction,
		setCfg,
	}));
	if (showPaidFallback) {
		rows.push(renderBoolConfigRow({
			t,
			title: t('config.paidMediaFallback'),
			desc: t('config.paidMediaFallbackDesc'),
			cfgKey: 'paidMediaFallback',
			value: status.paidMediaFallback === true,
			loadingAction,
			setCfg,
		}));
	}
	return rows;
}
