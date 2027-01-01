/**
 * A worker start in two phases, so the fleet can decide a start synchronously after the slow work is done:
 *
 * - `prepare` (asynchronous): the controller's admission of a start (the replay of an earlier start with the same key,
 *   the worker's directory, the route, task fitness, the specialist reuse, worktree isolation, authority and contract).
 *   It persists nothing about the new task; it may hold an identity allocation and a fresh worktree lane until the start
 *   is materialized or released.
 * - `materialize` (synchronous, cheap): the controller's one synchronous step that judges identity headroom again and
 *   persists the task and attempt, then runs it or queues it on the dispatch queue. A replayed start materializes as the
 *   record it already has, so materializing twice never makes two tasks.
 *
 * The parent's own `start` runs both phases back to back. A fleet dispatch is prepared by `FleetScheduler.prepare` and
 * materialized by `FleetScheduler.admit`; a prepared dispatch never admitted is released by the fleet's
 * cancel, stop or disposal, which returns its allocation and removes its unused lane. Every started worker keeps the
 * terminal-signal, bounded-handoff and parent-notify obligations of the controller's run path: nothing here runs a
 * worker by any other path.
 */

import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { Api, Model } from "@caupulican/pi-ai";
import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import type { PreparePlanBot } from "../bots/bot-plan-target.ts";
import {
	dispatchReceiptOrigin,
	dispatchTurnOrigin,
	type FleetDispatch,
	fleetWorkerReplayKey,
} from "../fleet/fleet-types.ts";
import {
	ESCALATION_AUTHORITY_MISMATCH,
	type FleetLocalStart,
	type FleetLocalStartPort,
	LOCAL_START_RUNTIME_REPLACING,
} from "../fleet/local-admit.ts";
import type { WorkerExecutionAuthorityContract, WorkerRole } from "../orchestration/contracts.ts";
import { type AttemptRuntimeState, isLeasedOrRunningAttemptStatus } from "../orchestration/task-runtime-state.ts";
import { WORK_TREE_CAPACITY_EXHAUSTED, WorkTreeCapacityError } from "../orchestration/work-tree-capacity.ts";
import { awaitWorkerStartSettlement, type WorkerModelMove } from "./worker-credential-health.ts";
import type { WorkerDelegationRequest } from "./worker-delegation-request.ts";
import { workerPreflightSignal } from "./worker-directory-admission.ts";
import type { WorkerDispatchWaitState } from "./worker-dispatch-scheduler.ts";
import { authorityDigest, type RerunPlacement } from "./worker-escalation.ts";
import type { ResolvedWorkerProfilePreset } from "./worker-profile-resolver.ts";

/** Prepared fleet dispatches held at once; a dispatch prepared past it is refused until one is admitted or released. */
export const MAX_PREPARED_DISPATCHES = 256;

// Keep admission observers out of serialized requests and coalesced replay identity.
const admissionNotices = new WeakMap<AbortSignal, (agentId: string) => void>();

/** The caller owns a distinct invocation signal. Only its first direct start can claim the notice. */
export function observeWorkerAdmission(invocation: AbortSignal, notify: (agentId: string) => void): () => void {
	admissionNotices.set(invocation, notify);
	return () => {
		takeAdmissionNotice(invocation, notify);
	};
}

/** Direct starts claim their notice. An unused registration may withdraw only itself. */
function takeAdmissionNotice(signal: AbortSignal, expected?: (agentId: string) => void) {
	const notice = admissionNotices.get(signal);
	if (!notice || (expected && notice !== expected)) return undefined;
	admissionNotices.delete(signal);
	return notice;
}

function deliverAdmissionNotice(notify: ((agentId: string) => void) | undefined, agentId: string): void {
	if (!notify) return;
	try {
		notify(agentId);
	} catch {
		// Admission observers are advisory; never reject or mask a committed worker start.
	}
}

/** What `prepare` decided: refused, an already existing worker (a replay or a reused specialist), or a fresh start. */
export type WorkerStartAdmission<A> =
	| { kind: "refused"; skipReason: string }
	| { kind: "existing"; record: LaneRecord; replayed: boolean }
	| {
			kind: "fresh";
			admission: A;
			release(outcome?: WorkerStartMaterialized, mode?: "sync"): Promise<void> | undefined;
	  };

/** What `materialize` did with a fresh start: persisted it (running or queued), or refused it. */
export type WorkerStartMaterialized =
	| { started: false; skipReason: string }
	| {
			started: true;
			record: LaneRecord;
			modelPinBypass?: WorkerRole;
			startSettled?: Promise<readonly WorkerModelMove[]>;
			replayed?: true;
	  };

/** The parent's answer for one start. */
export type QueuedWorkerAttemptOutcome =
	| { started: false; skipReason: string }
	| {
			started: true;
			record: LaneRecord;
			modelPinBypass?: WorkerRole;
			/** Active lanes whose instructions resemble this one; the parent decides whether one is a copy. */
			similarLaneIds?: string[];
			/** Moves the worker already made off its admitted model while its start credentials settled. */
			modelMoves?: readonly WorkerModelMove[];
			/** What the starting session's ceiling withheld from the request (`WorkerExecutionPlan.parentCeilingHolds`). */
			parentCeilingHolds?: readonly string[];
	  };

/** What the phases read from, and ask of, the worker controller. `A` is the controller's fresh admission. */
export interface WorkerStartPhasePort<A> {
	readonly prepareBot?: PreparePlanBot;
	/** Aborted when the controller is disposed. */
	readonly closed: AbortSignal;
	/** The request as the controller keeps it: cloned, with its knowledge grant and receipt origin captured. */
	capture(request: WorkerDelegationRequest): WorkerDelegationRequest;
	/** Runs `run` under the runtime generation's admission; `aborted` answers when admission never came. */
	admitted<T>(run: () => Promise<T>, aborted: () => T, signal?: AbortSignal): Promise<T>;
	/** Runs `run` synchronously under the runtime generation's admission; undefined while a replacement holds it. */
	admittedNow<T>(run: () => T): T | undefined;
	prepare(request: WorkerDelegationRequest, signal?: AbortSignal): Promise<WorkerStartAdmission<A>>;
	materialize(request: WorkerDelegationRequest, admission: A): WorkerStartMaterialized;
	/** The session's working directory: the base the request's relative write and read scopes resolve against. */
	sessionCwd(): string;
	/** The model a fresh admission runs on. */
	admissionModel(admission: A): Model<Api>;
	/** The authority a fresh admission runs under: what an escalation's rerun must keep. */
	admittedAuthority(admission: A): WorkerExecutionAuthorityContract;
	/** Where a fresh admission runs and in which isolation: compared with an escalation's recorded placement. */
	admittedPlacement(admission: A): Promise<RerunPlacement | undefined>;
	/** The verifier a plan verify step runs as, derived from its subject attempt's admitted contract. */
	planVerifierPreset(subject: {
		readonly subjectTaskId: string;
		readonly subjectAttemptId: string;
		readonly reviewedSubjectTasks?: readonly { readonly taskId: string; readonly attemptId: string }[];
	}): { ok: true; resolved: ResolvedWorkerProfilePreset } | { ok: false; reason: string };
	/** What the starting session's ceiling withheld from a fresh admission's request, said to the parent; undefined when nothing. */
	parentCeilingHolds(admission: A): readonly string[] | undefined;
	similarLaneIds(request: WorkerDelegationRequest): readonly string[];
	currentRecord(laneId: string): LaneRecord | undefined;
	/** The record with this generation's dispatch wait reason attached. */
	withWaitReason(record: LaneRecord): LaneRecord;
	activeAttempt(laneId: string): AttemptRuntimeState | undefined;
	waitState(laneId: string): WorkerDispatchWaitState | undefined;
}

interface PreparedDispatch<A> {
	readonly bot?: { readonly id: string; readonly current: () => boolean };
	readonly request: WorkerDelegationRequest;
	readonly selected: Exclude<WorkerStartAdmission<A>, { kind: "refused" }>;
}

/** Resolve a review or rerun location against the session root. */
function locationBase(location: string, sessionCwd: string): string {
	if (location === ".") return sessionCwd;
	return isAbsolute(location) ? location : resolve(sessionCwd, location);
}

/**
 * The worker request a fleet dispatch stands for. Effort relative to a plan worker's model stays a hint until admission,
 * so a dispatch prepared again after a restart replays its durable start through
 * `messageReplayKey` instead of conflicting with it. The dependency ids are a display mirror (the plan graph gates
 * order) and the isolation follows the controller's own worktree rule for a writing worker.
 */
export function workerRequestForDispatch(
	dispatch: FleetDispatch,
	sessionCwd: string,
	verifier?: ResolvedWorkerProfilePreset,
): WorkerDelegationRequest {
	const { thinking } = dispatch;
	const deep = thinking === "raise_one";
	const thinkingLevel = thinking === "inherit" || deep ? undefined : thinking;
	const pinned = dispatch.escalation?.pinned;
	const inLane = pinned?.location === "lane";
	const freshPinnedLane = inLane && pinned.laneDirectory === undefined;
	// A rerun's scopes are relative to where its original's cwd sat (the reused lane directory for an in-place lane rerun, or
	// the session cwd before `isolateFreshWriter` relocates a fresh lane rerun); a plan step's are relative to the session cwd.
	const base = pinned
		? inLane
			? (pinned.laneDirectory ?? resolve(sessionCwd, pinned.freshLaneWorkspace ?? "."))
			: locationBase(pinned.location, sessionCwd)
		: sessionCwd;
	const fromBase = (path: string): string => (isAbsolute(path) ? path : resolve(base, path));
	const writePaths = dispatch.writeScope.map(fromBase);
	const pinnedPath = inLane
		? dispatch.escalation?.attemptOfTaskId
			? pinned.workspaceFocused
				? pinned.laneDirectory
				: undefined
			: (pinned.laneDirectory ?? (pinned.workspaceFocused ? base : undefined))
		: pinned && (pinned.location !== "." || pinned.workspaceFocused)
			? pinned.location
			: undefined;
	const authority = {
		...(dispatch.model ? { model: { provider: dispatch.model.provider, modelId: dispatch.model.modelId } } : {}),
		...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		...(writePaths.length > 0 ? { writePaths } : {}),
		// A plan step that names no files is read-only work, as an assigned task that names none is: the plan runs such steps
		// side by side in the shared checkout on that promise. A rerun keeps what its original was admitted with.
		...(dispatch.plan && !pinned && writePaths.length === 0 ? { readOnly: true } : {}),
		// Explicitly select the shared checkout after landing, even when the anchor's preset still names its lane.
		...(dispatch.verification?.directory && !pinned
			? { path: locationBase(dispatch.verification.directory, sessionCwd) }
			: {}),
		...(pinned
			? {
					...(pinned.role !== undefined ? { role: pinned.role } : {}),
					...(pinned.capabilities !== undefined ? { capabilities: [...pinned.capabilities] } : {}),
					...(pinned.toolNames !== undefined ? { toolNames: [...pinned.toolNames] } : {}),
					readOnly: pinned.readOnly,
					...(pinned.shellReadOnly ? { shellReadOnly: true } : {}),
					...(pinned.readScope !== undefined ? { readPaths: pinned.readScope.map(fromBase) } : {}),
					budget: { ...pinned.budget },
					// Restore explicit focus even when the same lane or the session root supplies the working directory.
					...(pinnedPath !== undefined ? { path: pinnedPath } : {}),
				}
			: {}),
	};
	// A rerun answers the original's parent; a plan step serves the input its version was stated for. A rerun carries its
	// original's taint, a plan step its predecessors'.
	const receiptOrigin = dispatchReceiptOrigin(dispatch);
	const turnOrigin = dispatchTurnOrigin(dispatch);
	return {
		instructions: dispatch.instructions,
		...(dispatch.brief ? { brief: dispatch.brief } : {}),
		objectiveId: dispatch.demand.objectiveId,
		// A brokered start belongs to its leader's delegation objective, never to the foreground goal.
		...(dispatch.delegation ? { delegationObjectiveId: dispatch.delegation.objectiveId } : {}),
		// A rerun is admitted as the original was: its registered profile, parent, bot soul, origins and checkout.
		...(pinned?.profileId !== undefined ? { profileId: pinned.profileId } : {}),
		// A plan verify step runs its derived read-only review run, anchored on the first result it checks. It is not a verification
		// of that result: the anchor names the review's subject and the review reconciles nothing.
		...(dispatch.verification && verifier
			? {
					profileId: verifier.profile.profileId,
					verifierPreset: verifier,
					reviewOf: {
						taskId: dispatch.verification.subjectTaskId,
						attemptId: dispatch.verification.subjectAttemptId,
						...(dispatch.verification.reviewedFiles
							? { reviewedFiles: dispatch.verification.reviewedFiles }
							: {}),
						...(dispatch.verification.reviewedSubjectTasks
							? {
									reviewedSubjectTaskIds: dispatch.verification.reviewedSubjectTasks.map(
										(subject) => subject.taskId,
									),
								}
							: {}),
						...(dispatch.verification.subjectModels
							? { subjectModels: dispatch.verification.subjectModels }
							: {}),
					},
				}
			: {}),
		...(dispatch.plan
			? {
					planStep: {
						idempotencyKey: dispatch.idempotencyKey,
						plan: dispatch.plan,
						...(deep ? { deep: true as const } : {}),
					},
				}
			: {}),
		// The lane waits where its dispatch demands: a verify step first, then the plan's critical path.
		fleetRank: { priority: dispatch.demand.priority, criticalPath: dispatch.demand.onCriticalPath },
		...(pinned?.parentAgentId !== undefined ? { parentAgentId: pinned.parentAgentId } : {}),
		...(pinned?.botSoul !== undefined ? { botSoul: pinned.botSoul } : {}),
		...(turnOrigin !== undefined ? { turnOrigin } : {}),
		...(receiptOrigin !== undefined ? { receiptOrigin } : {}),
		...(pinned
			? { isolation: freshPinnedLane ? ("worktree" as const) : ("shared" as const) }
			: dispatch.isolation === "worktree"
				? { isolation: "worktree" as const }
				: {}),
		// A fresh worktree-lane rerun needs its own new worker identity so `isolateFreshWriter` binds a new lane rather than reusing an idle specialist.
		...(freshPinnedLane
			? {
					parallelWork: {
						independentOf: dispatch.escalation?.supersedesTaskId ? [dispatch.escalation.supersedesTaskId] : [],
						justification: "Escalation rerun isolated in a fresh worktree lane.",
					},
				}
			: {}),
		...(dispatch.escalation?.attemptOfTaskId ? { attemptOf: { taskId: dispatch.escalation.attemptOfTaskId } } : {}),
		...(dispatch.escalation?.supersedesTaskId ? { supersedesTaskId: dispatch.escalation.supersedesTaskId } : {}),
		...(dispatch.escalation ? { escalationOutcomeId: dispatch.escalation.outcomeId } : {}),
		messageReplayKey: fleetWorkerReplayKey(dispatch.idempotencyKey),
		...(Object.keys(authority).length > 0 ? { authority } : {}),
		taskContext: {
			requirementIds: [...(dispatch.escalation?.requirementIds ?? dispatch.requirementIds)],
			dependsOnTaskIds: [],
			acceptanceCriterionIds: [...(dispatch.escalation?.acceptanceCriterionIds ?? [])],
			resourcePointerIds: [],
		},
	};
}

export class WorkerStartPhases<A> implements FleetLocalStartPort {
	private readonly port: WorkerStartPhasePort<A>;
	private readonly prepared = new Map<string, PreparedDispatch<A>>();
	private readonly preparing = new Map<string, Promise<{ ok: true } | { ok: false; skipReason: string }>>();
	constructor(port: WorkerStartPhasePort<A>) {
		this.port = port;
	}

	/** The parent's start: prepare, then materialize at once. */
	start(
		request: WorkerDelegationRequest,
		signal: AbortSignal | undefined,
		inFlight: Map<string, InFlightWorkerStart>,
		replayId: string | undefined,
	): Promise<QueuedWorkerAttemptOutcome> {
		const notify = signal && takeAdmissionNotice(signal);
		if (this.port.closed.aborted) return Promise.resolve({ started: false, skipReason: "session_disposed" });
		if (signal?.aborted) return Promise.resolve(workerStartAborted);
		const captured = this.port.capture(request);
		return coalesceWorkerStart(inFlight, replayId, captured, signal, notify, (prepared, startSignal, onAdmitted) =>
			this.port.admitted(
				() => this.startCaptured(prepared, startSignal, onAdmitted),
				() => ({
					started: false,
					skipReason: this.port.closed.aborted ? "session_disposed" : "worker_start_aborted",
				}),
				startSignal,
			),
		);
	}

	// ---- the fleet half (FleetLocalStartPort) ----

	prepare(
		dispatch: FleetDispatch,
		signal?: AbortSignal,
		botId?: string,
	): Promise<{ ok: true } | { ok: false; skipReason: string }> {
		const key = dispatch.idempotencyKey;
		const previous = this.prepared.get(key);
		if (previous) {
			if (previous.bot?.id === botId && (!previous.bot || previous.bot.current()))
				return Promise.resolve({ ok: true });
			this.release(key);
		}
		const running = this.preparing.get(key);
		if (running) return running;
		if (this.port.closed.aborted) return Promise.resolve({ ok: false, skipReason: "session_disposed" });
		if (this.prepared.size + this.preparing.size >= MAX_PREPARED_DISPATCHES)
			return Promise.resolve({ ok: false, skipReason: "worker_dispatch_queue_full" });
		const verifier = dispatch.verification ? this.port.planVerifierPreset(dispatch.verification) : undefined;
		if (verifier && !verifier.ok) return Promise.resolve({ ok: false, skipReason: verifier.reason });
		const request = workerRequestForDispatch(
			dispatch,
			this.port.sessionCwd(),
			verifier?.ok ? verifier.resolved : undefined,
		);
		const named = botId === undefined ? undefined : this.port.prepareBot?.(botId, request);
		if (botId !== undefined && !named) return Promise.resolve({ ok: false, skipReason: "plan_bot_unavailable" });
		const captured = this.port.capture(named?.request ?? request);
		const preparation = this.port
			.admitted(
				async (): Promise<{ ok: true } | { ok: false; skipReason: string }> => {
					const selected = await this.port.prepare(captured, signal);
					if (selected.kind === "refused") return { ok: false, skipReason: selected.skipReason };
					try {
						if (selected.kind === "fresh" && dispatch.escalation) {
							const placement = await this.port.admittedPlacement(selected.admission);
							if (signal?.aborted || this.port.closed.aborted)
								return {
									ok: false,
									skipReason: this.port.closed.aborted ? "session_disposed" : "worker_start_aborted",
								};
							// Check the admitted rerun against the recorded authority before materialization.
							if (
								!placement ||
								authorityDigest(this.port.admittedAuthority(selected.admission), placement) !==
									dispatch.escalation.authorityDigest
							)
								return { ok: false, skipReason: ESCALATION_AUTHORITY_MISMATCH };
						}
						this.prepared.set(key, {
							request: captured,
							selected,
							...(named && botId !== undefined ? { bot: { id: botId, current: named.current } } : {}),
						});
						return { ok: true };
					} finally {
						if (!this.prepared.has(key) && selected.kind === "fresh") await selected.release();
					}
				},
				() => ({ ok: false, skipReason: this.port.closed.aborted ? "session_disposed" : "worker_start_aborted" }),
				signal,
			)
			.finally(() => this.preparing.delete(key));
		this.preparing.set(key, preparation);
		return preparation;
	}
	preparedModel(idempotencyKey: string): Model<Api> | undefined {
		const selected = this.prepared.get(idempotencyKey)?.selected;
		return selected?.kind === "fresh" ? this.port.admissionModel(selected.admission) : undefined;
	}
	materialize(dispatch: FleetDispatch): FleetLocalStart | undefined {
		const key = dispatch.idempotencyKey;
		const entry = this.prepared.get(key);
		if (!entry) return undefined;
		const { selected } = entry;
		if (selected.kind === "existing") {
			this.prepared.delete(key);
			return this.localStart(selected.record);
		}
		// A fleet admit holds no runtime admission of its own: take it for this one synchronous step. While a runtime
		// replacement holds it, the dispatch stays prepared and the refusal says so; a later admit materializes it.
		const outcome = this.port.admittedNow((): WorkerStartMaterialized => {
			this.prepared.delete(key);
			let result: WorkerStartMaterialized | undefined;
			try {
				if (entry.bot && !entry.bot.current()) return { started: false, skipReason: "plan_bot_unavailable" };
				result = this.port.materialize(entry.request, selected.admission);
				return result;
			} catch (error) {
				if (error instanceof WorkTreeCapacityError)
					return { started: false, skipReason: WORK_TREE_CAPACITY_EXHAUSTED };
				return {
					started: false,
					skipReason: `worker_start_error:${error instanceof Error ? error.message : String(error)}`,
				};
			} finally {
				void selected.release(result, "sync");
			}
		});
		if (!outcome) return { started: false, skipReason: LOCAL_START_RUNTIME_REPLACING };
		return outcome.started ? this.localStart(outcome.record) : outcome;
	}

	/** Releases one prepared dispatch, or every one: its allocation is returned and its unused fresh lane removed. */
	release(idempotencyKey?: string): void {
		const keys = idempotencyKey === undefined ? [...this.prepared.keys()] : [idempotencyKey];
		for (const key of keys) {
			const entry = this.prepared.get(key);
			if (!entry) continue;
			this.prepared.delete(key);
			if (entry.selected.kind === "fresh") void entry.selected.release(undefined, "sync");
		}
	}

	// ---- internals ----

	private async startCaptured(
		request: WorkerDelegationRequest,
		signal?: AbortSignal,
		notify?: (agentId: string) => void,
	): Promise<QueuedWorkerAttemptOutcome> {
		const selected = await this.port.prepare(request, signal);
		if (selected.kind === "refused") return { started: false, skipReason: selected.skipReason };
		// A reused specialist's turn or a replayed start can be queued too: its record says why, like a fresh lane's.
		if (selected.kind === "existing") return { started: true, record: this.port.withWaitReason(selected.record) };
		let similar: readonly string[];
		let outcome: WorkerStartMaterialized | undefined;
		try {
			if (signal?.aborted) return workerStartAborted;
			similar = this.port.similarLaneIds(request);
			outcome = this.port.materialize(request, selected.admission);
		} finally {
			const removal = selected.release(outcome);
			if (removal) await removal;
		}
		if (!outcome.started || outcome.replayed) {
			return outcome.started ? { started: true, record: this.port.withWaitReason(outcome.record) } : outcome;
		}
		const { startSettled, ...started } = outcome;
		// The fresh identity is committed. Siblings can prepare while this caller still waits for credentials.
		const admittedId = started.record.agentId ?? started.record.laneId;
		if (startSettled && admittedId && !signal?.aborted) deliverAdmissionNotice(notify, admittedId);
		// Wait for the start credential result so a scheduled replacement is reported as pending admission.
		// Beyond the wait bound the lane’s status carries subsequent changes.
		const modelMoves = startSettled
			? await awaitWorkerStartSettlement(startSettled, workerPreflightSignal(this.port.closed, signal))
			: undefined;
		const record = (modelMoves ? this.port.currentRecord(started.record.laneId) : undefined) ?? started.record;
		const parentCeilingHolds = this.port.parentCeilingHolds(selected.admission);
		return {
			...started,
			record: this.port.withWaitReason(record),
			...(similar.length > 0 ? { similarLaneIds: [...similar] } : {}),
			...(modelMoves && modelMoves.length > 0 ? { modelMoves } : {}),
			...(parentCeilingHolds ? { parentCeilingHolds } : {}),
		};
	}

	/** A materialized lane as the fleet reads it: its attempt, whether it runs, and why it waits. */
	private localStart(record: LaneRecord): FleetLocalStart {
		const attempt = this.port.activeAttempt(record.laneId);
		if (!attempt) return { started: false, skipReason: "orchestration_attempt_missing" };
		const binding = attempt.dispatch.executionContract?.worker.modelBinding;
		const wait = this.port.waitState(record.laneId);
		return {
			started: true,
			laneId: record.laneId,
			attemptId: attempt.attemptId,
			running: isLeasedOrRunningAttemptStatus(attempt.status),
			...(binding ? { modelRef: `${binding.provider}/${binding.modelId}`, provider: binding.provider } : {}),
			...(wait ? { wait: { reason: wait.reason, ...(wait.detail ? { detail: wait.detail } : {}) } } : {}),
		};
	}
}

/** Coalesces session-scoped in-flight starts while preserving conflicting-command admission. */
export interface InFlightWorkerStart {
	readonly request: WorkerDelegationRequest;
	readonly promise: Promise<QueuedWorkerAttemptOutcome>;
	readonly controller: AbortController;
	waiters: number;
	observers?: Set<(agentId: string) => void>;
	admittedAgentId?: string;
}

const workerStartAborted = { started: false, skipReason: "worker_start_aborted" } as const;

function awaitWorkerStart(
	promise: Promise<QueuedWorkerAttemptOutcome>,
	signal: AbortSignal | undefined,
	onAbort?: () => void,
): Promise<QueuedWorkerAttemptOutcome> {
	if (!signal) return promise;
	return new Promise((resolve, reject) => {
		const aborted = () => {
			onAbort?.();
			resolve(workerStartAborted);
		};
		if (signal.aborted) aborted();
		else signal.addEventListener("abort", aborted, { once: true });
		void promise.then(
			(outcome) => {
				signal.removeEventListener("abort", aborted);
				resolve(outcome);
			},
			(error) => {
				signal.removeEventListener("abort", aborted);
				reject(error);
			},
		);
	});
}

function coalesceWorkerStart(
	inFlight: Map<string, InFlightWorkerStart>,
	key: string | undefined,
	request: WorkerDelegationRequest,
	signal: AbortSignal | undefined,
	notify: ((agentId: string) => void) | undefined,
	start: (
		captured: WorkerDelegationRequest,
		startSignal: AbortSignal | undefined,
		onAdmitted: ((agentId: string) => void) | undefined,
	) => Promise<QueuedWorkerAttemptOutcome>,
): Promise<QueuedWorkerAttemptOutcome> {
	if (signal?.aborted) return Promise.resolve(workerStartAborted);
	if (!key) return start(request, signal, notify);
	let flight = inFlight.get(key);
	if (flight && (flight.controller.signal.aborted || !isDeepStrictEqual(flight.request, request))) {
		// A differing command or a new waiter after cancellation gets a fresh admission decision.
		const retry = () => coalesceWorkerStart(inFlight, key, request, signal, notify, start);
		return awaitWorkerStart(flight.promise.then(retry, retry), signal);
	}
	if (!flight) {
		// Keep the captured request and its receipt authority.
		const controller = new AbortController();
		const observers = new Set<(agentId: string) => void>();
		const promise = Promise.resolve()
			.then(() =>
				start(request, controller.signal, (agentId) => {
					created.admittedAgentId = agentId;
					for (const observer of observers) {
						observers.delete(observer);
						deliverAdmissionNotice(observer, agentId);
					}
				}),
			)
			.finally(() => {
				observers.clear();
				if (inFlight.get(key)?.promise === promise) inFlight.delete(key);
			});
		const created: InFlightWorkerStart = { request, promise, controller, waiters: 0, observers };
		flight = created;
		inFlight.set(key, created);
	}
	const shared = flight;
	if (notify) {
		if (shared.admittedAgentId !== undefined) {
			if (!signal?.aborted) deliverAdmissionNotice(notify, shared.admittedAgentId);
		} else {
			shared.observers?.add(notify);
		}
	}
	shared.waiters++;
	return awaitWorkerStart(shared.promise, signal, () => {
		if (notify) shared.observers?.delete(notify);
		if (--shared.waiters === 0) shared.controller.abort(signal?.reason);
	});
}
