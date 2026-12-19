// Opt-out model visibility semantics:
//   - Every discovered model (including newly released models) is ticked by default;
//   - unticking a model writes to `hiddenModels` rather than freezing a static
//     `selectedModels` allow-list, so new models are automatically ticked;
//   - unticking the last visible model resets to "show all" instead of blanking the picker;
//   - legacy `selectedModels` allow-lists migrate cleanly into `hiddenModels` on click.
import '../helpers/client-render.ts';
import { React, renderToStaticMarkup } from '../helpers/client-render.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelsPanel, planChipClick } from '../../src/client/sections/ModelsPanel.ts';

const createElement = (React as { createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown }).createElement;

/** The label is rendered from `models.label` with `{selected}`/`{total}` filled in. */
function labelOf(html: string): string {
	const m = /models\.label[^<]*/.exec(html)
	return (m?.[0] ?? '').replace(/&quot;/g, '"')
}

const MODELS = [
	{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high'] },
	{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low'] },
	{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: [] },
]

type Chip = { props: { variant: string; title: string; disabled: boolean; style?: { opacity?: number; textDecoration?: string }; onClick: () => void; children?: unknown } }

function render(opts: {
	models?: ReadonlyArray<{ id: string; name: string; efforts: string[] }>
	hidden?: string[]
	selected?: string[]
	loadingAction?: string | null
} = {}) {
	const selectedWrites: Array<ReadonlyArray<string>> = []
	const hiddenWrites: Array<ReadonlyArray<string>> = []
	const el = ModelsPanel({
		t: ((key: string, params?: Record<string, unknown>) => (params ? key + JSON.stringify(params) : key)) as never,
		catalogModels: opts.models ?? MODELS,
		hiddenModelSet: new Set(opts.hidden ?? []),
		selectedModelSet: new Set(opts.selected ?? []),
		loadingAction: opts.loadingAction ?? null,
		setSelectedModels: async (ids) => { selectedWrites.push(ids) },
		setHiddenModels: async (ids) => { hiddenWrites.push(ids) },
	}) as { props: { children: Array<{ props: { children?: Chip[] } }> } }
	const chips = el.props.children[1]!.props.children as Chip[]
	return { el, chips, selectedWrites, hiddenWrites }
}

test('an empty selection ticks every model and explains that nothing is restricted', () => {
	const { el, chips } = render()
	assert.deepEqual(chips.map((c) => c.props.variant), ['segActive', 'segActive', 'segActive'])
	assert.equal(chips[0]!.props.disabled, false)
	const html = renderToStaticMarkup(createElement('div', null, el))
	assert.match(labelOf(html), /"selected":3,"total":3/)
	assert.match(html, /models\.hint/)
})

test('unticking a model writes to hiddenModels (never selectedModels) so newly released models auto-tick', async () => {
	const { chips, selectedWrites, hiddenWrites } = render()
	chips[0]!.props.onClick()
	await new Promise((r) => setImmediate(r))
	assert.deepEqual(hiddenWrites, [['gemini-4-neon']], 'unticking records only the hidden model')
	assert.deepEqual(selectedWrites, [], 'never freezes a static selectedModels allow-list')

	// When a brand-new model (e.g. gemini-helium) arrives later, it is auto-ticked!
	const withNewModel = render({
		models: [...MODELS, { id: 'gemini-helium', name: 'Gemini Helium', efforts: ['low', 'medium', 'high', 'xhigh'] }],
		hidden: ['gemini-4-neon'],
	})
	assert.deepEqual(
		withNewModel.chips.map((c) => c.props.variant),
		['seg', 'segActive', 'segActive', 'segActive'],
		'newly added gemini-helium is ticked by default while previously hidden model stays hidden',
	)
})

test('clicking a hidden model restores it, and unticking the last visible model resets to show all', async () => {
	const { chips, hiddenWrites } = render({ hidden: ['gemini-4-neon', 'gemini-3.8-flash'] })
	assert.deepEqual(chips.map((c) => c.props.variant), ['seg', 'seg', 'segActive'])
	assert.equal(chips[0]!.props.style?.opacity, 0.45)
	assert.equal(chips[0]!.props.style?.textDecoration, 'line-through')

	chips[0]!.props.onClick()
	await new Promise((r) => setImmediate(r))
	assert.deepEqual(hiddenWrites.at(-1), ['gemini-3.8-flash'], 'clicking a hidden chip removes it from hiddenModels')

	chips[2]!.props.onClick()
	await new Promise((r) => setImmediate(r))
	assert.deepEqual(hiddenWrites.at(-1), [], 'unticking the last visible model resets to show-all instead of blanking')
})

test('legacy selectedModels allow-list migrates cleanly to hiddenModels on click', async () => {
	const { el, chips, selectedWrites, hiddenWrites } = render({ selected: ['gemini-4-neon'] })
	assert.deepEqual(chips.map((c) => c.props.variant), ['segActive', 'seg', 'seg'])
	assert.match(labelOf(renderToStaticMarkup(createElement('div', null, el))), /"selected":1,"total":3/)

	chips[1]!.props.onClick()
	await new Promise((r) => setImmediate(r))
	assert.deepEqual(hiddenWrites.at(-1), ['claude-opus-5-5'], 'unticked sibling stays hidden in hiddenModels')
	assert.deepEqual(selectedWrites.at(-1), [], 'legacy selectedModels allow-list is cleared so future models auto-tick')

	chips[0]!.props.onClick()
	await new Promise((r) => setImmediate(r))
	assert.deepEqual(hiddenWrites.at(-1), [], 'unticking the only visible model resets to show all')
	assert.deepEqual(selectedWrites.at(-1), [], 'clears legacy selectedModels')
})

test('hiddenModels wins over legacy selectedModels and the tooltip says why', () => {
	const { chips } = render({ hidden: ['gemini-4-neon'], selected: ['gemini-4-neon'] })
	assert.equal(chips[0]!.props.variant, 'seg', 'a denied model is never shown as ticked')
	assert.match(chips[0]!.props.title, /models\.deniedHint/)
	assert.match(chips[0]!.props.title, /gemini-4-neon · Low \/ High/)
	assert.doesNotMatch(chips[1]!.props.title, /models\.deniedHint/)
})

test('an in-flight write disables every chip', () => {
	const { chips } = render({ loadingAction: 'config:selectedModels' })
	assert.equal(chips.every((c) => c.props.disabled), true)
	assert.equal(render({ loadingAction: 'config:hiddenModels' }).chips.every((c) => c.props.disabled), true)
	assert.equal(render().chips[0]!.props.disabled, false, 'an unrelated action does not lock the panel')
})

test('an empty catalog renders the empty-state hint instead of chips', () => {
	const el = ModelsPanel({
		t: ((key: string, params?: Record<string, unknown>) => (params ? key + JSON.stringify(params) : key)) as never,
		catalogModels: [],
		hiddenModelSet: new Set(),
		selectedModelSet: new Set(),
		loadingAction: null,
		setSelectedModels: async () => {},
		setHiddenModels: async () => {},
	}) as { props: { children: Array<{ props: { children?: unknown } }> } }
	const html = renderToStaticMarkup(createElement('div', null, el))
	assert.match(html, /models\.empty/)
	assert.match(labelOf(html), /"selected":0,"total":0/)
	assert.equal(html.includes('models.deniedHint'), false)
})

test('clicking a chip denied by hiddenModels removes effort variants and migrates legacy selectedModels', async () => {
	const hidden = ['claude-opus-5-5', 'claude-opus-5-5-high', 'gemini-3.5-flash']
	const { chips, hiddenWrites, selectedWrites } = render({ hidden, selected: ['gemini-4-neon'] })
	chips[2]!.props.onClick()
	await new Promise((r) => setImmediate(r))
	assert.deepEqual(
		hiddenWrites,
		[['gemini-3.5-flash', 'gemini-3.8-flash']],
		'removes the clicked model + effort variants, preserves previously unticked sibling',
	)
	assert.deepEqual(selectedWrites, [[]], 'clears legacy allow-list')
})

test('planChipClick drops effort variants and clears legacy selectedModels when un-hiding a denied model', () => {
	assert.deepEqual(
		planChipClick({ id: 'claude-opus-5-5', catalogIds: MODELS.map((m) => m.id), hidden: ['claude-opus-5-5'], selected: ['claude-opus-5-5'] }),
		{ hidden: ['gemini-4-neon', 'gemini-3.8-flash'], selected: [] },
	)
})
