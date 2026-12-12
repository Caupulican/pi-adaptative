import type { Usage } from "@caupulican/pi-ai";
import { resolveCatalogPricing } from "@caupulican/pi-ai/models";
import { calculateCost } from "@caupulican/pi-ai/usage";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import { type SessionEntryUsageComponent, validateUsageComponents } from "../../kernel/usage.ts";
import type { UsageComponent } from "../../kernel/usage-components.ts";
import type { MaintenanceUsageRoute, SystemOneUsageRoute } from "../review/system-one-review-port.ts";
import type { AccountingOrigin } from "./accounting-evidence.ts";

export const SPAWNED_USAGE_CUSTOM_TYPE = "spawned_usage";
export const SEMANTIC_USAGE_CUSTOM_TYPE = "semantic_usage";
/**
 * The label of a bot session's charge to the main session (`BotTurnAccounting`): the only reports whose `from` and
 * `through` are read as a charged range. Reserved: an extension's usage report cannot carry it (`reportSpawnedUsage`).
 */
export const BOT_SESSION_USAGE_LABEL = "bot-session";

export function isMaintenanceUsageRoute(route: SystemOneUsageRoute | undefined): route is MaintenanceUsageRoute {
	return (
		route === "compaction" ||
		route === "branch_summary" ||
		route === "proactivity" ||
		route === "knowledge_collection" ||
		route === "routine_intake"
	);
}

/** A recorded charge can be known while its model-specific API equivalent remains unattributable. */
export function hasUnknownUsageModel(usage: Usage, provider?: string, model?: string): boolean {
	return usage.totalTokens > 0 && (!provider || !model);
}

export interface SpawnedUsageReport {
	/** Cumulative child usage, including that child's already-rolled-up descendants. */
	usage: Usage;
	usageComponents?: readonly UsageComponent[];
	label?: string;
	model?: string;
	provider?: string;
	goalId?: string;
	origin?: AccountingOrigin;
	costBasis?: "response";
	sourceSessionId?: string;
	/**
	 * The instance of the source session's file the report's range reads (a bot session's: its header's creation time),
	 * for a source that charges ranges: a file created again under the same session id starts its usage at zero, so its
	 * ranges are another source's. A bot session's report without it (an earlier build's) charges its range under the
	 * session alone (`legacyChargedRangeSource`).
	 */
	sourceInstance?: string;
	/**
	 * The source session's cumulative usage the report's range starts at, beside `through`: a reader sums the reports of
	 * one source that carry both as the union of their ranges (`ChargedRanges`), so a range recorded twice counts once.
	 */
	from?: Usage;
	/**
	 * The source session's cumulative usage the report's range ends at, for a source that charges ranges of its cumulative
	 * usage (a bot's session, `BotTurnAccounting`): how far the parent holds its charges, read back when the source's own
	 * record of them is lost.
	 */
	through?: Usage;
	/**
	 * When the report was first recorded (ISO time), for a report that may be recorded again in another session file (a
	 * bot's charge, delivered again to the root that answers after a reopen): the day it counts on, in every file.
	 */
	recordedAt?: string;
	/**
	 * The part of the report's cost that is metered spend, in dollars, fixed when it was charged (a bot's charge,
	 * `BotChargeReport.meteredUsd`): its source may run on a subscription while its workers spend metered, so its model does
	 * not say it. Absent on a report that names its spend by its model alone, and on one an earlier build recorded.
	 */
	meteredUsd?: number;
	/**
	 * The model the report's spend ran on, when it is not the one `provider` and `model` name: a worker's usage receipt
	 * names the model its contract assigned (what earlier builds name and match a receipt delivered again by), and this
	 * names the model the receipt was recorded on, a failover's (`WorkerUsageReceiptDelivery`). Earlier builds ignore it.
	 */
	ranOn?: { readonly provider: string; readonly model: string };
	/** Stable idempotency identity for retry-safe ingestion. */
	reportId?: string;
}

/** The model a spawned report's spend ran on: the one it names it ran on (`ranOn`), else the one it names. */
export function spawnedReportModel(report: SpawnedUsageReport): { provider?: string; model?: string } {
	const ranOn = report.ranOn as unknown;
	if (
		ranOn !== null &&
		typeof ranOn === "object" &&
		typeof (ranOn as { provider?: unknown }).provider === "string" &&
		typeof (ranOn as { model?: unknown }).model === "string"
	)
		return { provider: (ranOn as { provider: string }).provider, model: (ranOn as { model: string }).model };
	return {
		...(typeof report.provider === "string" ? { provider: report.provider } : {}),
		...(typeof report.model === "string" ? { model: report.model } : {}),
	};
}

export function getSpawnedUsageComponents(
	report: SpawnedUsageReport,
	timestamp: string,
): readonly SessionEntryUsageComponent[] {
	if (report.usageComponents !== undefined) return validateUsageComponents(report.usage, report.usageComponents);
	return [
		{
			sourceId: report.reportId ?? timestamp,
			timestamp,
			usage: report.usage,
			...spawnedReportModel(report),
		},
	];
}

/**
 * Preserve recorded charges. Historical Antigravity entries lacked catalog pricing; only an exact
 * provider/model identity permits reconstructing their API-equivalent estimate. Cumulative worker
 * reports can contain several models, so their aggregate tokens must never be repriced as one model.
 */
export interface EffectiveEntryCost {
	total: number;
	reportedTotal: number;
	estimated: boolean;
	pricingComplete: boolean;
}

export function resolveEffectiveEntryCost(
	usage: Usage | undefined,
	options?: {
		model?: string;
		provider?: string;
		kind?: "own" | "spawned" | "semantic";
		perResponse?: boolean;
		costStatus?: "catalog_priced" | "unpriced";
		priceKnown?: true;
	},
): EffectiveEntryCost | undefined {
	const rawTotal = usage?.cost?.total;
	if (typeof rawTotal !== "number" || !Number.isFinite(rawTotal) || rawTotal < 0 || !usage) return undefined;
	if (
		![usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens].every(
			(value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
		)
	)
		return undefined;
	const singleModel = options?.kind !== "spawned" || options.perResponse === true;
	const catalog =
		rawTotal === 0 && singleModel && options?.model && options.provider
			? resolveCatalogPricing(options.provider, options.model)
			: undefined;
	const billedTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	const allTokensCovered = usage.totalTokens <= billedTokens;
	const noTokens = billedTokens === 0 && usage.totalTokens === 0;
	const catalogTotal = catalog ? calculateCost(catalog, { ...usage, cost: { ...usage.cost } }).total : undefined;
	const canReconstruct = options?.provider === "google-antigravity" || options?.costStatus === "unpriced";
	const total = canReconstruct && catalogTotal !== undefined ? catalogTotal : rawTotal;
	const supportedEstimate = catalog !== undefined && !catalog.costDefaulted && allTokensCovered;
	return {
		total,
		reportedTotal: rawTotal,
		estimated:
			total !== rawTotal ||
			usage.cost.estimate === "base-rates" ||
			(options?.provider === "google-antigravity" && (rawTotal > 0 || !singleModel)),
		pricingComplete:
			rawTotal > 0 ||
			noTokens ||
			options?.priceKnown === true ||
			options?.costStatus === "catalog_priced" ||
			(supportedEstimate && (canReconstruct || catalogTotal === 0)),
	};
}

export function resolveOwnEntryCost({ usage, model, provider }: SessionEntryUsageComponent) {
	return resolveEffectiveEntryCost(usage, { model, provider, kind: "own" });
}

/** One shared pricing rule for cumulative receipts and their conserved per-response components. */
export function resolveSpawnedUsageComponents(
	report: SpawnedUsageReport,
	timestamp: string,
): {
	part: SessionEntryUsageComponent;
	cost: EffectiveEntryCost;
}[] {
	return getSpawnedUsageComponents(report, timestamp).flatMap((part) => {
		const cost = resolveEffectiveEntryCost(part.usage, {
			model: part.model,
			provider: part.provider,
			kind: "spawned",
			perResponse: report.costBasis === "response" || report.usageComponents !== undefined,
		});
		return cost ? [{ part, cost }] : [];
	});
}

export interface SemanticUsageReport {
	/** Explicit model rates were known before dispatch, including configured models outside the catalog. */
	readonly priceKnown?: true;
	readonly responseTimestamp?: string;
	readonly summaryAccounting?: { readonly observedAtMs: number };
	readonly origin?: AccountingOrigin;
	/** One provider response, including a retry response, priced against its exact catalog identity. */
	usage: Usage;
	provider: string;
	model: string;
	attempt: number;
	/** Stable idempotency identity for retry-safe aggregation. */
	reportId: string;
	costStatus?: "catalog_priced" | "unpriced";
	/** Absent for a System One review; set for the routes that are not one (see SystemOneUsageRoute). */
	route?: SystemOneUsageRoute;
}

/** Archived direct tool usage has no proven retry ordinal. */
export type RecoveredDirectUsageReport = Omit<SemanticUsageReport, "attempt"> & {
	readonly costBasis: "direct";
	readonly modelProvenance?: "request-bound";
};
export type SemanticAccountingReport = SemanticUsageReport | RecoveredDirectUsageReport;

/** History summaries retain background attribution even when recorded as semantic responses. */
export function semanticUsageRole({ route }: SemanticAccountingReport) {
	return route === "history_summary" ? "icm" : isMaintenanceUsageRoute(route) ? "root" : "system_one";
}

/** One validated projection for every semantic-cost reader. */
export function resolveSemanticUsageEntry(entry: SessionEntry):
	| {
			report: SemanticAccountingReport;
			cost: EffectiveEntryCost;
	  }
	| undefined {
	if (entry.type !== "custom" || entry.customType !== SEMANTIC_USAGE_CUSTOM_TYPE) return undefined;
	const report = entry.data as SemanticAccountingReport | undefined;
	if (!report?.reportId) return undefined;
	const cost = resolveSemanticUsageCost(report);
	return cost ? { report, cost } : undefined;
}

export function resolveSemanticUsageCost(report: SemanticAccountingReport) {
	return resolveEffectiveEntryCost(report.usage, {
		model: report.model,
		provider: report.provider,
		kind: "semantic",
		costStatus: report.costStatus,
		priceKnown: report.priceKnown,
	});
}

/**
 * The one mapping from a semantic evaluation receipt to the session's usage record, so the reviewer's usage sink and
 * the retry of an unrecorded receipt write the identical entry (aggregation dedupes by `reportId`).
 */
export function semanticUsageReportOf(receipt: {
	priceKnown?: true;
	responseTimestamp?: string;
	summaryAccounting?: { readonly observedAtMs: number };
	origin?: AccountingOrigin;
	receiptId: string;
	provider: string;
	model: string;
	attempt: number;
	usage: Usage;
	costStatus?: SemanticUsageReport["costStatus"];
	route?: SystemOneUsageRoute;
}): SemanticUsageReport {
	return {
		...(receipt.priceKnown === true ? { priceKnown: true } : {}),
		...(receipt.responseTimestamp ? { responseTimestamp: receipt.responseTimestamp } : {}),
		...(receipt.summaryAccounting ? { summaryAccounting: { ...receipt.summaryAccounting } } : {}),
		...(receipt.origin ? { origin: { ...receipt.origin } } : {}),
		reportId: receipt.receiptId,
		provider: receipt.provider,
		model: receipt.model,
		attempt: receipt.attempt,
		usage: receipt.usage,
		...(receipt.costStatus !== undefined ? { costStatus: receipt.costStatus } : {}),
		...(receipt.route !== undefined ? { route: receipt.route } : {}),
	};
}

export interface SpawnedUsageTotals {
	cost: number;
	reports: number;
}
