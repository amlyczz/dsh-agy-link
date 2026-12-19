// Model selection panel: one chip per model, ticked = that model appears in
// DSH's model picker.
//
// Semantics that matter (opt-out by default):
//   - Every discovered model — including newly released models — is ticked and
//     visible by default. Unticking a chip records it in `hiddenModels` rather
//     than freezing a static `selectedModels` allow-list, so future models are
//     never silently hidden.
//   - Unticking the last visible model resets to "show all" instead of blanking
//     the picker.
//   - Legacy `selectedModels` allow-lists from older builds are transparently
//     migrated into `hiddenModels` (with `selectedModels: []`) on the next chip
//     click, preserving what was unticked while unblocking future models.
//   - The list is the full selectable universe (never pre-filtered), otherwise
//     an unticked model could never be ticked again.

import { h } from '../react.ts';
import { S } from '../styles.ts';
import { Button } from '../ui/Button.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { effortLabel } from '../../common/reasoning.ts';
import { modelMatches } from '../../common/pool-types.ts';
import type { CatalogModelView } from '../status.ts';

export interface ModelsPanelProps {
	t: Translator;
	catalogModels: ReadonlyArray<CatalogModelView>;
	hiddenModelSet: Set<string>;
	/** Empty set = no allow-list, i.e. everything is shown. */
	selectedModelSet: Set<string>;
	loadingAction: string | null;
	setSelectedModels: (ids: ReadonlyArray<string>) => Promise<void>;
	/** Rewrite the legacy `hiddenModels` deny-list (used to un-deny a chip). */
	setHiddenModels?: (ids: ReadonlyArray<string>) => Promise<void>;
}

/** What one chip click writes: a new allow-list, a new deny-list, or both. */
export interface ChipClickPlan {
	selected?: string[];
	hidden?: string[];
}

/**
 * Pure click planner for one model chip (opt-out via `hiddenModels`).
 *
 * Unticking writes to `hiddenModels` so newly discovered models always show by
 * default. If a legacy `selectedModels` allow-list is active, any click
 * migrates its excluded catalog entries into `hiddenModels` and clears
 * `selectedModels: []`. Unticking the last visible chip resets to show-all.
 */
export function planChipClick(params: {
	id: string;
	catalogIds: ReadonlyArray<string>;
	hidden: ReadonlyArray<string>;
	selected: ReadonlyArray<string>;
}): ChipClickPlan {
	const { id, catalogIds, hidden, selected } = params;
	const unrestricted = selected.length === 0;
	const isHidden = (x: string): boolean => hidden.some((h) => modelMatches(h, x));
	const isSelected = (x: string): boolean => unrestricted || selected.some((want) => modelMatches(want, x));
	const isVisible = (x: string): boolean => !isHidden(x) && isSelected(x);

	const migrateHidden = (extraHide?: string): string[] => {
		const out = new Set(hidden);
		for (const cid of catalogIds) {
			if (cid !== id && !isVisible(cid)) out.add(cid);
		}
		if (extraHide) out.add(extraHide);
		return Array.from(out);
	};

	if (!isVisible(id)) {
		const cleanedHidden = hidden.filter((h) => !modelMatches(h, id));
		if (unrestricted) return { hidden: cleanedHidden };
		const nextHidden = new Set(cleanedHidden);
		for (const cid of catalogIds) {
			if (cid !== id && !isSelected(cid)) nextHidden.add(cid);
		}
		return { hidden: Array.from(nextHidden), selected: [] };
	}

	const remainingVisible = catalogIds.filter((cid) => cid !== id && isVisible(cid));
	if (remainingVisible.length === 0) {
		return unrestricted ? { hidden: [] } : { hidden: [], selected: [] };
	}
	if (unrestricted) {
		return { hidden: [...hidden.filter((h) => !modelMatches(h, id)), id] };
	}
	return { hidden: migrateHidden(id), selected: [] };
}

export function ModelsPanel({ t, catalogModels, hiddenModelSet, selectedModelSet, loadingAction, setSelectedModels, setHiddenModels }: ModelsPanelProps): unknown {
	const unrestricted = selectedModelSet.size === 0;
	const hidden = Array.from(hiddenModelSet);
	const selected = Array.from(selectedModelSet);
	const isHidden = (id: string): boolean => hidden.some((h) => modelMatches(h, id));
	const isTicked = (id: string): boolean => unrestricted || selected.some((want) => modelMatches(want, id));
	const isVisible = (id: string): boolean => !isHidden(id) && isTicked(id);
	const visibleCount = catalogModels.filter((m) => isVisible(m.id)).length;
	const busy = loadingAction === 'config:selectedModels' || loadingAction === 'config:hiddenModels';

	const onChipClick = (id: string): void => {
		const plan = planChipClick({
			id,
			catalogIds: catalogModels.map((m) => m.id),
			hidden,
			selected,
		});
		void (async () => {
			if (plan.hidden !== undefined && setHiddenModels !== undefined) await setHiddenModels(plan.hidden);
			if (plan.selected !== undefined) await setSelectedModels(plan.selected);
		})();
	};

	return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
		h('span', { style: { color: 'var(--agy-text-primary)', fontWeight: 600, fontSize: '12.5px' } },
			t('models.label', { selected: visibleCount, total: catalogModels.length })),
		catalogModels.length === 0
			? h('span', { style: S.muted }, t('models.empty'))
			: h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
				catalogModels.map((m) => {
					const deniedConflict = !unrestricted && isHidden(m.id) && isTicked(m.id);
					const ticked = isVisible(m.id);
					// One chip per MODEL. Its effort levels are folded into the
					// model (agy lists them as separate slugs); the tooltip names
					// them so a single chip never looks like a missing entry.
					const efforts = (m.efforts ?? []).map((id) => effortLabel(id));
					const title = (efforts.length > 0 ? m.id + ' · ' + efforts.join(' / ') : m.id)
						+ (deniedConflict ? '\n' + t('models.deniedHint') : '');
					return h(Button, {
						key: m.id,
						variant: ticked ? 'segActive' : 'seg',
						title,
						disabled: busy,
						style: ticked ? undefined : { opacity: 0.45, textDecoration: 'line-through' },
						onClick: () => onChipClick(m.id),
					}, m.name);
				}),
			),
		h('span', { style: S.muted }, t('models.hint')),
	);
}
