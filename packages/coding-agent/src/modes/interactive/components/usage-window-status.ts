/** Selects and formats active 5-hour and weekly provider quota windows for interactive status display. */
import type { AccountUsageSnapshot, UsageWindow } from "../../../core/provider-admission/usage-overview.ts";
import { theme } from "../../../presentation/theme-model.ts";

interface ObservedUsageWindow extends UsageWindow {
	observedAt?: number;
}
type QuotaSnapshot = Omit<AccountUsageSnapshot, "windows"> & { windows: ObservedUsageWindow[] };

export interface QuotaWindowReading {
	readonly observedAt?: number;
	readonly label: "5h" | "7d";
	readonly usedPercent: number;
	readonly resetsAt?: number;
}

export interface ActiveQuotaWindows {
	readonly fiveHour?: QuotaWindowReading;
	readonly weekly?: QuotaWindowReading;
	readonly limitReached?: string;
	readonly stale?: boolean;
}

export const MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS = 15 * 60_000;
const RECENT_LIMIT_MS = 15 * 60_000;
const FIVE_HOUR_PATTERN = /\b5h\b|5[- ]?hour|five_hour/i;
const WEEKLY_PATTERN = /\bweekly\b|\b7d\b|7[- ]?day|seven_day/i;
const FAMILY_TOKENS = ["opus", "sonnet", "haiku", "spark", "oauth"] as const;
const QUOTA_BAR_CELLS = 6;

function windowKey(window: UsageWindow): string {
	return (window.id ?? window.label).trim().toLowerCase();
}

function hasToken(text: string, token: string): boolean {
	return new RegExp(`(?:^|[^a-z0-9])${token}(?:[^a-z0-9]|$)`, "i").test(text);
}

function candidateTier(window: UsageWindow, modelId?: string): number {
	const haystack = `${window.label} ${window.id ?? ""}`;
	const mentioned = FAMILY_TOKENS.filter((token) => hasToken(haystack, token));
	if (mentioned.length === 0) return 1;
	if (!modelId) return 0;
	return mentioned.some((token) => hasToken(modelId, token)) ? 1 : 0;
}

function pickWindow(
	windows: readonly ObservedUsageWindow[],
	pattern: RegExp,
	slot: "5h" | "7d",
	modelId?: string,
): QuotaWindowReading | undefined {
	let best: ObservedUsageWindow | undefined;
	let bestTier = -1;
	for (const candidate of windows) {
		if (!pattern.test(candidate.label) && !(candidate.id && pattern.test(candidate.id))) continue;
		const tier = candidateTier(candidate, modelId);
		if (modelId && tier === 0) continue;
		if (tier > bestTier || (tier === bestTier && (!best || candidate.usedPercent > best.usedPercent))) {
			best = candidate;
			bestTier = tier;
		}
	}
	if (!best) return undefined;
	return {
		label: slot,
		usedPercent: best.usedPercent,
		...(best.observedAt !== undefined ? { observedAt: best.observedAt } : {}),
		...(best.resetsAt !== undefined ? { resetsAt: best.resetsAt } : {}),
	};
}

/** Carry the observation time of a borrowed window across snapshots with different timestamps. */
function olderWindows(snapshot: AccountUsageSnapshot): ObservedUsageWindow[] {
	return snapshot.windows.map((window) =>
		window.resetsAt === undefined ? { ...window, observedAt: snapshot.observedAt } : window,
	);
}

export function mergeUsageSnapshots(
	fetched?: AccountUsageSnapshot,
	passive?: AccountUsageSnapshot,
): QuotaSnapshot | undefined {
	if (!fetched) return passive;
	if (!passive) return fetched;
	const passiveNewer =
		Number.isFinite(passive.observedAt) &&
		(!Number.isFinite(fetched.observedAt) || passive.observedAt > fetched.observedAt);
	if (!passiveNewer) {
		if (fetched.windows.length > 0 || passive.windows.length === 0) return fetched;
		return { ...fetched, windows: olderWindows(passive) };
	}
	const seen = new Set(passive.windows.map(windowKey));
	const windows = [...passive.windows, ...olderWindows(fetched).filter((window) => !seen.has(windowKey(window)))];
	const recentLimit = passive.observedAt - fetched.observedAt <= RECENT_LIMIT_MS ? fetched.limitReached : undefined;
	const limitReached = passive.limitReached ?? recentLimit;
	const plan = passive.plan ?? fetched.plan;
	const balance = passive.balance ?? fetched.balance;
	const details = passive.details ?? fetched.details;
	const resetCredits = passive.resetCredits ?? fetched.resetCredits;
	return {
		observedAt: passive.observedAt,
		source: passive.source,
		windows,
		...(plan !== undefined ? { plan } : {}),
		...(balance !== undefined ? { balance } : {}),
		...(limitReached !== undefined ? { limitReached } : {}),
		...(resetCredits !== undefined ? { resetCredits } : {}),
		...(details !== undefined ? { details } : {}),
	};
}

export function formatResetCountdown(resetsAt: number, now: number): string {
	if (!Number.isFinite(resetsAt) || !Number.isFinite(now)) return "";
	const diffMs = Math.max(0, resetsAt - now);
	if (diffMs < 60_000) return "<1m";
	if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m`;
	const hours = Math.floor(diffMs / 3_600_000);
	if (hours < 48) {
		const remMins = Math.floor((diffMs % 3_600_000) / 60_000);
		return remMins > 0 ? `${hours}h${remMins}m` : `${hours}h`;
	}
	return `${Math.floor(hours / 24)}d`;
}

export function selectQuotaWindows(
	snapshot: QuotaSnapshot | undefined,
	now: number,
	modelId?: string,
): ActiveQuotaWindows | undefined {
	if (!snapshot) return undefined;
	const valid = snapshot.windows.filter(
		(window) =>
			Number.isFinite(window.usedPercent) &&
			window.usedPercent >= 0 &&
			(window.resetsAt === undefined
				? Number.isFinite(window.observedAt ?? snapshot.observedAt) &&
					now - (window.observedAt ?? snapshot.observedAt) <= MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS
				: Number.isFinite(window.resetsAt) && window.resetsAt > now),
	);
	const fiveHour = pickWindow(valid, FIVE_HOUR_PATTERN, "5h", modelId);
	const weekly = pickWindow(valid, WEEKLY_PATTERN, "7d", modelId);
	if (!fiveHour && !weekly) return undefined;
	return {
		...(fiveHour ? { fiveHour } : {}),
		...(weekly ? { weekly } : {}),
		...(snapshot.limitReached ? { limitReached: snapshot.limitReached } : {}),
	};
}

/** Schedule a redraw just beyond the first displayed window's reset or observation limit. */
export function nextQuotaExpiryMs(
	reading: ActiveQuotaWindows | undefined,
	observedAt: number | undefined,
	now: number,
): number | undefined {
	let soonest = Infinity;
	for (const window of [reading?.fiveHour, reading?.weekly]) {
		if (!window) continue;
		const observed = window.observedAt ?? observedAt;
		const expires =
			window.resetsAt ?? (observed === undefined ? NaN : observed + MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS);
		const delay = expires - now + 250;
		if (delay > 0 && Number.isFinite(delay)) soonest = Math.min(soonest, delay);
	}
	return Number.isFinite(soonest) ? Math.min(2_147_483_647, Math.max(1_000, soonest)) : undefined;
}

function formatSingleWindow(
	window: QuotaWindowReading,
	now: number,
	mode: "full" | "compact" | "minimal",
	limitReached?: string,
): string {
	const pct = Math.max(0, Math.min(100, Math.round(window.usedPercent)));
	const tone = window.usedPercent >= 95 || limitReached ? "error" : window.usedPercent >= 75 ? "warning" : "accent";
	const labelTone = tone === "accent" ? "muted" : tone;
	const countdown =
		mode !== "minimal" && window.resetsAt !== undefined ? formatResetCountdown(window.resetsAt, now) : "";
	const reset = countdown ? theme.fg("dim", ` (${countdown})`) : "";
	if (mode !== "full") {
		return `${theme.fg(labelTone, window.label)} ${theme.fg(tone, `${pct}%`)}${reset}`;
	}
	const filled = Math.max(0, Math.min(QUOTA_BAR_CELLS, Math.round((pct / 100) * QUOTA_BAR_CELLS)));
	const bar = `${theme.fg(tone, "█".repeat(filled))}${theme.fg("dim", "░".repeat(QUOTA_BAR_CELLS - filled))}`;
	return `${theme.fg(labelTone, window.label)} ${bar} ${theme.fg(tone, `${pct}%`)}${reset}`;
}

export function formatQuotaStatus(
	reading: ActiveQuotaWindows,
	now: number,
	mode: "full" | "compact" | "minimal",
): string {
	const windows = [reading.fiveHour, reading.weekly].filter(
		(window): window is QuotaWindowReading => window !== undefined,
	);
	if (windows.length === 0) {
		return reading.limitReached ? theme.fg("error", "quota limit") : "";
	}
	return windows
		.map((window) => formatSingleWindow(window, now, mode, reading.limitReached))
		.join(theme.fg("dim", " · "));
}
