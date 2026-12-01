/** Selects and formats active 5-hour and weekly provider quota windows for interactive status display. */
import {
	type AccountUsageSnapshot,
	quotaWindowSlot,
	type UsageWindow,
} from "../../../core/provider-admission/usage-overview.ts";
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
const AUXILIARY_WINDOW_PATTERN = /code[-_ ]?review|oauth[-_ ]?apps/i;
const FAMILY_TOKENS = ["opus", "sonnet", "haiku", "spark", "gemini", "claude", "gpt", "pro", "flash", "oauth"] as const;
const QUOTA_BAR_CELLS = 6;

function words(text: string): string[] {
	return text.toLowerCase().split(/[^a-z0-9]+/);
}

function familyClauses(window: UsageWindow): string[][] {
	const names = (window.modelFamilies ?? [window.label]).flatMap((name) => name.split("/"));
	const ids = (window.id ?? "").split("/");
	const clauses: string[][] = [];
	for (const name of names) {
		for (const id of ids) {
			const terms = words(`${name} ${id}`);
			const family = FAMILY_TOKENS.filter((token) => terms.includes(token));
			if (family.length) clauses.push(family);
		}
	}
	return clauses;
}

function windowSlot(window: UsageWindow): "5h" | "7d" | undefined {
	return quotaWindowSlot(window.id ?? "") ?? quotaWindowSlot(window.label);
}

function windowKey(window: UsageWindow): string {
	const text = `${window.label} ${window.id ?? ""}`;
	const slot = windowSlot(window);
	if (!slot) return (window.id ?? window.label).trim().toLowerCase();
	return JSON.stringify([
		slot,
		AUXILIARY_WINDOW_PATTERN.exec(text)?.[0].toLowerCase(),
		familyClauses(window)
			.map((tokens) => tokens.join(" "))
			.sort(),
	]);
}

function candidateTier(window: UsageWindow, model?: readonly string[]): number {
	const auxiliary = AUXILIARY_WINDOW_PATTERN.test(`${window.label} ${window.id ?? ""}`);
	const clauses = familyClauses(window);
	if (!clauses.length) return auxiliary ? 0 : 2;
	if (!model) return 0;
	if (auxiliary && clauses.every((tokens) => tokens.every((token) => token === "oauth"))) return 0;
	return clauses.some((tokens) => tokens.every((token) => model.includes(token))) ? (auxiliary ? 0 : 2) : -1;
}

function pickWindow(
	windows: readonly ObservedUsageWindow[],
	slot: "5h" | "7d",
	model?: readonly string[],
): QuotaWindowReading | undefined {
	let best: ObservedUsageWindow | undefined;
	let bestTier = -1;
	for (const candidate of windows) {
		if (windowSlot(candidate) !== slot) continue;
		const tier = candidateTier(candidate, model);
		if (tier < 0) continue;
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
	const [newer, older] = passiveNewer ? [passive, fetched] : [fetched, passive];
	const newerKeys = new Set(newer.windows.map(windowKey));
	const windowExpiry = (window: ObservedUsageWindow): number =>
		window.resetsAt ??
		(window.observedAt !== undefined && Number.isFinite(window.observedAt)
			? window.observedAt + MAX_QUOTA_WINDOW_AGE_WITHOUT_RESET_MS
			: -Infinity);
	const borrowedByKey = new Map<string, ObservedUsageWindow>();
	for (const window of olderWindows(older)) {
		const key = windowKey(window);
		if (newerKeys.has(key)) continue;
		const previous = borrowedByKey.get(key);
		if (!previous || windowExpiry(window) > windowExpiry(previous)) {
			borrowedByKey.set(key, window);
		}
	}
	const extras = [...borrowedByKey.values()];
	const windows = extras.length ? [...newer.windows, ...extras] : newer.windows;
	if (!passiveNewer) return extras.length ? { ...fetched, windows } : fetched;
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
	const model = modelId ? words(modelId) : undefined;
	const fiveHour = pickWindow(valid, "5h", model);
	const weekly = pickWindow(valid, "7d", model);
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
