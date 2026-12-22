// Interactive ask_question card body.

import {
	hasComposerDraft,
	insertTextIntoChatComposer,
	isComposerSubmitInFlight,
} from '../decisions-composer.ts';
import { cls } from './format.ts';
import { hx, react } from './runtime.ts';
import type { MirrorCardModel } from './types.ts';
import { translateOr } from '../i18n-bridge.ts';

function parseQuestionOutputJson(raw: string): { answers?: unknown; pending?: unknown } | null {
	if (!raw.startsWith('{')) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === 'object' ? (parsed as { answers?: unknown; pending?: unknown }) : null;
	} catch {
		return null;
	}
}

function initialSelectionsFromOutput(
	questions: ReadonlyArray<{ options?: string[] } | undefined>,
	output: string | undefined,
): Record<number, Set<string>> {
	const raw = (output ?? '').trim();
	if (raw === '') return {};
	const seeded: Record<number, Set<string>> = {};
	const parsed = parseQuestionOutputJson(raw);
	if (Array.isArray(parsed?.answers)) {
		(parsed.answers as Array<{ selected?: unknown }>).forEach((ans, idx) => {
			if (!Array.isArray(ans?.selected)) return;
			const opts = questions[idx]?.options ?? [];
			const matches = ans.selected.filter((v): v is string => typeof v === 'string' && opts.includes(v));
			if (matches.length > 0) seeded[idx] = new Set(matches);
		});
		return seeded;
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

const MAX_SELECTION_CACHE_ENTRIES = 32;
const questionSelectionCache = new Map<string, Record<number, Set<string>>>();

function cloneSelectionMap(src?: Record<number, Set<string>>): Record<number, Set<string>> {
	const out: Record<number, Set<string>> = {};
	if (!src) return out;
	for (const [k, v] of Object.entries(src)) {
		out[Number(k)] = new Set(v);
	}
	return out;
}

function hasAnySelection(map?: Record<number, Set<string>>): boolean {
	if (!map) return false;
	return Object.values(map).some((s) => s.size > 0);
}

function pruneSelectionsForQuestions(
	src: Record<number, Set<string>> | undefined,
	questions: ReadonlyArray<{ options?: string[]; is_multi_select?: boolean } | undefined>,
): Record<number, Set<string>> {
	const out: Record<number, Set<string>> = {};
	if (!src) return out;
	for (let i = 0; i < questions.length; i++) {
		const q = questions[i];
		const rawSel = src[i];
		if (!q || !rawSel || rawSel.size === 0) continue;
		const validOpts = new Set(q.options ?? []);
		const kept: string[] = [];
		for (const item of rawSel) {
			if (validOpts.has(item)) {
				kept.push(item);
				if (q.is_multi_select !== true) break;
			}
		}
		if (kept.length > 0) out[i] = new Set(kept);
	}
	return out;
}

function selectionMapsEqual(a: Record<number, Set<string>>, b: Record<number, Set<string>>): boolean {
	const aKeys = Object.keys(a).filter((k) => (a[Number(k)]?.size ?? 0) > 0);
	const bKeys = Object.keys(b).filter((k) => (b[Number(k)]?.size ?? 0) > 0);
	if (aKeys.length !== bKeys.length) return false;
	for (const k of aKeys) {
		const sa = a[Number(k)];
		const sb = b[Number(k)];
		if (!sa || !sb || sa.size !== sb.size) return false;
		for (const v of sa) if (!sb.has(v)) return false;
	}
	return true;
}

function buildQuestionsSignature(
	questions: ReadonlyArray<{ question?: string; options?: string[]; is_multi_select?: boolean } | undefined>,
): string {
	return questions
		.map((q) => `${q?.question ?? ''}\u001e${q?.is_multi_select === true ? '1' : '0'}\u001e${(q?.options ?? []).join('\u001f')}`)
		.join('\u001d');
}

function getCachedSelection(key: string): Record<number, Set<string>> | undefined {
	const existing = questionSelectionCache.get(key);
	if (!existing) return undefined;
	// Refresh recency for bounded LRU eviction.
	questionSelectionCache.delete(key);
	questionSelectionCache.set(key, existing);
	return existing;
}

function setCachedSelection(key: string, value: Record<number, Set<string>>): void {
	if (questionSelectionCache.has(key)) {
		questionSelectionCache.delete(key);
	}
	questionSelectionCache.set(key, cloneSelectionMap(value));
	while (questionSelectionCache.size > MAX_SELECTION_CACHE_ENTRIES) {
		const oldestKey = questionSelectionCache.keys().next().value;
		if (oldestKey === undefined) break;
		questionSelectionCache.delete(oldestKey);
	}
}

/** Test & lifecycle helper: clear cached question-card selections. */
export function clearQuestionSelectionCache(): void {
	questionSelectionCache.clear();
}

/** Test seam: current number of cached question-card entries. */
export function questionSelectionCacheSizeForTest(): number {
	return questionSelectionCache.size;
}

function buildFallbackCacheKey(model: MirrorCardModel): string {
	const questions = model.questions ?? [];
	const parts = questions.map((q) => {
		const qText = q?.question ?? '';
		const opts = (q?.options ?? []).join('\u001f');
		const multi = q?.is_multi_select === true ? '1' : '0';
		return `${qText}\u001e${multi}\u001e${opts}`;
	});
	return `q:${model.title ?? ''}:${parts.join('\u001d')}`;
}

function readInitialQuestionSelection(
	questions: ReadonlyArray<{ options?: string[]; is_multi_select?: boolean } | undefined>,
	output: string | undefined,
	cacheKey: string,
): Record<number, Set<string>> {
	const authoritative = initialSelectionsFromOutput(questions, output);
	if (hasAnySelection(authoritative)) return authoritative;
	if ((output ?? '').trim() !== '') return {};
	const cached = getCachedSelection(cacheKey);
	if (!cached || !hasAnySelection(cached)) return {};
	const pruned = pruneSelectionsForQuestions(cached, questions);
	if (!selectionMapsEqual(cached, pruned)) {
		if (hasAnySelection(pruned)) setCachedSelection(cacheKey, pruned);
		else questionSelectionCache.delete(cacheKey);
	}
	return pruned;
}

function buildQuestionAnswerPayload(
	questions: ReadonlyArray<{ options?: string[] } | undefined>,
	liveSelectedMap: Record<number, Set<string>>,
): string {
	const parts: string[] = [];
	for (let i = 0; i < questions.length; i++) {
		const sel = Array.from(liveSelectedMap[i] ?? []);
		if (sel.length > 0) {
			parts.push(questions.length > 1 ? `${i + 1}. ${sel.join('; ')}` : sel.join('; '));
		}
	}
	return parts.join('\n');
}

function renderQuestionItem(
	q: { question?: string; options?: string[]; is_multi_select?: boolean },
	qIdx: number,
	sel: Set<string>,
	onToggle: (qIdx: number, opt: string, isMulti: boolean) => void,
): unknown {
	const h = hx;
	const options = q.options ?? [];
	const isMulti = q.is_multi_select === true;
	const optNodes = options.map((opt, oIdx) => {
		const isChecked = sel.has(opt);
		return h('button', {
			key: 'opt-' + oIdx,
			type: 'button',
			role: isMulti ? 'checkbox' : 'radio',
			'aria-checked': isChecked ? 'true' : 'false',
			className: cls('agy-tv-q-opt', isChecked && 'selected'),
			onClick: (e: { preventDefault?: () => void; stopPropagation: () => void }) => {
				e.preventDefault?.();
				e.stopPropagation();
				onToggle(qIdx, opt, isMulti);
			},
		},
			h('span', { className: cls('agy-tv-q-check', isMulti ? 'checkbox' : 'radio', isChecked && 'checked') }),
			h('span', { className: 'agy-tv-q-opt-text' }, opt),
		);
	});
	const promptLabel = q.question || 'Please select:';
	return h('div', { key: 'q-' + qIdx, className: 'agy-tv-q-item' },
		h('div', { className: 'agy-tv-q-prompt' }, promptLabel),
		h('div', {
			className: 'agy-tv-q-opts',
			role: isMulti ? 'group' : 'radiogroup',
			'aria-label': promptLabel,
		}, ...optNodes),
	);
}

function isSettledQuestionOutput(output: string | undefined): boolean {
	const raw = (output ?? '').trim();
	if (raw === '') return false;
	const parsed = parseQuestionOutputJson(raw);
	if (parsed?.pending === true) return false;
	if (Array.isArray(parsed?.answers)) return true;
	return raw.split(/\r?\n/).some((line) => /^A\d+:\s*.+$/.test(line.trim()));
}

function renderQuestionFooter(opts: {
	hasSelection: boolean;
	submitting: boolean;
	submitted: boolean;
	inserted: boolean;
	output: string | undefined;
	onInsert: (autoSubmit: boolean) => void;
}): unknown {
	const h = hx;
	const { hasSelection, submitting, submitted, inserted, output, onInsert } = opts;
	const answered = isSettledQuestionOutput(output);
	const liveAnnouncement = submitted
		? translateOr('question.submitted', '✓ Submitted')
		: inserted
			? translateOr('question.inserted', '✓ Inserted into the chat')
			: (output ?? '').trim() !== ''
				? translateOr('question.recorded', 'Recorded: {value}', { value: String(output) })
				: '';
	return h('div', { className: 'agy-tv-q-footer' },
		answered
			? null
			: h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
				h('button', {
					type: 'button',
					className: cls('agy-tv-q-submit-btn', 'agy-tv-q-action-btn', hasSelection && 'active'),
					disabled: !hasSelection || submitting,
					onClick: (e: { preventDefault?: () => void; stopPropagation: () => void }) => {
						e.preventDefault?.();
						e.stopPropagation();
						onInsert(true);
					},
				},
					submitted
						? translateOr('question.submitted', '✓ Submitted')
						: translateOr('question.submit', '✓ Submit answer'),
				),
				h('button', {
					type: 'button',
					className: cls('agy-tv-q-insert-btn', hasSelection && 'active'),
					disabled: !hasSelection || submitting,
					onClick: (e: { preventDefault?: () => void; stopPropagation: () => void }) => {
						e.preventDefault?.();
						e.stopPropagation();
						onInsert(false);
					},
				},
					inserted
						? translateOr('question.inserted', '✓ Inserted into the chat')
						: translateOr('question.insert', '💬 Insert into the chat'),
				),
			),
		liveAnnouncement
			? h('div', { className: 'agy-tv-q-answered', role: 'status', 'aria-live': 'polite' }, liveAnnouncement)
			: null,
	);
}

function submitQuestionAnswer(opts: {
	payload: string;
	autoSubmit: boolean;
	life: { mounted: boolean; submitting: boolean; timers: Set<ReturnType<typeof setTimeout>> };
	setInserted: (v: boolean) => void;
	setSubmitted: (v: boolean) => void;
	setSubmitting: (v: boolean) => void;
}): void {
	const { payload, autoSubmit, life, setInserted, setSubmitted, setSubmitting } = opts;
	if (!payload) return;
	const scheduleReset = (setter: (v: boolean) => void, delayMs: number): void => {
		const t = setTimeout(() => {
			life.timers.delete(t);
			if (life.mounted) setter(false);
		}, delayMs);
		life.timers.add(t);
	};
	if (!autoSubmit || hasComposerDraft()) {
		if (insertTextIntoChatComposer(payload, { replace: false, autoSubmit: false })) {
			setInserted(true);
			scheduleReset(setInserted, 1500);
		}
		return;
	}
	if (life.submitting || isComposerSubmitInFlight()) return;
	life.submitting = true;
	setSubmitting(true);
	const scheduled = insertTextIntoChatComposer(payload, {
		replace: true,
		autoSubmit: true,
		onSubmitResult: (sent) => {
			life.submitting = false;
			if (!life.mounted) return;
			setSubmitting(false);
			if (sent) {
				setSubmitted(true);
				scheduleReset(setSubmitted, 1800);
			}
		},
	});
	if (!scheduled) {
		life.submitting = false;
		setSubmitting(false);
	}
}

export function QuestionCardBody({ model, cardKey }: { model: MirrorCardModel; cardKey?: string }): unknown {
	const h = hx;
	const R = react();
	const questions = model.questions ?? [];
	const questionsSig = buildQuestionsSignature(questions);
	const cacheKey = cardKey || buildFallbackCacheKey(model);

	const [selectedMap, setSelectedMap] = R.useState<Record<number, Set<string>>>(
		readInitialQuestionSelection(questions, model.output, cacheKey),
	);
	const [inserted, setInserted] = R.useState(false);
	const [submitted, setSubmitted] = R.useState(false);
	const [submitting, setSubmitting] = R.useState(false);
	const [life] = R.useState<{
		mounted: boolean;
		submitting: boolean;
		timers: Set<ReturnType<typeof setTimeout>>;
	}>({ mounted: true, submitting: false, timers: new Set() });

	R.useEffect?.(() => {
		life.mounted = true;
		return () => {
			life.mounted = false;
			for (const t of life.timers) clearTimeout(t);
			life.timers.clear();
		};
	}, [life]);

	R.useEffect?.(() => {
		if ((model.output ?? '').trim() !== '') {
			questionSelectionCache.delete(cacheKey);
			setSelectedMap(initialSelectionsFromOutput(questions, model.output));
			return;
		}
		setSelectedMap((prev) => {
			const pruned = pruneSelectionsForQuestions(prev, questions);
			if (selectionMapsEqual(prev, pruned)) return prev;
			if (hasAnySelection(pruned)) setCachedSelection(cacheKey, pruned);
			else questionSelectionCache.delete(cacheKey);
			return pruned;
		});
	}, [model.output, cacheKey, questionsSig]);

	const liveSelectedMap = pruneSelectionsForQuestions(selectedMap, questions);
	const toggleOption = (qIdx: number, opt: string, isMulti: boolean) => {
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
			if ((model.output ?? '').trim() === '') setCachedSelection(cacheKey, next);
			return next;
		});
	};

	const onInsert = (autoSubmit: boolean) =>
		submitQuestionAnswer({
			payload: buildQuestionAnswerPayload(questions, liveSelectedMap),
			autoSubmit,
			life,
			setInserted,
			setSubmitted,
			setSubmitting,
		});

	const qNodes = questions.map((q, i) => (q ? renderQuestionItem(q, i, liveSelectedMap[i] ?? new Set(), toggleOption) : null));
	return h('div', {
		className: 'agy-tv-question-wrap',
		onClick: (e: { stopPropagation: () => void }) => e.stopPropagation(),
	},
		...qNodes,
		renderQuestionFooter({
			hasSelection: hasAnySelection(liveSelectedMap),
			submitting,
			submitted,
			inserted,
			output: model.output,
			onInsert,
		}),
	);
}
