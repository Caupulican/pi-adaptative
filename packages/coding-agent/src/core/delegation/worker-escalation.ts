import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import {
	type EscalationPinnedAuthority,
	type FleetDispatch,
	type FleetRefusal,
	type FleetScheduler,
	laneSubtreeId,
} from "../fleet/fleet-types.ts";
import { currentRequirementCheckEvidence, requirementKey } from "../goals/goal-acceptance.ts";
import type { GoalState } from "../goals/goal-state.ts";
import type { HostRequirementChecks } from "../goals/session-requirement-check.ts";
import { currentWorkerRequirementAttempt } from "../goals/worker-requirement-evidence.ts";
import { sameGoalExecution } from "../objective-execution/current-objective-execution.ts";
import { nativeAgentIdForAttempt } from "../orchestration/attempt-agent-identity.ts";
import {
	ORCHESTRATION_THINKING_LEVELS,
	type OrchestrationDispatchRequest,
	type WorkerExecutionAuthorityContract,
	type WorkerProfileExecutionContract,
} from "../orchestration/contracts.ts";
import { RUNG_REFUSAL_REASONS, type RungRefusalReason } from "../orchestration/delegation-ledger.ts";
import { modelTransferSuppressesSourceEscalation } from "../orchestration/model-transfer.ts";
import type { DurableTaskRuntime } from "../orchestration/task-runtime.ts";
import type {
	TaskEscalationRecord,
	TaskRuntimeProjection,
	TaskRuntimeState,
} from "../orchestration/task-runtime-state.ts";
import { MAX_WORKER_BRIEF_CHARS } from "../orchestration/worker-brief-attachment.ts";
import type { Placement } from "../placement/placement-types.ts";
import { boundedText } from "../util/bounded-line.ts";
import { isAdaptiveProfileId } from "./worker-authority-resolver.ts";
import type { HostRequirementCheck } from "./worker-escalation-facts.ts";
import { escalationSignature } from "./worker-escalation-policy.ts";
import type { WorkerLaneIsolation } from "./worker-lane-isolation.ts";
import type { NextAction, Outcome } from "./worker-outcome-contract.ts";

/** At most 16 KiB of instructions per fleet dispatch. */

const MAX_LISTED_REQUIREMENT_CHARS = 400;
const LOCAL_PLACEMENT: Placement = { kind: "local_worker" };

/**
 * Where a worker's writes land: `"lane"` under `"worktree"` when its cwd is a worktree lane, else its cwd relative to the
 * session cwd (`"."` for the session root, or an absolute path outside it) under `"shared"`.
 */
export interface RerunPlacement {
	readonly location: string;
	readonly isolation: "shared" | "worktree";
	readonly workspaceFocused: boolean;
	readonly laneWorkspace?: string;
}

/** Resolve lane provenance once through its owner, distinguishing a missing registration from a shared checkout. */
export async function lanePlacementAt(
	isolation: WorkerLaneIsolation | undefined,
	directory: string,
): Promise<{ isLane: boolean; root?: string }> {
	if (!isolation?.isLaneDirectory(directory)) return { isLane: false };
	const root = await isolation.laneRootAt(directory);
	return { isLane: true, ...(root ? { root } : {}) };
}

/** Build the prepared worker's placement through the same factory as its origin. */
export async function admittedRerunPlacement(
	admission: { executionContract: { worker: WorkerProfileExecutionContract }; executionPlan: { cwd: string } },
	sessionCwd: string,
	isolation: WorkerLaneIsolation | undefined,
): Promise<RerunPlacement | undefined> {
	const worker = admission.executionContract.worker;
	const cwd = worker.authority.cwd ?? admission.executionPlan.cwd;
	return placementOf(
		cwd,
		sessionCwd,
		await lanePlacementAt(isolation, cwd),
		worker.profile.workspacePath !== undefined,
	);
}

/** The placement of a worker's cwd: a lane directory is `lane` under `worktree`; any other cwd is `shared` where it sits. */
export function placementOf(
	cwd: string,
	sessionCwd: string,
	lane: { isLane: boolean; root?: string },
	workspaceFocused: boolean,
): RerunPlacement | undefined {
	if (lane.isLane) {
		if (!lane.root) return undefined;
		const workspace = relative(lane.root, cwd) || ".";
		if (workspace === ".." || workspace.startsWith(`..${sep}`) || isAbsolute(workspace)) return undefined;
		return { location: "lane", isolation: "worktree", laneWorkspace: workspace, workspaceFocused };
	}
	const inside = relative(sessionCwd, cwd);
	if (inside === "") return { location: ".", isolation: "shared", workspaceFocused };
	return {
		location: inside.startsWith("..") || isAbsolute(inside) ? cwd : inside,
		isolation: "shared",
		workspaceFocused,
	};
}

function isWithinOffset(offset: string): boolean {
	return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

function laneRootOf(cwd: string, placement: RerunPlacement): string | undefined {
	if (placement.location !== "lane") return undefined;
	if (!placement.laneWorkspace || placement.laneWorkspace === ".") return cwd;
	const segments = placement.laneWorkspace.split(/[\\/]+/).filter(Boolean);
	let root = cwd;
	for (let i = 0; i < segments.length; i += 1) {
		const parent = dirname(root);
		if (parent === root) return undefined;
		root = parent;
	}
	const actual = relative(root, cwd)
		.split(/[\\/]+/)
		.join("/");
	const expected = segments.join("/");
	return actual === expected ? root : undefined;
}

/**
 * A stable digest of the authority a worker was admitted with and the placement it runs at. Scopes are compared relative to
 * the worker's cwd (or its worktree lane root when inside a focused workspace), so a path inside the lane reads the same
 * wherever the lane sits; the placement itself is part of the digest, so a rerun that lands elsewhere, or in another
 * isolation, digests differently.
 */
export function authorityDigest(authority: WorkerExecutionAuthorityContract, placement: RerunPlacement): string {
	const cwd = authority.cwd;
	const laneRoot = cwd !== undefined ? laneRootOf(cwd, placement) : undefined;
	const location = (path: string): string => {
		if (cwd === undefined || !isAbsolute(path)) return path;
		const inside = relative(cwd, path);
		if (inside === "") return ".";
		if (isWithinOffset(inside)) return inside;
		if (laneRoot !== undefined) {
			const insideLane = relative(laneRoot, path);
			if (insideLane === "") return "lane:.";
			if (isWithinOffset(insideLane)) return `lane:${insideLane.split(/[\\/]+/).join("/")}`;
		}
		return path;
	};
	const sorted = (values: readonly string[]) => values.map(location).sort();
	const material = JSON.stringify({
		placement: {
			location: placement.location,
			isolation: placement.isolation,
			...(placement.workspaceFocused ? { workspaceFocused: true } : {}),
			...(placement.laneWorkspace && placement.laneWorkspace !== "."
				? { laneWorkspace: placement.laneWorkspace }
				: {}),
		},
		capabilities: [...authority.capabilities].sort(),
		toolNames: [...authority.toolNames].sort(),
		readPaths: sorted(authority.readPaths),
		writePaths: sorted(authority.writePaths),
		deniedPaths: sorted(authority.deniedPaths),
		budget: Object.entries(authority.budget).sort(([left], [right]) => left.localeCompare(right)),
	});
	return createHash("sha256").update(material).digest("hex").slice(0, 32);
}

/** Paths relative to a directory, the directory itself as "."; a path outside it (and outside `laneRoot`, if given) stays absolute. */
function relativeToDirectory(directory: string, paths: readonly string[], laneRoot?: string): string[] {
	return paths.map((path) => {
		if (!isAbsolute(path)) return path;
		const inside = relative(directory, path);
		if (inside === "") return ".";
		if (isWithinOffset(inside)) return inside;
		if (laneRoot !== undefined && isWithinOffset(relative(laneRoot, path))) return inside;
		return path;
	});
}

/** The pinned authority of an original attempt: what the rerun's request must restate to compile the same authority. */
function pinnedAuthorityOf(
	origin: OrchestrationDispatchRequest,
	contract: WorkerProfileExecutionContract,
	placement: RerunPlacement,
	originCwd: string,
	laneDirectory?: string,
	freshLaneWorkspace?: string,
): EscalationPinnedAuthority {
	const profileId = contract.profile.profileId;
	const adaptive = isAdaptiveProfileId(profileId);
	const readPaths = contract.profile.readPaths;
	const laneRoot = laneRootOf(originCwd, placement);
	return {
		...(adaptive
			? {
					role: contract.profile.role,
					capabilities: [...new Set(contract.profile.capabilityCeiling)],
					toolNames: [...new Set(contract.profile.toolNames)],
				}
			: { profileId }),
		...(origin.parentAgentId ? { parentAgentId: origin.parentAgentId } : {}),
		...(contract.botSoul !== undefined ? { botSoul: contract.botSoul } : {}),
		readOnly: contract.profile.readOnly === true,
		...(contract.profile.shellReadOnly === true ? { shellReadOnly: true } : {}),
		location: placement.location,
		...(laneDirectory !== undefined ? { laneDirectory } : {}),
		...(freshLaneWorkspace !== undefined ? { freshLaneWorkspace } : {}),
		...(contract.profile.workspacePath !== undefined ? { workspaceFocused: true as const } : {}),
		...(readPaths !== undefined ? { readScope: relativeToDirectory(originCwd, readPaths, laneRoot) } : {}),
		budget: { ...contract.profile.budget },
		// The rerun keeps who wrote its words and where its results go: a third party's taint is never laundered by a rerun.
		...(origin.turnOrigin ? { turnOrigin: origin.turnOrigin } : {}),
		...(origin.receiptOrigin ? { receiptOrigin: origin.receiptOrigin } : {}),
	};
}

/**
 * How a rung's source task relates to its rerun, read from the snapshot. X1: a completed source keeps a successor that
 * supersedes it. X2: a failed or blocked source whose worker is still registered reruns as a new attempt of the same task,
 * in the same worker conversation; its last attempt's agent must resolve, or the rerun cannot continue that conversation.
 * X3: any other source keeps the unlinked rerun it has always had.
 */
function sourceRelationOf(snapshot: TaskRuntimeProjection, source: TaskRuntimeState): "X1" | "X2" | "X3" {
	if (source.task.status === "completed") return "X1";
	const last = snapshot.attempts[source.attemptIds.at(-1) ?? ""];
	const agentId = last ? nativeAgentIdForAttempt(last) : undefined;
	const agent = agentId === undefined ? undefined : snapshot.agents[agentId];
	const rerunnable =
		(source.task.status === "failed" || source.task.status === "blocked") &&
		agent?.status === "registered" &&
		last?.dispatch.birthContextForkReference !== undefined;
	return rerunnable ? "X2" : "X3";
}

/**
 * The plain words the owner reads for each refusal that asks the owner, one per reason. The transient reasons carry no
 * words: a refused rung for them is logged and the next outcome pass places it again.
 */
const RUNG_REFUSAL_WORDS: Readonly<Record<RungRefusalReason, string | undefined>> = {
	identity_mismatch: "the task's recorded identity no longer matches the rerun",
	authority_digest_mismatch: "the rerun would run under different authority than the original",
	acceptance_criteria_mismatch: "the task's acceptance criteria no longer match the rerun",
	source_state_changed: "the task changed state after its outcome was recorded",
	attempt_ceiling: "the task has spent its attempt budget",
	capacity: undefined,
	other: undefined,
};

/** The ledger's reason token at the start of a refusal detail, bare or behind the start's `worker_start_error:` prefix. */
const RUNG_REFUSAL_TOKEN = /^(?:worker_start_error:)?rung_refused:([a-z_]+)(?::|$)/;

/** The reason a refused rung carries, or undefined when the refusal is not a rung refusal the ladder knows. */
export function rungRefusalReasonOf(refusal: FleetRefusal): RungRefusalReason | undefined {
	if (refusal.reason === "authority_digest_mismatch") return "authority_digest_mismatch";
	const token = RUNG_REFUSAL_TOKEN.exec(refusal.detail)?.[1];
	return RUNG_REFUSAL_REASONS.find((reason) => reason === token);
}

export interface WorkerEscalationDeps {
	/** Classify a lane and resolve its registered root for fresh workspace reconstruction. */
	laneAt(directory: string): Promise<{ isLane: boolean; root?: string }>;
	readonly runtime: DurableTaskRuntime;
	readonly fleet: Pick<FleetScheduler, "prepare" | "admit">;
	goalState(): GoalState | undefined;
	cwd(): string;
	/** Re-record the attempt's outcome with the host checks just run. */
	recordChecks(attemptId: string, checks: readonly HostRequirementCheck[]): void;
	/** The goal's session runs each host check as its own commands run, and records a passing one as that requirement's proof. */
	readonly requirementChecks: HostRequirementChecks;
	/** Record that a rung could not start under the original authority: the ladder then asks the owner. */
	recordRefusal(attemptId: string, detail: string): void;
	readonly signal: AbortSignal;
	now?(): number;
}

type RerunAction = Extract<NextAction, { kind: "rerun_uncovered" }>;

/**
 * Acts on the ladder's next action for one recorded outcome: runs host requirement checks (E12) and places escalation
 * rungs (E6, E14, E15) through the fleet's two-phase start. A placed rung is recorded as `task.escalation_scheduled`,
 * keyed by outcome and rung, so a replay or a repeated notification never places the same work twice.
 */
export class WorkerEscalation {
	private readonly deps: WorkerEscalationDeps;
	private readonly checkedAttempts = new Set<string>();
	private readonly inFlight = new Set<string>();

	constructor(deps: WorkerEscalationDeps) {
		this.deps = deps;
	}

	follow(outcome: Outcome): void {
		if (this.deps.signal.aborted) return;
		if (outcome.nextAction.kind === "host_check")
			// A check never rejects; reading the goal or recording what ran can, and this run is not awaited, so its failure
			// is logged as a rung placement's is.
			void this.runChecks(outcome, outcome.nextAction.requirementIds).catch((error: unknown) =>
				harnessLog.warn("escalation", "running host requirement checks after a worker attempt failed", {
					outcomeId: outcome.outcomeId,
					error: error instanceof Error ? error.message : String(error),
				}),
			);
		else if (outcome.nextAction.kind === "rerun_uncovered") void this.placeRung(outcome, outcome.nextAction);
	}

	/** E12: run each listed requirement's host check once for the attempt, then re-record the outcome with the results. */
	private async runChecks(outcome: Outcome, requirementIds: readonly string[]): Promise<void> {
		const attemptId = outcome.attempts.at(-1)?.attemptId;
		if (!attemptId || this.checkedAttempts.has(attemptId) || this.transferOwnsSource(attemptId)) return;
		this.checkedAttempts.add(attemptId);
		const goal = this.deps.goalState();
		if (!goal) return;
		const requirements = new Map(goal.requirements.map((entry) => [entry.id, entry]));
		const cwd = this.checkCwd(attemptId);
		const checks: HostRequirementCheck[] = [];
		for (const id of requirementIds) {
			const requirement = requirements.get(id);
			if (!requirement?.check) continue;
			const isCurrentAttempt = () => {
				const latestGoal = this.deps.goalState();
				return (
					sameGoalExecution(goal, latestGoal) &&
					latestGoal !== undefined &&
					currentWorkerRequirementAttempt(this.deps.runtime.getSnapshot(), latestGoal, id, attemptId)
				);
			};
			if (!isCurrentAttempt()) continue;
			const beforeRun = this.deps.goalState()!;
			const expectedLatestCheckEvidenceId = currentRequirementCheckEvidence(beforeRun, requirement)?.id;
			const result = await this.deps.requirementChecks.run(requirement.check, cwd, this.deps.signal);
			if (this.deps.signal.aborted || this.transferOwnsSource(attemptId)) return;
			const current = this.deps.goalState();
			const currentRequirement = current?.requirements.find((item) => item.id === id);
			const definition = requirementKey(requirement);
			if (
				current?.goalId !== goal.goalId ||
				!currentRequirement ||
				!isCurrentAttempt() ||
				currentRequirementCheckEvidence(current, currentRequirement)?.id !== expectedLatestCheckEvidenceId ||
				requirementKey(currentRequirement) !== definition
			)
				continue;
			const recorded = await this.deps.requirementChecks.recordProof?.(
				attemptId,
				goal.goalId,
				id,
				definition,
				result,
				{ expectedLatestCheckEvidenceId, isCurrentAttempt },
			);
			if (recorded !== false && isCurrentAttempt()) checks.push({ id, passed: result.passed });
		}
		harnessLog.info("escalation", "host requirement checks ran after a worker attempt", {
			outcomeId: outcome.outcomeId,
			passed: checks.filter((check) => check.passed).length,
			failed: checks.filter((check) => !check.passed).length,
		});
		const latest = this.deps.goalState();
		const currentChecks =
			latest?.goalId === goal.goalId
				? checks.filter((check) => {
						const requirement = latest.requirements.find((item) => item.id === check.id);
						const measurement = requirement && currentRequirementCheckEvidence(latest, requirement);
						return (
							currentWorkerRequirementAttempt(this.deps.runtime.getSnapshot(), latest, check.id, attemptId) &&
							(!this.deps.requirementChecks.recordProof || measurement?.sourceAttemptId === attemptId)
						);
					})
				: [];
		if (currentChecks.length > 0) this.deps.recordChecks(attemptId, currentChecks);
	}

	private transferOwnsSource(attemptId: string): boolean {
		return modelTransferSuppressesSourceEscalation(this.deps.runtime.getSnapshot().attempts[attemptId]);
	}

	/**
	 * Where E12 runs: the directory the attempt ran in, while it is still there. A worker in a worktree lane or another
	 * directory left its result there, so the check reads that directory; a lane the plan landed and released has been
	 * discarded, and the check then runs in the session's directory. The attempt's contract names it (`authority.cwd`).
	 */
	private checkCwd(attemptId: string): string {
		const attemptCwd =
			this.deps.runtime.getSnapshot().attempts[attemptId]?.dispatch.executionContract?.worker.authority.cwd;
		return attemptCwd !== undefined && isAbsolute(attemptCwd) && existsSync(attemptCwd)
			? attemptCwd
			: this.deps.cwd();
	}

	/** Place one rung through `prepare` then `admit`; a refusal is logged and nothing is recorded. */
	private async placeRung(outcome: Outcome, action: RerunAction): Promise<void> {
		const taskId = outcome.taskId;
		const sourceAttemptId = outcome.attempts.at(-1)?.attemptId;
		if (!taskId || !sourceAttemptId) return;
		const key = `escalation:${outcome.outcomeId}:r${action.rung}`;
		const snapshot = this.deps.runtime.getSnapshot();
		const task = snapshot.tasks[taskId];
		if (
			!task ||
			this.inFlight.has(key) ||
			modelTransferSuppressesSourceEscalation(snapshot.attempts[sourceAttemptId])
		)
			return;
		if (task.escalations?.some((entry) => entry.outcomeId === outcome.outcomeId && entry.rung === action.rung))
			return;
		this.inFlight.add(key);
		try {
			const dispatch = await this.dispatchFor(snapshot, outcome, action, key);
			if (!dispatch || this.deps.signal.aborted || this.transferOwnsSource(sourceAttemptId)) {
				harnessLog.info("escalation", "an escalation rung has no admitted contract to repeat", {
					outcomeId: outcome.outcomeId,
					rung: action.rung,
				});
				return;
			}
			const prepared = await this.deps.fleet.prepare(dispatch, LOCAL_PLACEMENT, this.deps.signal);
			if (this.deps.signal.aborted || this.transferOwnsSource(sourceAttemptId)) return;
			const decision = prepared.kind === "prepared" ? this.deps.fleet.admit(dispatch, LOCAL_PLACEMENT) : prepared;
			if (decision.kind === "refused") {
				const refusedAttemptId = outcome.attempts.at(-1)?.attemptId;
				const rungReason = rungRefusalReasonOf(decision);
				const words = rungReason === undefined ? undefined : RUNG_REFUSAL_WORDS[rungReason];
				if (words !== undefined && refusedAttemptId !== undefined) this.deps.recordRefusal(refusedAttemptId, words);
				harnessLog.info("escalation", "the fleet refused an escalation rung", {
					outcomeId: outcome.outcomeId,
					rung: action.rung,
					reason: decision.reason,
					rungReason,
					blocker: decision.blocker,
					detail: boundedText(decision.detail, 200),
				});
				return;
			}
			const record: TaskEscalationRecord = {
				outcomeId: outcome.outcomeId,
				rung: action.rung,
				signature: escalationSignature(outcome.nodeId, action.requirementIds, action.modelRef, action.thinking),
				taskId: decision.taskId,
				attemptId: decision.attemptId,
				placement: "local",
				modelRef: action.modelRef,
				thinking: action.thinking,
				nodeId: outcome.nodeId,
				...(dispatch.escalation?.supersedesTaskId
					? { supersedesTaskId: dispatch.escalation.supersedesTaskId }
					: {}),
				scheduledAt: new Date(this.deps.now?.() ?? Date.now()).toISOString(),
			};
			this.deps.runtime.recordEscalationScheduled(taskId, record);
			harnessLog.info("escalation", "an escalation rung was placed", {
				outcomeId: outcome.outcomeId,
				rung: action.rung,
				modelRef: action.modelRef,
				thinking: action.thinking,
				decision: decision.kind,
				successor: record.supersedesTaskId !== undefined,
			});
		} catch (error) {
			harnessLog.warn("escalation", "placing an escalation rung failed", {
				outcomeId: outcome.outcomeId,
				rung: action.rung,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			this.inFlight.delete(key);
		}
	}

	/**
	 * The rung's dispatch: the original attempt's contract and write scope with narrowed instructions. A task whose result
	 * the runtime already completed cannot take another attempt, so its rung runs as a successor task that supersedes it.
	 */
	private async dispatchFor(
		snapshot: TaskRuntimeProjection,
		outcome: Outcome,
		action: RerunAction,
		idempotencyKey: string,
	): Promise<FleetDispatch | undefined> {
		const task = outcome.taskId ? snapshot.tasks[outcome.taskId] : undefined;
		const attemptId = outcome.attempts.at(-1)?.attemptId;
		const attempt = attemptId ? snapshot.attempts[attemptId] : undefined;
		const contract = attempt?.dispatch.executionContract?.worker;
		const [provider, ...rest] = action.modelRef.split("/");
		const thinking = ORCHESTRATION_THINKING_LEVELS.find((level) => level === action.thinking);
		if (!task || !attempt || !contract || !provider || rest.length === 0 || !thinking) return undefined;
		const relation = sourceRelationOf(snapshot, task);
		harnessLog.debug("escalation", "an escalation rung's source relation", {
			exit: relation,
			sourceTaskId: task.task.taskId,
		});
		const writes = contract.authority.writePaths.length > 0 && contract.profile.readOnly !== true;
		// The rerun is rebuilt from the attempt the outcome was recorded under: its authority, scope, placement and origin.
		const originTaskId = task.escalations?.find((entry) => entry.supersedesTaskId !== undefined)?.supersedesTaskId;
		const firstAttemptId =
			(originTaskId ? snapshot.tasks[originTaskId]?.attemptIds[0] : undefined) ??
			outcome.attempts[0]?.attemptId ??
			attempt.attemptId;
		const origin = snapshot.attempts[firstAttemptId]?.dispatch ?? attempt.dispatch;
		const originContract = origin.executionContract?.worker ?? contract;
		const originCwd = originContract.authority.cwd ?? this.deps.cwd();
		const lane = await this.deps.laneAt(originCwd);
		const originInLane = lane.isLane;
		// A worktree lane is bound to the worker that created it: a read-only check inspecting that lane, or a new attempt of
		// that same worker continuing its conversation while the lane exists on disk, reuses `originCwd` in place. Any other
		// lane rerun (a completed writer's successor, an unlinked rerun, or a removed lane) starts in a fresh worktree lane.
		const reuseOriginLane =
			originInLane && existsSync(originCwd) && (originContract.profile.readOnly === true || relation === "X2");
		const freshLane = originInLane && !reuseOriginLane;
		const placement = placementOf(
			originCwd,
			this.deps.cwd(),
			lane,
			originContract.profile.workspacePath !== undefined,
		);
		if (!placement) return undefined;
		const freshLaneWorkspace = freshLane ? placement.laneWorkspace : undefined;
		// A fresh worktree lane branches off the base checkout without unlanded edits from the earlier lane, so it carries the
		// task's full requirement set and omits what only the abandoned lane had already met or touched.
		const requirementIds =
			freshLane && (origin.requirementIds?.length ?? 0) > 0
				? [...origin.requirementIds!]
				: [...action.requirementIds];
		return {
			idempotencyKey,
			demand: {
				nodeId: outcome.nodeId,
				objectiveId: outcome.objectiveId,
				subtreeId: laneSubtreeId(origin.parentAgentId),
				priority: 1,
				onCriticalPath: false,
				writes,
				heavy: false,
			},
			instructions: this.narrowedInstructions(
				outcome,
				action,
				requirementIds,
				attempt.dispatch.instructions,
				freshLane,
			),
			...(attempt.dispatch.brief ? { brief: attempt.dispatch.brief } : {}),
			writeScope: relativeToDirectory(
				originCwd,
				originContract.authority.writePaths,
				laneRootOf(originCwd, placement),
			),
			isolation: freshLane ? "worktree" : "shared",
			requirementIds,
			dependsOnTaskIds: [],
			thinking,
			model: { provider, modelId: rest.join("/") },
			escalation: {
				outcomeId: outcome.outcomeId,
				rung: action.rung,
				authorityDigest: authorityDigest(originContract.authority, placement),
				previousPlacement: LOCAL_PLACEMENT,
				requirementIds: [...requirementIds],
				pinned: pinnedAuthorityOf(
					origin,
					originContract,
					placement,
					originCwd,
					reuseOriginLane ? originCwd : undefined,
					freshLaneWorkspace,
				),
				...(relation === "X1" ? { supersedesTaskId: task.task.taskId } : {}),
				...(relation === "X2"
					? { attemptOfTaskId: task.task.taskId, acceptanceCriterionIds: [...task.task.acceptanceCriterionIds] }
					: {}),
			},
		};
	}

	/**
	 * The requirements to meet with their text, the met ones and earlier changed files when their work is present in the
	 * rerun's workspace, then the original task.
	 */
	private narrowedInstructions(
		outcome: Outcome,
		action: RerunAction,
		requirementIds: readonly string[],
		original: string,
		freshLane: boolean,
	): string {
		const requirements = new Map((this.deps.goalState()?.requirements ?? []).map((entry) => [entry.id, entry.text]));
		const remaining = requirementIds.map(
			(id) =>
				`- ${id}: ${boundedText(requirements.get(id) ?? "(text not available)", MAX_LISTED_REQUIREMENT_CHARS)}`,
		);
		const met = freshLane ? [] : outcome.coverage.covered.map((entry) => entry.id);
		const changedFiles = freshLane ? [] : outcome.changedFiles;
		const leadLine =
			action.rung === 1
				? outcome.blocker === "time_exhausted"
					? "An earlier attempt at this task ran out of time after partial progress; continue the remaining work."
					: "An earlier attempt at this task left work unfinished; this run has more thinking."
				: "An earlier attempt at this task left work unfinished; this run is on another model.";
		const header = [
			leadLine,
			...(remaining.length > 0
				? ["Requirements still to meet:", ...remaining]
				: ["The whole task is still to be done."]),
			...(met.length > 0 ? [`Already met, do not redo: ${met.join(", ")}`] : []),
			...(changedFiles.length > 0
				? [`Files the earlier attempt changed: ${changedFiles.slice(0, 16).join(", ")}`]
				: []),
			"Stay inside the original write scope.",
			"",
			"Original task:",
		].join("\n");
		// The original assignment stays intact even when it occupies the entire dispatch budget.
		return header.length + original.length + 1 <= MAX_WORKER_BRIEF_CHARS ? `${header}\n${original}` : original;
	}
}
