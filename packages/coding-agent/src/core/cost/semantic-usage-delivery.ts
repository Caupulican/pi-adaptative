import { existsSync } from "node:fs";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Usage } from "@caupulican/pi-ai";
import { harnessLog } from "../../kernel/harness-log.ts";
import { SessionMutationBusyError } from "../../kernel/session/session-append-order.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../../kernel/timer-port.ts";
import { addUsage } from "../../kernel/usage.ts";
import { MaintenanceUsageRetentionError, type UsageComponent } from "../../kernel/usage-components.ts";
import {
	type CompletionUsageRoute,
	type HistoryUsageCall,
	type MaintenanceUsageRoute,
	SYSTEM_ONE_RESPONSES_PER_EVALUATION,
	type SystemOneUsageLease,
	type SystemOneUsageOutcome,
	SystemOneUsageRefusal,
	type SystemOneUsageRoute,
	type SystemOneUsageSink,
	type TypeSafeUsageReceipt,
} from "../review/system-one-review-port.ts";
import { priceCompletedUsage } from "../review/typesafe-usage.ts";
import { parseTypeSafeUsageReceipt } from "../review/typesafe-usage-receipt-codec.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import type { AccountingOrigin } from "./accounting-evidence.ts";
import { captureSessionAccountingOrigin } from "./accounting-origin.ts";
import { pathNotice } from "./path-notice.ts";
import {
	boundedCause,
	captureSummarySpendIdentity,
	causeOf,
	classifyJournalFailure,
	confirmCanonicalSummaryChange,
	emptyJournal,
	errorCodeOf,
	foreignJournalPaths,
	hasSummaryUnresolvedCandidate,
	type JournalChange,
	type JournalDocument,
	type JournalFailure,
	type JournalRecord,
	type JournalSlot,
	type JournalStandingOutcome,
	journalRefusalOf,
	journalSlotOf,
	onUndispatchedSummarySpendCancelled,
	parseUnresolvedUsageRequest,
	readJournal,
	reconcileCanonicalSummarySpend,
	recordRetiredSummaryIdLocked,
	requestMatchesReceipt,
	retainRecordChange,
	retiredUndispatchedRequestIds,
	SEMANTIC_USAGE_JOURNAL_MAX_RECORDS,
	SemanticUsageJournalError,
	samePayload,
	sameUnresolvedRequest,
	sessionJournalPaths,
	type UnresolvedUsageRequest,
	updateJournal,
	withConflict,
	withoutRecord,
} from "./semantic-usage-journal.ts";
import {
	createSessionManagerLedgerPort,
	normalizedReport,
	type SemanticUsageLedgerIdentity,
	type SemanticUsageLedgerPort,
	sameIdentity,
} from "./session-ledger-port.ts";
import { type SemanticUsageReport, semanticUsageReportOf } from "./usage-records.ts";

/** Why a receipt stays owed: the write or read it waits on, or the lifetime of the owner it outlived. */
export type SemanticUsagePendingReason =
	| "deferred_first_reply"
	| "ledger_uncertain"
	| "ledger_unverified"
	| "foreign_binding"
	| "disposed";

/**
 * What became of one paid response's usage. Only `physically_recorded` confirms the spend in the session's ledger;
 * `durably_pending` keeps the receipt retained in this session's journal until its identical row is confirmed;
 * `unretained` leaves no durable copy here (the spend is disclosed, and an admission job keeps its own copy).
 */
export type SemanticUsageOutcome =
	| { readonly kind: "physically_recorded"; readonly scope: "ledger" | "process" }
	| { readonly kind: "durably_pending"; readonly reason: SemanticUsagePendingReason; readonly cause: string }
	| {
			readonly kind: "unretained";
			readonly reason:
				| "capacity"
				| "conflict"
				| "invalid_receipt"
				| "storage_refused"
				| "storage_corrupt"
				| "not_retained";
			readonly cause: string;
	  };

/** The held reports that the ledger may not carry yet. Readers exclude report ids their ledger already holds. */
export interface SemanticUsageProjection {
	/** Changes whenever the held set or the live identity binding changes, so a memoized reader can tell its totals are stale. */
	readonly revision: number;
	readonly reports: readonly SemanticUsageReport[];
	/** Dispatched usage with no measured receipt; numeric totals remain a lower bound. */
	readonly unresolved?: number;
	readonly uncertain?: true;
	/** Overflow history spend counts live; it has no durable copy for reopen. */
	readonly overflow?: { readonly usage: Usage; readonly reports: number };
}

export type SpendCounts = (spend: { readonly provider: string; readonly model: string }) => boolean;
/** Original-session spending for one durable family of operations and one exact operation. */
export interface SemanticOperationSpending {
	readonly totalUsd: number;
	readonly operationUsd: number;
	/** Unknown charges or an unreadable baseline prevent admission of more spending. */
	readonly unresolved: boolean;
}

/** What a discard does with a candidate's own file: removed, kept as evidence, or none (the candidate owns no file). */
export type DiscardDisposition = "removed" | "kept" | "none";

export interface SemanticUsageSnapshot {
	/** Dispatched requests whose measured usage is still unknown. Never counted as zero-cost reports. */
	readonly unresolved: number;
	/** Held reports with a copy in this session's journal and no confirmed row yet. */
	readonly retained: number;
	/** Held reports with no journal copy: their retention was refused, or waits for its retry. */
	readonly unretained: number;
	/** Confirmed rows whose journal copy is still in the sidecar; they are evidence and are not pending. */
	readonly confirmedUnremoved: number;
	/** Pending journals of other session identities beside this session file: evidence, never charged here. */
	readonly unmatched: readonly string[];
}

export interface MaintenanceUsageLease extends SystemOneUsageLease {
	/** Recheck the captured session after callback-bearing admission work. */
	assertCurrent(): void;
	/** Transfers a reserved slot to a durable request identity before dispatch. */
	beginRequest(request: UnresolvedUsageRequest): void;
	cancelUndispatchedRequest(requestId: string): void;
}

/** One session's usage owner: the reviewer's sink, admission's confirmation, and the session's pending journal. */
export interface SessionSemanticUsageDelivery extends SystemOneUsageSink {
	captureOrigin(): AccountingOrigin;
	/** Materializes and captures the exact persisted identity used by shared-meter summary receipts. */
	summarySpendIdentity(): SemanticUsageLedgerIdentity;
	/** Reserve the explicit maximum number of provider responses before maintenance work starts. */
	beginMaintenance(
		route: CompletionUsageRoute,
		maxResponses: number,
		origin?: AccountingOrigin,
	): MaintenanceUsageLease;
	/** Reports a logically ended request that still has no measured usage. Never throws. */
	reportUnresolvedRequest(requestId: string): void;
	/** Whether this session measured the usage of `requestId`: a held receipt or a confirmed row, and nothing unknown. */
	hasUsageReceipt(requestId: string): boolean;
	readonly disposed: boolean;
	/** Confirms one receipt for the admission path. Only `physically_recorded` is a confirmed row. */
	confirm(receipt: TypeSafeUsageReceipt): SemanticUsageOutcome;
	pendingProjection(): SemanticUsageProjection;
	/** Canonical and pending reports share receipt identity; retries never reset this baseline; `counts` keeps only what it accepts. */
	spending(operationPrefix: string, operationId: string, counts?: SpendCounts): SemanticOperationSpending;
	/** Fires after spending evidence changes. Listeners may only schedule work and must not throw. */
	subscribeSpending(listener: () => void): () => void;
	/** Records a history summary model call's paid spend through the same retention and canonical row as a System One review. */
	recordHistoryUsage(usage: Usage, call: HistoryUsageCall): void;
	/** Retains an actual maintenance response before validation; throws if its paid usage has no durable owner. */
	recordMaintenanceUsage(component: UsageComponent, route: MaintenanceUsageRoute, origin?: AccountingOrigin): void;
	snapshot(): SemanticUsageSnapshot;
	/** Binds the host's warning sink; warnings raised before the binding are delivered on it. */
	bindDiagnostics(warn: (message: string) => void): void;
	/** Attempts one last delivery, then releases the timers and listeners. The sidecar keeps what is not confirmed. */
	dispose(): void;
}

/** Semantic usage delivery keeps at most 1024 held records in memory across reopen. */

interface HeldReceipt {
	readonly payload: TypeSafeUsageReceipt;
	readonly report: SemanticUsageReport;
	readonly createdAt: string;
	retained: boolean;
	/** False when the receipt has no journal copy by design (the record format or size bound, or an unsafe session id). */
	readonly journalable: boolean;
	readonly summarySpendPending?: boolean;
	readonly canonicalConfirmed?: true;
	retainFailure?: JournalFailure;
}

type CanonicalStep =
	| { readonly kind: "persisted" }
	| {
			readonly kind: "pending";
			readonly reason: "deferred_first_reply" | "ledger_uncertain" | "ledger_unverified";
			readonly cause: string;
	  }
	| { readonly kind: "conflict"; readonly cause: string };

/** The result of one retention attempt: retained, refused, or a different payload already stands for the identity. */
type RetainOutcome = "retained" | "conflict" | "failed";

/** The journal operations whose success or failure is tracked on its own: each recovers and warns independently. */
type JournalOperation = "read" | "retain" | "remove" | "quarantine" | "reconcile" | "ledger" | "overflow";
type WriteOperation = "retain" | "remove";

const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;
const SUMMARY_OBSERVE_INTERVAL_MS = 30_000;
const MAX_BUFFERED_WARNINGS = 8;
const UNMATCHED_NAMES_IN_WARNING = 2;
// The fact only: the remedy (the journal keeps the report until a new session manager reads the file) is in PENDING_SUFFIX,
// so a held cause carried in a bounded status line is never cut in the middle of its remedy.
const UNCERTAIN_LEDGER_CAUSE = "Session persistence state is uncertain after a failed write";

/** The noun a usage warning names: a System One review's receipt, or a history summary's spend report. */
function usageSubject(route: SystemOneUsageRoute | undefined): string {
	if (route === "compaction") return "A compaction usage report";
	if (route === "branch_summary") return "A branch summary usage report";
	if (route === "proactivity") return "A proactive review usage report";
	if (route === "knowledge_collection") return "A knowledge collection usage report";
	if (route === "routine_intake") return "A routine intake usage report";
	return route === "history_summary" ? "A history summary usage report" : "A System One usage receipt";
}

/** Plain code-unit order: the same on every host, unlike a locale-sensitive comparison. */
function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}
const UNSAFE_SESSION_ID_CAUSE =
	"the session id does not satisfy the kernel's session id rule, so the usage journal has no file for it";
const NOT_READY_CAUSE = "the usage journal is not ready; retention waits for it to recover";
const FULL_CAUSE = "usage journal is full";
const HISTORY_OVERFLOW_CAUSE = "the usage journal has no room for it";
/** History summary spend may hold half of the journal's record bound; the other half is System One's. */
const HISTORY_SUMMARY_SHARE_RECORDS = Math.floor(SEMANTIC_USAGE_JOURNAL_MAX_RECORDS / 2);
const RECEIPT_CONFLICT_CAUSE = "a different usage report already exists for this receipt identity";
const JOURNAL_CONFLICT_CAUSE = "the session journal holds a different usage report with this identity";
const LEDGER_CONFLICT_CAUSE = "the session ledger holds a different usage report with this identity";
const ROW_CONFLICT_CAUSE = "the session file row at this identity differs from the usage report";
const PENDING_SUFFIX: Record<SemanticUsagePendingReason, string> = {
	deferred_first_reply: "it is retained and recorded when the session file is written",
	ledger_uncertain: "it is retained in the session journal and recorded when a new session manager reads the file",
	ledger_unverified: "it is kept in its session journal until the session file can be read to confirm it",
	foreign_binding: "it is kept in its session journal",
	disposed: "it is kept in its session journal",
};

function standingEntry(record: JournalRecord): HeldReceipt {
	return {
		payload: record.payload,
		report: semanticUsageReportOf(record.payload),
		createdAt: record.createdAt,
		retained: true,
		journalable: true,
		...(record.summarySpendPending !== undefined ? { summarySpendPending: record.summarySpendPending } : {}),
		...(record.canonicalConfirmed === true ? { canonicalConfirmed: true as const } : {}),
	};
}

function unretained(
	cause: string,
	reason: Extract<SemanticUsageOutcome, { kind: "unretained" }>["reason"] = "storage_refused",
): SemanticUsageOutcome {
	return { kind: "unretained", reason, cause };
}

/** Leases hand their unused slots back through this, so the owner's reservation count stays exact. */
interface LeaseOwner {
	assertCurrent(identity: SemanticUsageLedgerIdentity): void;
	beginRequest(identity: SemanticUsageLedgerIdentity, request: UnresolvedUsageRequest): void;
	cancelUndispatchedRequest(identity: SemanticUsageLedgerIdentity, requestId: string): void;
	recordLease(identity: SemanticUsageLedgerIdentity, receipt: TypeSafeUsageReceipt): SemanticUsageOutcome;
	returnSlots(count: number, route: SystemOneUsageRoute | undefined): void;
}

class SemanticUsageLease implements MaintenanceUsageLease {
	private readonly owner: LeaseOwner;
	private readonly identity: SemanticUsageLedgerIdentity;
	private readonly route: SystemOneUsageRoute | undefined;
	private readonly origin: AccountingOrigin;
	private unused: number;
	private released = false;
	private admitting = false;
	private readonly requests = new Set<string>();
	private readonly cancelledRequests = new Set<string>();

	constructor(
		owner: LeaseOwner,
		identity: SemanticUsageLedgerIdentity,
		slots: number,
		origin: AccountingOrigin,
		route?: SystemOneUsageRoute,
	) {
		this.owner = owner;
		this.identity = identity;
		this.unused = slots;
		this.route = route;
		this.origin = Object.freeze({ ...origin });
	}

	beginRequest(request: UnresolvedUsageRequest): void {
		if (this.released || this.admitting || this.unused < 1 || this.requests.has(request.requestId))
			throw new SystemOneUsageRefusal("No reserved usage slot is available for this request");
		// Hold this slot separately while callbacks can release the lease's other unused slots.
		this.admitting = true;
		this.unused -= 1;
		let transferred = false;
		try {
			this.owner.beginRequest(this.identity, {
				...request,
				route: this.route ?? request.route,
				origin: this.origin,
			});
			transferred = true;
			if (this.released) {
				this.owner.cancelUndispatchedRequest(this.identity, request.requestId);
				throw new SystemOneUsageRefusal("The usage lease ended during request admission");
			}
			this.requests.add(request.requestId);
		} finally {
			this.admitting = false;
			if (transferred || this.released) this.owner.returnSlots(1, this.route);
			else this.unused += 1;
		}
	}

	assertCurrent(): void {
		if (this.released) throw new SystemOneUsageRefusal("The usage lease has ended");
		this.owner.assertCurrent(this.identity);
	}

	cancelUndispatchedRequest(requestId: string): void {
		if (this.cancelledRequests.has(requestId)) return;
		if (this.released || !this.requests.has(requestId))
			throw new SystemOneUsageRefusal("This lease cannot retire another request's reservation");
		this.owner.cancelUndispatchedRequest(this.identity, requestId);
		this.requests.delete(requestId);
		this.cancelledRequests.add(requestId);
	}

	record(receipt: TypeSafeUsageReceipt): SystemOneUsageOutcome {
		if (this.released) {
			return { kind: "unretained", cause: "the usage lease was released before its response was recorded" };
		}
		if (!this.requests.delete(receipt.receiptId) && this.unused > 0) {
			this.unused -= 1;
			this.owner.returnSlots(1, this.route);
		}
		return this.owner.recordLease(this.identity, {
			...receipt,
			...(this.route === undefined ? {} : { route: this.route }),
			origin: this.origin,
		});
	}

	release(): void {
		if (this.released) return;
		this.released = true;
		this.owner.returnSlots(this.unused, this.route);
		this.unused = 0;
	}
}

/**
 * The single owner of one session manager's paid-usage delivery. Every paid response is retained in the session's
 * sidecar before its canonical row is appended, and its held record is released once the identical row is read back.
 * Journal writes are skipped while their operation is not ready; the ledger step never is. All state changes are
 * synchronous. Ledger listeners only schedule a microtask, and failed journal operations retry on one backoff alarm of the owner's port
 * timer, which is also the only wake-up while the journal is failing.
 *
 * Bounds: the journal holds at most 1024 records on disk (refused as capacity past that). In memory the held set can reach
 * 2048: a recovery adopts up to 1024 journal records beside up to 1024 obligations admitted while the journal was unreadable.
 */
class SemanticUsageDelivery implements SessionSemanticUsageDelivery, LeaseOwner {
	private readonly capture: () => AccountingOrigin;
	private readonly ledger: SemanticUsageLedgerPort;
	/** The `semantic-usage` owner's port: the retry backoff waits on the session's clock, never on the global timers. */
	readonly timers: TimerPort;
	private readonly bound: SemanticUsageLedgerIdentity;
	/** The bound identity's sidecar; undefined for an in-memory session or a persisted session whose id is not a safe name. */
	private readonly boundSlot: JournalSlot | undefined;
	private readonly held = new Map<string, HeldReceipt>();
	private readonly unresolved = new Map<string, UnresolvedUsageRequest>();
	/** Proven pre-dispatch refusals whose journal removal may need the existing storage retry. */
	private readonly undispatchedRequests = new Set<string>();
	private readonly warnedRequests = new Set<string>();
	private readonly spendingListeners = new Set<() => void>();
	/** Confirmed rows whose journal copy is still in the sidecar, keyed by identity with the payload that copy names. */
	private readonly staleCopies = new Map<string, TypeSafeUsageReceipt>();
	private reserved = 0;
	private historyReserved = 0;
	private revision = 0;
	private projectionMatches = true;
	private fenceCause: string | undefined;
	/** Per operation, each recovers on its own: the sidecar was read, a retained record can be written, a removal can be written. */
	private loaded = false;
	/** Corrupt accounting evidence cannot establish a complete spending baseline. */
	private baselineUncertain = false;
	private retainReady = true;
	private removeReady = true;
	/** The journal refused a record for capacity: no further record is written until a removal frees space or a pass starts. */
	private retainFull = false;
	/** Messages emitted per operation since that operation last succeeded: a failing operation warns once per distinct text. */
	private readonly warnedByOperation = new Map<JournalOperation, Set<string>>();
	private unmatched: string[] = [];
	private warnSink: ((message: string) => void) | undefined;
	private readonly bufferedWarnings: string[] = [];
	private droppedWarnings = 0;
	/** The pending retry alarm on this owner's timer port (an opaque handle of that port). */
	private retryTimer: unknown;
	private observeTimer: unknown;
	private retryDelayMs = RETRY_MIN_MS;
	private failedThisPass = false;
	private reconcileQueued = false;
	private mutationIdleWaiting = false;
	private readonly unsubscribers: (() => void)[] = [];
	private readonly meterCancelledRequests = new Set<string>();
	private isDisposed = false;
	/** Set when a discard routes this owner's warnings: its handoff then waits for the runtime's file decision (finishDiscard). */
	private discardRouted = false;
	private deferredHandoff: ((disposition: DiscardDisposition) => void) | undefined;
	private overflow: { usage: Usage; reports: number } | undefined;

	constructor(ledger: SemanticUsageLedgerPort, timers: TimerPort, capture?: () => AccountingOrigin) {
		this.ledger = ledger;
		this.timers = timers;
		this.bound = ledger.identity();
		this.capture = capture ?? (() => ({ sessionId: this.bound.sessionId }));
		this.boundSlot = journalSlotOf(this.bound);
		if (this.bound.persisted)
			this.unsubscribers.push(
				ledger.onPersisted((semanticUsageChanged) => {
					if (semanticUsageChanged) this.notifySpending();
					this.scheduleReconcile();
				}),
			);
		if (this.boundSlot !== undefined) {
			this.unsubscribers.push(
				onUndispatchedSummarySpendCancelled((identity, receiptId) => {
					if (
						!this.isDisposed &&
						sameIdentity(identity, this.bound) &&
						!this.held.has(receiptId) &&
						this.unresolved.has(receiptId)
					)
						this.retireMeterCancelled(receiptId);
				}),
			);
			this.listUnmatched(this.boundSlot);
			try {
				this.baselineUncertain = sessionJournalPaths(this.boundSlot.sessionFile).some((path) =>
					path.startsWith(`${this.boundSlot!.path}.corrupt.`),
				);
			} catch {
				this.baselineUncertain = true;
			}
		}
		// Recovery runs before this owner can take any paid work. A persisted session with an unsafe id still gets the ledger
		// step (its rows are confirmed); it only has no journal copy.
		if (this.bound.persisted) this.runReconcile();
	}

	get disposed(): boolean {
		return this.isDisposed;
	}

	summarySpendIdentity(): SemanticUsageLedgerIdentity {
		return captureSummarySpendIdentity(this.ledger, this.bound, this.isDisposed);
	}

	/**
	 * Paid work is refused once held plus reserved reaches 1022 (1024 minus one evaluation's three slots): the held set counts
	 * unretained reports too. Otherwise it refuses only when the owner has ended, or
	 * when the session identity moved on. An unreadable or unwritable journal never refuses: its receipts are disclosed as
	 * unretained, and the owner keeps retrying the journal.
	 */
	captureOrigin(): AccountingOrigin {
		return Object.freeze({ ...this.capture() });
	}

	begin(route?: SystemOneUsageRoute, origin = this.captureOrigin()): SystemOneUsageLease {
		return this.reserveResponses(SYSTEM_ONE_RESPONSES_PER_EVALUATION, route, origin);
	}

	beginMaintenance(
		route: CompletionUsageRoute,
		maxResponses: number,
		origin = this.captureOrigin(),
	): MaintenanceUsageLease {
		return this.reserveResponses(maxResponses, route, origin);
	}

	private reserveResponses(
		maxResponses: number,
		route: SystemOneUsageRoute | undefined,
		origin: AccountingOrigin,
	): MaintenanceUsageLease {
		if (!Number.isSafeInteger(maxResponses) || maxResponses < 1 || maxResponses > SEMANTIC_USAGE_JOURNAL_MAX_RECORDS)
			throw new SystemOneUsageRefusal("Usage reservation requires a bounded positive response count");
		if (this.isDisposed) {
			throw new SystemOneUsageRefusal(
				"System One usage cannot be recorded: the session has ended, so no evaluation starts",
			);
		}
		const identity = this.ledger.identity();
		if (origin.sessionId !== identity.sessionId)
			throw new SystemOneUsageRefusal("System One usage origin belongs to a different session");
		if (!sameIdentity(identity, this.bound))
			throw new SystemOneUsageRefusal("System One usage cannot be recorded: the session identity changed");
		this.syncRetiredUndispatched();
		if (this.obligations + this.reserved + maxResponses > SEMANTIC_USAGE_JOURNAL_MAX_RECORDS) {
			harnessLog.warn("cost", "a paid evaluation was refused: the usage journal is full", () => ({
				obligations: this.obligations,
				reserved: this.reserved,
				requested: maxResponses,
				bound: SEMANTIC_USAGE_JOURNAL_MAX_RECORDS,
			}));
			throw new SystemOneUsageRefusal(
				"System One usage journal is full: unconfirmed usage fills its bound, so no paid evaluation starts",
			);
		}
		if (
			route === "history_summary" &&
			this.historyObligations + this.historyReserved + maxResponses > HISTORY_SUMMARY_SHARE_RECORDS
		) {
			harnessLog.warn("cost", "a history summary was refused: its share of the usage journal is full", () => ({
				obligations: this.historyObligations,
				reserved: this.historyReserved,
				requested: maxResponses,
				share: HISTORY_SUMMARY_SHARE_RECORDS,
			}));
			throw new SystemOneUsageRefusal("History summary usage has filled its reserved journal share");
		}
		this.reserved += maxResponses;
		if (route === "history_summary") this.historyReserved += maxResponses;
		return new SemanticUsageLease(this, identity, maxResponses, origin, route);
	}

	returnSlots(count: number, route: SystemOneUsageRoute | undefined): void {
		this.reserved -= count;
		if (route === "history_summary") this.historyReserved -= count;
	}

	private get obligations(): number {
		let count = this.held.size;
		for (const id of this.unresolved.keys()) if (!this.held.has(id)) count++;
		return count;
	}

	private get historyObligations(): number {
		const ids = new Set<string>();
		for (const [id, entry] of this.held) if (entry.payload.route === "history_summary") ids.add(id);
		for (const [id, request] of this.unresolved) if (request.route === "history_summary") ids.add(id);
		return ids.size;
	}

	beginRequest(identity: SemanticUsageLedgerIdentity, request: UnresolvedUsageRequest): void {
		this.assertCurrent(identity);
		if (
			!parseUnresolvedUsageRequest(request) ||
			request.origin.sessionId !== identity.sessionId ||
			this.unresolved.has(request.requestId)
		)
			throw new SystemOneUsageRefusal("Request usage identity is invalid or no longer active");
		const slot = journalSlotOf(identity);
		if (identity.persisted && !slot) throw new SystemOneUsageRefusal("Request usage has no durable journal");
		this.ledger.materialize();
		// Persistence listeners can synchronously replace or end the originating session.
		this.assertCurrent(identity);
		if (this.boundSlot)
			this.writeJournal(
				"retain",
				this.boundSlot,
				(current) => {
					const base = current ?? emptyJournal(this.boundSlot!, request.startedAt);
					if (
						base.records.some((record) => record.reportId === request.requestId) ||
						base.unresolved?.some((other) => other.requestId === request.requestId)
					)
						throw new SystemOneUsageRefusal("Request usage identity is already retained");
					return { ...base, updatedAt: request.startedAt, unresolved: [...(base.unresolved ?? []), request] };
				},
				undefined,
			);
		this.unresolved.set(request.requestId, structuredClone(request));
		this.revision += 1;
		this.notifySpending();
		try {
			// Journal recovery and spending listeners can invalidate admission after the write.
			this.assertCurrent(identity);
		} catch (error) {
			try {
				this.cancelUndispatchedRequest(identity, request.requestId);
			} catch (cleanupError) {
				throw new AggregateError(
					[error, cleanupError],
					"Request admission ended before dispatch; retirement failed",
				);
			}
			throw error;
		}
		this.syncObserveTimer();
	}

	assertCurrent(identity: SemanticUsageLedgerIdentity): void {
		if (
			this.isDisposed ||
			this.baselineUncertain ||
			!sameIdentity(identity, this.bound) ||
			!sameIdentity(identity, this.ledger.identity()) ||
			this.ledger.persistenceUncertain()
		)
			throw new SystemOneUsageRefusal("Request usage identity is invalid or no longer active");
	}

	cancelUndispatchedRequest(identity: SemanticUsageLedgerIdentity, requestId: string): void {
		if (!sameIdentity(identity, this.bound))
			throw new SystemOneUsageRefusal("No matching request reservation can be retired");
		if (
			!this.held.has(requestId) &&
			!this.ledger.findCanonical(requestId) &&
			this.meterCancelledRequests.delete(requestId)
		)
			return;
		if (!this.unresolved.has(requestId))
			throw new SystemOneUsageRefusal("No matching request reservation can be retired");
		this.undispatchedRequests.add(requestId);
		this.retireUndispatchedRequest(requestId);
	}

	private retireUndispatchedRequest(requestId: string): void {
		const request = this.unresolved.get(requestId);
		if (!request || !this.undispatchedRequests.has(requestId)) return;
		if (this.held.has(requestId) || this.ledger.findCanonical(requestId))
			throw new SystemOneUsageRefusal("A received usage report cannot be retired as undispatched");
		if (this.boundSlot) {
			try {
				this.writeJournal(
					"remove",
					this.boundSlot,
					(current) => {
						if (!current) return undefined;
						const match = (item: { reportId: string }) => item.reportId === requestId;
						if (current.records.some(match) || current.conflicts.some(match))
							throw new SystemOneUsageRefusal("Received usage evidence prevents reservation retirement");
						const standing = current.unresolved?.find((item) => item.requestId === requestId);
						if (standing && !sameUnresolvedRequest(standing, request))
							throw new SystemOneUsageRefusal("Request reservation identity changed before retirement");
						if (standing && (standing.summarySpendPending === true || request.summarySpendPending === true))
							recordRetiredSummaryIdLocked(this.boundSlot!, requestId);
						const unresolved = current.unresolved?.filter((item) => item.requestId !== requestId) ?? [];
						if (
							!current.records.length &&
							!current.conflicts.length &&
							!current.droppedConflicts &&
							!unresolved.length
						)
							return undefined;
						return { ...current, updatedAt: new Date().toISOString(), unresolved };
					},
					undefined,
				);
			} catch (error) {
				this.failJournal("remove", error);
				throw error;
			}
		}
		this.undispatchedRequests.delete(requestId);
		this.clearUnresolved(requestId);
	}

	hasUsageReceipt(requestId: string): boolean {
		return (
			!this.unresolved.has(requestId) &&
			(this.held.has(requestId) || this.ledger.findCanonical(requestId) !== undefined)
		);
	}

	reportUnresolvedRequest(requestId: string): void {
		if (!this.unresolved.has(requestId) || this.warnedRequests.has(requestId)) return;
		this.warnedRequests.add(requestId);
		try {
			this.warn(
				`Provider request ${requestId} ended locally with usage still unknown; its original accounting identity is retained${this.boundSlot ? " in the session journal" : " in memory only"}.`,
			);
		} catch {
			// A host diagnostic callback cannot discard a retained accounting obligation.
		}
	}

	/**
	 * Already paid, so it is recorded through the System One path (retention, canonical row, subject-named warnings) while the
	 * journal has room. The bounds are the System One ones, combined: held, plus reserved, plus this report must fit the record
	 * bound, and history summary spend holds at most half of it, so System One always keeps the other half. Past either bound the
	 * spend is kept in a bounded live aggregate: counted in this session's live total, warned once, not durable.
	 */
	recordHistoryUsage(usage: Usage, call: HistoryUsageCall): void {
		const receipt = this.historyReceipt(usage, call);
		if (this.isDisposed) {
			this.retainAfterEnd(receipt);
			return;
		}
		if (
			this.obligations + this.reserved + 1 > SEMANTIC_USAGE_JOURNAL_MAX_RECORDS ||
			this.historyObligations + this.historyReserved >= HISTORY_SUMMARY_SHARE_RECORDS
		) {
			this.keepOverflow(receipt.usage);
			return;
		}
		this.recordLease(this.bound, receipt);
	}

	recordMaintenanceUsage(component: UsageComponent, route: MaintenanceUsageRoute, origin?: AccountingOrigin): void {
		if (origin !== undefined && origin.sessionId !== this.bound.sessionId)
			throw new MaintenanceUsageRetentionError("Maintenance usage origin belongs to a different session");
		if (!this.held.has(component.sourceId) && this.obligations + this.reserved >= SEMANTIC_USAGE_JOURNAL_MAX_RECORDS)
			throw new MaintenanceUsageRetentionError("Maintenance usage journal is full");
		const receipt: TypeSafeUsageReceipt = {
			...priceCompletedUsage(component.provider, component.model, component.usage),
			responseTimestamp: component.timestamp,
			receiptId: component.sourceId,
			provider: component.provider,
			model: component.model,
			attempt: 1,
			route,
			origin: { sessionId: this.bound.sessionId, operationId: component.sourceId, ...origin },
		};
		const outcome = this.recordLease(this.bound, receipt);
		if (outcome.kind === "unretained")
			throw new MaintenanceUsageRetentionError(`Maintenance usage could not be retained: ${outcome.cause}`);
	}

	private historyReceipt(usage: Usage, call: HistoryUsageCall): TypeSafeUsageReceipt {
		return {
			...priceCompletedUsage(call.provider, call.model, usage),
			receiptId: call.reportId,
			provider: call.provider,
			model: call.model,
			attempt: call.attempt,
			route: "history_summary",
			...(call.origin ? { origin: { ...call.origin } } : {}),
		};
	}

	/**
	 * A summary that finishes after its session ended. No live owner counts it, so the spend is kept in the session journal alone,
	 * for the next session manager that opens the file. Without a journal copy it is warned as unretained.
	 */
	private retainAfterEnd(receipt: TypeSafeUsageReceipt): void {
		const slot = this.boundSlot;
		if (slot !== undefined && this.loaded && this.retainReady) {
			const entry: HeldReceipt = {
				payload: receipt,
				report: semanticUsageReportOf(receipt),
				createdAt: new Date().toISOString(),
				retained: false,
				journalable: true,
			};
			if (this.retain(entry, slot) === "retained") {
				this.warn(
					"A history summary usage report was kept in the session journal after its session ended; it is recorded when a session manager next opens the file.",
				);
				return;
			}
		}
		this.warnUnrecorded(
			{
				kind: "unretained",
				reason: "storage_refused",
				cause: "the session has ended, and the journal did not take the report",
			},
			"history_summary",
		);
	}

	/** The one bounded live sum of paid spend the journal had no room for; the warning says it is not durable. */
	private keepOverflow(usage: Usage): void {
		if (this.overflow === undefined) this.overflow = { usage: structuredClone(usage), reports: 1 };
		else {
			addUsage(this.overflow.usage, usage);
			this.overflow = { usage: this.overflow.usage, reports: this.overflow.reports + 1 };
		}
		this.revision += 1;
		this.warnOnce(
			"overflow",
			`${usageSubject("history_summary")} could not be retained (${HISTORY_OVERFLOW_CAUSE}); its spend is counted in this session's live total only and is lost when the session is reopened.`,
		);
	}

	recordLease(identity: SemanticUsageLedgerIdentity, receipt: TypeSafeUsageReceipt): SemanticUsageOutcome {
		let outcome: SemanticUsageOutcome;
		try {
			outcome = this.recordReceipt(identity, receipt);
		} catch (error) {
			outcome = this.unexpectedOutcome(receipt.receiptId, error);
		}
		if (outcome.kind !== "unretained") this.clearUnresolved(receipt.receiptId);
		this.notifySpending();
		// A conflict is reported where it is detected (W3); it is not a second, generic "could not be retained" warning.
		if (outcome.kind === "unretained" && outcome.reason === "conflict") return outcome;
		// Buffering before the first reply is the normal state of a new session, not a write failure.
		const isBuffered = outcome.kind === "durably_pending" && outcome.reason === "deferred_first_reply";
		if (outcome.kind !== "physically_recorded" && !isBuffered) this.warnUnrecorded(outcome, receipt.route);
		return outcome;
	}

	confirm(receipt: TypeSafeUsageReceipt): SemanticUsageOutcome {
		try {
			return this.confirmReceipt(receipt);
		} catch (error) {
			return this.unexpectedOutcome(receipt.receiptId, error);
		}
	}

	pendingProjection(): SemanticUsageProjection {
		this.syncRetiredUndispatched();
		const matches = sameIdentity(this.ledger.identity(), this.bound);
		if (matches !== this.projectionMatches) {
			this.projectionMatches = matches;
			this.revision += 1;
		}
		// Stable order preserves exact totals after reopen. Unretained reports count live,
		// but their disclosed non-durability means their spend cannot survive reopen.
		const reports = matches
			? [...this.held.values()]
					.sort(
						(left, right) =>
							compareCodeUnits(left.createdAt, right.createdAt) ||
							compareCodeUnits(left.report.reportId, right.report.reportId),
					)
					.map((entry) => entry.report)
			: [];
		return {
			revision: this.revision,
			reports,
			...(matches && this.unresolved.size ? { unresolved: this.unresolved.size } : {}),
			...(matches && this.bound.persisted && (this.baselineUncertain || !this.loaded)
				? { uncertain: true as const }
				: {}),
			...(matches && this.overflow ? { overflow: this.overflow } : {}),
		};
	}

	spending(operationPrefix: string, operationId: string, counts?: SpendCounts): SemanticOperationSpending {
		if (!operationPrefix || !operationId.startsWith(operationPrefix))
			throw new SystemOneUsageRefusal("Spending projection requires an operation within its explicit prefix");
		let unresolved =
			this.isDisposed ||
			!sameIdentity(this.ledger.identity(), this.bound) ||
			(this.bound.persisted && (!this.boundSlot || !this.loaded)) ||
			this.baselineUncertain ||
			this.ledger.persistenceUncertain();
		let totalUsd = 0;
		let operationUsd = 0;
		const seen = new Set<string>();
		const include = (receipt: TypeSafeUsageReceipt): void => {
			if (
				receipt.origin?.sessionId !== this.bound.sessionId ||
				!receipt.origin.operationId?.startsWith(operationPrefix)
			)
				return;
			if (seen.has(receipt.receiptId) || (counts && !counts(receipt))) return;
			seen.add(receipt.receiptId);
			if ((receipt.costStatus !== "catalog_priced" && !receipt.priceKnown) || receipt.usage.totalTokens < 1)
				unresolved = true;
			totalUsd += receipt.usage.cost.total;
			if (receipt.origin.operationId === operationId) operationUsd += receipt.usage.cost.total;
		};
		for (const row of this.ledger.canonicalRows()) {
			if (!isPlainRecord(row.data) || !isPlainRecord(row.data.origin)) continue;
			const origin = row.data.origin;
			if (
				origin.sessionId !== this.bound.sessionId ||
				typeof origin.operationId !== "string" ||
				!origin.operationId.startsWith(operationPrefix)
			)
				continue;
			const { reportId, ...data } = row.data;
			const receipt = parseTypeSafeUsageReceipt({ ...data, receiptId: reportId });
			if (receipt) include(receipt);
			else unresolved = true;
		}
		for (const entry of this.held.values()) {
			if (!entry.payload.origin?.operationId?.startsWith(operationPrefix)) continue;
			const receipt = parseTypeSafeUsageReceipt(entry.payload);
			if (!receipt) {
				unresolved = true;
				continue;
			}
			const canonical = this.ledger.findCanonical(receipt.receiptId);
			if (canonical && !isDeepStrictEqual(normalizedReport(canonical.data), normalizedReport(entry.report)))
				unresolved = true;
			include(receipt);
		}
		for (const request of this.unresolved.values())
			if (request.origin.operationId?.startsWith(operationPrefix) && (!counts || counts(request))) unresolved = true;
		if (!Number.isFinite(totalUsd) || !Number.isFinite(operationUsd)) unresolved = true;
		return { totalUsd, operationUsd, unresolved };
	}

	subscribeSpending(listener: () => void): () => void {
		this.spendingListeners.add(listener);
		return () => this.spendingListeners.delete(listener);
	}

	private notifySpending(): void {
		for (const listener of this.spendingListeners) {
			try {
				listener();
			} catch {
				// Notification cannot interrupt retention of a paid accounting obligation.
			}
		}
	}

	snapshot(): SemanticUsageSnapshot {
		let retained = 0;
		for (const entry of this.held.values()) if (entry.retained) retained += 1;
		return {
			retained,
			unresolved: this.unresolved.size,
			unretained: this.held.size - retained,
			confirmedUnremoved: this.staleCopies.size,
			unmatched: this.unmatched,
		};
	}

	bindDiagnostics(warn: (message: string) => void): void {
		this.warnSink = warn;
		for (const message of this.bufferedWarnings.splice(0)) warn(message);
		if (this.droppedWarnings > 0) {
			const count = this.droppedWarnings;
			this.droppedWarnings = 0;
			warn(
				count === 1
					? "1 usage-journal warning was dropped before diagnostics were bound"
					: `${count} usage-journal warnings were dropped before diagnostics were bound`,
			);
		}
	}

	/** Stops routing this owner's warnings once they are taken: a late one is held by the owner, never shown at an unrelated flush. */
	detachDiagnostics(): void {
		this.warnSink = undefined;
	}

	/**
	 * Routes this owner's warnings, its dispose handoff included, to `warn`: the session is being discarded and no subscriber will
	 * attach to it. The handoff waits for the runtime's file decision (finishDiscard), so it names the decided disposition.
	 */
	routeDiscardedWarnings(warn: (message: string) => void): void {
		this.discardRouted = true;
		this.bindDiagnostics(warn);
	}

	/** Produces a routed discard's handoff now that the runtime has decided its file. The owner must already be disposed. */
	emitDiscardHandoff(disposition: DiscardDisposition): void {
		const handoff = this.deferredHandoff;
		this.deferredHandoff = undefined;
		handoff?.(disposition);
	}

	dispose(): void {
		if (this.isDisposed) return;
		try {
			// One last attempt while the ledger is still live; anything still unconfirmed stays in the sidecar.
			this.runReconcile();
		} finally {
			this.isDisposed = true;
			for (const off of this.unsubscribers.splice(0)) off();
			this.meterCancelledRequests.clear();
			this.retryTimer = this.clearTimer(this.retryTimer);
			this.observeTimer = this.clearTimer(this.observeTimer);
			this.notifySpending();
			this.spendingListeners.clear();
		}
		const snapshot = this.snapshot();
		const total =
			snapshot.retained +
			snapshot.unretained +
			snapshot.confirmedUnremoved +
			snapshot.unmatched.length +
			snapshot.unresolved;
		if (total === 0) return;
		const handoff = (disposition: DiscardDisposition): void => {
			// Kept reports have no canonical row in a file that is never written or is discarded: they are unmatched recovery
			// evidence at the sidecar path, named last so a long path is the only part a host's length bound can cut.
			const sessionFile = this.bound.sessionFile;
			const neverWritten = sessionFile !== undefined && !existsSync(sessionFile);
			const cause = neverWritten
				? "session file never written"
				: disposition === "removed"
					? "session file discarded with the rejected replacement"
					: disposition === "kept"
						? "session file kept as recovery evidence"
						: undefined;
			const evidence = snapshot.retained > 0 && cause !== undefined ? this.boundSlot?.path : undefined;
			const counts = `${snapshot.unretained} not retained, ${snapshot.confirmedUnremoved} confirmed row(s) with a journal copy left, ${snapshot.unmatched.length} unmatched journal(s), ${snapshot.unresolved} request(s) with unknown usage`;
			this.warn(
				evidence === undefined
					? `Usage handoff: ${snapshot.retained} usage report(s) pending in the session journal, ${counts}; none is charged to another session.`
					: pathNotice(
							`Usage handoff: ${snapshot.retained} usage report(s) cannot be recorded (${cause}); kept as unmatched recovery evidence at `,
							evidence,
							`. ${counts}; none is charged to another session.`,
						),
			);
		};
		if (this.discardRouted) this.deferredHandoff = handoff;
		else handoff("none");
	}

	private confirmReceipt(receipt: TypeSafeUsageReceipt): SemanticUsageOutcome {
		const known = this.held.get(receipt.receiptId);
		if (known) return this.deliverKnown(receipt, known);
		// Admission keeps its own copy of an unknown receipt. This owner holds none, so it only confirms or appends the row.
		const identity = this.ledger.identity();
		const report = semanticUsageReportOf(receipt);
		if (!identity.persisted) return this.appendInMemory(report);
		const slot = journalSlotOf(identity);
		if (this.isDisposed)
			return unretained("the session has ended; this owner holds no copy of the receipt", "not_retained");
		if (!sameIdentity(identity, this.bound)) return unretained("the session identity changed");
		const step = this.canonicalStep(report);
		if (step.kind === "persisted") return { kind: "physically_recorded", scope: "ledger" };
		if (step.kind === "conflict") {
			this.warnConflict(step.cause);
			return unretained(step.cause, "conflict");
		}
		if (slot === undefined) return unretained(UNSAFE_SESSION_ID_CAUSE);
		return unretained(
			boundedCause(`${step.cause}; this owner holds no copy of the receipt, which the caller keeps`),
			"not_retained",
		);
	}

	private recordReceipt(identity: SemanticUsageLedgerIdentity, receipt: TypeSafeUsageReceipt): SemanticUsageOutcome {
		const request = this.unresolved.get(receipt.receiptId);
		if (request && !requestMatchesReceipt(request, receipt)) return this.conflict(receipt);
		const report = semanticUsageReportOf(receipt);
		if (
			receipt.summaryAccounting !== undefined &&
			identity.persisted &&
			sameIdentity(identity, this.ledger.identity()) &&
			!this.held.has(receipt.receiptId)
		) {
			const canonical = this.ledger.findCanonical(receipt.receiptId);
			if (canonical) {
				if (canonical.conflictingDuplicate) return this.conflict(receipt);
				const state = this.ledger.physicalState(canonical.entryId, report);
				if (state === "persisted") return this.confirmedSummaryReceipt(request, receipt);
				if (state === "conflict") return this.conflict(receipt);
			}
		}
		const movedCause = "the session identity changed before this usage was recorded";
		if (!identity.persisted)
			return sameIdentity(identity, this.ledger.identity()) ? this.appendInMemory(report) : unretained(movedCause);
		const slot = journalSlotOf(identity);
		const record: JournalRecord = {
			reportId: receipt.receiptId,
			payload: receipt,
			createdAt: new Date().toISOString(),
			...(receipt.summaryAccounting !== undefined || request?.summarySpendPending === true
				? { summarySpendPending: true }
				: {}),
		};
		// Why this receipt has no journal copy, if it has none. The ledger row is never refused for it: only retention is skipped.
		const refusal = journalRefusalOf(receipt, record);
		// The lease's identity is judged against the live ledger: a session that has moved on never receives this usage.
		if (!sameIdentity(identity, this.ledger.identity())) {
			if (slot === undefined) return unretained(movedCause);
			if (refusal !== undefined) return unretained(refusal.cause, refusal.reason);
			return this.recordForeign(slot, record);
		}
		const known = this.held.get(receipt.receiptId);
		if (known) return this.deliverKnown(receipt, known);
		const entry: HeldReceipt = {
			payload: receipt,
			report,
			createdAt: record.createdAt,
			retained: false,
			journalable: slot !== undefined && refusal === undefined,
			...(refusal !== undefined ? { retainFailure: refusal } : {}),
		};
		this.held.set(receipt.receiptId, entry);
		this.revision += 1;
		return this.deliverHeld(receipt.receiptId, entry);
	}

	/** A receipt already held under its identity: the same payload is the same obligation; a different payload is evidence. */
	private deliverKnown(receipt: TypeSafeUsageReceipt, known: HeldReceipt): SemanticUsageOutcome {
		if (!samePayload(known.payload, receipt)) return this.conflict(receipt);
		return this.deliverHeld(receipt.receiptId, known);
	}

	/** A late response whose session identity has changed: retained to its own identity's journal only, never delivered here. */
	private recordForeign(slot: JournalSlot, record: JournalRecord): SemanticUsageOutcome {
		const outcome: JournalStandingOutcome = {};
		try {
			const movedAside = updateJournal(slot, retainRecordChange(slot, record, outcome));
			if (movedAside !== undefined) {
				this.warn(
					`The session's usage journal was corrupt and is preserved at ${basename(movedAside)}; its reports are not recovered automatically.`,
				);
				// Only the bound sidecar's own content is this owner's copy; another identity's file leaves the held state alone.
				if (this.boundSlot !== undefined && slot.path === this.boundSlot.path) this.evidenceMoved(undefined);
			}
		} catch (error) {
			const failure = classifyJournalFailure(error);
			return { kind: "unretained", reason: failure.reason, cause: failure.cause };
		}
		if (outcome.standing) {
			this.warnConflict(JOURNAL_CONFLICT_CAUSE);
			return { kind: "unretained", reason: "conflict", cause: JOURNAL_CONFLICT_CAUSE };
		}
		return {
			kind: "durably_pending",
			reason: "foreign_binding",
			cause: "the session identity changed before this usage was recorded; it stays with its original session file",
		};
	}

	/**
	 * Canonical delivery for a held entry: retain first when the journal can write, then the ledger step (always), then
	 * release the held record once its identical row is read back.
	 */
	private deliverHeld(reportId: string, entry: HeldReceipt): SemanticUsageOutcome {
		const slot = this.boundSlot;
		if (!entry.retained && entry.journalable && slot !== undefined) {
			// A different payload already stands for this identity in the journal: that record is the obligation, this one is evidence.
			if (this.retainOrWait(entry, slot) === "conflict") return unretained(JOURNAL_CONFLICT_CAUSE, "conflict");
		}
		if (entry.retained) this.clearUnresolved(reportId);
		if (this.isDisposed) {
			return this.pendingOutcome(
				entry,
				"disposed",
				"the session has ended; the report stays in its session journal",
			);
		}
		if (!sameIdentity(this.ledger.identity(), this.bound)) {
			return this.pendingOutcome(
				entry,
				"foreign_binding",
				"the session identity changed; the report stays with its original session file",
			);
		}
		const step = this.canonicalStep(entry.report);
		if (step.kind === "persisted") {
			this.acknowledge(reportId, entry);
			return { kind: "physically_recorded", scope: "ledger" };
		}
		if (step.kind === "conflict") {
			this.resolveConflict(reportId, entry, step.cause);
			return { kind: "unretained", reason: "conflict", cause: step.cause };
		}
		return this.pendingOutcome(entry, step.reason, step.cause);
	}

	/**
	 * Retention is one journal write. While the sidecar is unread, its retain operation is failing, or the journal is full,
	 * it is not attempted per response (each attempt can block on a locked file): the entry stays held, and the retry retains
	 * it once the journal can take it.
	 */
	private retainOrWait(entry: HeldReceipt, slot: JournalSlot): RetainOutcome | "waiting" {
		if (!this.loaded || !this.retainReady) {
			entry.retainFailure = { reason: "storage_refused", cause: NOT_READY_CAUSE };
			return "waiting";
		}
		if (this.retainFull) {
			entry.retainFailure = { reason: "capacity", cause: FULL_CAUSE };
			return "waiting";
		}
		return this.retain(entry, slot);
	}

	/** One ledger step: the existing canonical row, or one append, then the physical read-back of that row. */
	private canonicalStep(report: SemanticUsageReport): CanonicalStep {
		const pending = (
			reason: Extract<CanonicalStep, { kind: "pending" }>["reason"],
			cause: string,
		): CanonicalStep => ({
			kind: "pending",
			reason,
			cause,
		});
		// A fence this owner did not cause (another entry's failed write) is learned here, on the next step.
		if (this.ledger.persistenceUncertain()) this.noteLedgerFence(report.reportId);
		const existing = this.ledger.findCanonical(report.reportId);
		let entryId: string;
		if (existing) {
			if (!isDeepStrictEqual(normalizedReport(existing.data), normalizedReport(report)))
				return { kind: "conflict", cause: LEDGER_CONFLICT_CAUSE };
			entryId = existing.entryId;
		} else {
			if (this.fenceCause !== undefined) return pending("ledger_uncertain", this.fenceCause);
			try {
				entryId = this.ledger.append(report);
			} catch (error) {
				if (error instanceof SessionMutationBusyError && !this.ledger.persistenceUncertain()) {
					this.scheduleMutationIdleReconcile();
					return pending("ledger_unverified", causeOf(error));
				}
				// The kernel fences the manager on the first failed write: nothing more is appended to this file.
				this.noteLedgerFence(report.reportId);
				return pending("ledger_uncertain", causeOf(error));
			}
		}
		let state: "persisted" | "pending" | "conflict";
		try {
			state = this.ledger.physicalState(entryId, report);
		} catch (error) {
			// The row is in the ledger, but the session file could not be read to confirm it: it stays owed until a retry reads.
			this.scheduleRetry();
			return pending(
				"ledger_unverified",
				boundedCause(`the session file could not be read to confirm the row (${errorCodeOf(error)})`),
			);
		}
		if (state === "persisted") return { kind: "persisted" };
		if (state === "conflict") return { kind: "conflict", cause: ROW_CONFLICT_CAUSE };
		// A fenced manager never writes the buffered row either: the fence, not the missing first reply, is what holds it.
		if (this.fenceCause !== undefined) return pending("ledger_uncertain", this.fenceCause);
		return pending("deferred_first_reply", "the usage row is buffered until the first reply is written");
	}

	/** Append-only delivery for a session that writes no file: there is no sidecar and no physical row to confirm. */
	private appendInMemory(report: SemanticUsageReport): SemanticUsageOutcome {
		if (this.isDisposed) return { kind: "unretained", reason: "storage_refused", cause: "the session has ended" };
		try {
			const existing = this.ledger.findCanonical(report.reportId);
			if (existing) {
				if (!isDeepStrictEqual(normalizedReport(existing.data), normalizedReport(report))) {
					this.warnConflict(LEDGER_CONFLICT_CAUSE);
					return { kind: "unretained", reason: "conflict", cause: LEDGER_CONFLICT_CAUSE };
				}
				return { kind: "physically_recorded", scope: "process" };
			}
			this.ledger.append(report);
			return { kind: "physically_recorded", scope: "process" };
		} catch (error) {
			return { kind: "unretained", reason: "storage_refused", cause: causeOf(error) };
		}
	}

	private retain(entry: HeldReceipt, slot: JournalSlot): RetainOutcome {
		const summarySpendPending =
			entry.summarySpendPending ?? (entry.payload.summaryAccounting !== undefined ? true : undefined);
		const record: JournalRecord = {
			reportId: entry.report.reportId,
			payload: entry.payload,
			createdAt: entry.createdAt,
			...(summarySpendPending !== undefined ? { summarySpendPending } : {}),
			...(entry.canonicalConfirmed === true ? { canonicalConfirmed: true } : {}),
		};
		const outcome: JournalStandingOutcome = {};
		try {
			this.writeJournal("retain", slot, retainRecordChange(slot, record, outcome), entry);
		} catch (error) {
			entry.retainFailure = this.failJournal("retain", error);
			return "failed";
		}
		if (outcome.standing) {
			// The standing record is the obligation for this identity; the newcomer's payload is already kept as evidence.
			this.held.set(record.reportId, standingEntry(outcome.standing));
			this.revision += 1;
			this.warnConflict(JOURNAL_CONFLICT_CAUSE);
			return "conflict";
		}
		entry.retained = true;
		entry.retainFailure = undefined;
		return "retained";
	}

	private pendingOutcome(entry: HeldReceipt, reason: SemanticUsagePendingReason, cause: string): SemanticUsageOutcome {
		if (entry.retained) return { kind: "durably_pending", reason, cause };
		// No journal at all (a persisted session whose id fails the kernel's session id rule): the ledger row decides, and only a pending
		// row is reported. A receipt the journal's format or bound refuses has its reason in retainFailure instead.
		if (this.boundSlot === undefined) return unretained(UNSAFE_SESSION_ID_CAUSE);
		const failure = entry.retainFailure ?? { reason: "storage_refused", cause: "retention was not attempted" };
		return unretained(boundedCause(`${cause}; the report is not retained: ${failure.cause}`), failure.reason);
	}

	/**
	 * The row is confirmed, so the held record is released now. Its journal copy is removed when the journal can write;
	 * until then it is a confirmed row's stale copy, counted as evidence and never as pending or not retained.
	 */
	private acknowledge(reportId: string, entry: HeldReceipt): void {
		this.held.delete(reportId);
		this.revision += 1;
		const slot = this.boundSlot;
		if (slot === undefined || (!entry.retained && !this.unresolved.has(reportId))) return;
		this.staleCopies.set(reportId, entry.payload);
		this.clearUnresolved(reportId);
		if (this.removeReady) this.retireCopy(slot, reportId, entry.payload);
	}

	private clearUnresolved(reportId: string): void {
		const changed = this.unresolved.delete(reportId);
		this.undispatchedRequests.delete(reportId);
		this.warnedRequests.delete(reportId);
		this.revision += Number(changed);
		if (changed) {
			if (!hasSummaryUnresolvedCandidate(this.unresolved)) this.syncObserveTimer();
			this.notifySpending();
		}
	}

	private retireCopy(slot: JournalSlot, reportId: string, payload: TypeSafeUsageReceipt): void {
		const change: JournalChange =
			payload.summaryAccounting !== undefined
				? confirmCanonicalSummaryChange(reportId, payload)
				: (current) =>
						current === undefined
							? undefined
							: withoutRecord(current, reportId, payload, new Date().toISOString());
		try {
			this.writeJournal("remove", slot, change, undefined);
			this.staleCopies.delete(reportId);
		} catch (error) {
			const failure = this.failJournal("remove", error);
			this.warnOnce(
				"remove",
				`The session's usage journal could not be updated (${failure.cause}); its records are retried.`,
			);
		}
	}

	/** Retries stale copies in order; after a failed removal the rest wait, so a failing journal is not written per copy. */
	private removeStaleCopies(slot: JournalSlot): void {
		let attempted = false;
		for (const [reportId, payload] of [...this.staleCopies]) {
			if (attempted && !this.removeReady) break;
			attempted = true;
			this.retireCopy(slot, reportId, payload);
		}
	}

	/**
	 * A canonical row that differs from the held payload: the held payload is evidence and its own journal copy is removed;
	 * a different record standing in the journal for this identity is adopted, so its own delivery continues.
	 */
	private resolveConflict(reportId: string, entry: HeldReceipt, cause: string): void {
		const result = this.keepConflict(entry.payload, entry);
		if (!result.written) return;
		this.held.delete(reportId);
		if (result.standing) this.held.set(reportId, standingEntry(result.standing));
		this.revision += 1;
		this.warnConflict(cause);
	}

	private conflict(receipt: TypeSafeUsageReceipt): SemanticUsageOutcome {
		this.keepConflict(receipt, undefined);
		this.warnConflict(RECEIPT_CONFLICT_CAUSE);
		return { kind: "unretained", reason: "conflict", cause: RECEIPT_CONFLICT_CAUSE };
	}

	/**
	 * Writes one conflicting payload as evidence in the same journal write that removes the held record it contradicts (only
	 * its own copy: the held payload's journal record). Reports the standing record of another payload, if one holds the identity.
	 */
	private keepConflict(
		payload: TypeSafeUsageReceipt,
		held: HeldReceipt | undefined,
	): { written: boolean; standing?: JournalRecord } {
		const slot = this.boundSlot;
		if (slot === undefined) return { written: true };
		const seenAt = new Date().toISOString();
		const outcome: { standing?: JournalRecord } = {};
		const operation: WriteOperation = held === undefined ? "retain" : "remove";
		try {
			this.writeJournal(
				operation,
				slot,
				(current) => {
					const base = current ?? emptyJournal(slot, seenAt);
					const next =
						held === undefined
							? base
							: (withoutRecord(base, held.report.reportId, held.payload, seenAt) ?? emptyJournal(slot, seenAt));
					const standing = next.records.find((record) => record.reportId === payload.receiptId);
					if (standing && !samePayload(standing.payload, payload)) outcome.standing = standing;
					return withConflict(next, { reportId: payload.receiptId, payload, seenAt });
				},
				undefined,
			);
			return { written: true, standing: outcome.standing };
		} catch (error) {
			const failure = this.failJournal(operation, error);
			this.warnOnce(
				operation,
				`The session's usage journal could not be updated (${failure.cause}); its records are retried.`,
			);
			return { written: false };
		}
	}

	/** Locked writes recover only that operation; quarantine requires re-retaining the other held copies. */
	private writeJournal(
		operation: WriteOperation,
		slot: JournalSlot,
		change: JournalChange,
		keep: HeldReceipt | undefined,
	): void {
		const movedAside = updateJournal(slot, change);
		if (operation === "retain") this.retainReady = true;
		else {
			this.removeReady = true;
			// A removal frees space: a record refused for capacity may now be written.
			this.retainFull = false;
		}
		this.operationRecovered(operation);
		if (movedAside === undefined) return;
		this.warn(
			`The session's usage journal was corrupt and is preserved at ${basename(movedAside)}; its reports are not recovered automatically.`,
		);
		this.evidenceMoved(keep);
	}

	/** The moved-aside copies went with the evidence: held records are retained again, and stale copies are simply gone. */
	private evidenceMoved(keep: HeldReceipt | undefined): void {
		this.baselineUncertain = true;
		this.notifySpending();
		for (const entry of this.held.values()) {
			if (entry === keep || !entry.journalable) continue;
			entry.retained = false;
			entry.retainFailure = undefined;
		}
		this.staleCopies.clear();
		this.scheduleReconcile();
	}

	/** Classifies one failed write. A capacity refusal holds further writes for the pass; any other failure marks that operation not ready and arms the retry. */
	private failJournal(operation: WriteOperation, error: unknown): JournalFailure {
		const failure = classifyJournalFailure(error);
		if (failure.reason === "capacity") {
			if (operation === "retain") {
				if (!this.retainFull)
					harnessLog.warn("cost", "the usage journal is full: further records wait until one is removed", () => ({
						held: this.held.size,
					}));
				this.retainFull = true;
			}
			return failure;
		}
		const wasReady = operation === "retain" ? this.retainReady : this.removeReady;
		if (wasReady)
			harnessLog.warn("cost", "a usage journal write failed; it is retried", () => ({
				operation,
				reason: failure.reason,
				held: this.held.size,
			}));
		if (operation === "retain") this.retainReady = false;
		else this.removeReady = false;
		this.scheduleRetry();
		return failure;
	}

	/** Other identities' sidecars beside this session file: unmatched evidence, listed once and never charged here. */
	private listUnmatched(slot: JournalSlot): void {
		let names: string[];
		try {
			names = foreignJournalPaths(slot.sessionFile, slot.sessionId).map((path) => basename(path));
		} catch (error) {
			this.warn(`${causeOf(error)}; other session identities' journals are not reported.`);
			return;
		}
		if (names.length === 0) return;
		this.unmatched = names;
		// The host bounds a warning to 500 characters; two names plus a count keep the whole message under that.
		const listed = names.slice(0, UNMATCHED_NAMES_IN_WARNING).join(", ");
		const extra = names.length - UNMATCHED_NAMES_IN_WARNING;
		const more = extra > 0 ? ` and ${extra} more` : "";
		this.warn(
			`${names.length} pending usage journal(s) from another session identity are kept as evidence and are not charged to this session: ${listed}${more}.`,
		);
	}

	/**
	 * Adopts a validated journal. A held newcomer whose identity the journal holds with another payload is evidence first
	 * (written beside the journal's record); a failed evidence write leaves the sidecar unadopted until a retry. Returns false then.
	 */
	private adoptDocument(document: JournalDocument | undefined): boolean {
		for (const request of document?.unresolved ?? []) this.unresolved.set(request.requestId, request);
		for (const record of document?.records ?? []) {
			const held = this.held.get(record.reportId);
			if (!held || samePayload(held.payload, record.payload)) continue;
			if (!this.keepConflict(held.payload, undefined).written) return false;
			this.held.delete(record.reportId);
			this.warnConflict(JOURNAL_CONFLICT_CAUSE);
		}
		for (const record of document?.records ?? []) {
			const held = this.held.get(record.reportId);
			if (held) {
				held.retained = true;
				continue;
			}
			this.held.set(record.reportId, standingEntry(record));
		}
		this.revision += 1;
		this.reconcileUnresolved();
		for (const [id, request] of this.unresolved) if (request.undispatched !== true) this.reportUnresolvedRequest(id);
		this.notifySpending();
		this.syncObserveTimer();
		return true;
	}

	/** A physically proven summary is replayed only against the meter's standing reservation. */
	private confirmedSummaryReceipt(
		request: UnresolvedUsageRequest | undefined,
		receipt: TypeSafeUsageReceipt,
	): SemanticUsageOutcome {
		if (request?.summarySpendPending) {
			if (!this.boundSlot) return { kind: "unretained", reason: "storage_refused", cause: UNSAFE_SESSION_ID_CAUSE };
			try {
				reconcileCanonicalSummarySpend(this.boundSlot, request, receipt);
			} catch (error) {
				return { kind: "unretained", ...this.failJournal("retain", error) };
			}
		}
		return { kind: "physically_recorded", scope: "ledger" };
	}

	private retireMeterCancelled(receiptId: string): void {
		const oldest = this.meterCancelledRequests.values().next().value;
		if (this.meterCancelledRequests.size >= SEMANTIC_USAGE_JOURNAL_MAX_RECORDS && oldest !== undefined)
			this.meterCancelledRequests.delete(oldest);
		this.meterCancelledRequests.add(receiptId);
		this.clearUnresolved(receiptId);
	}

	private syncRetiredUndispatched(): void {
		if (!this.boundSlot || this.isDisposed || !sameIdentity(this.bound, this.ledger.identity())) return;
		for (const id of retiredUndispatchedRequestIds(this.boundSlot, this.unresolved)) this.retireMeterCancelled(id);
	}

	/** Recover a crash between canonical persistence and removal of pre-dispatch uncertainty. */
	private reconcileUnresolved(): void {
		const slot = this.boundSlot;
		if (!slot || this.isDisposed || !sameIdentity(this.bound, this.ledger.identity())) return;
		this.syncRetiredUndispatched();
		for (const [id, request] of this.unresolved) {
			const row = this.ledger.findCanonical(id);
			if (!row || row.conflictingDuplicate || !isPlainRecord(row.data)) continue;
			const { reportId, ...data } = row.data;
			const receipt = parseTypeSafeUsageReceipt({ ...data, receiptId: reportId });
			if (!receipt || !requestMatchesReceipt(request, receipt)) continue;
			if (this.ledger.physicalState(row.entryId, semanticUsageReportOf(receipt)) !== "persisted") continue;
			if (request.summarySpendPending === true) {
				if (this.confirmedSummaryReceipt(request, receipt).kind === "unretained") continue;
				this.clearUnresolved(id);
				continue;
			}
			this.staleCopies.set(id, receipt);
			this.clearUnresolved(id);
			if (this.removeReady) this.retireCopy(slot, id, receipt);
		}
	}

	private load(slot: JournalSlot): void {
		try {
			if (!this.adoptDocument(readJournal(slot))) return;
			this.loaded = true;
			this.operationRecovered("read");
		} catch (error) {
			if (error instanceof SemanticUsageJournalError && error.reason === "corrupt") {
				this.quarantine(slot, error.message);
				return;
			}
			const failure = classifyJournalFailure(error);
			this.scheduleRetry();
			this.warnOnce(
				"read",
				`The session's usage journal is unavailable (${failure.cause}); its pending reports are retried.`,
			);
		}
	}

	/**
	 * Corrupt content is moved aside under the lock. The change re-reads the file there: a valid journal found by then is kept
	 * and adopted, never removed; a journal that was moved aside leaves nothing to keep.
	 */
	private quarantine(slot: JournalSlot, reason: string): void {
		let locked: JournalDocument | undefined;
		try {
			const movedAside = updateJournal(slot, (current) => {
				locked = current;
				return current;
			});
			if (!this.adoptDocument(locked)) return;
			this.loaded = true;
			this.operationRecovered("read");
			this.operationRecovered("quarantine");
			if (movedAside !== undefined) {
				this.evidenceMoved(undefined);
				this.warn(
					`The session's usage journal could not be trusted (${boundedCause(reason)}); it is preserved at ${basename(movedAside)} and its reports are not recovered automatically.`,
				);
			}
		} catch (error) {
			const failure = classifyJournalFailure(error);
			this.scheduleRetry();
			this.warnOnce(
				"quarantine",
				`The session's usage journal is not preserved (${failure.cause}); no new usage is retained until it is.`,
			);
		}
	}

	/** Probes retention with one write that keeps the content; a success recovers the retain operation only. */
	private probe(slot: JournalSlot): void {
		try {
			this.writeJournal("retain", slot, (current) => current, undefined);
		} catch (error) {
			const failure = this.failJournal("retain", error);
			this.warnOnce(
				"retain",
				`The session's usage journal is unavailable (${failure.cause}); its pending reports are retried.`,
			);
		}
	}

	/**
	 * One pass: the sidecar is read or probed as needed, then every held receipt goes through the ledger step. Journal
	 * writes are skipped while their operation is not ready, so a failing journal is not written per receipt.
	 */
	private reconcile(): void {
		this.failedThisPass = false;
		this.retainFull = false;
		const slot = this.boundSlot;
		if (slot !== undefined) {
			if (!this.loaded) this.load(slot);
			if (this.loaded && !this.retainReady) this.probe(slot);
		}
		for (const requestId of this.undispatchedRequests) {
			try {
				this.retireUndispatchedRequest(requestId);
			} catch (error) {
				this.warnOnce(
					"remove",
					`An undispatched request reservation could not be retired (${causeOf(error)}); its removal will be retried.`,
				);
			}
		}
		for (const [reportId, entry] of [...this.held]) {
			try {
				const fencedBefore = this.fenceCause !== undefined;
				const outcome = this.deliverHeld(reportId, entry);
				// A step that fences the manager (its own failed append, or a flag another write left) leaves this receipt pending
				// because of a failed write. No caller waits for a reconcile pass, so the pass tells it, with its own cause. A
				// conflict is not a write failure and keeps its own reporting.
				const conflict = outcome.kind === "unretained" && outcome.reason === "conflict";
				if (!fencedBefore && this.fenceCause !== undefined && !conflict)
					this.warnUnrecorded(outcome, entry.payload.route);
			} catch (error) {
				this.warnUnrecorded(this.unexpectedOutcome(reportId, error), this.held.get(reportId)?.payload.route);
			}
		}
		this.reconcileUnresolved();
		if (slot !== undefined) this.removeStaleCopies(slot);
		if (!this.failedThisPass) {
			this.retryDelayMs = RETRY_MIN_MS;
			this.operationRecovered("reconcile");
		}
		this.syncObserveTimer();
	}

	private clearTimer(handle: unknown): undefined {
		if (handle !== undefined) this.timers.clearTimeout(handle);
		return undefined;
	}

	private syncObserveTimer(): void {
		if (!this.boundSlot || this.isDisposed || !hasSummaryUnresolvedCandidate(this.unresolved)) {
			this.observeTimer = this.clearTimer(this.observeTimer);
			return;
		}
		if (this.observeTimer !== undefined) return;
		this.observeTimer = this.timers.setTimeout(() => {
			this.observeTimer = undefined;
			if (this.isDisposed) return;
			this.syncRetiredUndispatched();
			this.syncObserveTimer();
		}, SUMMARY_OBSERVE_INTERVAL_MS);
	}

	/** A scheduled or constructor pass never throws out of its callback: an unexpected failure is reported and retried. */
	private runReconcile(): void {
		try {
			if (this.ledger.persistenceUncertain()) this.noteLedgerFence();
			this.reconcile();
		} catch (error) {
			this.scheduleRetry();
			this.warnOnce(
				"reconcile",
				`The session's usage journal could not be reconciled (${causeOf(error)}); its pending reports are retried.`,
			);
		}
	}

	private scheduleMutationIdleReconcile(): void {
		if (!this.ledger.whenMutationIdle) this.scheduleRetry();
		else if (!this.mutationIdleWaiting && !this.isDisposed) {
			this.mutationIdleWaiting = true;
			const finish = (ok: boolean): void => {
				this.mutationIdleWaiting = false;
				if (!ok) this.scheduleRetry();
				else if (!this.isDisposed) this.scheduleReconcile();
			};
			void this.ledger.whenMutationIdle().then(
				() => finish(true),
				() => finish(false),
			);
		}
	}

	/** Event-driven wake-up after a persisted batch. While a backoff retry is armed, storage is failing: the timer resumes the work. */
	private scheduleReconcile(): void {
		if (this.reconcileQueued || this.isDisposed || this.retryTimer !== undefined) return;
		if (this.held.size === 0 && this.unresolved.size === 0 && this.staleCopies.size === 0) return;
		this.reconcileQueued = true;
		queueMicrotask(() => {
			this.reconcileQueued = false;
			if (!this.isDisposed && this.retryTimer === undefined) this.runReconcile();
		});
	}

	/**
	 * Backoff for failed journal operations only: one alarm at a time on the `semantic-usage` port, from 1 s doubling to 60 s.
	 * The port's default alarm is unreferenced, so a pending retry never holds a one-shot process open.
	 */
	private scheduleRetry(): void {
		this.failedThisPass = true;
		if (this.retryTimer !== undefined || this.isDisposed) return;
		const delay = this.retryDelayMs;
		this.retryDelayMs = Math.min(delay * 2, RETRY_MAX_MS);
		this.retryTimer = this.timers.setTimeout(() => {
			this.retryTimer = undefined;
			if (!this.isDisposed) this.runReconcile();
		}, delay);
	}

	/** An unexpected failure is an unconfirmed obligation: typed, retried, and never thrown into a caller. */
	private unexpectedOutcome(reportId: string, error: unknown): SemanticUsageOutcome {
		this.scheduleRetry();
		const cause = boundedCause(`the session journal could not be confirmed (${causeOf(error)})`);
		const entry = this.held.get(reportId);
		return entry
			? this.pendingOutcome(entry, "ledger_uncertain", cause)
			: { kind: "unretained", reason: "storage_refused", cause };
	}

	private warnUnrecorded(outcome: SemanticUsageOutcome, route?: SystemOneUsageRoute): void {
		if (outcome.kind === "physically_recorded") return;
		const subject = usageSubject(route);
		if (outcome.kind === "durably_pending") {
			const message = `${subject} is pending, not yet in this session's usage record (${outcome.cause}); ${PENDING_SUFFIX[outcome.reason]}.`;
			// One fence is one fact for the whole session: its pending receipts warn once, not once per receipt.
			if (outcome.reason === "ledger_uncertain") this.warnOnce("ledger", message);
			else this.warn(message);
			return;
		}
		this.warn(
			`${subject} could not be retained (${outcome.cause}); its spend is not in this session's usage record.`,
		);
	}

	private warnConflict(cause: string): void {
		this.warn(
			`A System One usage receipt conflicts with a recorded report of the same identity (${cause}); its payload is kept as evidence.`,
		);
	}

	/**
	 * The kernel fences the manager on a failed write, whichever entry made it. The fence is one fact for the session and is
	 * told once. Retained receipts held before it still carry the earlier deferred wording, so they are told the fence now.
	 * `steppingId` is the receipt whose step found or caused the fence: its caller (or the reconcile pass) tells it with its own
	 * pending outcome, so it is not told again here. Nothing is emitted when no other retained receipt is held.
	 */
	private noteLedgerFence(steppingId?: string): void {
		if (this.fenceCause !== undefined) return;
		this.fenceCause = UNCERTAIN_LEDGER_CAUSE;
		// One notice per kind of usage held before the fence: the stepping receipt is told by its own outcome.
		const routes = new Set<SystemOneUsageRoute | undefined>();
		for (const entry of this.held.values()) {
			if (entry.retained && entry.report.reportId !== steppingId) routes.add(entry.payload.route);
		}
		for (const route of routes) {
			this.warnUnrecorded(
				{ kind: "durably_pending", reason: "ledger_uncertain", cause: UNCERTAIN_LEDGER_CAUSE },
				route,
			);
		}
	}

	/** A retry-driven message: emitted once per distinct text per operation until that operation succeeds again. */
	private warnOnce(operation: JournalOperation, message: string): void {
		const warned = this.warnedByOperation.get(operation) ?? new Set<string>();
		if (warned.has(message)) return;
		warned.add(message);
		this.warnedByOperation.set(operation, warned);
		this.warn(message);
	}

	private operationRecovered(operation: JournalOperation): void {
		this.warnedByOperation.delete(operation);
	}

	private warn(message: string): void {
		if (this.warnSink) return void this.warnSink(message);
		// Before diagnostics are bound, the first warnings are kept and the rest are counted; bind reports the count.
		if (this.bufferedWarnings.length < MAX_BUFFERED_WARNINGS) this.bufferedWarnings.push(message);
		else this.droppedWarnings += 1;
	}
}

const deliveries = new WeakMap<SessionManager, SemanticUsageDelivery>();

/**
 * The one usage owner of a session manager. The reviewer, the admission path and the session share it, so a session
 * has one owner; a disposed owner is replaced by a fresh one that recovers the same journal.
 */
export function sessionSemanticUsageOf(manager: SessionManager, timers?: TimerPort): SessionSemanticUsageDelivery {
	const existing = deliveries.get(manager);
	if (existing && !existing.disposed) return existing;
	// A replacement keeps its disposed owner's clock: a caller without a port never moves the retry to the system clock.
	const delivery = new SemanticUsageDelivery(
		createSessionManagerLedgerPort(manager),
		timers ?? existing?.timers ?? SYSTEM_TIMER_PORT,
		() => captureSessionAccountingOrigin(manager),
	);
	deliveries.set(manager, delivery);
	return delivery;
}

/**
 * Disposes a discarded session's owner (idempotent): its final reconcile runs here, so the runtime decides the session file
 * only after it. Never creates an owner.
 */
export function disposeDiscardedSessionUsage(manager: SessionManager): void {
	deliveries.get(manager)?.dispose();
}

/** Produces a discarded session's routed handoff with the runtime's file decision. Never creates an owner. */
export function finishDiscardedSessionUsage(manager: SessionManager, disposition: DiscardDisposition): void {
	deliveries.get(manager)?.emitDiscardHandoff(disposition);
}

/** Releases a discarded session's owner from the route once its warnings are taken. Never creates an owner. */
export function releaseDiscardedSessionUsage(manager: SessionManager): void {
	deliveries.get(manager)?.detachDiagnostics();
}

/**
 * Routes a discarded session's owner warnings (its dispose handoff, and any buffered before the route) to `warn`. Never
 * creates an owner: a session that never had one has no warnings to route, and creating one would recover the journal again.
 */
export function routeDiscardedSessionUsage(manager: SessionManager, warn: (message: string) => void): void {
	deliveries.get(manager)?.routeDiscardedWarnings(warn);
}
