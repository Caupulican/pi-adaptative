import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	receiptCountsAgainstDollars,
	type SemanticUsageLedgerIdentity,
	type SpendBilling,
	sameIdentity,
} from "../../kernel/cost-contracts.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import {
	judgeOwner,
	type OwnerStanding,
	ownProcessOwner,
	type ProcessOwner,
} from "../../kernel/reliability/owner-identity.ts";
import { DEFAULT_RETRY_POLICY } from "../../kernel/reliability/retry.ts";
import { readOptionalBoundedTextFileSync } from "../../kernel/storage/bounded-file.ts";
import { type FaultableFs, nodeFs } from "../../kernel/storage/faultable-fs.ts";
import { getUsageDeliveryRuntimePort } from "../../kernel/usage-delivery-contracts.ts";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import { isMissingFileError, withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import type { TimerPort } from "../util/timer-port.ts";
import { hasOnlyKeys, isEpochMillis, isNonNegativeFinite, isPlainRecord, isSha256Hex } from "../util/value-guards.ts";
import {
	type Circuit,
	hasCanonicalSummaryCandidate,
	isUtcDay,
	MAX_CIRCUITS,
	MAX_STATE_BYTES,
	type PendingAck,
	type PendingCancel,
	parsePendingCancels,
	readContinuousChatSpendState,
	readSubscriptionAttempts,
	recoveryIdentity,
	type SpendState,
} from "./continuous-chat-spend-recovery.ts";

export const DEFAULT_CONTINUOUS_CHAT_COMPACTION_MAX_USD_PER_DAY = 10;
export const CONTINUOUS_CHAT_ACCOUNTING_COOLDOWN_MS = DEFAULT_RETRY_POLICY.maxDelayMs;
export type ContinuousChatUnresolvedReason = "unknown_usage" | "abandoned_claim" | "pending_ack";
export type ContinuousChatAccountingWait = number | "in-flight";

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
const SETTLEMENT_HEADROOM_PER_ACTIVE_BYTES = 256;
const SETTLEMENT_TOTALS_HEADROOM_BYTES = 64;
const MAX_SCOPE_PENDING_CANCELS = 256;
const MAX_SCOPE_PENDING_CANCEL_BYTES = 64 * 1024;
const ZERO_TOKEN = "00000000-0000-0000-0000-000000000000";
const LEGACY_CANCEL_SCOPE = "__legacy__";
function serializeScopeCancels(entries: readonly PendingCancel[]): string {
	return JSON.stringify({ version: 1, entries });
}

export class ContinuousChatAccountingBusy extends Error {}
export class ContinuousChatAccountingUnresolved extends Error {
	constructor() {
		super("Memory summaries wait for an earlier request's usage receipt to be reconciled.");
		this.name = "ContinuousChatAccountingUnresolved";
	}
}
export class ContinuousChatAccountingClaimWriteError extends Error {
	readonly token: string;
	constructor(token: string, cause: unknown) {
		super("Memory summary accounting claim could not be confirmed.", { cause });
		this.name = "ContinuousChatAccountingClaimWriteError";
		this.token = token;
	}
}
export interface ContinuousChatSpendOwnerPort {
	own(): ProcessOwner;
	judge(owner: ProcessOwner): OwnerStanding;
}
export interface ContinuousChatSpendJournalPort {
	read: ReturnType<typeof getUsageDeliveryRuntimePort>["readSummarySpendReceipt"];
	acknowledge: ReturnType<typeof getUsageDeliveryRuntimePort>["acknowledgeSummarySpend"];
	cancelUndispatched: ReturnType<typeof getUsageDeliveryRuntimePort>["cancelUndispatchedSummarySpend"];
	requestRecovery: ReturnType<typeof getUsageDeliveryRuntimePort>["requestSummarySpendRecovery"];
}

/** Shared per-identity summary spend meter and physical slot lock; dead owners re-park, live/unknown stay fenced. */
export class ContinuousChatSpendMeter {
	private readonly file: string;
	private readonly maxUsdPerDay: () => number;
	readonly timers: TimerPort;
	private readonly owners: ContinuousChatSpendOwnerPort;
	private readonly fs: FaultableFs | undefined;
	private readonly journal: ContinuousChatSpendJournalPort;
	private readonly billing: SpendBilling | undefined;
	private readonly futilePriorDayRecovery = new Map<string, string>();
	/** Classification belongs to one locked snapshot. Never serialize it into the shared v3 records. */
	private readonly subscriptions = new WeakSet<Circuit>();
	private readonly subscriptionFile: string;
	private recoveryPending = false;
	private refusedState?: string;
	constructor(
		file: string,
		maxUsdPerDay: () => number,
		timers: TimerPort,
		owners: ContinuousChatSpendOwnerPort = { own: ownProcessOwner, judge: judgeOwner },
		fs?: FaultableFs,
		journal: ContinuousChatSpendJournalPort = {
			read: (...args) => getUsageDeliveryRuntimePort().readSummarySpendReceipt(...args),
			acknowledge: (...args) => getUsageDeliveryRuntimePort().acknowledgeSummarySpend(...args),
			cancelUndispatched: (...args) => getUsageDeliveryRuntimePort().cancelUndispatchedSummarySpend(...args),
			requestRecovery: (...args) => getUsageDeliveryRuntimePort().requestSummarySpendRecovery(...args),
		},
		billing?: SpendBilling,
	) {
		this.file = file;
		this.subscriptionFile = `${file}.subscriptions.json`;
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
		const state = readContinuousChatSpendState(this.file, () => this.today());
		const active = Object.values(state.circuits).filter((c) => c.status === "flight" || c.status === "unknown");
		const attempts = active.length ? readSubscriptionAttempts(this.subscriptionFile) : undefined;
		if (attempts) {
			for (const circuit of active)
				if (circuit.identity && attempts.get(circuit.token) === sha256Json(circuit.identity))
					this.subscriptions.add(circuit);
		}
		return state;
	}
	/** Under the spend lock, publish billing before flight. A failed promotion leaves an inert reserved token. */
	private recordSubscriptions(state: SpendState, incoming?: Circuit): void {
		const attempts: Record<string, string> = {};
		for (const circuit of Object.values(state.circuits)) {
			if (circuit !== incoming && !this.subscriptions.has(circuit)) continue;
			if (!("identity" in circuit) || !circuit.identity) throw new ContinuousChatAccountingUnresolved();
			attempts[circuit.token] = sha256Json(circuit.identity);
		}
		writeFileAtomicSync(
			this.subscriptionFile,
			JSON.stringify({ version: 1, attempts }),
			this.fs ? { fs: this.fs } : undefined,
		);
	}
	private save(state: SpendState): void {
		if (state.pendingCancels && state.pendingCancels.length === 0) delete state.pendingCancels;
		const serialized = JSON.stringify(state);
		if (Buffer.byteLength(serialized, "utf8") > MAX_STATE_BYTES)
			throw new Error("Continuous-chat accounting state exceeds its byte limit.");
		writeFileAtomicSync(this.file, serialized, this.fs ? { fs: this.fs } : undefined);
	}
	private pruneExpiredCleanHolds(state: SpendState, now = this.timers.now()): boolean {
		let pruned = false;
		for (const [key, circuit] of Object.entries(state.circuits)) {
			if (circuit.status === "held" && !circuit.pendingAck && !circuit.pendingCancel && circuit.until <= now) {
				delete state.circuits[key];
				pruned = true;
			}
		}
		return pruned;
	}
	private rollover(state: SpendState): void {
		const day = this.today();
		if (day < state.day) throw new Error("Continuous-chat accounting clock moved before its active UTC day.");
		if (state.day !== day) {
			state.archivedMeasuredUsd += state.usd;
			if (!Number.isFinite(state.archivedMeasuredUsd)) throw new Error("Continuous-chat archived spend overflow.");
			state.day = day;
			state.usd = 0;
			this.pruneExpiredCleanHolds(state, this.timers.now());
		}
	}

	/** Records one measured summary charge; `metered: false` skips daily USD totals for subscription models. */
	private addMeasured(
		state: SpendState,
		token: string,
		identity: SemanticUsageLedgerIdentity,
		{ costUsd, observedAtMs }: Pick<PendingAck, "costUsd" | "observedAtMs">,
		status: "held" | "settled",
		metered: boolean,
	): Circuit {
		if (!isNonNegativeFinite(costUsd) || !isEpochMillis(observedAtMs))
			throw new TypeError("Invalid measured summary cost or observation time.");
		if (observedAtMs > this.timers.now())
			throw new Error("Continuous-chat accounting clock moved before the response observation.");
		this.rollover(state);
		const observedDay = new Date(observedAtMs).toISOString().slice(0, 10);
		if (observedDay > state.day)
			throw new Error("Continuous-chat accounting clock moved before the response observation.");
		if (metered) {
			if (observedDay === state.day) state.usd += costUsd;
			else state.archivedMeasuredUsd += costUsd;
			if (!Number.isFinite(state.usd) || !Number.isFinite(state.archivedMeasuredUsd))
				throw new Error("Continuous-chat spend overflow.");
		}
		const pendingAck = { identity, costUsd, observedAtMs, ackStarted: false };
		return status === "settled"
			? { status, token, pendingAck }
			: { status, token, until: this.timers.now() + CONTINUOUS_CHAT_ACCOUNTING_COOLDOWN_MS, pendingAck };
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
		for (const c of Object.values(circuits))
			if (c.status === "reserved" || c.status === "flight" || c.status === "unknown") activeCount++;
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
				const spilled = this.withScopeCancelLock(LEGACY_CANCEL_SCOPE, true, (existingEntries) => {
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
					const destUsed = Buffer.byteLength(serializeScopeCancels(existingEntries), "utf8");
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
						for (const [nb, nextNode] of updates) dp.set(nb, nextNode);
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
				return spilled === true;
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
		try {
			this.reclaimRoom(state, key, exceedsCount, bytesOver);
		} catch (error) {
			// Byte pressure depends on the incoming identity. Remember only an actual refusal after reclamation.
			this.refusedState = sha256Json(this.read());
			throw error;
		}
	}
	private recoveryHold(state: SpendState): Circuit | undefined {
		const circuits = Object.values(state.circuits);
		const pending = (c: Circuit) => c.status === "unknown" && this.subscriptions.has(c);
		if (circuits.length === MAX_CIRCUITS && circuits.every(pending)) return circuits[0];
		if (this.refusedState && this.refusedState === sha256Json(state)) return circuits.find(pending);
	}
	private saveProtected(state: SpendState, protectedKey: string): void {
		this.reclaimRoom(
			state,
			protectedKey,
			() => false,
			() => Buffer.byteLength(JSON.stringify(state), "utf8") - MAX_STATE_BYTES,
		);
		this.save(state);
	}
	private remaining(state: SpendState, key: string): ContinuousChatAccountingWait {
		const circuit = state.circuits[key];
		if (!circuit) return 0;
		if (this.unresolvedReason(circuit) !== undefined) throw new ContinuousChatAccountingUnresolved();
		if (circuit.status === "settled") return 0;
		if (circuit.status === "held") return Math.max(0, circuit.until - this.timers.now());
		return "in-flight";
	}
	/** True when a recovered receipt is metered (unknown model or missing billing counts as metered). */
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
	private readScopeCancels(path: string): PendingCancel[] {
		const text = readOptionalBoundedTextFileSync(
			path,
			MAX_SCOPE_PENDING_CANCEL_BYTES,
			"Continuous-chat scope cancellations",
		);
		if (text === undefined) return [];
		const parsed: unknown = JSON.parse(text);
		const error = "Continuous-chat scope cancellations are invalid.";
		if (!isPlainRecord(parsed) || !hasOnlyKeys(parsed, ["version", "entries"]) || parsed.version !== 1)
			throw new Error(error);
		return parsePendingCancels(parsed.entries, error, MAX_SCOPE_PENDING_CANCELS);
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
		const serialized = serializeScopeCancels(entries);
		if (Buffer.byteLength(serialized, "utf8") > MAX_SCOPE_PENDING_CANCEL_BYTES)
			throw new Error("Continuous-chat scope cancellation backlog exceeds its byte limit.");
		writeFileAtomicSync(path, serialized, this.fs ? { fs: this.fs } : undefined);
	}
	private withScopeCancelLock<T>(key: string, createDir: boolean, fn: (entries: PendingCancel[]) => T): T | undefined {
		const path = this.cancelFile(key);
		if (createDir) this.fsOps().mkdirSync(this.cancelDir(), { recursive: true });
		else if (!existsSync(path)) return undefined;
		return withFileLockSync(`${path}.lock`, () => fn(this.readScopeCancels(path)));
	}
	private enqueueScopeCancel(key: string, token: string, identity: SemanticUsageLedgerIdentity): void {
		this.withScopeCancelLock(key, true, (entries) => {
			if (entries.some((entry) => entry.token === token)) return;
			this.writeScopeCancels(key, [...entries, { token, identity }]);
		});
	}
	private isScopeCancelBacklogFull(key: string, identity: SemanticUsageLedgerIdentity): boolean {
		const entries = this.withScopeCancelLock(key, false, (current) => current);
		if (!entries) return false;
		if (entries.length >= MAX_SCOPE_PENDING_CANCELS) return true;
		const probe = serializeScopeCancels([...entries, { token: ZERO_TOKEN, identity }]);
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
			this.saveProtected(state, key);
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
			if (scopeKey) {
				this.withScopeCancelLock(scopeKey, false, (entries) => {
					const remaining = entries.filter((entry) => entry.token !== token);
					if (remaining.length !== entries.length) this.writeScopeCancels(scopeKey, remaining);
				});
			}
		} catch {}
	}

	private listCancelScopeKeys(): string[] {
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
				return stem === LEGACY_CANCEL_SCOPE || isSha256Hex(stem);
			})
			.map((name) => name.slice(0, -".json".length))
			.sort();
	}
	hasPendingRecovery(): boolean {
		return this.recoveryPending;
	}
	private maybeRequestRecovery(
		identity: SemanticUsageLedgerIdentity,
		token: string,
		definitelyDeadOrUnknown: boolean,
	): void {
		const sessionDay = identity.headerTimestamp.slice(0, 10);
		const sessionFile = identity.sessionFile;
		if (definitelyDeadOrUnknown && sessionFile && isUtcDay(sessionDay) && sessionDay < this.today()) {
			const cacheKey = `${identity.sessionId}:${token}`;
			let stamp = "missing";
			try {
				const st = statSync(sessionFile);
				stamp = `${st.mtimeMs}:${st.size}`;
			} catch (error) {
				if (!isMissingFileError(error)) stamp = "unreadable";
			}
			if (this.futilePriorDayRecovery.get(cacheKey) === stamp) return;
			if (stamp === "missing" || (stamp !== "unreadable" && !hasCanonicalSummaryCandidate(sessionFile, token))) {
				this.futilePriorDayRecovery.set(cacheKey, stamp);
				return;
			}
		}
		this.recoveryPending = true;
		this.journal.requestRecovery(identity, token);
	}

	/** Reconcile the exact settlement receipt, or every outstanding receipt before account-wide admission. */
	private reconcile(only?: { readonly key: string; readonly token: string }): void {
		this.recoveryPending = false;
		const includes = (key: string, circuit: Circuit): boolean =>
			only === undefined || (key === only.key && circuit.token === only.token);
		const snapshot = this.locked((state) => {
			if (this.pruneExpiredCleanHolds(state)) this.save(state);
			return state;
		});
		const scoped = Object.entries(snapshot.circuits).filter(([key, circuit]) => includes(key, circuit));
		for (const { token, identity } of snapshot.pendingCancels ?? [])
			if (!only || token === only.token) this.clearPendingCancel(token, identity);
		for (const [key, circuit] of scoped)
			if (circuit.status === "held" && circuit.pendingCancel)
				this.clearPendingCancel(circuit.token, circuit.pendingCancel, key);
		for (const scopeKey of only ? [only.key] : this.listCancelScopeKeys()) {
			let entries: PendingCancel[];
			try {
				const current = this.withScopeCancelLock(scopeKey, false, (rows) => rows);
				if (!current) continue;
				entries = current;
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
			for (const { token, identity } of actionableEntries) this.clearPendingCancel(token, identity, scopeKey);
		}
		for (const [key, circuit] of scoped)
			if (circuit.status === "reserved" && circuit.identity && this.owners.judge(circuit.owner) === "dead")
				this.retireUnsettledCircuit(key, circuit.token, circuit.identity, true);
		const unreadable = new Map<string, string>();
		for (let pass = 0; pass < 2; pass++) {
			const candidates = this.locked((state) =>
				Object.entries(state.circuits).flatMap(([key, circuit]) => {
					if (!includes(key, circuit)) return [];
					if ((circuit.status === "held" || circuit.status === "settled") && !circuit.pendingAck) return [];
					return [{ key, circuit }];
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
						const standing = circuit.status === "unknown" ? "dead" : this.owners.judge(circuit.owner);
						if (circuit.status === "flight" && this.subscriptions.has(circuit) && standing === "dead") {
							this.settle(key, circuit.token, false, undefined, undefined, true, false);
							continue;
						}
						if (receipt.kind === "unresolved" && standing !== "alive")
							this.maybeRequestRecovery(circuit.identity, circuit.token, standing === "dead");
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
						state.circuits[key] = this.addMeasured(
							state,
							current.token,
							circuit.identity!,
							receipt,
							"held",
							!this.subscriptions.has(current) && this.recoveredMetered(receipt),
						);
						this.saveProtected(state, key);
					});
					continue;
				}
				const pending = circuit.pendingAck;
				if (!pending) continue;
				const receipt = this.journal.read(pending.identity, circuit.token, this.billing);
				if (receipt.kind === "unresolved") this.maybeRequestRecovery(pending.identity, circuit.token, true);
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
						this.saveProtected(state, key);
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
		const unresolved = this.locked((state) => {
			if (!only && this.recoveryHold(state)) return true;
			return Object.entries(state.circuits).some(
				([key, circuit]) =>
					includes(key, circuit) &&
					(this.unresolvedReason(circuit) !== undefined ||
						(circuit.status === "flight" && unreadable.get(key) === circuit.token)),
			);
		});
		if (unresolved) throw new ContinuousChatAccountingUnresolved();
	}

	private unresolvedReason(circuit: Circuit, includePending = false): ContinuousChatUnresolvedReason | undefined {
		if (circuit.status === "unknown")
			return includePending || !this.subscriptions.has(circuit) ? "unknown_usage" : undefined;
		if (circuit.status === "reserved" || circuit.status === "flight") {
			return !circuit.identity || this.owners.judge(circuit.owner) !== "alive" ? "abandoned_claim" : undefined;
		}
		return (circuit.status === "held" || circuit.status === "settled") && circuit.pendingAck !== undefined
			? "pending_ack"
			: undefined;
	}

	private ownerActionable(circuit: Circuit, hold: Circuit | undefined): boolean {
		if (circuit.status === "unknown") return !this.subscriptions.has(circuit) || circuit === hold;
		return (
			(circuit.status === "reserved" || circuit.status === "flight") &&
			(!circuit.identity || this.owners.judge(circuit.owner) === "dead")
		);
	}
	/** Include pending subscriptions for inspection. Only a real hold should trigger the owner's pause notice. */
	inspectUnresolved(): ContinuousChatUnresolvedCircuit[] {
		return this.locked((state) => {
			const results: ContinuousChatUnresolvedCircuit[] = [];
			const hold = this.recoveryHold(state);
			for (const [key, circuit] of Object.entries(state.circuits)) {
				const reason = this.unresolvedReason(circuit, true);
				if (reason === undefined) continue;
				const identity =
					circuit.status === "held" || circuit.status === "settled"
						? circuit.pendingAck?.identity
						: circuit.identity;
				const dayCandidate = identity?.headerTimestamp.slice(0, 10);
				const sessionDay = dayCandidate && isUtcDay(dayCandidate) ? dayCandidate : undefined;
				results.push({
					key,
					status: circuit.status,
					token: circuit.token,
					...(identity ? { sessionId: identity.sessionId } : {}),
					...(sessionDay ? { sessionDay } : {}),
					reason,
					ownerActionable: this.ownerActionable(circuit, hold),
				});
			}
			return results;
		});
	}
	/** Clears owner-acknowledged unresolved circuits after attempting reconciliation; live/foreign claims stay fenced. */
	acknowledgeUnresolved(): ContinuousChatAccountingRepairResult {
		try {
			this.reconcile();
		} catch (error) {
			if (!(error instanceof ContinuousChatAccountingUnresolved)) throw error;
		}
		return this.locked((state) => {
			let remaining = 0;
			const tokens: string[] = [];
			const hold = this.recoveryHold(state);
			for (const [key, circuit] of Object.entries(state.circuits)) {
				const reason = this.unresolvedReason(circuit, circuit === hold);
				if (reason === undefined) continue;
				if (reason !== "pending_ack" && !this.ownerActionable(circuit, hold)) {
					remaining++;
					continue;
				}
				state.circuits[key] = { status: "settled", token: circuit.token };
				tokens.push(circuit.token);
			}
			const cleared = tokens.length;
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
	/** Daily USD spend hold for metered summaries; invalid state never reads as zero. */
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
	accountingWait(key: string): ContinuousChatAccountingWait {
		this.reconcile();
		return this.locked((state) => this.remaining(state, key));
	}
	private assertAccountAdmission(state: SpendState, validatedDay: string, metered: boolean): void {
		if (Object.values(state.circuits).some((item) => this.unresolvedReason(item) !== undefined))
			throw new ContinuousChatAccountingUnresolved();
		const limit = this.maxUsdPerDay();
		if (metered && limit > 0 && state.day === validatedDay && state.usd >= limit)
			throw new ContinuousChatAccountingBusy("The daily memory summary spending limit is reached.");
	}
	/** Reserves the physical slot under the shared lock before the provider can be called; `metered` as `hold` reads it. */
	claim(key: string, identity: SemanticUsageLedgerIdentity, metered = true): string {
		if (!isSha256Hex(key)) throw new TypeError("Invalid continuous-chat accounting key.");
		const reference = recoveryIdentity(identity);
		if (!reference) throw new Error("Memory summary requires a persisted usage ledger identity.");
		this.reconcile();
		return this.locked((state, validatedDay) => {
			this.assertAccountAdmission(state, validatedDay, metered);
			if (this.remaining(state, key) !== 0 || this.isScopeCancelBacklogFull(key, reference))
				throw new ContinuousChatAccountingBusy();
			const existing = state.circuits[key];
			if (existing?.status === "held" && existing.pendingCancel) {
				try {
					this.enqueueScopeCancel(key, existing.token, existing.pendingCancel);
				} catch {
					throw new ContinuousChatAccountingBusy();
				}
			}
			this.pruneExpiredCleanHolds(state);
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
	attempt(key: string, token: string, metered = true): void {
		this.reconcile();
		this.locked((state, validatedDay) => {
			const circuit = state.circuits[key];
			if (circuit?.status !== "reserved" || circuit.token !== token) throw new ContinuousChatAccountingUnresolved();
			this.assertAccountAdmission(state, validatedDay, metered);
			// A retry of a failed promotion can still have an earlier hint for this reservation.
			if (!metered || readSubscriptionAttempts(this.subscriptionFile)?.has(token))
				this.recordSubscriptions(state, metered ? undefined : circuit);
			state.circuits[key] = { ...circuit, status: "flight" };
			this.save(state);
		});
	}
	/** Records measured cost once and settles the exact physical claim (`metered` gates daily USD total only). */
	settle(
		key: string,
		token: string,
		healthy: boolean,
		measuredCostUsd?: number,
		observedAtMs?: number,
		physicalAttempted = true,
		metered = true,
	): void {
		if (measuredCostUsd !== undefined && !isNonNegativeFinite(measuredCostUsd))
			throw new TypeError("Invalid measured summary cost.");
		if (measuredCostUsd !== undefined && !isEpochMillis(observedAtMs))
			throw new TypeError("Measured summary cost requires a valid observation time.");
		if (!physicalAttempted && measuredCostUsd !== undefined)
			throw new TypeError("An undispatched summary cannot have a measured cost.");
		const settlement = this.locked((state) => {
			const circuit = state.circuits[key];
			if (!circuit || circuit.token !== token) return { needsReceiptReconciliation: false };
			if (circuit.status !== "flight" && circuit.status !== "reserved") {
				const heldCancel = circuit.status === "held" ? circuit.pendingCancel : undefined;
				const scopeCancel =
					heldCancel ??
					state.pendingCancels?.find((entry) => entry.token === token)?.identity ??
					this.withScopeCancelLock(key, false, (entries) => entries.find((e) => e.token === token)?.identity);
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
				state.circuits[key] = this.addMeasured(
					state,
					token,
					circuit.identity,
					{ costUsd: measuredCostUsd, observedAtMs: observedAtMs! },
					healthy ? "settled" : "held",
					metered,
				);
			} else if (physicalAttempted) {
				// A subscription still owes a receipt. Keep it recoverable by token without occupying a dispatch slot.
				if (this.subscriptions.has(circuit)) {
					const recoveryKey = sha256Hex(token);
					if (state.circuits[recoveryKey]) throw new ContinuousChatAccountingUnresolved();
					delete state.circuits[key];
					key = recoveryKey;
				}
				state.circuits[key] = {
					status: "unknown",
					token,
					...(circuit.identity ? { identity: circuit.identity } : {}),
				};
			} else {
				cancelIdentity = circuit.identity;
				state.circuits[key] = {
					status: "held",
					token,
					until: this.timers.now() + CONTINUOUS_CHAT_ACCOUNTING_COOLDOWN_MS,
					...(cancelIdentity ? { pendingCancel: cancelIdentity } : {}),
				};
			}
			this.pruneExpiredCleanHolds(state);
			this.saveProtected(state, key);
			const settled = state.circuits[key];
			return {
				needsReceiptReconciliation:
					(settled?.status === "held" || settled?.status === "settled") && settled.pendingAck !== undefined,
				...(cancelIdentity ? { cancelIdentity } : {}),
			};
		});
		if (settlement.cancelIdentity) this.clearPendingCancel(token, settlement.cancelIdentity, key);
		// Durable unknown usage remains recoverable. Only unknown metered spend fences the account.
		// Only this token's unfinished receipt/ACK belongs to the adapter's retained storage retry.
		if (settlement.needsReceiptReconciliation) this.reconcile({ key, token });
	}
}

export function sessionContinuousChatSpendMeter(
	file: string,
	maxUsdPerDay: () => number,
	timers: TimerPort,
	billing: SpendBilling,
): ContinuousChatSpendMeter {
	return new ContinuousChatSpendMeter(file, maxUsdPerDay, timers, undefined, undefined, undefined, billing);
}
