import type { LeaderAction } from "../../kernel/leader-action.ts";
import type { AgentIdentityContract, ResourcePointer } from "../../kernel/session/agent-identity.ts";
import type { HostEventSubscriptionInput } from "../events/host-event-contract.ts";
import type { KnowledgeGrantReference } from "../memory/knowledge-grant.ts";
import type { BotPeerIdentity } from "./bot-peer.ts";
import type { ObjectiveRouteOrigin } from "./dispatch-request-fields.ts";
import type { WorkerReceiptOrigin } from "./worker-receipt-origin.ts";
import type { WorkerResultReceipts } from "./worker-result-receipts.ts";

export {
	type AgentIdentityContract,
	type AgentResumeContext,
	isResourcePointerKind,
	MAX_ORCHESTRATION_IDENTIFIER_LENGTH,
	MAX_WORKER_AUTHORITY_PATH_LENGTH,
	RESOURCE_POINTER_KINDS,
	type ResourcePointer,
	type ResourcePointerKind,
} from "../../kernel/session/agent-identity.ts";

import type { JsonObject, JsonValue, WorkerReportProgress } from "../../kernel/autonomy-contracts.ts";
import { HARNESS_CAPABILITIES, type HarnessCapability } from "../../kernel/capability-contract.ts";
import { renderTaskBrief, type TaskBrief } from "../../kernel/comms-records.ts";
import { VALID_THINKING_LEVELS } from "../../kernel/thinking-level.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { ExecutionContext } from "../../kernel/utils/paths.ts";
import { DEFAULT_MAX_BYTES } from "../../kernel/utils/truncate.ts";
import { isPlainRecord, isPositiveSafeInteger } from "../util/value-guards.ts";
import type { WorkerContextForkReference } from "./worker-context-fork-reference.ts";

export { HARNESS_CAPABILITIES, type HarnessCapability } from "../../kernel/capability-contract.ts";

/**
 * Versioned control-plane contracts. These records are the durable truth exchanged between the
 * deterministic kernel/runtime and replaceable execution-plane workers. They deliberately do not
 * contain callbacks, provider objects, tool implementations, or transcript messages.
 */

export const ORCHESTRATION_SCHEMA_VERSION = 1 as const;

/** Shared durable-control bounds. Keep persisted orchestration records small enough to replay safely. */
export const MAX_ORCHESTRATION_MODEL_PROVIDER_LENGTH = 128;
export const MAX_ORCHESTRATION_MODEL_ID_LENGTH = 512;
export const MAX_ORCHESTRATION_DESCRIPTION_LENGTH = 4 * 1024;
/** Worker terminal summaries use the same inline byte ceiling as ordinary tool output. */
export const MAX_ORCHESTRATION_WORKER_RESULT_SUMMARY_BYTES = DEFAULT_MAX_BYTES;
export const MAX_ORCHESTRATION_COLLECTION_LENGTH = 64;
/** Goal requirements and their durable objective criteria share this cardinality bound. */
export const MAX_ORCHESTRATION_ACCEPTANCE_CRITERIA = 256;
export const MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH = 16 * 1024;
/** Shared bound for durable worker mailbox replay keys and first-contact dispatches. */
export const MAX_MAILBOX_IDEMPOTENCY_KEY_CHARS = 2_048;

/**
 * Whether a dispatch's task text states its brief: the brief's own rendering is in the text, whole and unchanged. A brief and
 * its text are one fact stated twice, so a record whose text does not state its brief would name a task the worker was not
 * given. A task started from a brief alone has that rendering as its whole text. The host may frame it instead: a plan
 * step's text puts its header, the plan's title and its inputs around the step's brief, and a rerun's text puts the lines
 * about what is left before the original task.
 */
export function dispatchTextStatesBrief(instructions: string, brief: TaskBrief): boolean {
	return instructions.includes(renderTaskBrief(brief));
}
/**
 * Lifetime ceilings for the retained hot projection. Terminal records and retired bindings stay
 * until retention releases them past the replay floor, so agent bindings and notifications keep
 * headroom above the live 256-agent fleet cap and per-attempt/approval notification pairs.
 */
export const MAX_ORCHESTRATION_AGENT_BINDINGS = 1024;
export const MAX_ORCHESTRATION_OBJECTIVES = 256;
export const MAX_ORCHESTRATION_TASKS = 256;
export const MAX_ORCHESTRATION_ATTEMPTS = 256;
export const MAX_ORCHESTRATION_CHECKPOINTS = 4_096;
export const MAX_ORCHESTRATION_APPROVALS = 256;
/** Approval prompts, terminal handoffs, and custom notices share one hot notification map. */
export const MAX_ORCHESTRATION_NOTIFICATIONS = 1024;
/** Parent writes one attempt's away run may hold until the parent imports them: claims, notices and reports. */
export const MAX_ORCHESTRATION_ATTEMPT_PARENT_WRITES = 16;
/** Independent observations keep their original quota; goal coverage has a separate bounded slot per criterion. */
export const MAX_ORCHESTRATION_OBJECTIVE_EVIDENCE = 512;
export const MAX_ORCHESTRATION_OBJECTIVE_GOAL_COVERAGE = MAX_ORCHESTRATION_ACCEPTANCE_CRITERIA;
export const MAX_ORCHESTRATION_OBJECTIVE_EVIDENCE_ROWS =
	MAX_ORCHESTRATION_OBJECTIVE_EVIDENCE + MAX_ORCHESTRATION_OBJECTIVE_GOAL_COVERAGE;
export const MAX_ORCHESTRATION_EVIDENCE = 4_096;
export const MAX_ORCHESTRATION_CHECKPOINT_SUMMARY_LENGTH = 4 * 1024;
/** Absolute lineage bound retained for legacy durable-record recovery. New native workers are leaves. */
export const MAX_ORCHESTRATION_AGENT_DEPTH = 8;
/** Direct-child bound retained for legacy durable-record recovery. New native workers admit none. */
export const MAX_ORCHESTRATION_DIRECT_CHILDREN = 64;
/** One changed retained map value; aggregate projection accounting remains the authoritative ceiling. */
export const MAX_ORCHESTRATION_RETAINED_RECORD_BYTES = 1024 * 1024;
/** Leaves room for bounded idempotency evidence and the snapshot envelope below the on-disk ceiling. */
export const MAX_ORCHESTRATION_PROJECTION_BYTES = 24 * 1024 * 1024;
export const MAX_ORCHESTRATION_SNAPSHOT_IDEMPOTENCY_BYTES = 4 * 1024 * 1024;
export const MAX_ORCHESTRATION_PROJECTION_SNAPSHOT_BYTES = 32 * 1024 * 1024;
/** Matches the bounded worker/process result contract retained by the execution plane. */
export const MAX_ORCHESTRATION_PROCESS_OUTPUT_BYTES = 512 * 1024;
export const MAX_WORKER_AUTHORITY_PATHS = 64;
export const MAX_WORKER_SOUL_LENGTH = 16 * 1024;

export const WORKER_ROLES = [
	"orchestrator",
	"planner",
	"explorer",
	"implementer",
	"operator",
	"verifier",
	"database",
] as const;
export type WorkerRole = (typeof WORKER_ROLES)[number];

export const ORCHESTRATION_THINKING_LEVELS = VALID_THINKING_LEVELS;
export type OrchestrationThinkingLevel = (typeof ORCHESTRATION_THINKING_LEVELS)[number];

export interface OrchestrationModelBinding {
	provider: string;
	modelId: string;
	thinkingLevel: OrchestrationThinkingLevel;
}

export interface OrchestrationModelPolicy {
	mode: "fixed" | "ordered-fallback";
	candidates: readonly OrchestrationModelBinding[];
}

/** Constrained direct-argv launcher policy. This is allowlisting, not OS/container isolation. */
export interface OrchestrationExecutionPolicy {
	allowedExecutables: readonly string[];
	allowedEnvironmentVariables: readonly string[];
	maxOutputBytes: number;
}

/** Legacy lineage limits retained in immutable snapshots; newly compiled native profiles use zeros. */
export interface OrchestrationDelegationLimits {
	/** Greatest recovered AgentBindingContract.depth the durable host may retain. */
	maxDepth: number;
	/** Greatest number of recovered direct-child identities the durable host may retain. */
	maxChildrenPerAgent: number;
	/** Greatest number of recovered non-root identities across this durable session. */
	maxNestedAgentsPerSession?: number;
}

export const OBJECTIVE_STATUSES = ["active", "paused", "completed", "cancelled"] as const;
export type ObjectiveStatus = (typeof OBJECTIVE_STATUSES)[number];

/** Whether an objective takes new tasks and attempts: only an active one does; paused, completed and cancelled refuse them. */
export function objectiveTakesNewWork(objective: { readonly status: ObjectiveStatus } | undefined): boolean {
	return objective?.status === "active";
}

/** Whether an objective is paused: its held work waits until it is resumed (or closed, which releases it). */
export function objectiveIsPaused(objective: { readonly status: ObjectiveStatus } | undefined): boolean {
	return objective?.status === "paused";
}

export const TASK_STATUSES = ["pending", "ready", "running", "blocked", "completed", "failed", "cancelled"] as const;
export type OrchestrationTaskStatus = (typeof TASK_STATUSES)[number];

export const ATTEMPT_STATUSES = [
	"queued",
	"leased",
	"running",
	"suspended",
	"completed",
	"partial",
	"blocked",
	"failed",
	"cancelled",
	"expired",
] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export const WORKER_RESULT_STATUSES = ["completed", "partial", "blocked", "failed", "cancelled"] as const;
export type WorkerResultContractStatus = (typeof WORKER_RESULT_STATUSES)[number];

export const AGENT_BINDING_STATUSES = ["registered", "active", "suspended", "resuming", "retired"] as const;
export type AgentBindingStatus = (typeof AGENT_BINDING_STATUSES)[number];

/** What an agent's later turns read from turns retention released; written only by `retention.pruned`. */
export interface AgentPrunedTurns {
	/** Native turns released so far; the next turn sequence is count + live native attempts + 1. */
	readonly count: number;
	/** Earliest admitted turn origin among released turns. */
	readonly conversationTurnOrigin?: TurnOriginRecord;
	/** The latest released native attempt, carried as the basis of the agent's next turn. */
	readonly last?: {
		readonly attemptId: string;
		readonly taskId: string;
		readonly objectiveId: string;
		readonly status: AttemptStatus;
		/** attemptTurnOrigin of the last released attempt. */
		readonly ownTurnOrigin?: TurnOriginRecord;
		/** The acceptance criteria of the released task; a continuation of this basis files with them. */
		readonly acceptanceCriterionIds: readonly string[];
		readonly dispatch: OrchestrationDispatchRequest;
	};
}

/** Durable logical identity. A replacement OS process resumes this same binding after interruption. */
export interface AgentBindingContract extends AgentIdentityContract {
	schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
	/** Immutable transcript birth provenance when this parent's local handle imports project context. */
	contextOrigin?: { parentSessionId: string; logicalAgentId: string };
	/** Legacy direct creator retained for recovery. Fresh leaf workers omit this field. */
	parentAgentId?: string;
	/** Stable root identity retained across legacy recovered lineage. */
	rootAgentId: string;
	/** Durable legacy lineage depth. Fresh leaf workers are always depth zero. */
	depth: number;
	role: WorkerRole;
	status: AgentBindingStatus;
	activeAttemptId?: string;
	/** Turns retention released for this agent. Written only by the `retention.pruned` reducer case. */
	prunedTurns?: AgentPrunedTurns;
	createdAt: string;
	updatedAt: string;
}

export interface RiskBudget {
	/**
	 * Budget-counted tokens, not raw provider totals: input/output/cache-write tokens charge at
	 * face value, prompt-cache reads at CACHE_READ_BUDGET_WEIGHT (see capability-gateway.ts).
	 * Charging cache reads fully would turn this into a request counter, since every request
	 * re-reads the fixed system prompt.
	 */
	maxTokens?: number;
	maxWallClockMs?: number;
	maxCostUsd?: number;
	maxAttempts?: number;
	maxToolCalls?: number;
	/**
	 * Dollar ceiling for metered spend only: work on a model whose credential is metered (an API key) is held to it as to
	 * `maxCostUsd`; a subscription model is bounded by its plan's usage windows instead (`costCeilingUsd`). Read from the
	 * legacy name `requireApprovalAboveCostUsd`; written only under this one.
	 */
	maxMeteredCostUsd?: number;
}

export interface AcceptanceCriterion {
	id: string;
	description: string;
	required: boolean;
	evaluator?: string;
}

export interface ObjectiveContract {
	schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
	objectiveId: string;
	title: string;
	description: string;
	status: ObjectiveStatus;
	constraints: readonly string[];
	acceptanceCriteria: readonly AcceptanceCriterion[];
	riskBudget: RiskBudget;
	createdAt: string;
	updatedAt: string;
}

export interface TaskContract {
	schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
	taskId: string;
	objectiveId: string;
	title: string;
	description: string;
	role: WorkerRole;
	status: OrchestrationTaskStatus;
	dependsOn: readonly string[];
	requiredCapabilities: readonly HarnessCapability[];
	acceptanceCriterionIds: readonly string[];
	/** Implementer task this verifier task must independently reconcile. */
	verificationOfTaskId?: string;
	/** Exact implementation generation; absent only in historical records. */
	verificationOfAttemptId?: string;
	riskBudget: RiskBudget;
	createdAt: string;
	updatedAt: string;
}

/** Bounded metadata-only resources retained in one worker execution contract. */
export const MAX_WORKER_RESOURCE_POINTERS = 64;
export const MAX_WORKER_RESOURCE_PATH_LENGTH = 4096;
export const MAX_WORKER_RESOURCE_METADATA_NAME_LENGTH = 256;

/** Lightweight metadata catalogued without importing the executable tool module. */
export interface ToolCapabilityManifest {
	toolName: string;
	moduleSpecifier: string;
	capabilities: readonly HarnessCapability[];
	roles: readonly WorkerRole[];
	enforcements: readonly CapabilityEnforcementKind[];
	sourcePath?: string;
}

export interface OrchestrationProfile {
	schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
	profileId: string;
	description: string;
	role: WorkerRole;
	modelPolicy: OrchestrationModelPolicy;
	capabilityCeiling: readonly HarnessCapability[];
	toolNames: readonly string[];
	/**
	 * The worker edits nothing that exists: its shell runs only commands that change no existing file,
	 * create files only inside its scratch directory, reach no network and read no private harness file,
	 * and no write, interpreter, script or network tool is granted. Absent means an ordinary grant.
	 */
	readOnly?: boolean;
	/** The worker keeps its write tools, and its shell follows `readOnly`'s shell rules. Absent means an ordinary shell. */
	shellReadOnly?: boolean;
	/** Optional worker cwd and symmetric filesystem focus. Omitted means host-level machine scope. */
	workspacePath?: string;
	/**
	 * Explicit extra write roots beyond the worker's cwd, absolute. A worker writes inside its cwd only;
	 * every other root is a grant the root names (delegate `writePaths`, or this field). Reads are unaffected.
	 */
	writePaths?: readonly string[];
	/**
	 * The worker's read scope, absolute roots. Present means the worker reads only inside these roots: its read tools,
	 * `repo_read`, `lookup` and a read-only shell (its own scratch directory aside), in every mode. An empty list reads
	 * nothing from disk. Absent means the machine scope, or the cwd when `workspacePath` focuses the worker.
	 */
	readPaths?: readonly string[];
	resourceProfileNames: readonly string[];
	/** Optional preset-routing metadata retained for authored profiles; never an admission allowlist. */
	dispatchProfileIds: readonly string[];
	executionPolicy?: OrchestrationExecutionPolicy;
	/** Newly compiled native profiles carry the mandatory zero-child leaf limit. */
	delegationLimits?: OrchestrationDelegationLimits;
	/** The compiled worker's report carries the routine `progress` section. Absent for every other worker. */
	reportsProgress?: boolean;
	/** Host-only report capability for read-only work placed by another machine. */
	reportsLeaderActions?: true;
	budget: RiskBudget;
	/** Authored scheduling hint retained in the snapshot; the global scheduler owns actual concurrency. */
	maxConcurrent: number;
	leaseTtlMs: number;
	requireIndependentVerification: boolean;
	/** Owner-pinned verifier profile. Required when independent verification is enabled. */
	verificationProfileId?: string;
	/** Resolved origin retained for controlled improvements; omitted from authored JSON. */
	sourcePath?: string;
	createdAt: string;
	updatedAt: string;
}

/** Admission-time worker profile materialization. Profile files are never consulted after this is persisted. */
export interface WorkerProfileExecutionContract {
	schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
	profile: OrchestrationProfile;
	modelBinding: OrchestrationModelBinding;
	authority: WorkerExecutionAuthorityContract;
	/** Native directory identity captured before fresh dispatch; absent only on historical contracts. */
	executionContext?: ExecutionContext;
	/** Metadata-only resources fixed at admission; their content remains lazy and non-durable. */
	resourcePointers: readonly ResourcePointer[];
	/** Resolved resource-profile identity text. Other worker resources are represented by profile tools. */
	soul?: string;
	/**
	 * The soul of the persistent bot this worker runs as. It opens the worker's system prompt before `soul` and belongs
	 * to this worker alone: a child inherits `soul`, never this.
	 */
	botSoul?: string;
}

/** Effective authority admitted for one materialized worker profile. */
export interface WorkerExecutionAuthorityContract {
	/** Process cwd fixed at admission. Legacy contracts omit it and recover from the session cwd. */
	cwd?: string;
	capabilities: readonly HarnessCapability[];
	toolNames: readonly string[];
	readPaths: readonly string[];
	writePaths: readonly string[];
	deniedPaths: readonly string[];
	budget: RiskBudget;
}

/** Immutable execution contract owned by the runtime, including any mandatory verifier. */
export interface WorkerExecutionContract {
	schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
	worker: WorkerProfileExecutionContract;
	verifier?: WorkerProfileExecutionContract;
}

/** Durable dispatch metadata. Model/tool choices are retained in the runtime-owned executionContract. */
/**
 * How a worker's model was chosen at admission. None of these is the router or H-MoE: a worker's
 * model comes from its immutable contract (a resumed or nested worker), the parent's contract
 * (inherited; account routing may move it to another account of the same choice), the owner's
 * model pin policy, the profile's binding, or the caller's explicit authority.
 */
export const WORKER_MODEL_ROUTE_SOURCES = ["contract", "inherited", "model_pin", "profile", "authority"] as const;
export type WorkerModelRouteSource = (typeof WORKER_MODEL_ROUTE_SOURCES)[number];

/**
 * A managed lane's placement identity, or a native plan attempt’s host-captured step and target. It is host-owned durable correlation.
 */
export interface ManagedLanePlacement {
	readonly idempotencyKey: string;
	readonly plan?: { readonly planId: string; readonly nodeId: string; readonly version: number };
	/** A named local bot that admitted a native plan attempt; never set by a remote placer. */
	readonly botId?: string;
}

/** Frozen host-captured review scope persisted at admission, immutable across retries and recovery. */
export interface ReviewScopeSnapshot {
	readonly subjectTaskIds: readonly string[];
	readonly reviewedFiles: readonly string[];
	readonly subjectModels?: ReadonlyArray<{ readonly provider: string; readonly modelId: string }>;
}

export interface OrchestrationDispatchRequest {
	/** Host-admitted peer envelope for a group worker's first turn, retained for mailbox recovery. */
	initialPeer?: {
		readonly senderAgentId: string;
		readonly threadId: string;
		readonly expectReply: boolean;
		readonly replayKey: string;
		readonly room?: string;
		readonly botPeer?: BotPeerIdentity;
	};
	/** Host-admitted peer metadata for this mailbox turn, never inherited from a prior turn. */
	botControl?: {
		readonly botPeer: BotPeerIdentity;
		readonly threadId?: string;
		readonly expectReply?: true;
		readonly replyToMessageId?: string;
	};
	readonly objectiveRouteOrigin?: ObjectiveRouteOrigin;
	taskId: string;
	/** Owner-selected exact canonical references, scoped to this task rather than the persistent worker. */
	knowledgeReferences?: readonly KnowledgeGrantReference[];
	/** Immutable initial task declaration, distinct from mutable runtime subscriptions. */
	subscriptions?: readonly HostEventSubscriptionInput[];
	/** Parent lineage captured for this dispatch, never inherited from worker birth identity. */
	receiptOrigin?: WorkerReceiptOrigin;
	/**
	 * Host provenance for this dispatch. Third-party words limit the worker to standing grants. An explicit owner
	 * origin can qualify it for initiative; missing or legacy provenance does not.
	 */
	turnOrigin?: TurnOriginRecord;
	/** Host-marked owner chat in a bot or group. A root assignment, routine or peer send never sets this flag. */
	ownerDirect?: true;
	/** Frozen host-captured review scope for a verify dispatch, immutable across retries and recovery. */
	readonly reviewScope?: ReviewScopeSnapshot;
	profileId: string;
	instructions: string;
	/**
	 * The structured task the root stated, when it used fields; `instructions` then holds the text rendered from it
	 * at admission. Absent on free-text and legacy dispatches.
	 */
	brief?: TaskBrief;
	resourcePointerIds: readonly string[];
	/** Legacy logical-agent creator retained only to recover previously persisted nested work. */
	parentAgentId?: string;
	/** Runtime-owned goal/task correlation. Omitted by legacy records and normalized to an empty list. */
	requirementIds?: readonly string[];
	/** Current requirement definitions captured when the worker's objective admitted this dispatch. */
	goalRequirementKeys?: readonly string[];
	/** Execution owner. Omitted on legacy records and normalized to in-process. */
	executionKind?: "in-process" | "managed-process";
	/** Stable external lane identity shared by successive managed-process turns. */
	logicalLaneId?: string;
	/** Monotonic dispatch sequence within a managed-process logical lane. */
	dispatchSequence?: number;
	/** Durable mailbox message whose task-bearing intent owns this logical-agent turn. */
	controlMessageId?: string;
	/** Canonical host fork selection for this command, distinct from the worker's immutable birth snapshot. */
	controlForkMode?: string;
	/** External provider identity retained for routing and diagnostics. */
	provider?: string;
	/** Immutable profile identity used to audit the external launch authority. */
	authorizationId?: string;
	/** Worktree-sync lane claimed by the external dispatcher. */
	worktreeLaneKey?: string;
	/** That lane's worktree path: names the repository the lane lives in, so closure releases it there. */
	worktreeLanePath?: string;
	/** Immutable sanitized parent context captured for this persistent logical worker at birth. */
	birthContextForkReference?: WorkerContextForkReference;
	/** Runtime-owned immutable worker materialization. Never accepted from a model tool call. */
	executionContract?: WorkerExecutionContract;
	/** Who chose the worker's model at admission; provenance only, never part of dispatch identity. */
	modelRouteSource?: WorkerModelRouteSource;
	/** The pin policy layer that supplied the model when `modelRouteSource` is `model_pin`. */
	modelPinSource?: string;
	/**
	 * The runtime agent that wrote the mailbox message this turn runs, when a bot wrote it (the session root has none).
	 * Provenance only, never dispatch identity: a leader reads it to claim the turns its own messages started.
	 */
	senderAgentId?: string;
	/** The placed job this managed-process lane runs for, when a placer placed it: its placement key. Absent on every other dispatch. */
	placement?: ManagedLanePlacement;
}

export type CapabilityEnforcementKind =
	| "path-scope"
	| "process-launcher"
	| "service-proxy"
	| "memory-broker"
	| "control-plane";

export interface CapabilityDecision {
	capability: HarnessCapability;
	outcome: "allow" | "deny";
	reasonCode: string;
	source: string;
}

export interface ExecutionGrant {
	schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
	grantId: string;
	objectiveId: string;
	taskId: string;
	attemptId: string;
	subjectId: string;
	role: WorkerRole;
	capabilities: readonly HarnessCapability[];
	allowedTools: readonly string[];
	resources: readonly ResourcePointer[];
	readPaths: readonly string[];
	writePaths: readonly string[];
	deniedPaths: readonly string[];
	budget: RiskBudget;
	policyVersion: string;
	decisionTrace: readonly CapabilityDecision[];
	issuedAt: string;
	expiresAt?: string;
}

export interface AttemptLease {
	leaseId: string;
	attemptId: string;
	ownerId: string;
	fencingToken: number;
	issuedAt: string;
	expiresAt: string;
}

/** Restart-durable host retry ladder state for one resumable worker attempt. */
export interface AttemptRetryState {
	/** Scheduled retries already consumed; the initial execution is not included. */
	retriesUsed: number;
	/** Earliest instant at which the suspended attempt may receive a fresh lease. */
	notBefore: string;
	/**
	 * Of `retriesUsed`, the retries that waited out a subscription's usage reset; absent when none did. They do not spend
	 * the attempt ceiling: the work did not fail, its plan's usage window was used up.
	 */
	resetWaits?: number;
}

/** Complete cumulative active usage for one execution attempt. Restart downtime is never included. */
export interface AttemptUsageSnapshot {
	toolCalls: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** Provider-authoritative total; detail categories are not assumed to be additive. */
	totalTokens: number;
	costUsd: number;
	/** Executor-classified metered share, absent when the billing evidence is unknown. */
	meteredCostUsd?: number;
	inputCostUsd?: number;
	outputCostUsd?: number;
	cacheReadCostUsd?: number;
	cacheWriteCostUsd?: number;
	/** Linked-executor provider requests and tool invocations recorded before effects and conclusively closed. */
	providerRequestsOpened?: number;
	providerRequestsClosed?: number;
	activeWallClockMs: number;
}

export interface WorkerCheckpointInput {
	summary: string;
	artifactIds?: readonly string[];
	evidenceIds?: readonly string[];
	usage?: AttemptUsageSnapshot;
}

export interface AttemptCheckpoint {
	checkpointId: string;
	attemptId: string;
	fencingToken: number;
	summary: string;
	artifactIds: readonly string[];
	evidenceIds: readonly string[];
	/** Omitted only by legacy checkpoints created before durable usage accounting existed. */
	usage?: AttemptUsageSnapshot;
	createdAt: string;
}

export interface ArtifactContract {
	artifactId: string;
	kind: "diff" | "file" | "report" | "test-result" | "log" | "structured-data";
	uri: string;
	digest?: string;
	sizeBytes?: number;
	createdAt: string;
	metadata?: JsonObject;
}

export interface EvidenceContract {
	evidenceId: string;
	criterionId?: string;
	kind: "observation" | "command" | "test" | "review" | "external";
	summary: string;
	artifactIds: readonly string[];
	trusted: boolean;
	createdAt: string;
	metadata?: JsonObject;
}

export interface WorkerErrorContract {
	code: string;
	message: string;
	retryable: boolean;
	details?: JsonObject;
}

export interface WorkerUsageContract {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	costUsd?: number;
	wallClockMs: number;
	toolCalls: number;
}

/** A cost bound's refusal of one provider request: the aggregate it refused, by key, and the refusal code it reported. */
export interface WorkerBudgetRefusalContract {
	/** The refusing aggregate's key, such as `delegation:<objectiveId>` for a delegation's own budget. */
	treeKey: string;
	reasonCode: string;
}

export interface WorkerResultContract {
	schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
	resultId: string;
	objectiveId: string;
	taskId: string;
	attemptId: string;
	leaseId: string;
	fencingToken: number;
	status: WorkerResultContractStatus;
	reasonCode: string;
	summary: string;
	artifacts: readonly ArtifactContract[];
	evidence: readonly EvidenceContract[];
	errors: readonly WorkerErrorContract[];
	nextAction?: string;
	usage: WorkerUsageContract;
	/** Exact terminal-slice observations; missing on historical results, never reconstructed. */
	receipts?: WorkerResultReceipts;
	/** Set only when a cost bound refused the run's request before it was sent; absent on results written before it existed. */
	budgetRefusal?: WorkerBudgetRefusalContract;
	/** Host-stamped only for a clean completed claim whose host-accepted report states the owner needs no update now. */
	ownerUpdate?: "none";
	/** Host-stamped under the same rule: the report states the end its routine brief named was reached. Routine results only read it. */
	conditionMet?: true;
	/** A restricted leader request, acted on only by the goal owner after acceptance. */
	leaderAction?: LeaderAction;
	/** The report's own account of where its routine's task stands, on any outcome; only the routine progress record reads it. */
	progress?: WorkerReportProgress;
	createdAt: string;
}

export interface ApprovalRequestContract {
	schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
	approvalId: string;
	objectiveId: string;
	taskId?: string;
	attemptId?: string;
	reasonCode: string;
	summary: string;
	requestedCapabilities: readonly HarnessCapability[];
	requestedBudget?: RiskBudget;
	reversible: boolean;
	createdAt: string;
}

export const APPROVAL_OUTCOMES = ["approved", "rejected"] as const;
export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];

/** Human decision only. Approval is not an execution grant; policy must compile a new grant afterward. */
export interface ApprovalResolutionContract {
	schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
	approvalId: string;
	outcome: ApprovalOutcome;
	reasonCode: string;
	resolvedAt: string;
}

/**
 * Lifetime of the external process behind a managed-process attempt. This is a fact about the
 * process, not about its work: a turn can reach terminal on a process that stays open, and a
 * process can close long after its last turn settled. Retirement is final for the generation that
 * observed it; a later real dispatch mints a new attempt, which starts retained again.
 */
export const MANAGED_LANE_LIFETIMES = ["retained", "retired"] as const;
export type ManagedLaneLifetime = (typeof MANAGED_LANE_LIFETIMES)[number];

export const ORCHESTRATION_EVENT_TYPES = [
	"host_source.registered",
	"host_source.catchup_started",
	"host_source.sealed",
	"host_source.retired",
	"host_source.replay_gap",
	"host_source.ended",
	"host_event.accepted",
	"host_event.delivery_bound",
	"host_event.binding_retired",
	"host_event.mailbox_accepted",
	"host_event.mailbox_settled",
	"host_event.consumed",
	"host_event.root_consumed",
	"host_event.settled",
	"host_event.pruned",
	"task.subscriptions_replaced",
	"objective.created",
	"objective.updated",
	"objective.goal_reconciled",
	"objective.evidence_recorded",
	"objective.evidence_withdrawn",
	"objective.paused",
	"objective.resumed",
	"objective.completed",
	"objective.cancelled",
	"task.created",
	"task.attempt_prepared",
	"task.failed",
	"task.verification_finished",
	"agent.registered",
	"agent.retired",
	"agent.suspended",
	"agent.resume_requested",
	"agent.resumed",
	"attempt.queued",
	"model_transfer.requested",
	"model_transfer.successor_admitted",
	"model_transfer.successor_accepted",
	"model_transfer.settled",
	"attempt.grant_bound",
	"attempt.leased",
	"attempt.started",
	"attempt.lease_renewed",
	"attempt.model_moved",
	"attempt.third_party_admitted",
	"attempt.checkpointed",
	"attempt.checkpoint_rotated",
	"attempt.usage_registered",
	"attempt.usage_recorded",
	"attempt.usage_delivered",
	"attempt.receipts_delivered",
	"attempt.parent_write_recorded",
	"attempt.parent_write_imported",
	"attempt.suspended",
	"attempt.resumed",
	"attempt.cancelled",
	"attempt.finished",
	"attempt.lease_expired",
	"managed.lifecycle",
	"approval.requested",
	"approval.resolved",
	"notification.enqueued",
	"notification.delivered",
	"task.outcome_recorded",
	"task.escalation_scheduled",
	"task.cancelled",
	"plan.recorded",
	"plan.node_released",
	"plan.node_settled",
	"plan.node_held",
	"plan.join_settled",
	"plan.closed",
	"retention.pruned",
] as const;

export type OrchestrationEventType = (typeof ORCHESTRATION_EVENT_TYPES)[number];
export const ORCHESTRATION_ACTORS = ["human", "kernel", "runtime", "policy", "router", "worker"] as const;
export type OrchestrationActorKind = (typeof ORCHESTRATION_ACTORS)[number];

export interface OrchestrationEvent extends AppendOrchestrationEventInput {
	schemaVersion: typeof ORCHESTRATION_SCHEMA_VERSION;
	ordinal: number;
	eventId: string;
	occurredAt: string;
}

export interface AppendOrchestrationEventInput {
	type: OrchestrationEventType;
	aggregateId: string;
	actor: OrchestrationActorKind;
	correlationId?: string;
	causationId?: string;
	idempotencyKey?: string;
	payload: JsonObject;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isJsonValue(value: unknown, depth = 0): value is JsonValue {
	if (depth > 30) return false;
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every((entry) => isJsonValue(entry, depth + 1));
	if (!isPlainRecord(value)) return false;
	return Object.values(value).every((entry) => isJsonValue(entry, depth + 1));
}

function includesString<const T extends readonly string[]>(values: T, value: unknown): value is T[number] {
	return typeof value === "string" && values.includes(value);
}

export function isHarnessCapability(value: unknown): value is HarnessCapability {
	return includesString(HARNESS_CAPABILITIES, value);
}

/** Clone a runtime value into the persisted JSON domain, rejecting unsupported or over-deep data. */
export function toJsonObject(value: unknown): JsonObject {
	if (!isPlainRecord(value) || !isJsonValue(value)) {
		throw new TypeError("Value is not a valid orchestration JSON object.");
	}
	return structuredClone(value);
}

export function isOrchestrationEvent(value: unknown): value is OrchestrationEvent {
	if (!isPlainRecord(value)) return false;
	return (
		value.schemaVersion === ORCHESTRATION_SCHEMA_VERSION &&
		isPositiveSafeInteger(value.ordinal) &&
		isNonEmptyString(value.eventId) &&
		includesString(ORCHESTRATION_EVENT_TYPES, value.type) &&
		isNonEmptyString(value.aggregateId) &&
		includesString(ORCHESTRATION_ACTORS, value.actor) &&
		isNonEmptyString(value.occurredAt) &&
		(value.correlationId === undefined || isNonEmptyString(value.correlationId)) &&
		(value.causationId === undefined || isNonEmptyString(value.causationId)) &&
		(value.idempotencyKey === undefined || isNonEmptyString(value.idempotencyKey)) &&
		isPlainRecord(value.payload) &&
		isJsonValue(value.payload)
	);
}
