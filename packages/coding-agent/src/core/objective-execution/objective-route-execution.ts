/** Chooses an eligible executor for an objective route and owns the worker admission and release. */
import { harnessLog } from "../../kernel/harness-log.ts";
import type { RunningAttemptWaitOutcome } from "../../kernel/session-contracts.ts";
import { writeFileAtomicSync } from "../../kernel/storage/atomic-file.ts";
import { readBoundedTextFileSync } from "../../kernel/storage/bounded-file.ts";
import { pathContains } from "../../kernel/utils/paths.ts";
import { canonicalizePath, resolvePath } from "../../utils/paths.ts";
import type { ResponsibilityStatement } from "../dedup/index.ts";
import { type ExpertBinding, NoEligibleExpertError } from "../expert-routing/contracts.ts";
import { buildWorkerCapabilityRequest } from "../expert-routing/request-builder.ts";
import type { ExpertReservation } from "../expert-routing/service.ts";
import type { WorkerResultContract } from "../orchestration/contracts.ts";
import {
	type AttemptRuntimeState,
	type TaskRuntimeProjection,
	terminalAttemptStatus,
} from "../orchestration/task-runtime-state.ts";
import { ObjectiveExecutionInterruptedError } from "./current-objective-execution.ts";
import type { ObjectiveExecutionControllerDeps } from "./objective-execution-controller.ts";
import { completionFailuresToRepairWork } from "./objective-repair-work.ts";
import {
	type ObjectiveRoute,
	type ObjectiveRouteExecutor,
	type ObjectiveTerminalResult,
	PENDING_WORKER_EXECUTOR,
	SCOPE_REPLAN_EXECUTOR,
	type WorkerRouteAdmission,
} from "./objective-route.ts";
import {
	INDEPENDENT_VERIFICATION_REASON_CODE,
	isWaitRecoveryRoute,
	SAME_LANE_VERIFICATION_RECOVERY_REASON_CODE,
} from "./objective-route-policy.ts";
import { artifactUriToPath } from "./session-objective-runtime.ts";

export interface PendingResponsibilityCheck {
	readonly obligationId: string;
	readonly objectiveId: string;
	readonly taskId: string;
	readonly durableTaskId?: string;
	readonly attemptId?: string;
	readonly cycleId: string;
	readonly executor: string;
	readonly responsibility: ResponsibilityStatement;
	readonly preAttemptIds: ReadonlySet<string>;
	readonly pendingStart: boolean;
	settledWithoutStart?: boolean;
}

export interface PendingResponsibilityStore {
	load(): PendingResponsibilityCheck[];
	save(entries: readonly PendingResponsibilityCheck[]): void;
}

export function createFilePendingResponsibilityStore(filePath: string): PendingResponsibilityStore {
	return {
		load() {
			try {
				const raw = readBoundedTextFileSync(filePath, 256 * 1024, "Pending responsibility obligations");
				const parsed = JSON.parse(raw);
				if (!Array.isArray(parsed)) return [];
				return parsed.flatMap((item) => {
					if (!item || typeof item !== "object") return [];
					const entry = item as Record<string, unknown>;
					if (
						typeof entry.obligationId !== "string" ||
						typeof entry.objectiveId !== "string" ||
						typeof entry.taskId !== "string" ||
						typeof entry.cycleId !== "string" ||
						typeof entry.executor !== "string" ||
						!entry.responsibility ||
						typeof entry.responsibility !== "object"
					)
						return [];
					const resp = entry.responsibility as Record<string, unknown>;
					if (typeof resp.statement !== "string" || typeof resp.targetLocation !== "string") return [];
					const preAttemptIds = Array.isArray(entry.preAttemptIds)
						? new Set(entry.preAttemptIds.filter((id): id is string => typeof id === "string"))
						: new Set<string>();
					return [
						{
							obligationId: entry.obligationId,
							objectiveId: entry.objectiveId,
							taskId: entry.taskId,
							...(typeof entry.durableTaskId === "string" ? { durableTaskId: entry.durableTaskId } : {}),
							...(typeof entry.attemptId === "string" ? { attemptId: entry.attemptId } : {}),
							cycleId: entry.cycleId,
							executor: entry.executor,
							responsibility: { statement: resp.statement, targetLocation: resp.targetLocation },
							preAttemptIds,
							pendingStart: entry.pendingStart === true,
							...(entry.settledWithoutStart === true ? { settledWithoutStart: true } : {}),
						},
					];
				});
			} catch {
				return [];
			}
		},
		save(entries) {
			writeFileAtomicSync(
				filePath,
				JSON.stringify(entries.map((entry) => ({ ...entry, preAttemptIds: [...entry.preAttemptIds] }))),
			);
		},
	};
}

interface RouteExecutionPorts {
	deps: Pick<
		ObjectiveExecutionControllerDeps,
		| "rootExecutor"
		| "workerDispatcher"
		| "chooseExecutor"
		| "expertSelector"
		| "responsibilityController"
		| "repoRoot"
		| "runtime"
	>;
	cycle: number;
	pendingResponsibilityChecks?: Map<string, PendingResponsibilityCheck>;
	persistPendingResponsibilityChecks?: () => void;
	assertCurrent(): void;
	noteExecutor(executor: string): Promise<void>;
	noteBinding(taskId: string, binding: ExpertBinding): void;
	refuse(reasonCodes: readonly string[]): Promise<ObjectiveTerminalResult>;
}

function attemptMatchesObligation(
	attempt: AttemptRuntimeState,
	obligation: Pick<
		PendingResponsibilityCheck,
		"objectiveId" | "taskId" | "durableTaskId" | "attemptId" | "cycleId" | "executor"
	>,
): boolean {
	if (attempt.result && attempt.result.objectiveId !== obligation.objectiveId) return false;
	const origin = attempt.dispatch?.objectiveRouteOrigin;
	return Boolean(
		(obligation.attemptId && attempt.attemptId === obligation.attemptId) ||
			(obligation.durableTaskId && attempt.taskId === obligation.durableTaskId) ||
			(origin &&
				origin.objectiveId === obligation.objectiveId &&
				origin.cycleId === obligation.cycleId &&
				(!origin.executor || origin.executor === obligation.executor)) ||
			attempt.taskId === obligation.taskId,
	);
}

export function collectMatchingSettledAttempts(
	snapshot: TaskRuntimeProjection,
	obligation: Pick<
		PendingResponsibilityCheck,
		"objectiveId" | "taskId" | "durableTaskId" | "attemptId" | "cycleId" | "executor"
	>,
): AttemptRuntimeState[] {
	return Object.values(snapshot.attempts).filter(
		(attempt) => terminalAttemptStatus(attempt.status) && attemptMatchesObligation(attempt, obligation),
	);
}

export function hasMatchingAttemptForObligation(
	snapshot: TaskRuntimeProjection,
	obligation: Pick<
		PendingResponsibilityCheck,
		"objectiveId" | "taskId" | "durableTaskId" | "attemptId" | "cycleId" | "executor"
	>,
): boolean {
	return Object.values(snapshot.attempts).some((attempt) => attemptMatchesObligation(attempt, obligation));
}

export function collectNewlySettledAttempts(
	snapshot: TaskRuntimeProjection,
	objectiveId: string,
	preAttemptIds: ReadonlySet<string>,
): AttemptRuntimeState[] {
	return Object.entries(snapshot.attempts)
		.filter(
			([id, attempt]) =>
				!preAttemptIds.has(id) &&
				terminalAttemptStatus(attempt.status) &&
				attempt.result?.objectiveId === objectiveId,
		)
		.map(([, attempt]) => attempt);
}

/** FC-041: Post-mutation responsibility guard on settled objective-matching attempts only. */
export async function runPostMutationGuard(
	ports: Pick<RouteExecutionPorts, "deps">,
	input: {
		readonly objectiveId: string;
		readonly taskId: string;
		readonly responsibility: ResponsibilityStatement;
		readonly attempts: readonly AttemptRuntimeState[];
		readonly signal?: AbortSignal;
	},
): Promise<void> {
	const controller = ports.deps.responsibilityController;
	if (!controller) return;
	const rootReal = ports.deps.repoRoot ? canonicalizePath(resolvePath(ports.deps.repoRoot)) : undefined;
	const filePaths = new Set<string>();
	for (const attempt of input.attempts) {
		if (!terminalAttemptStatus(attempt.status)) continue;
		const result = attempt.result;
		if (!result || result.objectiveId !== input.objectiveId) continue;
		for (const artifact of result.artifacts) {
			if (artifact.kind !== "file") continue;
			const resolvedPath = artifactUriToPath(artifact.uri);
			if (!resolvedPath) continue;
			if (rootReal) {
				try {
					const abs = canonicalizePath(resolvePath(resolvedPath, rootReal));
					if (!pathContains(rootReal, abs)) continue;
					filePaths.add(abs);
				} catch {}
			} else {
				filePaths.add(resolvedPath);
			}
		}
	}
	const changedFiles = filePaths.size > 0 ? [...filePaths] : [input.responsibility.targetLocation];
	for (const mutatedFile of changedFiles) {
		const postVerdict = await controller.postMutation({
			objectiveId: input.objectiveId,
			taskId: input.taskId,
			responsibility: input.responsibility,
			mutatedFile,
			signal: input.signal,
		});
		if (postVerdict.unintentionalDuplicate) {
			if (ports.deps.runtime.ensureRepairTasks) {
				const repairs = completionFailuresToRepairWork(
					[{ gate_id: "duplicate_responsibility_detected" }],
					input.objectiveId,
				);
				await ports.deps.runtime.ensureRepairTasks(input.objectiveId, repairs);
			}
			throw new Error(`Semantic duplicate responsibility detected in ${mutatedFile} (FC-041)`);
		}
	}
}

/** Preserve an admitted execution even if the executor later rejects or the caller loses custody. */
export async function observeRouteSubmission<T>(
	run: (admit: () => void) => Promise<T>,
	note: () => Promise<void>,
): Promise<T> {
	let receipt: Promise<void> | undefined;
	let returned = false;
	const admit = () => {
		if (receipt) return;
		receipt = note();
		// Queued work can start after its caller returns; that checkpoint has no waiting caller.
		const late = returned;
		void receipt.catch((error: unknown) => {
			if (late)
				harnessLog.warn("delegation", "a delayed worker start could not be checkpointed", () => ({
					error: error instanceof Error ? error.message : String(error),
				}));
		});
	};
	try {
		return await run(admit);
	} finally {
		returned = true;
		await receipt;
	}
}

export function executeObjectiveWorker<T extends WorkerRouteAdmission | WorkerResultContract>(
	run: (admit: () => void) => Promise<T>,
	note: () => Promise<void>,
	release?: () => void,
): Promise<T> {
	return observeRouteSubmission(async (admit) => {
		let settled: Promise<unknown> | undefined;
		try {
			const result = await run(admit);
			if ("started" in result) settled = result.settled;
			if (!("started" in result) || result.started) admit();
			return result;
		} finally {
			// A queued turn must release on scheduler settlement without blocking its foreground caller.
			if (settled && release) void settled.then(release, release);
			else release?.();
		}
	}, note);
}

export type ObjectiveWaitContext =
	| ObjectiveRoute
	| { readonly inFlightAttempts: readonly Pick<AttemptRuntimeState, "attemptId">[]; readonly recovery?: boolean };

/** A wait joins an exact attempt set or handles a route without worker attempts. */
export interface ObjectiveWaiter {
	// biome-ignore lint/suspicious/noConfusingVoidType: Existing SDK wait adapters may return Promise<void>.
	wait(context: ObjectiveWaitContext, signal?: AbortSignal): Promise<RunningAttemptWaitOutcome | void>;
}

/** Retains timed-out attempt identities only within the current objective execution. */
export class ObjectiveWorkerWait {
	private objectiveId?: string;
	private lifetime?: AbortSignal;
	private readonly timedOut = new Set<string>();
	private sequence = 0;

	async wait(
		waiter: ObjectiveWaiter,
		route: ObjectiveRoute,
		attempts: readonly AttemptRuntimeState[] | undefined,
		signal: AbortSignal | undefined,
		note: () => Promise<void>,
		recovery = false,
		lifetime?: AbortSignal,
	): Promise<RunningAttemptWaitOutcome | undefined> {
		signal?.throwIfAborted();
		lifetime?.throwIfAborted();
		if (this.objectiveId !== route.objective_id || this.lifetime !== lifetime) {
			this.objectiveId = route.objective_id;
			this.lifetime = lifetime;
			this.timedOut.clear();
		}
		const sequence = ++this.sequence;
		const ids = attempts ? [...new Set(attempts.map((attempt) => attempt.attemptId))] : undefined;
		if (ids) {
			const active = new Set(ids);
			for (const id of this.timedOut) if (!active.has(id)) this.timedOut.delete(id);
		}
		const recovering = recovery || (ids?.some((id) => this.timedOut.has(id)) ?? false);
		const context = attempts
			? { inFlightAttempts: attempts, ...(recovering ? { recovery: true as const } : {}) }
			: route;
		const outcome = await observeRouteSubmission((admit) => {
			admit();
			signal?.throwIfAborted();
			lifetime?.throwIfAborted();
			return waiter.wait(context, signal);
		}, note);
		if (outcome && outcome.kind === "disposed") throw new ObjectiveExecutionInterruptedError("session_disposed");
		signal?.throwIfAborted();
		lifetime?.throwIfAborted();
		if (sequence !== this.sequence) return outcome || undefined;
		if (outcome && outcome.kind === "changed") for (const id of outcome.attemptIds) this.timedOut.delete(id);
		if (outcome && outcome.kind === "timed_out" && ids) {
			const newlyTimedOut = ids.filter((id) => !this.timedOut.has(id));
			for (const id of ids) this.timedOut.add(id);
			if (newlyTimedOut.length > 0)
				harnessLog.warn("goals", "objective worker wait timed out", { attemptIds: newlyTimedOut });
		}
		return outcome || undefined;
	}
}

export async function executeObjectiveSpecialist(
	run: (submitted: () => void) => Promise<WorkerResultContract | WorkerRouteAdmission>,
	note: (executor: string) => Promise<void>,
	release?: () => void,
): Promise<WorkerResultContract | undefined> {
	const result = await executeObjectiveWorker(run, () => note("worker:escalated"), release);
	if (!("started" in result)) return result;
	if (!result.started) {
		if (!result.pending) throw new Error(`Specialist did not start: ${result.reason}`);
		await note(PENDING_WORKER_EXECUTOR);
	}
	return undefined;
}

export async function executeObjectiveRetrieval(
	retrieval: NonNullable<ObjectiveExecutionControllerDeps["retrieval"]>,
	route: ObjectiveRoute,
	signal: AbortSignal | undefined,
	note: (executor: string) => Promise<void>,
): Promise<void> {
	let executor: string = route.route;
	let recorded: string | undefined;
	const result = await observeRouteSubmission(
		(admit) => {
			if (!retrieval.reportsAdmission) admit();
			return retrieval.execute(route, signal, (actual) => {
				executor = actual;
				admit();
			});
		},
		() => {
			recorded = executor;
			return note(executor);
		},
	);
	if (result && result !== recorded) await note(result);
}

export function executeWithRouteAdmission(
	executor: ObjectiveRouteExecutor,
	route: ObjectiveRoute,
	signal: AbortSignal | undefined,
	note: () => Promise<void>,
): Promise<void> {
	signal?.throwIfAborted();
	return observeRouteSubmission((admit) => {
		if (!executor.reportsAdmission) admit();
		return executor.execute(route, signal, admit);
	}, note);
}

export async function dispatchObjectiveRoute(
	ports: RouteExecutionPorts,
	objectiveId: string,
	route: ObjectiveRoute,
	runtime: TaskRuntimeProjection,
	escalated: boolean,
	signal?: AbortSignal,
): Promise<ObjectiveTerminalResult | undefined> {
	ports.assertCurrent();
	const independent =
		escalated || route.route === "review" || route.reason_codes.includes(INDEPENDENT_VERIFICATION_REASON_CODE);
	const root = independent ? undefined : ports.deps.rootExecutor;
	const runRoot = async (executor: NonNullable<typeof root>, replan?: readonly string[]): Promise<undefined> => {
		signal?.throwIfAborted();
		ports.assertCurrent();
		const admitted: ObjectiveRoute = replan
			? {
					...route,
					route: "replan",
					target_requirement_ids: [],
					reason_codes: ["executor_scope_replan_required", ...replan],
				}
			: route;
		await executeWithRouteAdmission(executor, admitted, signal, () =>
			ports.noteExecutor(replan ? SCOPE_REPLAN_EXECUTOR : "root"),
		);
		return undefined;
	};
	const dispatcher = escalated
		? ports.deps.workerDispatcher?.dispatchEscalated
		: ports.deps.workerDispatcher?.dispatch;
	const unavailable = async (reasonCodes: readonly string[]): Promise<ObjectiveTerminalResult | undefined> => {
		ports.assertCurrent();
		if (root) return runRoot(root);
		const refused =
			ports.deps.runtime.recordExecutorRefusal?.(objectiveId, route, reasonCodes) ??
			(await ports.refuse(reasonCodes));
		if (refused.reasonCodes.includes("executor_scope_replan_required") && ports.deps.rootExecutor)
			await runRoot(ports.deps.rootExecutor, reasonCodes);
		return refused;
	};
	if (isWaitRecoveryRoute(route))
		return root ? runRoot(root) : unavailable(["missing_required_executor:rootExecutor"]);
	if (
		root &&
		(!dispatcher ||
			!ports.deps.chooseExecutor ||
			route.reason_codes.includes(SAME_LANE_VERIFICATION_RECOVERY_REASON_CODE) ||
			route.reason_codes.includes("requirement_prerequisites_unmet") ||
			(ports.deps.expertSelector
				? ports.deps.chooseExecutor(route, "any") === "root"
				: ports.deps.chooseExecutor(route) === "root"))
	)
		return runRoot(root);
	if (!dispatcher)
		return unavailable([
			`missing_required_executor:workerDispatcher.${escalated ? "dispatchEscalated" : "dispatch"}`,
		]);

	const selector = ports.deps.expertSelector;
	let reservation: ExpertReservation | undefined;
	const taskId = `${objectiveId}-${escalated ? "escalate" : route.route}-${ports.cycle}`;
	if (selector) {
		const priorAttempts = Object.values(runtime.attempts).filter(
			(attempt) => runtime.tasks[attempt.taskId]?.task.objectiveId === objectiveId,
		);
		const consequence = escalated
			? "critical"
			: route.route === "verify" || route.route === "review"
				? "high"
				: "medium";
		const request = buildWorkerCapabilityRequest({
			objectiveId,
			taskId,
			route,
			consequence,
			decisionSignals: {
				capabilityEscalationRequired: escalated,
				independentWorkerRequired:
					route.route === "review" || route.reason_codes.includes(INDEPENDENT_VERIFICATION_REASON_CODE),
			},
			priorAttempts,
		});
		try {
			// System One judges the category from the objective's own words; the ranking only falls back.
			const objectiveRecord = runtime.objectives[objectiveId]?.objective;
			const plan = await selector.plan(request, {
				signal,
				requestText: [objectiveRecord?.title, objectiveRecord?.description, route.route].filter(Boolean).join("\n"),
			});
			ports.assertCurrent();
			signal?.throwIfAborted();
			const { provider, model_id: modelId } = plan.primary;
			if (root && (ports.deps.chooseExecutor?.(route, { provider, modelId }) ?? "root") === "root")
				return runRoot(root);
			reservation = await selector.reserve(request, plan, signal);
		} catch (error) {
			if (!(error instanceof NoEligibleExpertError)) throw error;
			const rejected = new Set(error.rejectedCandidates.flatMap((candidate) => candidate.reasonCodes));
			return unavailable(["no_eligible_expert", ...rejected]);
		}
	}
	const binding = reservation?.primary;
	let responsibilityStatement: ResponsibilityStatement | undefined;
	const preAttemptIds = new Set(Object.keys(runtime.attempts));
	const admission = await executeObjectiveWorker(
		async (admit) => {
			ports.assertCurrent();
			signal?.throwIfAborted();
			// FC-040: Pre-implementation responsibility guard before material write

			if (route.route === "implement" && ports.deps.responsibilityController) {
				responsibilityStatement = {
					statement: `Implementation for ${objectiveId} (${route.route})`,
					targetLocation: `packages/coding-agent/src/core/${objectiveId}`,
				};
				await ports.deps.responsibilityController.preImplementation({
					objectiveId,
					taskId,
					proposed: responsibilityStatement,
					signal,
				});
			}

			ports.assertCurrent();
			signal?.throwIfAborted();
			return dispatcher(route, signal, binding, admit);
		},
		() => ports.noteExecutor(escalated ? "worker:escalated" : "worker"),
		() => {
			if (reservation) selector!.release(reservation);
		},
	);
	ports.assertCurrent();
	const executor = escalated ? "worker:escalated" : "worker";
	const buildObligation = (pendingStart: boolean): PendingResponsibilityCheck | undefined => {
		if (route.route !== "implement" || !ports.deps.responsibilityController || !responsibilityStatement) {
			return undefined;
		}
		return {
			obligationId: `${objectiveId}:${route.cycle_id}:${executor}`,
			objectiveId,
			taskId,
			...(admission.taskId ? { durableTaskId: admission.taskId } : {}),
			...(admission.attemptId ? { attemptId: admission.attemptId } : {}),
			cycleId: route.cycle_id,
			executor,
			responsibility: responsibilityStatement,
			preAttemptIds,
			pendingStart,
		};
	};
	if (!admission.started) {
		if (admission.pending) {
			await ports.noteExecutor(PENDING_WORKER_EXECUTOR);
			const obligation = buildObligation(true);
			if (obligation) {
				ports.pendingResponsibilityChecks?.set(obligation.obligationId, obligation);
				ports.persistPendingResponsibilityChecks?.();
				if (admission.settled) {
					const markSettled = (value?: unknown) => {
						const rec =
							value &&
							typeof value === "object" &&
							"record" in value &&
							value.record &&
							typeof value.record === "object"
								? value.record
								: value;
						const started =
							rec !== null &&
							typeof rec === "object" &&
							"firstStartedAt" in rec &&
							typeof rec.firstStartedAt === "string" &&
							rec.firstStartedAt.length > 0;
						if (!started) {
							obligation.settledWithoutStart = true;
							ports.persistPendingResponsibilityChecks?.();
						}
					};
					void admission.settled.then(markSettled, () => markSettled());
				}
			}
			return;
		}
		return unavailable(["worker_admission_refused", admission.reason]);
	}
	if (binding) ports.noteBinding(taskId, binding);

	// FC-041: Post-mutation responsibility guard before task acceptance
	const obligation = buildObligation(false);
	if (obligation) {
		ports.pendingResponsibilityChecks?.set(obligation.obligationId, obligation);
		ports.persistPendingResponsibilityChecks?.();
		const afterDispatch = await ports.deps.runtime.reconcileObjective(objectiveId);
		ports.assertCurrent();
		const settled = collectMatchingSettledAttempts(afterDispatch, obligation);
		if (settled.length > 0) {
			await runPostMutationGuard(ports, {
				objectiveId,
				taskId: obligation.taskId,
				responsibility: obligation.responsibility,
				attempts: settled,
				signal,
			});
			ports.pendingResponsibilityChecks?.delete(obligation.obligationId);
			ports.persistPendingResponsibilityChecks?.();
		}
	}
	return undefined;
}
