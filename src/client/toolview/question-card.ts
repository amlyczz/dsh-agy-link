// Interactive ask_question card body.

import { insertTextIntoChatComposer } from '../decisions.ts';
import { cls } from './format.ts';
import { hx, react } from './runtime.ts';
import type { MirrorCardModel } from './types.ts';
import { translateOr } from '../i18n-bridge.ts';

function initialSelectionsFromOutput(
	questions: ReadonlyArray<{ options?: string[] } | undefined>,
	output: string | undefined,
): Record<number, Set<string>> {
	const raw = (output ?? '').trim();
	if (raw === '') return {};
	const seeded: Record<number, Set<string>> = {};
	try {
		const parsed = JSON.parse(raw) as { answers?: Array<{ selected?: unknown }> };
		if (Array.isArray(parsed?.answers)) {
			parsed.answers.forEach((ans, idx) => {
				if (!Array.isArray(ans?.selected)) return;
				const opts = questions[idx]?.options ?? [];
				const matches = ans.selected.filter((v): v is string => typeof v === 'string' && opts.includes(v));
				if (matches.length > 0) seeded[idx] = new Set(matches);
			});
			return seeded;
		}
	} catch {
		/* not JSON — fall through to `A1: ...` parser */
	}
	for (const line of raw.split(/\r?\n/)) {
		const m = /^A(\d+):\s*(.+)$/.exec(line.trim());
		if (!m || !m[1] || !m[2]) continue;
		const qIdx = Number(m[1]) - 1;
		const ansText = m[2].trim();
		if (!Number.isInteger(qIdx) || qIdx < 0 || ansText === '' || ansText === '(skipped by user)') continue;
		const opts = questions[qIdx]?.options ?? [];
		const matched = opts.filter((opt) => ansText === opt || ansText.split(/\s*[;,]\s*/).includes(opt));
		if (matched.length > 0) seeded[qIdx] = new Set(matched);
	}
	return seeded;
}

const questionSelectionCache = new Map<string, Record<number, Set<string>>>();

function cloneSelectionMap(src?: Record<number, Set<string>>): Record<number, Set<string>> {
	const out: Record<number, Set<string>> = {};
	if (!src) return out;
	for (const [k, v] of Object.entries(src)) {
		out[Number(k)] = new Set(v);
	}
	return out;
}

export function QuestionCardBody({ model, cardKey }: { model: MirrorCardModel; cardKey?: string }): unknown {
	const h = hx;
	const questions = model.questions ?? [];
	const cacheKey = cardKey || `q:${model.title ?? ''}:${questions.map((q) => q?.question ?? '').join('|')}`;
	const cached = questionSelectionCache.get(cacheKey);
	const initialSelection =
		cached && Object.values(cached).some((s) => s.size > 0)
			? cloneSelectionMap(cached)
			: initialSelectionsFromOutput(questions, model.output);
	const [selectedMap, setSelectedMap] = react().useState<Record<number, Set<string>>>(initialSelection);
	const [inserted, setInserted] = react().useState(false);
	const [submitted, setSubmitted] = react().useState(false);

	const toggleOption = (qIdx: number, opt: string, isMulti?: boolean) => {
		setSelectedMap((prev) => {
			const next = cloneSelectionMap(prev);
			const current = new Set(next[qIdx] ?? []);
			if (isMulti) {
				if (current.has(opt)) current.delete(opt);
				else current.add(opt);
			} else {
				current.clear();
				current.add(opt);
			}
			next[qIdx] = current;
			questionSelectionCache.set(cacheKey, cloneSelectionMap(next));
			return next;
		});
	};

	const buildAnswerPayload = (): string => {
		const parts: string[] = [];
		for (let i = 0; i < questions.length; i++) {
			const sel = Array.from(selectedMap[i] ?? []);
			if (sel.length > 0) {
				parts.push(questions.length > 1 ? `${i + 1}. ${sel.join('; ')}` : sel.join('; '));
			}
		}
		return parts.join('\n');
	};

	const onInsert = (autoSubmit: boolean) => {
		const payload = buildAnswerPayload();
		if (!payload) return;
		const ok = insertTextIntoChatComposer(payload, { replace: autoSubmit, autoSubmit });
		if (!ok) return;
		if (autoSubmit) {
			setSubmitted(true);
			setTimeout(() => setSubmitted(false), 1800);
		} else {
			setInserted(true);
			setTimeout(() => setInserted(false), 1500);
		}
	};

	const qNodes: unknown[] = [];
	for (let i = 0; i < questions.length; i++) {
		const q = questions[i];
		if (!q) continue;
		const options = q.options ?? [];
		const isMulti = q.is_multi_select === true;
		const sel = selectedMap[i] ?? new Set();

		const optNodes = options.map((opt, oIdx) => {
			const isChecked = sel.has(opt);
			return h('button', {
				key: 'opt-' + oIdx,
				type: 'button',
				className: cls('agy-tv-q-opt', isChecked && 'selected'),
				onClick: (e: { preventDefault?: () => void; stopPropagation: () => void }) => {
					e.preventDefault?.();
					e.stopPropagation();
					toggleOption(i, opt, isMulti);
				},
			},
				h('span', { className: cls('agy-tv-q-check', isMulti ? 'checkbox' : 'radio', isChecked && 'checked') }),
				h('span', { className: 'agy-tv-q-opt-text' }, opt)
			);
		});

		qNodes.push(h('div', { key: 'q-' + i, className: 'agy-tv-q-item' },
			h('div', { className: 'agy-tv-q-prompt' }, q.question || 'Please select:'),
			h('div', { className: 'agy-tv-q-opts' }, ...optNodes)
		));
	}

	const hasSelection = Object.values(selectedMap).some((s) => s.size > 0);

	return h('div', {
		className: 'agy-tv-question-wrap',
		onClick: (e: { stopPropagation: () => void }) => e.stopPropagation(),
	},
		...qNodes,
		h('div', { className: 'agy-tv-q-footer' },
			h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
				h('button', {
					type: 'button',
					className: cls('agy-tv-q-submit-btn', 'agy-tv-q-action-btn', hasSelection && 'active'),
					disabled: !hasSelection,
					onClick: (e: { preventDefault?: () => void; stopPropagation: () => void }) => {
						e.preventDefault?.();
						e.stopPropagation();
						onInsert(true);
					},
				},
					submitted
						? translateOr('question.submitted', '✓ Submitted')
						: translateOr('question.submit', '✓ Submit answer')
				),
				h('button', {
					type: 'button',
					className: cls('agy-tv-q-insert-btn', hasSelection && 'active'),
					disabled: !hasSelection,
					onClick: (e: { preventDefault?: () => void; stopPropagation: () => void }) => {
						e.preventDefault?.();
						e.stopPropagation();
						onInsert(false);
					},
				},
					inserted
						? translateOr('question.inserted', '✓ Inserted into the chat')
						: translateOr('question.insert', '💬 Insert into the chat')
				),
			),
			model.output ? h('div', { className: 'agy-tv-q-answered' }, translateOr('question.recorded', 'Recorded: {value}', { value: String(model.output) })) : null
		)
	);
}
