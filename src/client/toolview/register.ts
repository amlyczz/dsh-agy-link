// Register the mirror + run_code toolviews into the host slot.

import { NS } from '../locales.ts';
import { AgyMirrorToolView } from './mirror-view.ts';
import { AgyRunCodeToolView } from './run-code-view.ts';

/**
 * Priority of our `run_code` entry in the keyed `tool.call.toolview` slot.
 *
 * A keyed slot allows one entry per (key, priority) and the LOWEST priority
 * renders. The host's own code row (`SourceCodeRow`) registers `run_code` at
 * the default 0, so registering at 0 collided: whoever registered second threw
 * — and when that was the host's generator, the error escaped as an uncaught
 * page-load error and its next row never registered (issue #246). Below zero
 * keeps our view rendering (the mirror-in-run_code takeover depends on it)
 * without sharing a priority with the host.
 */
const RUN_CODE_PRIORITY = -1;

export function installAgyToolView(ctx: {
	slots: {
		inject(name: string, register: () => () => void): void;
		register(opts: { name: string; key?: string; id: string; order?: number; priority?: number; label?: string | (() => string); locale?: string }, C: (p: unknown) => unknown): () => void;
	};
}): void {
	try {
		ctx.slots?.inject?.('tool.call.toolview', () => {
			const disposers: (() => void)[] = [];
			// Each entry is registered on its own: one slot that a future host
			// release claims at the same priority must not take the other down.
			const register = (opts: Parameters<typeof ctx.slots.register>[0], C: Parameters<typeof ctx.slots.register>[1]): void => {
				try {
					disposers.push(ctx.slots.register(opts, C));
				} catch (err) {
					console.warn('[dsh-agy-link] agy tool view slot registration failed:', err);
				}
			};
			// locale: NS seats `t` so mirror cards localize titles/buttons like
			// the run_code view does (they used to hard-code 中文 + English).
			register(
				{ name: 'tool.call.toolview', key: 'agy_tool', id: 'agy-tool-view', label: 'Antigravity tool', locale: NS },
				AgyMirrorToolView as (p: unknown) => unknown,
			);
			// Code Mode wraps the mirror in run_code. This keyed registration REPLACES
			// the host's built-in code row (a keyed slot is a takeover, not an
			// addition), so AgyRunCodeToolView also owns the presentation of ordinary
			// non-mirror programs — hence the locale namespace for its title/copy labels.
			register(
				{ name: 'tool.call.toolview', key: 'run_code', id: 'agy-run-code-view', priority: RUN_CODE_PRIORITY, label: 'Antigravity (code mode)', locale: NS },
				AgyRunCodeToolView as (p: unknown) => unknown,
			);
			return () => {
				for (const dispose of disposers.reverse()) dispose();
			};
		});
	} catch (err) {
		console.warn('[dsh-agy-link] agy tool view slot registration failed:', err);
	}
}
