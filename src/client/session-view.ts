// Per-conversation account readout for the header badge.
//
// Deliberately separate from the shared `/status` poll: that snapshot is one
// process-wide payload (and it carries the `google` pointer), while the badge
// must describe THIS conversation's model family. A short local poll keeps the
// badge in step with a model switch without touching the shared ETag cache.
import type { SessionView } from '../common/session-view.ts'
import { base, STATUS_TIMEOUT_MS, timedSignal, win } from './api.ts'
import { useEffect, useState } from './react.ts'
import { isScrollActive, onScrollIdle } from './scroll-guard.ts'

/** Fast enough that switching model/account re-labels the badge quickly while ETag 304 keeps idle polls zero-parse. */
const SESSION_VIEW_POLL_MS = 2500

export function isSessionViewEqual(a: SessionView | null, b: SessionView | null): boolean {
	if (a === b) return true
	if (a === null || b === null) return false
	return (
		a.model === b.model &&
		a.family === b.family &&
		a.accountId === b.accountId &&
		a.alias === b.alias &&
		a.email === b.email &&
		a.defaultAlias === b.defaultAlias &&
		a.systemHome === b.systemHome &&
		a.source === b.source &&
		a.percent === b.percent &&
		a.window === b.window &&
		a.stale === b.stale &&
		a.cooling === b.cooling &&
		a.eligible === b.eligible &&
		a.routeTier === b.routeTier &&
		a.fallback === b.fallback &&
		a.creditsBalance === b.creditsBalance
	)
}

export function useSessionView(sessionId: string): SessionView | null {
	const [view, setView] = useState<SessionView | null>(null)
	useEffect(() => {
		if (sessionId === '') return
		let cancelled = false
		let inFlight = false
		let lastEtag: string | null = null
		let pendingView: SessionView | null = null
		let cancelScrollWait: (() => void) | null = null

		const commitView = (next: SessionView): void => {
			setView((prev) => (isSessionViewEqual(prev, next) ? prev : next))
		}

		const clearScrollWait = (): void => {
			if (cancelScrollWait) {
				const fn = cancelScrollWait
				cancelScrollWait = null
				fn()
			}
		}

		const tick = async (): Promise<void> => {
			if (inFlight || cancelled) return
			if ((win.document as { hidden?: boolean } | undefined)?.hidden === true) return
			inFlight = true
			try {
				const init: Record<string, unknown> = {}
				const signal = timedSignal(STATUS_TIMEOUT_MS)
				if (signal !== undefined) init.signal = signal
				if (lastEtag !== null) init.headers = { 'If-None-Match': lastEtag }
				const res = await win.fetch?.(
					`${base}/plugins/agy-link/session-view?session=${encodeURIComponent(sessionId)}`,
					init,
				) as {
					ok?: boolean
					status?: number
					headers?: { get?: (name: string) => string | null }
					json?: () => Promise<unknown>
				} | undefined
				if (cancelled || !res) return
				if (res.status === 304) return
				if (!res.ok) return
				const etag = res.headers?.get?.('etag') ?? res.headers?.get?.('ETag') ?? null
				if (typeof etag === 'string' && etag !== '') lastEtag = etag
				const next = (await res.json?.()) as SessionView | null | undefined
				if (cancelled || next === null || next === undefined || typeof next !== 'object') return
				// Never re-render the header/overlay tree mid-scroll; flush once settled.
				if (isScrollActive()) {
					pendingView = next
					if (!cancelScrollWait) {
						cancelScrollWait = onScrollIdle(() => {
							clearScrollWait()
							if (cancelled || pendingView === null) return
							const deferred = pendingView
							pendingView = null
							commitView(deferred)
						})
					}
					return
				}
				pendingView = null
				clearScrollWait()
				commitView(next)
			} catch {
				// Ignore transient network errors; next poll retries.
				return
			} finally {
				inFlight = false
			}
		}
		void tick()
		const timer = setInterval(() => { void tick() }, SESSION_VIEW_POLL_MS)
		return () => {
			cancelled = true
			clearInterval(timer)
			pendingView = null
			clearScrollWait()
		}
	}, [sessionId])
	return view
}