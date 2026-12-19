// Add-credential sub-form for Gemini App (Task Mode) embedded inside "+ Add Account".
// Imports ONLY src/common/* and src/client/* primitives.

import type { DriverCapabilities, GeminiAppDriverKind } from '../../common/gemini-app-types.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { uiIcon } from '../icons.ts';
import { h, useState } from '../react.ts';
import { S } from '../styles.ts';
import { Button } from '../ui/Button.ts';
import { Spinner } from '../ui/Spinner.ts';

export interface AddGeminiAppAccountPayload {
	alias?: string;
	driverKind?: GeminiAppDriverKind;
	email?: string;
	proxyUrl?: string;
	workerEndpoint?: string;
	profileDir?: string;
	isolatedProfile?: boolean;
	launchNow?: boolean;
}

export interface AddGeminiAppFormProps {
	t: Translator;
	defaultDriverKind?: GeminiAppDriverKind;
	existingLocalCount?: number;
	systemProxy?: string;
	detectedEmail?: string;
	capabilities?: DriverCapabilities | null;
	onRefreshProbe?: () => Promise<void>;
	busy: boolean;
	onSave: (payload: AddGeminiAppAccountPayload) => Promise<boolean>;
	onCancel: () => void;
}

export function formatCapabilitiesSummary(
	t: Translator,
	caps?: DriverCapabilities | null,
	opts?: { hideAccountHint?: boolean },
): string | null {
	if (!caps) return null;
	if (caps.diagnosticError) return caps.diagnosticError;
	const parts: string[] = [];
	const appLabel = caps.platform === 'win32' ? 'Gemini.exe' : 'Gemini.app';
	if (caps.appVersion) parts.push(`${appLabel} ${caps.appVersion}`);
	if (caps.appRunning !== undefined) {
		const isAwaiting = caps.signedIn === false && caps.appRunning;
		parts.push(isAwaiting ? t('geminiApp.waitingLogin') : (caps.appRunning ? t('geminiApp.running') : t('geminiApp.stopped')));
	}
	if (!opts?.hideAccountHint && caps.detectedAccountHint) {
		parts.push(t('geminiApp.localAccountShort', { hint: caps.detectedAccountHint }));
	}
	if (caps.activeModel) parts.push(caps.activeModel);
	if (caps.connectedFolder) parts.push(caps.connectedFolder);
	return parts.length > 0 ? parts.join(' · ') : null;
}

function detectClientDriverKind(): GeminiAppDriverKind {
	const nav = (globalThis as { navigator?: { platform?: string; userAgent?: string } }).navigator;
	const raw = `${nav?.platform ?? ''} ${nav?.userAgent ?? ''}`.toLowerCase();
	if (raw.includes('win')) return 'local-windows';
	if (raw.includes('linux') && !raw.includes('android')) return 'remote-worker';
	return 'local-macos';
}

function renderWindowsProfileFields(opts: {
	t: Translator;
	useIsolated: boolean;
	launchNow: boolean;
	profileDir: string;
	setIsolatedProfile: (v: boolean) => void;
	setLaunchNow: (v: boolean) => void;
	setProfileDir: (v: string) => void;
}): unknown {
	const { t, useIsolated, launchNow, profileDir, setIsolatedProfile, setLaunchNow, setProfileDir } = opts;
	return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
		h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--agy-text-primary)', cursor: 'pointer' } },
			h('input', {
				type: 'checkbox',
				checked: useIsolated,
				onChange: (e: { target?: { checked?: boolean } }) => {
					const next = e?.target?.checked === true;
					setIsolatedProfile(next);
					if (next) setLaunchNow(true);
				},
			}),
			t('geminiApp.isolatedProfileToggle'),
		),
		useIsolated ? h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', color: 'var(--agy-text-secondary)', cursor: 'pointer', paddingLeft: '18px' } },
			h('input', {
				type: 'checkbox',
				checked: launchNow,
				onChange: (e: { target?: { checked?: boolean } }) => setLaunchNow(e?.target?.checked === true),
			}),
			t('geminiApp.launchNowToggle'),
		) : null,
		h('input', {
			type: 'text',
			style: S.input,
			value: profileDir,
			placeholder: t('geminiApp.profilePlaceholder'),
			'aria-label': t('geminiApp.profileLabel'),
			onChange: (e: { target?: { value?: string } }) => setProfileDir(e?.target?.value ?? ''),
		}),
	);
}

function renderExperimentalNotice(t: Translator): unknown {
	return h('div', {
		style: {
			marginBottom: '8px',
			padding: '6px 9px',
			borderRadius: '6px',
			fontSize: '11.5px',
			lineHeight: 1.45,
			background: 'var(--agy-warn-bg)',
			color: 'var(--agy-warn-text)',
			border: '1px solid var(--agy-warn-border)',
		},
	}, t('geminiApp.experimentalNotice'));
}

/** Add-credential sub-form embedded inside the unified "+ Add Account" modal. */
export function AddGeminiAppForm(props: AddGeminiAppFormProps): unknown {
	const { t, defaultDriverKind, existingLocalCount = 0, systemProxy, detectedEmail, capabilities, onRefreshProbe, busy, onSave, onCancel } = props;
	const [alias, setAlias] = useState('');
	const [email, setEmail] = useState('');
	const [proxyUrl, setProxyUrl] = useState('');
	const [workerEndpoint, setWorkerEndpoint] = useState('');
	const [profileDir, setProfileDir] = useState('');
	const [isolatedProfile, setIsolatedProfile] = useState(existingLocalCount > 0);
	const [launchNow, setLaunchNow] = useState(existingLocalCount > 0);

	const effectiveKind = defaultDriverKind ?? detectClientDriverKind();
	const isLocalWin = effectiveKind === 'local-windows';
	const useIsolated = isLocalWin && (isolatedProfile || profileDir.trim() !== '');
	const canSubmit = !busy && (effectiveKind !== 'remote-worker' || workerEndpoint.trim() !== '');
	const proxyPlaceholder = systemProxy
		? `${t('account.proxyPlaceholder')} (${systemProxy})`
		: t('account.proxyPlaceholder');
	const emailPlaceholder = (!useIsolated && detectedEmail)
		? t('geminiApp.emailDetectedPlaceholder', { email: detectedEmail })
		: ((!useIsolated && capabilities?.detectedAccountHint)
			? t('geminiApp.emailHintPlaceholder', { hint: capabilities.detectedAccountHint })
			: t('geminiApp.emailPlaceholder'));
	const probeSummary = formatCapabilitiesSummary(t, capabilities)
		?? (capabilities && !capabilities.taskMode ? t('geminiApp.statusDisconnected') : null);

	const submit = async (): Promise<void> => {
		if (!canSubmit) return;
		const ok = await onSave({
			...(alias.trim() ? { alias: alias.trim() } : {}),
			...(defaultDriverKind ? { driverKind: defaultDriverKind } : {}),
			...(email.trim() ? { email: email.trim() } : {}),
			...(proxyUrl.trim() ? { proxyUrl: proxyUrl.trim() } : {}),
			...(effectiveKind === 'remote-worker' && workerEndpoint.trim() ? { workerEndpoint: workerEndpoint.trim() } : {}),
			...(isLocalWin && profileDir.trim() ? { profileDir: profileDir.trim() } : {}),
			...(isLocalWin ? { isolatedProfile: useIsolated } : {}),
			...(isLocalWin && useIsolated && launchNow ? { launchNow: true } : {}),
		});
		if (ok) {
			setAlias('');
			setEmail('');
			setProxyUrl('');
			setWorkerEndpoint('');
			setProfileDir('');
			onCancel();
		}
	};

	return h('div', null,
		renderExperimentalNotice(t),
		h('div', { style: { ...S.muted!, marginBottom: '8px' } }, t('geminiApp.desc')),
		probeSummary ? h('div', {
			style: {
				display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap',
				marginBottom: '8px', padding: '5px 8px', borderRadius: '6px', fontSize: '11px',
				background: capabilities?.taskMode ? 'var(--agy-bg-subbox)' : 'var(--agy-warn-bg)',
				color: capabilities?.taskMode ? 'var(--agy-text-secondary)' : 'var(--agy-warn-text)',
				border: `1px solid ${capabilities?.taskMode ? 'var(--agy-border-subbox)' : 'var(--agy-warn-border)'}`,
			},
		},
			h('span', null, probeSummary),
			onRefreshProbe ? h(Button, {
				size: 'sm', className: 'agy-btn', style: { height: '20px', fontSize: '10.5px', padding: '0 6px' },
				disabled: busy, onClick: () => void onRefreshProbe(),
			}, t('geminiApp.reprobe')) : null,
		) : null,
		h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '12px' } },
			h('input', {
				type: 'text',
				style: S.input,
				value: alias,
				placeholder: t('account.aliasPlaceholder'),
				'aria-label': t('aria.aliasInput'),
				onChange: (e: { target?: { value?: string } }) => setAlias(e?.target?.value ?? ''),
			}),
			h('input', {
				type: 'text',
				style: S.input,
				value: proxyUrl,
				placeholder: proxyPlaceholder,
				'aria-label': t('aria.proxyInput'),
				onChange: (e: { target?: { value?: string } }) => setProxyUrl(e?.target?.value ?? ''),
			}),
			h('input', {
				type: 'email',
				style: S.input,
				value: email,
				placeholder: emailPlaceholder,
				'aria-label': t('geminiApp.emailLabel'),
				onChange: (e: { target?: { value?: string } }) => setEmail(e?.target?.value ?? ''),
			}),
			effectiveKind === 'remote-worker' ? h('input', {
				type: 'url',
				style: S.input,
				value: workerEndpoint,
				placeholder: t('geminiApp.endpointPlaceholder'),
				'aria-label': t('geminiApp.endpointLabel'),
				onChange: (e: { target?: { value?: string } }) => setWorkerEndpoint(e?.target?.value ?? ''),
			}) : null,
			isLocalWin ? renderWindowsProfileFields({
				t,
				useIsolated,
				launchNow,
				profileDir,
				setIsolatedProfile,
				setLaunchNow,
				setProfileDir,
			}) : null,
		),
		h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
			h(Button, { variant: 'primary', className: 'agy-btn', style: { gap: '4px' }, disabled: !canSubmit, onClick: () => void submit() },
				...(busy ? [Spinner(), t('proxy.save')] : [uiIcon('plus', 12, '#ffffff'), ` ${t('geminiApp.addBtn')}`])),
			h(Button, { variant: 'default', className: 'agy-btn', disabled: busy, onClick: onCancel }, t('cancel')),
		),
	);
}
