// Adapts Gemini App usageLimits into the ManagedAccount shape consumed by
// QuotaPanel.ts's `renderFamilyQuotaBar` so Gemini App cards reuse the EXACT
// same quota box, labels (`5 小时额度` / `周额度`), pacing marker, percentage
// pill, and reset countdown renderer as OAuth account cards — zero duplicate UI.

import type { DriverCapabilities, GeminiAppAccount } from '../../common/gemini-app-types.ts';
import type { ManagedAccount } from '../../common/pool-types.ts';

const MONTHS: Readonly<Record<string, number>> = {
	jan: 0, january: 0,
	feb: 1, february: 1,
	mar: 2, march: 2,
	apr: 3, april: 3,
	may: 4,
	jun: 5, june: 5,
	jul: 6, july: 6,
	aug: 7, august: 7,
	sep: 8, sept: 8, september: 8,
	oct: 9, october: 9,
	nov: 10, november: 10,
	dec: 11, december: 11,
};

function to24Hour(hourRaw: number, mer?: string): number {
	if (!mer) return hourRaw;
	const m = mer.toUpperCase();
	if (m === 'PM' && hourRaw < 12) return hourRaw + 12;
	if (m === 'AM' && hourRaw === 12) return 0;
	return hourRaw;
}

/** Parse Gemini App human reset text (`Resets at 7:57 PM`, `Resets Dec 22 at 10:57 AM`, Chinese variants) into ISO timestamp. */
export function parseGeminiResetTimeIso(resetText?: string, now = Date.now()): string | undefined {
	if (!resetText) return undefined;
	const clean = resetText.replace(/\s+/g, ' ').trim();
	const ref = new Date(now);

	// Form 1: English month + day + time (`Resets Dec 22 at 10:57 AM`)
	const enDate = clean.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:\s*,?\s*(?:at\s+)?(\d{1,2}):(\d{2})(?:\s*(AM|PM))?)?/i);
	if (enDate) {
		const month = MONTHS[enDate[1]!.toLowerCase()];
		const day = Number.parseInt(enDate[2]!, 10);
		if (month !== undefined && day >= 1 && day <= 31) {
			const hour = enDate[3] ? to24Hour(Number.parseInt(enDate[3], 10), enDate[5]) : 0;
			const minute = enDate[4] ? Number.parseInt(enDate[4], 10) : 0;
			const d = new Date(ref.getFullYear(), month, day, hour, minute, 0, 0);
			if (d.getTime() < now - 180 * 86_400_000) d.setFullYear(d.getFullYear() + 1);
			return d.toISOString();
		}
	}

	// Form 2: Chinese month + day + time (`12月22日 10:57 重置`)
	const zhDate = clean.match(/(\d{1,2})月(\d{1,2})日(?:\s*(上午|下午)?\s*(\d{1,2}):(\d{2}))?/);
	if (zhDate) {
		const month = Number.parseInt(zhDate[1]!, 10) - 1;
		const day = Number.parseInt(zhDate[2]!, 10);
		if (month >= 0 && month <= 11 && day >= 1 && day <= 31) {
			const mer = zhDate[3] === '下午' ? 'PM' : (zhDate[3] === '上午' ? 'AM' : undefined);
			const hour = zhDate[4] ? to24Hour(Number.parseInt(zhDate[4], 10), mer) : 0;
			const minute = zhDate[5] ? Number.parseInt(zhDate[5], 10) : 0;
			const d = new Date(ref.getFullYear(), month, day, hour, minute, 0, 0);
			if (d.getTime() < now - 180 * 86_400_000) d.setFullYear(d.getFullYear() + 1);
			return d.toISOString();
		}
	}

	// Form 3: Time only (`Resets at 7:57 PM`, `下午7:57 重置`, `19:57`)
	const timeOnly = clean.match(/(?:(上午|下午)\s*)?(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i);
	if (timeOnly) {
		const mer = timeOnly[4] ?? (timeOnly[1] === '下午' ? 'PM' : (timeOnly[1] === '上午' ? 'AM' : undefined));
		const hour = to24Hour(Number.parseInt(timeOnly[2]!, 10), mer);
		const minute = Number.parseInt(timeOnly[3]!, 10);
		if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
			const d = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate(), hour, minute, 0, 0);
			if (d.getTime() <= now - 60_000) d.setDate(d.getDate() + 1);
			return d.toISOString();
		}
	}
	return undefined;
}

export function hasGeminiAppUsageLimits(caps?: DriverCapabilities | null): boolean {
	const u = caps?.usageLimits;
	return Boolean(u && (typeof u.currentPercent === 'number' || typeof u.weeklyPercent === 'number'));
}

export function toSyntheticManagedAccount(
	acc: GeminiAppAccount,
	caps: DriverCapabilities | null | undefined,
	now = Date.now(),
): ManagedAccount {
	const u = caps?.usageLimits;
	const has5h = typeof u?.currentPercent === 'number';
	const hasWk = typeof u?.weeklyPercent === 'number';
	const reset5h = parseGeminiResetTimeIso(u?.currentResetText, now);
	const resetWk = parseGeminiResetTimeIso(u?.weeklyResetText, now);
	const cooling = typeof acc.cooldownUntil === 'number' && acc.cooldownUntil > now;
	return {
		id: acc.id,
		alias: acc.alias,
		email: acc.email ?? '',
		enabled: acc.enabled,
		authRequired: acc.authRequired === true,
		createdAt: acc.createdAt,
		quotas: {
			google: {
				...(has5h ? { remainingFraction: Math.max(0, Math.min(1, (100 - u!.currentPercent!) / 100)) } : {}),
				...(reset5h ? { resetTime: reset5h } : {}),
				...(hasWk ? { weeklyFraction: Math.max(0, Math.min(1, (100 - u!.weeklyPercent!) / 100)) } : {}),
				...(resetWk ? { weeklyResetTime: resetWk } : {}),
				updatedAt: u?.updatedAt ?? now,
			},
		},
		...(cooling ? {
			familyCooldowns: {
				google: {
					cooldownUntil: acc.cooldownUntil!,
					reason: acc.cooldownReason ?? 'cooldown',
				},
			},
		} : {}),
	} as ManagedAccount;
}
