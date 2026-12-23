import { randomUUID } from "node:crypto";
import type { Api, Model, ProviderResponseObserver, ProviderResponseTicket } from "@caupulican/pi-ai";
import { validateProviderUsage } from "../orchestration/attempt-usage.ts";
import type { CompletionUsageRoute } from "../review/system-one-review-port.ts";
import { priceCompletedUsage } from "../review/typesafe-usage.ts";
import type { AccountingOrigin } from "./accounting-evidence.ts";
import { type RequestSpendBudget, RequestSpendRefusal } from "./request-spend-budget.ts";
import type { MaintenanceUsageLease, SessionSemanticUsageDelivery } from "./semantic-usage-delivery.ts";

/** A dispatched response whose usage could not be measured and retained. */
export class CompletionAccountingError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : "Completion usage could not be measured and retained.", { cause });
		this.name = "CompletionAccountingError";
	}
}

/** Usage custody could not be reserved before a request was dispatched. */
export class CompletionAccountingAdmissionError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : "Completion usage admission failed.", { cause });
		this.name = "CompletionAccountingAdmissionError";
	}
}

/** A logical call ended while its physical response still owns the usage reservation. */
export class CompletionUsagePending extends RequestSpendRefusal {
	constructor() {
		super("A provider response still has unsettled usage.");
		this.name = "CompletionUsagePending";
	}
}

/** Facts from one physical response, independent of its logical caller's lifetime. */
export interface CompletionAccountingSettlement {
	readonly error?: CompletionAccountingError;
	readonly measuredCostUsd?: number;
	readonly undispatched?: boolean;
}

/** Physical response ownership, independent of whether the caller has a monetary budget. */
export class CompletionResponseUsage implements ProviderResponseObserver {
	private readonly owner: SessionSemanticUsageDelivery;
	private readonly lease: MaintenanceUsageLease;
	private readonly origin: AccountingOrigin;
	private readonly route: CompletionUsageRoute;
	private readonly spending: RequestSpendBudget | undefined;
	private readonly maxResponses: number;
	private responses = 0;
	private readonly pending = new Set<string>();
	private readonly deferredCancellations = new Set<string>();
	private released = false;
	private admitting = false;
	private failure: unknown;

	constructor(
		owner: SessionSemanticUsageDelivery,
		route: CompletionUsageRoute,
		maxResponses: number,
		origin = owner.captureOrigin(),
		spending?: RequestSpendBudget,
	) {
		this.owner = owner;
		this.origin = Object.freeze({ ...origin });
		try {
			this.lease = owner.beginMaintenance(route, maxResponses, this.origin);
		} catch (error) {
			throw new CompletionAccountingAdmissionError(error);
		}
		this.route = route;
		this.maxResponses = maxResponses;
		this.spending = spending;
	}

	/** Replanning does not consume a response. Only physical dispatch transfers a reserved slot. */
	assertAvailable(): void {
		this.assertHealthy();
		if (this.released || this.responses >= this.maxResponses)
			throw new RequestSpendRefusal("Completion response allowance is closed or exhausted.");
		if (this.admitting) throw new RequestSpendRefusal("Completion request admission is already in progress.");
	}

	private releaseLeaseIfIdle(): void {
		if (this.released && this.pending.size === 0 && !this.admitting && this.deferredCancellations.size === 0) {
			this.lease.release();
		}
	}

	retireDeferredUndispatched(receiptId: string): void {
		if (!this.deferredCancellations.delete(receiptId)) return;
		try {
			this.lease.cancelUndispatchedRequest(receiptId);
		} catch (cancelError) {
			this.failure ??= new CompletionAccountingError(cancelError);
		} finally {
			this.releaseLeaseIfIdle();
		}
	}

	begin(
		model: Model<Api>,
		signal?: AbortSignal,
		onSettlement?: (settlement: CompletionAccountingSettlement) => boolean | undefined,
		summaryAccounting?: {
			receiptId: string;
			observedAtMs(): number | undefined;
			admitPhysical(): void;
			markUndispatched?(): void;
			/**
			 * Whether the summary's spend is metered (API): only then is its daily dollar limit, and so a declared price, needed.
			 * Absent: it is.
			 */
			readonly metered?: boolean;
		},
	): ProviderResponseTicket {
		signal?.throwIfAborted();
		this.assertAvailable();
		if (summaryAccounting !== undefined && summaryAccounting.metered !== false && model.costDefaulted)
			throw new CompletionAccountingAdmissionError(new Error("Summary model has no declared price."));
		const receiptId = summaryAccounting?.receiptId ?? randomUUID();
		const provider = model.provider;
		const modelId = model.id;
		const priceKnown = !model.costDefaulted;
		this.admitting = true;
		let reserved = false;
		try {
			try {
				this.lease.beginRequest({
					requestId: receiptId,
					provider,
					model: modelId,
					route: this.route,
					origin: this.origin,
					startedAt: new Date().toISOString(),
					...(summaryAccounting ? { summarySpendPending: true as const } : {}),
				});
				reserved = true;
				this.lease.assertCurrent();
			} catch (error) {
				throw new CompletionAccountingAdmissionError(error);
			}
			if (this.released) throw new RequestSpendRefusal("Completion ended during request admission.");
			signal?.throwIfAborted();
			// The last refusable step: an admission checkpoint it writes always belongs to a request that is dispatched.
			this.spending?.beginRequest(receiptId, model);
			if (summaryAccounting) {
				try {
					summaryAccounting.admitPhysical();
				} catch (error) {
					throw new CompletionAccountingAdmissionError(error);
				}
			}
			this.pending.add(receiptId);
		} catch (error) {
			try {
				if (reserved) this.lease.cancelUndispatchedRequest(receiptId);
			} catch (cleanupError) {
				throw new CompletionAccountingAdmissionError(
					new AggregateError([error, cleanupError], "Completion admission failed to retire its reservation"),
				);
			} finally {
				this.spending?.endRequest(receiptId);
			}
			throw error;
		} finally {
			this.admitting = false;
			this.releaseLeaseIfIdle();
		}
		const attempt = ++this.responses;
		let preWireSeen = false;
		let wireSent = false;
		const failed = (error: unknown, measuredCostUsd?: number): void => {
			const accountingError = new CompletionAccountingError(error);
			this.spending?.fail("Completion usage could not be measured and retained; further spending is suspended.");
			this.failure ??= accountingError;
			this.owner.reportUnresolvedRequest(receiptId);
			try {
				onSettlement?.({ error: accountingError, ...(measuredCostUsd !== undefined ? { measuredCostUsd } : {}) });
			} catch {
				/* Accounting observation cannot interrupt settlement. */
			}
		};
		const finish = (): void => {
			this.pending.delete(receiptId);
			this.spending?.endRequest(receiptId);
			this.releaseLeaseIfIdle();
		};
		const retireUndispatched = (): boolean => {
			if (!preWireSeen || wireSent) return false;
			if (summaryAccounting !== undefined) {
				let committed = false;
				try {
					committed = onSettlement?.({ undispatched: true }) !== false;
				} catch {
					committed = false;
				}
				if (!committed) {
					try {
						summaryAccounting.markUndispatched?.();
					} catch {
						/* Keep the reservation for dead-owner reconciliation if marking the sidecar fails. */
					}
					this.deferredCancellations.add(receiptId);
					this.failure ??= new CompletionAccountingError(
						"Summary accounting settlement is pending storage retry.",
					);
					return true;
				}
				try {
					this.lease.cancelUndispatchedRequest(receiptId);
				} catch (cancelError) {
					this.failure ??= new CompletionAccountingError(cancelError);
				}
				return true;
			}
			try {
				this.lease.cancelUndispatchedRequest(receiptId);
			} catch (cancelError) {
				failed(cancelError);
				return true;
			}
			try {
				onSettlement?.({ undispatched: true });
			} catch {
				/* Accounting observation cannot interrupt settlement. */
			}
			return true;
		};
		return {
			complete: (message) => {
				if (!this.pending.has(receiptId)) return;
				let measuredCostUsd: number | undefined;
				try {
					const usage = validateProviderUsage(message.usage);
					if (
						usage.totalTokens === 0 &&
						usage.cost.total === 0 &&
						(message.stopReason === "aborted" || message.stopReason === "error") &&
						retireUndispatched()
					) {
						return;
					}
					if (
						summaryAccounting?.metered === false &&
						message.stopReason === "aborted" &&
						usage.totalTokens === 0 &&
						usage.cost.total === 0
					) {
						try {
							this.lease.cancelUndispatchedRequest(receiptId);
						} catch (cancelError) {
							failed(cancelError);
							return;
						}
						try {
							onSettlement?.({ undispatched: false });
						} catch {
							/* Accounting observation cannot interrupt settlement. */
						}
						return;
					}
					this.spending?.record(receiptId, usage.cost.total, usage.totalTokens);
					if (usage.totalTokens === 0 && usage.cost.total === 0)
						throw new Error("The provider ended without reporting measured usage.");
					measuredCostUsd = usage.cost.total;
					const observedAtMs = summaryAccounting?.observedAtMs();
					if (
						summaryAccounting &&
						(observedAtMs === undefined || !Number.isSafeInteger(observedAtMs) || observedAtMs < 0)
					)
						throw new Error("Summary response observation time is unavailable.");
					const identityMismatch = message.provider !== provider || message.model !== modelId;
					const outcome = this.lease.record({
						...priceCompletedUsage(message.provider, message.model, usage),
						...(priceKnown ? { priceKnown: true as const } : {}),
						receiptId,
						responseTimestamp: new Date(message.timestamp).toISOString(),
						provider: message.provider,
						model: message.model,
						attempt,
						route: this.route,
						origin: this.origin,
						...(summaryAccounting ? { summaryAccounting: { observedAtMs: observedAtMs! } } : {}),
					});
					if (outcome.kind === "unretained")
						throw new Error(`Completion usage could not be retained: ${outcome.cause}`);
					if (usage.totalTokens === 0) throw new Error("The provider ended without reporting measured usage.");
					if (identityMismatch) throw new Error("A response does not match its dispatched provider and model.");
					try {
						onSettlement?.({ measuredCostUsd });
					} catch {
						/* Accounting observation cannot interrupt settlement. */
					}
				} catch (error) {
					failed(error, measuredCostUsd);
				} finally {
					finish();
				}
			},
			failed: (error) => {
				if (!this.pending.has(receiptId)) return;
				if (retireUndispatched()) {
					finish();
					return;
				}
				failed(error);
				finish();
			},
			markPreWire: () => {
				preWireSeen = true;
			},
			markWireSent: () => {
				wireSent = true;
			},
		};
	}

	assertNoFailure(): void {
		if (this.failure !== undefined) throw this.failure;
		this.spending?.assertNoFailure();
		if (this.released) throw new RequestSpendRefusal("Completion response allowance is closed or exhausted.");
	}

	assertHealthy(): void {
		if (this.failure !== undefined) throw this.failure;
		this.spending?.assertHealthy();
		if (this.pending.size > 0) throw new CompletionUsagePending();
	}

	/** Logical cancellation leaves physical tickets alive until they settle with their original owner. */
	release(): void {
		if (this.released) return;
		this.released = true;
		if (this.pending.size === 0 && !this.admitting && this.deferredCancellations.size === 0) this.lease.release();
		else for (const id of this.pending) this.owner.reportUnresolvedRequest(id);
	}
}
