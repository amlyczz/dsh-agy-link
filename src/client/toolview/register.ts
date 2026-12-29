// Register the mirror + run_code toolviews into the host slot.

import { NS } from '../locales.ts';
import { isError, parsedArgsRaw } from './args.ts';
import { AgyMirrorToolView } from './mirror-view.ts';
import { AgyRunCodeToolView } from './run-code-view.ts';
import { react } from './runtime.ts';
import { attachToolViewSlots, type ToolViewSlotsReader } from './slot-delegate.ts';
import type { AgyToolViewProps, ToolBlock, ToolResultBlock } from './types.ts';

function sameToolBlock(a: ToolBlock | undefined, b: ToolBlock | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (a.kind !== b.kind || parsedArgsRaw(a) !== parsedArgsRaw(b)) return false;
	if (isError(a) !== isError(b)) return false;
	const ra = a as ToolResultBlock;
	const rb = b as ToolResultBlock;
	if (ra.error !== rb.error || ra.meta !== rb.meta) return false;
	if (ra.content === rb.content) return true;
	if (!Array.isArray(ra.content) || !Array.isArray(rb.content) || ra.content.length !== rb.content.length) return false;
	for (let i = 0; i < ra.content.length; i++) {
		if (ra.content[i] !== rb.content[i]) return false;
	}
	return true;
}

function sameToolViewProps(prev: AgyToolViewProps | undefined, next: AgyToolViewProps | undefined): boolean {
	if (prev === next) return true;
	if (!prev || !next) return false;
	return (
		prev.callId === next.callId &&
		prev.cwd === next.cwd &&
		prev.home === next.home &&
		prev.t === next.t &&
		prev.openFile === next.openFile &&
		prev.inspect === next.inspect &&
		sameToolBlock(prev.block, next.block)
	);
}

function memoizeToolView<P>(Component: (props: P) => unknown): (props: P) => unknown {
	try {
		const R = react();
		if (typeof R.memo === 'function') {
			return R.memo(Component, sameToolViewProps as (prev: P, next: P) => boolean);
		}
		return Component;
	} catch {
		return Component;
	}
}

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
	slots: ToolViewSlotsReader & {
		inject(name: string, register: () => () => void): void;
		register(opts: { name: string; key?: string; id: string; order?: number; priority?: number; label?: string | (() => string); locale?: string }, C: (p: unknown) => unknown): () => void;
	};
}): void {
	try {
		ctx.slots?.inject?.('tool.call.toolview', () => {
			const disposers: (() => void)[] = [attachToolViewSlots(ctx.slots)];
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
				memoizeToolView(AgyMirrorToolView as (p: unknown) => unknown),
			);
			// Code Mode wraps the mirror in run_code. This keyed registration REPLACES
			// the host's built-in code row (a keyed slot is a takeover, not an
			// addition), so AgyRunCodeToolView also owns the presentation of ordinary
			// non-mirror programs — hence the locale namespace for its title/copy labels.
			register(
				{ name: 'tool.call.toolview', key: 'run_code', id: 'agy-run-code-view', priority: RUN_CODE_PRIORITY, label: 'Antigravity (code mode)', locale: NS },
				memoizeToolView(AgyRunCodeToolView as (p: unknown) => unknown),
			);
			return () => {
				for (const dispose of disposers.reverse()) dispose();
			};
		});
	} catch (err) {
		console.warn('[dsh-agy-link] agy tool view slot registration failed:', err);
	}
}
