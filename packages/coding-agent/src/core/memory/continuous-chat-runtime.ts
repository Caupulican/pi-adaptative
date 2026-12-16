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
	type ContinuousChatCompactionTarget,
	type ContinuousChatDispatchHold,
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
import { continuousChatNodeEnd, continuousChatNodeLabel } from "./continuous-chat-tree.ts";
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
	/** Rendered `<chat>` of messages [0, totalMessages). It excludes the arriving user message. */
	readonly view: string;
	readonly viewCache: ContinuousChatViewCache;
	/** `view` collapsed to the causal view's budget: the view a worker is born with. */
	readonly birthView: string;
	readonly birthViewCache: ContinuousChatViewCache;
	/** Idempotent no-op release hook retained on the boundary handle. */
	release(): void;
}

/**
 * How long the foreground must stay quiet after its turn ends before summaries resume: a follow-up turn started within
 * it keeps them waiting, so the burst of a conversation's turns is one pause.
 */
export const CONTINUOUS_CHAT_FOREGROUND_QUIET_MS = 2_000;

/** Leave a second of the session's five-second memory shutdown budget for cancellation and lease release. */
export const CONTINUOUS_CHAT_CLOSE_GRACE_MS = 4_000;

/** The earliest a hold's wake fires, so a hold that still reports itself at its own wake cannot spin dispatch. */
const CONTINUOUS_CHAT_HOLD_MIN_WAKE_MS = 1_000;

function waitingForSummary(hold: ContinuousChatDispatchHold | undefined): boolean {
	return hold?.reasons.length === 1 && hold.reasons[0] === "in-flight";
}

/**
 * The foreground turn phase as the runtime sees it, the pair the knowledge collector takes too. A turn pins its view
 * when it starts and excludes its own messages, so a summary of them cannot reach that turn; claiming one while it runs
 * only contends with it.
 */
export interface ContinuousChatForegroundPort {
	/** A turn is being prepared, running or stopping. */
	isForegroundBusy(): boolean;
	/** Calls the listener whenever the phase changes. Returns the unsubscribe. */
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
	/** Names this session in the project lease, so a refused session can see which session holds the chat. */
	label?: string;
	/** Retained work-claim releases' backoff; absent means `SYSTEM_TIMER_PORT`. */
	timers?: TimerPort;
	/**
	 * Aborts when the owning session closes, before `stop()`; the port admits no compaction request after it. From then
	 * on nothing new is claimed, and a port error of a compaction already running is its cancellation: the claim is
	 * released for the next owner, never recorded as a failure. A request already admitted still completes and publishes,
	 * and appends stay open until `stop()`, so queued records still finish.
	 */
	closing?: AbortSignal;
}

interface CausalTarget {
	target: ContinuousChatCompactionTarget;
	/** Exclusive end of the messages the causal view may show. */
	end: number;
}

export class ContinuousChatRuntime {
	readonly store: ContinuousChatStore;
	private readonly port: ContinuousChatCompactionPort;
	private readonly prefixHead: () => ContinuousChatCompactionPrefixHead;
	private readonly warn: ContinuousChatRuntimeOptions["warn"];
	private readonly timers: TimerPort;
	/** Set by `followForeground`. Absent: no turn is known, and dispatch is never held for one. */
	private foreground: ContinuousChatForegroundPort | undefined;
	private unfollowForeground: (() => void) | undefined;
	/** The quiet window after a turn ends; a claim waits while it is pending. */
	private quietTimer: unknown;
	/** The pause is logged once per hold, not once per pump. */
	private foregroundPauseLogged = false;
	/** The port's hold (daily limit, provider limit) is told once per hold, not once per pump. */
	private holdNoticed: string | undefined;
	private activeHold: ContinuousChatDispatchHold | undefined;
	/** Wakes dispatch when the port's hold may have lifted; armed while a pass ends on that hold. */
	private holdAlarm: WallAlarm | undefined;
	/** Resolves once, when this runtime stops accepting work: at `stop()`, or when its lease is lost. Never rejects. */
	readonly stopped: Promise<void>;
	private resolveStopped: () => void = () => undefined;
	private readonly listeners = new Set<(event: ContinuousChatRuntimeEvent) => void>();
	private readonly jobs = new Map<string, Promise<void>>();
	private readonly abort = new AbortController();
	private readonly closing: AbortSignal | undefined;
	private serialTail: Promise<void> = Promise.resolve();
	private nextBoundaryId = 0;
	private started = false;
	/** A fresh, empty session can open the project's queue without taking on its model spend. */
	private summariesRequested = false;
	private stopping = false;
	/** Restart holds stop new claims without cutting already paid requests. */
	private dispatchHolds = 0;
	/** Set once the store reports its lease lost. Nothing is written after it; claimed work is left for recovery. */
	private leaseLost = false;
	private pumping = false;
	private pumpRequested = false;
	private pumpTask: Promise<void> = Promise.resolve();
	/**
	 * Claims whose release or failure record could not be written. The queue still counts each one as running, so a
	 * leaked claim would hold a compaction slot for good: each is retried on a backoff and on every dispatch pass, and
	 * a success wakes background dispatch.
	 */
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
				// After a lost lease the store refuses every write: the next owner's startup recovery requeues the claim.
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
		// A recorded claim frees its slot for background dispatch.
		this.workReleases.subscribe(() => this.requestPump());
	}

	/**
	 * Takes the project's runtime lease, then runs startup recovery, which may requeue work a dead owner left claimed.
	 * Only one session per project may run the chat: a live or unprovable owner rejects this call once with
	 * `ContinuousChatLeaseHeldError`, and nothing is retried. Dispatch begins at `start()`. A lease lost later stops the
	 * runtime (see `handleLeaseLost`); `stop()` releases the lease.
	 */
	static async open(options: ContinuousChatRuntimeOptions, signal?: AbortSignal): Promise<ContinuousChatRuntime> {
		signal?.throwIfAborted();
		const runtime = new ContinuousChatRuntime(options);
		await options.store.acquireRuntimeLease(
			{
				label: options.label,
				onLost: () => runtime.handleLeaseLost(),
				onProjectionInvalidated: () => runtime.requestSummaries(),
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

	/** The only path that logs a message. */
	async append(input: ContinuousChatAppendInput): Promise<ContinuousChatAppendResult> {
		const [result] = await this.appendMany([input]);
		if (result === undefined) throw new TypeError("Continuous-chat append produced no result.");
		return result;
	}

	/** Logs up to CONTINUOUS_CHAT_MAX_BULK_INPUTS messages in one locked publication. A batch whose every unit is already logged is answered at once. */
	async appendMany(
		inputs: readonly ContinuousChatAppendInput[],
		origin: "conversation" | "history" = "conversation",
	): Promise<ContinuousChatAppendResult[]> {
		if (inputs.length === 0) return [];
		const answered = await this.answerIfLogged(inputs);
		if (answered && this.summariesRequested) return answered;
		const results = answered ?? (await this.serial(() => this.tryAppend(inputs)));
		// A resumed conversation can have interrupted summaries. Checking an older session only needs work if it grew the log.
		if (origin === "conversation" || results.some((result) => !result.deduplicated)) this.requestSummaries();
		return results;
	}

	/** Every unit of every input is already logged: the read-only answer. Undefined when any unit is new. */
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

	/**
	 * Pins the available persisted view in append order. Summary readiness is not root-turn readiness: the view
	 * represents unbuilt nodes with pending references, and zoom can read their original messages immediately.
	 * A new turn releases failed background work for retry but never joins those model calls.
	 */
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
			this.requestSummaries();
			return this.boundaryFor(snapshot);
		});
	}

	/**
	 * Makes failed work retry-eligible and dispatches it, as an arrival with no turn: used when a refused summary model
	 * becomes usable again. A stopped runtime has nothing to retry; a lost lease was already reported.
	 */
	async retryFailedWork(): Promise<void> {
		if (this.stopping) return;
		try {
			await this.store.noteArrival(this.port.recoveryKey?.(), true);
		} catch (error) {
			if (this.leaseLost) return;
			throw error;
		}
		this.requestSummaries();
	}

	subscribe(listener: (event: ContinuousChatRuntimeEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	navigationSource(): ContinuousChatNavigationSource {
		return this.store;
	}

	start(): void {
		if (this.started || this.stopping) return;
		this.started = true;
		this.requestPump();
	}

	/**
	 * Holds new claims while the foreground has a turn and for `CONTINUOUS_CHAT_FOREGROUND_QUIET_MS` after it ends.
	 * Pending work keeps its place and the next pump after the window takes it; a compaction already running is never
	 * cancelled, and `stop` never waits on the window. Called once by the owner of the turns, before `start`.
	 */
	followForeground(foreground: ContinuousChatForegroundPort): void {
		if (this.foreground !== undefined) throw new Error("Continuous-chat runtime already follows a foreground.");
		if (this.stopping) return;
		this.foreground = foreground;
		this.unfollowForeground = foreground.subscribeForegroundActivity(() => this.onForegroundActivity());
	}

	/** A phase change: a turn cancels the pending window; the end of the last one arms it. */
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

	/**
	 * The port's hold may have lifted without an arrival or a turn: the daily limit was raised, so dispatch is tried at once.
	 * Nothing happens unless a pass ended on a hold, so a setting change that does not concern the hold starts no work.
	 */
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

	/** A turn is in progress, or one ended less than the quiet window ago. */
	private foregroundHeld(): boolean {
		return this.foreground?.isForegroundBusy() === true || this.quietTimer !== undefined;
	}

	/** With admission closed, join any outstanding claim before taking the final set of jobs. */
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

	/**
	 * Close admission first. On session exit let already paid work settle before aborting it. A reload or lost
	 * lease still cancels immediately. Keep the lease while releasing claims and recording measured usage.
	 */
	async stop(): Promise<void> {
		this.stopAccepting();
		const drained = this.joinWork();
		if (this.closing?.aborted && !this.abort.signal.aborted && this.jobs.size > 0) {
			await runSettlesWithin(drained, CONTINUOUS_CHAT_CLOSE_GRACE_MS, this.timers);
		}
		this.abort.abort();
		await drained;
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

	/** A lease release that did not complete is retained by the store (its exit hook stays); say so once. */
	private reportLeaseRelease(outcome: ReleaseOutcome, when: string): void {
		if (outcome.kind === "retained") {
			this.warn(
				`Continuous-chat lease could not be released ${when} (${outcome.cause}); its removal is retried, and it is removed at process exit.`,
			);
		} else if (outcome.kind === "superseded") {
			this.warn(`Continuous-chat lease was not released ${when}: ${outcome.detail}.`);
		}
	}

	/**
	 * The store found its lease taken or removed. Dispatch stops and in-flight compactions are aborted. Their results
	 * and claims are not written, since the store refuses every write once the lease is lost.
	 */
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

	/** Stops accepting work. `stopped` resolves at the first call; later calls change nothing. */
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

	/** Runs one runtime-level step at a time, in arrival order. Waiting never happens inside a step. */
	private serial<T>(run: () => Promise<T>): Promise<T> {
		const result = this.serialTail.then(run);
		this.serialTail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private async tryAppend(inputs: readonly ContinuousChatAppendInput[]): Promise<ContinuousChatAppendResult[]> {
		this.assertRunning();
		// Ids are contiguous, so every id at or above the published count before this append is new.
		const firstNewId = await this.store.totalMessages();
		const results = await this.store.appendMany(inputs);
		for (const result of results) {
			for (const record of result.records) {
				if (record.id >= firstNewId) this.emit({ type: "message", id: record.id });
			}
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

	/** New claims may be dispatched: the runtime is not stopping, no restart holds it, and its owning session is not closing. */
	private dispatchOpen(): boolean {
		return !this.stopping && this.dispatchHolds === 0 && this.closing?.aborted !== true;
	}

	/** A logged or recovered conversation, a turn snapshot or a retry can activate model work for this runtime. */
	private requestSummaries(): void {
		this.summariesRequested = true;
		this.requestPump();
	}

	/** Starts a dispatch pass unless one is running. A pass that is running re-checks once more before it exits. */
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
			const localOnly = !this.summariesRequested || hold !== undefined;
			const item = localOnly ? await this.store.claimLocalWork() : await this.store.claimWork();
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
			this.startJob(item, localOnly);
			// Each claim ends a macrotask turn, whatever its awaits cost: a backlog whose store and model reads resolve in
			// microtasks would otherwise hold timers and other I/O for its whole length. The loop condition re-checks dispatch,
			// close and stop, so the yield is also their check point. A counter here would not fire: each pass claims one job,
			// since completions re-enter through `requestPump`.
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
		const projectionRevision = await this.store.projectionRevision();
		if (this.abort.signal.aborted || projectionRevision !== item.projectionRevision)
			return { status: "cancelled", replies: 0 };
		const { target, end } = await this.causalTarget(item);
		const coordinator = new ContinuousChatCompactionCoordinator(this.port, {
			readNode: (coordinate) => this.store.readNode(coordinate),
			appendNode: (node) => this.store.appendNode(node, projectionRevision, item),
		});
		return coordinator.run({
			target,
			prefix: async () => {
				if (localOnly || this.foregroundHeld()) return undefined;
				const causal = await this.store.readCausalPrefix(end);
				if (projectionRevision !== (await this.store.projectionRevision()) || this.foregroundHeld())
					return undefined;
				const head = this.prefixHead();
				return { systemPrompt: head.systemPrompt, tools: head.tools, view: causal.text, viewCache: causal.cache };
			},
			signal: this.abort.signal,
			closing: this.closing,
		});
	}

	private async causalTarget(item: ContinuousChatWorkItem): Promise<CausalTarget> {
		if (item.level === 0) {
			const record = await this.store.readMessageById(item.ordinal);
			if (record === undefined) throw new Error(`Continuous-chat message ${item.ordinal} is not logged.`);
			return { target: { kind: "leaf", record }, end: record.id };
		}
		const leftCoordinate = { level: item.level - 1, ordinal: item.ordinal * 2 };
		const rightCoordinate = { level: item.level - 1, ordinal: item.ordinal * 2 + 1 };
		const left = await this.store.readNode(leftCoordinate);
		const right = await this.store.readNode(rightCoordinate);
		if (left === undefined || right === undefined) {
			throw new Error(`Continuous-chat children of ${continuousChatNodeLabel(item)} are not built.`);
		}
		return { target: { kind: "merge", left, right }, end: continuousChatNodeEnd(rightCoordinate) };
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
