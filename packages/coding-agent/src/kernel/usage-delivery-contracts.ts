/** Pure L0 usage-delivery, completion-accounting, and summary-spend journal ports for L2A consumers. */

import type { Api, Model, ProviderResponseObserver, ProviderResponseTicket } from "@caupulican/pi-ai";
import {
	type AccountingOrigin,
	type ModelBilling,
	RequestSpendBudget,
	RequestSpendRefusal,
	type SemanticUsageLedgerIdentity,
	type SpendBilling,
} from "./cost-contracts.ts";
import type {
	CompletionUsageRoute,
	MaintenanceUsageRoute,
	SystemOneUsageRoute,
	TypeSafeUsageReceipt,
} from "./decision/receipt-contract.ts";
import type { AgentLoopConfig } from "./loop-config.ts";

export type {
	AccountingOrigin,
	CompletionUsageRoute,
	MaintenanceUsageRoute,
	ModelBilling,
	SemanticUsageLedgerIdentity,
	SpendBilling,
	SystemOneUsageRoute,
	TypeSafeUsageReceipt,
};
export { RequestSpendBudget, RequestSpendRefusal };

/** Original-session spending for one durable family of operations and one exact operation. */
export interface SemanticOperationSpending {
	readonly totalUsd: number;
	readonly operationUsd: number;
	/** Unknown charges or an unreadable baseline prevent admission of more spending. */
	readonly unresolved: boolean;
}

/** Minimal structural surface of `SessionSemanticUsageDelivery` consumed by L2A (`core/memory`, `core/compaction`). */
export interface SessionSemanticUsageDeliveryContract {
	captureOrigin(): AccountingOrigin;
	summarySpendIdentity(): SemanticUsageLedgerIdentity;
	spending(
		operationPrefix: string,
		operationId: string,
		counts?: (spend: { readonly provider: string; readonly model: string }) => boolean,
	): SemanticOperationSpending;
	subscribeSpending(listener: () => void): () => void;
	reportUnresolvedRequest(requestId: string): void;
}

/** Settlement outcome reported by a physical completion response ticket. */
export interface CompletionAccountingSettlement {
	readonly error?: Error;
	readonly measuredCostUsd?: number;
	readonly undispatched?: boolean;
}

export interface SummaryAccountingHook {
	receiptId: string;
	observedAtMs(): number | undefined;
	admitPhysical(): void;
	markUndispatched?(): void;
	readonly metered?: boolean;
}

/** Narrow structural interface for `BoundedCompletionUsage` (from `core/cost/bounded-completion-usage.ts`). */
export interface BoundedCompletionUsageContract extends ProviderResponseObserver {
	assertHealthy(): void;
	assertDispatchHealthy(): void;
	requestHooks(
		assertCurrent?: () => void,
	): Required<Pick<AgentLoopConfig, "requestPreflight" | "requestGuard" | "providerResponseObserver">>;
	release(): void;
}

/** Narrow structural interface for `CompletionResponseUsage` (from `core/cost/completion-response-usage.ts`). */
export interface CompletionResponseUsageContract extends ProviderResponseObserver {
	assertAvailable(): void;
	assertNoFailure(): void;
	assertHealthy(): void;
	retireDeferredUndispatched(receiptId: string): void;
	begin(
		model: Model<Api>,
		signal?: AbortSignal,
		onSettlement?: (settlement: CompletionAccountingSettlement) => boolean | undefined,
		summaryAccounting?: SummaryAccountingHook,
	): ProviderResponseTicket;
	release(): void;
}

export type SummarySpendReceiptRead =
	| {
			readonly kind: "known";
			readonly costUsd: number;
			readonly observedAtMs: number;
			readonly summarySpendPending: boolean;
			/** The model the receipt's summary ran on, as the receipt names it; a read that names none is counted as metered. */
			readonly provider?: string;
			readonly model?: string;
	  }
	| { readonly kind: "unresolved" | "missing" | "unknown"; readonly reason?: string }
	| { readonly kind: "undispatched" };

/** Port supplying concrete L3 `core/cost/*` runtime constructors and journal helpers without upward edges. */
export interface UsageDeliveryRuntimePort {
	createBoundedCompletionUsage(
		owner: SessionSemanticUsageDeliveryContract,
		route: MaintenanceUsageRoute,
		budget: number | RequestSpendBudget,
		maxResponses: number,
		origin?: AccountingOrigin,
	): BoundedCompletionUsageContract;
	createCompletionResponseUsage(
		owner: SessionSemanticUsageDeliveryContract,
		route: CompletionUsageRoute,
		maxResponses: number,
		origin?: AccountingOrigin,
		spending?: RequestSpendBudget,
	): CompletionResponseUsageContract;
	isCompletionAccountingAdmissionError(error: unknown): boolean;
	isCompletionUsagePending(error: unknown): boolean;
	readSummarySpendReceipt(
		identity: SemanticUsageLedgerIdentity,
		receiptId: string,
		billing?: SpendBilling,
	): SummarySpendReceiptRead;
	acknowledgeSummarySpend(identity: SemanticUsageLedgerIdentity, receiptId: string, billing?: SpendBilling): void;
	cancelUndispatchedSummarySpend(identity: SemanticUsageLedgerIdentity, receiptId: string): void;
	requestSummarySpendRecovery(identity: SemanticUsageLedgerIdentity, receiptId: string): void;
	markUndispatchedSummarySpend(identity: SemanticUsageLedgerIdentity, receiptId: string): void;
}

let registeredPort: UsageDeliveryRuntimePort | undefined;

/** Register the L3 `core/cost/*` runtime adapter implementing {@link UsageDeliveryRuntimePort}. */
export function registerUsageDeliveryRuntimePort(port: UsageDeliveryRuntimePort): void {
	registeredPort = port;
}

export function getUsageDeliveryRuntimePort(): UsageDeliveryRuntimePort {
	if (!registeredPort) {
		throw new Error(
			"Usage delivery runtime port is not registered (bind core/cost/* via registerUsageDeliveryRuntimePort).",
		);
	}
	return registeredPort;
}
