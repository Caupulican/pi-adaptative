import { addAbortListener } from "node:events";
import type { ExtensionRunner, SessionShutdownEvent } from "./extensions/index.ts";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import { interfaceText } from "./language/interface-text.ts";
import { monotonicNow } from "./util/timer-port.ts";

/** Retain cancellation custody between constructing the session and handing it back to the runtime. */
export function watchSessionActivation(session: { dispose(): void }, signal?: AbortSignal): Disposable | undefined {
	if (!signal) return;
	signal.throwIfAborted();
	return addAbortListener(signal, () => {
		try {
			session.dispose();
		} catch (error) {
			process.emitWarning(error instanceof Error ? error : "Cancelled session activation disposal failed");
		}
	});
}

export interface RuntimeShutdownProgress<Resource> {
	shutdownEventEmitted: boolean;
	stoppedResources: Set<Resource>;
	hostInvalidated: boolean;
	sessionDisposed: boolean;
}

/** Retry unfinished teardown steps while keeping each step's failure separate. */
export async function shutdownSessionRuntime<Resource extends { stop(): void | Promise<void> }>(
	target: {
		getExtensionRunner(): ExtensionRunner;
		session: { disposeAndWait(options: { drainClosingWarnings: false }): Promise<void> };
	},
	reason: SessionShutdownEvent["reason"],
	targetSessionFile: string | undefined,
	options: {
		resources: readonly Resource[];
		invalidateHost?: () => void;
		progress?: RuntimeShutdownProgress<Resource>;
	},
): Promise<unknown[]> {
	const errors: unknown[] = [];
	const progress = options.progress ?? {
		shutdownEventEmitted: false,
		stoppedResources: new Set<Resource>(),
		hostInvalidated: false,
		sessionDisposed: false,
	};
	if (!progress.shutdownEventEmitted) {
		try {
			await emitBoundedSessionShutdown(target.getExtensionRunner(), reason, targetSessionFile);
			progress.shutdownEventEmitted = true;
		} catch (error: unknown) {
			errors.push(error);
		}
	}
	const resources = options.resources.filter((resource) => !progress.stoppedResources.has(resource));
	const stopped = await Promise.allSettled(resources.map(stopSessionResourceBounded));
	for (const [index, result] of stopped.entries()) {
		if (result.status === "fulfilled") progress.stoppedResources.add(resources[index]!);
		else errors.push(result.reason);
	}
	if (options.invalidateHost && !progress.hostInvalidated) {
		try {
			options.invalidateHost();
			progress.hostInvalidated = true;
		} catch (error: unknown) {
			errors.push(error);
		}
	}
	if (!progress.sessionDisposed) {
		try {
			await target.session.disposeAndWait({ drainClosingWarnings: false });
			progress.sessionDisposed = true;
		} catch (error: unknown) {
			errors.push(error);
		}
	}
	return errors;
}

/** A signal timeout closes admission before HTTP teardown and leaves the in-flight runtime's cleanup owned. */
export async function waitForProcessRuntimeShutdown(
	pending: Promise<void>,
	remainingMs: number,
	closeAdmission: () => void,
): Promise<void> {
	if (await runSettlesWithin(pending, remainingMs)) return pending;
	void pending.catch((error: unknown) => {
		process.emitWarning(error instanceof Error ? error : "Late session runtime disposal failed");
	});
	closeAdmission();
	throw new Error("Session runtime disposal exceeded the signal shutdown budget");
}

export interface SessionShutdownTracker {
	readonly completion: Promise<void>;
	safely(action: () => void): void;
	track(action: () => Promise<unknown>): void;
	trackRequired(action: () => Promise<unknown>): void;
	finish(): Promise<void>;
}

/** Join every initiated shutdown before running the final lifecycle close, preserving failures from both boundaries. */
export async function joinShutdownOperations(
	shutdowns: readonly Promise<unknown>[],
	finalize: () => void | Promise<void>,
): Promise<void> {
	const settled = await Promise.allSettled(shutdowns);
	const failures = settled.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
	try {
		await finalize();
	} catch (error) {
		failures.push(error);
	}
	if (failures.length > 0) throw new AggregateError(failures, "Session shutdown failed");
}

/** Aggregates independent session cleanup while preserving failures from required release barriers. */
export function createSessionShutdownTracker(): SessionShutdownTracker {
	const shutdowns: Promise<unknown>[] = [];
	const requiredFailures: unknown[] = [];
	let resolveCompletion!: () => void;
	let rejectCompletion!: (reason: unknown) => void;
	const completion = new Promise<void>((resolve, reject) => {
		resolveCompletion = resolve;
		rejectCompletion = reject;
	});
	void completion.catch(() => undefined);

	const safely = (action: () => void): void => {
		try {
			action();
		} catch {
			// One synchronous cleanup failure cannot skip independent resources.
		}
	};
	const track = (action: () => Promise<unknown>): void => {
		try {
			shutdowns.push(action());
		} catch {
			// A synchronously throwing adapter cannot skip independent resources.
		}
	};
	const trackRequired = (action: () => Promise<unknown>): void => {
		try {
			shutdowns.push(
				action().catch((reason: unknown) => {
					requiredFailures.push(reason);
				}),
			);
		} catch (reason) {
			requiredFailures.push(reason);
		}
	};
	const finish = (): Promise<void> => {
		const finishing = Promise.allSettled(shutdowns).then(() => {
			if (requiredFailures.length === 1) throw requiredFailures[0];
			if (requiredFailures.length > 1) {
				throw new AggregateError(requiredFailures, "Required session resource release failed");
			}
		});
		void finishing.then(resolveCompletion, rejectCompletion);
		return completion;
	};

	return { completion, safely, track, trackRequired, finish };
}

/**
 * The shared grace for a quitting session's trailing producers before their consumers are released. The same few seconds the worker's
 * physical settlement grace uses (worker-attempt-executor.ts). Past it, the run's final message may not be persisted, and that is disclosed.
 */
export const CLOSING_RUN_SETTLE_MS = 5_000;

export interface ClosingSessionMemoryPorts {
	waitForAgentIdle(): Promise<void>;
	settleReflectionTurn(): Promise<void>;
	settleCompaction(): Promise<void>;
	/** Joins the owner goal judgments dispose aborted: a paid one records its usage row before usage delivery closes. */
	settleOwnerGoalIntent(): Promise<void>;
	/** Joins the routine intake pass dispose already stopped: a paid judgment records its usage row before usage delivery closes. */
	settleRoutineIntake(): Promise<void>;
	releaseAgentConsumer(): void;
	shutdownMemory(): Promise<void>;
	disposeSemanticUsage(): void;
	settleBackgroundLanes?(): Promise<void>;
	disposeAnalytics?(): Promise<void>;
	holdWarning(message: string): void;
	/** Work that outlived its bounded wait; it keeps the session bundle protected until it has physically ended. */
	holdLateWork(work: Promise<void>): void;
}

/**
 * Settle trailing run writes before memory captures its lifecycle tail, then release usage delivery.
 * All producers share one grace period so sequential settlement cannot exhaust the process shutdown deadline.
 * A wait that times out is disclosed and its work handed to `holdLateWork`; the quit itself still completes.
 */
export async function settleClosingSessionMemory(ports: ClosingSessionMemoryPorts): Promise<void> {
	const deadline = monotonicNow() + CLOSING_RUN_SETTLE_MS;
	const settlesWithin = async (run: Promise<void>, warning: string): Promise<void> => {
		if (await runSettlesWithin(run, Math.max(0, deadline - monotonicNow()))) return;
		ports.holdLateWork(run.then(noop, noop));
		ports.holdWarning(warning);
	};
	let lateMemory = false;
	try {
		// The aborted run's partial message and agent_end reach persistence before its consumer goes.
		try {
			await settlesWithin(
				ports.waitForAgentIdle(),
				interfaceText().sessions.closing.runUnsettled(CLOSING_RUN_SETTLE_MS / 1000),
			);
		} finally {
			ports.releaseAgentConsumer();
		}
		// Reflection may be held by an abort-ignoring provider; the same bound keeps memory closable.
		await settlesWithin(
			ports.settleReflectionTurn(),
			interfaceText().sessions.closing.reflectionUnsettled(CLOSING_RUN_SETTLE_MS / 1000),
		);
		// Manual and automatic compaction end cancelled, or their outstanding work is disclosed.
		await settlesWithin(
			ports.settleCompaction(),
			interfaceText().sessions.closing.compactionUnsettled(CLOSING_RUN_SETTLE_MS / 1000),
		);
		// An aborted judgment of the owner's words still ends here, so a request it already paid for is recorded in this session.
		await settlesWithin(
			ports.settleOwnerGoalIntent(),
			interfaceText().sessions.closing.ownerGoalJudgmentUnsettled(CLOSING_RUN_SETTLE_MS / 1000),
		);
		// Routine intake was stopped with the background lanes; its pass in flight may still record a paid judgment.
		await settlesWithin(
			ports.settleRoutineIntake(),
			interfaceText().sessions.closing.routineIntakeUnsettled(CLOSING_RUN_SETTLE_MS / 1000),
		);
		await settleWithinShutdownBudget("memory shutdown", ports.shutdownMemory(), CLOSING_RUN_SETTLE_MS, (pending) => {
			lateMemory = true;
			const released = pending
				.finally(() => ports.disposeSemanticUsage())
				.finally(() => ports.settleBackgroundLanes?.())
				.finally(() => ports.disposeAnalytics?.())
				.catch((error: unknown) => {
					process.emitWarning(error instanceof Error ? error : "Memory cleanup failed after session shutdown");
				});
			ports.holdLateWork(released.then(noop, noop));
			ports.holdWarning("Memory shutdown exceeded its closing budget. Its session bundle remains protected.");
		});
	} finally {
		if (!lateMemory) {
			try {
				ports.disposeSemanticUsage();
			} finally {
				try {
					await ports.settleBackgroundLanes?.();
				} finally {
					await ports.disposeAnalytics?.();
				}
			}
		}
	}
}

function noop(): void {}

/**
 * Resolves true once `run` has ended, false when `ms` pass first. A run that ENDED IN FAILURE has still ended: its failure belongs to
 * the caller that started it, and the closing sequence only needs to know the run is over (rejecting here would skip the rest of the
 * ordered shutdown). The timer is cleared either way.
 */
export async function runSettlesWithin(run: Promise<void>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			run.then(
				() => true,
				() => true,
			),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Wait for physical completion up to the bound, preserving early failures and handing late work to its owner. */
export async function settleWithinShutdownBudget(
	label: string,
	pending: Promise<void>,
	ms = CLOSING_RUN_SETTLE_MS,
	onTimeout?: (work: Promise<void>) => void,
): Promise<void> {
	if (await runSettlesWithin(pending, ms)) return pending;
	if (onTimeout) onTimeout(pending);
	else process.emitWarning(`${label} exceeded ${ms}ms during session shutdown`);
}

export const NON_CRITICAL_SHUTDOWN_STEP_MS = CLOSING_RUN_SETTLE_MS;

/** Bound non-critical teardown steps (extension shutdown hooks, auxiliary resources) so they cannot exhaust the process deadline before session disposal runs. */
export async function runBoundedShutdownStep(
	label: string,
	action: () => Promise<unknown> | unknown,
	timeoutMs = NON_CRITICAL_SHUTDOWN_STEP_MS,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const pending = Promise.resolve().then(() => action());
	// Observe late rejection if the timeout wins so the step never surfaces an unhandled rejection.
	void pending.catch(() => undefined);
	try {
		await Promise.race([
			pending,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					reject(new Error(`${label} exceeded ${timeoutMs}ms during runtime shutdown`));
				}, timeoutMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Run `emitSessionShutdownEvent` bounded by `NON_CRITICAL_SHUTDOWN_STEP_MS`. */
export async function emitBoundedSessionShutdown(
	runner: ExtensionRunner,
	reason: SessionShutdownEvent["reason"],
	targetSessionFile?: string,
): Promise<void> {
	await runBoundedShutdownStep("session_shutdown hooks", () =>
		emitSessionShutdownEvent(runner, { type: "session_shutdown", reason, targetSessionFile }),
	);
}

/** Stop an auxiliary session resource within `NON_CRITICAL_SHUTDOWN_STEP_MS`. */
export async function stopSessionResourceBounded(resource: { stop(): void | Promise<void> }): Promise<void> {
	await runBoundedShutdownStep("session resource stop", () => resource.stop());
}
