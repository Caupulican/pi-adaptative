import { isAbsolute, win32 } from "node:path";
import type { TaskBrief } from "../../kernel/comms-records.ts";
import type { ExecutionContext } from "../../kernel/index.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { HostEventSubscriptionInput } from "../events/host-event-contract.ts";
import type { FleetRank } from "../fleet/fleet-types.ts";
import type { KnowledgeGrantReference } from "../memory/knowledge-grant.ts";
import { parseBoundedStringArray } from "../orchestration/bounded-string-array.ts";
import {
	type HarnessCapability,
	isHarnessCapability,
	MAX_ORCHESTRATION_MODEL_ID_LENGTH,
	MAX_ORCHESTRATION_MODEL_PROVIDER_LENGTH,
	MAX_WORKER_AUTHORITY_PATH_LENGTH,
	type ManagedLanePlacement,
	ORCHESTRATION_THINKING_LEVELS,
	type OrchestrationDelegationLimits,
	type OrchestrationThinkingLevel,
	type RiskBudget,
	WORKER_ROLES,
	type WorkerRole,
} from "../orchestration/contracts.ts";
import type { ObjectiveRouteOrigin } from "../orchestration/dispatch-request-fields.ts";
import type { ModelTransferDispatch } from "../orchestration/model-transfer.ts";
import { parseRiskBudget } from "../orchestration/risk-budget.ts";
import type {
	WorkerReceiptAdmission,
	WorkerReceiptAnchor,
	WorkerReceiptOrigin,
} from "../orchestration/worker-receipt-origin.ts";
import { hasOnlyKeys, isPlainRecord } from "../util/value-guards.ts";
import type { ResolvedWorkerProfilePreset } from "./worker-profile-resolver.ts";
import type { WorkerSavedIntent } from "./worker-saved-intent.ts";

/** Upper bound on extra write roots one delegation may name. */
export const MAX_WORKER_AUTHORITY_WRITE_PATHS = 16;
/** Upper bound on read roots one delegation may name. */
export const MAX_WORKER_AUTHORITY_READ_PATHS = 16;

/** Runtime-owned task correlation retained with a durable worker dispatch. Never model-settable. */
export interface WorkerDelegationTaskContext {
	requirementIds: readonly string[];
	dependsOnTaskIds: readonly string[];
	acceptanceCriterionIds: readonly string[];
	/**
	 * Optional runtime narrowing of the owner-admitted profile resources. An empty list does not
	 * suppress owner resources: admission expands it to the immutable profile pointer set and
	 * persists that exact selection with the attempt.
	 */
	resourcePointerIds: readonly string[];
}

export interface WorkerDelegationModelRequest {
	provider: string;
	modelId: string;
}

/**
 * Trusted caller execution preferences compiled into an immutable, inherited runtime grant.
 * The model-facing `delegate` adapter intentionally exposes a budget-free subset.
 */
export interface WorkerDelegationAuthorityRequest {
	role?: WorkerRole;
	model?: WorkerDelegationModelRequest;
	/**
	 * Host-only: the owner themselves chose `model` (an owner-made bot's model), so the subscription-first check on
	 * explicit models does not apply. The model-facing `delegate` adapter never sets it.
	 */
	modelChosenBy?: "owner";
	thinkingLevel?: OrchestrationThinkingLevel;
	capabilities?: readonly HarnessCapability[];
	toolNames?: readonly string[];
	/** Narrow direct tools to reads while retaining the host-provided worker shell. */
	readOnly?: boolean;
	/**
	 * Host-only: keep the write tools but give the worker the read-only shell (`readOnly`'s shell rules: no edit of an
	 * existing file, no network, no test or type-check run). The delegate tool schema never sets it.
	 */
	shellReadOnly?: boolean;
	/** One model-selectable workspace focus. The host derives cwd plus symmetric read/write scope. */
	path?: string;
	/**
	 * Explicit extra write roots beside the worker's cwd (sibling repositories, output directories). A worker
	 * writes only inside its cwd unless the caller names more here; reads are unaffected.
	 */
	writePaths?: readonly string[];
	/**
	 * Host-only: the roots the worker may read, absolute. The worker's read tools, `repo_read`, `lookup` and its read-only
	 * shell read nothing outside them (the shell's own scratch directory aside), in every mode; credential and harness
	 * stores stay denied. An empty list reads nothing from disk. Absent keeps today's read scope. The model-facing
	 * `delegate` adapter never sets it.
	 */
	readPaths?: readonly string[];
	budget?: RiskBudget;
}

export class WorkerDelegationRequestError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorkerDelegationRequestError";
	}
}

function uniqueStringArray(value: unknown, label: string, options: { maxEntries?: number; maxLength?: number } = {}) {
	return parseBoundedStringArray(value, {
		...options,
		trim: true,
		invalidMessage: `${label} must contain bounded, non-empty strings.`,
		duplicateMessage: `${label} must contain unique strings.`,
		createError: (message) => new WorkerDelegationRequestError(message),
	});
}

/** Admission returns a refusal to the caller. Fanout attaches its own slice identity to parse errors. */
export function admitWorkerAuthority(
	value: unknown,
): { ok: true; authority: WorkerDelegationAuthorityRequest | undefined } | { ok: false; skipReason: string } {
	try {
		return { ok: true, authority: value === undefined ? undefined : parseWorkerDelegationAuthorityRequest(value) };
	} catch (error) {
		return {
			ok: false,
			skipReason: `orchestration_authority_invalid:${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/** Parse a caller authority request before it reaches admission or durable state. */
export function parseWorkerDelegationAuthorityRequest(value: unknown): WorkerDelegationAuthorityRequest {
	if (!isPlainRecord(value)) throw new WorkerDelegationRequestError("Delegation authority must be an object.");
	if (
		!hasOnlyKeys(value, [
			"role",
			"model",
			"modelChosenBy",
			"thinkingLevel",
			"capabilities",
			"toolNames",
			"readOnly",
			"shellReadOnly",
			"path",
			"writePaths",
			"readPaths",
			"budget",
		])
	) {
		throw new WorkerDelegationRequestError("Delegation authority contains an unsupported field.");
	}
	if (value.readOnly !== undefined && typeof value.readOnly !== "boolean") {
		throw new WorkerDelegationRequestError("Delegation authority readOnly must be a boolean.");
	}
	if (value.shellReadOnly !== undefined && typeof value.shellReadOnly !== "boolean") {
		throw new WorkerDelegationRequestError("Delegation authority shellReadOnly must be a boolean.");
	}
	if (value.modelChosenBy !== undefined && value.modelChosenBy !== "owner") {
		throw new WorkerDelegationRequestError("Delegation authority modelChosenBy must be owner.");
	}
	if (value.role !== undefined && !WORKER_ROLES.includes(value.role as WorkerRole)) {
		throw new WorkerDelegationRequestError("Delegation authority role is invalid.");
	}
	if (
		value.thinkingLevel !== undefined &&
		!ORCHESTRATION_THINKING_LEVELS.includes(value.thinkingLevel as OrchestrationThinkingLevel)
	) {
		throw new WorkerDelegationRequestError("Delegation authority thinkingLevel is invalid.");
	}
	let model: WorkerDelegationModelRequest | undefined;
	if (value.model !== undefined) {
		if (
			!isPlainRecord(value.model) ||
			!hasOnlyKeys(value.model, ["provider", "modelId"]) ||
			typeof value.model.provider !== "string" ||
			!value.model.provider.trim() ||
			value.model.provider.length > MAX_ORCHESTRATION_MODEL_PROVIDER_LENGTH ||
			typeof value.model.modelId !== "string" ||
			!value.model.modelId.trim() ||
			value.model.modelId.length > MAX_ORCHESTRATION_MODEL_ID_LENGTH
		) {
			throw new WorkerDelegationRequestError("Delegation authority model is invalid.");
		}
		model = { provider: value.model.provider.trim(), modelId: value.model.modelId.trim() };
	}
	let capabilities: HarnessCapability[] | undefined;
	if (value.capabilities !== undefined) {
		const parsed = uniqueStringArray(value.capabilities, "Delegation authority capabilities");
		if (!parsed.every(isHarnessCapability)) {
			throw new WorkerDelegationRequestError("Delegation authority contains an unknown capability.");
		}
		capabilities = parsed;
	}
	const toolNames =
		value.toolNames === undefined ? undefined : uniqueStringArray(value.toolNames, "Delegation authority toolNames");
	const workspacePath =
		value.path === undefined
			? undefined
			: typeof value.path === "string" &&
					value.path.trim() &&
					!value.path.includes("\0") &&
					value.path.length <= MAX_WORKER_AUTHORITY_PATH_LENGTH
				? value.path.trim()
				: undefined;
	if (value.path !== undefined && workspacePath === undefined) {
		throw new WorkerDelegationRequestError("Delegation authority path must be a bounded, non-empty string.");
	}
	const writePaths =
		value.writePaths === undefined
			? undefined
			: uniqueStringArray(value.writePaths, "Delegation authority writePaths", {
					maxEntries: MAX_WORKER_AUTHORITY_WRITE_PATHS,
					maxLength: MAX_WORKER_AUTHORITY_PATH_LENGTH,
				});
	if (writePaths?.some((entry) => entry.includes("\0"))) {
		throw new WorkerDelegationRequestError("Delegation authority writePaths must be bounded, non-empty strings.");
	}
	const readPaths =
		value.readPaths === undefined
			? undefined
			: uniqueStringArray(value.readPaths, "Delegation authority readPaths", {
					maxEntries: MAX_WORKER_AUTHORITY_READ_PATHS,
					maxLength: MAX_WORKER_AUTHORITY_PATH_LENGTH,
				});
	if (readPaths?.some((entry) => entry.includes("\0") || (!isAbsolute(entry) && !win32.isAbsolute(entry)))) {
		throw new WorkerDelegationRequestError("Delegation authority readPaths must be absolute paths.");
	}
	let budget: RiskBudget | undefined;
	try {
		budget = value.budget === undefined ? undefined : parseRiskBudget(value.budget, "Delegation authority budget");
	} catch (error) {
		throw new WorkerDelegationRequestError(error instanceof Error ? error.message : String(error));
	}
	return {
		...(value.role ? { role: value.role as WorkerRole } : {}),
		...(model ? { model } : {}),
		...(model && value.modelChosenBy === "owner" ? { modelChosenBy: "owner" as const } : {}),
		...(value.thinkingLevel ? { thinkingLevel: value.thinkingLevel as OrchestrationThinkingLevel } : {}),
		...(capabilities ? { capabilities } : {}),
		...(toolNames ? { toolNames } : {}),
		...(value.readOnly !== undefined ? { readOnly: value.readOnly } : {}),
		...(value.shellReadOnly === true ? { shellReadOnly: true } : {}),
		...(workspacePath ? { path: workspacePath } : {}),
		...(writePaths && writePaths.length > 0 ? { writePaths } : {}),
		// An empty read scope is a scope (it reads nothing): only an absent field is left out.
		...(readPaths !== undefined ? { readPaths } : {}),
		...(budget ? { budget } : {}),
	};
}

/**
 * Explicit, justified intent to run an independent copy beside the specialists this session already
 * has. It is a caller INTENT, never authority: grant, capacity, verifier and directory admission all
 * still apply to whatever it admits.
 */
export interface WorkerParallelWorkIntent {
	/** Specialists this work must not share a context with. */
	independentOf: readonly string[];
	/** Why a separate context is required; retained for review, never interpreted as permission. */
	justification: string;
}

export const MAX_PARALLEL_WORK_JUSTIFICATION_LENGTH = 1_024;

/** Parse a caller's independent-parallel intent before it reaches admission. */
export function parseWorkerParallelWorkIntent(value: unknown) {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, ["independentOf", "justification"])) {
		throw new WorkerDelegationRequestError("Delegation parallel work intent contains an unsupported field.");
	}
	const justification = typeof value.justification === "string" ? value.justification.trim() : "";
	if (!justification || justification.length > MAX_PARALLEL_WORK_JUSTIFICATION_LENGTH) {
		throw new WorkerDelegationRequestError("Delegation parallel work intent requires a bounded justification.");
	}
	return {
		independentOf: uniqueStringArray(value.independentOf ?? [], "Delegation parallel work independentOf"),
		justification,
	} satisfies WorkerParallelWorkIntent;
}

/** A profile is an optional preset; authority is compiled and persisted by the host. */
export interface WorkerDelegationRequest {
	/** Host-only first group-peer message, retained with the durable dispatch. */
	initialPeer?: import("../orchestration/contracts.ts").OrchestrationDispatchRequest["initialPeer"];
	/** Host-only objective decision that submitted this task. */
	readonly objectiveRouteOrigin?: ObjectiveRouteOrigin;
	/** Host-only link to the durable command that reserved this successor. */
	modelTransfer?: ModelTransferDispatch;
	instructions: string;
	/** Exact canonical references for this task only; omission grants no owner knowledge. */
	knowledge?: readonly KnowledgeGrantReference[];
	/** Exact event subjects admitted atomically with this task, never inherited from an earlier task. */
	subscriptions?: readonly HostEventSubscriptionInput[];
	/** The structured task `instructions` was rendered from; stored beside it on the dispatch. */
	brief?: TaskBrief;
	/** Host-captured parent lineage. Never exposed in the model-facing schema. */
	receiptOrigin?: WorkerReceiptOrigin;
	/** Host-captured provenance of the task; see `OrchestrationDispatchRequest.turnOrigin`. */
	turnOrigin?: TurnOriginRecord;
	/** Process-local command fence, omitted from durable requests. */
	assertReceiptAdmission?: WorkerReceiptAdmission;
	/** Storage-free original command position, before task-directory admission awaits. */
	receiptOriginAnchor?: WorkerReceiptAnchor;
	/** Host-owned objective; null explicitly detaches recovered work from a later foreground goal. */
	objectiveId?: string | null;
	/**
	 * Host-only delegation objective the start belongs to (a leader's brokered bot). The task takes it instead of the
	 * foreground goal, so the start carries no goal; never set by the model-facing delegate or assign schemas.
	 */
	delegationObjectiveId?: string;
	/**
	 * Host-only delegation limits this start's compiled runtime is granted: a leader's runtime declares the children and
	 * depth it may start (ceilings still apply). Absent leaves the runtime a leaf. Never set by the model-facing schemas.
	 */
	delegationLimits?: OrchestrationDelegationLimits;
	/**
	 * Host-only: the start is a leader bot's runtime; selects `modelPins.leader`. Never set by the model-facing schemas.
	 */
	leaderRuntime?: boolean;
	/**
	 * Host-only: the explicit model is the bot record's own; it outranks the default pin. Never set by the model-facing schemas.
	 */
	modelFromBotRecord?: boolean;
	/**
	 * Host-only: the compiled worker reports the routine `progress` section of `submit_report`. Set only for a routine's run
	 * (its saved intent is captured with it); absent leaves the report without it. Never set by the model-facing schemas.
	 */
	reportsProgress?: boolean;
	/** Host-only report capability for read-only work placed by another machine. */
	reportsLeaderActions?: true;
	/**
	 * Host-only: `shared` keeps the start in the checkout it runs in, so a fresh writer is not moved into a worktree lane. A
	 * rerun of a shared original sets it. `worktree` requires a worktree lane: a start that cannot get one is refused, never
	 * run shared. Absent leaves the isolation policy in charge.
	 */
	isolation?: "shared" | "worktree";
	/** Host-owned staging directory expires when this call returns. Its worker cannot queue or reuse a standing conversation. */
	readonly turnScopedWorkspace?: true;

	/** Host-only: the rerun is a new attempt of this task (an escalation rung on a non-completed source). */
	attemptOf?: { readonly taskId: string };
	/** Host-only: the rerun is a successor task that supersedes this completed source task (`X1` escalation rung). */
	supersedesTaskId?: string;
	/** Host-only: outcome id of the escalation rung (`X1`/`X2`/`X3`), present even when the source agent was pruned (`X3`). */
	escalationOutcomeId?: string;
	/** Host-only durable authorization for a scheduled task; never exposed in the delegate schema. */
	savedIntent?: WorkerSavedIntent;
	/** Host-admitted task context for a fresh dispatch; never exposed in the model schema. */
	executionContext?: ExecutionContext;
	/**
	 * Host-owned soul of the persistent bot this start belongs to. Admission fixes it in the new worker's execution
	 * contract apart from any profile soul, and it opens the worker's system prompt before that soul on every turn of
	 * that worker. Runtime-owned: the delegate tool builds requests from named fields and cannot set it.
	 */
	botSoul?: string;
	profileId?: string;
	authority?: WorkerDelegationAuthorityRequest;
	/** Host-only: the selected model must match live admission before this route can run. */
	requireExactModel?: boolean;
	/** Tool-facing immutable birth-context selection for a newly admitted logical worker. */
	forkTurns?: string;
	/** Runtime-owned creator identity retained for recovery of legacy durable records. */
	parentAgentId?: string;
	/** Runtime-owned correlation for an automatically dispatched verifier; never model-settable. */
	verificationOfTaskId?: string;
	verificationOfAttemptId?: string;
	/**
	 * Host-only: the verifier preset a plan review runs as, derived from its subject (`resolvePlanVerifierPreset`). Used only with
	 * `reviewOf`, in place of a profile-store lookup of `profileId`. Never model-settable.
	 */
	verifierPreset?: ResolvedWorkerProfilePreset;
	/**
	 * Host-only: the review run's anchor, the first worker result a plan verify step checks. The review's prompt, claim and trusted
	 * evidence name it; the run reconciles nothing. Never model-settable.
	 */
	reviewOf?: {
		readonly taskId: string;
		readonly attemptId: string;
		readonly reviewedFiles?: readonly string[];
		readonly reviewedSubjectTaskIds?: readonly string[];
		readonly subjectModels?: ReadonlyArray<{ readonly provider: string; readonly modelId: string }>;
	};
	/** Host-only: the plan step this request runs (set from its fleet dispatch). Never model-settable. */
	planStep?: ManagedLanePlacement & { readonly plan: NonNullable<ManagedLanePlacement["plan"]>; readonly deep?: true };
	/**
	 * Host-only: where the lane waits in its flow, as its fleet dispatch demands it; a restart reads it again from the plan
	 * (`plan-step-rank.ts`). Absent, the lane waits as ordinary work. Never model-settable.
	 */
	fleetRank?: FleetRank;
	/** Runtime-owned durable task correlation; the delegate tool schema intentionally omits this. */
	taskContext?: WorkerDelegationTaskContext;
	/**
	 * Explicit independent-parallel intent. Present means the caller deliberately wants a separate
	 * context beside an existing compatible specialist; it never widens a grant or a capacity bound.
	 */
	parallelWork?: WorkerParallelWorkIntent;
	/**
	 * Host-owned durable replay identity for this start (the model-facing tool derives it from its own
	 * tool call). A reused start carries it into the specialist's mailbox so a replayed call returns
	 * the same task instead of appending another one.
	 */
	messageReplayKey?: string;
	/**
	 * Optional preferred agent/lane identifier for this delegation start (for example, persistent bot names).
	 * If available, the worker attempt will bind directly to this id instead of a generic candidate id.
	 */
	preferredAgentId?: string;
	/**
	 * The caller named this exact specialist AND supplied explicit options. Admission compiles those
	 * options and the specialization decision must land on this agent; anything else means the options
	 * describe different work, which is refused rather than silently started somewhere else.
	 */
	reuseAgentId?: string;
	/** Canonical host provenance: direct owner chat with a bot or group. */
	ownerDirect?: true;
}

/**
 * Whether the runtime, not the run in progress, starts this root worker: a saved intent's occurrence, a verifier and a plan
 * step. The run in progress did not ask for such a start, so its origin is not the worker's. A plan is stated only in the
 * owner's own turn (the third-party gate refuses every `plan` action), and its steps are released whenever they become
 * ready: a step released while a third party's run happens to be in progress is still the owner's.
 */
export function carriesOwnOrigin(request: WorkerDelegationRequest): boolean {
	return Boolean(
		request.savedIntent ||
			request.verificationOfTaskId ||
			request.planStep ||
			request.attemptOf ||
			request.supersedesTaskId ||
			request.escalationOutcomeId,
	);
}

/** Did the caller explicitly, justifiably ask for an independent copy? */
export function hasIndependentParallelIntent(request: WorkerDelegationRequest): boolean {
	if (!request.parallelWork) return false;
	parseWorkerParallelWorkIntent(request.parallelWork);
	return true;
}

/**
 * Whether a request always starts its own worker and is never matched to a specialist's standing conversation. A verifier or a
 * review run keeps its independence. A child belongs to its parent agent. A third party's words never enter a conversation that
 * later owner work would read. An escalation rung (`X1` successor, `X2` attempt rerun or `X3` unlinked rerun) runs on its own
 * isolated worker rather than entering an idle specialist's standing conversation. A plan step runs from its own self-contained
 * brief beside its sibling steps: matched to a specialist that a sibling keeps busy, it would wait for that sibling to finish
 * instead of running in parallel.
 */
export function startsOwnWorker(request: WorkerDelegationRequest): boolean {
	return Boolean(
		request.turnScopedWorkspace ||
			request.verificationOfTaskId ||
			request.reviewOf ||
			request.parentAgentId ||
			request.turnOrigin?.thirdParty ||
			request.attemptOf ||
			request.supersedesTaskId ||
			request.escalationOutcomeId ||
			request.planStep,
	);
}

/**
 * Host-owned: a fan-out member still needs an agent identity and, possibly, a queue slot.
 * Admission judges fleet headroom for all members before any starts, so a group does not start
 * half of its members and then hit a cap. Declared predecessors make the member queue first.
 */
export interface WorkerFanoutAdmissionMember {
	request: WorkerDelegationRequest;
	dependencyGated: boolean;
}
