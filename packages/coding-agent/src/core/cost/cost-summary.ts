import type { Usage } from "@caupulican/pi-ai";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import { getSessionEntryUsageComponents } from "../../kernel/usage.ts";
import { interfaceText } from "../language/interface-text.ts";
import type { DailyUsageTotals, DailyUsageWindow } from "./daily-usage.ts";
import { createSessionReportCharges, directSessionUsage, takeSessionReport } from "./session-usage.ts";
import {
	type EffectiveEntryCost,
	hasUnknownUsageModel,
	resolveOwnEntryCost,
	resolveSemanticUsageCost,
	resolveSpawnedUsageComponents,
	type SemanticUsageReport,
	semanticUsageRole,
} from "./usage-records.ts";

export interface CurrentSessionCostTotals {
	modelUnknownTokens?: number;
	modelUnknownOperations?: number;
	apiEquivalentPartial?: boolean;
	reportedCost?: number;
	reportedOwnCost?: number;
	reportedSubagentCost?: number;
	costEstimate?: "base-rates";
	ownCost: number;
	/** Background spend: worker subagents plus the ICM history summaries below. The cost guard reads it as one total. */
	subagentCost: number;
	subagentReports: number;
	/** The ICM history-summary share of the background spend, so a display can name where the money goes. */
	historySummaryCost: number;
	historySummaryReports: number;
	currentCost: number;
}

export interface CurrentSessionCostAccumulator
	extends CurrentSessionCostTotals,
		ReturnType<typeof createSessionReportCharges> {
	directTokens: Pick<Usage, "input" | "output">;
	seenDirectReportIds: Set<string>;
}

export interface SessionCostSummary extends CurrentSessionCostTotals {
	sessionTokens?: Readonly<Pick<Usage, "input" | "output">>;
	unresolvedUsageRequests?: number;
	usageAccountingIncomplete?: true;
	todayApiEquivalentPartial?: boolean;
	todayModelUnknownTokens?: number;
	todayModelUnknownOperations?: number;
	accountingStatus?: "pending" | "unavailable";
	todayCostEstimate?: "base-rates";
	todayPending?: boolean;
	todayCost: number;
	todayReportedCost?: number;
	todayOwnCost: number;
	todaySubagentCost: number;
	/** The ICM history-summary share of `todaySubagentCost`. */
	todayHistorySummaryCost: number;
	todayWindow: DailyUsageWindow;
	todayRollover: "local-midnight";
}

function recordCost(
	totals: CurrentSessionCostTotals,
	{ usage, provider, model }: { usage: Usage; provider?: string; model?: string },
	cost: EffectiveEntryCost | undefined,
	role: "subagent" | ReturnType<typeof semanticUsageRole>,
): void {
	if (!cost) return;
	if (role === "subagent" || role === "icm") {
		totals.subagentCost += cost.total;
		totals.reportedSubagentCost = (totals.reportedSubagentCost ?? 0) + cost.reportedTotal;
		totals.subagentReports++;
		if (role === "icm") {
			totals.historySummaryCost += cost.total;
			totals.historySummaryReports++;
		}
	} else {
		totals.ownCost += cost.total;
		totals.reportedOwnCost = (totals.reportedOwnCost ?? 0) + cost.reportedTotal;
	}
	if (cost.estimated) totals.costEstimate = "base-rates";
	if (!cost.pricingComplete) totals.apiEquivalentPartial = true;
	if (!hasUnknownUsageModel(usage, provider, model)) return;
	totals.modelUnknownTokens = (totals.modelUnknownTokens ?? 0) + usage.totalTokens;
	totals.modelUnknownOperations = (totals.modelUnknownOperations ?? 0) + 1;
	totals.apiEquivalentPartial = true;
}

function sumCosts<T extends CurrentSessionCostTotals>(totals: T): T {
	totals.currentCost = totals.ownCost + totals.subagentCost;
	totals.reportedCost = (totals.reportedOwnCost ?? 0) + (totals.reportedSubagentCost ?? 0);
	return totals;
}

export function createCurrentSessionCostAccumulator(): CurrentSessionCostAccumulator {
	return {
		reportedCost: 0,
		reportedOwnCost: 0,
		reportedSubagentCost: 0,
		ownCost: 0,
		subagentCost: 0,
		subagentReports: 0,
		historySummaryCost: 0,
		historySummaryReports: 0,
		currentCost: 0,
		directTokens: { input: 0, output: 0 },
		seenDirectReportIds: new Set(),
		...createSessionReportCharges(),
	};
}

export function accumulateCurrentSessionCostsFromEntries(
	accumulator: CurrentSessionCostAccumulator,
	entries: readonly SessionEntry[],
): CurrentSessionCostAccumulator {
	for (const entry of entries) {
		const direct = directSessionUsage(entry, accumulator.seenDirectReportIds);
		if (direct) {
			accumulator.directTokens.input += direct.input;
			accumulator.directTokens.output += direct.output;
		}
		const charge = takeSessionReport(entry, accumulator);
		if (charge?.kind === "semantic") {
			recordCost(accumulator, charge.report, charge.cost, semanticUsageRole(charge.report));
		} else if (charge?.kind === "receipt") {
			// A receipt is charged as received, with no price inferred from tokens.
			const cost = charge.receipt.costUsd ?? 0;
			if (charge.receipt.costUsd === undefined) accumulator.apiEquivalentPartial = true;
			accumulator.subagentCost += cost;
			accumulator.reportedSubagentCost = (accumulator.reportedSubagentCost ?? 0) + cost;
			accumulator.subagentReports++;
		} else if (charge?.kind === "spawned") {
			for (const { part, cost } of resolveSpawnedUsageComponents(charge.report, entry.timestamp))
				recordCost(accumulator, part, cost, "subagent");
		} else {
			for (const part of getSessionEntryUsageComponents(entry))
				recordCost(accumulator, part, resolveOwnEntryCost(part), "root");
		}
	}
	return sumCosts(accumulator);
}

export function aggregateCurrentSessionCostsFromEntries(entries: readonly SessionEntry[]): CurrentSessionCostTotals {
	const {
		directTokens: _directTokens,
		seenDirectReportIds: _seenDirectReportIds,
		seenSubagentReportIds: _seenSubagentReportIds,
		seenSemanticReportIds: _seenSemanticReportIds,
		chargedRanges: _chargedRanges,
		...totals
	} = accumulateCurrentSessionCostsFromEntries(createCurrentSessionCostAccumulator(), entries);
	return totals;
}

/**
 * The current totals plus the held reports the ledger does not carry yet. Read-only: the accumulator and its seen set
 * stay as they are, so a report counts once whether its ledger row arrives before or after this projection.
 */
export function projectPendingSemanticCost(
	accumulator: CurrentSessionCostAccumulator,
	pending: readonly SemanticUsageReport[],
	overflow?: { readonly usage: Usage; readonly reports: number },
): CurrentSessionCostTotals {
	const totals = copyCurrentCosts(accumulator);
	for (const report of pending) {
		if (accumulator.seenSemanticReportIds.has(report.reportId)) continue;
		recordCost(totals, report, resolveSemanticUsageCost(report), semanticUsageRole(report));
	}
	// Paid history spend the bounded journal had no room for is live background spend.
	const cost = overflow?.usage?.cost?.total;
	if (overflow && typeof cost === "number" && Number.isFinite(cost)) {
		totals.reportedSubagentCost = (totals.reportedSubagentCost ?? 0) + cost;
		totals.subagentCost += cost;
		totals.subagentReports += overflow.reports;
		totals.historySummaryCost += cost;
		totals.historySummaryReports += overflow.reports;
		if (overflow.usage.cost.estimate === "base-rates") totals.costEstimate = "base-rates";
	}
	return sumCosts(totals);
}

function copyCurrentCosts(currentSource: CurrentSessionCostTotals): CurrentSessionCostTotals {
	return {
		modelUnknownTokens: currentSource.modelUnknownTokens,
		modelUnknownOperations: currentSource.modelUnknownOperations,
		apiEquivalentPartial: currentSource.apiEquivalentPartial,
		reportedCost: currentSource.reportedCost ?? currentSource.currentCost,
		reportedOwnCost: currentSource.reportedOwnCost ?? currentSource.ownCost,
		reportedSubagentCost: currentSource.reportedSubagentCost ?? currentSource.subagentCost,
		...(currentSource.costEstimate ? { costEstimate: currentSource.costEstimate } : {}),
		ownCost: currentSource.ownCost,
		subagentCost: currentSource.subagentCost,
		subagentReports: currentSource.subagentReports,
		historySummaryCost: currentSource.historySummaryCost,
		historySummaryReports: currentSource.historySummaryReports,
		currentCost: currentSource.currentCost,
	};
}

export function createSessionCostSummary(args: {
	entries?: readonly SessionEntry[];
	dailyTotals: DailyUsageTotals;
	todayWindow: DailyUsageWindow;
	currentTotals?: CurrentSessionCostTotals;
}): SessionCostSummary {
	const currentSource = args.currentTotals ?? aggregateCurrentSessionCostsFromEntries(args.entries ?? []);
	return {
		...copyCurrentCosts(currentSource),
		todayApiEquivalentPartial: args.dailyTotals.apiEquivalentPartial,
		todayModelUnknownTokens: args.dailyTotals.modelUnknownTokens,
		todayModelUnknownOperations: args.dailyTotals.modelUnknownOperations,
		...(args.dailyTotals.costEstimate ? { todayCostEstimate: args.dailyTotals.costEstimate } : {}),
		todayCost: args.dailyTotals.totalCost,
		todayReportedCost: args.dailyTotals.reportedTotalCost ?? args.dailyTotals.totalCost,
		...(args.dailyTotals.pending ? { todayPending: true } : {}),
		todayOwnCost: args.dailyTotals.ownCost,
		todaySubagentCost: args.dailyTotals.spawnedCost,
		todayHistorySummaryCost: args.dailyTotals.historySummaryCost,
		todayWindow: args.todayWindow,
		todayRollover: "local-midnight",
	};
}

export function hasCostSummarySignal(summary: SessionCostSummary): boolean {
	return (
		summary.currentCost > 0 || summary.todayCost > 0 || summary.subagentReports > 0 || summary.todayPending === true
	);
}

export function hasSubagentCostSignal(summary: Pick<SessionCostSummary, "subagentReports" | "subagentCost">): boolean {
	return summary.subagentReports > 0 || summary.subagentCost > 0;
}

/** Background spend split by where it goes: delegated workers and bots, and the ICM history summaries. */
export interface BackgroundCostBreakdown {
	agentCost: number;
	agentReports: number;
	icmCost: number;
	icmReports: number;
}

export function backgroundCostBreakdown(
	summary: Pick<
		SessionCostSummary,
		"subagentCost" | "subagentReports" | "historySummaryCost" | "historySummaryReports"
	>,
): BackgroundCostBreakdown {
	return {
		agentCost: Math.max(0, summary.subagentCost - summary.historySummaryCost),
		agentReports: Math.max(0, summary.subagentReports - summary.historySummaryReports),
		icmCost: summary.historySummaryCost,
		icmReports: summary.historySummaryReports,
	};
}

/** The non-empty background shares, each with the label a display shows and its formatted amount. */
export function backgroundCostShares(
	summary: Pick<
		SessionCostSummary,
		"subagentCost" | "subagentReports" | "historySummaryCost" | "historySummaryReports"
	>,
	precision: number,
): { label: "AGENTS" | "ICM"; amount: string }[] {
	const { agentCost, agentReports, icmCost, icmReports } = backgroundCostBreakdown(summary);
	const shares: { label: "AGENTS" | "ICM"; amount: string }[] = [];
	if (agentReports > 0 || agentCost > 0) shares.push({ label: "AGENTS", amount: formatCost(agentCost, precision) });
	if (icmReports > 0 || icmCost > 0) shares.push({ label: "ICM", amount: formatCost(icmCost, precision) });
	return shares;
}

function formatCost(value: number, precision: number): string {
	return `$${value.toFixed(precision)}`;
}

export function formatFooterCostParts(
	summary: SessionCostSummary,
	precision = 3,
	options: { subscription?: boolean } = {},
): string[] {
	const parts: string[] = [];
	if (summary.unresolvedUsageRequests || summary.usageAccountingIncomplete)
		parts.push(interfaceText().reports.cost.unresolvedUsage(summary.unresolvedUsageRequests));
	const { agentCost, icmCost, icmReports } = backgroundCostBreakdown(summary);
	if (summary.currentCost > 0 || hasSubagentCostSignal(summary) || options.subscription) {
		parts.push(`CURRENT:${summary.costEstimate ? "~" : ""}${formatCost(summary.currentCost, precision)}`);
		parts.push(`ROOT:${summary.costEstimate ? "~" : ""}${formatCost(summary.ownCost, precision)}`);
		parts.push(`SUB:${formatCost(agentCost, precision)}`);
	}
	if (icmReports > 0 || icmCost > 0) {
		parts.push(`ICM:${formatCost(icmCost, precision)}`);
	}
	if (summary.apiEquivalentPartial) parts.push("API EQUIVALENT PARTIAL");
	if (summary.todayCost > 0 || summary.todayPending) {
		parts.push(
			`TODAY:${summary.todayCostEstimate ? "~" : ""}${formatCost(summary.todayCost, precision)}${summary.todayPending ? " (partial; updating)" : ""}`,
		);
	}
	if (summary.todayApiEquivalentPartial) parts.push("TODAY API EQUIVALENT PARTIAL");
	return parts;
}

export function formatStatusCostSummary(summary: SessionCostSummary, precision = 4): string {
	const { agentCost, icmCost, icmReports } = backgroundCostBreakdown(summary);
	const parts = [
		...(summary.unresolvedUsageRequests || summary.usageAccountingIncomplete
			? [interfaceText().reports.cost.unresolvedUsage(summary.unresolvedUsageRequests)]
			: []),
		...(summary.apiEquivalentPartial ? ["PARTIAL API EQUIVALENT (pricing or model attribution incomplete)"] : []),
		...(summary.todayApiEquivalentPartial
			? ["TODAY API EQUIVALENT PARTIAL (pricing or model attribution incomplete)"]
			: []),
		`CURRENT ${summary.costEstimate ? "~" : ""}${formatCost(summary.currentCost, precision)}${summary.costEstimate ? " (base-rate estimate)" : ""}`,
		`ROOT ${summary.costEstimate ? "~" : ""}${formatCost(summary.ownCost, precision)}`,
		`SUBAGENTS ${formatCost(agentCost, precision)} (included in CURRENT)`,
		...(icmReports > 0 || icmCost > 0 ? [`ICM ${formatCost(icmCost, precision)} (included in CURRENT)`] : []),
		`TODAY ${summary.todayCostEstimate ? "~" : ""}${formatCost(summary.todayCost, precision)}${summary.todayCostEstimate ? " (base-rate estimate)" : ""}${summary.todayPending ? " (partial; updating)" : ""}`,
	];
	return parts.join(", ");
}

export {
	computeSessionTaskAndModelMetrics,
	formatCompactTaskDuration,
	isTaskExecutionActive,
	type ModelCostBreakdownRow,
	type SessionTaskAndModelSummary,
	type TaskExecutionMetrics,
	type TaskMetricsGoalInput,
	type TaskMetricsPlanInput,
} from "./task-cost-metrics.ts";
export { resolveEffectiveEntryCost } from "./usage-records.ts";
