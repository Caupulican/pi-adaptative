/**
 * Dispatch and turn boundaries for the permanent chat. The store owns every durable transition. This runtime claims
 * work, runs compactions, maps their outcomes back to the store, and admits appends and turn snapshots in order.
 * Root turns snapshot the available view without waiting for summary calls. Pending references remain readable
 * through zoom while the background work queue catches up.
 */

import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { harnessLog } from "../../kernel/harness-log.ts";
import { runSettlesWithin } from "../../kernel/timer-port.ts";
import { safeErrorMessage } from "../../kernel/types.ts";
import { causeHeadline } from "../../kernel/utils/error-text.ts";
import { AsyncRetainedReleases, type ReleaseOutcome } from "../util/resource-release.ts";
import { alarmAt, SYSTEM_TIMER_PORT, type TimerPort, type WallAlarm } from "../util/timer-port.ts";
import type { ContinuousChatViewCache } from "./continuous-chat-cache.ts";
import {
	ContinuousChatCompactionCoordinator,
	type ContinuousChatCompactionOutcome,
	type ContinuousChatCompactionPort,
	type ContinuousChatCompactionPrefix,
	type ContinuousChatDispatchHold,
	readContinuousChatTarget,
} from "./continuous-chat-compaction.ts";
import {
	type ContinuousChatAppendInput,
	type ContinuousChatAppendResult,
	type ContinuousChatRecord,
	normalizeContinuousChatAppend,
} from "./continuous-chat-contracts.ts";
import type { ContinuousChatNavigationSource } from "./continuous-chat-navigation.ts";
import type { ContinuousChatClaim } from "./continuous-chat-scheduler.ts";
import type { ContinuousChatStore, ContinuousChatTurnSnapshot } from "./continuous-chat-store.ts";
import { ContinuousChatSummaryDemand, MAX_SUMMARY_REQUESTS_PER_WAVE } from "./continuous-chat-summary-demand.ts";
import { continuousChatNodeContextEnd, continuousChatNodeLabel } from "./continuous-chat-tree.ts";
import {
	CONTINUOUS_CHAT_MAX_CONCURRENT_COMPACTIONS,
	type ContinuousChatWorkAbandonment,
	type ContinuousChatWorkItem,
	continuousChatWorkItemKey,
} from "./continuous-chat-work-queue.ts";

export interface ContinuousChatTurnBoundary {
	readonly boundaryId: number;
	readonly visibility: ContinuousChatTurnSnapshot["visibility"];
	readonly totalMessages: number;
	readonly viewRevision: number;
	readonly view: string;
	readonly viewCache: ContinuousChatViewCache;
	readonly birthView: string;
	readonly birthViewCache: ContinuousChatViewCache;
	release(): void;
}

export const CONTINUOUS_CHAT_FOREGROUND_QUIET_MS = 2_000;
export const CONTINUOUS_CHAT_CLOSE_GRACE_MS = 2_500;
const CONTINUOUS_CHAT_ABORT_DRAIN_MS = 1_500;
const CONTINUOUS_CHAT_HOLD_MIN_WAKE_MS = 1_000;

function waitingForSummary(hold: ContinuousChatDispatchHold | undefined): boolean {
	return hold?.reasons.length === 1 && hold.reasons[0] === "in-flight";
}

/** Foreground turn phase port; summaries wait while a turn runs so they don't contend with its pinned view. */
export interface ContinuousChatForegroundPort {
	isForegroundBusy(): boolean;
	subscribeForegroundActivity(listener: () => void): () => void;
}

export type ContinuousChatRuntimeEvent =
	| { type: "message"; id: number }
	| { type: "node"; level: number; ordinal: number }
	| { type: "failed"; item: ContinuousChatWorkItem; reason: string }
	| { type: "idle" };

/** The foreground system prompt and tool set. Compactions must send exactly these to share the turns' cache prefix. */
export type ContinuousChatCompactionPrefixHead = Pick<ContinuousChatCompactionPrefix, "systemPrompt" | "tools">;

export interface ContinuousChatRuntimeOptions {
	store: ContinuousChatStore;
	port: ContinuousChatCompactionPort;
	prefixHead: () => ContinuousChatCompactionPrefixHead;
	warn: (message: string, hold?: ContinuousChatDispatchHold) => void;
	label?: string;
	timers?: TimerPort;
	closing?: AbortSignal;
}

export class ContinuousChatRuntime {
	readonly store: ContinuousChatStore;
	private readonly port: ContinuousChatCompactionPort;
	private readonly prefixHead: () => ContinuousChatCompactionPrefixHead;
	private readonly warn: ContinuousChatRuntimeOptions["warn"];
	private readonly timers: TimerPort;
	private foreground: ContinuousChatForegroundPort | undefined;
	private unfollowForeground: (() => void) | undefined;
	private quietTimer: unknown;
	private foregroundPauseLogged = false;
	private holdNoticed: string | undefined;
	private activeHold: ContinuousChatDispatchHold | undefined;
	private holdAlarm: WallAlarm | undefined;
	readonly stopped: Promise<void>;
	private resolveStopped: () => void = () => undefined;
	private readonly listeners = new Set<(event: ContinuousChatRuntimeEvent) => void>();
	private readonly jobs = new Map<string, Promise<void>>();
	private readonly abort = new AbortController();
	private readonly closing: AbortSignal | undefined;
	private serialTail: Promise<void> = Promise.resolve();
	private nextBoundaryId = 0;
	private started = false;
	private readonly summaries = new ContinuousChatSummaryDemand();
	private stopping = false;
	private dispatchHolds = 0;
	private leaseLost = false;
	private pumping = false;
	private pumpRequested = false;
	private pumpTask: Promise<void> = Promise.resolve();
	/** Claims whose release/failure write failed; retried on backoff and on every pump so slots never leak. */
	private readonly workReleases: AsyncRetainedReleases<{
		readonly item: ContinuousChatClaim;
		readonly abandonment: ContinuousChatWorkAbandonment;
	}>;

	private constructor(options: ContinuousChatRuntimeOptions) {
		this.store = options.store;
		this.port = options.port;
		this.prefixHead = options.prefixHead;
		this.warn = options.warn;
		this.timers = options.timers ?? SYSTEM_TIMER_PORT;
		this.closing = options.closing;
		this.stopped = new Promise<void>((resolve) => {
			this.resolveStopped = () => resolve();
		});
		this.workReleases = new AsyncRetainedReleases({
			retryOwner: "continuous-chat runtime",
			timers: this.timers,
			release: async ({ item, abandonment }) => {
				if (this.leaseLost)
					return { abandoned: "the runtime lease was lost", reaper: "the next owner's startup recovery" };
				await this.recordAbandonment(item, abandonment);
				return "released";
			},
			reportFailure: (entry, error) => {
				harnessLog.warn("memory", "chat work could not be recorded again", () => ({
					attempts: entry.failures,
					level: entry.value.item.level,
					ordinal: entry.value.item.ordinal,
					errorClass: error instanceof Error ? error.name : typeof error,
				}));
				this.warn(
					`Continuous-chat work ${continuousChatNodeLabel(entry.value.item)} could not be recorded again: ${causeHeadline(error)}`,
				);
			},
			reportListenerFailure: (error) =>
				this.warn(`Continuous-chat work release wake failed: ${safeErrorMessage(error, "unknown error")}`),
		});
		this.workReleases.subscribe(() => this.requestPump());
	}

	/** Acquires the project runtime lease and recovers claims; rejects once if another owner holds the lease. */
	static async open(options: ContinuousChatRuntimeOptions, signal?: AbortSignal): Promise<ContinuousChatRuntime> {
		signal?.throwIfAborted();
		const runtime = new ContinuousChatRuntime(options);
		await options.store.acquireRuntimeLease(
			{
				label: options.label,
				onLost: () => runtime.handleLeaseLost(),
				onProjectionInvalidated: () => {
					runtime.summaries.invalidateProjection();
					runtime.requestPump();
				},
			},
			signal,
		);
		try {
			signal?.throwIfAborted();
			await options.store.recover(signal);
			await options.store.noteArrival(options.port.recoveryKey?.());
			signal?.throwIfAborted();
		} catch (error) {
			runtime.reportLeaseRelease(await options.store.releaseRuntimeLease(), "after a failed recovery");
			throw error;
		}
		harnessLog.info("memory", "project chat runtime opened");
		return runtime;
	}

	async append(input: ContinuousChatAppendInput): Promise<ContinuousChatAppendResult> {
		const [result] = await this.appendMany([input]);
		if (result === undefined) throw new TypeError("Continuous-chat append produced no result.");
		return result;
	}

	private backlogBudget(snapshot?: Pick<ContinuousChatTurnSnapshot, "batchPending">): number {
		const port = this.port as { allowsBoundedBacklogCatchup?(): boolean };
		return snapshot?.batchPending === true || port.allowsBoundedBacklogCatchup?.() === true
			? MAX_SUMMARY_REQUESTS_PER_WAVE
			: 1;
	}
	async appendMany(
		inputs: readonly ContinuousChatAppendInput[],
		origin: "conversation" | "history" = "conversation",
	): Promise<ContinuousChatAppendResult[]> {
		if (inputs.length === 0) return [];
		const answered = await this.answerIfLogged(inputs);
		if (!answered) return this.serial(() => this.tryAppend(inputs, origin));
		// An interrupted current session gets one recovery request. Replaying history never earns a wave.
		if (origin === "conversation" && this.summaries.observe(undefined, this.backlogBudget())) this.requestPump();
		return answered;
	}

	private async answerIfLogged(
		inputs: readonly ContinuousChatAppendInput[],
	): Promise<ContinuousChatAppendResult[] | undefined> {
		this.assertRunning();
		const logged: ContinuousChatRecord[][] = [];
		for (const input of inputs) {
			const records: ContinuousChatRecord[] = [];
			for (const unit of normalizeContinuousChatAppend(input)) {
				const record = await this.store.findBySourceKey(unit.sourceKey);
				if (record === undefined) return undefined;
				records.push(record);
			}
			logged.push(records);
		}
		const revision = await this.store.rootRevision();
		return logged.map((records) => ({ revision, records, deduplicated: true }));
	}

	/** Pins the available view in append order without waiting on background summaries (pending nodes use zoom). */
	async reserveTurnBoundary(signal?: AbortSignal): Promise<ContinuousChatTurnBoundary> {
		this.assertRunning();
		signal?.throwIfAborted();
		await this.store.noteArrival(this.port.recoveryKey?.());
		this.assertRunning();
		signal?.throwIfAborted();
		return this.serial(async () => {
			this.assertRunning();
			signal?.throwIfAborted();
			const snapshot = await this.store.snapshotTurn();
			this.assertRunning();
			signal?.throwIfAborted();
			this.nextBoundaryId++;
			this.summaries.beginTurn(snapshot.totalMessages, this.backlogBudget(snapshot));
			this.requestPump();
			return this.boundaryFor(snapshot);
		});
	}

	/** Releases failed work for retry and dispatches it (no-op when stopped or lease lost). */
	async retryFailedWork(): Promise<void> {
		if (this.stopping) return;
		try {
			await this.store.noteArrival(this.port.recoveryKey?.(), true);
		} catch (error) {
			if (this.leaseLost) return;
			throw error;
		}
		this.summaries.retry(this.backlogBudget());
		this.requestPump();
	}

	subscribe(listener: (event: ContinuousChatRuntimeEvent) => void): () => void {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	}
	navigationSource(): ContinuousChatNavigationSource {
		return this.store;
	}
	start(): void {
		if (this.started || this.stopping) return;
		this.started = true;
		this.requestPump();
	}

	/** Holds new claims during a foreground turn and its quiet window; does not cancel running compactions. */
	followForeground(foreground: ContinuousChatForegroundPort): void {
		if (this.foreground !== undefined) throw new Error("Continuous-chat runtime already follows a foreground.");
		if (this.stopping) return;
		this.foreground = foreground;
		this.unfollowForeground = foreground.subscribeForegroundActivity(() => this.onForegroundActivity());
	}

	private onForegroundActivity(): void {
		if (this.stopping || this.foreground === undefined) return;
		if (this.quietTimer !== undefined) this.timers.clearTimeout(this.quietTimer);
		this.quietTimer = undefined;
		if (this.foreground.isForegroundBusy()) return;
		this.quietTimer = this.timers.setTimeout(() => {
			this.quietTimer = undefined;
			if (this.stopping) return;
			if (this.foregroundPauseLogged) {
				this.foregroundPauseLogged = false;
				harnessLog.debug("memory", "chat summaries resume after the foreground quiet window", {
					running: this.jobs.size,
				});
			}
			this.requestPump();
		}, CONTINUOUS_CHAT_FOREGROUND_QUIET_MS);
	}

	/** Wakes dispatch immediately when a pass ended on a hold that may now be lifted (e.g. raised spend limit). */
	holdMayHaveLifted(): void {
		if (!this.holdAlarm) return;
		this.clearHoldAlarm();
		this.requestPump();
	}

	private armHoldAlarm(retryInMs: number): void {
		this.holdAlarm?.stop();
		this.holdAlarm = alarmAt(
			this.timers,
			this.timers.now() + Math.max(retryInMs, CONTINUOUS_CHAT_HOLD_MIN_WAKE_MS),
			() => {
				this.holdAlarm = undefined;
				this.activeHold = undefined;
				this.requestPump();
			},
		);
	}

	private clearHoldAlarm(): void {
		this.holdAlarm?.stop();
		this.holdAlarm = undefined;
		this.activeHold = undefined;
	}
	private foregroundHeld(): boolean {
		return this.foreground?.isForegroundBusy() === true || this.quietTimer !== undefined;
	}
	private async joinWork(): Promise<void> {
		await this.pumpTask;
		await Promise.all(this.jobs.values());
	}

	/** Holds new dispatch until released and joins existing work without aborting its requests. */
	async pauseAndDrain(signal?: AbortSignal): Promise<() => void> {
		this.assertRunning();
		signal?.throwIfAborted();
		this.dispatchHolds++;
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			this.dispatchHolds--;
			if (this.dispatchHolds === 0) this.requestPump();
		};
		const waiting = signal ? AbortSignal.any([signal, this.abort.signal]) : this.abort.signal;
		try {
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => reject(waiting.reason);
				waiting.addEventListener("abort", onAbort, { once: true });
				void this.joinWork().then(
					() => {
						waiting.removeEventListener("abort", onAbort);
						resolve();
					},
					(error: unknown) => {
						waiting.removeEventListener("abort", onAbort);
						reject(error);
					},
				);
				if (waiting.aborted) onAbort();
			});
			waiting.throwIfAborted();
			this.assertRunning();
			return release;
		} catch (error) {
			release();
			throw error;
		}
	}

	/** Closes admission, lets paid work settle on exit before aborting, flushes releases, then frees the lease. */
	async stop(): Promise<void> {
		this.stopAccepting();
		const drained = this.joinWork();
		if (this.closing?.aborted && !this.abort.signal.aborted && this.jobs.size > 0) {
			await runSettlesWithin(drained, CONTINUOUS_CHAT_CLOSE_GRACE_MS, this.timers);
		}
		this.abort.abort();
		const settled = await runSettlesWithin(drained, CONTINUOUS_CHAT_ABORT_DRAIN_MS, this.timers);
		if (!settled) {
			harnessLog.warn("memory", "continuous-chat work did not finish draining after abort", {
				pendingJobs: this.jobs.size,
				budgetMs: CONTINUOUS_CHAT_ABORT_DRAIN_MS,
			});
		}
		// Last pass for claims that could not be recorded; one still unrecorded stays claimed for the next owner's recovery.
		this.workReleases.close();
		const unrecorded = await this.workReleases.retry({ report: false, lastChance: true });
		if (unrecorded.length > 0) {
			harnessLog.warn("memory", "chat work could not be recorded at stop", { count: unrecorded.length });
			this.warn(
				`Continuous-chat stopped with ${this.workReleases.size} claimed work item(s) it could not record (${this.workReleases
					.entriesSnapshot()
					.map((entry) => `${continuousChatNodeLabel(entry.value.item)}: ${entry.cause}`)
					.join("; ")}); the next owner's startup recovery requeues them.`,
			);
		}
		this.reportLeaseRelease(await this.store.releaseRuntimeLease(), "at stop");
	}

	private reportLeaseRelease(outcome: ReleaseOutcome, when: string): void {
		if (outcome.kind === "retained")
			this.warn(
				`Continuous-chat lease could not be released ${when} (${outcome.cause}); its removal is retried, and it is removed at process exit.`,
			);
		else if (outcome.kind === "superseded")
			this.warn(`Continuous-chat lease was not released ${when}: ${outcome.detail}.`);
	}

	private handleLeaseLost(): void {
		if (this.leaseLost) return;
		this.leaseLost = true;
		this.refuseWork();
		this.warn("Continuous-chat runtime lease was lost; this session no longer runs the ICM chat.");
		harnessLog.warn("memory", "project chat lost its lease; dispatch stopped");
	}

	private refuseWork(reason?: unknown): void {
		this.stopAccepting();
		this.abort.abort(reason);
	}
	private stopAccepting(): void {
		this.stopping = true;
		this.unfollowForeground?.();
		this.unfollowForeground = undefined;
		if (this.quietTimer !== undefined) this.timers.clearTimeout(this.quietTimer);
		this.quietTimer = undefined;
		this.clearHoldAlarm();
		this.resolveStopped();
	}
	private assertRunning(): void {
		if (this.stopping) throw new Error("Continuous-chat runtime is stopped.");
	}
	private serial<T>(run: () => Promise<T>): Promise<T> {
		const result = this.serialTail.then(run);
		this.serialTail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private async tryAppend(
		inputs: readonly ContinuousChatAppendInput[],
		origin: "conversation" | "history",
	): Promise<ContinuousChatAppendResult[]> {
		this.assertRunning();
		// Ids are contiguous, so every id at or above the published count before this append is new.
		const firstNewId = await this.store.totalMessages();
		const results = await this.store.appendMany(inputs);
		let end = firstNewId;
		for (const result of results) {
			for (const record of result.records) {
				if (record.id < firstNewId) continue;
				end = Math.max(end, record.id + 1);
				this.emit({ type: "message", id: record.id });
			}
		}
		const grew = end > firstNewId;
		if (origin === "conversation" || grew) {
			const fresh = origin === "conversation" && grew ? { firstMessage: firstNewId, end } : undefined;
			if (this.summaries.observe(fresh, this.backlogBudget()) || grew) this.requestPump();
		}
		return results;
	}

	private boundaryFor(snapshot: ContinuousChatTurnSnapshot): ContinuousChatTurnBoundary {
		return {
			boundaryId: this.nextBoundaryId,
			visibility: snapshot.visibility,
			totalMessages: snapshot.totalMessages,
			viewRevision: snapshot.viewRevision,
			view: snapshot.view,
			viewCache: snapshot.viewCache,
			birthView: snapshot.birthView,
			birthViewCache: snapshot.birthViewCache,
			release: () => undefined,
		};
	}

	private emit(event: ContinuousChatRuntimeEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch (error) {
				this.warn(`Continuous-chat listener failed: ${safeErrorMessage(error, "unknown error")}`);
			}
		}
	}
	private dispatchOpen(): boolean {
		return !this.stopping && this.dispatchHolds === 0 && this.closing?.aborted !== true;
	}
	private requestPump(): void {
		if (!this.started || !this.dispatchOpen()) return;
		this.pumpRequested = true;
		if (this.pumping) return;
		this.pumping = true;
		this.pumpTask = this.drain();
	}

	private async drain(): Promise<void> {
		let fatal: unknown;
		try {
			do {
				this.pumpRequested = false;
				await this.claimReady();
			} while (this.pumpRequested && this.dispatchOpen());
		} catch (error) {
			// A lost lease was already reported by `handleLeaseLost`.
			if (!this.leaseLost) {
				fatal = error;
				this.warn(`Continuous-chat dispatch failed: ${safeErrorMessage(error, "unknown error")}`);
				harnessLog.error("memory", "chat dispatch failed", () => ({
					reason: safeErrorMessage(error, "unknown error"),
				}));
				this.refuseWork(error);
			}
		} finally {
			this.pumping = false;
		}
		if (fatal !== undefined) {
			await Promise.all([...this.jobs.values()]);
			this.reportLeaseRelease(await this.store.releaseRuntimeLease(), "after dispatch failure");
		}
	}

	private async claimReady(): Promise<void> {
		// A claim that could not be recorded still holds its slot: every dispatch pass retries it first.
		if (this.workReleases.size > 0) await this.workReleases.retry({ report: false });
		while (this.dispatchOpen() && this.jobs.size < CONTINUOUS_CHAT_MAX_CONCURRENT_COMPACTIONS) {
			if (this.foregroundHeld()) {
				// Nothing is claimed, so nothing churns: pending work keeps its place and the first pump after the quiet window takes it.
				if (!this.foregroundPauseLogged) {
					this.foregroundPauseLogged = true;
					harnessLog.debug("memory", "chat summaries wait for the foreground turn", { running: this.jobs.size });
				}
				return;
			}
			const hold = this.activeHold ?? this.port.dispatchHold?.();
			if (hold !== undefined) {
				// Model candidates stay queued; a hold wake re-enables normal dispatch.
				if (!this.holdAlarm) {
					this.activeHold = hold;
					this.armHoldAlarm(hold.retryInMs);
					const noticed = hold.reasons.includes("configuration") ? hold.message : hold.reasons.join(",");
					if (waitingForSummary(hold) && this.jobs.size > 0) {
						this.holdNoticed = undefined;
					} else if (this.holdNoticed !== noticed) {
						this.holdNoticed = noticed;
						harnessLog.warn("memory", "model-backed chat summaries are held", {
							reasons: hold.reasons,
							retryInMs: hold.retryInMs,
						});
						this.warn(hold.message, hold);
					}
				}
			} else {
				this.clearHoldAlarm();
				this.holdNoticed = undefined;
			}
			const scope = hold ? "local" : this.summaries.scope();
			const item = await this.store.claimWork(scope);
			if (item === "advanced") {
				await yieldToEventLoop();
				continue;
			}
			if (item === undefined) {
				if (this.jobs.size === 0) {
					if (this.dispatchOpen() && !this.foregroundHeld()) await this.store.fitPublishedViews();
					this.emit({ type: "idle" });
				}
				return;
			}
			if (!this.dispatchOpen() || this.foregroundHeld()) {
				// After a lost lease the claim stays persisted for the next owner's recovery to requeue.
				if (!this.leaseLost) await this.recordOrRetain(item, { kind: "release" });
				return;
			}
			this.startJob(item, scope === "local");
			// Yield a macrotask per claim so microtask-resolved backlogs cannot starve timers or stop checks.
			await yieldToEventLoop();
		}
	}

	private startJob(item: ContinuousChatClaim, localOnly: boolean): void {
		const key = continuousChatWorkItemKey(item);
		// `finally` runs after the job is registered, so the map entry is always present when it is removed.
		const job = this.runJob(item, localOnly).finally(() => {
			this.jobs.delete(key);
			// Recheck the durable slot immediately. A late physical response keeps its own fallback alarm.
			if (!localOnly && waitingForSummary(this.activeHold)) this.clearHoldAlarm();
			this.requestPump();
		});
		this.jobs.set(key, job);
	}

	private async runJob(item: ContinuousChatClaim, localOnly: boolean): Promise<void> {
		try {
			const recoveryKey = this.port.recoveryKey?.();
			await this.settle(item, await this.compact(item, localOnly), recoveryKey);
		} catch (error) {
			// After a lost lease the store refuses every write: the claim is left for recovery.
			if (this.leaseLost) return;
			await this.recordOrRetain(
				item,
				this.abort.signal.aborted
					? { kind: "release" }
					: { kind: "fail", reason: safeErrorMessage(error, "Continuous-chat compaction failed.") },
			);
		}
	}

	/** Records how a claim ended; a record that cannot be written is retained, so the claim never leaks its slot. */
	private async recordOrRetain(item: ContinuousChatClaim, abandonment: ContinuousChatWorkAbandonment): Promise<void> {
		try {
			await this.recordAbandonment(item, abandonment);
		} catch (error) {
			harnessLog.warn("memory", "chat work could not be recorded", {
				level: item.level,
				ordinal: item.ordinal,
				retained: !this.workReleases.closed,
			});
			const key = continuousChatWorkItemKey(item);
			if (this.workReleases.closed) {
				this.warn(
					`Continuous-chat work ${continuousChatNodeLabel(item)} could not be recorded: ${safeErrorMessage(error)}; the next owner's startup recovery requeues it.`,
				);
				return;
			}
			this.workReleases.retain(key, { item, abandonment }, error);
			this.warn(
				`Continuous-chat work ${continuousChatNodeLabel(item)} could not be recorded; retrying: ${safeErrorMessage(error)}`,
			);
		}
	}

	private async recordAbandonment(
		item: ContinuousChatClaim,
		abandonment: ContinuousChatWorkAbandonment,
	): Promise<void> {
		const settlement =
			abandonment.kind === "release"
				? await this.store.releaseWork(item)
				: await this.store.failWork(item, abandonment.reason, abandonment.recoveryOnly, abandonment.recoveryKey);
		if (settlement === "published") {
			this.emit({ type: "node", level: item.level, ordinal: item.ordinal });
		} else if (settlement !== "superseded" && abandonment.kind === "fail") {
			this.warn(`Continuous-chat compaction ${continuousChatNodeLabel(item)} failed: ${abandonment.reason}`);
			this.emit({ type: "failed", item, reason: abandonment.reason });
		}
	}

	private async compact(item: ContinuousChatClaim, localOnly: boolean): Promise<ContinuousChatCompactionOutcome> {
		const admission = this.summaries.admission(item, () => localOnly || this.foregroundHeld());
		const projectionRevision = await this.store.projectionRevision();
		if (this.abort.signal.aborted || projectionRevision !== item.projectionRevision)
			return { status: "cancelled", replies: 0 };
		const target = await readContinuousChatTarget(
			item,
			(coordinate) => this.store.readNode(coordinate),
			(id) => this.store.readMessageById(id),
		);
		const coordinator = new ContinuousChatCompactionCoordinator(this.port, {
			readNode: (coordinate) => this.store.readNode(coordinate),
			appendNode: (node) => this.store.appendNode(node, projectionRevision, item),
		});
		return coordinator.run({
			target,
			admission,
			prefix: async () => {
				if (!admission.available()) return undefined;
				const causal = await this.store.readCausalPrefix(continuousChatNodeContextEnd(item));
				if (projectionRevision !== (await this.store.projectionRevision()) || !admission.available())
					return undefined;
				const head = this.prefixHead();
				return { systemPrompt: head.systemPrompt, tools: head.tools, view: causal.text, viewCache: causal.cache };
			},
			signal: this.abort.signal,
			closing: this.closing,
		});
	}

	private async settle(
		item: ContinuousChatClaim,
		outcome: ContinuousChatCompactionOutcome,
		recoveryKey?: string,
	): Promise<void> {
		// After a lost lease the store refuses every write: the outcome is dropped and the claim left for recovery.
		if (this.leaseLost) return;
		switch (outcome.status) {
			case "published":
				harnessLog.log(outcome.replies > 0 ? "info" : "debug", "memory", "a chat node was published", {
					level: item.level,
					ordinal: item.ordinal,
					replies: outcome.replies,
					existing: outcome.existing,
				});
				if (outcome.existing) {
					// The node was already in the tree, so the sink never completed this item.
					await this.store.completeWork(item);
				} else {
					this.emit({ type: "node", level: item.level, ordinal: item.ordinal });
				}
				return;
			case "failed":
				harnessLog.debug("memory", "a chat node compaction failed", {
					level: item.level,
					ordinal: item.ordinal,
					failure: outcome.reason,
					replies: outcome.replies,
				});
				await this.recordOrRetain(item, {
					kind: "fail",
					reason: outcome.message,
					recoveryOnly: outcome.reason === "empty-reply",
					recoveryKey,
				});
				return;
			case "cancelled":
				await this.recordOrRetain(item, { kind: "release" });
				return;
		}
	}
}
