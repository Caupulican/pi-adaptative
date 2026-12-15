/** Goal-scoped write authority for worker admission and reuse. */
import { isPathWithinScope } from "../autonomy/path-scope.ts";
import {
	HARNESS_CAPABILITIES,
	type OrchestrationDispatchRequest,
	type WorkerExecutionContract,
} from "../orchestration/contracts.ts";
import { isLeaderDelegationObjectiveId } from "../orchestration/delegation-ledger.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import { normalizeProjectPath } from "./leader-delegation.ts";
import { readDelegations } from "./leader-delegation-ledger.ts";
import { adaptiveProfileId } from "./worker-authority-resolver.ts";
import type { WorkerDelegationRequest } from "./worker-delegation-request.ts";
import { intersectPathScopes, resolveWorkerWorkspacePath } from "./worker-machine-scope.ts";
import {
	toolUnderShellLine,
	type WorkerCeiling,
	type WorkerHostScope,
	type WorkerParentCeiling,
} from "./worker-parent-ceiling.ts";
import type { ResolvedWorkerProfile } from "./worker-profile-resolver.ts";

/** Freshly validated lane placement for projecting a goal's project-relative roots. */
export interface WorkerGoalLanePlacement {
	goalLaneOf(
		directory: string,
		sessionCwd: string,
	): ((entry: string) => string) | { readonly unplaced: string } | undefined;
}

function rootsAt(
	roots: readonly string[],
	cwd: string,
	directory: string | undefined,
	lanes: WorkerGoalLanePlacement | undefined,
): readonly string[] | undefined {
	if (!directory) return undefined;
	if (!lanes) return isPathWithinScope(directory, cwd) ? roots : undefined;
	const move = lanes.goalLaneOf(directory, cwd);
	return typeof move === "function" ? roots.map(move) : move === undefined ? roots : undefined;
}

/** Undefined means no valid running delegation; [] means a valid read-only goal. */
export function goalWorkerWriteRoots(
	snapshot: TaskRuntimeProjection,
	objectiveId: string,
	cwd: string,
): readonly string[] | undefined {
	return goalRoots(snapshot, objectiveId, cwd, false);
}

function goalRoots(
	snapshot: TaskRuntimeProjection,
	objectiveId: string,
	cwd: string,
	queued: boolean,
): readonly string[] | undefined {
	const goal = readDelegations(snapshot).find(
		(record) =>
			record.objectiveId === objectiveId && (record.state === "running" || (queued && record.state === "queued")),
	);
	if (!goal) return undefined;
	const envelope = goal.charter.envelope;
	if (!envelope.leaderMayWrite || !envelope.capabilities.includes("write")) return [];
	if (envelope.writePaths.some((path) => path.includes("\0"))) return undefined;
	const normalized = envelope.writePaths.map(normalizeProjectPath);
	if (normalized.length === 0 || normalized.some((path) => path === undefined)) return undefined;
	return normalized.map((path) => resolveWorkerWorkspacePath(cwd, path!));
}

/** Never admit a reusable generation whose durable authority or task belongs to another goal. */
export function goalWorkerDispatchCompatible(
	snapshot: TaskRuntimeProjection,
	objectiveId: string,
	cwd: string,
	dispatch: OrchestrationDispatchRequest | undefined,
	lanes?: WorkerGoalLanePlacement,
): boolean {
	return (
		dispatch !== undefined &&
		snapshot.tasks[dispatch.taskId]?.task.objectiveId === objectiveId &&
		goalWorkerContractCompatible(snapshot, objectiveId, cwd, dispatch.executionContract, lanes)
	);
}

export function goalWorkerContractCompatible(
	snapshot: TaskRuntimeProjection,
	objectiveId: string,
	cwd: string,
	contract: WorkerExecutionContract | undefined,
	lanes?: WorkerGoalLanePlacement,
): boolean {
	const roots = goalRoots(snapshot, objectiveId, cwd, true);
	if (!roots || !contract) return false;
	const ceiling = goalWorkerCeiling("unbounded", roots);
	if (ceiling === "unbounded") return false;
	return [contract.worker, ...(contract.verifier ? [contract.verifier] : [])].every((side) => {
		const projected = rootsAt(roots, cwd, side.authority.cwd, lanes);
		return (
			projected !== undefined &&
			(side.profile.readOnly === true || side.profile.shellReadOnly === true) &&
			side.authority.toolNames.every((name) => toolUnderShellLine(name, ceiling)) &&
			side.authority.writePaths.every((scope) => projected.some((root) => isPathWithinScope(scope, root))) &&
			(roots.length > 0 ||
				!side.authority.capabilities.some(
					(capability) => capability === "filesystem.write" || capability === "worktree.mutate",
				))
		);
	});
}

export function goalWorkerAdmission(
	request: WorkerDelegationRequest,
	attempt: AttemptRuntimeState | undefined,
	snapshot: TaskRuntimeProjection,
	cwd: string,
	pinned: WorkerExecutionContract | undefined,
	directory?: string,
	lanes?: WorkerGoalLanePlacement,
): { ok: true; roots?: readonly string[] } | { ok: false; skipReason: string } {
	const persisted = attempt && snapshot.tasks[attempt.taskId]?.task.objectiveId;
	const objective =
		request.delegationObjectiveId ??
		(persisted && isLeaderDelegationObjectiveId(persisted) ? persisted : undefined) ??
		(request.objectiveId && isLeaderDelegationObjectiveId(request.objectiveId) ? request.objectiveId : undefined);
	if (!objective) return { ok: true };
	const original = goalWorkerWriteRoots(snapshot, objective, cwd);
	const roots = original && rootsAt(original, cwd, directory ?? cwd, lanes);
	if (
		!roots ||
		(attempt !== undefined && persisted !== objective) ||
		(pinned && !goalWorkerContractCompatible(snapshot, objective, cwd, pinned, lanes))
	)
		return { ok: false, skipReason: "leader_goal_authority_unavailable" };
	return { ok: true, roots };
}

/** Intersect with the session ceiling; an unbounded parent still receives the goal's exact roots. */
export function goalWorkerCeiling(parent: WorkerCeiling, roots: readonly string[]): WorkerCeiling {
	const base: WorkerParentCeiling =
		parent === "unbounded"
			? { readOnly: false, shellReadOnly: false, deniedPaths: [], capabilities: HARNESS_CAPABILITIES }
			: parent;
	const writeRoots = base.writeRoots === undefined ? [...roots] : intersectPathScopes(base.writeRoots, roots);
	return { ...base, writeRoots, readOnly: base.readOnly || writeRoots.length === 0, shellReadOnly: true };
}

export function goalScopedWorkerHostScope(
	scope: WorkerHostScope,
	roots: readonly string[] | undefined,
): WorkerHostScope {
	return roots === undefined ? scope : { ...scope, parentCeiling: goalWorkerCeiling(scope.parentCeiling, roots) };
}

/** Persist the shell restriction so recovered generations cannot regain unrestricted commands. */
export function goalScopedShipment(
	shipment: ResolvedWorkerProfile,
	roots: readonly string[] | undefined,
	cwd: string,
): ResolvedWorkerProfile {
	if (roots === undefined) return shipment;
	const { shellReadOnly: _shellReadOnly, ...profile } = shipment.profile;
	const workspace = resolveWorkerWorkspacePath(cwd, profile.workspacePath ?? cwd);
	const writePaths = intersectPathScopes([workspace, ...(profile.writePaths ?? [])], roots);
	const mode = roots.length === 0 || profile.readOnly === true ? { readOnly: true } : { shellReadOnly: true };
	return {
		...shipment,
		profile: {
			...profile,
			...mode,
			writePaths,
			profileId: adaptiveProfileId({ baseProfileId: profile.profileId, writePaths, ...mode }),
		},
	};
}
