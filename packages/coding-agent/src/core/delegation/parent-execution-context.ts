/**
 * The complete set of collaborators that worker execution needs from its parent session, and nothing else.
 *
 * `WorkerDelegationController` reads its parent only through this context (plus its bot-message directory factory),
 * and the lifecycle, notification and receipt plumbing that `BackgroundLaneController` assembles around it reads the
 * same members besides routine ownership. It has four parts: the environment it runs in, the policy and judges a
 * worker run consults, readers of live foreground state, and the port every write into the parent goes through. The
 * foreground composition is `AgentSession`'s background-lane wiring plus the transcript writes the background-lane
 * controller derives from the session's writer. Every member is a lazy closure over the live session, because the
 * session reloads its resources and builds several owners (memory, model router, tool performance) after
 * this wiring.
 */

import type { Api, AssistantMessage, Message, Model, Usage } from "@caupulican/pi-ai";
import type {
	CapabilityEnvelope,
	WorkerClaim,
	WorkerCommandReceipt,
	WorkerRequest,
} from "../../kernel/autonomy-contracts.ts";
import type {
	AgentContextPlan,
	AgentContextWire,
	AgentMessage,
	AgentTool,
	BeforeToolCallResult,
} from "../../kernel/index.ts";
import type { SessionManager } from "../../kernel/node.ts";
import type { OrchestrationHome } from "../../kernel/session/session-bundle-paths.ts";
import type { SessionRequestSnapshotInput } from "../../kernel/session/session-manager.ts";
import type { NestedCallPurpose } from "../../kernel/tool-contracts/nested-tool-call-contracts.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { EdgeGrantView } from "../autonomy/edge-policy.ts";
import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import type { SessionConfinement } from "../autonomy/session-confinement.ts";
import type { AutonomyTelemetryEvent } from "../autonomy/telemetry-events.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import type { PathAliasTable } from "../context/path-alias-table.ts";
import type { SharedLaneToolOptions } from "../execution/lane-tool-surface.ts";
import type { ReadOnlySkillBroker, SkillAuditToolOptions } from "../execution/runtime-ports.ts";
import type { RouteChoiceJudge } from "../expert-routing/system-one-choice.ts";
import type { MachineReader } from "../fleet/capacity/machine-room.ts";
import type { GoalState } from "../goals/goal-state.ts";
import type { HostRequirementChecks } from "../goals/session-requirement-check.ts";
import type { KnowledgeGrant, KnowledgeGrantReference } from "../memory/knowledge-grant.ts";
import type { LaneKnowledgeSelection } from "../memory/lane-knowledge-view.ts";
import type { LaneMemoryCapacitySource, WorkerMemoryBroker } from "../memory/worker-memory-tools.ts";
import type { ModelRegistry } from "../models/model-registry.ts";
import type { RepositoryMutationObserver } from "../objective-execution/repository-mutation-observer.ts";
import type { RunToolManifests } from "../operator-projection/tool-manifest.ts";
import type { OrchestrationProfile, OrchestrationThinkingLevel } from "../orchestration/contracts.ts";
import type { OrchestrationModelUnusableCause } from "../orchestration/model-binding.ts";
import type {
	AgentSessionEvent,
	IsolatedCompletionOptions,
	IsolatedCompletionResult,
	ResourceLoaderPort,
} from "../orchestration/session-contracts.ts";
import type { PersistedSessionTaskProfileRecord } from "../orchestration/session-task-profile-store.ts";
import type {
	AttemptParentWrite,
	AttemptRuntimeState,
	TaskRuntimeProjection,
} from "../orchestration/task-runtime-state.ts";
import type { WorkerModelPinPolicy } from "../orchestration/worker-model-pins.ts";
import type {
	WorkerReceiptAdmission,
	WorkerReceiptAnchor,
	WorkerReceiptOrigin,
} from "../orchestration/worker-receipt-origin.ts";
import type { TaskWatchPort } from "../routines/task-watch-tool.ts";
import type { CredentialExposureBoundary } from "../secrets/credential-exposure-guard.ts";
import type { ProfileRegistry } from "../settings/profile-registry.ts";
import type {
	ModelCapabilitySettings,
	ModelFavorite,
	ResolvedCompactionSettings,
	ResolvedEdgeSettings,
	ResolvedFleetSettings,
	ResolvedMemoryRetrievalSettings,
	ResolvedModelRouterSettings,
	ResolvedProviderAdmissionSettings,
	ResolvedSystemOneSettings,
	ResolvedWorkerDelegationSettings,
	WorkerAccountRouting,
	WorkerThinkingPolicy,
} from "../settings/settings-schema.ts";
import type { ResolvedWorkerOutcomeSettings } from "../settings/worker-outcome-settings.ts";
import type { WorkerProgressObservation } from "../supervision/worker-supervision-coordinator.ts";
import type { SystemOneSessionSource } from "../system-one/session-source.ts";
import type { ToolkitScript } from "../util/script-registry.ts";
import type { TimerSource } from "../util/timer-port.ts";
import type { BudgetRefusalReasons } from "./budget-reason-codes.ts";
import type { WorkerResponseObservation, WorkerToolSelection } from "./worker-attempt-executor.ts";
import type { WorkerMailPort } from "./worker-mail-ledger.ts";
import type { WorkerTerminalHandoffRecord } from "./worker-notification-coordinator.ts";
import type { WorkerCeiling } from "./worker-parent-ceiling.ts";
import type { WorkerTerminalHandoff } from "./worker-terminal-handoff-coordinator.ts";

/** The settings worker execution reads, declared here; the composition root passes the SettingsManager. */
export interface ParentExecutionSettingsSource {
	/**
	 * Announces every effective-settings transition, from a setter or from a reload. The fleet reads its settings at
	 * each decision, so a change is what re-decides the starts that were queued under the old ones.
	 */
	subscribeChanges(listener: () => void): () => void;
	getCompactionSettings(): ResolvedCompactionSettings;
	getEdgeSettings(): ResolvedEdgeSettings;
	getFleetSettings(): ResolvedFleetSettings;
	/** The provider gate's policy; the fleet reads its per-provider limits to clamp an account's window. */
	getProviderAdmissionSettings(): ResolvedProviderAdmissionSettings;
	getMemoryRetrievalSettings(): ResolvedMemoryRetrievalSettings;
	getModelCapabilitySettings(): Required<ModelCapabilitySettings>;
	getModelFavorites(): ModelFavorite[];
	getModelRouterSettings(): ResolvedModelRouterSettings;
	getProfileRegistry(): ProfileRegistry;
	getProjectContextFiles(): "on-demand" | "off";
	getSystemOneSettings(): ResolvedSystemOneSettings;
	getToolkitScripts(): ToolkitScript[];
	getWorkerAccountRouting(): WorkerAccountRouting;
	getWorkerDelegationSettings(): ResolvedWorkerDelegationSettings;
	/** The owner's outcome ladder, learning and host-check settings (`workerDelegation.outcomes`). */
	getWorkerOutcomeSettings(): ResolvedWorkerOutcomeSettings;
	/** A detached execution context does not start optional host work. */
	getProactivitySettings?(): import("../settings/settings-schema.ts").ResolvedProactivitySettings;
	getWorkerModelPinPolicy(): WorkerModelPinPolicy;
	getWorkerThinkingPolicy(): WorkerThinkingPolicy;
	isProjectTrusted(): boolean;
}

/** Where worker execution runs: identity, paths, settings, resources, clocks and the parent's stores. */
export interface ParentExecutionEnvironment {
	isDisposed(): boolean;
	getSessionId(): string;
	getCwd(): string;
	getAgentDir(): string;
	/** Where the parent session's orchestration bundle lives: every bundle path of its workers is built from it. */
	getOrchestrationHome(): OrchestrationHome;
	/** The parent's transcript, read-only to worker execution. */
	getSessionManager(): ParentSessionReader;
	getSettingsManager(): ParentExecutionSettingsSource;
	getResourceLoader(): ResourceLoaderPort;
	getActiveOrchestrationProfile?(): OrchestrationProfile | undefined;
	getModelRegistry(): ModelRegistry;
	/** The session's timer source: the write-reservation release backoff and the worker retry ladder arm their alarms on its ports. */
	getTimers(): TimerSource;
	/** The machine facts the fleet's machine room reads (memory and heap); absent reads the real machine. */
	readonly readMachine?: MachineReader;
	/** Parent session's canonical credential source; worker evidence and reviewer calls share it. */
	getCredentialExposureBoundary?(): CredentialExposureBoundary;
	/** The read-only line the session's own shell is held to, the roots it reads and writes in and its denied paths. */
	getSessionConfinement?(): SessionConfinement | undefined;
	/** Root's tool mechanics (output reduction, encodings, shell engine, packing), shared with every lane. */
	getSharedLaneToolOptions?(): SharedLaneToolOptions;
	/** Session-owned artifact store broker; worker adapters receive fresh retrieval tools only. */
	getArtifactStore?(): ArtifactStore;
	/** The session's context-GC store, where `artifact_retrieve context:<key>` originals live. */
	getContextGcStoreDir?(): string | undefined;
	/** Host-owned path alias table getter for expanding alias tokens in worker tool arguments. */
	getPathAliasTable?: (conversationKey?: string) => PathAliasTable;
	/** Evict retired worker alias state and invalidate any late tool-table commits for that worker. */
	evictWorkerAliasState?(agentId: string): void;
	/** Shared-worktree attempts are one root observation. Isolated git dirs stay private. */
	repositoryObserver?: RepositoryMutationObserver;
	getSessionCwd?(): string;
	getObjectiveId?(): string;
	/** The watch a worker runtime arms for its own wait, from the session's routine runtime; absent where the session holds none. */
	taskWatches?: TaskWatchPort;
}

/**
 * One run's shared dollar bound (`ParentExecutionPolicy.runCostBound`): on the run's metered spend, the only spend a dollar
 * bound counts by the owner's cost rule.
 */
export interface RunCostBound {
	readonly runId: string;
	readonly maxCostUsd?: number;
	/** Whether an attempt of the same snapshot is one of the run's (its spend seeds the run's budgets); asking starts nothing. */
	includes(attempt: AttemptRuntimeState): boolean;
	/** The codes a refusal of this bound reports; absent, a run's (`RUN_BUDGET_REFUSAL_REASONS`). */
	readonly refusalReasons?: BudgetRefusalReasons;
}

/** The decisions a worker run consults: model availability, System One judges, context planning, memory, skills, edges. */
export interface ParentExecutionPolicy {
	modelUnusableCause(model: Model<Api>): OrchestrationModelUnusableCause | undefined;
	/** The session's existing System One owner; admission never creates a separate reviewer. */
	getRouteChoiceJudge?(): RouteChoiceJudge | undefined;
	isSystemOneEnabled?(): boolean;
	/** The choices the session's System One runs on (the provider it was told to use, its transport); its workers review on them. */
	readonly systemOne?: { readonly source?: SystemOneSessionSource };
	/**
	 * Plan a worker request's context with root's request-context controller on the worker's lane:
	 * context GC priced on the worker's model and retention trigger, path aliases, the authority context.
	 */
	planWorkerRequest?(input: {
		agentId: string;
		model: Model<Api>;
		compactionTriggerTokens: number | undefined;
		messages: AgentMessage[];
		sentPrefixCount: number;
		/** The worker's own tool surface: what its lane's context policy can rely on (a retrieval tool). */
		toolNames: readonly string[];
		skillDiscovery?: ReadOnlySkillBroker["headers"];
		/** Counts this worker's currently answerable requests without re-delivering any mail. */
		openReplyCount?: () => number;
		signal?: AbortSignal;
		/** What the request carries to the model outside `messages` (`AgentContextPlanRequest.wire`). */
		wire?: AgentContextWire;
	}): Promise<AgentContextPlan>;
	/** The cache guard for worker lanes: each accepted worker provider request, as its recorded snapshot. */
	observeWorkerRequest?(agentId: string, snapshot: SessionRequestSnapshotInput, prefixTokens?: number): void;
	/** Each worker provider response, as a cache observation on the worker conversation's own history. */
	observeWorkerResponse?(message: AssistantMessage, observation: WorkerResponseObservation): void;
	/** Tool selection for a worker's model and tools, sharing root's evidence store. */
	createWorkerToolSelection?(model: Model<Api>, tools: readonly AgentTool[]): WorkerToolSelection;
	/**
	 * Whether an early compaction of a worker conversation pays for itself now: the same priced verdict
	 * root's session lane decides with, on the worker conversation's own cache facts.
	 */
	admitWorkerEarlyCompaction?(input: {
		agentId: string;
		model: Model<Api>;
		contextTokens: number;
		messages: readonly AgentMessage[];
	}): boolean;
	/** A worker compaction's measured effect on its lane, recorded where root records its own. */
	recordWorkerCompactionOutcome?(input: {
		agentId: string;
		model: Model<Api>;
		tokensBefore: number;
		tokensAfter: number;
		outputTokens: number;
	}): void;
	/** Record a model a worker ran out of quota, where root's billing failover records its own. */
	markModelExhausted?(model: Model<Api>, retryAfterMs?: number): void;
	/**
	 * Whether this session lends its workers memory reads: it holds the owner's history or the owner's memory. A
	 * worker of a session that holds neither is offered no memory read.
	 */
	servesLaneMemory(): boolean;
	/**
	 * A fresh read-only memory port for one lane; the handles it admits never reach another lane. Reads are
	 * sized against `capacity`: the receiving lane's own request, never the root model's.
	 */
	createLaneMemoryBroker(
		capacity: LaneMemoryCapacitySource,
		knowledgeReferences?: () => LaneKnowledgeSelection,
	): WorkerMemoryBroker;
	/** Validate root-selected canonical versions without transferring owner-wide memory authority. */
	captureKnowledgeGrant?(references: readonly KnowledgeGrantReference[]): KnowledgeGrant;
	/** Bounded applicable owner working preferences for a handoff, or undefined when there are none. */
	getHandoffPersonaGuidance?(): string | undefined;
	/** Host-owned read-only skill broker; no SkillVaultController crosses this boundary. */
	getSkillReadBroker?(agentId?: string): ReadOnlySkillBroker;
	/** Host-owned skill metadata source for read-only audit; paths are redacted before projection. */
	getSkillAuditSource?(): Pick<SkillAuditToolOptions, "getSkills"> &
		Required<Pick<SkillAuditToolOptions, "redactPath">>;
	runIsolatedCompletion(opts: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
	/** Parent edge grants; with `standingOnly`, only standing owner grants (for workers carrying third-party words). */
	getEdgeGrants?(standingOnly?: boolean): readonly EdgeGrantView[];
	/** Settles the owner's queued words before a worker call reads the parent's grants or delivery limit. */
	settleOwnerPolicy?(): Promise<void>;
	/** System One operation gate for worker calls; `thirdParty` restricts grants to standing owner grants. */
	checkOperation?(
		toolName: string,
		args: unknown,
		cwd: string,
		thirdParty: boolean,
		purpose?: NestedCallPurpose,
	): Promise<{ block: true; reason: string } | undefined>;
	/** Set when the parent task is bound to local commits. Workers refuse git push on this branch. */
	localCommitBranch?(): string | undefined;
	/** Host-enforced Tier 1 repo boundary and local-test-on-demand guard shared with workers. */
	checkWorkerBoundary?(
		toolName: string,
		args: unknown,
		executionCwd: string,
		origin: TurnOriginRecord | undefined,
		receipt: WorkerReceiptOrigin | undefined,
	): BeforeToolCallResult | undefined;
	/** Parent semantic duplicate review note appended to worker edit/write results. */
	reviewNewCode?(input: {
		toolName: string;
		args: unknown;
		cwd: string;
		signal?: AbortSignal;
	}): Promise<string | undefined>;
	/** Flags transcript-contradicted worker claims for parent review. */
	reviewWorkerReport?(input: {
		summary: string;
		messages: readonly Message[];
		verifierVerdict?: "accepted" | "rejected";
		hostVerifiedChecks?: readonly WorkerCommandReceipt[];
	}): Promise<readonly string[]>;
	/** Unsettled-item ladder for a worker's `inconclusive` findings over its transcript. */
	settleInconclusive?(input: {
		items: readonly string[];
		messages: readonly Message[];
		signal?: AbortSignal;
		attemptId?: string;
	}): Promise<{ settled: readonly string[]; unsettled: readonly string[]; ownerFollowUp?: string }>;
	/** Filters which attempts a partial host (e.g. away host) executes and recovers. */
	runsAttempt?(attempt: AttemptRuntimeState, snapshot: TaskRuntimeProjection): boolean;
	/** Filters which pending worker mailbox turns a partial host owns. */
	runsControlMessage?(controlMessageId: string): boolean;
	/** Shared metered run cost ceiling across subject, retries, and verifier attempts. */
	runCostBound?(
		attempt: AttemptRuntimeState,
		snapshot: TaskRuntimeProjection,
		metered: boolean,
	): RunCostBound | undefined;
	/** Optional host hold reason when `model` cannot currently serve `attempt` under wider spend bounds. */
	runModelHold?(
		attempt: AttemptRuntimeState,
		snapshot: TaskRuntimeProjection,
		model: Model<Api>,
	): OrchestrationModelUnusableCause | undefined;
	/** Optional read-root confinement for workers on away hosts. */
	workerReadRoot?(): string;
	/** Session ceiling read at each worker plan (`worker-parent-ceiling.ts`). */
	workerCeiling(): WorkerCeiling;
	/** Record of workers' mail spend and read mailbox messages (`WorkerMailLedger`). */
	workerMail: WorkerMailPort;
	/** The owner's live model policy; a worker bound to a model it disallows is reallocated. */
	isModelAllowed?(model: Model<Api>): boolean;
	/** The best model the policy allows, for a worker whose own binding it disallows. */
	allocateAllowedModel?(): Model<Api> | undefined;
}

/** Live foreground state a worker run reads: the session model, its tool surface, its envelope and its turn. */
export interface ForegroundStateReaders {
	getModel(): Model<Api> | undefined;
	getForegroundThinkingLevel?(): OrchestrationThinkingLevel;
	getForegroundToolNames?(): readonly string[];
	isDelegateToolActive(): boolean;
	getCapabilityEnvelope(): CapabilityEnvelope | undefined;
	/** Live worker supervision hook; one observation per executed worker tool call. */
	observeWorkerProgress?(observation: WorkerProgressObservation, signal?: AbortSignal): Promise<unknown> | unknown;
	getGoalStateSnapshot(): GoalState | undefined;
	/** Current foreground submission epoch, read once in `prepareWorkerAttempt` to stamp the lane's owner epoch. */
	getCurrentSubmissionEpoch?(): number | undefined;
	/** Pinned delegating turn's (or latest) project chat birth view; undefined when no ICM chat runs. */
	getContinuousChatBirthView?(): { view: string; timestamp: number } | undefined;
	/** The origin of the run in progress (`RunTurnOrigin`): a worker the root starts or writes to now carries its taint. */
	getRunTurnOrigin?(): TurnOriginRecord | undefined;
	/** The session's recent run tool manifests (`autonomy-status`): a worker attempt reports its own into them. */
	getToolManifests?(): RunToolManifests;
}

/** What worker execution reads from the parent transcript; every write goes through {@link ParentWritePort}. */
export type ParentSessionReader = Pick<
	SessionManager,
	| "getBranch"
	| "getEntries"
	| "getEntry"
	| "getLeafId"
	| "buildSessionContext"
	| "getSessionLineageIds"
	// The session store a worker carrying a third party's words never writes (`thirdPartyProtectedWritePaths`).
	| "getSessionDir"
	| "getSessionFile"
>;

/** Identifies the attempt and idempotency key for a recorded parent transcript write. */
export interface ParentWriteOrigin {
	attemptId?: string;
	parentWriteId?: string;
}

/** Import result for a recorded parent write: persisted (`imported`), retryable (`pending`), or rejected once (`refused`). */
export type ParentWriteImport = "imported" | "pending" | "refused";

/** Every write worker execution makes into its parent (foreground appends immediately; isolated hosts record for import). */
export interface ParentWritePort {
	emit(event: AgentSessionEvent): void;
	/** Steer a notice to the owning parent session (a custom message that may trigger a turn). */
	notifyParentSession?(customType: string, text: string, origin?: ParentWriteOrigin): void;
	notifyWorkerTerminalHandoff(records: readonly WorkerTerminalHandoffRecord[]): Promise<void>;
	emitAutonomyTelemetry(event: AutonomyTelemetryEvent): void;
	/** `options.cwd` resolves relative `changedFiles` against the worker's execution directory for parent-review scoping. */
	saveWorkerClaimSnapshot(
		claim: WorkerClaim,
		request?: WorkerRequest,
		options?: { cwd?: string } & ParentWriteOrigin,
	): void;
	/** Logs a taken terminal handoff's claim once; returns `{ ok: false }` instead of throwing so it can be retried. */
	reportWorkerTerminal?(handoff: Readonly<WorkerTerminalHandoff>): { ok: true } | { ok: false; reason: string };
	/** The compatibility lane-record projection of a published terminal. */
	appendLaneRecordSnapshot(record: LaneRecord): void;
	/** Host requirement checks run under the goal session's credential guard, read-only shell line, and environment. */
	readonly requirementChecks: HostRequirementChecks;
	/** A session task profile, created only by the root's delegate tool. */
	appendSessionTaskProfile(record: PersistedSessionTaskProfileRecord): void;
	/** Captures the lineage a parentless worker's receipts publish under before admission can await. */
	captureReceiptOrigin(assertOuterCurrent?: WorkerReceiptAdmission, anchor?: WorkerReceiptAnchor): WorkerReceiptOrigin;
	/** Owning-parent-only idempotent import of a write recorded on `attemptId`; never throws. */
	importParentWrite?(attemptId: string, write: AttemptParentWrite): ParentWriteImport;
	/** Records unsettled worker findings for the owner's review at the next turn boundary (or import). */
	recordUnsettledForOwner(items: readonly string[], origin?: ParentWriteOrigin): string | undefined;
	addSpawnedUsage(
		usage: Usage,
		opts: { label?: string; sourceSessionId?: string; reportId: string },
	): string | undefined;
	/** Parent objective mutation ledger. Workers do not keep a second ownership record. */
	recordObjectiveMutation?(event: {
		readonly kind: "owned_write" | "shell";
		readonly path?: string;
		readonly cwd: string;
	}): void;
}

export interface ParentExecutionContext
	extends ParentExecutionEnvironment,
		ParentExecutionPolicy,
		ForegroundStateReaders,
		ParentWritePort {}
