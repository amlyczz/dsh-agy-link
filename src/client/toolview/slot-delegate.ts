// Delegate reverse-bridged DSH plugin tools to their own `tool.call.toolview`
// slot component (e.g. `dshm_search` / `dshm_list` clickable plugin cards) so
// plugin-owned rich cards render natively when invoked through `dsh-agy-link`.

import { mirrorInfo } from './args.ts';
import { hx, react } from './runtime.ts';
import type { AgyToolViewProps, MirrorCardModel, ToolBlock, ToolResultBlock } from './types.ts';

export interface ToolViewSlotEntry {
	component?: unknown;
	options?: {
		key?: string;
		id?: string;
		priority?: number;
	};
}

export interface ToolViewSlotsReader {
	entries?(key: string): readonly ToolViewSlotEntry[];
	entriesOfSlot?(key: string): readonly ToolViewSlotEntry[];
}

let activeSlots: ToolViewSlotsReader | null = null;

/** Bind the host's client `slots` service so mirror cards can look up plugin toolviews. */
export function attachToolViewSlots(slots: ToolViewSlotsReader | null | undefined): () => void {
	const next = slots ?? null;
	activeSlots = next;
	return () => {
		if (activeSlots === next) activeSlots = null;
	};
}

/** Test-only hook to install or clear a mock `slots` reader without full registration. */
export function setToolViewSlotsForTest(slots: ToolViewSlotsReader | null): void {
	activeSlots = slots;
}

/** True when `server` is this plugin's reverse MCP bridge (`dsh-tools-<port>[-<hash>]`). */
export function isBridgeServer(server: string | undefined): boolean {
	return server !== undefined && /^dsh(?:-tools)?(?:-\d+(?:-[a-f0-9]+)?)?$/.test(server);
}

/**
 * Look up the active `tool.call.toolview` component registered for `toolName`.
 * Keyed slots resolve to the lowest numeric `priority` (default 0).
 * Never delegates back to `agy_tool` or `run_code` to prevent recursion.
 */
export function findDelegatedToolView(
	toolName: string,
): ((props: Record<string, unknown>) => unknown) | null {
	if (toolName === '' || toolName === 'agy_tool' || toolName === 'run_code') return null;
	if (activeSlots === null) return null;
	const raw = activeSlots.entries?.('tool.call.toolview')
		?? activeSlots.entriesOfSlot?.('tool.call.toolview');
	if (!Array.isArray(raw) || raw.length === 0) return null;
	let best: ((props: Record<string, unknown>) => unknown) | null = null;
	let bestPriority = Number.POSITIVE_INFINITY;
	for (const entry of raw) {
		if (!entry || entry.options?.key !== toolName) continue;
		if (typeof entry.component !== 'function') continue;
		const priority = typeof entry.options.priority === 'number' ? entry.options.priority : 0;
		if (priority < bestPriority) {
			bestPriority = priority;
			best = entry.component as (props: Record<string, unknown>) => unknown;
		}
	}
	return best;
}

/**
 * Unwrap the `agy_tool` envelope on `props` so a third-party `tool.call.toolview`
 * sees the exact `toolName`, `block.call.{name, argsRaw}`, and `block.meta` it
 * expects from a native DSH tool call.
 */
export function buildDelegatedProps(
	props: AgyToolViewProps,
	info: { tool: string; input: Record<string, unknown> },
): Record<string, unknown> {
	const argsRaw = JSON.stringify(info.input ?? {});
	const block = props.block;
	let unwrappedBlock: ToolBlock;
	if (block !== null && typeof block === 'object' && 'call' in block) {
		const settled = block as ToolResultBlock;
		unwrappedBlock = {
			...settled,
			call: {
				...(settled.call ?? {}),
				name: info.tool,
				argsRaw,
			},
		};
	} else {
		unwrappedBlock = {
			...(block as Record<string, unknown>),
			name: info.tool,
			argsRaw,
		} as ToolBlock;
	}
	const meta = (block as ToolResultBlock | undefined)?.meta;
	return {
		...(props as unknown as Record<string, unknown>),
		toolName: info.tool,
		block: unwrappedBlock,
		...(meta !== undefined && meta !== null ? { meta } : {}),
	};
}

type ErrorBoundaryCtor = new (props: { children?: unknown }) => unknown;
let cachedBoundaryCtor: ErrorBoundaryCtor | null = null;
let cachedReactBase: unknown = null;

function getErrorBoundary(): ErrorBoundaryCtor | null {
	try {
		const Base = react().Component as (new (props: Record<string, unknown>) => {
			props: { children?: unknown };
			state: { failed: boolean };
		}) | undefined;
		if (typeof Base !== 'function') return null;
		if (cachedBoundaryCtor !== null && cachedReactBase === Base) return cachedBoundaryCtor;
		class DelegatedBoundary extends Base {
			override state = { failed: false };
			static getDerivedStateFromError(): { failed: boolean } {
				return { failed: true };
			}
			componentDidCatch(err: unknown): void {
				console.warn('[dsh-agy-link] delegated toolview render failed:', err);
			}
			render(): unknown {
				return this.state.failed ? null : this.props.children ?? null;
			}
		}
		cachedReactBase = Base;
		cachedBoundaryCtor = DelegatedBoundary as unknown as ErrorBoundaryCtor;
		return cachedBoundaryCtor;
	} catch {
		return null;
	}
}

export function DelegatedToolView({
	Component,
	delegatedProps,
}: {
	Component: (props: Record<string, unknown>) => unknown;
	delegatedProps: Record<string, unknown>;
}): unknown {
	const h = hx;
	const inner = h(Component, delegatedProps);
	const Boundary = getErrorBoundary();
	const body = Boundary !== null ? h(Boundary, null, inner) : inner;
	return h('div', {
		className: 'agy-tv-delegated',
		style: { padding: '6px 0 4px' },
	}, body);
}

/**
 * Resolve and wrap a third-party DSH plugin's `tool.call.toolview` card when
 * this mirrored step is a settled, non-error reverse-bridged DSH tool whose
 * built-in mirror card fell back to `generic`.
 */
export function delegatedCardNode(
	props: AgyToolViewProps,
	model: MirrorCardModel,
	settle: boolean,
	err: boolean,
): unknown {
	if (!settle || err || model.kind !== 'generic') return null;
	const info = mirrorInfo(props.block);
	if (info === null || !isBridgeServer(info.server)) return null;
	const Component = findDelegatedToolView(info.tool);
	if (Component === null) return null;
	return hx(DelegatedToolView, {
		key: 'delegated',
		Component,
		delegatedProps: buildDelegatedProps(props, info),
	});
}
