import { type Component, getKeybindings, matchesKey, truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
import { interfaceText } from "../../../core/language/interface-text.ts";
import {
	type AccountOverview,
	latestUsageSnapshot,
	type UsageOverview,
} from "../../../core/provider-admission/usage-overview.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { CardFrame } from "./card-frame.ts";
import { liveUsageWindows, mergeUsageSnapshots } from "./usage-window-status.ts";

export const USAGE_STALE_AFTER_MS = 15 * 60_000;

export type UsageDashboardAction = "refresh" | "reset" | "close";
/** The owner's word for how an account authenticates, by the code the account data holds. */
function authLabels(): Readonly<Record<AccountOverview["auth"], string>> {
	const auth = interfaceText().reports.dashboard.auth;
	return {
		subscription: auth.subscription,
		oauth: auth.oauth,
		api_key: auth.apiKey,
		environment: auth.environment,
		models_json: auth.modelsJson,
		headers: auth.headers,
	};
}

/** A label followed by the spaces that bring it to `width` columns, counted as the terminal shows it. */
function padLabel(label: string, width: number): string {
	return `${label}${" ".repeat(Math.max(0, width - visibleWidth(label)))}`;
}

function clock(ms: number): string {
	return new Date(ms).toTimeString().slice(0, 8);
}

function span(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
	return `${Math.floor(hours / 24)}d`;
}

function tokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

function dollars(value: number): string {
	return `$${interfaceText().reports.formats.amount(value, value < 1 ? 4 : 2)}`;
}

function percentTone(percent: number): (text: string) => string {
	if (percent >= 100) return (text) => theme.fg("error", text);
	if (percent >= 75) return (text) => theme.fg("warning", text);
	return (text) => theme.fg("accent", text);
}

function filledBar(usedPercent: number): string {
	const cells = 12;
	const clamped = Math.max(0, Math.min(100, usedPercent));
	const filled = Math.round((clamped / 100) * cells);
	return "█".repeat(filled) + "░".repeat(cells - filled);
}

function dashboardAccount(account: AccountOverview, now: number) {
	const snapshot = mergeUsageSnapshots(latestUsageSnapshot(account.fetch), account.passive);
	const windows = snapshot ? liveUsageWindows(snapshot, now) : [];
	const limit = account.limit && account.limit.until > now ? account.limit : undefined;
	const totalInflight = account.inflight.foreground + account.inflight.worker + account.inflight.background;
	const nearLimit = windows.some((window) => window.usedPercent >= 80);
	let rank = 3;
	if (account.active) rank = 1;
	else if (limit !== undefined || snapshot?.limitReached !== undefined || nearLimit) rank = 2;
	else if (account.fetch.kind === "unsupported" && !account.passive && totalInflight === 0) rank = 4;
	return { account, snapshot, windows, limit, totalInflight, rank };
}

function sessionRootCost(session: UsageOverview["session"]): number {
	return session.rootCostUsd ?? Math.max(0, session.costUsd - session.subagentCostUsd - session.icmCostUsd);
}

function formatKpiRows(overview: UsageOverview, width: number): [string, string] {
	const text = interfaceText().reports.dashboard;
	const session = overview.session;
	const breakdownParts = [
		text.rootPart(dollars(sessionRootCost(session))),
		text.subPart(dollars(session.subagentCostUsd)),
		...(session.icmCostUsd > 0 ? [text.icmPart(dollars(session.icmCostUsd))] : []),
	];
	const subagentText = ` (${breakdownParts.join(" · ")})`;
	const left1 = `${theme.fg("dim", text.session)}${theme.fg("text", `${session.costEstimate ? "~" : ""}${dollars(session.costUsd)}${subagentText}`)}${theme.fg("dim", text.today)}${theme.fg("text", `${overview.today.costEstimate ? "~" : ""}${dollars(overview.today.costUsd)}${overview.today.pending ? text.pending : ""}`)}`;

	const cacheTotal = session.tokens.input + session.tokens.cacheRead + session.tokens.cacheWrite;
	const cachePercent = cacheTotal > 0 ? Math.round((session.tokens.cacheRead / cacheTotal) * 100) : 0;
	const counts = text.counts(
		tokens(session.tokens.input),
		tokens(session.tokens.output),
		text.cacheSummary(cachePercent),
	);
	const right1 = `${theme.fg("dim", text.tokens)}${theme.fg("text", counts)}`;

	let contextGauge: string;
	if (!session.context) {
		contextGauge = theme.fg("dim", text.contextUnavailable);
	} else {
		const win = session.context.window;
		const cachedTokens = session.context.cachedTokens ?? null;
		const cachedSuffix = cachedTokens !== null && cachedTokens > 0 ? text.cachedSuffix(tokens(cachedTokens)) : "";
		if (session.context.tokens === null && session.context.percent === null) {
			contextGauge = `${theme.fg("dim", text.contextAwaiting(tokens(win)))}${theme.fg("muted", cachedSuffix)}`;
		} else {
			const pct =
				session.context.percent ??
				(session.context.tokens !== null && win > 0 ? (session.context.tokens / win) * 100 : 0);
			const used = session.context.tokens ?? 0;
			const tone = pct >= 95 ? "error" : pct >= 75 ? "warning" : "accent";
			contextGauge = `${theme.fg(tone, filledBar(pct))} ${text.contextGauge(Math.round(pct), tokens(used), tokens(win), cachedSuffix)}`;
		}
	}
	const left2 = `${theme.fg("dim", text.context)}${contextGauge}`;

	const machine = overview.machine;
	let loadSummary: string;
	const other = machine.otherAccountsInflight > 0 ? text.otherAccounts(machine.otherAccountsInflight) : "";
	if (machine.emergencyStop.engaged) {
		loadSummary = theme.fg("error", text.emergencyStop);
	} else if (machine.inflight > 0) {
		loadSummary = `${text.inFlight(machine.inflight)}${other}`;
	} else {
		loadSummary = `${text.idle}${other}`;
	}
	const right2 = `${theme.fg("dim", text.load)}${theme.fg("text", loadSummary)}`;

	if (width >= 76) {
		const maxLeft = Math.max(visibleWidth(left1), visibleWidth(left2));
		const rightW = Math.max(visibleWidth(right1), visibleWidth(right2));
		const colWidth = Math.max(maxLeft + 2, Math.min(width - rightW - 1, Math.floor(width * 0.52)));
		return [
			truncateToWidth(padLabel(left1, colWidth) + right1, width, "…"),
			truncateToWidth(padLabel(left2, colWidth) + right2, width, "…"),
		];
	}
	const r1 = `${left1}${theme.fg("dim", " · ")}${right1}`;
	const r2 = `${left2}${theme.fg("dim", " · ")}${right2}`;
	return [truncateToWidth(r1, width, "…"), truncateToWidth(r2, width, "…")];
}

function formatProviderCardLines(overview: UsageOverview, width: number, now: number): string[] {
	const text = interfaceText().reports.dashboard;
	const authWords = authLabels();
	if (overview.accounts.length === 0) {
		return [theme.fg("dim", text.noCredentials)];
	}

	const sorted = overview.accounts.map((account) => dashboardAccount(account, now)).sort((a, b) => a.rank - b.rank);
	const result: string[] = [];
	const quiet: string[] = [];
	for (const { account, snapshot, windows, limit, totalInflight, rank } of sorted) {
		if (rank === 4) {
			quiet.push(`${account.displayName} (${authWords[account.auth] ?? account.auth})`);
			continue;
		}
		if (result.length > 0) result.push("");
		const bullet = account.active
			? theme.fg("accent", "●")
			: rank === 2
				? theme.fg("warning", "▲")
				: theme.fg("dim", "○");
		const authLabel = authWords[account.auth] ?? account.auth;
		const planText = snapshot?.plan ? `${snapshot.plan} · ${authLabel}` : authLabel;
		const planOrAuth = theme.fg("dim", account.accountLabel ? `${account.accountLabel} · ${planText}` : planText);
		const leftHeader = `  ${bullet} ${theme.bold(account.displayName)} ${planOrAuth}`;

		const badges: string[] = [];
		if (totalInflight > 0) {
			badges.push(text.inFlight(totalInflight));
		}
		if (snapshot?.resetCredits !== undefined && snapshot.resetCredits > 0) {
			badges.push(text.resetsEarned(snapshot.resetCredits));
		}
		if (account.fetch.kind === "pending") {
			badges.push(theme.fg("dim", text.refreshing));
		} else if (account.fetch.kind === "failed") {
			badges.push(theme.fg("warning", text.fetchFailed));
		}
		if (snapshot) {
			const age = now - snapshot.observedAt;
			badges.push(
				age > USAGE_STALE_AFTER_MS
					? theme.fg("warning", text.stale(span(age)))
					: theme.fg("dim", text.ago(span(age))),
			);
		}
		const rightHeader = badges.join(theme.fg("dim", " · "));

		const leftW = visibleWidth(leftHeader);
		const rightW = visibleWidth(rightHeader);
		if (rightW > 0 && leftW + rightW + 2 <= width) {
			const gap = " ".repeat(width - leftW - rightW);
			result.push(`${leftHeader}${gap}${rightHeader}`);
		} else if (rightW > 0) {
			result.push(truncateToWidth(`${leftHeader}  ${rightHeader}`, width, "…"));
		} else {
			result.push(truncateToWidth(leftHeader, width, "…"));
		}

		if (windows.length > 0) {
			const labelWidth = Math.min(24, Math.max(0, ...windows.map((w) => visibleWidth(w.label))));
			for (const w of windows) {
				const label = theme.fg("text", padLabel(w.label, labelWidth));
				const tone = percentTone(w.usedPercent);
				const bar = tone(filledBar(w.usedPercent));
				const percentStr = tone(`${Math.round(w.usedPercent)}%`.padStart(4));
				const resetStr = w.resetsAt !== undefined ? theme.fg("dim", `  ↻ ${span(w.resetsAt - now)}`) : "";
				const detailStr = w.detail ? theme.fg("dim", `  ${w.detail}`) : "";
				result.push(`    ${label}  ${bar} ${percentStr}${resetStr}${detailStr}`);
			}
		}

		if (limit) {
			result.push(
				`    ${theme.fg("warning", text.limitedUntil(clock(limit.until), limit.reason.replace(/_/g, " "), span(limit.until - now)))}`,
			);
		}
		if (snapshot?.limitReached) {
			result.push(`    ${theme.fg("warning", text.limitReached(snapshot.limitReached))}`);
		}
		if (snapshot?.balance) {
			result.push(`    ${theme.fg("text", snapshot.balance)}`);
		}
		for (const detail of snapshot?.details ?? []) {
			result.push(`    ${theme.fg("dim", detail)}`);
		}
		if (account.fetch.kind === "failed" && !snapshot) {
			result.push(`    ${theme.fg("warning", text.usageUnavailable(account.fetch.error))}`);
		}
	}

	if (quiet.length > 0) {
		if (result.length > 0) result.push("");
		const list = quiet.join(" · ");
		result.push(`  ${theme.fg("dim", text.otherCredentials)}   ${theme.fg("dim", list)}`);
	}

	return result;
}

export function formatCostBreakdownLines(overview: UsageOverview, width: number): string[] {
	const text = interfaceText().reports.dashboard;
	const session = overview.session;
	const total = Math.max(0, session.costUsd);
	const s1Cost = overview.taskMetrics?.systemOneCostUsd ?? 0;
	const brainDirectCost = Math.max(0, sessionRootCost(session) - s1Cost);
	const sharePct = (val: number) => (total > 0 ? Math.round((val / total) * 100) : 0);
	const sums = text.costBreakdownSums(
		dollars(total),
		dollars(overview.today.costUsd),
		dollars(overview.today.rootCostUsd ?? 0),
		dollars(overview.today.subagentCostUsd),
		dollars(overview.today.icmCostUsd),
	);
	const lines: string[] = [
		`  ${theme.fg("accent", "◆")} ${theme.bold(text.costBreakdownTitle)} ${theme.fg("dim", sums)}`,
	];
	if (session.reportedCostUsd !== undefined)
		lines.push(
			theme.fg(
				"dim",
				text.recorded(dollars(session.reportedCostUsd), `${session.costEstimate ? "~" : ""}${dollars(total)}`),
			),
		);
	if (session.costEstimate || overview.today.costEstimate) lines.push(theme.fg("dim", text.estimatesNote));
	else if (session.subscription) lines.push(theme.fg("dim", text.subscriptionNote));
	if (session.unresolvedUsageRequests || session.usageAccountingIncomplete)
		lines.push(theme.fg("warning", interfaceText().reports.cost.unresolvedUsage(session.unresolvedUsageRequests)));
	if (session.apiEquivalentPartial)
		lines.push(
			theme.fg("warning", text.partialTotal(session.modelUnknownTokens ?? 0, session.modelUnknownOperations ?? 0)),
		);
	if (overview.today.apiEquivalentPartial)
		lines.push(theme.fg("warning", text.todayPartial(overview.today.modelUnknownTokens ?? 0)));
	const buckets: Array<{ label: string; cost: number; detail?: string }> = [
		{
			label: text.bucketRoot,
			cost: brainDirectCost,
			...(overview.taskMetrics ? { detail: text.rounds(overview.taskMetrics.totalRounds) } : {}),
		},
		{ label: text.bucketSubagents, cost: session.subagentCostUsd },
		...(session.icmCostUsd > 0 ? [{ label: text.bucketIcm, cost: session.icmCostUsd }] : []),
		...(s1Cost > 0
			? [
					{
						label: text.bucketSystemOne,
						cost: s1Cost,
						detail: text.evals(overview.taskMetrics?.systemOneReports ?? 0),
					},
				]
			: []),
	];
	const labelW = Math.max(20, ...buckets.map((b) => visibleWidth(b.label)));
	const costW = Math.max(0, ...buckets.map((b) => visibleWidth(dollars(b.cost))));
	for (const bucket of buckets) {
		const pct = sharePct(bucket.cost);
		const bar = theme.fg("muted", filledBar(pct));
		const pctStr = `${pct}%`.padStart(4);
		const costStr = dollars(bucket.cost).padStart(costW);
		const detail = bucket.detail ? theme.fg("dim", `  (${bucket.detail})`) : "";
		lines.push(
			`    ${theme.fg("text", padLabel(bucket.label, labelW))}  ${bar} ${theme.fg("muted", pctStr)}  ${theme.fg("text", costStr)}${detail}`,
		);
	}
	const models = overview.taskMetrics?.models ?? [];
	if (models.length > 0) {
		const modelParts = models
			.slice(0, 5)
			.map((m) =>
				text.modelEntry(m.model, m.role, dollars(m.costUsd), m.calls, m.role === "subagent", tokens(m.tokens)),
			);
		lines.push(
			truncateToWidth(
				`    ${theme.fg("dim", text.models)} ${theme.fg("muted", modelParts.join(" · "))}`,
				width,
				"…",
			),
		);
	}
	return lines.map((line) => truncateToWidth(line, Math.max(1, width), "…"));
}

export function formatTaskMetricsLines(overview: UsageOverview, width: number): string[] {
	const text = interfaceText().reports.dashboard;
	const tm = overview.taskMetrics;
	if (!tm || (tm.tasks.length === 0 && tm.unassignedCostUsd === 0)) return [];
	const counts = text.taskCounts(tm.tasks.length, tm.totalRounds, tm.totalToolCalls);
	const lines: string[] = [`  ${theme.fg("accent", "◆")} ${theme.bold(text.taskTitle)} ${theme.fg("dim", counts)}`];
	const recent = [...tm.tasks].reverse().slice(0, 5);
	if (tm.unassignedCostUsd > 0) lines.push(theme.fg("dim", text.unassigned(dollars(tm.unassignedCostUsd))));
	lines.push(theme.fg("dim", text.activeNote));
	for (const task of recent) {
		const glyph =
			task.status === "completed"
				? theme.fg("success", "✓")
				: task.status === "active"
					? theme.fg("accent", "●")
					: task.status === "blocked"
						? theme.fg("warning", "▲")
						: theme.fg("dim", "○");
		const stepsStr =
			task.stepsTotal !== undefined && task.stepsCompleted !== undefined
				? text.taskSteps(task.stepsCompleted, task.stepsTotal)
				: "";
		const costStr = text.taskCost(
			dollars(task.totalCostUsd),
			dollars(task.rootCostUsd),
			dollars(task.subagentCostUsd),
			task.icmCostUsd > 0 ? dollars(task.icmCostUsd) : undefined,
		);
		const statsLine = `⏱ ${task.timingEstimated ? "~" : ""}${text.taskStats(span(task.activeMs), span(task.wallMs), task.rounds, task.toolCalls, stepsStr, tokens(task.tokens), costStr)}`;
		lines.push(
			truncateToWidth(`    ${glyph} ${theme.bold(task.title)} ${theme.fg("dim", `[${task.status}]`)}`, width, "…"),
		);
		lines.push(truncateToWidth(`      ${theme.fg("muted", statsLine)}`, width, "…"));
		const clocks = [
			task.goalActiveMs === undefined ? undefined : text.goalAccounted(span(task.goalActiveMs)),
			task.workerActiveMs === undefined ? undefined : text.workerActive(span(task.workerActiveMs)),
			task.unresolvedTimedOperations ? text.unresolvedIntervals(task.unresolvedTimedOperations) : undefined,
		].filter(Boolean);
		if (clocks.length) lines.push(truncateToWidth(`      ${theme.fg("dim", clocks.join(" · "))}`, width, "…"));
	}
	return lines;
}

export interface UsageDashboardOptions {
	onDispose?(): void;
	overview: UsageOverview;
	canRedeemReset: boolean;
	now?: () => number;
	maxRows?: () => number;
	onAction(action: UsageDashboardAction): void;
	requestRender?: () => void;
}

export class UsageDashboardComponent implements Component {
	private overview: UsageOverview;
	private canRedeemReset: boolean;
	private readonly options: UsageDashboardOptions;
	private readonly now: () => number;
	private readonly maxRows: () => number;
	private readonly frame = new CardFrame();

	constructor(options: UsageDashboardOptions) {
		this.options = options;
		this.overview = options.overview;
		this.canRedeemReset = options.canRedeemReset;
		this.now = options.now ?? Date.now;
		this.maxRows = options.maxRows ?? (() => 40);
	}

	update(overview: UsageOverview, canRedeemReset?: boolean): void {
		this.overview = overview;
		if (canRedeemReset !== undefined) {
			this.canRedeemReset = canRedeemReset;
		}
	}

	dispose(): void {
		this.options.onDispose?.();
	}

	invalidate(): void {}

	handleInput(data: string): void {
		const keys = getKeybindings();
		if (this.frame.scroll(data, true)) {
			this.options.requestRender?.();
		} else if (matchesKey(data, "r") || matchesKey(data, "shift+r")) this.options.onAction("refresh");
		else if ((matchesKey(data, "x") || matchesKey(data, "shift+x")) && this.canRedeemReset)
			this.options.onAction("reset");
		else if (
			keys.matches(data, "tui.select.cancel") ||
			keys.matches(data, "tui.select.confirm") ||
			matchesKey(data, "q") ||
			matchesKey(data, "shift+q")
		)
			this.options.onAction("close");
	}

	render(width: number): string[] {
		const inner = Math.max(1, width - 4);
		const now = this.now();

		const total = this.maxRows();
		const budget = Math.max(6, Math.min(26, Math.floor(total * 0.68), total - 8));

		const text = interfaceText().reports.dashboard;
		const costLines = formatCostBreakdownLines(this.overview, inner);
		const taskLines = formatTaskMetricsLines(this.overview, inner);
		const providerLines = formatProviderCardLines(this.overview, inner, now);
		const content = [...costLines, ...(taskLines.length > 0 ? ["", ...taskLines] : []), "", ...providerLines];
		const hints = [
			text.scrollHint,
			text.refreshHint,
			...(this.canRedeemReset ? [text.redeemHint] : []),
			text.closeHint,
		].join(" · ");
		return this.frame.render(width, {
			title: theme.bold(theme.fg("text", text.title)),
			updated: text.updated(clock(this.overview.at)),
			pinned: formatKpiRows(this.overview, inner),
			rows: content,
			bodyRows: Math.max(1, Math.min(content.length, budget - 5)),
			hints,
		});
	}
}
