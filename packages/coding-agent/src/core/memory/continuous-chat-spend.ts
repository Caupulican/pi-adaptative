import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import {
	isProcessOwnerRecord,
	judgeOwner,
	type OwnerStanding,
	ownProcessOwner,
	type ProcessOwner,
} from "../../kernel/reliability/owner-identity.ts";
import { DEFAULT_RETRY_POLICY } from "../../kernel/reliability/retry.ts";
import { isSessionIdentity } from "../../kernel/session/session-identity.ts";
import { readOptionalBoundedTextFileSync } from "../../kernel/storage/bounded-file.ts";
import { type FaultableFs, nodeFs } from "../../kernel/storage/faultable-fs.ts";
import { receiptCountsAgainstDollars, type SpendBilling } from "../cost/request-spend-budget.ts";
import {
	acknowledgeSummarySpend,
	cancelUndispatchedSummarySpend,
	readSummarySpendReceipt,
	requestSummarySpendRecovery,
} from "../cost/semantic-usage-journal.ts";
import { type SemanticUsageLedgerIdentity, sameIdentity } from "../cost/session-ledger-port.ts";
import { isMissingFileError, withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import type { TimerPort } from "../util/timer-port.ts";
import { hasOnlyKeys, isPlainRecord } from "../util/value-guards.ts";

/** What the chat's background summaries may spend per day on metered (API) models when the setting is unset. */
export const DEFAULT_CONTINUOUS_CHAT_COMPACTION_MAX_USD_PER_DAY = 10;
export const CONTINUOUS_CHAT_ACCOUNTING_COOLDOWN_MS = DEFAULT_RETRY_POLICY.maxDelayMs;

export type ContinuousChatUnresolvedReason = "unknown_usage" | "abandoned_claim" | "pending_ack";

export interface ContinuousChatUnresolvedCircuit {
	readonly key: string;
	readonly status: Circuit["status"];
	readonly token: string;
	readonly sessionId?: string;
	readonly sessionDay?: string;
	readonly reason: ContinuousChatUnresolvedReason;
	readonly ownerActionable: boolean;
}

export interface ContinuousChatAccountingRepairResult {
	readonly cleared: number;
	readonly remaining: number;
	readonly tokens: readonly string[];
}
const MAX_CIRCUITS = 256;
const MAX_STATE_BYTES = 256 * 1024;
const SETTLEMENT_HEADROOM_PER_ACTIVE_BYTES = 256;
const SETTLEMENT_TOTALS_HEADROOM_BYTES = 64;
const MAX_SCOPE_PENDING_CANCELS = 256;
const MAX_SCOPE_PENDING_CANCEL_BYTES = 64 * 1024;
const ZERO_TOKEN = "00000000-0000-0000-0000-000000000000";
const KEY_PATTERN = /^[a-f0-9]{64}$/;
const LEGACY_CANCEL_SCOPE = "__legacy__";
const TOKEN_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function isUtcDay(value: unknown): value is string {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const time = Date.parse(`${value}T00:00:00.000Z`);
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function isObservationTime(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		Number.isFinite(new Date(value).getTime())
	);
}

function recoveryIdentity(value: unknown): SemanticUsageLedgerIdentity | undefined {
	if (
		!isPlainRecord(value) ||
		!hasOnlyKeys(value, ["sessionId", "sessionFile", "headerTimestamp", "persisted"]) ||
		value.persisted !== true ||
		typeof value.sessionId !== "string" ||
		!isSessionIdentity(value.sessionId) ||
		typeof value.sessionFile !== "string" ||
		value.sessionFile.length > 4096 ||
		!isAbsolute(value.sessionFile) ||
		/[\u0000-\u001f\u007f]/u.test(value.sessionFile) ||
		typeof value.headerTimestamp !== "string" ||
		value.headerTimestamp.length === 0 ||
		value.headerTimestamp.length > 200
	)
		return undefined;
	return {
		sessionId: value.sessionId,
		sessionFile: value.sessionFile,
		headerTimestamp: value.headerTimestamp,
		persisted: true,
	};
}

function pendingAckOf(value: unknown): PendingAck | undefined {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, ["identity", "costUsd", "observedAtMs", "ackStarted"]))
		return undefined;
	const identity = recoveryIdentity(value.identity);
	if (
		!identity ||
		typeof value.costUsd !== "number" ||
		!Number.isFinite(value.costUsd) ||
		value.costUsd < 0 ||
		!isObservationTime(value.observedAtMs) ||
		typeof value.ackStarted !== "boolean"
	)
		return undefined;
	return { identity, costUsd: value.costUsd, observedAtMs: value.observedAtMs, ackStarted: value.ackStarted };
}

type Circuit =
	| {
			status: "held";
			until: number;
			token: string;
			pendingAck?: PendingAck;
			pendingCancel?: SemanticUsageLedgerIdentity;
	  }
	| { status: "flight"; token: string; owner: ProcessOwner; identity?: SemanticUsageLedgerIdentity }
	| { status: "reserved"; token: string; owner: ProcessOwner; identity?: SemanticUsageLedgerIdentity }
	| { status: "unknown"; token: string; identity?: SemanticUsageLedgerIdentity }
	| { status: "settled"; token: string; pendingAck?: PendingAck };
interface PendingAck {
	identity: SemanticUsageLedgerIdentity;
	costUsd: number;
	observedAtMs: number;
	ackStarted: boolean;
}
interface PendingCancel {
	token: string;
	identity: SemanticUsageLedgerIdentity;
}
interface SpendState {
	schemaVersion: 3;
	day: string;
	usd: number;
	/** Known measured charges outside `day`; not a reconstruction of lifetime provider billing. */
	archivedMeasuredUsd: number;
	circuits: Record<string, Circuit>;
	pendingCancels?: PendingCancel[];
}

/** A physical request is already outstanding, or its accounting is cooling down. */
export class ContinuousChatAccountingBusy extends Error {}

/** A dead physical request has no safely reconciled usage evidence. */
export class ContinuousChatAccountingUnresolved extends Error {
	constructor() {
		super("Memory summaries wait for an earlier request's usage receipt to be reconciled.");
		this.name = "ContinuousChatAccountingUnresolved";
	}
}

/** A replacement may have committed; the caller must retain this token until it can settle it. */
export class ContinuousChatAccountingClaimWriteError extends Error {
	readonly token: string;
	constructor(token: string, cause: unknown) {
		super("Memory summary accounting claim could not be confirmed.", { cause });
		this.name = "ContinuousChatAccountingClaimWriteError";
		this.token = token;
	}
}

/** Liveness is injectable so ownership decisions share the host's one authority. */
export interface ContinuousChatSpendOwnerPort {
	own(): ProcessOwner;
	judge(owner: ProcessOwner): OwnerStanding;
}

/** Receipt storage boundary; production uses the semantic journal, with injection for deterministic fault tests. */
export interface ContinuousChatSpendJournalPort {
	read: typeof readSummarySpendReceipt;
	acknowledge: typeof acknowledgeSummarySpend;
	cancelUndispatched: typeof cancelUndispatchedSummarySpend;
	requestRecovery: typeof requestSummarySpendRecovery;
}

/**
 * Account-shared summary spend and physical request custody. Each model/session identity has one physical slot,
 * reducing background concurrency from eight jobs to one per identity so an unrecorded failure cannot race another
 * process. The locked claim is written before dispatch, and only its token can settle it. Dead owners are re-parked;
 * live, foreign and unknown owners remain fenced. Unknown historical journal obligations are not resolved here.
 */
export class ContinuousChatSpendMeter {
	private readonly file: string;
	private readonly maxUsdPerDay: () => number;
	readonly timers: TimerPort;
	private readonly owners: ContinuousChatSpendOwnerPort;
	private readonly fs: FaultableFs | undefined;
	private readonly journal: ContinuousChatSpendJournalPort;
	/** The model registry a recovered receipt's model is read by; without it every recovered charge is metered. */
	private readonly billing: SpendBilling | undefined;
	constructor(
		file: string,
		maxUsdPerDay: () => number,
		timers: TimerPort,
		owners: ContinuousChatSpendOwnerPort = { own: ownProcessOwner, judge: judgeOwner },
		fs?: FaultableFs,
		journal: ContinuousChatSpendJournalPort = {
			read: readSummarySpendReceipt,
			acknowledge: acknowledgeSummarySpend,
			cancelUndispatched: cancelUndispatchedSummarySpend,
			requestRecovery: requestSummarySpendRecovery,
		},
		billing?: SpendBilling,
	) {
		this.file = file;
		this.maxUsdPerDay = maxUsdPerDay;
		this.timers = timers;
		this.owners = owners;
		this.fs = fs;
		this.journal = journal;
		this.billing = billing;
	}
	private today(): string {
		return new Date(this.timers.now()).toISOString().slice(0, 10);
	}
	private read(): SpendState {
		const text = readOptionalBoundedTextFileSync(this.file, MAX_STATE_BYTES, "Continuous-chat spend");
		if (text === undefined)
			return { schemaVersion: 3, day: this.today(), usd: 0, archivedMeasuredUsd: 0, circuits: {} };
		const value: unknown = JSON.parse(text);
		if (
			!isPlainRecord(value) ||
			!(
				(value.schemaVersion === undefined && hasOnlyKeys(value, ["day", "usd"]) && value.circuits === undefined) ||
				(value.schemaVersion === 1 &&
					hasOnlyKeys(value, ["schemaVersion", "day", "usd", "circuits"]) &&
					isPlainRecord(value.circuits)) ||
				(value.schemaVersion === 2 &&
					hasOnlyKeys(value, ["schemaVersion", "day", "usd", "archivedMeasuredUsd", "circuits"]) &&
					isPlainRecord(value.circuits) &&
					typeof value.archivedMeasuredUsd === "number" &&
					Number.isFinite(value.archivedMeasuredUsd) &&
					value.archivedMeasuredUsd >= 0) ||
				(value.schemaVersion === 3 &&
					hasOnlyKeys(value, [
						"schemaVersion",
						"day",
						"usd",
						"archivedMeasuredUsd",
						"circuits",
						"pendingCancels",
					]) &&
					isPlainRecord(value.circuits) &&
					typeof value.archivedMeasuredUsd === "number" &&
					Number.isFinite(value.archivedMeasuredUsd) &&
					value.archivedMeasuredUsd >= 0)
			) ||
			!isUtcDay(value.day) ||
			typeof value.usd !== "number" ||
			!Number.isFinite(value.usd) ||
			value.usd < 0 ||
			(value.circuits !== undefined && !isPlainRecord(value.circuits))
		)
			throw new Error("Continuous-chat spend state is invalid.");
		const circuits: Record<string, Circuit> = {};
		const pendingCancels: PendingCancel[] = [];
		const seenCancelTokens = new Set<string>();
		const pushPendingCancel = (token: string, identity: SemanticUsageLedgerIdentity): void => {
			if (seenCancelTokens.has(token)) return;
			seenCancelTokens.add(token);
			pendingCancels.push({ token, identity });
		};
		if (value.pendingCancels !== undefined) {
			if (!Array.isArray(value.pendingCancels)) throw new Error("Continuous-chat accounting state is invalid.");
			for (const entry of value.pendingCancels) {
				if (
					!isPlainRecord(entry) ||
					!hasOnlyKeys(entry, ["token", "identity"]) ||
					typeof entry.token !== "string" ||
					!TOKEN_PATTERN.test(entry.token)
				)
					throw new Error("Continuous-chat accounting state is invalid.");
				const cancelIdentity = recoveryIdentity(entry.identity);
				if (!cancelIdentity) throw new Error("Continuous-chat accounting state is invalid.");
				pushPendingCancel(entry.token, cancelIdentity);
			}
		}
		const entries = Object.entries(value.circuits ?? {});
		if (entries.length > MAX_CIRCUITS) throw new Error("Continuous-chat accounting state exceeds its bound.");
		for (const [key, item] of entries) {
			if (
				!KEY_PATTERN.test(key) ||
				!isPlainRecord(item) ||
				typeof item.token !== "string" ||
				!TOKEN_PATTERN.test(item.token)
			)
				throw new Error("Continuous-chat accounting state is invalid.");
			const identity = item.identity === undefined ? undefined : recoveryIdentity(item.identity);
			const pendingAck = item.pendingAck === undefined ? undefined : pendingAckOf(item.pendingAck);
			const pendingCancel = item.pendingCancel === undefined ? undefined : recoveryIdentity(item.pendingCancel);
			if (value.schemaVersion !== 3 && (identity || pendingAck || pendingCancel || item.status === "unknown"))
				throw new Error("Continuous-chat accounting state is invalid.");
			if (
				(item.identity !== undefined && !identity) ||
				(item.pendingAck !== undefined && !pendingAck) ||
				(item.pendingCancel !== undefined && !pendingCancel)
			)
				throw new Error("Continuous-chat accounting state is invalid.");
			if (
				item.status === "held" &&
				hasOnlyKeys(item, ["status", "token", "until", "pendingAck", "pendingCancel"]) &&
				typeof item.until === "number" &&
				Number.isSafeInteger(item.until) &&
				item.until >= 0
			) {
				circuits[key] = {
					status: "held",
					token: item.token,
					until: item.until,
					...(pendingAck ? { pendingAck } : {}),
					...(pendingCancel ? { pendingCancel } : {}),
				};
			} else if (item.status === "settled" && hasOnlyKeys(item, ["status", "token", "pendingAck"]))
				circuits[key] = { status: "settled", token: item.token, ...(pendingAck ? { pendingAck } : {}) };
			else if (
				(item.status === "flight" || (value.schemaVersion === 3 && item.status === "reserved")) &&
				hasOnlyKeys(item, ["status", "token", "owner", "identity"]) &&
				isPlainRecord(item.owner) &&
				hasOnlyKeys(item.owner, ["pid", "startTime", "hostname", "machineId"]) &&
				isProcessOwnerRecord(item.owner) &&
				typeof item.owner.hostname === "string" &&
				item.owner.hostname.length > 0
			)
				circuits[key] = {
					status: item.status,
					token: item.token,
					owner: item.owner,
					...(identity ? { identity } : {}),
				};
			else if (item.status === "unknown" && hasOnlyKeys(item, ["status", "token", "identity"]))
				circuits[key] = { status: "unknown", token: item.token, ...(identity ? { identity } : {}) };
			else throw new Error("Continuous-chat accounting state is invalid.");
		}
		return {
			schemaVersion: 3,
			day: value.day,
			usd: value.usd,
			archivedMeasuredUsd:
				value.schemaVersion === 2 || value.schemaVersion === 3 ? (value.archivedMeasuredUsd as number) : 0,
			circuits,
			...(pendingCancels.length > 0 ? { pendingCancels } : {}),
		};
	}
	private save(state: SpendState): void {
		if (state.pendingCancels && state.pendingCancels.length === 0) delete state.pendingCancels;
		const serialized = JSON.stringify(state);
		if (Buffer.byteLength(serialized, "utf8") > MAX_STATE_BYTES)
			throw new Error("Continuous-chat accounting state exceeds its byte limit.");
		writeFileAtomicSync(this.file, serialized, this.fs ? { fs: this.fs } : undefined);
	}
	private rollover(state: SpendState): void {
		const day = this.today();
		if (day < state.day) throw new Error("Continuous-chat accounting clock moved before its active UTC day.");
		if (state.day !== day) {
			state.archivedMeasuredUsd += state.usd;
			if (!Number.isFinite(state.archivedMeasuredUsd)) throw new Error("Continuous-chat archived spend overflow.");
			state.day = day;
			state.usd = 0;
		}
	}

	/**
	 * Counts one measured summary charge on its day. `metered` is false for a summary on a subscription model: its plan's
	 * usage windows hold it, so the daily dollar total does not count it. A charge recovered from a receipt after its
	 * process died is read by the model its receipt names (`recoveredMetered`).
	 */
	private addMeasured(state: SpendState, costUsd: number, observedAtMs: number, metered = true): void {
		if (!Number.isFinite(costUsd) || costUsd < 0 || !isObservationTime(observedAtMs))
			throw new TypeError("Invalid measured summary cost or observation time.");
		if (observedAtMs > this.timers.now())
			throw new Error("Continuous-chat accounting clock moved before the response observation.");
		this.rollover(state);
		const observedDay = new Date(observedAtMs).toISOString().slice(0, 10);
		if (observedDay > state.day)
			throw new Error("Continuous-chat accounting clock moved before the response observation.");
		if (!metered) return;
		if (observedDay === state.day) state.usd += costUsd;
		else state.archivedMeasuredUsd += costUsd;
		if (!Number.isFinite(state.usd) || !Number.isFinite(state.archivedMeasuredUsd))
			throw new Error("Continuous-chat spend overflow.");
	}
	private locked<T>(fn: (state: SpendState, validatedDay: string) => T): T {
		return withFileLockSync(`${this.file}.lock`, () => {
			const state = this.read();
			const validatedDay = this.today();
			if (validatedDay < state.day)
				throw new Error("Continuous-chat accounting clock moved before its active UTC day.");
			return fn(state, validatedDay);
		});
	}
	private settlementHeadroomBytes(circuits: Record<string, Circuit>): number {
		let activeCount = 0;
		for (const circuit of Object.values(circuits)) {
			if (circuit.status === "reserved" || circuit.status === "flight" || circuit.status === "unknown") {
				activeCount++;
			}
		}
		return activeCount > 0
			? activeCount * SETTLEMENT_HEADROOM_PER_ACTIVE_BYTES + SETTLEMENT_TOTALS_HEADROOM_BYTES
			: 0;
	}
	private reclaimRoom(
		state: SpendState,
		protectedKey: string | undefined,
		needsCount: () => boolean,
		bytesOver: () => number,
	): void {
		const skippedSpills = new Set<string>();
		const spillCandidate = (expired: boolean): boolean => {
			for (const candidate of Object.keys(state.circuits)) {
				if (candidate === protectedKey || skippedSpills.has(candidate)) continue;
				const c = state.circuits[candidate];
				if (c?.status !== "held" || c.pendingAck || !c.pendingCancel) continue;
				if (c.until <= this.timers.now() !== expired) continue;
				try {
					this.enqueueScopeCancel(candidate, c.token, c.pendingCancel);
					if (expired) delete state.circuits[candidate];
					else delete c.pendingCancel;
					return true;
				} catch {
					skippedSpills.add(candidate);
				}
			}
			return false;
		};
		const spillLegacyCancelPlan = (): boolean => {
			const list = state.pendingCancels;
			if (!list?.length || skippedSpills.has(LEGACY_CANCEL_SCOPE)) return false;
			try {
				return this.withScopeCancelLock(LEGACY_CANCEL_SCOPE, true, (existingEntries) => {
					const existingTokens = new Set(existingEntries.map((e) => e.token));
					const alreadyDurable = new Set<number>();
					const fresh: Array<{ readonly idx: number; readonly entry: PendingCancel; readonly bytes: number }> = [];
					for (let idx = 0; idx < list.length; idx++) {
						const entry = list[idx]!;
						if (existingTokens.has(entry.token)) alreadyDurable.add(idx);
						else fresh.push({ idx, entry, bytes: Buffer.byteLength(JSON.stringify(entry), "utf8") + 1 });
					}
					fresh.sort((a, b) => b.bytes - a.bytes);
					const applySubset = (removeSet: ReadonlySet<number>): void => {
						const rem = list.filter((_, i) => !removeSet.has(i));
						if (rem.length > 0) state.pendingCancels = rem;
						else delete state.pendingCancels;
					};
					const measureOver = (removeSet: ReadonlySet<number>): number => {
						const orig = state.pendingCancels;
						try {
							applySubset(removeSet);
							return bytesOver();
						} finally {
							state.pendingCancels = orig;
						}
					};
					const removesEnough = (removeSet: ReadonlySet<number>): boolean => measureOver(removeSet) <= 0;
					if (alreadyDurable.size > 0 && removesEnough(alreadyDurable)) {
						applySubset(alreadyDurable);
						return true;
					}
					const maxNewCount = MAX_SCOPE_PENDING_CANCELS - existingEntries.length;
					const destUsed = Buffer.byteLength(JSON.stringify({ version: 1, entries: existingEntries }), "utf8");
					const destFreeBytes = MAX_SCOPE_PENDING_CANCEL_BYTES - destUsed;
					const neededSourceBytes = measureOver(alreadyDurable);
					if (maxNewCount <= 0 || destFreeBytes <= 0) {
						skippedSpills.add(LEGACY_CANCEL_SCOPE);
						return false;
					}
					const destLimit = destFreeBytes + (existingEntries.length === 0 ? 1 : 0);
					const emptyKeyBonus = 20;
					const tryCandidate = (
						chosenEntries: readonly PendingCancel[],
						removeSet: ReadonlySet<number>,
					): boolean => {
						if (!removesEnough(removeSet)) return false;
						const encoded = JSON.stringify({ version: 1, entries: [...existingEntries, ...chosenEntries] });
						if (Buffer.byteLength(encoded, "utf8") > MAX_SCOPE_PENDING_CANCEL_BYTES) return false;
						this.writeScopeCancels(LEGACY_CANCEL_SCOPE, [...existingEntries, ...chosenEntries]);
						applySubset(removeSet);
						return true;
					};
					const freshTotalBytes = fresh.reduce((sum, item) => sum + item.bytes, 0);
					if (fresh.length > 0 && fresh.length <= maxNewCount && freshTotalBytes <= destLimit) {
						const allRemove = new Set(alreadyDurable);
						for (const item of fresh) allRemove.add(item.idx);
						if (
							tryCandidate(
								fresh.map((item) => item.entry),
								allRemove,
							)
						)
							return true;
					}
					if (neededSourceBytes > destLimit) {
						skippedSpills.add(LEGACY_CANCEL_SCOPE);
						return false;
					}
					const cappedFresh: typeof fresh = [];
					const weightCounts = new Map<number, number>();
					for (const item of fresh) {
						if (item.bytes > destLimit) continue;
						const cap = Math.min(maxNewCount, Math.floor(destLimit / item.bytes));
						const count = weightCounts.get(item.bytes) ?? 0;
						if (count >= cap) continue;
						weightCounts.set(item.bytes, count + 1);
						cappedFresh.push(item);
					}
					type PickNode = {
						readonly idx: number;
						readonly entry: PendingCancel;
						readonly len: number;
						readonly prev: PickNode | undefined;
					};
					const dp = new Map<number, PickNode | undefined>([[0, undefined]]);
					for (const item of cappedFresh) {
						const updates: Array<[number, PickNode]> = [];
						for (const [b, node] of dp) {
							const nb = b + item.bytes;
							const nk = (node?.len ?? 0) + 1;
							if (nb > destLimit || nk > maxNewCount || (dp.has(nb) && (dp.get(nb)?.len ?? 0) <= nk)) continue;
							updates.push([nb, { idx: item.idx, entry: item.entry, len: nk, prev: node }]);
						}
						for (const [nb, nextNode] of updates) {
							dp.set(nb, nextNode);
						}
						for (const [nb, nextNode] of updates) {
							if (nb + emptyKeyBonus < neededSourceBytes) continue;
							const chosenEntries: PendingCancel[] = [];
							const removeSet = new Set(alreadyDurable);
							for (let cur: PickNode | undefined = nextNode; cur !== undefined; cur = cur.prev) {
								removeSet.add(cur.idx);
								chosenEntries.push(cur.entry);
							}
							if (tryCandidate(chosenEntries, removeSet)) return true;
						}
					}
					skippedSpills.add(LEGACY_CANCEL_SCOPE);
					return false;
				});
			} catch {
				skippedSpills.add(LEGACY_CANCEL_SCOPE);
				return false;
			}
		};
		while (needsCount() || bytesOver() > 0) {
			// An expired hold admits exactly like an absent entry; prefer entries with no pending cancellation first.
			const clean = Object.keys(state.circuits).find((candidate) => {
				if (candidate === protectedKey) return false;
				const c = state.circuits[candidate];
				return (
					(c?.status === "settled" && !c.pendingAck) ||
					(c?.status === "held" && !c.pendingAck && !c.pendingCancel && c.until <= this.timers.now())
				);
			});
			if (clean !== undefined) {
				delete state.circuits[clean];
				continue;
			}
			if (spillCandidate(true)) continue;
			if (!needsCount() && bytesOver() > 0 && spillCandidate(false)) continue;
			if (!needsCount() && bytesOver() > 0 && spillLegacyCancelPlan()) continue;
			throw new Error("Continuous-chat accounting state is full of active or held requests.");
		}
	}
	private ensureRoom(state: SpendState, key: string, incoming: Circuit): void {
		const exceedsCount = () =>
			state.circuits[key] === undefined && Object.keys(state.circuits).length >= MAX_CIRCUITS;
		const bytesOver = () => {
			const nextCircuits = { ...state.circuits, [key]: incoming };
			return (
				Buffer.byteLength(JSON.stringify({ ...state, circuits: nextCircuits }), "utf8") +
				this.settlementHeadroomBytes(nextCircuits) -
				MAX_STATE_BYTES
			);
		};
		this.reclaimRoom(state, key, exceedsCount, bytesOver);
	}
	private ensureBytesForSave(state: SpendState, protectedKey?: string): void {
		this.reclaimRoom(
			state,
			protectedKey,
			() => false,
			() => Buffer.byteLength(JSON.stringify(state), "utf8") - MAX_STATE_BYTES,
		);
	}
	private remaining(state: SpendState, key: string): number {
		const circuit = state.circuits[key];
		if (!circuit || circuit.status === "settled") return 0;
		if (circuit.status === "held") return Math.max(0, circuit.until - this.timers.now());
		if (circuit.status === "unknown") throw new ContinuousChatAccountingUnresolved();
		if (this.owners.judge(circuit.owner) !== "dead") return DEFAULT_RETRY_POLICY.baseDelayMs;
		throw new ContinuousChatAccountingUnresolved();
	}

	/**
	 * Whether a recovered receipt's charge is metered: by the model it names (`receiptCountsAgainstDollars`); a receipt
	 * that names none, or a meter given no billing, counts it as metered.
	 */
	private recoveredMetered(receipt: { readonly provider?: string; readonly model?: string }): boolean {
		const { provider, model } = receipt;
		return (
			this.billing === undefined ||
			provider === undefined ||
			model === undefined ||
			receiptCountsAgainstDollars({ provider, model }, this.billing)
		);
	}

	private cancelDir(): string {
		return `${this.file}.cancels`;
	}
	private cancelFile(key: string): string {
		return join(this.cancelDir(), `${key}.json`);
	}
	private fsOps(): FaultableFs {
		return this.fs ?? nodeFs;
	}
	private readScopeCancels(key: string): PendingCancel[] {
		const text = readOptionalBoundedTextFileSync(
			this.cancelFile(key),
			MAX_SCOPE_PENDING_CANCEL_BYTES,
			"Continuous-chat scope cancellations",
		);
		if (text === undefined) return [];
		const parsed: unknown = JSON.parse(text);
		if (
			!isPlainRecord(parsed) ||
			!hasOnlyKeys(parsed, ["version", "entries"]) ||
			parsed.version !== 1 ||
			!Array.isArray(parsed.entries) ||
			parsed.entries.length > MAX_SCOPE_PENDING_CANCELS
		)
			throw new Error("Continuous-chat scope cancellations are invalid.");
		const entries: PendingCancel[] = [];
		const seen = new Set<string>();
		for (const item of parsed.entries) {
			if (
				!isPlainRecord(item) ||
				!hasOnlyKeys(item, ["token", "identity"]) ||
				typeof item.token !== "string" ||
				!TOKEN_PATTERN.test(item.token)
			)
				throw new Error("Continuous-chat scope cancellations are invalid.");
			const identity = recoveryIdentity(item.identity);
			if (!identity) throw new Error("Continuous-chat scope cancellations are invalid.");
			if (!seen.has(item.token)) {
				seen.add(item.token);
				entries.push({ token: item.token, identity });
			}
		}
		return entries;
	}
	private writeScopeCancels(key: string, entries: readonly PendingCancel[]): void {
		const path = this.cancelFile(key);
		if (entries.length === 0) {
			try {
				this.fsOps().unlinkSync(path);
			} catch (error) {
				if (!isMissingFileError(error)) throw error;
			}
			return;
		}
		if (entries.length > MAX_SCOPE_PENDING_CANCELS)
			throw new Error("Continuous-chat scope cancellation backlog is full.");
		const serialized = JSON.stringify({ version: 1, entries });
		if (Buffer.byteLength(serialized, "utf8") > MAX_SCOPE_PENDING_CANCEL_BYTES)
			throw new Error("Continuous-chat scope cancellation backlog exceeds its byte limit.");
		writeFileAtomicSync(path, serialized, this.fs ? { fs: this.fs } : undefined);
	}
	private withScopeCancelLock<T>(key: string, createDir: boolean, fn: (entries: PendingCancel[]) => T): T {
		if (createDir) this.fsOps().mkdirSync(this.cancelDir(), { recursive: true });
		return withFileLockSync(`${this.cancelFile(key)}.lock`, () => fn(this.readScopeCancels(key)));
	}
	private enqueueScopeCancel(key: string, token: string, identity: SemanticUsageLedgerIdentity): void {
		this.withScopeCancelLock(key, true, (entries) => {
			if (entries.some((entry) => entry.token === token)) return;
			this.writeScopeCancels(key, [...entries, { token, identity }]);
		});
	}
	private isScopeCancelBacklogFull(key: string, identity: SemanticUsageLedgerIdentity): boolean {
		if (!existsSync(this.cancelFile(key))) return false;
		const entries = this.withScopeCancelLock(key, false, (current) => current);
		if (entries.length >= MAX_SCOPE_PENDING_CANCELS) return true;
		const probe = JSON.stringify({ version: 1, entries: [...entries, { token: ZERO_TOKEN, identity }] });
		return Buffer.byteLength(probe, "utf8") > MAX_SCOPE_PENDING_CANCEL_BYTES;
	}
	private retireUnsettledCircuit(
		key: string,
		token: string,
		identity: SemanticUsageLedgerIdentity,
		requireDeadReserved: boolean,
	): void {
		const retired = this.locked((state) => {
			const current = state.circuits[key];
			if (
				!current ||
				current.token !== token ||
				(current.status !== "flight" && current.status !== "reserved") ||
				(requireDeadReserved && (current.status !== "reserved" || this.owners.judge(current.owner) !== "dead")) ||
				!sameIdentity(current.identity, identity)
			)
				return false;
			state.circuits[key] = {
				status: "held",
				token: current.token,
				until: this.timers.now() + CONTINUOUS_CHAT_ACCOUNTING_COOLDOWN_MS,
				pendingCancel: identity,
			};
			this.ensureBytesForSave(state, key);
			this.save(state);
			return true;
		});
		if (retired) this.clearPendingCancel(token, identity, key);
	}

	private clearPendingCancel(token: string, identity: SemanticUsageLedgerIdentity, scopeKey?: string): void {
		try {
			this.journal.cancelUndispatched(identity, token);
			this.locked((state) => {
				let changed = false;
				if (state.pendingCancels?.some((entry) => entry.token === token)) {
					const remaining = state.pendingCancels.filter((entry) => entry.token !== token);
					if (remaining.length > 0) state.pendingCancels = remaining;
					else delete state.pendingCancels;
					changed = true;
				}
				const current = scopeKey ? state.circuits[scopeKey] : undefined;
				if (current?.status === "held" && current.token === token && current.pendingCancel) {
					delete current.pendingCancel;
					changed = true;
				}
				if (changed) this.save(state);
			});
			if (scopeKey && existsSync(this.cancelFile(scopeKey))) {
				this.withScopeCancelLock(scopeKey, false, (entries) => {
					const remaining = entries.filter((entry) => entry.token !== token);
					if (remaining.length !== entries.length) this.writeScopeCancels(scopeKey, remaining);
				});
			}
		} catch {
			/* Keep pending cancellations intact so a subsequent reconcile retries semantic cancellation. */
		}
	}

	private listCancelScopeKeys(onlyKey?: string): string[] {
		if (onlyKey !== undefined) return existsSync(this.cancelFile(onlyKey)) ? [onlyKey] : [];
		let names: string[];
		try {
			names = readdirSync(this.cancelDir());
		} catch {
			return [];
		}
		return names
			.filter((name) => {
				if (!name.endsWith(".json")) return false;
				const stem = name.slice(0, -".json".length);
				return stem === LEGACY_CANCEL_SCOPE || KEY_PATTERN.test(stem);
			})
			.map((name) => name.slice(0, -".json".length))
			.sort();
	}

	/** Reconcile the exact settlement receipt, or every outstanding receipt before account-wide admission. */
	private reconcile(only?: { readonly key: string; readonly token: string }): void {
		const includes = (key: string, circuit: Circuit): boolean =>
			only === undefined || (key === only.key && circuit.token === only.token);
		const { pendingCancels, abandoned } = this.locked((state) => ({
			pendingCancels: {
				legacy: (state.pendingCancels ?? []).flatMap((entry) =>
					only === undefined || entry.token === only.token ? [structuredClone(entry)] : [],
				),
				held: Object.entries(state.circuits).flatMap(([key, circuit]) =>
					includes(key, circuit) && circuit.status === "held" && circuit.pendingCancel !== undefined
						? [{ key, token: circuit.token, identity: structuredClone(circuit.pendingCancel) }]
						: [],
				),
			},
			abandoned: Object.entries(state.circuits).flatMap(([key, circuit]) =>
				includes(key, circuit) && circuit.status === "reserved" && this.owners.judge(circuit.owner) === "dead"
					? [{ key, circuit: structuredClone(circuit) }]
					: [],
			),
		}));
		for (const { token, identity } of pendingCancels.legacy) {
			this.clearPendingCancel(token, identity);
		}
		for (const { key, token, identity } of pendingCancels.held) {
			this.clearPendingCancel(token, identity, key);
		}
		for (const scopeKey of this.listCancelScopeKeys(only?.key)) {
			let entries: PendingCancel[];
			try {
				entries = this.withScopeCancelLock(scopeKey, false, (current) => structuredClone(current));
			} catch {
				continue;
			}
			const actionableEntries = this.locked((state) => {
				const circuit = state.circuits[scopeKey];
				return entries.filter(({ token }) => {
					if (only !== undefined && token !== only.token) return false;
					return !(
						circuit &&
						circuit.token === token &&
						(circuit.status === "flight" || circuit.status === "reserved" || circuit.status === "unknown")
					);
				});
			});
			for (const { token, identity } of actionableEntries) {
				this.clearPendingCancel(token, identity, scopeKey);
			}
		}
		// First pass charges newly recovered receipts; the second can acknowledge those same records.
		for (const { key, circuit } of abandoned) {
			if (!circuit.identity) continue;
			this.retireUnsettledCircuit(key, circuit.token, circuit.identity, true);
		}
		const unreadable = new Map<string, string>();
		for (let pass = 0; pass < 2; pass++) {
			const candidates = this.locked((state) =>
				Object.entries(state.circuits).flatMap(([key, circuit]) => {
					if (!includes(key, circuit)) return [];
					if (
						circuit.status === "unknown" ||
						circuit.status === "flight" ||
						circuit.status === "reserved" ||
						((circuit.status === "held" || circuit.status === "settled") && circuit.pendingAck)
					)
						return [{ key, circuit: structuredClone(circuit) }];
					return [];
				}),
			);
			for (const { key, circuit } of candidates) {
				if (circuit.status === "flight" || circuit.status === "reserved" || circuit.status === "unknown") {
					if (!circuit.identity) continue;
					const receipt = this.journal.read(circuit.identity, circuit.token, this.billing);
					if ((circuit.status === "flight" || circuit.status === "reserved") && receipt.kind === "undispatched") {
						this.retireUnsettledCircuit(key, circuit.token, circuit.identity, false);
						continue;
					}
					if (circuit.status === "reserved") {
						if (this.owners.judge(circuit.owner) === "dead")
							this.retireUnsettledCircuit(key, circuit.token, circuit.identity, true);
						continue;
					}
					if (receipt.kind !== "known" || !receipt.summarySpendPending) {
						if (
							receipt.kind === "unresolved" &&
							(circuit.status === "unknown" || this.owners.judge(circuit.owner) !== "alive")
						)
							this.journal.requestRecovery(circuit.identity, circuit.token);
						if (receipt.kind === "unknown" || receipt.kind === "known") unreadable.set(key, circuit.token);
						continue;
					}
					this.locked((state) => {
						const current = state.circuits[key];
						if (
							!current ||
							current.token !== circuit.token ||
							(current.status !== "flight" && current.status !== "unknown") ||
							!sameIdentity(current.identity, circuit.identity)
						)
							return;
						this.addMeasured(state, receipt.costUsd, receipt.observedAtMs, this.recoveredMetered(receipt));
						state.circuits[key] = {
							status: "held",
							token: current.token,
							until: this.timers.now() + CONTINUOUS_CHAT_ACCOUNTING_COOLDOWN_MS,
							pendingAck: {
								identity: circuit.identity!,
								costUsd: receipt.costUsd,
								observedAtMs: receipt.observedAtMs,
								ackStarted: false,
							},
						};
						this.ensureBytesForSave(state, key);
						this.save(state);
					});
					continue;
				}
				const pending = circuit.pendingAck;
				if (!pending) continue;
				const receipt = this.journal.read(pending.identity, circuit.token, this.billing);
				if (receipt.kind === "unresolved") this.journal.requestRecovery(pending.identity, circuit.token);
				if (receipt.kind === "unknown" || receipt.kind === "unresolved") continue;
				if (
					receipt.kind === "known" &&
					(receipt.costUsd !== pending.costUsd || receipt.observedAtMs !== pending.observedAtMs)
				)
					continue;
				if (!pending.ackStarted && (receipt.kind !== "known" || !receipt.summarySpendPending)) continue;
				const admitted = this.locked((state) => {
					const current = state.circuits[key];
					if (
						!current ||
						current.token !== circuit.token ||
						(current.status !== "held" && current.status !== "settled") ||
						JSON.stringify(current.pendingAck) !== JSON.stringify(pending)
					)
						return false;
					if (!pending.ackStarted) {
						current.pendingAck!.ackStarted = true;
						this.ensureBytesForSave(state, key);
						this.save(state);
					}
					return true;
				});
				if (!admitted) continue;
				this.journal.acknowledge(pending.identity, circuit.token, this.billing);
				this.locked((state) => {
					const current = state.circuits[key];
					if (
						!current ||
						current.token !== circuit.token ||
						(current.status !== "held" && current.status !== "settled") ||
						!current.pendingAck?.ackStarted ||
						current.pendingAck.costUsd !== pending.costUsd ||
						current.pendingAck.observedAtMs !== pending.observedAtMs ||
						!sameIdentity(current.pendingAck.identity, pending.identity)
					)
						return;
					delete current.pendingAck;
					this.save(state);
				});
			}
		}
		const unresolved = this.locked((state) =>
			Object.entries(state.circuits).some(
				([key, circuit]) =>
					includes(key, circuit) &&
					(this.unresolvedReason(circuit) !== undefined ||
						(circuit.status === "flight" && unreadable.get(key) === circuit.token)),
			),
		);
		if (unresolved) throw new ContinuousChatAccountingUnresolved();
	}

	private unresolvedReason(circuit: Circuit): ContinuousChatUnresolvedReason | undefined {
		if (circuit.status === "unknown") return "unknown_usage";
		if (circuit.status === "reserved" || circuit.status === "flight") {
			return !circuit.identity || this.owners.judge(circuit.owner) !== "alive" ? "abandoned_claim" : undefined;
		}
		return (circuit.status === "held" || circuit.status === "settled") && circuit.pendingAck !== undefined
			? "pending_ack"
			: undefined;
	}

	/**
	 * Inspect all unresolved accounting circuits that are currently holding summary admission.
	 * Safe read-only diagnostic helper: never weakens locks or reveals raw session file paths.
	 */
	inspectUnresolved(): ContinuousChatUnresolvedCircuit[] {
		return this.locked((state) => {
			const results: ContinuousChatUnresolvedCircuit[] = [];
			for (const [key, circuit] of Object.entries(state.circuits)) {
				const reason = this.unresolvedReason(circuit);
				if (reason === undefined) continue;
				const identity =
					circuit.status === "held" || circuit.status === "settled"
						? circuit.pendingAck?.identity
						: circuit.identity;
				const dayCandidate = identity?.headerTimestamp.slice(0, 10);
				const sessionDay = dayCandidate && isUtcDay(dayCandidate) ? dayCandidate : undefined;
				const ownerActionable =
					circuit.status === "unknown" ||
					((circuit.status === "reserved" || circuit.status === "flight") &&
						(!circuit.identity || this.owners.judge(circuit.owner) === "dead"));
				results.push({
					key,
					status: circuit.status,
					token: circuit.token,
					...(identity ? { sessionId: identity.sessionId } : {}),
					...(sessionDay ? { sessionDay } : {}),
					reason,
					ownerActionable,
				});
			}
			return results;
		});
	}

	/**
	 * Explicitly clear owner-acknowledged unresolved circuits after attempting receipt reconciliation first.
	 * Live or foreign/unknown-owner claims are left fenced so active processes are never disturbed.
	 */
	acknowledgeUnresolved(): ContinuousChatAccountingRepairResult {
		try {
			this.reconcile();
		} catch (error) {
			if (!(error instanceof ContinuousChatAccountingUnresolved)) throw error;
		}
		return this.locked((state) => {
			let cleared = 0;
			let remaining = 0;
			const tokens: string[] = [];
			for (const [key, circuit] of Object.entries(state.circuits)) {
				const reason = this.unresolvedReason(circuit);
				if (reason === undefined) continue;
				const clearable =
					circuit.status === "unknown" ||
					((circuit.status === "reserved" || circuit.status === "flight") &&
						(!circuit.identity || this.owners.judge(circuit.owner) === "dead")) ||
					((circuit.status === "held" || circuit.status === "settled") && circuit.pendingAck !== undefined);
				if (!clearable) {
					remaining++;
					continue;
				}
				state.circuits[key] = { status: "settled", token: circuit.token };
				tokens.push(circuit.token);
				cleared++;
			}
			if (cleared > 0) {
				this.save(state);
				harnessLog.warn("memory", "operator acknowledged unresolved summary accounting hold", {
					cleared,
					remaining,
					tokens: tokens.map((token) => token.slice(0, 8)),
				});
			}
			return { cleared, remaining, tokens };
		});
	}
	/**
	 * Daily spend hold on a summary whose spend is `metered` (`countsAgainstDollars` of its model; a caller that names no
	 * model's spend is metered). A subscription summary is held by its plan's usage windows, never by this limit. Invalid
	 * state is never treated as zero.
	 */
	hold(metered = true): string | undefined {
		this.reconcile();
		const limit = this.maxUsdPerDay();
		if (!metered || !(limit > 0)) return undefined;
		return this.locked((state, validatedDay) => {
			const spent = state.day === validatedDay ? state.usd : 0;
			return spent >= limit
				? `Memory summaries are paused for today: they have used $${spent.toFixed(2)} of the $${limit.toFixed(2)} daily limit. They resume tomorrow or as soon as the limit is raised, and the full history stays readable.`
				: undefined;
		});
	}
	resetsInMs(): number {
		const now = this.timers.now();
		const date = new Date(now);
		return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1) - now;
	}
	accountingWait(key: string): number {
		this.reconcile();
		return this.locked((state) => this.remaining(state, key));
	}
	/** Recheck shared account rules under the same lock as each admission transition; the daily limit holds metered spend. */
	private assertAccountAdmission(state: SpendState, validatedDay: string, metered: boolean): void {
		if (Object.values(state.circuits).some((item) => this.unresolvedReason(item) !== undefined))
			throw new ContinuousChatAccountingUnresolved();
		const limit = this.maxUsdPerDay();
		if (metered && limit > 0 && state.day === validatedDay && state.usd >= limit)
			throw new ContinuousChatAccountingBusy("The daily memory summary spending limit is reached.");
	}
	/** Reserves the physical slot under the shared lock before the provider can be called; `metered` as `hold` reads it. */
	claim(key: string, identity: SemanticUsageLedgerIdentity, metered = true): string {
		if (!KEY_PATTERN.test(key)) throw new TypeError("Invalid continuous-chat accounting key.");
		const reference = recoveryIdentity(identity);
		if (!reference) throw new Error("Memory summary requires a persisted usage ledger identity.");
		this.reconcile();
		return this.locked((state, validatedDay) => {
			this.assertAccountAdmission(state, validatedDay, metered);
			if (this.remaining(state, key) > 0 || this.isScopeCancelBacklogFull(key, reference))
				throw new ContinuousChatAccountingBusy();
			const existing = state.circuits[key];
			if (existing?.status === "held" && existing.pendingCancel) {
				try {
					this.enqueueScopeCancel(key, existing.token, existing.pendingCancel);
				} catch {
					throw new ContinuousChatAccountingBusy();
				}
			}
			const token = randomUUID();
			const incoming: Circuit = { status: "reserved", token, owner: this.owners.own(), identity: reference };
			this.ensureRoom(state, key, incoming);
			state.circuits[key] = incoming;
			try {
				this.save(state);
			} catch (error) {
				throw new ContinuousChatAccountingClaimWriteError(token, error);
			}
			return token;
		});
	}
	/** Fence the exact reservation as potentially sent before crossing the physical transport boundary. */
	attempt(key: string, token: string, metered = true): void {
		this.reconcile();
		this.locked((state, validatedDay) => {
			const circuit = state.circuits[key];
			if (circuit?.status !== "reserved" || circuit.token !== token) throw new ContinuousChatAccountingUnresolved();
			this.assertAccountAdmission(state, validatedDay, metered);
			state.circuits[key] = { ...circuit, status: "flight" };
			this.save(state);
		});
	}
	/**
	 * Atomically count measured cost once and settle only the exact outstanding physical claim. The daily total counts the
	 * cost only when `metered`; the receipt to acknowledge keeps it whole either way.
	 */
	settle(
		key: string,
		token: string,
		healthy: boolean,
		measuredCostUsd?: number,
		observedAtMs?: number,
		physicalAttempted = true,
		metered = true,
	): void {
		if (measuredCostUsd !== undefined && (!Number.isFinite(measuredCostUsd) || measuredCostUsd < 0))
			throw new TypeError("Invalid measured summary cost.");
		if (
			measuredCostUsd !== undefined &&
			(observedAtMs === undefined ||
				!Number.isSafeInteger(observedAtMs) ||
				observedAtMs < 0 ||
				!Number.isFinite(new Date(observedAtMs).getTime()))
		)
			throw new TypeError("Measured summary cost requires a valid observation time.");
		if (!physicalAttempted && measuredCostUsd !== undefined)
			throw new TypeError("An undispatched summary cannot have a measured cost.");
		const settlement = this.locked((state) => {
			const circuit = state.circuits[key];
			if (!circuit || circuit.token !== token) return { needsReceiptReconciliation: false };
			if (circuit.status !== "flight" && circuit.status !== "reserved") {
				const heldCancel = circuit.status === "held" ? circuit.pendingCancel : undefined;
				const existingCancel = heldCancel ?? state.pendingCancels?.find((entry) => entry.token === token)?.identity;
				const scopeCancel =
					existingCancel ??
					(existsSync(this.cancelFile(key))
						? this.withScopeCancelLock(key, false, (entries) => entries.find((e) => e.token === token)?.identity)
						: undefined);
				return {
					needsReceiptReconciliation:
						(circuit.status === "held" || circuit.status === "settled") && circuit.pendingAck !== undefined,
					...(scopeCancel ? { cancelIdentity: scopeCancel } : {}),
				};
			}
			if (circuit.status === "reserved" && physicalAttempted) throw new ContinuousChatAccountingUnresolved();
			let cancelIdentity: SemanticUsageLedgerIdentity | undefined;
			if (measuredCostUsd !== undefined) {
				if (!circuit.identity) throw new ContinuousChatAccountingUnresolved();
				this.addMeasured(state, measuredCostUsd, observedAtMs!, metered);
				const pendingAck: PendingAck = {
					identity: circuit.identity,
					costUsd: measuredCostUsd,
					observedAtMs: observedAtMs!,
					ackStarted: false,
				};
				state.circuits[key] = healthy
					? { status: "settled", token, pendingAck }
					: {
							status: "held",
							token,
							until: this.timers.now() + CONTINUOUS_CHAT_ACCOUNTING_COOLDOWN_MS,
							pendingAck,
						};
			} else if (physicalAttempted && metered) {
				state.circuits[key] = {
					status: "unknown",
					token,
					...(circuit.identity ? { identity: circuit.identity } : {}),
				};
			} else {
				cancelIdentity = physicalAttempted ? undefined : circuit.identity;
				state.circuits[key] = {
					status: "held",
					token,
					until: this.timers.now() + CONTINUOUS_CHAT_ACCOUNTING_COOLDOWN_MS,
					...(cancelIdentity ? { pendingCancel: cancelIdentity } : {}),
				};
			}
			this.ensureBytesForSave(state, key);
			this.save(state);
			const settled = state.circuits[key];
			return {
				needsReceiptReconciliation:
					(settled?.status === "held" || settled?.status === "settled") && settled.pendingAck !== undefined,
				...(cancelIdentity ? { cancelIdentity } : {}),
			};
		});
		if (settlement.cancelIdentity) this.clearPendingCancel(token, settlement.cancelIdentity, key);
		// Durable unknown usage is a completed local disposition and remains an account-wide admission fence.
		// Only this token's unfinished receipt/ACK belongs to the adapter's retained storage retry.
		if (settlement.needsReceiptReconciliation) this.reconcile({ key, token });
	}
}

/** A session's meter: the shared journal and process owners, with the model registry its recovered receipts are read by. */
export function sessionContinuousChatSpendMeter(
	file: string,
	maxUsdPerDay: () => number,
	timers: TimerPort,
	billing: SpendBilling,
): ContinuousChatSpendMeter {
	return new ContinuousChatSpendMeter(file, maxUsdPerDay, timers, undefined, undefined, undefined, billing);
}
