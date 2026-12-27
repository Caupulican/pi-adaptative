/** Chooses an eligible executor for an objective route and owns the worker admission and release. */
import { harnessLog } from "../../kernel/harness-log.ts";
import type { RunningAttemptWaitOutcome } from "../../kernel/session-contracts.ts";
import { writeFileAtomicSync } from "../../kernel/storage/atomic-file.ts";
import { readBoundedTextFileSync } from "../../kernel/storage/bounded-file.ts";
import { pathContains } from "../../kernel/utils/paths.ts";
import { canonicalizePath, resolvePath } from "../../utils/paths.ts";
import type { SpecialistNeed } from "../adaptive/index.ts";
import type { ExecutionCharter } from "../autonomy/execution-charter.ts";
import type { ResponsibilityStatement } from "../dedup/index.ts";
import { type ExpertBinding, NoEligibleExpertError } from "../expert-routing/contracts.ts";
import { buildWorkerCapabilityRequest } from "../expert-routing/request-builder.ts";
import type { ExpertReservation } from "../expert-routing/service.ts";
import type { WorkerResultContract } from "../orchestration/contracts.ts";
import {
	type AttemptRuntimeState,
	type TaskRuntimeProjection,
	terminalAttemptStatus,
	terminalTaskStatus,
} from "../orchestration/task-runtime-state.ts";
import { ObjectiveExecutionInterruptedError } from "./current-objective-execution.ts";
import type { DeliveryTerminalStatus } from "./delivery-bundle.ts";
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

export const PENDING_RESPONSIBILITY_MAX_BYTES = 256 * 1024;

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
	readonly supersededAttemptIds?: ReadonlySet<string>;
	readonly executionObserved?: boolean;
	readonly pendingStart: boolean;
	explicitlyRefused?: boolean;
}

export type PendingResponsibilityLoadResult =
	| { readonly ok: true; readonly entries: PendingResponsibilityCheck[] }
	| { readonly ok: false; readonly reason: string };

export interface PendingResponsibilityStore {
	load(): PendingResponsibilityLoadResult;
	save(entries: readonly PendingResponsibilityCheck[]): void;
}

export function createFilePendingResponsibilityStore(filePath: string): PendingResponsibilityStore {
	return {
		load() {
			let raw: string;
			try {
				raw = readBoundedTextFileSync(
					filePath,
					PENDING_RESPONSIBILITY_MAX_BYTES,
					"Pending responsibility obligations",
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
					return { ok: true, entries: [] };
				}
				return {
					ok: false,
					reason: error instanceof Error ? error.message : String(error),
				};
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw);
			} catch {
				return { ok: false, reason: "pending_responsibility_store_invalid_json" };
			}
			if (!Array.isArray(parsed)) {
				return { ok: false, reason: "pending_responsibility_store_not_array" };
			}
			const seenIds = new Set<string>();
			const entries: PendingResponsibilityCheck[] = [];
			for (const item of parsed) {
				if (!item || typeof item !== "object" || Array.isArray(item)) {
					return { ok: false, reason: "pending_responsibility_store_malformed_entry" };
				}
				const entry = item as Record<string, unknown>;
				if (
					typeof entry.obligationId !== "string" ||
					!entry.obligationId ||
					typeof entry.objectiveId !== "string" ||
					!entry.objectiveId ||
					typeof entry.taskId !== "string" ||
					!entry.taskId ||
					typeof entry.cycleId !== "string" ||
					!entry.cycleId ||
					typeof entry.executor !== "string" ||
					!entry.executor ||
					!entry.responsibility ||
					typeof entry.responsibility !== "object" ||
					Array.isArray(entry.responsibility)
				) {
					return { ok: false, reason: "pending_responsibility_store_malformed_entry" };
				}
				if (entry.durableTaskId !== undefined && typeof entry.durableTaskId !== "string") {
					return { ok: false, reason: "pending_responsibility_store_malformed_entry" };
				}
				if (entry.attemptId !== undefined && typeof entry.attemptId !== "string") {
					return { ok: false, reason: "pending_responsibility_store_malformed_entry" };
				}
				if (entry.pendingStart !== undefined && typeof entry.pendingStart !== "boolean") {
					return { ok: false, reason: "pending_responsibility_store_malformed_entry" };
				}
				if (entry.explicitlyRefused !== undefined && typeof entry.explicitlyRefused !== "boolean") {
					return { ok: false, reason: "pending_responsibility_store_malformed_entry" };
				}
				if (
					entry.preAttemptIds !== undefined &&
					(!Array.isArray(entry.preAttemptIds) || entry.preAttemptIds.some((id) => typeof id !== "string"))
				) {
					return { ok: false, reason: "pending_responsibility_store_malformed_entry" };
				}
				if (
					entry.supersededAttemptIds !== undefined &&
					(!Array.isArray(entry.supersededAttemptIds) ||
						entry.supersededAttemptIds.some((id) => typeof id !== "string"))
				) {
					return { ok: false, reason: "pending_responsibility_store_malformed_entry" };
				}
				if (entry.executionObserved !== undefined && typeof entry.executionObserved !== "boolean") {
					return { ok: false, reason: "pending_responsibility_store_malformed_entry" };
				}
				if (seenIds.has(entry.obligationId)) {
					return { ok: false, reason: "pending_responsibility_store_duplicate_id" };
				}
				seenIds.add(entry.obligationId);
				const resp = entry.responsibility as Record<string, unknown>;
				if (typeof resp.statement !== "string" || typeof resp.targetLocation !== "string") {
					return { ok: false, reason: "pending_responsibility_store_malformed_entry" };
				}
				const preAttemptIds = Array.isArray(entry.preAttemptIds)
					? new Set(entry.preAttemptIds as string[])
					: new Set<string>();
				const supersededAttemptIds = Array.isArray(entry.supersededAttemptIds)
					? new Set(entry.supersededAttemptIds as string[])
					: undefined;
				entries.push({
					obligationId: entry.obligationId,
					objectiveId: entry.objectiveId,
					taskId: entry.taskId,
					...(typeof entry.durableTaskId === "string" ? { durableTaskId: entry.durableTaskId } : {}),
					...(typeof entry.attemptId === "string" ? { attemptId: entry.attemptId } : {}),
					cycleId: entry.cycleId,
					executor: entry.executor,
					responsibility: { statement: resp.statement, targetLocation: resp.targetLocation },
					preAttemptIds,
					...(supersededAttemptIds !== undefined ? { supersededAttemptIds } : {}),
					...(entry.executionObserved === true ? { executionObserved: true } : {}),
					pendingStart: entry.pendingStart === true,
					...(entry.explicitlyRefused === true ? { explicitlyRefused: true } : {}),
				});
			}
			return { ok: true, entries };
		},
		save(entries) {
			const payload = JSON.stringify(
				entries.map((entry) => {
					const { supersededAttemptIds, executionObserved, ...rest } = entry;
					return {
						...rest,
						preAttemptIds: [...entry.preAttemptIds],
						...(supersededAttemptIds !== undefined ? { supersededAttemptIds: [...supersededAttemptIds] } : {}),
						...(executionObserved === true ? { executionObserved: true } : {}),
					};
				}),
			);
			if (Buffer.byteLength(payload, "utf8") > PENDING_RESPONSIBILITY_MAX_BYTES) {
				throw new Error("pending_responsibility_store_overflow");
			}
			writeFileAtomicSync(filePath, payload);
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

type ObligationIdentity = Pick<
	PendingResponsibilityCheck,
	| "objectiveId"
	| "taskId"
	| "durableTaskId"
	| "attemptId"
	| "cycleId"
	| "executor"
	| "preAttemptIds"
	| "supersededAttemptIds"
>;

function attemptHasForeignOrigin(attempt: AttemptRuntimeState, obligation: ObligationIdentity): boolean {
	const origin = attempt.dispatch?.objectiveRouteOrigin;
	return Boolean(
		origin &&
			(origin.objectiveId !== obligation.objectiveId ||
				origin.cycleId !== obligation.cycleId ||
				(origin.executor && origin.executor !== obligation.executor)),
	);
}

function attemptMatchesRouteOrigin(attempt: AttemptRuntimeState, obligation: ObligationIdentity): boolean {
	if (attempt.result && attempt.result.objectiveId !== obligation.objectiveId) return false;
	const origin = attempt.dispatch?.objectiveRouteOrigin;
	return Boolean(
		origin &&
			origin.objectiveId === obligation.objectiveId &&
			origin.cycleId === obligation.cycleId &&
			(!origin.executor || origin.executor === obligation.executor),
	);
}

function attemptMatchesOrigin(attempt: AttemptRuntimeState, obligation: ObligationIdentity): boolean {
	if (obligation.preAttemptIds.has(attempt.attemptId)) return false;
	if (obligation.supersededAttemptIds?.has(attempt.attemptId)) return false;
	return attemptMatchesRouteOrigin(attempt, obligation);
}

function isResultlessExpiredAttempt(attempt: AttemptRuntimeState): boolean {
	return attempt.status === "expired" && attempt.result === undefined;
}

function attemptMatchesObligation(attempt: AttemptRuntimeState, obligation: ObligationIdentity): boolean {
	if (obligation.preAttemptIds.has(attempt.attemptId)) return false;
	if (obligation.supersededAttemptIds?.has(attempt.attemptId)) return false;
	if (attempt.result && attempt.result.objectiveId !== obligation.objectiveId) return false;
	if (obligation.attemptId && attempt.attemptId !== obligation.attemptId) return false;
	if (obligation.durableTaskId && attempt.taskId !== obligation.durableTaskId) return false;
	if (attemptHasForeignOrigin(attempt, obligation)) return false;
	if (obligation.attemptId) return attempt.attemptId === obligation.attemptId;
	if (attempt.dispatch?.objectiveRouteOrigin) return true;
	if (obligation.durableTaskId) return attempt.taskId === obligation.durableTaskId;
	return attempt.taskId === obligation.taskId;
}

export function collectMatchingSettledAttempts(
	snapshot: TaskRuntimeProjection,
	obligation: ObligationIdentity,
): AttemptRuntimeState[] {
	return Object.values(snapshot.attempts).filter(
		(attempt) =>
			terminalAttemptStatus(attempt.status) &&
			attempt.result !== undefined &&
			attemptMatchesObligation(attempt, obligation),
	);
}

function hasNonTerminalWork(snapshot: TaskRuntimeProjection, obligation: ObligationIdentity): boolean {
	const durableTaskId = obligation.durableTaskId;
	for (const attempt of Object.values(snapshot.attempts)) {
		if (terminalAttemptStatus(attempt.status)) continue;
		if (attemptMatchesObligation(attempt, obligation)) return true;
		if (
			durableTaskId &&
			!obligation.preAttemptIds.has(attempt.attemptId) &&
			!obligation.supersededAttemptIds?.has(attempt.attemptId) &&
			attempt.taskId === durableTaskId
		) {
			return true;
		}
	}
	const taskId = durableTaskId ?? obligation.taskId;
	const taskStatus = snapshot.tasks[taskId]?.task.status;
	return taskStatus !== undefined && !terminalTaskStatus(taskStatus);
}

export type ObligationSettlement =
	| { readonly kind: "pending"; readonly current: PendingResponsibilityCheck }
	| { readonly kind: "cancelled_before_start"; readonly current: PendingResponsibilityCheck }
	| {
			readonly kind: "review";
			readonly current: PendingResponsibilityCheck;
			readonly attempts: AttemptRuntimeState[];
	  };

export function reconcileObligationIdentity(
	snapshot: TaskRuntimeProjection,
	obligation: PendingResponsibilityCheck,
): { readonly obligation: PendingResponsibilityCheck; readonly ambiguous: boolean } {
	let nextDurableTaskId = obligation.durableTaskId;
	const legacyPre = obligation.supersededAttemptIds === undefined && obligation.preAttemptIds.size > 0;
	if (nextDurableTaskId === undefined) {
		const taskIds = new Set<string>();
		for (const attempt of Object.values(snapshot.attempts)) {
			const matchesOrigin =
				attemptMatchesOrigin(attempt, obligation) ||
				(legacyPre &&
					obligation.preAttemptIds.has(attempt.attemptId) &&
					isResultlessExpiredAttempt(attempt) &&
					attemptMatchesRouteOrigin(attempt, obligation));
			if (matchesOrigin && attempt.taskId) taskIds.add(attempt.taskId);
		}
		if (taskIds.size > 1) return { obligation, ambiguous: true };
		if (taskIds.size === 1) nextDurableTaskId = [...taskIds][0];
	}
	let nextPreAttemptIds: ReadonlySet<string> = obligation.preAttemptIds;
	const nextSupersededAttemptIds = new Set(obligation.supersededAttemptIds);
	let nextExecutionObserved = obligation.executionObserved === true;
	if (legacyPre) {
		const migratedPreAttemptIds = new Set(obligation.preAttemptIds);
		for (const id of obligation.preAttemptIds) {
			const attempt = snapshot.attempts[id];
			if (!attempt) return { obligation, ambiguous: true };
			if (!isResultlessExpiredAttempt(attempt)) continue;
			if (attemptHasForeignOrigin(attempt, obligation)) continue;
			if (attemptMatchesRouteOrigin(attempt, obligation)) {
				if (nextDurableTaskId !== undefined && attempt.taskId !== nextDurableTaskId) {
					return { obligation, ambiguous: true };
				}
				migratedPreAttemptIds.delete(id);
				nextSupersededAttemptIds.add(id);
				nextDurableTaskId = nextDurableTaskId ?? (attempt.taskId || undefined);
				if (attemptHadExecutionEvidence(attempt)) nextExecutionObserved = true;
				continue;
			}
			if (nextDurableTaskId !== undefined) {
				if (attempt.taskId === nextDurableTaskId) {
					migratedPreAttemptIds.delete(id);
					nextSupersededAttemptIds.add(id);
					if (attemptHadExecutionEvidence(attempt)) nextExecutionObserved = true;
				}
				continue;
			}
			if (attempt.taskId === obligation.taskId) {
				migratedPreAttemptIds.delete(id);
				nextSupersededAttemptIds.add(id);
				if (attemptHadExecutionEvidence(attempt)) nextExecutionObserved = true;
				continue;
			}
			const attemptTask = snapshot.tasks[attempt.taskId];
			if (!attemptTask || attemptTask.task.objectiveId === obligation.objectiveId) {
				return { obligation, ambiguous: true };
			}
		}
		nextPreAttemptIds = migratedPreAttemptIds;
	}
	let clearAttemptId = false;
	const working: ObligationIdentity = {
		...obligation,
		...(nextDurableTaskId !== undefined ? { durableTaskId: nextDurableTaskId } : {}),
		preAttemptIds: nextPreAttemptIds,
		supersededAttemptIds: nextSupersededAttemptIds,
	};
	if (obligation.attemptId !== undefined) {
		const pinned = snapshot.attempts[obligation.attemptId];
		if (pinned && attemptMatchesObligation(pinned, working)) {
			if (isResultlessExpiredAttempt(pinned)) {
				nextSupersededAttemptIds.add(pinned.attemptId);
				if (attemptHadExecutionEvidence(pinned)) nextExecutionObserved = true;
				clearAttemptId = true;
				nextDurableTaskId = nextDurableTaskId ?? (pinned.taskId || undefined);
			} else if (pinned.status === "partial" || pinned.status === "blocked" || pinned.status === "failed") {
				clearAttemptId = true;
				nextDurableTaskId = nextDurableTaskId ?? (pinned.taskId || undefined);
			}
		}
	}
	const {
		attemptId: _dropped,
		supersededAttemptIds: _droppedSuperseded,
		executionObserved: _droppedObserved,
		...rest
	} = obligation;
	const hasSupersededField = (): boolean =>
		obligation.supersededAttemptIds !== undefined || legacyPre || nextSupersededAttemptIds.size > 0;
	const buildObligation = (withObserved: boolean): PendingResponsibilityCheck => ({
		...rest,
		...(!clearAttemptId && obligation.attemptId !== undefined ? { attemptId: obligation.attemptId } : {}),
		...(nextDurableTaskId !== undefined ? { durableTaskId: nextDurableTaskId } : {}),
		preAttemptIds: nextPreAttemptIds,
		...(hasSupersededField() ? { supersededAttemptIds: nextSupersededAttemptIds } : {}),
		...(withObserved && nextExecutionObserved ? { executionObserved: true } : {}),
	});
	const postPin: ObligationIdentity = buildObligation(false);
	let sharedTaskId: string | null | undefined;
	for (const attempt of Object.values(snapshot.attempts)) {
		if (!attemptMatchesObligation(attempt, postPin)) continue;
		if (isResultlessExpiredAttempt(attempt)) {
			nextSupersededAttemptIds.add(attempt.attemptId);
			if (attemptHadExecutionEvidence(attempt)) nextExecutionObserved = true;
			if (sharedTaskId === undefined) sharedTaskId = attempt.taskId || null;
			else if (sharedTaskId !== attempt.taskId) sharedTaskId = null;
		}
	}
	if (nextDurableTaskId === undefined && typeof sharedTaskId === "string") nextDurableTaskId = sharedTaskId;
	if (
		!clearAttemptId &&
		nextDurableTaskId === obligation.durableTaskId &&
		nextPreAttemptIds.size === obligation.preAttemptIds.size &&
		nextSupersededAttemptIds.size === (obligation.supersededAttemptIds?.size ?? 0) &&
		hasSupersededField() === (obligation.supersededAttemptIds !== undefined) &&
		nextExecutionObserved === (obligation.executionObserved === true)
	) {
		return { obligation, ambiguous: false };
	}
	return { ambiguous: false, obligation: buildObligation(true) };
}

function attemptHadExecutionEvidence(attempt: AttemptRuntimeState): boolean {
	return (
		attempt.lease !== undefined ||
		attempt.executionStartedAt !== undefined ||
		attempt.firstStartedAt !== undefined ||
		(attempt.checkpointIds?.length ?? 0) > 0 ||
		attempt.usageAccounting !== undefined ||
		(attempt.parentWrites !== undefined && Object.keys(attempt.parentWrites).length > 0)
	);
}

function isCancelledBeforeLeaseOrStart(attempt: AttemptRuntimeState): boolean {
	return attempt.status === "cancelled" && attempt.result === undefined && !attemptHadExecutionEvidence(attempt);
}

function isDurablyCancelledBeforeStartZeroAttempts(
	snapshot: TaskRuntimeProjection,
	obligation: PendingResponsibilityCheck,
): boolean {
	if (obligation.executionObserved === true || (obligation.supersededAttemptIds?.size ?? 0) > 0) return false;
	if (obligation.explicitlyRefused === true) return true;
	if (obligation.durableTaskId) {
		const task = snapshot.tasks[obligation.durableTaskId];
		const taskStatus = task?.task.status;
		if (
			task &&
			(taskStatus === "cancelled" || taskStatus === "failed") &&
			task.attemptIds.length === 0 &&
			!Object.values(snapshot.attempts).some((attempt) => attempt.taskId === obligation.durableTaskId)
		) {
			return true;
		}
	}
	return false;
}

function buildDurableAttemptOrder(
	snapshot: TaskRuntimeProjection,
	obligation: PendingResponsibilityCheck,
): Map<string, number> {
	const attemptOrder = new Map<string, number>();
	const taskId = obligation.durableTaskId ?? obligation.taskId;
	const orderedIds = snapshot.tasks[taskId]?.attemptIds ?? Object.keys(snapshot.attempts);
	for (let i = 0; i < orderedIds.length; i++) {
		const id = orderedIds[i];
		if (!attemptOrder.has(id)) attemptOrder.set(id, i);
	}
	return attemptOrder;
}

export function evaluateObligationSettlement(
	snapshot: TaskRuntimeProjection,
	obligation: PendingResponsibilityCheck,
): ObligationSettlement {
	const reconciled = reconcileObligationIdentity(snapshot, obligation);
	const current = reconciled.obligation;
	if (reconciled.ambiguous || hasNonTerminalWork(snapshot, current)) return { kind: "pending", current };
	const relevantAttempts = Object.values(snapshot.attempts).filter((attempt) => {
		if (current.preAttemptIds.has(attempt.attemptId)) return false;
		if (current.supersededAttemptIds?.has(attempt.attemptId)) return false;
		if (attemptMatchesObligation(attempt, current)) return true;
		return (
			current.durableTaskId !== undefined &&
			attempt.taskId === current.durableTaskId &&
			!attemptHasForeignOrigin(attempt, current)
		);
	});
	const startedExpiryIds = [...(current.supersededAttemptIds ?? [])].filter((id) => {
		const attempt = snapshot.attempts[id];
		return !attempt || attemptHadExecutionEvidence(attempt);
	});
	const hasExecutionEvidence = current.executionObserved === true || startedExpiryIds.length > 0;
	const reviewable: AttemptRuntimeState[] = [];
	for (const attempt of relevantAttempts) {
		if (terminalAttemptStatus(attempt.status) && attempt.result !== undefined) {
			if (attempt.result.objectiveId !== current.objectiveId) return { kind: "pending", current };
			reviewable.push(attempt);
		} else if (!isCancelledBeforeLeaseOrStart(attempt)) {
			return { kind: "pending", current };
		}
	}
	if (reviewable.length > 0) {
		if (hasExecutionEvidence) {
			const attemptOrder = buildDurableAttemptOrder(snapshot, current);
			let lastStartedExpiryIndex = -1;
			for (const id of startedExpiryIds) {
				const index = attemptOrder.get(id);
				if (index === undefined) return { kind: "pending", current };
				if (index > lastStartedExpiryIndex) lastStartedExpiryIndex = index;
			}
			if (
				startedExpiryIds.length === 0 ||
				!reviewable.some((attempt) => (attemptOrder.get(attempt.attemptId) ?? -1) > lastStartedExpiryIndex)
			) {
				return { kind: "pending", current };
			}
		}
		return { kind: "review", current, attempts: reviewable };
	}
	if (
		!hasExecutionEvidence &&
		(relevantAttempts.length > 0 || isDurablyCancelledBeforeStartZeroAttempts(snapshot, current))
	) {
		return { kind: "cancelled_before_start", current };
	}
	return { kind: "pending", current };
}

export function hasMatchingAttemptForObligation(
	snapshot: TaskRuntimeProjection,
	obligation: ObligationIdentity,
): boolean {
	return Object.values(snapshot.attempts).some((attempt) => attemptMatchesObligation(attempt, obligation));
}

export function isDurablyCancelledBeforeStart(
	snapshot: TaskRuntimeProjection,
	obligation: PendingResponsibilityCheck,
): boolean {
	return evaluateObligationSettlement(snapshot, obligation).kind === "cancelled_before_start";
}

export async function flushPendingResponsibilityObligations(
	ports: Pick<RouteExecutionPorts, "deps" | "pendingResponsibilityChecks" | "persistPendingResponsibilityChecks">,
	objectiveId: string,
	runtime: TaskRuntimeProjection,
	signal?: AbortSignal,
): Promise<{ unresolvedCount: number }> {
	const checks = ports.pendingResponsibilityChecks;
	if (!checks) return { unresolvedCount: 0 };
	let unresolvedCount = 0;
	for (const pending of [...checks.values()]) {
		if (pending.objectiveId !== objectiveId) continue;
		const settlement = evaluateObligationSettlement(runtime, pending);
		if (settlement.current !== pending) {
			checks.set(settlement.current.obligationId, settlement.current);
			ports.persistPendingResponsibilityChecks?.();
		}
		if (!ports.deps.responsibilityController) {
			unresolvedCount++;
			continue;
		}
		if (settlement.kind === "review") {
			await runPostMutationGuard(
				{ deps: ports.deps },
				{
					objectiveId,
					taskId: settlement.current.taskId,
					responsibility: settlement.current.responsibility,
					attempts: settlement.attempts,
					signal,
				},
			);
			checks.delete(settlement.current.obligationId);
			ports.persistPendingResponsibilityChecks?.();
		} else if (settlement.kind === "cancelled_before_start") {
			checks.delete(settlement.current.obligationId);
			ports.persistPendingResponsibilityChecks?.();
		} else {
			unresolvedCount++;
		}
	}
	return { unresolvedCount };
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
	if (!controller) throw new Error("pending_responsibility_checker_unavailable");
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

export function unsuccessfulDeliveryStatus(
	status: ObjectiveTerminalResult["status"],
): Exclude<DeliveryTerminalStatus, "complete"> {
	switch (status) {
		case "blocked":
			return "blocked_external";
		case "incomplete":
		case "cancelled":
		case "budget_exhausted":
		case "semantic_gate_unavailable":
			return status;
		default:
			return "unrecoverable";
	}
}

export async function runObjectiveSpecialistExecution(
	ports: {
		deps: Pick<
			ObjectiveExecutionControllerDeps,
			"workerDispatcher" | "expertSelector" | "specialistSynthesis" | "systemOne"
		>;
		cycle: number;
		assertCurrent(): void;
		noteExecutor(executor: string): Promise<void>;
	},
	route: ObjectiveRoute,
	need: SpecialistNeed,
	charter: ExecutionCharter | undefined,
	signal?: AbortSignal,
	evidenceRevision?: number,
): Promise<WorkerResultContract | undefined> {
	const objectiveId = route.objective_id;
	ports.assertCurrent();
	const { workerDispatcher, expertSelector, specialistSynthesis } = ports.deps;
	if (!workerDispatcher?.dispatchSpecialist || !expertSelector || !specialistSynthesis)
		throw new Error("Specialist execution requires synthesis, expert admission and a specialist dispatcher.");
	const { request, selection, ...specialist } = await specialistSynthesis.resolveOrCreate({
		objectiveId,
		taskId: `${objectiveId}-spec-${ports.cycle}`,
		need,
		charter,
		signal,
	});
	ports.assertCurrent();
	const reservation = await expertSelector.reserve(request, selection, signal);
	const workerResult = await executeObjectiveSpecialist(
		(admit) => {
			ports.assertCurrent();
			return workerDispatcher.dispatchSpecialist!({ route, onStarted: admit, objectiveId, specialist, signal });
		},
		(executor) => ports.noteExecutor(executor),
		() => expertSelector.release(reservation),
	);
	ports.assertCurrent();
	if (workerResult) {
		if (workerResult.objectiveId !== objectiveId)
			throw new Error("Specialist returned evidence for a different objective.");
		const normalizedEvidence = {
			resultId: workerResult.resultId,
			status: workerResult.status,
			summary: workerResult.summary,
			artifacts: workerResult.artifacts,
			changedFiles: workerResult.artifacts.map((a) => a.uri),
			toolCalls: workerResult.usage.toolCalls,
			usage: workerResult.usage,
			modelBinding: specialist.expert,
		};
		await ports.deps.systemOne?.recordHostEvidence?.(normalizedEvidence);
		ports.assertCurrent();
		await specialistSynthesis.evaluateEffectiveness(specialist, normalizedEvidence, {
			objectiveId,
			taskId: workerResult.taskId,
			evidenceRevision,
		});
	}
	return workerResult;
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
	const executor = escalated ? "worker:escalated" : "worker";
	const binding = reservation?.primary;
	let responsibilityStatement: ResponsibilityStatement | undefined;
	const preAttemptIds = new Set(
		Object.entries(runtime.attempts)
			.filter(([, attempt]) => {
				const task = runtime.tasks[attempt.taskId];
				return attempt.result?.objectiveId === objectiveId || task?.task.objectiveId === objectiveId || !task;
			})
			.map(([attemptId]) => attemptId),
	);
	let prePersistedObligation: PendingResponsibilityCheck | undefined;
	const buildObligation = (
		pendingStart: boolean,
		admission?: WorkerRouteAdmission,
	): PendingResponsibilityCheck | undefined => {
		if (route.route !== "implement" || !ports.deps.responsibilityController || !responsibilityStatement) {
			return undefined;
		}
		return {
			obligationId: `${objectiveId}:${route.cycle_id}:${executor}`,
			objectiveId,
			taskId,
			...(admission?.taskId ? { durableTaskId: admission.taskId } : {}),
			...(admission?.attemptId ? { attemptId: admission.attemptId } : {}),
			cycleId: route.cycle_id,
			executor,
			responsibility: responsibilityStatement,
			preAttemptIds,
			supersededAttemptIds: new Set<string>(),
			pendingStart,
		};
	};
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
				ports.assertCurrent();
				signal?.throwIfAborted();
				prePersistedObligation = buildObligation(true);
				if (prePersistedObligation) {
					ports.pendingResponsibilityChecks?.set(prePersistedObligation.obligationId, prePersistedObligation);
					ports.persistPendingResponsibilityChecks?.();
				}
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
	if (!admission.started) {
		if (admission.pending) {
			await ports.noteExecutor(PENDING_WORKER_EXECUTOR);
			const obligation = buildObligation(true, admission);
			if (obligation) {
				ports.pendingResponsibilityChecks?.set(obligation.obligationId, obligation);
				ports.persistPendingResponsibilityChecks?.();
			}
			return;
		}
		if (prePersistedObligation) {
			const updated: PendingResponsibilityCheck = {
				...prePersistedObligation,
				...(admission.taskId ? { durableTaskId: admission.taskId } : {}),
				...(admission.attemptId ? { attemptId: admission.attemptId } : {}),
			};
			const afterRefusal = await ports.deps.runtime.reconcileObjective(objectiveId);
			ports.assertCurrent();
			if (!hasMatchingAttemptForObligation(afterRefusal, updated)) {
				updated.explicitlyRefused = true;
				ports.pendingResponsibilityChecks?.delete(updated.obligationId);
			} else {
				ports.pendingResponsibilityChecks?.set(updated.obligationId, updated);
			}
			ports.persistPendingResponsibilityChecks?.();
		}
		return unavailable(["worker_admission_refused", admission.reason]);
	}
	if (binding) ports.noteBinding(taskId, binding);

	// FC-041: Post-mutation responsibility guard before task acceptance
	const obligation = buildObligation(false, admission);
	if (obligation) {
		ports.pendingResponsibilityChecks?.set(obligation.obligationId, obligation);
		ports.persistPendingResponsibilityChecks?.();
		const afterDispatch = await ports.deps.runtime.reconcileObjective(objectiveId);
		ports.assertCurrent();
		const settlement = evaluateObligationSettlement(afterDispatch, obligation);
		if (settlement.current !== obligation) {
			ports.pendingResponsibilityChecks?.set(settlement.current.obligationId, settlement.current);
			ports.persistPendingResponsibilityChecks?.();
		}
		if (settlement.kind === "review") {
			await runPostMutationGuard(ports, {
				objectiveId,
				taskId: settlement.current.taskId,
				responsibility: settlement.current.responsibility,
				attempts: settlement.attempts,
				signal,
			});
			ports.pendingResponsibilityChecks?.delete(settlement.current.obligationId);
			ports.persistPendingResponsibilityChecks?.();
		} else if (settlement.kind === "cancelled_before_start") {
			ports.pendingResponsibilityChecks?.delete(settlement.current.obligationId);
			ports.persistPendingResponsibilityChecks?.();
		}
	}
	return undefined;
}
