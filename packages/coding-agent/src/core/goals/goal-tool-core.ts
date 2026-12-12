import { harnessLog } from "../../kernel/harness-log.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import type { VerificationObligationTracker } from "../../kernel/verification-obligations.ts";
import type { BackgroundToolTaskRef } from "../background-tool-task-controller.ts";
import { collectCitedToolTasks } from "../background-tool-task-views.ts";
import { MAX_ORCHESTRATION_ACCEPTANCE_CRITERIA as MAX_GOAL_REQUIREMENTS } from "../orchestration/contracts.ts";
import { taskStepReferencesRequirement } from "../tasks/task-projection.ts";
import {
	formatRequirementsLedgerLine,
	generalOutcomeCitations,
	getOutcomeCitations,
	getTrustedRequirementEvidence,
	requirementKey,
	requirementProofKey,
} from "./goal-acceptance.ts";
import { hasCurrentCorrectedOutcomeProof } from "./goal-correction-proof.ts";
import { goalEvidenceHasRoom, MAX_GOAL_EVIDENCE } from "./goal-evidence-ledger.ts";
import { currentExecutorRefusal } from "./goal-executor-refusal.ts";
import { formatGoalRecord, projectGoalRecord } from "./goal-record.ts";
import { type GoalActionRefusal, refuseGoalAction } from "./goal-refusal.ts";
import {
	applyGoalEvent,
	createGoalState,
	type GoalEvent,
	type GoalEvidenceKind,
	type GoalEvidenceOutcome,
	type GoalState,
	isGoalExecutionActive,
	isGoalUnfinishedStatus,
	isTrustedGoalEvidence,
	MAX_GOAL_ID_LENGTH,
	MAX_GOAL_OBJECTIVE_LENGTH,
	type RequirementCheck,
} from "./goal-state.ts";
import { unmetRequirementDependencies } from "./requirement-dependencies.ts";
import { currentGoalRequirements } from "./requirement-proof.ts";

/** Stable host identity shared by incremental requirements and atomic goal construction. */
export function goalRequirementId(text: string, dependencies: readonly string[] = []): string {
	const value = { text: text.trim(), dependencies: dependencies.map((id) => id.trim()).sort() };
	return `req-${sha256Json(value).slice(0, 16)}`;
}

const MAX_GOAL_LEDGER_TEXT_LENGTH = 4_000;
const MAX_GOAL_URI_LENGTH = 4_096;
const MIN_AGENT_BLOCK_STALL_TURNS = 3;

/**
 * What the run a model's goal start executes in grants that start: the token budget it may carry (a number sets it, null
 * drops the model's own, undefined keeps it) and the owner source of the owner message the goal came from, when one did.
 */
export interface GoalStartGrant {
	readonly tokenBudget: number | null | undefined;
	readonly ownerSourceId?: string;
}

/**
 * Agent-facing goal ledger actions.
 *
 * This is the producer half of the goal continuation pipeline: the agent records
 * what it is trying to achieve and how far it has gotten, and those records become
 * the {@link GoalState} snapshots that the runtime continuation consumer reads.
 *
 * Each action maps onto either {@link createGoalState} or a single
 * {@link GoalEvent}, so the durable state model stays the single source of truth.
 */
export type GoalAction =
	| {
			action: "start";
			goalId: string;
			userGoal: string;
			tokenBudget?: number;
			ownerSourceId?: string;
			requirements?: readonly { text: string; check?: RequirementCheck }[];
	  }
	| {
			action: "add_requirement";
			requirementId: string;
			text: string;
			dependencies?: readonly string[];
			/** Observational command the harness reruns at completion; the tool layer validates it. */
			check?: RequirementCheck;
	  }
	/** Attach, replace, or (without `check`) remove a requirement's check. */
	| { action: "set_requirement_check"; requirementId: string; check?: RequirementCheck }
	| { action: "satisfy_requirement"; requirementId: string; evidenceIds?: readonly string[] }
	| { action: "block_requirement"; requirementId: string; reason: string }
	| { action: "reopen_requirement"; requirementId: string }
	| {
			action: "dispatch_worker";
			requirementId: string;
			instructions: string;
			/**
			 * LaneId returned by the tool layer's dispatch side effect (calling the real worker/herdr
			 * dispatch). Computed by the tool layer -- which has session/runtime access -- and merged
			 * onto the action before it reaches this pure reducer, exactly like `add_evidence`'s
			 * `verified` field. Undefined when the dispatch side effect is unwired/stubbed.
			 */
			laneId?: string;
	  }
	| {
			action: "add_evidence";
			evidenceId: string;
			kind: GoalEvidenceKind;
			summary: string;
			uri?: string;
			/**
			 * Whether `uri` was checked against session records/the filesystem. Computed by the
			 * tool layer (which has session/filesystem access); `applyGoalAction` stays pure and
			 * only carries this value through into the recorded {@link GoalEvidenceRef}.
			 */
			verified?: boolean;
			outcome?: GoalEvidenceOutcome;
			requirementKey?: string;
	  }
	| { action: "progress" }
	| { action: "no_progress" }
	| { action: "complete" }
	| { action: "increment" }
	| { action: "pause_goal" }
	| { action: "block_goal"; reason: string };

export type GoalActionName = GoalAction["action"];

export interface GoalActionSuccess {
	ok: true;
	state: GoalState;
}

export interface GoalActionFailure {
	ok: false;
	error: string;
	/** The fact `error` words, when the refusal is one the owner's commands can show. */
	refusal?: GoalActionRefusal;
}

export type GoalActionResult = GoalActionSuccess | GoalActionFailure;

export interface ApplyGoalActionOptions {
	/**
	 * Gate agent-facing 'complete' on every satisfied requirement being backed by
	 * host-verified evidence, including user statements with checked provenance. Test evidence also
	 * requires a successful outcome. Defaults to `true` (on) when omitted. Manual
	 * completion ({@link completeGoalManually}) is never subject to this gate.
	 */
	requireVerifiedEvidenceForCompletion?: boolean;
	/** Host-reviewed citation bundles. A key grants coverage only for the exact current requirement and citations. */
	coverageProofs?: ReadonlySet<string>;
	/**
	 * Open (non-terminal) task_steps on this branch. Agent-facing complete refuses while any remain.
	 */
	openTaskSteps?: readonly OpenTaskStepRef[];
	/** Live background tool_task records used to gate goal-owned work and re-check tool evidence. */
	backgroundToolTasks?: readonly BackgroundToolTaskRef[];
	verificationTracker?: Pick<VerificationObligationTracker, "isBackgroundResultSuperseded">;
	/** Active ICM pipeline run; agent complete refuses while any active run remains. */
	activePipeline?: { runId: string; pipelineName: string; goalId?: string; status: string };
	/** Queued/running worker lanes owned by this goal or bound to one of its requirements. */
	activeGoalLaneIds?: readonly string[];
	/**
	 * Whether an accepted, reviewed worker result covers a requirement; `dispatch_worker` counts a covered dependency
	 * as met, like a satisfied one. Absent means nothing is covered.
	 */
	dependencyCovered?: (requirementId: string) => boolean;
}

/** Trusted goal progress snapshot used by objective stall detection. */
export function goalProgressSnapshot(
	state: GoalState | undefined,
): { progressRevision: number; verifiedEvidenceIds: readonly string[] } | undefined {
	if (!state) return undefined;
	return {
		progressRevision: state.progressRevision ?? 0,
		verifiedEvidenceIds: state.evidence.filter(isTrustedGoalEvidence).map((item) => item.id),
	};
}

/**
 * Why a recorded evidence entry did not verify, and what would. An unverified entry cannot satisfy
 * a requirement, so saying only "unverified" left the model to guess (measured live: three failed
 * goal calls in a row after a test run recorded with a command string as its locator).
 */
export function unverifiedEvidenceReason(kind: GoalEvidenceKind): string {
	switch (kind) {
		case "tool":
		case "test":
			return `it cannot satisfy a requirement; set uri to the toolCallId of the call that produced it`;
		case "file":
			return "it cannot satisfy a requirement; set uri to a path under cwd that exists";
		case "worker":
			return "it cannot satisfy a requirement; set uri to a completed, reviewed worker laneId";
		default:
			return "a finding never verifies and cannot satisfy a requirement; cite tool, test, file, or worker evidence instead";
	}
}

function requirementExists(state: GoalState, requirementId: string): boolean {
	return state.requirements.some((requirement) => requirement.id === requirementId);
}

function evidenceExists(state: GoalState, evidenceId: string): boolean {
	return state.evidence.some((evidence) => evidence.id === evidenceId);
}

export const MAX_GOAL_RECOVERY_EVIDENCE_CHARS = 1_600;
const OMISSION_RESERVE = 28;

function formatBoundedCatalog(label: string, entries: readonly string[], maxChars: number): string {
	if (entries.length === 0) return `${label}: none.`;
	const omittedAll = `${label}: (${entries.length} omitted).`;
	if (maxChars < omittedAll.length) return omittedAll;
	const kept: string[] = [];
	let used = label.length + 2;
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		const piece = (kept.length === 0 ? "" : ", ") + entry;
		const remainingAfter = entries.length - kept.length - 1;
		const notice = remainingAfter > 0 ? ` (${remainingAfter} more omitted)` : "";
		if (used + piece.length + (remainingAfter > 0 ? Math.max(notice.length, OMISSION_RESERVE) : 1) > maxChars) {
			return kept.length === 0
				? omittedAll
				: `${label}: ${kept.join(", ")} (${entries.length - kept.length} more omitted).`;
		}
		kept.push(entry);
		used += piece.length;
	}
	return `${label}: ${kept.join(", ")}.`;
}

export function formatGoalRequirementCatalog(
	state: GoalState,
	maxChars = Math.floor(MAX_GOAL_RECOVERY_EVIDENCE_CHARS / 2),
): string {
	return formatBoundedCatalog(
		"Requirements",
		state.requirements.map((requirement) => `${requirement.id} (${requirement.status})`),
		maxChars,
	);
}

export function formatGoalEvidenceCatalog(
	state: GoalState,
	maxChars = Math.floor(MAX_GOAL_RECOVERY_EVIDENCE_CHARS / 2),
): string {
	return formatBoundedCatalog(
		"Evidence",
		state.evidence.map((evidence) => evidence.id),
		maxChars,
	);
}

export function formatGoalRecoveryCatalogs(state: GoalState, maxChars = MAX_GOAL_RECOVERY_EVIDENCE_CHARS): string {
	const reqBudget = Math.max(24, Math.floor((maxChars - 1) / 2));
	const requirements = formatGoalRequirementCatalog(state, reqBudget);
	const evidence = formatGoalEvidenceCatalog(state, Math.max(24, maxChars - 1 - requirements.length));
	return `${requirements}\n${evidence}`;
}

export function nextRequirementToSatisfy(state: GoalState, requireProof: boolean) {
	return state.requirements.find(
		(requirement) =>
			requirement.status === "open" ||
			(requireProof &&
				requirement.status === "satisfied" &&
				getTrustedRequirementEvidence(state, requirement).length === 0),
	);
}

export function unusedGoalEvidenceIds(state: GoalState, requireProof: boolean): string[] {
	const used = new Set(
		state.requirements.filter((item) => item.status === "satisfied").flatMap((item) => item.evidenceIds),
	);
	return state.evidence
		.filter((item) => !used.has(item.id) && (!requireProof || isTrustedGoalEvidence(item)))
		.map((item) => item.id);
}

/**
 * Apply one agent-facing goal action to the current ledger state.
 *
 * Pure: takes the current state (or `undefined` when no goal exists yet) and the
 * action, and returns either the next state or a validation error. Performs no
 * I/O and never mutates its inputs.
 */
export function applyGoalAction(
	current: GoalState | undefined,
	action: GoalAction,
	now: string,
	options?: ApplyGoalActionOptions,
): GoalActionResult {
	if (action.action === "start") {
		const goalId = action.goalId.trim();
		const userGoal = action.userGoal.trim();
		if (!goalId) return refuseGoalAction({ kind: "start_goal_id_empty" });
		if (!userGoal) return refuseGoalAction({ kind: "start_objective_empty" });
		if (goalId.length > MAX_GOAL_ID_LENGTH) {
			return refuseGoalAction({ kind: "start_goal_id_too_long", limit: MAX_GOAL_ID_LENGTH });
		}
		if (userGoal.length > MAX_GOAL_OBJECTIVE_LENGTH) {
			return refuseGoalAction({ kind: "start_objective_too_long", limit: MAX_GOAL_OBJECTIVE_LENGTH });
		}
		if (action.tokenBudget !== undefined && (!Number.isSafeInteger(action.tokenBudget) || action.tokenBudget <= 0)) {
			return refuseGoalAction({ kind: "start_token_budget_invalid" });
		}
		if (current && isGoalUnfinishedStatus(current.status)) {
			return refuseGoalAction({
				kind: "unfinished_goal",
				goalId: current.goalId,
				status: current.status,
				newGoalId: goalId,
			});
		}
		if (current?.goalId === goalId)
			return { ok: false, error: `Goal ID '${goalId}' is already allocated. Choose a new goal ID for a new goal.` };
		const { tokenBudget, ownerSourceId } = action;
		let state = createGoalState({ goalId, userGoal, tokenBudget, ownerSourceId, now });
		for (const requirement of action.requirements ?? []) {
			const added = applyGoalAction(
				state,
				{
					action: "add_requirement",
					requirementId: goalRequirementId(requirement.text),
					text: requirement.text,
					...(requirement.check ? { check: requirement.check } : {}),
				},
				now,
				options,
			);
			if (!added.ok) return added;
			state = added.state;
		}
		return { ok: true, state };
	}

	if (!current) {
		return { ok: false, error: "No active goal. Use action 'start' before recording goal updates." };
	}

	// Recording evidence, satisfying a requirement with it, or reporting progress is not a lifecycle
	// change: a blocked goal still needs the evidence that unblocks it (measured live: three refusals
	// while the model tried to attach proof to a goal the harness had blocked).
	const evidenceOnly =
		action.action === "add_evidence" || action.action === "satisfy_requirement" || action.action === "progress";
	if (!isGoalExecutionActive(current.status) && !(evidenceOnly && current.status === "blocked")) {
		return {
			ok: false,
			error: `Goal '${current.goalId}' is ${current.status}. Lifecycle changes are owner/system controlled; use the /goal controls.`,
		};
	}

	if (action.action === "increment") {
		const requireVerifiedEvidence = options?.requireVerifiedEvidenceForCompletion ?? true;
		const firstPending = nextRequirementToSatisfy(current, requireVerifiedEvidence);
		if (firstPending) {
			const unused = unusedGoalEvidenceIds(current, requireVerifiedEvidence);
			if (unused.length === 0) {
				const evidenceKind = requireVerifiedEvidence ? " accepted as verified or user-confirmed" : "";
				const requirementState = firstPending.status === "open" ? "open" : "unproven";
				return {
					ok: false,
					error: `Cannot increment goal: ${requirementState} requirement '${firstPending.id}' has no unused evidence${evidenceKind}. Record evidence, then increment. ${formatGoalEvidenceCatalog(current)} ${formatGoalRequirementCatalog(current)}`,
				};
			}
			return applyGoalAction(
				current,
				{ action: "satisfy_requirement", requirementId: firstPending.id, evidenceIds: unused },
				now,
				options,
			);
		}
		return applyGoalAction(current, { action: "complete" }, now, options);
	}

	const event = toGoalEvent(current, action, now, options);
	if (!event.ok) return event;
	return { ok: true, state: applyGoalEvent(current, event.event) };
}

type ToGoalEventResult = { ok: true; event: GoalEvent } | GoalActionFailure;

function toGoalEvent(
	state: GoalState,
	action: GoalAction,
	now: string,
	options: ApplyGoalActionOptions | undefined,
): ToGoalEventResult {
	switch (action.action) {
		case "add_requirement": {
			const id = action.requirementId.trim();
			const text = action.text.trim();
			if (!id) return { ok: false, error: "add_requirement requires a non-empty requirementId." };
			if (!text) return { ok: false, error: "add_requirement requires non-empty text." };
			if (id.length > MAX_GOAL_ID_LENGTH) {
				return { ok: false, error: `requirementId must be at most ${MAX_GOAL_ID_LENGTH} characters.` };
			}
			if (text.length > MAX_GOAL_LEDGER_TEXT_LENGTH) {
				return { ok: false, error: `requirement text must be at most ${MAX_GOAL_LEDGER_TEXT_LENGTH} characters.` };
			}
			if (state.requirements.length >= MAX_GOAL_REQUIREMENTS) {
				return { ok: false, error: `Goal already has the maximum ${MAX_GOAL_REQUIREMENTS} requirements.` };
			}
			if (requirementExists(state, id)) {
				return { ok: false, error: `Requirement '${id}' already exists.` };
			}
			if (action.dependencies) {
				for (const depId of action.dependencies) {
					if (depId.trim() === id) {
						harnessLog.info("goals", "a requirement was refused: it listed itself as a dependency", {
							requirementId: id,
						});
						return {
							ok: false,
							error: `Requirement '${id}' cannot depend on itself: a requirement waits only on other requirements.`,
						};
					}
					if (!requirementExists(state, depId)) {
						return { ok: false, error: `Dependency requirementId '${depId}' does not exist.` };
					}
				}
			}
			return {
				ok: true,
				event: {
					type: "add_requirement",
					id,
					text,
					dependencies: action.dependencies,
					...(action.check ? { check: action.check } : {}),
					now,
				},
			};
		}
		case "set_requirement_check": {
			const id = action.requirementId.trim();
			if (!requirementExists(state, id)) return { ok: false, error: `Requirement '${id}' does not exist.` };
			return {
				ok: true,
				event: { type: "set_requirement_check", id, ...(action.check ? { check: action.check } : {}), now },
			};
		}
		case "satisfy_requirement": {
			const id = action.requirementId.trim();
			if (!id) {
				return {
					ok: false,
					error: `satisfy_requirement requires a non-empty requirementId. ${formatGoalRequirementCatalog(state)}`,
				};
			}
			const requirement = state.requirements.find((candidate) => candidate.id === id);
			if (!requirement) {
				return { ok: false, error: `Unknown requirement '${id}'. ${formatGoalRequirementCatalog(state)}` };
			}
			const requireVerified = options?.requireVerifiedEvidenceForCompletion !== false;
			let evidenceIds = action.evidenceIds ?? [];
			for (const evidenceId of evidenceIds) {
				if (!evidenceExists(state, evidenceId)) {
					return {
						ok: false,
						error: `Unknown evidence '${evidenceId}'. Record it with action 'add_evidence' first. ${formatGoalEvidenceCatalog(state)}`,
					};
				}
			}
			if (requireVerified && evidenceIds.length === 0) evidenceIds = unusedGoalEvidenceIds(state, true);
			let proofKey: string | undefined;
			if (requireVerified) {
				const citations = getOutcomeCitations(state, evidenceIds);
				const key = requirementKey(requirement);
				const scoped = citations.filter(
					(item) => item.requirementKey === key && (!requirement.check || item.kind === "check"),
				);
				const proven = !requirement.check && scoped.length > 0 ? scoped : generalOutcomeCitations(citations);
				proofKey = requirementProofKey(requirement, proven);
				if (
					proven.length === 0 ||
					(requirement.check && scoped.length === 0) ||
					((scoped.length === 0 || requirement.check) && !options?.coverageProofs?.has(proofKey))
				) {
					return {
						ok: false,
						error: `Cannot satisfy requirement '${id}': the citations do not prove its outcome. Cite observed results that cover the requirement, or attach a check that verifies it.`,
					};
				}
				evidenceIds = proven.map((item) => item.id);
			}
			return {
				ok: true,
				event: {
					type: "satisfy_requirement",
					id,
					evidenceIds: [...evidenceIds],
					...(proofKey ? { proofKey } : {}),
					now,
				},
			};
		}
		case "block_requirement": {
			const id = action.requirementId.trim();
			const reason = action.reason.trim();
			if (!id) return { ok: false, error: "block_requirement requires a non-empty requirementId." };
			if (!reason) return { ok: false, error: "block_requirement requires a non-empty reason." };
			if (!requirementExists(state, id)) {
				return { ok: false, error: `Unknown requirement '${id}'.` };
			}
			return { ok: true, event: { type: "block_requirement", id, blockedReason: reason, now } };
		}
		case "reopen_requirement": {
			const id = action.requirementId.trim();
			if (!id) return refuseGoalAction({ kind: "reopen_requirement_id_empty" });
			const requirement = state.requirements.find((candidate) => candidate.id === id);
			if (!requirement) {
				return refuseGoalAction({ kind: "reopen_requirement_unknown", requirementId: id });
			}
			if (requirement.status !== "blocked") {
				return refuseGoalAction({
					kind: "reopen_requirement_not_blocked",
					requirementId: id,
					status: requirement.status,
				});
			}
			return { ok: true, event: { type: "reopen_requirement", id, now } };
		}
		case "dispatch_worker": {
			const id = action.requirementId.trim();
			const instructions = action.instructions.trim();
			if (!id) return { ok: false, error: "dispatch_worker requires a non-empty requirementId." };
			if (!instructions) return { ok: false, error: "dispatch_worker requires non-empty instructions." };
			const requirement = state.requirements.find((r) => r.id === id);
			if (!requirement) return { ok: false, error: `Requirement '${id}' does not exist.` };
			if (requirement.status !== "open") {
				return { ok: false, error: `Requirement '${id}' is not open (status: ${requirement.status}).` };
			}
			const refusal = currentExecutorRefusal(requirement, Date.parse(now));
			if (refusal)
				return {
					ok: false,
					error: `Cannot dispatch worker for '${id}': ${refusal.reason}. Executor admission is held until ${refusal.retryAt}; exhausted admission requires a changed execution strategy.`,
				};
			const unsatisfied = unmetRequirementDependencies(
				currentGoalRequirements(state),
				requirement,
				options?.dependencyCovered ?? (() => false),
			);
			if (unsatisfied.length > 0) {
				return {
					ok: false,
					error: `Cannot dispatch worker: dependencies not satisfied [${unsatisfied.join(", ")}].`,
				};
			}
			return { ok: true, event: { type: "dispatch_worker", id, instructions, laneId: action.laneId, now } };
		}
		case "add_evidence": {
			const id = action.evidenceId.trim();
			const summary = action.summary.trim();
			// File locators are backend-resolved paths; trailing whitespace can be a filename byte.
			const uri = action.kind === "file" ? action.uri : action.uri?.trim();
			if (!id) return { ok: false, error: "add_evidence requires a non-empty evidenceId." };
			if (!summary) return { ok: false, error: "add_evidence requires a non-empty summary." };
			if (id.length > MAX_GOAL_ID_LENGTH) {
				return { ok: false, error: `evidenceId must be at most ${MAX_GOAL_ID_LENGTH} characters.` };
			}
			if (summary.length > MAX_GOAL_LEDGER_TEXT_LENGTH) {
				return { ok: false, error: `evidence summary must be at most ${MAX_GOAL_LEDGER_TEXT_LENGTH} characters.` };
			}
			if ((uri?.length ?? 0) > MAX_GOAL_URI_LENGTH) {
				return { ok: false, error: `evidence uri must be at most ${MAX_GOAL_URI_LENGTH} characters.` };
			}
			if (!goalEvidenceHasRoom(state)) {
				return { ok: false, error: `Goal already has the maximum ${MAX_GOAL_EVIDENCE} evidence entries.` };
			}
			if (evidenceExists(state, id)) {
				return { ok: false, error: `Evidence '${id}' already exists.` };
			}
			return {
				ok: true,
				event: {
					type: "add_evidence",
					id,
					kind: action.kind,
					summary,
					uri: uri || undefined,
					verified: action.verified,
					outcome: action.outcome,
					requirementKey: action.requirementKey,
					now,
				},
			};
		}
		case "progress":
			return { ok: true, event: { type: "progress", now } };
		case "no_progress":
			return { ok: true, event: { type: "no_progress", now } };
		case "increment":
			return { ok: false, error: "increment must be expanded by applyGoalAction." };
		case "complete": {
			const blockers: string[] = [];
			if (!hasCurrentCorrectedOutcomeProof(state))
				blockers.push(
					"Cannot complete goal: the corrected owner outcome still requires fresh whole-outcome coverage review.",
				);
			const unsatisfied = state.requirements.filter((requirement) => requirement.status !== "satisfied");
			if (unsatisfied.length > 0)
				blockers.push(
					`Cannot complete goal: ${unsatisfied.length} requirement(s) not satisfied (${unsatisfied.map((requirement) => requirement.id).join(", ")}).`,
				);
			const activeGoalLaneIds = [...new Set(options?.activeGoalLaneIds ?? [])];
			if (activeGoalLaneIds.length > 0)
				blockers.push(
					`Cannot complete goal: goal-owned worker lane(s) are still active (${activeGoalLaneIds.join(", ")}). Wait for their terminal handoffs or explicitly cancel them first.`,
				);
			const openStepIds = findOpenTaskStepIds(options?.openTaskSteps);
			if (openStepIds.length > 0)
				blockers.push(
					`Cannot complete goal: open task_steps work remains (${openStepIds.join(", ")}). Complete or explicitly cancel those steps first.`,
				);
			const { running, unreadFailures } = findBlockingToolTasks(state, options);
			if (running.length > 0)
				blockers.push(
					`Cannot complete goal: goal-owned or cited tool_task(s) are still running (${running.join(", ")}). Wait once via tool_task, then record the terminal result.`,
				);
			if (unreadFailures.length > 0)
				blockers.push(
					`Cannot complete goal: failed verification awaits delivery (${unreadFailures.join(", ")}). Read the result with tool_task wait before retrying completion.`,
				);
			const activePipeline = options?.activePipeline;
			if (activePipeline?.status === "active")
				blockers.push(
					`Cannot complete goal: pipeline '${activePipeline.pipelineName}' run '${activePipeline.runId}' is still active. Increment or abandon it first.`,
				);
			const requireVerifiedEvidence = options?.requireVerifiedEvidenceForCompletion ?? true;
			if (requireVerifiedEvidence) {
				const missingProof = state.requirements.filter(
					(requirement) =>
						requirement.status === "satisfied" && getTrustedRequirementEvidence(state, requirement).length === 0,
				);
				if (missingProof.length > 0)
					blockers.push(
						`Cannot complete goal: requirement(s) lack verified evidence (${missingProof.map((requirement) => requirement.id).join(", ")}). Record verified or user-confirmed evidence and cite it in satisfy_requirement.`,
					);
			}
			if (blockers.length > 0) return { ok: false, error: blockers.join("\n") };
			return {
				ok: true,
				event: { type: "complete_goal", acceptanceOverride: !requireVerifiedEvidence, now },
			};
		}
		case "pause_goal":
			return { ok: true, event: { type: "pause_goal", now } };
		case "block_goal": {
			const reason = action.reason.trim();
			if (!reason) return { ok: false, error: "block_goal requires a non-empty reason." };
			if (state.stallTurns < MIN_AGENT_BLOCK_STALL_TURNS) {
				return {
					ok: false,
					error: `Cannot block goal: the host has recorded ${state.stallTurns}/${MIN_AGENT_BLOCK_STALL_TURNS} consecutive no-progress goal turns. Keep the goal active until the same verified owner/approval boundary or capability impossibility persists for at least three consecutive no-progress goal turns despite distinct recovery approaches, and no meaningful progress is possible without owner input or external change.`,
				};
			}
			return { ok: true, event: { type: "block_goal", reason, now } };
		}
		default:
			return { ok: false, error: "Unknown goal action." };
	}
}

/**
 * Complete a goal on explicit user authority, even when requirements remain open or
 * blocked. Agent-facing `complete` stays evidence-gated; this path is reserved for
 * direct user lifecycle controls.
 */
export function completeGoalManually(current: GoalState | undefined, now: string): GoalActionResult {
	if (!current) {
		return refuseGoalAction({ kind: "no_goal", action: "complete" });
	}
	if (current.status === "completed") {
		return refuseGoalAction({ kind: "goal_already_completed", goalId: current.goalId });
	}
	if (current.status === "cancelled") {
		return refuseGoalAction({ kind: "goal_already_cancelled", goalId: current.goalId });
	}
	return { ok: true, state: applyGoalEvent(current, { type: "complete_goal_manually", now }) };
}

/** Render a compact human-readable summary of the ledger after an action. */
export function summarizeGoalState(
	state: GoalState,
	options?: { action?: GoalAction; openTaskSteps?: readonly OpenTaskStepRef[] },
): string {
	const lines = [formatGoalRecord(projectGoalRecord(state))];
	const ledgerLine = formatRequirementsLedgerLine(state);
	if (ledgerLine) lines.push(ledgerLine);
	if (options?.action) {
		lines.push(...buildGoalTaskCrossVisibilityNudges(options.action, state, options.openTaskSteps));
	}
	return lines.join("\n");
}

/**
 * Read-only goal⇄task cross-visibility (bounded slice — no shared state machine).
 *
 * `goal-tool-core` never reads or mutates task state itself (it stays pure); callers that DO
 * have access to the branch-scoped open task steps (e.g. via `buildGoalRuntimeSnapshot`) may
 * pass them through here to surface a nudge in the tool response when an open task_steps step is
 * explicitly linked to, or conservatively appears to reference, a requirement the agent just
 * satisfied or completed. Task state is never written from goal code — this only reads an
 * already-resolved, caller-supplied summary.
 */
export interface OpenTaskStepRef {
	id: string;
	content: string;
	requirementIds?: readonly string[];
	evidence?: readonly string[];
	pipelineRunId?: string;
	pipelineStageId?: string;
}

function findOpenTaskStepIds(openTaskSteps: readonly OpenTaskStepRef[] | undefined): string[] {
	return openTaskSteps?.map((step) => step.id) ?? [];
}

function findBlockingToolTasks(state: GoalState, options?: ApplyGoalActionOptions) {
	const tasks = options?.backgroundToolTasks ?? [];
	const running: string[] = [];
	const unreadFailures: string[] = [];
	if (tasks.length === 0) return { running, unreadFailures };
	const citedUris = state.evidence.flatMap((evidence) =>
		(evidence.kind === "tool" || evidence.kind === "test") && evidence.uri ? [evidence.uri] : [],
	);
	const cited = collectCitedToolTasks(tasks, citedUris);
	for (const task of tasks) {
		if (task.goalId !== state.goalId && !cited.has(task)) continue;
		if (task.status === "running") running.push(task.taskId);
		// A wait can mark a record observed before its result reaches the transcript.
		else if (
			task.terminalDelivery === "pending" &&
			task.piVerification?.status === "failed" &&
			(task.piVerification.originTaskId !== task.taskId ||
				!options?.verificationTracker?.isBackgroundResultSuperseded(task.piVerification.id, task.taskId))
		)
			unreadFailures.push(task.taskId);
	}
	return { running, unreadFailures };
}

/**
 * Nudge lines for open task steps that reference any of `requirementIds` (deduped per
 * requirement, one line naming every referencing step). Empty when there is nothing to say.
 */
export function findRequirementCrossReferenceNudges(
	state: GoalState,
	requirementIds: readonly string[],
	openTaskSteps: readonly OpenTaskStepRef[],
): string[] {
	if (openTaskSteps.length === 0 || requirementIds.length === 0) return [];
	const nudges: string[] = [];
	for (const requirementId of requirementIds) {
		const requirement = state.requirements.find((candidate) => candidate.id === requirementId);
		if (!requirement) continue;
		const referencing = openTaskSteps.filter((step) => taskStepReferencesRequirement(step, requirement));
		if (referencing.length === 0) continue;
		const stepList = referencing.map((step) => step.id).join(", ");
		nudges.push(
			`Note: open task step(s) ${stepList} appear to reference satisfied requirement '${requirement.id}' -- consider updating them via task_steps once covered.`,
		);
	}
	return nudges;
}

/**
 * After 'satisfy_requirement' or 'complete', nudge lines for linked open task steps. Returns `[]`
 * for every other action, or when
 * `openTaskSteps` was not supplied (the default -- backward compatible, no behavior change for
 * callers that do not pass task-step context).
 */
export function buildGoalTaskCrossVisibilityNudges(
	action: GoalAction,
	state: GoalState,
	openTaskSteps: readonly OpenTaskStepRef[] | undefined,
): string[] {
	if (!openTaskSteps || openTaskSteps.length === 0) return [];
	if (action.action === "satisfy_requirement") {
		return findRequirementCrossReferenceNudges(state, [action.requirementId.trim()], openTaskSteps);
	}
	if (action.action === "complete") {
		const satisfiedIds = state.requirements
			.filter((requirement) => requirement.status === "satisfied")
			.map((requirement) => requirement.id);
		return findRequirementCrossReferenceNudges(state, satisfiedIds, openTaskSteps);
	}
	return [];
}
