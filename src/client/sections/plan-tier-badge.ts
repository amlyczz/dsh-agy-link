// Shared plan-tier badge (`PRO`, `ULTRA`, `PLUS`, `FREE`, etc.) used by both
// OAuth account cards and Gemini App cards inside the unified credential grid.

import type { AccountPlanTier } from '../../common/pool-types.ts';
import type { Translator } from '../hooks/useTranslation.ts';
import { h } from '../react.ts';
import { S } from '../styles.ts';

const TIER_PALETTE: Record<Exclude<AccountPlanTier, 'unknown'>, { bg: string; text: string; border: string }> = {
	ultra: { bg: 'rgba(139, 92, 246, 0.14)', text: '#8b5cf6', border: 'rgba(139, 92, 246, 0.4)' },
	pro: { bg: 'rgba(59, 130, 246, 0.14)', text: '#3b82f6', border: 'rgba(59, 130, 246, 0.4)' },
	'pro-trial': { bg: 'rgba(245, 158, 11, 0.14)', text: '#d97706', border: 'rgba(245, 158, 11, 0.4)' },
	plus: { bg: 'rgba(6, 182, 212, 0.14)', text: '#0891b2', border: 'rgba(6, 182, 212, 0.4)' },
	free: { bg: 'var(--agy-bg-subbox)', text: 'var(--agy-text-secondary)', border: 'var(--agy-border-subbox)' },
	enterprise: { bg: 'rgba(16, 185, 129, 0.14)', text: '#10b981', border: 'rgba(16, 185, 129, 0.4)' },
};

export function normalizePlanTier(raw?: string): AccountPlanTier | undefined {
	const clean = (raw ?? '').trim().toLowerCase();
	if (!clean) return undefined;
	if (clean === 'ultra' || clean === 'pro' || clean === 'pro-trial' || clean === 'plus' || clean === 'free' || clean === 'enterprise') {
		return clean;
	}
	return undefined;
}

export function renderPlanTierBadge(t: Translator, tier: AccountPlanTier | undefined): unknown {
	if (!tier || tier === 'unknown') return null;
	const c = TIER_PALETTE[tier];
	const label = t(`plan.${tier}` as never);
	return h('span', {
		className: `agy-plan-badge agy-plan-${tier}`,
		title: label,
		style: {
			...S.badgeTag!,
			background: c.bg,
			color: c.text,
			border: `1px solid ${c.border}`,
			fontSize: '10px',
			fontWeight: 700,
			padding: '1px 6px',
			letterSpacing: '0.02em',
			whiteSpace: 'nowrap',
		},
	}, label);
}
