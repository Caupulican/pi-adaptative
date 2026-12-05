/** Renders the responsive single-row Workbench status line with git, context, quota, cache, and model state. */
import { hyperlink, truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
import type { SelfCompactionView } from "../../../core/compaction/self-compaction-controller.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { PullRequestView } from "../../../core/pull-request-view.ts";
import { type ThemeColor, theme } from "../../../presentation/theme-model.ts";
import { isOfflineModeEnabled } from "../../../utils/managed-tool-policy.ts";
import { formatTokens } from "./footer.ts";
import { paintGauge, selfCompactionGauge } from "./self-compaction-gauge.ts";
import { type ActiveQuotaWindows, formatQuotaStatus, formatResetCountdown } from "./usage-window-status.ts";

export interface WorkbenchModelStatus {
	name: string;
	thinking?: string;
	fast?: boolean;
}

export interface WorkbenchStatusLineInput {
	columns: number;
	branch?: string | null;
	pullRequest?: PullRequestView;
	contextView?: SelfCompactionView;
	quota?: ActiveQuotaWindows;
	cacheHitPercent?: number;
	cacheRemainingMs?: number;
	model?: WorkbenchModelStatus;
	mouseMode: boolean;
	offline?: boolean;
	now?: number;
}

type ContextDetailMode = "full" | "medium" | "compact" | "minimal";
type QuotaDetailMode = "full" | "compact" | "minimal" | "none";
type CacheDetailMode = "full" | "short" | "none";

interface TelemetryStep {
	readonly ctx: ContextDetailMode;
	readonly quota: QuotaDetailMode;
	readonly cache: CacheDetailMode;
}

const THINKING_METER_LEVELS = ["minimal", "low", "medium", "high", "xhigh"] as const;
const PR_STATE_TONES: Readonly<Record<string, ThemeColor>> = {
	open: "success",
	merged: "syntaxType",
	closed: "error",
};
const WIDE_LADDER: readonly TelemetryStep[] = [
	{ ctx: "full", quota: "full", cache: "full" },
	{ ctx: "full", quota: "full", cache: "short" },
	{ ctx: "full", quota: "full", cache: "none" },
	{ ctx: "medium", quota: "full", cache: "none" },
	{ ctx: "full", quota: "compact", cache: "none" },
	{ ctx: "medium", quota: "compact", cache: "none" },
	{ ctx: "medium", quota: "minimal", cache: "none" },
	{ ctx: "compact", quota: "minimal", cache: "none" },
	{ ctx: "minimal", quota: "minimal", cache: "none" },
	{ ctx: "compact", quota: "none", cache: "none" },
	{ ctx: "minimal", quota: "none", cache: "none" },
];

const NARROW_LADDER: readonly TelemetryStep[] = [
	{ ctx: "compact", quota: "minimal", cache: "none" },
	{ ctx: "compact", quota: "none", cache: "none" },
	{ ctx: "minimal", quota: "minimal", cache: "none" },
	{ ctx: "minimal", quota: "none", cache: "none" },
];

export function pullRequestLabel(view: PullRequestView): { text: string; width: number } {
	const tone = PR_STATE_TONES[view.state] ?? "dim";
	const stateWord = interfaceText().panes.pullRequestState(view.state);
	const label = view.state === "open" ? `PR #${view.number}` : `PR #${view.number} ${stateWord}`;
	return { text: theme.fg(tone, hyperlink(label, view.url)), width: visibleWidth(label) };
}

export function thinkingMeter(level: string): { text: string; width: number } {
	const total = THINKING_METER_LEVELS.length;
	const matched = THINKING_METER_LEVELS.indexOf(level as (typeof THINKING_METER_LEVELS)[number]);
	const active = level === "off" || level === "none" ? 0 : matched >= 0 ? matched + 1 : total;
	const paint = theme.getThinkingBorderColor(level as Parameters<typeof theme.getThinkingBorderColor>[0]);
	const bar = `${paint("█".repeat(active))}${theme.fg("dim", "░".repeat(total - active))}`;
	return { text: `${bar} ${paint(level)}`, width: total + 1 + visibleWidth(level) };
}

function formatContextSegment(view: SelfCompactionView | undefined, mode: ContextDetailMode): string {
	if (!view) return "";
	const window = view.thresholds?.contextWindow ?? view.contextWindow ?? 0;
	if (mode === "minimal" || window <= 0) {
		if (view.usedTokens !== null && window > 0) {
			return theme.fg("text", `ctx ${((view.usedTokens / window) * 100).toFixed(1)}%`);
		}
		if (view.usedPercent !== null) {
			return theme.fg("text", `ctx ${view.usedPercent.toFixed(1)}%`);
		}
		return window > 0 ? theme.fg("dim", "ctx ?%") : "";
	}
	const cells = mode === "full" ? 12 : mode === "medium" ? 10 : 8;
	const gauge = selfCompactionGauge(view, cells);
	if (!gauge) return "";
	const pctTone = gauge.tone ?? "text";
	const bar = paintGauge(gauge.bar);
	if (mode === "compact") return `${bar} ${theme.fg(pctTone, gauge.percent)}`;
	const reading = theme.fg(pctTone, `${gauge.percent}/${formatTokens(window)}`);
	const tag = gauge.tag ? ` ${theme.fg(gauge.tone ?? "muted", gauge.tag)}` : "";
	const cycle = mode === "full" && gauge.cycle ? ` ${theme.fg("muted", gauge.cycle)}` : "";
	return `${bar} ${reading}${tag}${cycle}`;
}

function formatCacheSegment(
	cacheHitPercent: number | undefined,
	cacheRemainingMs: number | undefined,
	mode: CacheDetailMode,
): string {
	if (mode === "none") return "";
	const parts: string[] = [];
	if (cacheHitPercent !== undefined && Number.isFinite(cacheHitPercent)) {
		const pct = Math.max(0, Math.min(100, Math.round(cacheHitPercent)));
		parts.push(theme.fg("muted", interfaceText().frame.footer.cacheHitRate(pct)));
	}
	if (mode === "full" && cacheRemainingMs !== undefined && Number.isFinite(cacheRemainingMs) && cacheRemainingMs > 0) {
		const seconds = Math.ceil(cacheRemainingMs / 1000);
		const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
		parts.push(theme.fg(cacheRemainingMs < 60_000 ? "warning" : "muted", `◷ ${clock}`));
	}
	return parts.join(" ");
}

function formatRightSide(input: Omit<WorkbenchStatusLineInput, "columns">): {
	parts: Array<{ text: string; width: number }>;
	text: string;
	width: number;
} {
	const parts: Array<{ text: string; width: number }> = [];
	if (input.offline ?? isOfflineModeEnabled()) {
		const offlineLabel = interfaceText().common.offline;
		parts.push({ text: theme.fg("warning", offlineLabel), width: visibleWidth(offlineLabel) });
	}
	if (!input.mouseMode) {
		const label = interfaceText().panes.terminalMouse;
		parts.push({ text: theme.fg("muted", label), width: visibleWidth(label) });
	}
	if (input.model) {
		const badge = input.model.fast ? interfaceText().frame.footer.fastBadge : "";
		const modelStyled = theme.fg("text", input.model.name);
		const badgeStyled = badge ? ` ${theme.bg("selectedBg", theme.bold(theme.fg("accent", badge)))}` : "";
		parts.push({
			text: `${modelStyled}${badgeStyled}`,
			width: visibleWidth(input.model.name) + (badge ? 1 + visibleWidth(badge) : 0),
		});
		if (input.model.thinking) parts.push(thinkingMeter(input.model.thinking));
	}
	const text = parts.map((part) => part.text).join("  ");
	const width = parts.reduce((sum, part) => sum + part.width, 0) + Math.max(0, parts.length - 1) * 2;
	return { parts, text, width };
}

function buildTelemetry(input: Omit<WorkbenchStatusLineInput, "columns">, step: TelemetryStep, now: number): string[] {
	const context = formatContextSegment(input.contextView, step.ctx);
	const quota = input.quota && step.quota !== "none" ? formatQuotaStatus(input.quota, now, step.quota) : "";
	const cache = formatCacheSegment(input.cacheHitPercent, input.cacheRemainingMs, step.cache);
	return [context, quota, cache].filter(Boolean);
}

function fitGitPrefix(branch: string, pr: { text: string; width: number } | undefined, budget: number): string[] {
	if (pr && budget >= pr.width) {
		const branchRoom = budget - pr.width - 2;
		if (branch && branchRoom >= 4) return [theme.fg("mdLink", truncateToWidth(branch, branchRoom, "…")), pr.text];
		return [pr.text];
	}
	return branch && budget >= 4 ? [theme.fg("mdLink", truncateToWidth(branch, budget, "…"))] : [];
}

export function renderWorkbenchStatusLine(input: Omit<WorkbenchStatusLineInput, "columns">, columns: number): string {
	if (columns <= 0) return "";
	const inner = Math.max(0, columns - 2);
	if (inner === 0) return truncateToWidth(" ", columns, "");
	const now = input.now ?? Date.now();
	const rightInfo = formatRightSide(input);
	let rightText = rightInfo.text;
	let rightWidth = rightInfo.width;

	const branch = input.branch?.trim() ?? "";
	const pr = input.pullRequest ? pullRequestLabel(input.pullRequest) : undefined;
	const minGitReserved = pr ? pr.width : branch ? Math.min(visibleWidth(branch), 8) : 0;

	const ladder = columns >= 60 ? WIDE_LADDER : NARROW_LADDER;
	let telemetryParts: string[] = [];
	let telemetryText = "";
	let telemetryWidth = 0;
	let matched = false;

	for (const step of ladder) {
		const parts = buildTelemetry(input, step, now);
		const joined = parts.join("  ");
		const width = visibleWidth(joined);
		const needed = width + (width > 0 && rightWidth > 0 ? 2 : 0) + rightWidth;
		const gitRoom = inner - rightWidth - (rightWidth > 0 ? 2 : 0) - width - (width > 0 ? 2 : 0);
		if (minGitReserved > 0 && gitRoom < minGitReserved) {
			continue;
		}
		if (needed <= inner) {
			telemetryParts = parts;
			telemetryText = joined;
			telemetryWidth = width;
			matched = true;
			break;
		}
	}

	if (!matched) {
		telemetryParts = buildTelemetry(input, { ctx: "minimal", quota: "none", cache: "none" }, now);
		telemetryText = telemetryParts.join("  ");
		telemetryWidth = visibleWidth(telemetryText);
		if (telemetryWidth > inner) {
			telemetryText = truncateToWidth(telemetryText, inner, "…");
			telemetryParts = telemetryText ? [telemetryText] : [];
			telemetryWidth = visibleWidth(telemetryText);
		}
		const availableForRight = Math.max(0, inner - telemetryWidth - (telemetryWidth > 0 ? 2 : 0));
		if (rightWidth > availableForRight) {
			rightText = availableForRight >= 4 ? truncateToWidth(rightText, availableForRight, "…") : "";
			rightWidth = visibleWidth(rightText);
		}
	}

	const gitBudget = inner - rightWidth - (rightWidth > 0 ? 2 : 0) - telemetryWidth - (telemetryWidth > 0 ? 2 : 0);
	const gitParts = fitGitPrefix(branch, pr, gitBudget);
	const leftText = [...gitParts, ...telemetryParts].join("  ");
	const leftWidth = visibleWidth(leftText);
	const gap = Math.max(0, inner - leftWidth - rightWidth);
	const row = ` ${leftText}${" ".repeat(gap)}${rightText}`;
	return visibleWidth(row) <= columns ? row : truncateToWidth(row, columns, "");
}

type StatusLineCacheKey = readonly (string | number | boolean | null | undefined)[];

function sameStatusKey(a: StatusLineCacheKey, b: StatusLineCacheKey): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (!Object.is(a[i], b[i])) return false;
	}
	return true;
}

function statusThemeSignature(thinking: string | undefined): string {
	const thinkingSig = thinking
		? theme.getThinkingBorderColor(thinking as Parameters<typeof theme.getThinkingBorderColor>[0])("x")
		: "";
	return (
		theme.fg("text", "t") +
		theme.fg("accent", "a") +
		theme.fg("muted", "m") +
		theme.fg("dim", "d") +
		theme.fg("warning", "w") +
		theme.fg("error", "e") +
		theme.fg("success", "s") +
		theme.fg("syntaxType", "y") +
		theme.fg("mdLink", "l") +
		theme.bg("selectedBg", "b") +
		thinkingSig +
		interfaceText().common.offline +
		interfaceText().panes.terminalMouse +
		interfaceText().frame.footer.fastBadge
	);
}

function buildStatusCacheKey(
	input: Omit<WorkbenchStatusLineInput, "columns">,
	columns: number,
	now: number,
): StatusLineCacheKey {
	const pr = input.pullRequest;
	const model = input.model;
	const cv = input.contextView;
	const quota = input.quota;
	const cacheHitPercent =
		input.cacheHitPercent !== undefined && Number.isFinite(input.cacheHitPercent)
			? Math.max(0, Math.min(100, Math.round(input.cacheHitPercent)))
			: undefined;
	const hasRemaining =
		input.cacheRemainingMs !== undefined && Number.isFinite(input.cacheRemainingMs) && input.cacheRemainingMs > 0;
	const cacheRemainingSec = hasRemaining ? Math.ceil(input.cacheRemainingMs! / 1000) : 0;
	const cacheWarning = hasRemaining && input.cacheRemainingMs! < 60_000;
	const fiveHourCountdown =
		quota?.fiveHour?.resetsAt !== undefined ? formatResetCountdown(quota.fiveHour.resetsAt, now) : "";
	const weeklyCountdown =
		quota?.weekly?.resetsAt !== undefined ? formatResetCountdown(quota.weekly.resetsAt, now) : "";
	return [
		columns,
		input.branch?.trim() ?? "",
		Boolean(pr),
		pr?.number,
		pr?.state,
		pr?.url,
		input.mouseMode,
		input.offline ?? isOfflineModeEnabled(),
		Boolean(model),
		model?.name,
		model?.thinking,
		Boolean(model?.fast),
		cacheHitPercent,
		cacheRemainingSec,
		cacheWarning,
		Boolean(cv),
		cv?.contextWindow,
		cv?.usedTokens,
		cv?.cachedTokens,
		cv?.usedPercent,
		cv?.hardTriggerTokens,
		cv?.phase,
		cv?.cycles,
		Boolean(cv?.thresholds),
		cv?.thresholds?.contextWindow,
		cv?.thresholds?.noticeTokens,
		cv?.thresholds?.warningTokens,
		cv?.thresholds?.forcedTokens,
		Boolean(quota),
		quota?.limitReached,
		quota?.fiveHour?.label,
		quota?.fiveHour?.usedPercent,
		quota?.fiveHour?.resetsAt,
		fiveHourCountdown,
		quota?.weekly?.label,
		quota?.weekly?.usedPercent,
		quota?.weekly?.resetsAt,
		weeklyCountdown,
		statusThemeSignature(model?.thinking),
	];
}

/** Caches the rendered Workbench status line across frames when all effective inputs match. */
export class WorkbenchStatusLineCache {
	private cached?: { key: StatusLineCacheKey; row: string };

	/** Clear the cached status line so the next render recomputes it. */
	invalidate(): void {
		this.cached = undefined;
	}

	/** Return the cached status line if unchanged, or render and cache a fresh one. */
	render(input: Omit<WorkbenchStatusLineInput, "columns">, columns: number): string {
		const now = input.now ?? Date.now();
		const key = buildStatusCacheKey(input, columns, now);
		if (this.cached && sameStatusKey(this.cached.key, key)) {
			return this.cached.row;
		}
		const row = renderWorkbenchStatusLine({ ...input, now }, columns);
		this.cached = { key, row };
		return row;
	}
}
