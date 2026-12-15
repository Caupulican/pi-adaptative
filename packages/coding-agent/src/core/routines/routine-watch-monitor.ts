/**
 * Arms a session's watches and reports what they observe to the store that holds them: the routine store's session watches
 * (`routineStoreWatches`) or the session's own watch ledger (`core/watches/`), each behind {@link WatchObservationStore}.
 * A watch costs no model call while it waits: a path (a file, a folder or a glob pattern) and a managed process are
 * followed by operating-system events, and a process id, port, command or page by a timer on the armer's cadence that
 * re-arms only after its check finished. Every observation goes through the store's edge rule (`observeWatch`), which
 * records a firing in the same write as the cursor it advances; this monitor decides nothing. Nothing is evaluated while
 * the session is closed.
 *
 * An edge the store cannot take yet is kept as the routine's latest observation and offered again on the next store
 * change, so a file that does not change twice still fires once. Behind an earlier firing not yet delivered it simply
 * waits; when the journal has no room for it, each refused offer counts as a failing check (so the armer is told, as for a
 * check that cannot run), and a watch with no timer of its own offers it again every {@link WATCH_HELD_RETRY_MS}, since a
 * full journal may see no store change that would offer it.
 */

import { type FSWatcher, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import { watchPath } from "../../utils/fs-watch.ts";
import { processMatrixDir } from "../process-matrix/store.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import type { TimerPort } from "../util/timer-port.ts";
import { type RoutineDefinitionView, type RoutineWatchSchedule, routineEnded } from "./routine-contract.ts";
import type { RoutineHolder } from "./routine-holder.ts";
import type { RoutineStorePort } from "./routine-store-port.ts";
import type { RoutineWatchObservationInput, RoutineWatchOutcome } from "./routine-watch-edge.ts";
import { isWatchGlob, splitWatchPattern, type WatchCondition, watchCadenceMs } from "./watch-contract.ts";
import type { WatchSample, WatchSampler } from "./watch-evaluators.ts";
import { WatchFailingDelivery } from "./watch-failing-delivery.ts";
import { routineWorkerAuthority, type WorkerWatchAuthority } from "./worker-watch-scope.ts";

/** Wait after the last file-system event before a file or process is observed, so a burst of writes is one observation. */
const WATCH_DEBOUNCE_MS = 300;

/** One watch a monitor samples, as its store lists it: its id (a routine's or a session watch's), incarnation and condition. */
export interface ObservedWatch {
	readonly routineId: string;
	readonly incarnationId: string;
	readonly condition: WatchCondition;
	/** The worker a worker's watch is observed under besides the session (`worker-watch-scope.ts`), fixed with its incarnation. */
	readonly worker: WorkerWatchAuthority | undefined;
}

/**
 * The store a monitor reads its watches from and reports its observations to: the watches to sample now (enabled and not
 * ended), a change signal, and the edge rule that records an observation (`routine-watch-edge.ts`).
 */
export interface WatchObservationStore {
	subscribe(listener: () => void): () => void;
	observedWatches(nowMs: number): readonly ObservedWatch[];
	observeWatch(input: RoutineWatchObservationInput): RoutineWatchOutcome;
}

/**
 * The routine store's watches a session's runtime holds (`routine-holder.ts`), as a monitor samples them: enabled, unended
 * watch routines that wake a session. A bot or team routine is never sampled here.
 */
export function routineStoreWatches(
	store: Pick<RoutineStorePort, "subscribe" | "listRoutines" | "observeWatch">,
	holder: RoutineHolder,
): WatchObservationStore {
	return {
		subscribe: (listener) => store.subscribe(listener),
		observedWatches: (nowMs) =>
			store
				.listRoutines(holder)
				.filter(
					(routine): routine is RoutineDefinitionView & { schedule: RoutineWatchSchedule } =>
						watchesOf(routine) &&
						routine.target.kind === "session" &&
						routine.enabled &&
						routineEnded(routine, nowMs) === undefined,
				)
				.map((routine) => ({
					routineId: routine.routineId,
					incarnationId: routine.incarnationId,
					condition: routine.schedule.condition,
					worker: routineWorkerAuthority(routine),
				})),
		observeWatch: (input) => store.observeWatch(input),
	};
}

export interface RoutineWatchMonitorDeps {
	readonly watches: WatchObservationStore;
	readonly sampler: Pick<WatchSampler, "sample">;
	/** The session whose watches this monitor samples; every observation is reported for it. */
	readonly sessionId: string;
	/** Accepts a failure notice for its armer; retries carry the same notice until this returns or resolves. */
	onFailing?(failing: WatchFailing, signal: AbortSignal): void | Promise<void>;
	readonly timers: TimerPort;
	/** The directory process-matrix entries live in (a managed process's terminal state is a file change there). */
	readonly agentDir: () => string;
	isDisposed(): boolean;
	warn(message: string): void;
}

/** Consecutive checks of a watch the session refused before its armer is told: one refused tick is not a failing watch. */
const WATCH_FAILING_AFTER = 5;

/** How long an event-driven watch's firing that found the journal full waits before it is offered to the store again. */
const WATCH_HELD_RETRY_MS = 60_000;

/** Why a watch is failing: its checks are refused or cannot run, or its firing finds no room in the routine journal. */
export type WatchFailingCause = "check-failed" | "journal-full";

/** The reason a firing the journal has no room for is held, in the words the armer is told. */
const JOURNAL_FULL_REASON =
	"the routine journal has no room for another firing until earlier runs settle or their results are delivered";

/**
 * A watch whose last `failures` attempts failed for one `cause`: checks the session refused or could not run, or a firing
 * the journal had no room for; with the reason in plain words (redacted and bounded).
 */
export interface WatchFailing {
	readonly routineId: string;
	readonly incarnationId: string;
	readonly cause: WatchFailingCause;
	readonly failures: number;
	readonly reason: string;
}

interface ArmedWatch {
	readonly routineId: string;
	readonly incarnationId: string;
	readonly key: string;
	readonly condition: WatchCondition;
	/** The worker a worker's watch is observed under besides the session (`worker-watch-scope.ts`), fixed with its incarnation. */
	readonly worker: WorkerWatchAuthority | undefined;
	readonly abort: AbortController;
	timer: unknown;
	/** The directory watchers that report this watch's file-system events, by {@link followKey}. */
	readonly watchers: Map<string, FSWatcher>;
	/** The latest observation the store could not take yet. */
	pending: WatchSample | undefined;
	/** An observation is running; a trigger meanwhile asks for one more after it. */
	running: boolean;
	again: boolean;
	/** Attempts in a row that failed for `failureCause`, and whether the armer was told about this streak. */
	failures: number;
	failureCause: WatchFailingCause | undefined;
	failingReported: boolean;
	failingDelivery: WatchFailingDelivery<WatchFailing> | undefined;
}

/** Why a condition is not being followed, as a class for the log; never the condition itself. */
type SkipClass = "watcher-failed";

/** One directory whose events report a path or a managed process; `name` limits them to one entry of it. */
interface FollowTarget {
	readonly directory: string;
	readonly recursive: boolean;
	readonly name?: string;
}

function followKey(target: FollowTarget): string {
	return `${target.directory}|${target.recursive}|${target.name ?? ""}`;
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** The directories to watch for a path that is not a file: a pattern's fixed base (the nearest one that exists), recursive when it reaches deeper than one level. */
function patternTarget(pattern: string): FollowTarget {
	const { base, deeper } = splitWatchPattern(pattern);
	let directory = base;
	while (!isDirectory(directory) && dirname(directory) !== directory) directory = dirname(directory);
	return { directory, recursive: deeper };
}

/**
 * Where the events of a condition come from: a file or folder through its own folder (a rename-over save or a
 * not-yet-existing path still reports) and, for a folder watched for changes, the folder itself; a pattern through
 * its base; a managed process through the process matrix. Evaluated again after each observation, since a pattern's
 * base or a watched folder may appear later.
 */
function followTargets(condition: WatchCondition, agentDir: string): FollowTarget[] {
	if (condition.type === "process")
		return [{ directory: processMatrixDir(agentDir), recursive: false, name: `${condition.processId}.json` }];
	if (condition.type !== "file") return [];
	if (isWatchGlob(condition.path)) return [patternTarget(condition.path)];
	const targets: FollowTarget[] = [
		{ directory: dirname(condition.path), recursive: false, name: basename(condition.path) },
	];
	if (condition.on === "changed" && isDirectory(condition.path))
		targets.push({ directory: condition.path, recursive: false });
	return targets;
}

function watchesOf(
	routine: RoutineDefinitionView,
): routine is RoutineDefinitionView & { schedule: RoutineWatchSchedule } {
	return routine.schedule.kind === "event" && routine.schedule.source === "watch";
}

/** Join every pending stop or observation. Keep synchronous release failures ahead of asynchronous ones. */
export function finishRoutineShutdown(
	done: PromiseWithResolvers<void>,
	pending: readonly Promise<void>[],
	message: string,
	failures: unknown[] = [],
): void {
	void Promise.allSettled(pending).then((settled) => {
		for (const entry of settled) if (entry.status === "rejected") failures.push(entry.reason);
		if (failures.length) done.reject(new AggregateError(failures, message));
		else done.resolve();
	});
}

export class RoutineWatchMonitor {
	private readonly deps: RoutineWatchMonitorDeps;
	private readonly armed = new Map<string, ArmedWatch>();
	/** Watchers retained after arming fails to close, so shutdown still owns their final cleanup attempt. */
	private readonly retiredWatchers = new Set<ArmedWatch>();
	/** Keys whose arming failed; they are tried again only when the routine's condition or incarnation changes. */
	private readonly skipped = new Map<string, string>();
	/** The reason last warned for each routine's failing submission; a reason warns again only after a success or a change. */
	private readonly faults = new Map<string, string>();
	/** Every sampling pass is retained until its sampler continuation settles, including a watch removed after arm fails. */
	private readonly observations = new Map<ArmedWatch, Set<Promise<void>>>();
	private unsubscribe: (() => void) | undefined;
	private disposed = false;
	private disposeCompletion: Promise<void> | undefined;

	constructor(deps: RoutineWatchMonitorDeps) {
		this.deps = deps;
	}

	start(): void {
		if (this.disposed || this.unsubscribe) return;
		this.unsubscribe = this.deps.watches.subscribe(() => this.onStoreChange());
		this.sync();
	}

	dispose(): Promise<void> {
		if (this.disposeCompletion) return this.disposeCompletion;
		this.disposed = true;
		const done = Promise.withResolvers<void>();
		this.disposeCompletion = done.promise;
		const failures: unknown[] = [];
		try {
			this.unsubscribe?.();
		} catch (error) {
			failures.push(error);
		}
		this.unsubscribe = undefined;
		for (const watch of new Set([...this.armed.values(), ...this.retiredWatchers, ...this.observations.keys()]))
			failures.push(...this.release(watch));
		this.armed.clear();
		const observations = [...this.observations.values()].flatMap((active) => [...active]);
		const message = "Routine watch disposal or observation failed during shutdown";
		finishRoutineShutdown(done, observations, message, failures);
		return this.disposeCompletion;
	}

	private get active(): boolean {
		return !this.disposed && !this.deps.isDisposed();
	}

	private onStoreChange(): void {
		if (!this.active) return;
		try {
			this.sync();
			for (const watch of this.armed.values()) if (watch.pending) void this.submit(watch, watch.pending);
		} catch (error) {
			this.warn(error);
		}
	}

	/** Arms what the store's enabled, unended watches ask for and disarms what no longer applies. */
	private sync(): void {
		const wanted = new Map<string, ObservedWatch>();
		for (const watch of this.deps.watches.observedWatches(this.deps.timers.now())) wanted.set(watch.routineId, watch);
		for (const watch of [...this.armed.values()]) {
			const routine = wanted.get(watch.routineId);
			if (!routine || watchKey(routine) !== watch.key) {
				this.disarm(watch);
				this.armed.delete(watch.routineId);
			}
		}
		for (const [routineId, key] of [...this.skipped])
			if (wanted.get(routineId) === undefined || watchKey(wanted.get(routineId)!) !== key)
				this.skipped.delete(routineId);
		for (const [routineId, routine] of wanted)
			if (!this.armed.has(routineId) && this.skipped.get(routineId) !== watchKey(routine)) this.arm(routine);
	}

	private arm(routine: ObservedWatch): void {
		const { condition } = routine;
		const key = watchKey(routine);
		const watch: ArmedWatch = {
			routineId: routine.routineId,
			incarnationId: routine.incarnationId,
			key,
			condition,
			worker: routine.worker,
			abort: new AbortController(),
			timer: undefined,
			watchers: new Map(),
			pending: undefined,
			running: false,
			again: false,
			failures: 0,
			failureCause: undefined,
			failingReported: false,
			failingDelivery: undefined,
		};
		this.armed.set(routine.routineId, watch);
		const cadence = watchCadenceMs(condition);
		try {
			if (cadence === undefined) this.follow(watch);
		} catch (error) {
			// Without its file-system events the watch still takes its first observation, which sets the baseline or fires
			// for what changed while the session was closed.
			this.armed.delete(routine.routineId);
			const closeFailures = this.closeWatchers(watch);
			if (closeFailures.length > 0)
				this.warn(new AggregateError(closeFailures, "Routine watch could not close partially armed watchers"));
			this.skip(routine.routineId, key, condition, "watcher-failed", error);
			void this.observe(watch);
			return;
		}
		harnessLog.debug("routines", "a watch was armed", () => ({
			routineId: routine.routineId,
			condition: condition.type,
			timer: cadence !== undefined,
		}));
		// The first observation sets the baseline (or fires, when the store's cursor says the state changed while closed).
		void this.observe(watch);
	}

	/** Brings the directory watchers of an event-driven condition in line with where its events come from now. */
	private follow(watch: ArmedWatch): void {
		const wanted = new Map(
			followTargets(watch.condition, this.deps.agentDir()).map((target) => [followKey(target), target] as const),
		);
		for (const [key, watcher] of [...watch.watchers])
			if (!wanted.has(key)) {
				watcher.close();
				watch.watchers.delete(key);
			}
		for (const [key, target] of wanted) {
			if (watch.watchers.has(key)) continue;
			const watcher = watchPath(
				target.directory,
				{ persistent: false, recursive: target.recursive },
				(_event, filename) => {
					if (target.name === undefined || filename === null || filename.toString() === target.name)
						this.debounce(watch);
				},
			);
			watcher.on("error", (error) => {
				this.disarm(watch);
				if (this.armed.get(watch.routineId) === watch) {
					this.armed.delete(watch.routineId);
					if (this.active) this.skip(watch.routineId, watch.key, watch.condition, "watcher-failed", error);
				}
			});
			watch.watchers.set(key, watcher);
		}
	}

	private debounce(watch: ArmedWatch): void {
		if (!this.active || watch.abort.signal.aborted || this.armed.get(watch.routineId) !== watch) return;
		if (watch.timer !== undefined) this.deps.timers.clearTimeout(watch.timer);
		watch.timer = this.deps.timers.setTimeout(() => {
			watch.timer = undefined;
			void this.observe(watch);
		}, WATCH_DEBOUNCE_MS);
	}

	private skip(routineId: string, key: string, condition: WatchCondition, reason: SkipClass, error: unknown): void {
		this.skipped.set(routineId, key);
		harnessLog.debug("routines", "a watch was skipped", { routineId, condition: condition.type, reason });
		this.warn(error);
	}

	/** One observation, then the next on the cadence of a timer-based condition (never overlapping the last). */
	private observe(watch: ArmedWatch): Promise<void> {
		if (watch.running) {
			watch.again = true;
			return Promise.resolve();
		}
		watch.running = true;
		const observation = this.observeRunning(watch);
		const active = this.observations.get(watch) ?? new Set<Promise<void>>();
		active.add(observation);
		this.observations.set(watch, active);
		void observation.then(
			() => this.forgetObservation(watch, active, observation),
			() => this.forgetObservation(watch, active, observation),
		);
		return observation;
	}

	private forgetObservation(watch: ArmedWatch, active: Set<Promise<void>>, observation: Promise<void>): void {
		active.delete(observation);
		if (active.size === 0 && this.observations.get(watch) === active) this.observations.delete(watch);
	}

	private async observeRunning(watch: ArmedWatch): Promise<void> {
		try {
			let sample: WatchSample | undefined;
			try {
				sample = await this.deps.sampler.sample(watch.condition, watch.abort.signal, watch.worker);
			} catch (error) {
				if (watch.abort.signal.aborted || !this.active) return;
				this.refuse(watch, error);
				this.noteFailure(watch, "check-failed", error instanceof Error ? error.message : String(error));
				return;
			}
			if (!this.active || watch.abort.signal.aborted) return;
			if (sample === undefined) {
				harnessLog.debug("routines", "a watch observation was skipped", {
					routineId: watch.routineId,
					condition: watch.condition.type,
					reason: "unknown",
				});
			} else {
				this.clearFailures(watch, "check-failed");
				await this.submit(watch, sample);
			}
		} finally {
			watch.running = false;
			if (this.active && !watch.abort.signal.aborted && this.armed.get(watch.routineId) === watch) {
				const cadence = watchCadenceMs(watch.condition);
				if (cadence === undefined) this.refollow(watch);
				if (watch.again) {
					watch.again = false;
					void this.observe(watch);
				} else if (cadence !== undefined) {
					watch.timer = this.deps.timers.setTimeout(() => {
						watch.timer = undefined;
						void this.observe(watch);
					}, cadence);
				}
			}
		}
	}

	/**
	 * Counts a check the session refused or could not run, or a firing the journal had no room for: a failure that stays
	 * until something is changed. A check with no observation (the target is down, a network error, a timeout) is not
	 * counted: waiting for a service to come up is what a watch is for, and the end time reports what such a watch last saw.
	 * A streak is one cause in a row; the other cause starts a new one. Its one report tells the armer once
	 * {@link WATCH_FAILING_AFTER} in a row failed.
	 */
	private noteFailure(watch: ArmedWatch, cause: WatchFailingCause, reason: string): void {
		if (watch.failureCause !== cause) this.clearFailures(watch, watch.failureCause);
		watch.failureCause = cause;
		watch.failures += 1;
		if (watch.failures < WATCH_FAILING_AFTER || watch.failingReported) return;
		if (watch.failingDelivery) {
			watch.failingDelivery.retryIfUnscheduled();
			return;
		}
		const failing: WatchFailing = {
			routineId: watch.routineId,
			incarnationId: watch.incarnationId,
			cause,
			failures: watch.failures,
			reason: boundedRedactedDiagnosticText(reason) ?? "operation unavailable",
		};
		const delivery = new WatchFailingDelivery(
			failing,
			this.deps.timers,
			(notice, signal) => this.deps.onFailing?.(notice, signal),
			() => {
				if (watch.failingDelivery === delivery) watch.failingReported = true;
			},
			(error) =>
				this.warn(
					new Error(
						`Watch ${watch.routineId} failure notice remains pending: ${error instanceof Error ? error.message : String(error)}`,
					),
				),
		);
		watch.failingDelivery = delivery;
		delivery.start();
	}

	/**
	 * An attempt that worked ends the streak of its own cause only: a check that ran ends a check-failed streak, a firing
	 * the journal took (or held behind an undelivered one) ends a journal-full streak. A later failure starts counting
	 * again and is reported again.
	 */
	private clearFailures(watch: ArmedWatch, cause: WatchFailingCause | undefined): void {
		if (watch.failureCause !== cause) return;
		watch.failures = 0;
		watch.failureCause = undefined;
		watch.failingReported = false;
		watch.failingDelivery?.cancel();
		watch.failingDelivery = undefined;
	}

	/**
	 * The session does not admit this check now (a command its rules refuse): nothing is observed, nothing fires, and the
	 * reason is recorded once in plain words. The watch stays armed and tries again on its next tick, since a grant the
	 * owner gives later lifts the refusal; a success starts the reporting again.
	 */
	private refuse(watch: ArmedWatch, error: unknown): void {
		harnessLog.debug("routines", "a watch observation was refused", {
			routineId: watch.routineId,
			condition: watch.condition.type,
		});
		this.reportOnce(watch.routineId, error);
	}

	/** One plain-words warning per distinct reason: a watch that keeps failing the same way says so once. */
	private reportOnce(routineId: string, error: unknown): void {
		const reason = error instanceof Error ? error.message : String(error);
		if (this.faults.get(routineId) === reason) return;
		this.faults.set(routineId, reason);
		this.warn(error);
	}

	/** A pattern's base or a watched folder may appear after the watch is armed: its watchers move with it. */
	private refollow(watch: ArmedWatch): void {
		try {
			this.follow(watch);
		} catch (error) {
			this.disarm(watch);
			this.armed.delete(watch.routineId);
			this.skip(watch.routineId, watch.key, watch.condition, "watcher-failed", error);
		}
	}

	private async submit(watch: ArmedWatch, sample: WatchSample): Promise<void> {
		if (!this.active || watch.abort.signal.aborted) return;
		try {
			const outcome = this.deps.watches.observeWatch({
				routineId: watch.routineId,
				incarnationId: watch.incarnationId,
				parentSessionId: this.deps.sessionId,
				nowMs: this.deps.timers.now(),
				observation: sample.observation,
				event: sample.event,
			});
			watch.pending = outcome === "held-busy" || outcome === "held-full" ? sample : undefined;
			if (outcome === "held-full") this.holdForRoom(watch);
			else this.clearFailures(watch, "journal-full");
			if (outcome === "fired")
				harnessLog.info("routines", "a watch condition became true", {
					routineId: watch.routineId,
					condition: watch.condition.type,
					change: sample.event.change,
				});
			else if (outcome === "recorded")
				harnessLog.debug("routines", "a watch recorded its baseline or re-armed", {
					routineId: watch.routineId,
					condition: watch.condition.type,
				});
			else if (outcome === "held-busy")
				harnessLog.debug("routines", "a watch firing waits behind an undelivered one", {
					routineId: watch.routineId,
				});
			this.faults.delete(watch.routineId);
		} catch (error) {
			// The write did not happen (another process holds the store lock, or the store is unreadable): the observation is
			// kept and offered again on the next store change, since an event-driven condition may never report again. The
			// journal gave no answer, so no streak ends or grows.
			watch.pending = sample;
			if ((error as NodeJS.ErrnoException | undefined)?.code === "ELOCKED") return;
			this.reportOnce(watch.routineId, error);
		}
	}

	/**
	 * A firing the journal has no room for: counted as a failing attempt, and offered again after
	 * {@link WATCH_HELD_RETRY_MS} when the watch has no timer of its own, since a file event or a store change may never
	 * come. A timer-based watch's next check offers it (with what it then sees) on its own cadence, and a pending file-event
	 * debounce is kept: it samples the newer change, and that sample is offered instead.
	 */
	private holdForRoom(watch: ArmedWatch): void {
		this.noteFailure(watch, "journal-full", JOURNAL_FULL_REASON);
		harnessLog.info("routines", "a watch firing is held: the routine journal has no room", {
			routineId: watch.routineId,
			condition: watch.condition.type,
			attempts: watch.failures,
		});
		if (watchCadenceMs(watch.condition) !== undefined || this.armed.get(watch.routineId) !== watch) return;
		if (watch.timer !== undefined) return;
		watch.timer = this.deps.timers.setTimeout(() => {
			watch.timer = undefined;
			if (!this.active || watch.abort.signal.aborted || this.armed.get(watch.routineId) !== watch) return;
			if (watch.pending) void this.submit(watch, watch.pending);
		}, WATCH_HELD_RETRY_MS);
	}

	private disarm(watch: ArmedWatch): void {
		const failures = this.release(watch);
		if (failures.length > 0)
			this.warn(new AggregateError(failures, "Routine watch could not close its directory watchers"));
	}

	/** Abort sampling, clear cadence, and close every owned handle; callers decide how to report captured failures. */
	private release(watch: ArmedWatch): unknown[] {
		const failures: unknown[] = [];
		watch.failingDelivery?.cancel();
		watch.failingDelivery = undefined;
		try {
			watch.abort.abort();
		} catch (error) {
			failures.push(error);
		}
		if (watch.timer !== undefined) {
			try {
				this.deps.timers.clearTimeout(watch.timer);
			} catch (error) {
				failures.push(error);
			}
			watch.timer = undefined;
		}
		failures.push(...this.closeWatchers(watch));
		return failures;
	}

	private closeWatchers(watch: ArmedWatch): unknown[] {
		const failures: unknown[] = [];
		for (const [key, watcher] of watch.watchers) {
			try {
				watcher.close();
				watch.watchers.delete(key);
			} catch (error) {
				failures.push(error);
			}
		}
		if (watch.watchers.size > 0) this.retiredWatchers.add(watch);
		else this.retiredWatchers.delete(watch);
		return failures;
	}

	private warn(error: unknown): void {
		try {
			this.deps.warn(
				`Routine watch: ${boundedRedactedDiagnosticText(error instanceof Error ? error.message : String(error)) ?? "operation unavailable"}`,
			);
		} catch {
			/* Diagnostics retain no authority. */
		}
	}
}

/** Identity of what a watch observes: its incarnation and condition. A prompt-only edit keeps it. */
function watchKey(watch: ObservedWatch): string {
	return `${watch.incarnationId}:${JSON.stringify(watch.condition)}`;
}
