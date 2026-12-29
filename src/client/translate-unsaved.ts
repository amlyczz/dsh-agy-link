// Ephemeral preview dialog for translations that succeeded at the model layer
// but failed to persist into the session log (issue #465). Keeps the text
// viewable and copyable without triggering a duplicate model call.
//
// Uses only minimal DOM primitives (createElement, setAttribute, textContent,
// style, addEventListener, appendChild, remove) with zero innerHTML so it runs
// cleanly in both browsers and lightweight test DOM stubs.

import { win } from './translate-context.ts'

export const UNSAVED_MODAL_ID = 'dsh-agy-link-tsl-unsaved'
const MAX_UNSAVED_ENTRIES = 50

export interface UnsavedTranslation {
	text: string
	model: string
	effort: string
}

export interface UnsavedModalLabels {
	badge: string
	notice: string
	copy: string
	copied: string
	close: string
}

const UNSAVED_TRANSLATIONS = new Map<string, UnsavedTranslation>()

export function rememberUnsavedTranslation(key: string, entry: UnsavedTranslation): void {
	UNSAVED_TRANSLATIONS.delete(key)
	UNSAVED_TRANSLATIONS.set(key, entry)
	while (UNSAVED_TRANSLATIONS.size > MAX_UNSAVED_ENTRIES) {
		const oldest = UNSAVED_TRANSLATIONS.keys().next().value
		if (oldest === undefined) break
		UNSAVED_TRANSLATIONS.delete(oldest)
	}
}

export function getUnsavedTranslation(key: string): UnsavedTranslation | undefined {
	return UNSAVED_TRANSLATIONS.get(key)
}

export function clearUnsavedTranslation(key: string): void {
	UNSAVED_TRANSLATIONS.delete(key)
}

type DomNodeLike = {
	id?: string
	textContent?: string
	style: Record<string, string>
	setAttribute?: (k: string, v: string) => void
	addEventListener?: (type: string, listener: (event?: { target?: unknown; key?: string }) => void) => void
	removeEventListener?: (type: string, listener: (event?: { target?: unknown; key?: string }) => void) => void
	appendChild?: (child: unknown) => void
	remove?: () => void
}

type DomDocLike = {
	body?: { appendChild?: (n: unknown) => void } | null
	createElement?: (tag: string) => unknown
	getElementById?: (id: string) => unknown
	addEventListener?: (type: string, listener: (event?: { key?: string }) => void) => void
	removeEventListener?: (type: string, listener: (event?: { key?: string }) => void) => void
}

let activeKeydownCleanup: (() => void) | null = null

export function closeUnsavedTranslationModal(): void {
	if (activeKeydownCleanup !== null) {
		activeKeydownCleanup()
		activeKeydownCleanup = null
	}
	const doc = win.document as unknown as DomDocLike | null | undefined
	if (!doc || typeof doc.getElementById !== 'function') return
	const existing = doc.getElementById(UNSAVED_MODAL_ID) as DomNodeLike | null | undefined
	existing?.remove?.()
}

function makeEl(doc: DomDocLike, tag: string, className: string, text?: string): DomNodeLike {
	const el = doc.createElement!(tag) as DomNodeLike
	el.setAttribute?.('class', className)
	if (text !== undefined) el.textContent = text
	return el
}

export function openUnsavedTranslationModal(entry: UnsavedTranslation, labels: UnsavedModalLabels): void {
	if (typeof document === 'undefined') return
	const doc = win.document as unknown as DomDocLike | null | undefined
	if (!doc || typeof doc.createElement !== 'function' || !doc.body?.appendChild) return
	closeUnsavedTranslationModal()

	const backdrop = makeEl(doc, 'div', 'agy-tsl-unsaved-backdrop')
	backdrop.setAttribute?.('id', UNSAVED_MODAL_ID)
	backdrop.setAttribute?.('role', 'dialog')
	backdrop.setAttribute?.('aria-modal', 'true')
	backdrop.setAttribute?.('aria-label', labels.badge)
	backdrop.style.position = 'fixed'
	backdrop.style.inset = '0'
	backdrop.style.zIndex = '1200'

	const dialog = makeEl(doc, 'div', 'agy-tsl-unsaved-dialog agy-tsl-card')
	const head = makeEl(doc, 'div', 'agy-tsl-head')
	const badge = makeEl(doc, 'span', 'agy-tsl-badge')
	const badgeLabel = makeEl(doc, 'span', 'agy-tsl-label', labels.badge)
	badge.appendChild?.(badgeLabel)
	head.appendChild?.(badge)

	const metaParts: string[] = []
	if (entry.model !== '') metaParts.push(entry.model)
	if (entry.effort !== '') metaParts.push(entry.effort)
	if (metaParts.length > 0) {
		head.appendChild?.(makeEl(doc, 'span', 'agy-tsl-meta', metaParts.join(' · ')))
	}

	const actions = makeEl(doc, 'span', 'agy-tsl-actions')
	const copyBtn = makeEl(doc, 'button', 'agy-tsl-btn', labels.copy)
	copyBtn.setAttribute?.('type', 'button')
	copyBtn.addEventListener?.('click', () => {
		const nav = win.navigator?.clipboard
		if (!nav) return
		void nav.writeText(entry.text).then(() => {
			copyBtn.textContent = labels.copied
			setTimeout(() => {
				copyBtn.textContent = labels.copy
			}, 1_500)
		}, () => undefined)
	})
	const closeBtn = makeEl(doc, 'button', 'agy-tsl-btn', labels.close)
	closeBtn.setAttribute?.('type', 'button')
	closeBtn.addEventListener?.('click', () => closeUnsavedTranslationModal())
	actions.appendChild?.(copyBtn)
	actions.appendChild?.(closeBtn)
	head.appendChild?.(actions)

	const notice = makeEl(doc, 'div', 'agy-tsl-unsaved-notice', labels.notice)
	const body = makeEl(doc, 'div', 'agy-tsl-body agy-tsl-unsaved-body', entry.text)
	body.style.whiteSpace = 'pre-wrap'

	dialog.appendChild?.(head)
	dialog.appendChild?.(notice)
	dialog.appendChild?.(body)
	backdrop.appendChild?.(dialog)
	backdrop.addEventListener?.('click', (event) => {
		if (event?.target === backdrop) closeUnsavedTranslationModal()
	})

	if (typeof doc.addEventListener === 'function' && typeof doc.removeEventListener === 'function') {
		const onKey = (event?: { key?: string }): void => {
			if (event?.key === 'Escape') closeUnsavedTranslationModal()
		}
		doc.addEventListener('keydown', onKey)
		activeKeydownCleanup = () => doc.removeEventListener?.('keydown', onKey)
	}

	doc.body.appendChild(backdrop)
}
