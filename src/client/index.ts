// dsh-agy-link client half (browser). Integrated into native DSH settings, sidebar footer, and header.
//
// This file is WIRING ONLY: inject the stylesheet, register the locale
// dictionaries, mount the extracted sections, and install the conversation
// enhancers. The UI lives in ./sections, the primitives in ./ui, the action
// handlers in ./hooks.
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-locale/client';
import { en, es, NS, ptBR, zh } from './locales.ts';
import { installAgyToolView } from './toolview.ts';
import { installMermaidRendering } from './mermaid.ts';
import { installAutoExpandReasoning } from './reasoning.ts';
import { installImageEnhancer, setClientContext } from './images.ts';
import { installSidebarMediaPreviews } from './images/sidebar-preview.ts';
import { closeActiveLightbox } from './images/lightbox.ts';
import { setServicesContext } from './services.ts';
import { installOrchestrationTab } from './orchestration/tab.ts';
import { installOrchestrationActivity } from './orchestration/activity.ts';
import { installAgentEmbedRenderer } from './embed.ts';
import { installDecisionChips } from './decisions.ts';
import { installTranslationUi } from './translate.ts';
import { installAcpCards } from './acp-notice.ts';
import { installBtwUi } from './btw.ts';
import { installAgySlashUi } from './slash-commands.ts';
import { installCompactionCard } from './compaction.ts';
import { ensureScrollListener, disposeScrollListener, setOverlaySuspended } from './scroll-guard.ts';
import { installSettingsNavIcon } from './icons.ts';
import { disposeStatusPolling, ensureStatusPolling, getStatusSnapshot, subscribeStatusSnapshot } from './status.ts';
import { h } from './react.ts';
import { injectGlobalStyles } from './styles.ts';
import { agyModalStore } from './ui/Modal.ts';
import { createSettingsSection } from './sections/SettingsSection.ts';
import { createSessionStatus } from './sections/SessionStatus.ts';
import type { LocaleLike } from './hooks/useTranslation.ts';
import { bindTranslator } from './i18n-bridge.ts';

export const name = 'dsh-agy-link-client';
// Cordis inject entries are hard dependencies: accessing a service not listed
// here throws ("cannot get property X without inject"). locale must be declared
// for ctx.locale to be readable (issue #24). dsh-web-app ships dsh-client-locale.
export const inject = ['slots', 'locale'];

export interface ClientContext extends Context {
	slots: {
		inject(name: string, register: () => () => void): void;
		register(
			// `id` for list slots (settings.section entries), `key` for keyed
			// slots (plugins.bundle.config is keyed by package name).
			opts: { name: string; key?: string; id?: string; order?: number; priority?: number; label?: string | (() => string); locale?: string },
			Component: (props?: unknown) => unknown,
		): () => void;
	};
}

/** Mount the Markdown decision quick-fill chips behind showDecisionChips (opt-in, default off). */
function mountDecisionChips(): () => void {
	let dispose: (() => void) | null = null;
	const sync = (st: ReturnType<typeof getStatusSnapshot>): void => {
		// Require an explicit true from /status so startup (null) and older hosts
		// never momentarily inject or flash choice cards over Markdown replies.
		if (st?.showDecisionChips === true) {
			dispose ??= installDecisionChips();
		} else if (dispose !== null) {
			dispose();
			dispose = null;
		}
	};
	sync(getStatusSnapshot());
	const unsubscribe = subscribeStatusSnapshot((st) => sync(st));
	return () => {
		unsubscribe();
		if (dispose !== null) { dispose(); dispose = null; }
	};
}

function registerLocaleDictionaries(locale: ClientContext['locale']): () => void {
	const safeAddLanguage = (lang: { id: string; label: string; fallback: string }) => {
		try {
			const snapshotLocales = typeof locale?.getSnapshot === 'function' ? locale.getSnapshot()?.locales : undefined;
			const list = Array.isArray(snapshotLocales)
				? snapshotLocales
				: typeof (locale as any)?.localeList === 'function' ? (locale as any).localeList() : [];
			if (Array.isArray(list) && list.some((l: { id?: string }) => l?.id?.toLowerCase() === lang.id.toLowerCase())) return () => {};
			return locale.addLanguage(lang);
		} catch (err: unknown) {
			if (/already registered/i.test(String((err as any)?.message || err))) return () => {};
			throw err;
		}
	};
	const safeRegister = (ns: string, langOrDicts: string | Record<string, Record<string, string>>, dict?: Record<string, string>) => {
		try { return locale.register(ns, langOrDicts as any, dict as any); } catch (err: unknown) {
			if (/already has locale/i.test(String((err as any)?.message || err))) return () => {};
			throw err;
		}
	};
	const disposePtBR = safeAddLanguage({ id: 'pt-BR', label: 'Português (Brasil)', fallback: 'en' });
	const disposeEs = safeAddLanguage({ id: 'es', label: 'Español', fallback: 'en' });
	const disposeZh = safeRegister(NS, 'zh', zh);
	const disposeEn = safeRegister(NS, 'en', en);
	const disposePtBRDictionary = safeRegister(NS, 'pt-BR', ptBR);
	const disposeEsDictionary = safeRegister(NS, 'es', es);
	return () => { disposeEsDictionary(); disposePtBRDictionary(); disposeEn(); disposeZh(); disposeEs(); disposePtBR(); };
}

function registerConsoleSlots(ctx: ClientContext, locale: ClientContext['locale']): void {
	const AgySettingsSection = createSettingsSection(locale as unknown as LocaleLike);
	const AgySettingsPanel = createSettingsSection(locale as unknown as LocaleLike, { stacked: true });
	const AgySessionStatus = createSessionStatus(locale as unknown as LocaleLike, AgySettingsSection as never);
	ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
		{ name: 'conversation.session.header.actions', id: 'agy-link-status', order: 10, label: () => locale.bind(NS)('section.label'), locale: NS, ...({ inject: (sessionId: string) => ({ sessionId }) } as Record<string, unknown>) },
		AgySessionStatus,
	));
	ctx.slots.inject('settings.section', () => ctx.slots.register(
		{ name: 'settings.section', id: 'agy-link', order: 20, label: () => locale.bind(NS)('section.label'), locale: NS },
		AgySettingsPanel as (props?: unknown) => unknown,
	));
	const renderFullConsole = (ownerProps?: unknown) => (ownerProps as { view?: string } | undefined)?.view === 'summary' ? null : h(AgySettingsSection, { isModal: false });
	ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config', key: 'dsh-agy-link', locale: NS }, renderFullConsole));
	ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: 'dsh-agy-link#agy-link', locale: NS }, renderFullConsole));
}

function mountConversationCards(ctx: ClientContext): () => void {
	try {
		const dispose = installTranslationUi(ctx as never, NS);
		let disposeAcp = () => {};
		try { disposeAcp = installAcpCards(ctx as never, NS); } catch (e) { console.warn('[dsh-agy-link] ACP cards unavailable:', e); }
		let disposeBtw = () => {};
		try { disposeBtw = installBtwUi(ctx as never, NS); } catch (e) { console.warn('[dsh-agy-link] btw UI unavailable:', e); }
		let disposeSlash = () => {};
		try { disposeSlash = installAgySlashUi(ctx as never, NS); } catch (e) { console.warn('[dsh-agy-link] slash UI unavailable:', e); }
		return () => { disposeSlash(); disposeBtw(); disposeAcp(); dispose(); };
	} catch (e) {
		console.warn('[dsh-agy-link] translation UI unavailable:', e);
		return () => {};
	}
}

export function apply(ctx: ClientContext): void {
	setClientContext(ctx);
	setServicesContext(ctx);
	injectGlobalStyles();
	ctx.effect(() => { ensureStatusPolling(); return () => disposeStatusPolling(); }, 'agy-link: status polling');
	const locale = ctx.locale;
	bindTranslator(ctx);
	ctx.effect(() => registerLocaleDictionaries(locale), 'agy-link: locale dictionaries');
	registerConsoleSlots(ctx, locale);
	ctx.effect(() => {
		ensureScrollListener();
		return () => {
			disposeScrollListener();
			agyModalStore.open = false;
			closeActiveLightbox();
			setOverlaySuspended(false);
			if (typeof document !== 'undefined') {
				document.documentElement?.classList.remove('agy-modal-open');
			}
		};
	});
	try { installAgyToolView(ctx); } catch (err) { console.warn('[dsh-agy-link] agy tool view registration failed:', err); }
	try { installOrchestrationTab(ctx); } catch (err) { console.warn('[dsh-agy-link] orchestration tab registration failed:', err); }
	try { ctx.effect(() => installOrchestrationActivity(ctx, locale), 'agy-link: orchestration activity'); } catch (err) { console.warn('[dsh-agy-link] orchestration activity unavailable:', err); }
	ctx.effect(() => installAutoExpandReasoning());
	ctx.effect(() => installMermaidRendering());
	ctx.effect(() => installImageEnhancer(ctx));
	ctx.effect(() => installAgentEmbedRenderer());
	ctx.effect(() => mountDecisionChips());
	ctx.effect(() => installCompactionCard());
	ctx.effect(() => mountConversationCards(ctx));
	ctx.effect(() => installSidebarMediaPreviews(ctx as never), 'agy-link: sidebar media previews');
	ctx.effect(() => installSettingsNavIcon(ctx, () => locale.bind(NS)('section.label')));
}
