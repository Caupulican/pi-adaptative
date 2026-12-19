/** Pure L0 usage-receipt and semantic-response error contracts shared between `kernel/decision/`, `core/review/`, and L2A/L3 accounting consumers. */

import type { Usage } from "@caupulican/pi-ai";
import type { AccountingOrigin } from "../cost-contracts.ts";

export interface TypeSafeCostProvenance {
	readonly provider: string;
	readonly model: string;
}

export interface PricedTypeSafeUsage {
	readonly usage: Usage;
	readonly costStatus: "catalog_priced" | "unpriced";
	readonly costProvenance?: TypeSafeCostProvenance;
}

/** Where a paid response's usage is charged from. Absent is a System One review; `system_one_tool` is the root systemone tool's review (counted in the session statistics); history and maintenance routes identify their actual summary responses. */
export type MaintenanceUsageRoute =
	| "compaction"
	| "branch_summary"
	| "proactivity"
	| "knowledge_collection"
	| "routine_intake";
/** Physical completion accounting includes ICM while preserving its separate analytics category. */
export type CompletionUsageRoute = "history_summary" | MaintenanceUsageRoute;
export type SystemOneUsageRoute = "system_one_tool" | CompletionUsageRoute;

/** The priced usage record handed to the usage sink. `receiptId` is the persistence identity of one response. */
export interface TypeSafeUsageReceipt extends PricedTypeSafeUsage {
	/** Dispatch was admitted against explicit model rates, including configured models outside the catalog. */
	readonly priceKnown?: true;
	/** Actual provider response time, preserved across deferred delivery. */
	readonly responseTimestamp?: string;
	/** Exact host observation time used to recover a history-summary spend after a crash. */
	readonly summaryAccounting?: { readonly observedAtMs: number };
	readonly receiptId: string;
	readonly provider: string;
	readonly model: string;
	readonly attempt: number;
	readonly route?: SystemOneUsageRoute;
	readonly origin?: AccountingOrigin;
}

/** The persistence outcome of one paid provider response. `reportId` is identical on every persistence retry, so readers dedupe the usage by it. `payload` is retained so the persistence stage can be retried without a new provider call. `cause` is set only when `status` is `unrecorded`. */
export interface SystemOneReceipt {
	readonly status: "recorded" | "unrecorded";
	readonly reportId: string;
	readonly attempt: number;
	readonly cause?: string;
	readonly payload: TypeSafeUsageReceipt;
}

/** A semantic call can fail after receiving billable responses. Keep their identities across error boundaries. */
export class SemanticResponseError extends Error {
	readonly receipts: readonly SystemOneReceipt[];

	constructor(message: string, receipts: readonly SystemOneReceipt[], options?: ErrorOptions) {
		super(message, options);
		this.receipts = receipts;
	}
}

export function semanticFailureReceipts(error: unknown): readonly SystemOneReceipt[] {
	return error instanceof SemanticResponseError ? error.receipts : [];
}
