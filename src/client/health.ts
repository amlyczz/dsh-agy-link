// Shared health-state calculation used by BOTH the conversation header badge
// (SessionStatus) and the console header (SettingsSection / ConsoleDialog) so
// both surfaces always agree on ready / warning / error / unauthenticated state.
import { isAccountCriticalAuth, isAccountFullyCooling } from '../common/quota-bench.ts';
import type { ManagedAccount } from '../common/pool-types.ts';
import type { GeminiKeySummary, LlmGatewaySummary } from '../common/routing-types.ts';
import type { StatusPayload } from './status.ts';

export type ConsoleHealthState = 'loading' | 'ready' | 'warn' | 'error' | 'needsAuth';

export interface ConsoleHealth {
	state: ConsoleHealthState;
	color: string;
	isReady: boolean;
}

function isKeyHealthy(key: GeminiKeySummary, now: number): boolean {
	if (!key.enabled || key.authInvalid === true) return false;
	return !(typeof key.cooldownUntil === 'number' && key.cooldownUntil > now);
}

function isGatewayHealthy(gw: LlmGatewaySummary | undefined, now: number): boolean {
	if (!gw || !gw.configured || !gw.enabled || gw.authInvalid === true) return false;
	return !(typeof gw.cooldownUntil === 'number' && gw.cooldownUntil > now);
}

function isAccountCreditsAvailable(acc: ManagedAccount, globalCredits: boolean, now: number): boolean {
	if (!acc.enabled || isAccountCriticalAuth(acc)) return false;
	const allowed = acc.useG1Credits !== undefined ? acc.useG1Credits : globalCredits;
	if (!allowed) return false;
	if (typeof acc.aiCreditsBalance === 'number' && acc.aiCreditsBalance <= 0) return false;
	const cdUntil = acc.creditsCooldown?.cooldownUntil;
	return !(typeof cdUntil === 'number' && cdUntil > now);
}

function hasHealthyFallbackKey(status: StatusPayload, now: number): boolean {
	const keys = status.geminiKeyPool?.keys;
	if (keys && keys.length > 0) return keys.some((k) => isKeyHealthy(k, now));
	return status.geminiKeyPool === undefined && Boolean(status.geminiApiKey?.configured);
}

export function resolveConsoleHealth(status: StatusPayload | null, now = Date.now()): ConsoleHealth {
	if (status === null) {
		return { state: 'loading', color: '#64748b', isReady: false };
	}
	if (status.dormantReason) {
		return { state: 'warn', color: '#f59e0b', isReady: false };
	}
	if (status.authMode === 'llm_gateway') {
		const gw = status.llmGateway;
		if (isGatewayHealthy(gw, now)) {
			return { state: 'ready', color: '#10b981', isReady: true };
		}
		if (!gw || !gw.configured) {
			return { state: 'needsAuth', color: '#f59e0b', isReady: false };
		}
		if (gw.authInvalid === true) {
			return { state: 'error', color: '#ef4444', isReady: false };
		}
		return { state: 'warn', color: '#f59e0b', isReady: false };
	}
	if (status.authMode === 'gateway_fallback' && isGatewayHealthy(status.llmGateway, now)) {
		return { state: 'ready', color: '#10b981', isReady: true };
	}
	const keys = status.geminiKeyPool?.keys;
	if (status.authMode === 'gemini_api_key') {
		if (keys && keys.length > 0) {
			if (keys.some((k) => isKeyHealthy(k, now))) {
				return { state: 'ready', color: '#10b981', isReady: true };
			}
			const enabledKeys = keys.filter((k) => k.enabled);
			if (enabledKeys.length > 0 && enabledKeys.every((k) => k.authInvalid === true)) {
				return { state: 'error', color: '#ef4444', isReady: false };
			}
			return { state: 'warn', color: '#f59e0b', isReady: false };
		}
		if (status.geminiApiKey?.configured) {
			return { state: 'ready', color: '#10b981', isReady: true };
		}
		return { state: 'needsAuth', color: '#f59e0b', isReady: false };
	}
	const accounts = status.pool?.accounts ?? [];
	const enabled = accounts.filter((a) => a.enabled);
	const healthyL1 = enabled.filter((a) => !isAccountCriticalAuth(a) && !isAccountFullyCooling(a, now, status.lowQuotaCooldown !== false));
	if (healthyL1.length > 0) {
		return { state: 'ready', color: '#10b981', isReady: true };
	}
	const globalCredits = status.useG1Credits === true;
	if (enabled.some((a) => isAccountCreditsAvailable(a, globalCredits, now))) {
		return { state: 'ready', color: '#10b981', isReady: true };
	}
	if ((status.authMode === 'pool_fallback' || status.authMode === 'gateway_fallback') && hasHealthyFallbackKey(status, now)) {
		return { state: 'ready', color: '#10b981', isReady: true };
	}
	if (accounts.length === 0 && status.auth?.phase === 'ok') {
		return { state: 'ready', color: '#10b981', isReady: true };
	}
	if (enabled.length > 0 && enabled.every((a) => isAccountCriticalAuth(a))) {
		return { state: 'error', color: '#ef4444', isReady: false };
	}
	if (accounts.length > 0) {
		return { state: 'warn', color: '#f59e0b', isReady: false };
	}
	if (status.authMode === 'pool_fallback' && keys && keys.length > 0) {
		const enabledKeys = keys.filter((k) => k.enabled);
		if (enabledKeys.length > 0 && enabledKeys.every((k) => k.authInvalid === true)) {
			return { state: 'error', color: '#ef4444', isReady: false };
		}
		return { state: 'warn', color: '#f59e0b', isReady: false };
	}
	return { state: 'needsAuth', color: '#f59e0b', isReady: false };
}
