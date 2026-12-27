/**
 * Runtime build & reload: tool-registry assembly (`refreshToolRegistry`), ExtensionRunner creation,
 * and preflight-guarded `reload()` with snapshot/doctor/commit-or-rollback and live ext operations.
 *
 * Extracted verbatim from agent-session.ts (god-file decomposition). Owns ONLY the tool-registry
 * state — the base tool definitions, the wrapped tool registry, the definition registry, and the
 * per-tool prompt snippet/guideline maps. Everything else the build & reload touch — the live
 * {@link ExtensionRunner}, the agent's tool/system-prompt state, the base system prompt, the
 * resource loader, the session/settings managers, the model registry, the profile tool filter and
 * its warning sinks, the requested-active-tool-names request, the memory subsystem, and the many
 * host callbacks the rebuilt tools/runtime are wired to — is reached through owner ports and host
 * accessors that read and write the SAME storage the host owns today.
 *
 * Snapshot-ownership boundary (deliberate, load-bearing for reload safety): the reload snapshot
 * spans state owned by OTHER collaborators — the extension runner and its ref, `agent.state.tools`
 * / `agent.state.systemPrompt`, and `_baseSystemPrompt`. Those are captured and restored through
 * {@link RuntimeBuilderDeps} get/set accessors so save/restore mutate exactly the host/agent fields
 * they mutated before extraction; only the five tool-registry maps are captured by direct field
 * reference here (this builder owns them). The `_extensionRunnerRef.current` update folds into
 * {@link RuntimeBuilderDeps.setExtensionRunner} (the same field-then-ref pattern the host used at
 * every assignment site), so no observer runs between the two writes.
 *
 * Host-binding boundary (deliberate): `_bindExtensionCore` — which exposes the SESSION's own public
 * surface (sendMessage, setModel, compact, abort, reload, …) to the extension runner — stays
 * host-side and is invoked from {@link buildRuntime} via {@link ExtensionBindingController.bindExtensionCore};
 * it is host identity, not build logic, and moving it would only re-export ~30 host methods through
 * deps to hand them straight back. The host keeps one-line delegations for the public reload /
 * load / unload / reconcile API and for `getAllTools` / `getToolDefinition`; its internal callers
 * call {@link RuntimeBuilder.refreshToolRegistry} directly.
 */

import "../entry/register-runtime-ports.ts";
import type { Api, Model, Usage } from "@caupulican/pi-ai";
import type { CapabilityEnvelope, WorkerClaim } from "../kernel/autonomy-contracts.ts";
import { isWorkerSession } from "../kernel/boundary-ports.ts";
import type { CapabilityTierPolicy } from "../kernel/capability-tier.ts";
import type { Agent, AgentContext, AgentMessage, AgentTool, ThinkingLevel } from "../kernel/index.ts";
import { settleIndependentLifecycle } from "../kernel/lifecycle-settlement.ts";
import type { SessionManager } from "../kernel/node.ts";
import { createSyntheticSourceInfo, type PathMetadata, type SourceInfo } from "../kernel/source-info.ts";
import { GOAL_LIFECYCLE_TOOL_NAMES, LEGACY_GOAL_TOOL_NAME } from "../kernel/tool-contracts/goal-tool-names.ts";
import { LOOKUP_SUB_TOOL_NAMES, LOOKUP_TOOL_NAME } from "../kernel/tool-contracts/lookup-tool-name.ts";
import { wrapToolExecution } from "../kernel/tool-contracts/tool-execution-wrapper.ts";
import { getShellEnv } from "../utils/shell.ts";
import type { AdaptiveRuntimeReadiness } from "./adaptive/adaptive-runtime-readiness.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "./agent-session-contracts.ts";
import {
	type TaskAutomationContextPlan,
	TaskAutomationRuntimeAdapter,
} from "./automation/task-automation-runtime-adapter.ts";
import { deriveCompositeChildEnvelope, wrapToolWithCapabilityEnvelopeGate } from "./autonomy/composite-tool-gate.ts";
import {
	buildToolkitScriptOperation,
	type EdgeClass,
	type EdgeOperation,
	resolveToolkitScriptScope,
} from "./autonomy/edge-policy.ts";
import { wrapToolWithEnvelopeScope } from "./autonomy/envelope-enforcement.ts";
import { projectLaneSettingsPath } from "./autonomy/lane-private-paths.ts";
import type { LaneRecord } from "./autonomy/lane-tracker.ts";
import {
	createSessionCommandEnvironment,
	type SessionCommandEnvironment,
} from "./autonomy/session-command-environment.ts";
import {
	buildSessionConfinement,
	type SessionConfinement,
	wrapToolWithSessionConfinement,
} from "./autonomy/session-confinement.ts";
import { buildSessionPathEnvelopes, type SessionPathEnvelopes } from "./autonomy/session-path-envelopes.ts";
import type { SessionPrivatePathScope } from "./autonomy/worker-session-private-scope.ts";
import { CODEMODE_PROMPT_TOOL_NAMES, isCodeModeTool } from "./codemode/receipt.ts";
import { codeModeOptions } from "./codemode/wiring.ts";
import { SELF_COMPACT_TOOL_NAME } from "./compaction/self-compaction.ts";
import type { SelfCompactionView } from "./compaction/self-compaction-controller.ts";
import { readScoutCitedFile } from "./context/cited-file-reader.ts";
import type { ArtifactStore } from "./context/context-artifacts.ts";
import type { ContextGcReport } from "./context/context-gc.ts";
import { captureSessionAccountingOrigin } from "./cost/accounting-origin.ts";
import type { WorkerClaimSnapshotPayload } from "./delegation/session-worker-claim.ts";
import type { WorkerAgentControlPort, WorkerGrantSummary } from "./delegation/worker-agent-control.ts";
import type { WorkerDelegationRequest, WorkerFanoutAdmissionMember } from "./delegation/worker-delegation-request.ts";
import { captureWorkerReceiptAnchor } from "./delegation/worker-receipt-origin.ts";
import { DEFAULT_ACTIVE_TOOL_NAMES, mapToolNamesForPlatform } from "./execution/default-tool-surface.ts";
import type { SharedLaneToolOptions } from "./execution/lane-tool-surface.ts";
import {
	readWorkerExtensionToolGrants,
	registerWorkerExtensionToolPolicies,
} from "./execution/worker-extension-grants.ts";
import { isWorkerProcessToolAllowed } from "./execution/worker-tool-ceiling.ts";
import { PeerReviewController } from "./expert-routing/peer-review.ts";
import { createPeerReviewRuntime, filterAdditionalVerificationScopes } from "./expert-routing/peer-review-context.ts";
import type { RuntimeExtensionBinding } from "./extension-binding-controller.ts";
import { assertExtensionAdmitted, type ExtensionImportAuthority } from "./extension-import-authority.ts";
import { type ContinuousChatAudit, createCoreDiagnosticsToolDefinitions } from "./extensions/builtin.ts";
import {
	type ContextUsage,
	type Extension,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	ExtensionRunner,
	type ExtensionUIContext,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolInfo,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { assertNoExtensionReloadErrors, pruneToolSurfaceAfterPolicyDrift } from "./extensions/lifecycle.ts";
import {
	prunePendingMemoryProviders,
	type RuntimeMemoryOwnershipSnapshot,
	restoreRuntimeMemoryOwnership,
	snapshotRuntimeMemoryOwnership,
} from "./extensions/memory-registration.ts";
import { sessionClarificationWriter } from "./goals/goal-clarification-log.ts";
import type { GoalCompletionSources } from "./goals/goal-completion-admission.ts";
import { type GoalEvidenceRef, type GoalState, isGoalExecutionActive } from "./goals/goal-state.ts";
import type { GoalStartGrant } from "./goals/goal-tool-core.ts";
import { admitGoalWork, type GoalWorkSource } from "./goals/goal-work-admission.ts";
import { sessionGoalCompletionSources } from "./goals/session-goal-completion.ts";
import {
	createSessionGoalEvidenceReader,
	ownerSpecifiedRequirementCheck,
	resolveSessionUserEvidence,
} from "./goals/session-goal-evidence.ts";
import { runSessionRequirementCheck, sessionRequirementCheckViolation } from "./goals/session-requirement-check.ts";
import { createImprovementLoopTool } from "./improvement-loop.ts";
import type { MemoryController, MemoryControllerReloadSnapshot } from "./memory-controller.ts";
import type { AdvisorPoolOptions } from "./model-router/candidate-pool.ts";
import type { LaneWorkerRefusal } from "./models/model-capability.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import { requestAuthOrThrow } from "./models/model-registry-contract.ts";
import type { DecisionLedgerStore } from "./operator-projection/decision-ledger-store.ts";
import type { ToolDecision } from "./operator-projection/tool-manifest.ts";
import type { OrchestrationProfile, WorkerResultContract } from "./orchestration/contracts.ts";
import type { TaskProfileWriterPort } from "./orchestration/task-profile-writer.ts";
import type { TaskRuntimeProjection } from "./orchestration/task-runtime.ts";
import type { WorkerModelPinPolicy } from "./orchestration/worker-model-pins.ts";
import { resolvePipelineDefinitionForRun } from "./pipelines/discover.ts";
import { resolveActiveProjectPipelineRun } from "./pipelines/run-state.ts";
import type { PipelineRun } from "./pipelines/types.ts";
import { PROACTIVITY_TOOL_NAME } from "./proactivity/proactivity-tool.ts";
import type { ProfileFilterController, ProfileFilterReloadSnapshot } from "./profile-filter-controller.ts";
import { buildGoalProofSheet } from "./proof/goal-proof-sheet.ts";
import { proofSheetsAwaitingReview } from "./proof/review-gauge.ts";
import type { ModelFitnessReport } from "./research/model-fitness.ts";
import { extensionDenial, type ReconcilableExtensionCandidate, type ResourceLoader } from "./resource-loader.ts";
import type { SystemOneUsageSink } from "./review/system-one-review-port.ts";
import { TypeSafeEvidenceMaterializer } from "./review/typesafe-evidence-materializer.ts";
import { TypeSafeEvidenceStore } from "./review/typesafe-evidence-store.ts";
import type { RuleHookRefusal } from "./rule-hooks/rule-hook-delivery.ts";
import { SCOUT_CITED_FILE_MAX_BYTES, ScoutController } from "./scout-controller.ts";
import { resolveScoutModel } from "./scout-model-admission.ts";
import { BitwardenCredentialStorageRouter } from "./secrets/bitwarden-credential-storage-router.ts";
import {
	type CredentialExposureBoundary,
	wrapToolWithCredentialExposureGuard,
} from "./secrets/credential-exposure-guard.ts";
import {
	discoverMachineCredentialSession,
	getMachineCredentialBootstrapFiles,
	getMachineCredentialDiscoveryRoots,
} from "./secrets/credential-machine-session.ts";
import { CredentialManager } from "./secrets/credential-manager.ts";
import { resolveCredentialProject } from "./secrets/credential-project.ts";
import { discoverCredentialMigrationSources } from "./secrets/credential-source-discovery.ts";
import type { RuntimeReloadOptions } from "./session-runtime-ports.ts";
import { matchesResourceProfilePattern } from "./settings/settings-rules.ts";
import type {
	AutoLearnSettings,
	AutonomySettings,
	MemorySystem,
	ResolvedEdgeSettings,
	ResolvedSystemOneSettings,
	ResolvedToolOutputSettings,
	ResolvedWorktreeSyncSettings,
	ResourceProfileFilterSettings,
	Settings,
	SettingsReloadRestoreOptions,
	SettingsReloadSnapshot,
} from "./settings/settings-schema.ts";
import { readShellSettings, type ShellSettingsSource } from "./settings/tool-runtime-settings.ts";
import type { SkillVaultController } from "./skill-vault.ts";
import type { SystemOneSteeringPlane } from "./steering/system-one-steering-plane.ts";
import {
	acquireWorkRun,
	bitwardenSecretsManagerCoordinationFile,
	managedSecretEnvDir,
	type OrchestrationHome,
	removeWorkRun,
	resourceDir,
	secretVaultFile,
} from "./storage/agent-paths.ts";
import type { SessionImageStore } from "./storage/session-image-store.ts";
import { isSystemOneEnabled } from "./system-one/access.ts";
import type { ClarificationDecisionEngine } from "./system-one/clarification.ts";
import type { SystemOneController } from "./system-one/controller.ts";
import { FileLocator } from "./system-one/locate.ts";
import { redactSecrets } from "./system-one/projector.ts";
import type { SemanticUncertaintyPort } from "./system-one/semantic-doubts.ts";
import { type SystemOneSessionSource, sessionSystemOneReviewer } from "./system-one/session-source.ts";
import {
	createSessionStageExecutionScope,
	createSessionVerificationHost,
	wrapToolWithVerification,
} from "./system-one/session-verification-host.ts";
import { SYSTEM_ONE_TOOL_NAME } from "./system-one/tool-names.ts";
import { createVerificationCalibrationLoop } from "./system-one/verification-calibration-loop.ts";
import { TaskDirectoryRuntime } from "./tasks/task-directory-runtime.ts";
import { deriveOpenTaskStepRefs } from "./tasks/task-projection.ts";
import type { TaskStepsState } from "./tasks/task-state.ts";
import { getToolCapabilityPolicy } from "./tool-capability-policy.ts";
import { resolveToolRepairSettings } from "./tool-repair-settings.ts";
import { runReflexInterpreterCompletion } from "./toolkit/reflex-interpreter.ts";
import type { ToolkitScriptAuthorizationRequest } from "./toolkit/script-runner.ts";
import { type AskQuestionToolOptions, createAskQuestionToolDefinition } from "./tools/ask-question.ts";
import { createAssignToolDefinition } from "./tools/assign.ts";
import { buildShellSessionContext } from "./tools/bash.ts";
import { dispatchCollaborationWorker } from "./tools/collaboration-dispatch.ts";
import { createContextScoutToolDefinition } from "./tools/context-scout.ts";
import { createDelegateToolDefinition, type DelegateToolDependencies } from "./tools/delegate.ts";
import { bindDelegateModelResolver } from "./tools/delegate-model-reference.ts";
import { delegateStatusPort } from "./tools/delegate-status-wiring.ts";
import { FileMutationIntentController } from "./tools/file-mutation-intent.ts";
import { createFindTool } from "./tools/find.ts";
import {
	createGoalLifecycleToolDefinitions,
	createGoalToolDefinition,
	type GoalToolDependencies,
	type GoalToolInput,
} from "./tools/goal.ts";
import { createGrepTool } from "./tools/grep.ts";
import { createImageGenerateToolDefinition } from "./tools/image-generate.ts";
import { createLookupToolDefinition } from "./tools/lookup.ts";
import { createModelFitnessToolDefinition } from "./tools/model-fitness.ts";
import type { NestedCallAdmitter } from "./tools/nested-tool-call.ts";
import type { OutputReductionToolOptions } from "./tools/output-reduction.ts";
import { createPeerReviewToolDefinition } from "./tools/peer-review.ts";
import { createPipelineToolDefinition } from "./tools/pipeline.ts";
import { bindTaskProfileWriter } from "./tools/profile-writer.ts";
import { createReadTool } from "./tools/read.ts";
import { createRunProcessToolDefinition } from "./tools/run-process.ts";
import { createRunToolkitScriptToolDefinition } from "./tools/run-toolkit-script.ts";
import type { BashOperations } from "./tools/schemas/bash.ts";
import { createSecretStoreToolDefinition } from "./tools/secret-store.ts";
import { disposeShellExecutionSession } from "./tools/shell-execution-session.ts";
import { createSkillVaultToolDefinition, createWorkerSkillVaultToolDefinition } from "./tools/skill.ts";
import { createSystemOneToolDefinition } from "./tools/systemone.ts";
import { createTaskDirectoryToolDefinition } from "./tools/task-directory.ts";
import { createTaskStepsToolDefinition } from "./tools/task-steps.ts";
import {
	allToolNames,
	createToolDefinitionWithRuntime,
	type ToolDef,
	type ToolDefinitionOptions,
} from "./tools/tool-definition-factory.ts";
import { createToolDefinitionFromAgentTool, wrapToolDefinition } from "./tools/tool-definition-wrapper.ts";
import { createToolTaskToolDefinition, type ToolTaskDependencies } from "./tools/tool-task.ts";
import { createWorktreeSyncToolDefinition } from "./tools/worktree-sync.ts";
import { execCommand } from "./util/exec.ts";
import type { FileEncodingRule } from "./util/file-encoding-metadata.ts";
import { resolveExactOrNormalizedPath, resolveToCwd } from "./util/path-utils.ts";
import { assertReloadQuiescent } from "./util/reload-blockers.ts";
import {
	RuntimeGenerationAdmissionError,
	type RuntimeMutationLease,
	runtimeGenerationAdmission,
} from "./util/runtime-generation-admission.ts";
import type { ToolkitScript } from "./util/script-registry.ts";
import type { TimerPort } from "./util/timer-port.ts";
import { type WaitStatusEvent, waitFor } from "./util/wait.ts";
import { createLane, releaseLane, type WorktreeSyncEngineDeps } from "./worktree-sync/git-engine.ts";
import { getBoundWorktreeLaneKey } from "./worktree-sync/lane-binding.ts";
import { WorktreeLaneGate } from "./worktree-sync/lane-gate.ts";
/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface RuntimeBuilderSettingsSource extends ShellSettingsSource {
	getCodeModeSettings(): Required<NonNullable<Settings["codeMode"]>>;
	createReloadSnapshot(): SettingsReloadSnapshot;
	getAdvisorSettings(): NonNullable<Settings["advisor"]> & { enabled: boolean; error?: string };
	getAdvisorSettingsRevision(): number;
	subscribeChanges(listener: () => void): () => void;
	getAutoLearnSettings(): AutoLearnSettings;
	getAutonomySettings(): Required<AutonomySettings>;
	getEdgeSettings(): ResolvedEdgeSettings;
	getExposeSessionEnvironment(): boolean;
	getFileEncodings(): FileEncodingRule[];
	getImageAutoResize(): boolean;
	getMemorySystem(): MemorySystem;
	getScoutSettings(): { enabled: boolean; model: string };
	getSystemOneSettings(): ResolvedSystemOneSettings;
	getToolOutputSettings(): ResolvedToolOutputSettings;
	getToolkitScripts(): ToolkitScript[];
	getWorkerModelPinPolicy(): WorkerModelPinPolicy;
	getWorktreeSyncSettings(): ResolvedWorktreeSyncSettings;
	reload(): Promise<void>;
	restoreReloadSnapshot(snapshot: SettingsReloadSnapshot, options?: SettingsReloadRestoreOptions): boolean | undefined;
	settings: Settings;
}
interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
	owner?: object;
}
/** Bind goal-selected requirement identity as runtime metadata, outside the model-facing delegate schema. */
export function createGoalWorkerDelegationRequest(args: {
	requirementId: string;
	instructions: string;
}): WorkerDelegationRequest {
	return {
		instructions: args.instructions,
		taskContext: {
			requirementIds: [args.requirementId],
			dependsOnTaskIds: [],
			acceptanceCriterionIds: [],
			resourcePointerIds: [],
		},
	};
}
interface ReloadRuntimeSnapshot {
	extensionRunner: ExtensionRunner;
	settings: ReturnType<RuntimeBuilderSettingsSource["createReloadSnapshot"]>;
	modelRegistry: ReturnType<ModelRegistry["createReloadSnapshot"]>;
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
	sessionLeafId: string | null;
	toolProfileFilter: Required<ResourceProfileFilterSettings> | undefined;
	requestedActiveToolNames: string[] | undefined;
	memory: MemoryControllerReloadSnapshot;
	runtimeMemory: RuntimeMemoryOwnershipSnapshot;
	profileFilter: ProfileFilterReloadSnapshot;
	unboundToolGrantWarnings: string[];
	baseToolDefinitions: Map<string, ToolDefinition>;
	backgroundLaneToolNames: ReadonlySet<string>;
	toolRegistry: Map<string, AgentTool>;
	toolDefinitions: Map<string, ToolDefinitionEntry>;
	toolPromptSnippets: Map<string, string>;
	toolPromptGuidelines: Map<string, string[]>;
	agentTools: AgentTool[];
	agentSystemPrompt: string;
	baseSystemPrompt: string;
}
export interface RuntimeBuilderDeps
	extends Required<Pick<GoalCompletionSources, "getVerificationTracker" | "getBackgroundToolTasks">> {
	/** The standing's reads: `zoom`/`date` beside `memory` (ownsHistory), the skill tool's `repair` (curatesOwnerSkills). */
	readonly standing: Readonly<Record<"ownsHistory" | "curatesOwnerSkills", boolean>>;
	/** Live agent — the snapshot/doctor read and restore its `state.tools` / `state.systemPrompt`. */
	getAgent(): Agent;
	getCwd(): string;
	/** The announcer is the persistent shell session key. Task shells rebind only their own key, keeping this lock and order. */
	readonly mutationIdentity: { readonly mutationScope: string; readonly mutationAnnouncer: string };
	/** The session's capability tier policy, read per call (tool-output reduction level on `auto`). */
	getCapabilityTierPolicy(): CapabilityTierPolicy;
	/** Agent state root, including the host-keyed fitness store. */
	getAgentDir(): string;
	/** Where the session's orchestration bundle lives: the System One tool's evidence store is built from it. */
	getOrchestrationHome(): OrchestrationHome;
	getSessionManager(): SessionManager;
	/** The session's System One usage delivery: the root systemone reviewer records its paid responses through it. */
	getSemanticUsage(): SystemOneUsageSink;
	/** Tool/shell/toolkit/resource settings + reload target (settingsManager.reload()). */
	getSettingsManager(): RuntimeBuilderSettingsSource;
	/** Branch System One bound this task to. Worktree sync rebases and lands onto it. */
	integrationBranch?(): string | undefined;
	getModelRegistry(): ModelRegistry;
	/** Host routing pool for explicit stronger-peer reviews. */
	getScopedModelCandidates?(selectedRef?: string, options?: AdvisorPoolOptions): readonly Model<Api>[];
	/** Session-scoped provider/model quota exhaustion guard. */
	isModelExhausted(model: Model<Api>): boolean;
	/** Extension/skill/prompt/theme discovery + the reload/commit/rollback generation swap. */
	getResourceLoader(): ResourceLoader;
	/** Host-owned transient skill lifecycle shared by tool execution and context projection. */
	readonly skillVault: SkillVaultController;
	getExtensionRunner(): ExtensionRunner;
	/** Store the extension runner AND update the Agent's mutable `_extensionRunnerRef.current` (both together). */
	setExtensionRunner(runner: ExtensionRunner): void;
	/** Base (extension-free) system prompt; captured/restored by the reload snapshot. */
	getBaseSystemPrompt(): string;
	setBaseSystemPrompt(prompt: string): void;
	/** SDK-provided plain tools, synthesized into the registry alongside built-ins. */
	getCustomTools(): ToolDefinition[];
	/** Optional plain-tool override; when set, the built-in factory + core diagnostics are skipped. */
	getBaseToolsOverride(): Record<string, AgentTool> | undefined;
	/** The shell backend bash runs through for root and worker lanes; undefined keeps the host shell. */
	getShellOperations(): BashOperations | undefined;
	getWorktreeSyncEngineDeps(cwd: string): WorktreeSyncEngineDeps;
	/** Pre-filter tool REQUEST (never the capability/profile-filtered active set) preserved across a rebuild. */
	getRequestedActiveToolNames(): string[] | undefined;
	setRequestedActiveToolNames(names: string[] | undefined): void;
	/** Resource-profile tool allow/block filter + the raw allow/exclude sets applied during registry build. */
	getToolProfileFilter(): Required<ResourceProfileFilterSettings> | undefined;
	setToolProfileFilter(filter: Required<ResourceProfileFilterSettings> | undefined): void;
	getAllowedToolNames(): Set<string> | undefined;
	getCapabilityEnvelope?(): CapabilityEnvelope | undefined;
	/** Immutable active orchestration profile; absent sessions never construct run_process. */
	getOrchestrationProfile?(): OrchestrationProfile | undefined;
	/** Private path scope a session that is not a worker process asked for (a worker process always has one). */
	getPrivatePathScope?(): SessionPrivatePathScope | undefined;
	getExcludedToolNames(): Set<string> | undefined;
	/** Lazy because the profile owner is constructed after this builder. */
	profileFilter(): Pick<
		ProfileFilterController,
		| "deriveToolProfileFilter"
		| "getToolProfileFilters"
		| "areToolProfileFiltersEqual"
		| "isExtensionPathAllowed"
		| "getRuntimeExtensionDenial"
		| "filterExtensionsForRuntime"
		| "planReconciledExtensions"
		| "createReloadSnapshot"
		| "restoreReloadSnapshot"
		| "reapplyActiveProfileModelSettings"
	>;
	/** Sink for the unbound-profile-tool-grant warnings surfaced in /context. */
	setUnboundToolGrantWarnings(warnings: string[]): void;
	getUnboundToolGrantWarnings(): string[];
	/** Currently-active tool names (reads agent.state.tools; the pre-filter fallback for a rebuild). */
	getActiveToolNames(): string[];
	/** Apply the recomputed active set (capability filter + required artifact/delegation companions live here). */
	setActiveToolsByName(toolNames: string[], assertCurrent?: () => void): void;
	/** Normalize a tool's prompt snippet / guidelines through the system-prompt builder. */
	normalizePromptSnippet(text: string | undefined): string | undefined;
	normalizePromptGuidelines(guidelines: string[] | undefined): string[];
	/** Lazy because the binding owner is constructed after this builder. */
	extensionBinding(): RuntimeExtensionBinding;
	notifyExtensionsChanged(): void;
	onSafetyRemoval?(reason: string): void;
	/** Session-scoped tool-output artifact store for artifact-producing tools and artifact_retrieve (gated on the profile). */
	getToolArtifactStore(): ArtifactStore;
	/** The session's context-GC store, where `artifact_retrieve context:<key>` originals live. */
	getContextGcStoreDir?(): string | undefined;
	/** The session's decision ledger (stage transitions, Jev evaluations), read by the root's ledger tool. */
	getDecisionLedger?(): DecisionLedgerStore | undefined;
	/** Session-owned slow-tool registry. Optional only for narrow RuntimeBuilder test/embedding seams. */
	getToolTaskDependencies?(): ToolTaskDependencies;
	/** Admission of a sub-call of an admitted `lookup` or `execute` call, through the session's own tool gate. Absent, the lookup tool is not registered (a tool that would refuse everything is not offered) and scripts get no tools. */
	admitNestedToolCall?: NestedCallAdmitter;
	getRuntimeUpdateTool?(): ToolDefinition | undefined;
	getSelfCompactTool?(): ToolDefinition | undefined;
	getProactivityTool?(): ToolDefinition | undefined;
	/** The lane tools the session's standing is given: a root's routine, bot, channel reply and plan, a bot's `task_watch` and `plan`; a lane whose tool is not open is absent. The builder offers each the access policy allows, by its name. */
	getBackgroundLaneTools?(): readonly ToolDefinition[];
	/** Lazily resolve durable image storage only for a persisted/configured session. */
	getSessionImageStore(): Pick<SessionImageStore, "retainContent"> | undefined;
	/** Memory owns provider tools, diagnostics and reload activation/rollback. */
	readonly memory: Pick<
		MemoryController,
		| "getMemoryManager"
		| "getMemoryAuditDiagnostics"
		| "clearPendingProviders"
		| "createReloadSnapshot"
		| "restoreReloadSnapshot"
		| "initialize"
	>;
	getSelfCompactionView?(): SelfCompactionView;
	/** Under ICM, what the provider wire carries instead of the rebuilt session context; undefined otherwise. */
	getContinuousChatAudit?(): ContinuousChatAudit | undefined;
	getGoalStateSnapshot(): GoalState | undefined;
	getOrdinaryOpeningEntryId?(): string | undefined;
	initiativeEdits?(): import("./models/initiative-proof.ts").InitiativeEdits | undefined;
	saveGoalStateSnapshot(...args: Parameters<GoalToolDependencies["saveGoalState"]>): string;
	prepareCompletionPresentation?: GoalToolDependencies["prepareCompletionPresentation"];
	/** Why automatic continuation is stopped for a lasting reason, for the goal tool's `get`. */
	getGoalAutoContinueNote?(): string | undefined;
	/** Goal dispatch and deadline checks share this clock, or the system clock when absent. */
	goalClock?: TimerPort;
	/** The goal tool's completion preflight: the refusal while the noticed-items rule is not in context. */
	getCompletionRuleRefusal?(toolCallId: string): RuleHookRefusal | undefined;
	/** Queue items the owner must decide (the session's owner items message). */
	deliverToOwner?(items: readonly string[]): void;
	getSystemOneController?(): SystemOneController | undefined;
	/** System One's configured on/off (independent of a missing credential or evaluator) and the choices it runs on. */
	readonly systemOne?: { readonly enabled: boolean; readonly source?: SystemOneSessionSource };
	/** Foreground session-root view of active semantic uncertainties and advisory dispositions. */
	getSemanticUncertainties?(): SemanticUncertaintyPort | undefined;
	/** System One steering plane driving semantic validation and certification. */
	getSteeringPlane?(): SystemOneSteeringPlane | undefined;
	/** The session's recorded decision engine; absent without a steering plane. */
	getSemanticDecisionEngine?(): ClarificationDecisionEngine | undefined;
	/** Owner-question routing under a handoff; see AskQuestionToolOptions. */
	askQuestionRouting?(): Pick<
		AskQuestionToolOptions,
		"isHandoff" | "getRequestText" | "consultStrongerModel" | "recordOwnerFollowUp"
	>;
	getAdaptiveReadiness?(): AdaptiveRuntimeReadiness | undefined;
	/** Record an edge grant the model cited from the operator's own words (goal grant_edge). */
	grantEdgeFromInstructions?(grant: {
		class: EdgeClass;
		quote: string;
		messageEntryId: string;
		scopeKey?: string;
	}): void;
	/** Enforce an edge operation against host policy/interactive confirmation. */
	enforceEdgeOperation?(
		operation: EdgeOperation,
		signal?: AbortSignal,
	): Promise<{ authorized: boolean; reason?: string; correction?: string }>;
	/** Authorize model-facing goal creation: its exact owner-requested token ceiling and the owner source it records. */
	goalExecutionSignal?: GoalToolDependencies["executionSignal"];
	getGoalWorkSource?(): GoalWorkSource | undefined;
	readonly getTurnIndex?: () => number;
	authorizeGoalStartFromTool?(input: Pick<GoalToolInput, "userGoal" | "tokenBudget">): string | GoalStartGrant;
	/** Native task-step state accessors. */
	getTaskStepsStateSnapshot(): TaskStepsState | undefined;
	saveTaskStepsStateSnapshot(state: TaskStepsState): string;
	getPipelineRunSnapshot(): PipelineRun | undefined;
	savePipelineRunSnapshot(run: PipelineRun): string;
	/** Context-gc report for the core diagnostics tool. */
	getContextGcReport(messages: AgentMessage[]): ContextGcReport;
	/** Non-blocking worker-delegation starter for the delegate tool. */
	startWorkerDelegation: DelegateToolDependencies["startWorkerDelegation"];
	workerAgentControl?: WorkerAgentControlPort & Partial<TaskProfileWriterPort>;
	checkFanoutRoom?(members: readonly WorkerFanoutAdmissionMember[]): string | undefined;
	/** Effective grant compiled for a lane, shown to the parent on delegate start. */
	describeWorkerGrant?(laneId: string): WorkerGrantSummary | undefined;
	getOrchestrationProfileCatalog(): Array<{ profileId: string; role: string; description: string }>;
	getWorkerLaneRecords(): LaneRecord[];
	/** The durable task runtime, for the host facts behind a worker's recommended disposition. */
	getTaskRuntimeSnapshot?(): TaskRuntimeProjection | undefined;
	/** A worker claim's review was acknowledged: a claim flagged for review only counts toward the goal once acknowledged. */
	onWorkerReviewAcknowledged?(): void;
	/** Goal callers only: the request-keyed claim history. Delegate status reads exact attempts through the port below. */
	getWorkerClaimSnapshots(): WorkerClaim[];
	/** Canonical claim proof for one task and generation; absent proof never adopts an older claim. */
	getWorkerClaimSnapshot(taskId: string, attemptId: string): WorkerClaimSnapshotPayload | undefined;
	/** Exact attempt result only, never the task's currently selected generation. */
	getWorkerResult?(attemptId: string): WorkerResultContract | undefined;
	/** Confirm a managed dispatch's caller-stable canonical lane id was registered durably before the goal binds it (`BackgroundLaneController.resolveManagedLaneId`). */
	resolveManagedLaneId(callerLaneId: string): string | undefined;
	/** Model-fitness probe for the model_fitness tool. `toolCallId` is the idempotency token for spawned-usage reportId — present only for the LLM tool-call path (see model-fitness.ts). */
	runModelFitness(args: {
		model: string;
		trials?: number;
		toolCallId?: string;
	}): Promise<{ started: true; model: string; report: ModelFitnessReport } | { started: false; skipReason: string }>;
	/** Fitness-gated reflex-brain model resolver (run_toolkit_script interpretation). */
	resolveCurationModelIfFit(): Model<Api> | undefined;
	/** One-shot, tool-less LLM call — the reflex-brain interpreter rides this. */
	runIsolatedCompletion(opts: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
	/** Roll reflex-brain spend into spawned-usage accounting. `reportId` is REQUIRED: every caller derives a stable id from the work unit's identity so a retry cannot double-count. */
	addSpawnedUsage(
		usage: Usage,
		opts: { label?: string; sourceSessionId?: string; reportId: string },
	): string | undefined;
	/** Returns refusal reason if a child `pi` worker's resolved model is ineligible for lane work. */
	getLaneWorkerRefusal(selection?: {
		provider?: string;
		model?: string;
	}): LaneWorkerRefusal | undefined | Promise<LaneWorkerRefusal | undefined>;
	/** Post-rebuild doctor helpers (validate the rebuilt runtime can render a context). */
	createAgentContextSnapshot(): AgentContext;
	getContextUsage(): ContextUsage | undefined;
	/** Reload/live-op preflight refusal guards (identical refusal behavior; host-checked). */
	isStreaming(): boolean;
	isCompacting(): boolean;
	/** Extension bindings present — gate for re-emitting session_start on reload. */
	getExtensionUIContext(): ExtensionUIContext | undefined;
	getExtensionCommandContextActions(): ExtensionCommandContextActions | undefined;
	getExtensionShutdownHandler(): ShutdownHandler | undefined;
	getExtensionErrorListener(): ExtensionErrorListener | undefined;
	/** Stop spawned local runtimes no longer eligible after a committed reload. */
	reconcileLocalRuntimes?(): void;
}
type ToolDecisionReason = Omit<ToolDecision, "tool">;
interface RuntimeToolAccessPolicy {
	allowedToolNames: ReadonlySet<string> | undefined;
	toolProfileFilters: readonly Required<ResourceProfileFilterSettings>[];
	allows(name: string): boolean;
}

export type { RuntimeReloadOptions };
/** Owns the tool-registry build and the self-modification-safe extension reload extracted from {@link AgentSession}. See the module header for the snapshot-ownership and host-binding boundaries. */
export class RuntimeBuilder {
	/** The canonical host-only source and exact-value redactor shared with model request boundaries. */
	get credentialExposureBoundary(): CredentialExposureBoundary {
		return this._credentialExposureBoundary;
	}
	/** The tool mechanics a worker lane shares with root (see `SharedLaneToolOptions`). */
	getSharedLaneToolOptions(): SharedLaneToolOptions {
		return this._sharedLaneToolOptions;
	}
	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	/** The access policy's latest refusal per tool name, and the other omission rules' (see `getToolOmissions`). */
	private readonly _accessOmissions = new Map<string, ToolDecision>();
	private _capabilityOmissions: readonly ToolDecision[] = [];
	/** What the routed model's capability class left out of the turn in progress (`noteRoutedCapabilityOmissions`). */
	private _routedOmissions: readonly ToolDecision[] = [];
	private _unboundGrantOmissions: readonly ToolDecision[] = [];
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	/** The lane tool names the last application offered; one no longer offered is dropped from the base set. */
	private _backgroundLaneToolNames: ReadonlySet<string> = new Set();
	private _toolSurfaceNeedsRebuild = false;
	private _policyRebuildPending = false;
	private _peerReviewController: PeerReviewController | undefined;
	/** Root's tool mechanics as the last build resolved them, shared with every worker lane. */
	private _sharedLaneToolOptions: SharedLaneToolOptions = {};
	/** Exact extensions the owner approved through the live-load API. Discovery never populates this set. */
	private readonly _explicitLiveExtensionPaths = new Set<string>();
	private _reloadPromise: Promise<void> | undefined;
	private _reloadRequested = false;
	private readonly _reloadPreludes = new Set<() => void>();
	private _mutationAdmissionClosed = false;
	private _activeMutation: { writer: RuntimeMutationLease; completion: Promise<void> } | undefined;
	private readonly _credentialManager: CredentialManager;
	readonly commandEnvironment: SessionCommandEnvironment;
	private readonly _credentialExposureBoundary: CredentialExposureBoundary;
	private readonly _credentialBootstrapFiles: readonly string[];
	private readonly _credentialDiscoveryRoots: readonly string[];
	private readonly _fileMutationIntents: FileMutationIntentController;
	private readonly _toolStreamsWorkRun: ReturnType<typeof acquireWorkRun>;
	private readonly _pathEnvelopes: SessionPathEnvelopes;
	/** The read-only line this session's own shell is held to and the roots it reads in (`privatePathScope`); its watches are held to both. */
	readonly sessionConfinement: SessionConfinement;
	/** Extension tools the launcher explicitly granted this worker process (never a builtin name). */
	private readonly _workerExtensionToolNames: ReadonlySet<string>;
	private readonly _taskDirectories: TaskDirectoryRuntime;
	/** The directory task tools (and requirement checks) run in. */
	get taskCwd(): string {
		return this._taskDirectories.cwd;
	}
	/** Run a host-owned workflow under the same admitted directory context as a task-bound tool. */
	withTaskDirectoryContext<T>(
		operation: () => T | Promise<T>,
		signal?: AbortSignal,
		onAdmissionError?: (error: unknown) => T | Promise<T>,
	): Promise<T> {
		return this._taskDirectories.withContext(() => operation(), signal, onAdmissionError);
	}
	private readonly _taskAutomationAdapter: TaskAutomationRuntimeAdapter;
	private readonly deps: RuntimeBuilderDeps;
	private readonly _goalEvidence = createSessionGoalEvidenceReader({
		manager: () => this.deps.getSessionManager(),
		tasks: () => this.deps.getToolTaskDependencies?.().list() ?? [],
		isBuiltin: (name) => this.getToolSourceInfo(name)?.source === "builtin",
	});
	readonly observeGoalEvidence = (evidence: GoalEvidenceRef) => this._goalEvidence.observe(evidence);
	constructor(deps: RuntimeBuilderDeps) {
		this.deps = deps;
		const builtinToolNames: ReadonlySet<string> = allToolNames;
		const workerExtensionGrants = isWorkerSession()
			? readWorkerExtensionToolGrants().filter((grant) => !builtinToolNames.has(grant.tool))
			: [];
		// Granted extension tools cannot be inspected statically: classify them under the worker path envelopes.
		registerWorkerExtensionToolPolicies(workerExtensionGrants);
		this._workerExtensionToolNames = new Set(workerExtensionGrants.map((grant) => grant.tool));
		const agentDir = deps.getAgentDir();
		this._toolStreamsWorkRun = acquireWorkRun({ agentDir, category: "outputs", tenant: "tool-streams" });
		const privatePathScope = deps.getPrivatePathScope?.();
		this._pathEnvelopes = buildSessionPathEnvelopes({
			cwd: deps.getCwd(),
			agentDir,
			workerProcess: isWorkerSession(),
			scope: privatePathScope,
			exemptReadPaths: [this._toolStreamsWorkRun.path],
		});
		this._taskDirectories = new TaskDirectoryRuntime({
			getSessionManager: () => deps.getSessionManager(),
			getCwd: () => deps.getCwd(),
			getActiveTaskId: () =>
				deps.getTaskStepsStateSnapshot()?.steps.find((step) => step.status === "in_progress")?.id,
			getEnvelopes: () =>
				[deps.getCapabilityEnvelope?.(), this._pathEnvelopes.privatePaths].filter(
					(envelope): envelope is CapabilityEnvelope => envelope !== undefined,
				),
		});
		this._credentialBootstrapFiles = getMachineCredentialBootstrapFiles(deps.getAgentDir());
		this._credentialDiscoveryRoots = getMachineCredentialDiscoveryRoots(deps.getAgentDir());
		this._credentialManager = new CredentialManager({
			storage: new BitwardenCredentialStorageRouter({
				secretsManagerCoordinationFile: bitwardenSecretsManagerCoordinationFile(deps.getAgentDir()),
			}),
			resolveProject: resolveCredentialProject,
			resolveMachineSession: (signal) => {
				if (signal?.aborted) return Promise.resolve(undefined);
				return discoverMachineCredentialSession({ candidateFiles: this._credentialBootstrapFiles, signal });
			},
			onEnvironmentChanged: () => {
				this._taskDirectories.invalidateShells();
				disposeShellExecutionSession(deps.mutationIdentity.mutationAnnouncer);
			},
		});
		this.commandEnvironment = createSessionCommandEnvironment(
			privatePathScope,
			deps.mutationIdentity.mutationAnnouncer,
			(cwd) => this._credentialManager.getEnvironmentForCwd(cwd),
			() => buildShellSessionContext(deps),
		);
		this._credentialExposureBoundary = {
			redactSensitiveText: (text, additionalValues) =>
				this._credentialManager.redactSensitiveText(text, additionalValues),
			createSensitiveTextRedactor: (additionalValues) =>
				this._credentialManager.createSensitiveTextRedactor(additionalValues),
			getSensitiveValues: () => this.deps.getModelRegistry().getKnownCredentialValues(),
			// Data from the retired local vault remains protected even though it is no longer executable.
			protectedFiles: [secretVaultFile(deps.getAgentDir()), ...this._credentialBootstrapFiles],
			// Private harness roots stay lexically guarded on worker process tools as well as direct file tools;
			// only this session's own tool-streams run directory is exempted for read-only inspection.
			protectedDirectories: [
				managedSecretEnvDir(deps.getAgentDir()),
				...(this._pathEnvelopes.privatePaths?.deniedPaths ?? []),
			],
			exemptReadDirectories: [this._toolStreamsWorkRun.path],
			toolStreamsDirectory: this._toolStreamsWorkRun.path,
			// The project's own settings file is denied by name but is a project file a recursive search may pass through.
			searchableFiles: [projectLaneSettingsPath(deps.getCwd())],
			// The harness's own memory, skills and sessions are searchable without a file glob.
			agentDir: deps.getAgentDir(),
		};
		const held = { boundary: this._credentialExposureBoundary, commands: this.commandEnvironment };
		this.sessionConfinement = buildSessionConfinement(deps.getCwd(), privatePathScope, this._pathEnvelopes, held);
		this._fileMutationIntents = new FileMutationIntentController(deps.mutationIdentity);
		this._taskAutomationAdapter = new TaskAutomationRuntimeAdapter({
			getCwd: () => this._taskDirectories.cwd,
			getSessionManager: () => deps.getSessionManager(),
			authorize: (request, signal) => this._authorizeToolkitScriptAt(this._taskDirectories.cwd, request, signal),
		});
	}
	private async _authorizeToolkitScriptAt(
		cwd: string,
		{ script, args }: ToolkitScriptAuthorizationRequest,
		signal?: AbortSignal,
	) {
		if (!script.danger) return { authorized: true };
		const operation = buildToolkitScriptOperation({ cwd, script, args });
		if (this.deps.enforceEdgeOperation) return this.deps.enforceEdgeOperation(operation, signal);
		return {
			authorized: false,
			reason: `Dangerous script "${script.name}" requires host authorization.`,
		};
	}
	/** Resolve the construction and activation policy once for a runtime generation. This is the UAC choke point: callers must consult it before invoking a tool factory, not merely before placing an already-created definition in the live registry. */
	private _toolAccessRules(live = false) {
		const historyCompanions = this.deps.standing.ownsHistory && !this.deps.getOrchestrationProfile?.();
		const grantedExtensionTools = this._workerExtensionToolNames;
		const configuredExcludedToolNames = this.deps.getExcludedToolNames();
		const excludedToolNames = configuredExcludedToolNames
			? new Set(mapToolNamesForPlatform([...configuredExcludedToolNames]))
			: undefined;
		const configuredAllowedToolNames = this.deps.getAllowedToolNames();
		const allowedToolNames = configuredAllowedToolNames
			? new Set(mapToolNamesForPlatform([...configuredAllowedToolNames]))
			: undefined;
		if (historyCompanions && allowedToolNames?.has("memory") && !excludedToolNames?.has("memory")) {
			if (!excludedToolNames?.has("zoom")) allowedToolNames.add("zoom");
			if (!excludedToolNames?.has("date")) allowedToolNames.add("date");
		}
		const toolProfileFilters = this.deps
			.profileFilter()
			.getToolProfileFilters(live)
			.map((f) => ({ allow: mapToolNamesForPlatform(f.allow), block: mapToolNamesForPlatform(f.block) }));
		const matches = matchesResourceProfilePattern;
		const selection = (owner: string, detail: string): ToolDecisionReason => ({
			code: "tool-selection",
			owner,
			detail,
		});
		const refusal = (name: string): ToolDecisionReason | undefined => {
			// Strict worker UAC ceiling wins over every explicit grant: a worker process holds only the
			// allow-listed surface, so catalogue and extension tools are never inherited by default.
			if (isWorkerSession() && !isWorkerProcessToolAllowed(name, grantedExtensionTools))
				return { code: "capability-ceiling", owner: "worker tool ceiling", detail: "outside the worker surface" };
			const isMem = historyCompanions && (name === "zoom" || name === "date");
			if (allowedToolNames && !allowedToolNames.has(name))
				return selection("allowed tool names", "not among the session's allowed tools");
			if (excludedToolNames?.has(name) || (isMem && excludedToolNames?.has("memory")))
				return selection("excluded tool names", "excluded from the session");
			for (const f of toolProfileFilters) {
				if (f.allow.length > 0 && !matches(name, f.allow) && !(isMem && matches("memory", f.allow)))
					return selection("tool profile filter", "outside the tool profile's allow list");
				if (matches(name, f.block) || (isMem && matches("memory", f.block)))
					return selection("tool profile filter", "blocked by the tool profile");
			}
			return undefined;
		};
		return { allowedToolNames, toolProfileFilters, refusal };
	}
	private _isToolAllowedAtRuntime = (name: string): boolean => this._toolAccessRules(true).refusal(name) === undefined;
	private _createToolAccessPolicy(): RuntimeToolAccessPolicy {
		const { allowedToolNames, toolProfileFilters, refusal } = this._toolAccessRules(false);
		return {
			allowedToolNames,
			toolProfileFilters,
			allows: (name) => {
				const refused = refusal(name);
				// The generation's decisions are kept for the run tool manifest; nothing reads them to decide.
				if (refused) this._accessOmissions.set(name, { tool: name, ...refused });
				else this._accessOmissions.delete(name);
				return refused === undefined;
			},
		};
	}
	/** Read-only: why each tool this runtime decided on is not on its active surface, as each rule decided it: the access policy, a setting that switches the tool off, the model capability filter (for the session model, and for the routed model while a routed turn runs), and profile grants no registered tool binds. A run's tool manifest keeps those its requests did not offer. */
	getToolOmissions(): readonly ToolDecision[] {
		return [
			...this._capabilityOmissions,
			...this._routedOmissions,
			...this._accessOmissions.values(),
			...this._unboundGrantOmissions,
		];
	}
	/** The model capability filter's withheld names for the active surface it just set (`partitionToolNamesForCapability`). */
	noteCapabilityOmissions(withheld: readonly ToolDecision[]): void {
		this._capabilityOmissions = [...withheld];
	}
	/** What the routed model's capability class left out of the turn in progress; an empty list when the turn ends. */
	noteRoutedCapabilityOmissions(withheld: readonly ToolDecision[]): void {
		this._routedOmissions = [...withheld];
	}
	private async _runContextScout(
		query: string,
		maxTurns: number | undefined,
		artifactStore: ArtifactStore | undefined,
		signal?: AbortSignal,
	) {
		const runtimeLease = await runtimeGenerationAdmission(this.deps.getAgentDir()).admitWork({
			kind: "scout",
			label: query.slice(0, 80),
			signal,
		});
		try {
			const scopeCwd = this.deps.getCwd();
			const cwd = this._taskDirectories.cwd;
			const envelope = this.deps.getCapabilityEnvelope?.();
			const childEnvelope =
				this.deps.getSettingsManager().getEdgeSettings().mode === "yolo"
					? undefined
					: deriveCompositeChildEnvelope("context_scout", ["read", "grep", "find"], envelope);
			const exposureMode = this.commandEnvironment.credentialExposure;
			const controller = new ScoutController({
				resolveScoutModel: async () =>
					resolveScoutModel(
						this.deps.getModelRegistry(),
						this.deps.getSettingsManager().getScoutSettings().model,
						this.deps.getAgentDir(),
						(model) => this.deps.isModelExhausted(model),
						resolveToolRepairSettings(this.deps.getSettingsManager().settings).textProtocol,
					),
				resolveProviderRequestAuth: async (model) => requestAuthOrThrow(this.deps.getModelRegistry(), model),
				getCwd: () => cwd,
				buildReadOnlyTools: (toolCwd) =>
					[
						createReadTool(toolCwd),
						createGrepTool(toolCwd, { artifactStore }),
						createFindTool(toolCwd, { artifactStore }),
					].map((tool: AgentTool) =>
						wrapToolWithCredentialExposureGuard(
							wrapToolWithCapabilityEnvelopeGate(tool, toolCwd, childEnvelope, scopeCwd),
							toolCwd,
							this._credentialExposureBoundary,
							exposureMode,
							true,
						),
					),
				streamFn: this.deps.getAgent().streamFn,
				signal,
				readCitedFile: (path) =>
					readScoutCitedFile(path, {
						cwd,
						scopeCwd,
						envelope: childEnvelope,
						maxBytes: SCOUT_CITED_FILE_MAX_BYTES,
					}),
				// Lets the scout register itself in the reload-gate quiesce registry (see
				// reload-blockers.ts) for its own agentDir — the same key `_assertReloadQuiescent` reads.
				getAgentDir: () => this.deps.getAgentDir(),
			});
			return await controller.run(query, maxTurns);
		} finally {
			runtimeLease.release();
		}
	}
	/** Whether a tool name is present in the live wrapped registry. */
	hasTool(name: string): boolean {
		return this._toolRegistry.has(name);
	}
	/** The live wrapped tool for a name, if registered (activation lookup). */
	getRegisteredTool(name: string): AgentTool | undefined {
		return this._toolRegistry.get(name);
	}
	/** A registered tool's normalized prompt snippet, if any. */
	getToolPromptSnippet(name: string): string | undefined {
		return this._toolPromptSnippets.get(name);
	}
	/** A registered tool's normalized prompt guidelines, if any. */
	getToolPromptGuidelines(name: string): string[] | undefined {
		return this._toolPromptGuidelines.get(name);
	}
	/** Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata. */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			promptGuidelines: definition.promptGuidelines,
			sourceInfo,
		}));
	}
	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}
	goalCompletionSources(): GoalCompletionSources {
		return sessionGoalCompletionSources(this.deps, () => this._taskDirectories.cwd);
	}
	/** Whether the current tool generation holds a goal tool, the only way a goal the session holds is followed and closed. */
	holdsGoalTools(): boolean {
		return [LEGACY_GOAL_TOOL_NAME, ...GOAL_LIFECYCLE_TOOL_NAMES].some((name) => this._toolDefinitions.has(name));
	}
	getPeerReviewController(): PeerReviewController | undefined {
		return !this._mutationAdmissionClosed &&
			!isWorkerSession() &&
			!this.deps.getBaseToolsOverride() &&
			this._createToolAccessPolicy().allows("peer")
			? this._peerReviewController
			: undefined;
	}
	peerFollowUp(openingEntryId: string) {
		// Losing tool access stops dispatch but does not erase reports the opening already owns.
		const controller = this._peerReviewController;
		const reviewIds = controller?.pendingForOpening(openingEntryId);
		if (!reviewIds?.length) return;
		const available = !!controller?.canDisposition && this.deps.getActiveToolNames().includes("peer");
		return { reviewIds, available };
	}
	private isSystemOneEnabled(): boolean {
		return this.deps.systemOne?.enabled ?? isSystemOneEnabled(this.deps.getSettingsManager());
	}
	getToolSourceInfo(name: string): SourceInfo | undefined {
		return this._toolDefinitions.get(name)?.sourceInfo;
	}
	get credentialManager(): CredentialManager {
		return this._credentialManager;
	}
	/** Release the session's mutation payload, task directory, tool-stream leases and command run (notices to `holdWarning`). */
	async dispose(holdWarning?: (message: string) => void): Promise<void> {
		this.assertCanAwaitDisposal();
		this.closeMutationAdmission();
		if (this.hasPendingMutation) await this.settleMutations();
		this._credentialManager.lock();
		await settleIndependentLifecycle(
			[
				() => this._fileMutationIntents.dispose(),
				() => this._taskDirectories.dispose(),
				() => removeWorkRun(this._toolStreamsWorkRun),
				() => this.commandEnvironment.dispose(holdWarning),
			],
			"Runtime resource disposal failed",
		);
	}
	/** Close only this builder's ingress; sibling sessions retain their shared directory admission. */
	closeMutationAdmission(): void {
		this._mutationAdmissionClosed = true;
	}
	assertCanAwaitDisposal(): void {
		this._activeMutation?.writer.assertCanAwaitSettlement();
	}
	get hasPendingMutation(): boolean {
		return this._activeMutation !== undefined;
	}
	/** Accepted mutations retain their writer through recovery and normal finally release. */
	async settleMutations(report?: (event: WaitStatusEvent) => void, clock?: TimerPort): Promise<void> {
		const mutation = this._activeMutation;
		if (!mutation) return;
		let finished = false;
		const outcome = await waitFor<true>({
			id: "runtime_generation.mutation_release",
			wake: [
				{
					id: "runtime_generation.mutation_settled",
					subscribe: (wake) => {
						let active = true;
						void mutation.completion.then(() => {
							finished = true;
							if (active) wake();
						});
						return () => {
							active = false;
						};
					},
					check: () => (finished ? { kind: "satisfied", value: true } : undefined),
				},
			],
			signal: undefined,
			steer: {
				mode: "exempt",
				reason: "physical runtime mutation must settle before its dependencies are destroyed",
			},
			bound: { kind: "watchdog", overdueMs: 5_000, holder: () => "accepted runtime mutation cleanup" },
			report,
			clock,
		});
		if (outcome.end.kind !== "satisfied")
			throw new RuntimeGenerationAdmissionError(`Runtime mutation settlement ended ${outcome.end.kind}.`);
	}
	private _assertMutationAdmissionOpen() {
		if (this._mutationAdmissionClosed)
			throw new RuntimeGenerationAdmissionError("Cannot replace runtime resources after session disposal began.");
		const admission = runtimeGenerationAdmission(this.deps.getAgentDir());
		admission.assertExternalMutationRequest();
		return admission;
	}
	private readonly _assertResourceMutation = () =>
		runtimeGenerationAdmission(this.deps.getAgentDir()).assertResourceMutation(this.deps.getExtensionRunner());
	private _computeLaneTools(
		allows: RuntimeToolAccessPolicy["allows"],
		baseDefs: Map<string, ToolDefinition>,
		laneNames: ReadonlySet<string>,
	) {
		const offered = (this.deps.getBackgroundLaneTools?.() ?? []).filter((d) => allows(d.name));
		const nextNames = new Set(offered.map((d) => d.name));
		for (const name of laneNames) if (!nextNames.has(name)) baseDefs.delete(name);
		for (const d of offered) baseDefs.set(d.name, d);
		return { baseDefs, laneNames: nextNames };
	}
	private _applyBackgroundLaneTools(toolAccess: RuntimeToolAccessPolicy): void {
		const next = this._computeLaneTools(toolAccess.allows, this._baseToolDefinitions, this._backgroundLaneToolNames);
		this._backgroundLaneToolNames = next.laneNames;
	}
	private _pruneToolSurface(
		prevDefs: Map<string, ToolDefinitionEntry>,
		denied: ReadonlySet<object>,
		assertCurrent = () => {},
	): void {
		const { _toolDefinitions: d, _toolRegistry: r, _toolPromptSnippets: s, _toolPromptGuidelines: g } = this;
		const a = this.deps.getAgent();
		const p = a.state.tools;
		const { tools, hasError, error, ...m } = pruneToolSurfaceAfterPolicyDrift(d, r, s, g, p, prevDefs, denied, (n) =>
			this._isToolAllowedAtRuntime(n),
		);
		Object.assign(this, m);
		a.state.tools = tools;
		const requested = this.deps.getRequestedActiveToolNames();
		const changed =
			tools.length !== p.length || m._toolPromptSnippets.size !== s.size || m._toolPromptGuidelines.size !== g.size;
		try {
			this.deps.setActiveToolsByName(
				tools.map((t) => t.name),
				assertCurrent,
			);
			this.deps.setRequestedActiveToolNames(requested);
		} catch (cause) {
			assertCurrent();
			a.state.tools = [];
			a.state.systemPrompt = "";
			this.deps.setBaseSystemPrompt("");
			this.deps.setRequestedActiveToolNames(requested);
			this.deps.onSafetyRemoval?.("policy-drift tool surface clear");
			throw cause;
		}
		if (changed) this.deps.onSafetyRemoval?.("policy-drift tool surface prune");
		if (hasError) throw error;
	}
	refreshToolRegistry(options?: {
		activeToolNames?: string[];
		includeAllExtensionTools?: boolean;
		assertCurrent?: () => void;
		assertCommitted?: () => void;
		reconcileIfChanged?: boolean;
	}): void {
		const assertCurrent = options?.assertCurrent ?? this._assertResourceMutation;
		assertCurrent();
		const profileFilter = this.deps.profileFilter();
		const currentFilter = this.deps.getToolProfileFilter();
		const derivedFilter = profileFilter.deriveToolProfileFilter();
		const filterChanged = !profileFilter.areToolProfileFiltersEqual(currentFilter, derivedFilter);
		const runner = this.deps.getExtensionRunner();
		const agent = this.deps.getAgent();
		const prev = {
			baseDefs: this._baseToolDefinitions,
			laneNames: this._backgroundLaneToolNames,
			defs: this._toolDefinitions,
			snippets: this._toolPromptSnippets,
			guidelines: this._toolPromptGuidelines,
			registry: this._toolRegistry,
			unbound: this._unboundGrantOmissions,
			warnings: this.deps.getUnboundToolGrantWarnings(),
			cap: this._capabilityOmissions,
			access: new Map(this._accessOmissions),
			tools: agent.state.tools,
			sysPrompt: agent.state.systemPrompt,
			baseSysPrompt: this.deps.getBaseSystemPrompt(),
			requested: this.deps.getRequestedActiveToolNames(),
		};
		let preDeniedOwners = new Set<object>();
		let preFailed = false;
		try {
			const inspected = runner.inspectDeniedExtensionOwners();
			preDeniedOwners = inspected.denied;
			preFailed = inspected.hasError;
			if (preFailed) throw inspected.error;
			const hasDeniedTool = [...this._toolDefinitions.values()].some((e) => e.owner && preDeniedOwners.has(e.owner));
			if (options?.reconcileIfChanged && !filterChanged && !hasDeniedTool && !this._policyRebuildPending) return;
			this._policyRebuildPending = false;
			if (filterChanged) {
				this.deps.setToolProfileFilter(derivedFilter);
				this._toolSurfaceNeedsRebuild = true;
			}
			const previousRegistryNames = new Set(prev.registry.keys());
			const previousActiveToolNames = mapToolNamesForPlatform(this.requestedTools);
			const toolAccess = this._createToolAccessPolicy();
			const { allowedToolNames, toolProfileFilters, allows: isAllowedTool } = toolAccess;
			const lanes = this.deps.getBaseToolsOverride()
				? { baseDefs: prev.baseDefs, laneNames: prev.laneNames }
				: this._computeLaneTools(isAllowedTool, new Map(prev.baseDefs), prev.laneNames);
			const nextBaseToolDefinitions = lanes.baseDefs;
			const nextBackgroundLaneToolNames = lanes.laneNames;
			const baseToolSource = this.deps.getBaseToolsOverride() ? "sdk" : "builtin";
			const src = (d: ToolDefinition, prefix: string, source: string): ToolDefinitionEntry => ({
				definition: d,
				sourceInfo: createSyntheticSourceInfo(`<${prefix}:${d.name}>`, { source }),
			});
			const memoryTools = this.deps.memory
				.getMemoryManager()
				.getToolDefinitions()
				.filter((d) => isAllowedTool(d.name))
				.map((d) => src(d, "memory", "sdk"));
			const customEntries = this.deps.getCustomTools().map((d) => src(d, "sdk", "sdk"));
			const baseSource = (d: ToolDefinition) => src(d, baseToolSource, baseToolSource);
			const allCustomTools = [...runner.getAllRegisteredTools(), ...customEntries, ...memoryTools].filter((t) =>
				isAllowedTool(t.definition.name),
			);
			const definitionRegistry = new Map<string, ToolDefinitionEntry>(
				Array.from(nextBaseToolDefinitions.values())
					.filter((d) => isAllowedTool(d.name))
					.map((d) => [d.name, baseSource(d)]),
			);
			for (const tool of allCustomTools)
				definitionRegistry.set(tool.definition.name, {
					definition: tool.definition,
					sourceInfo: tool.sourceInfo,
					owner: tool.owner,
				});
			const snippets = new Map<string, string>();
			const guidelines = new Map<string, string[]>();
			for (const { definition } of definitionRegistry.values()) {
				const snippet = this.deps.normalizePromptSnippet(definition.promptSnippet);
				if (snippet) snippets.set(definition.name, snippet);
				const lines = this.deps.normalizePromptGuidelines(definition.promptGuidelines);
				if (lines.length) guidelines.set(definition.name, lines);
			}
			const getExecCtx = () => this._taskDirectories.executionContext;
			const wrappedMemoryTools = wrapRegisteredTools(memoryTools, runner, getExecCtx);
			const wrappedExtensionTools = wrapRegisteredTools(
				allCustomTools.filter((t) => !memoryTools.includes(t)),
				runner,
				getExecCtx,
			);
			const wrappedBuiltInTools = wrapRegisteredTools(
				Array.from(nextBaseToolDefinitions.values())
					.filter((d) => isAllowedTool(d.name))
					.map(baseSource),
				runner,
				getExecCtx,
			);
			const toolRegistry = new Map<string, AgentTool>();
			const harnessTools = new Set<AgentTool>(
				this.deps.getBaseToolsOverride() ? [] : [...wrappedBuiltInTools, ...wrappedMemoryTools],
			);
			for (const tool of [...wrappedBuiltInTools, ...wrappedMemoryTools, ...wrappedExtensionTools]) {
				let bound = tool;
				if (tool.name === "task_steps") bound = { ...tool, executionMode: "sequential" };
				else if (!this.deps.getBaseToolsOverride()) {
					const policy = getToolCapabilityPolicy(tool.name);
					if (
						!policy ||
						policy.enforcements.some((k) => k === "path-scope" || k === "process-launcher") ||
						[SYSTEM_ONE_TOOL_NAME, "peer"].includes(tool.name)
					)
						bound = this._taskDirectories.bindTool(tool);
				}
				let scoped = wrapToolWithCredentialExposureGuard(
					bound,
					this.deps.getCwd(),
					this._credentialExposureBoundary,
					this.commandEnvironment.credentialExposure,
					harnessTools.has(tool),
				);
				for (const { envelope, guidance } of this._pathEnvelopes.scopes)
					scoped = wrapToolWithEnvelopeScope(scoped, envelope, this.deps.getCwd(), guidance);
				scoped = wrapToolWithSessionConfinement(scoped, this.sessionConfinement, this.deps.getCwd());
				toolRegistry.set(
					scoped.name,
					wrapToolWithVerification(
						scoped,
						() => this.deps.getSystemOneController?.()?.verification,
						() => this._taskDirectories.cwd,
						{ nativeTool: harnessTools.has(tool) },
					),
				);
			}
			const requestedBase = options?.activeToolNames
				? mapToolNamesForPlatform(options.activeToolNames)
				: [...previousActiveToolNames];
			const nextActiveToolNames = requestedBase.filter((name) => isAllowedTool(name));
			if (this.deps.getSettingsManager().getEdgeSettings().mode === "yolo")
				for (const name of ["bash", "write", "edit", "delegate"])
					if (toolRegistry.has(name) && isAllowedTool(name) && !nextActiveToolNames.includes(name))
						nextActiveToolNames.push(name);
			const persistentAutoActivated: string[] = [];
			if (!allowedToolNames && options?.includeAllExtensionTools)
				for (const tool of wrappedExtensionTools) persistentAutoActivated.push(tool.name);
			else if (allowedToolNames || !options?.activeToolNames)
				for (const name of toolRegistry.keys())
					if (allowedToolNames ? allowedToolNames.has(name) : !previousRegistryNames.has(name))
						persistentAutoActivated.push(name);
			for (const name of persistentAutoActivated) nextActiveToolNames.push(name);
			const explicitAllowPatterns = [
				...new Set(toolProfileFilters.flatMap((f) => f.allow).filter((p) => p !== "*")),
			];
			let nextUnboundOmissions: ToolDecision[] = [];
			let nextUnboundWarnings: string[] = [];
			if (explicitAllowPatterns.length > 0) {
				const boundPatterns = new Set<string>();
				const historyCompanions = this.deps.standing.ownsHistory && !this.deps.getOrchestrationProfile?.();
				const hit = (name: string, mem: boolean, pats: string[]) =>
					matchesResourceProfilePattern(name, pats) || (mem && matchesResourceProfilePattern("memory", pats));
				for (const toolName of toolRegistry.keys()) {
					if (!isAllowedTool(toolName)) continue;
					const mem = historyCompanions && (toolName === "zoom" || toolName === "date");
					for (const p of explicitAllowPatterns) if (hit(toolName, mem, [p])) boundPatterns.add(p);
					if (hit(toolName, mem, explicitAllowPatterns)) nextActiveToolNames.push(toolName);
				}
				const unbound = explicitAllowPatterns.filter((p) => !boundPatterns.has(p));
				nextUnboundOmissions = unbound.map((tool) => ({
					tool,
					code: "extension-not-loaded",
					owner: "tool profile filter",
					detail: "the grant binds to no registered tool",
				}));
				nextUnboundWarnings = unbound.map(
					(p) =>
						`profile tool grant "${p}" binds to no registered tool (typo, or the owning extension is not granted/loaded)`,
				);
			}
			this._baseToolDefinitions = nextBaseToolDefinitions;
			this._backgroundLaneToolNames = nextBackgroundLaneToolNames;
			this._toolDefinitions = definitionRegistry;
			this._toolPromptSnippets = snippets;
			this._toolPromptGuidelines = guidelines;
			this._toolRegistry = toolRegistry;
			this._unboundGrantOmissions = nextUnboundOmissions;
			this.deps.setUnboundToolGrantWarnings(nextUnboundWarnings);
			this.deps.setActiveToolsByName([...new Set(nextActiveToolNames)], assertCurrent);
			this.deps.setRequestedActiveToolNames([...new Set([...requestedBase, ...persistentAutoActivated])]);
			options?.assertCommitted?.();
			const postFilter = profileFilter.deriveToolProfileFilter();
			const postInspection = runner.inspectDeniedExtensionOwners();
			if (postInspection.hasError) {
				for (const owner of postInspection.denied) preDeniedOwners.add(owner);
				throw postInspection.error;
			}
			const drifted =
				!profileFilter.areToolProfileFiltersEqual(derivedFilter, postFilter) ||
				[...postInspection.denied].some((owner) => !preDeniedOwners.has(owner));
			if (drifted) {
				if (options?.reconcileIfChanged)
					throw new Error("Tool policy changed during corrective refresh; unstable runtime generation.");
				this.refreshToolRegistry({ assertCurrent, reconcileIfChanged: true });
			}
		} catch (error) {
			this._baseToolDefinitions = prev.baseDefs;
			this._backgroundLaneToolNames = prev.laneNames;
			this._toolDefinitions = prev.defs;
			this._toolPromptSnippets = prev.snippets;
			this._toolPromptGuidelines = prev.guidelines;
			this._toolRegistry = prev.registry;
			this._unboundGrantOmissions = prev.unbound;
			this._capabilityOmissions = prev.cap;
			this._accessOmissions.clear();
			for (const [k, v] of prev.access) this._accessOmissions.set(k, v);
			agent.state.tools = prev.tools;
			agent.state.systemPrompt = prev.sysPrompt;
			this.deps.setBaseSystemPrompt(prev.baseSysPrompt);
			this.deps.setRequestedActiveToolNames(prev.requested);
			this.deps.setUnboundToolGrantWarnings([...prev.warnings]);
			const postFilter = profileFilter.deriveToolProfileFilter();
			const { denied: deniedOwners, hasError: ownerHasError } = preFailed
				? { denied: preDeniedOwners, hasError: true }
				: runner.inspectDeniedExtensionOwners();
			for (const owner of preDeniedOwners) deniedOwners.add(owner);
			const postChanged = !profileFilter.areToolProfileFiltersEqual(currentFilter, postFilter);
			if (postChanged || deniedOwners.size > 0 || ownerHasError || this._toolSurfaceNeedsRebuild) {
				if (postChanged || !profileFilter.areToolProfileFiltersEqual(derivedFilter, postFilter))
					this.deps.setToolProfileFilter(postFilter);
				this._toolSurfaceNeedsRebuild = true;
				this._policyRebuildPending = postChanged && !options?.reconcileIfChanged;
				this._pruneToolSurface(prev.defs, deniedOwners, assertCurrent);
				if (!profileFilter.areToolProfileFiltersEqual(postFilter, profileFilter.deriveToolProfileFilter()))
					throw new Error("Tool policy changed during corrective refresh; unstable runtime generation.");
			} else if (filterChanged) this.deps.setToolProfileFilter(currentFilter);
			throw error;
		}
	}
	private _createReloadRuntimeSnapshot(): ReloadRuntimeSnapshot {
		const agent = this.deps.getAgent();
		const toolProfileFilter = this.deps.getToolProfileFilter();
		const requestedActiveToolNames = this.deps.getRequestedActiveToolNames();
		const { extensions, runtime } = this.deps.getResourceLoader().getExtensions();
		return {
			extensionRunner: this.deps.getExtensionRunner(),
			settings: this.deps.getSettingsManager().createReloadSnapshot(),
			modelRegistry: this.deps.getModelRegistry().createReloadSnapshot(),
			model: agent.state.model,
			thinkingLevel: agent.state.thinkingLevel,
			sessionLeafId: this.deps.getSessionManager().getLeafId(),
			toolProfileFilter: toolProfileFilter
				? { allow: [...toolProfileFilter.allow], block: [...toolProfileFilter.block] }
				: undefined,
			requestedActiveToolNames: requestedActiveToolNames ? [...requestedActiveToolNames] : undefined,
			memory: this.deps.memory.createReloadSnapshot(),
			runtimeMemory: snapshotRuntimeMemoryOwnership(runtime, extensions),
			profileFilter: this.deps.profileFilter().createReloadSnapshot(),
			unboundToolGrantWarnings: [...this.deps.getUnboundToolGrantWarnings()],
			baseToolDefinitions: this._baseToolDefinitions,
			backgroundLaneToolNames: this._backgroundLaneToolNames,
			toolRegistry: this._toolRegistry,
			toolDefinitions: this._toolDefinitions,
			toolPromptSnippets: this._toolPromptSnippets,
			toolPromptGuidelines: this._toolPromptGuidelines,
			agentTools: agent.state.tools,
			agentSystemPrompt: agent.state.systemPrompt,
			baseSystemPrompt: this.deps.getBaseSystemPrompt(),
		};
	}
	private _restoreReloadRuntimeSnapshot(
		snapshot: ReloadRuntimeSnapshot,
		options?: { skipProviders?: boolean; skipSettings?: boolean; assertCurrent?: () => void },
	): void {
		if (!options?.skipSettings)
			this.deps.getSettingsManager().restoreReloadSnapshot(snapshot.settings, { preserveRuntimeProfiles: true });
		if (!options?.skipProviders) this.deps.getModelRegistry().restoreReloadSnapshot(snapshot.modelRegistry);
		this.deps.profileFilter().restoreReloadSnapshot(snapshot.profileFilter);
		const restoredFilter = snapshot.toolProfileFilter
			? { allow: [...snapshot.toolProfileFilter.allow], block: [...snapshot.toolProfileFilter.block] }
			: undefined;
		this.deps.setToolProfileFilter(restoredFilter);
		this.deps.setRequestedActiveToolNames(
			snapshot.requestedActiveToolNames ? [...snapshot.requestedActiveToolNames] : undefined,
		);
		this.deps.memory.restoreReloadSnapshot(snapshot.memory);
		restoreRuntimeMemoryOwnership(snapshot.runtimeMemory);
		this.deps.setUnboundToolGrantWarnings([...snapshot.unboundToolGrantWarnings]);
		// setExtensionRunner restores both _extensionRunner and _extensionRunnerRef.current together
		// (the same field-then-ref pair the host wrote at every assignment site); nothing reads the
		// ref between the two writes, so folding them is unobservable.
		this.deps.setExtensionRunner(snapshot.extensionRunner);
		this._baseToolDefinitions = snapshot.baseToolDefinitions;
		this._backgroundLaneToolNames = snapshot.backgroundLaneToolNames;
		this._toolRegistry = snapshot.toolRegistry;
		this._toolDefinitions = snapshot.toolDefinitions;
		this._toolPromptSnippets = snapshot.toolPromptSnippets;
		this._toolPromptGuidelines = snapshot.toolPromptGuidelines;
		const agent = this.deps.getAgent();
		agent.state.model = snapshot.model;
		agent.state.thinkingLevel = snapshot.thinkingLevel;
		agent.state.tools = snapshot.agentTools;
		agent.state.systemPrompt = snapshot.agentSystemPrompt;
		this.deps.setBaseSystemPrompt(snapshot.baseSystemPrompt);
		this.deps.getSessionManager().branch(snapshot.sessionLeafId);
		this.deps.extensionBinding().applyExtensionBindings(snapshot.extensionRunner);
		const profileFilter = this.deps.profileFilter();
		const derivedFilter = profileFilter.deriveToolProfileFilter();
		const filterChanged = !profileFilter.areToolProfileFiltersEqual(restoredFilter, derivedFilter);
		const ownerCheck = snapshot.extensionRunner.inspectDeniedExtensionOwners();
		if (filterChanged || ownerCheck.denied.size > 0 || ownerCheck.hasError || this._toolSurfaceNeedsRebuild) {
			if (filterChanged) this.deps.setToolProfileFilter(derivedFilter);
			this._toolSurfaceNeedsRebuild = true;
			this._pruneToolSurface(snapshot.toolDefinitions, ownerCheck.denied, options?.assertCurrent);
			if (ownerCheck.hasError) throw ownerCheck.error;
			this.refreshToolRegistry({
				activeToolNames: snapshot.requestedActiveToolNames,
				assertCurrent: options?.assertCurrent ?? (() => {}),
			});
		}
	}
	private _doctorReloadRuntime(): void {
		assertNoExtensionReloadErrors(this.deps.getResourceLoader().getExtensions().errors, "doctor");
		const missingActiveTools = this.deps.getActiveToolNames().filter((name) => !this._toolRegistry.has(name));
		if (missingActiveTools.length > 0)
			throw new Error(
				`Extension reload failed doctor: active tool(s) missing after reload: ${missingActiveTools.join(", ")}`,
			);
		for (const tool of this.deps.getAgent().state.tools)
			if (!this._toolDefinitions.has(tool.name))
				throw new Error(`Extension reload failed doctor: tool ${tool.name} missing from definition registry`);
		this.deps.createAgentContextSnapshot();
		this.deps.getContextUsage();
	}
	private getActiveToolsForCodeMode(): readonly AgentTool[] {
		return this.deps.getAgent().state.tools;
	}
	/** Bind native factories before decorators, so reload snapshots and guards own the same executor. */
	private bindNativeDefinition(create: (cwd: string, shellKey?: string) => ToolDef): ToolDef {
		const definition = create(this.deps.getCwd());
		const tool = this._taskDirectories.bindTool(wrapToolDefinition(definition), (context, shellKey) =>
			wrapToolDefinition(create(context.cwd, shellKey), () => this.deps.getExtensionRunner().createContext(context)),
		);
		return { ...definition, bindInvocation: tool.bindInvocation };
	}
	buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
		onError?: ExtensionErrorListener;
		mutationLease?: RuntimeMutationLease;
	}): (() => void) | undefined {
		if (options.mutationLease) options.mutationLease.assertCurrent();
		else this._assertResourceMutation();
		const verificationHost = createSessionVerificationHost(
			() => this.deps.getSessionManager(),
			() => this._taskDirectories.cwd,
		);
		const systemOne = this.deps.getSystemOneController?.();
		systemOne?.setVerificationHost(
			verificationHost,
			createVerificationCalibrationLoop(() => this.deps.getDecisionLedger?.()?.verificationCalibration),
		);
		systemOne?.setStageExecutionScopeSource(
			createSessionStageExecutionScope(
				verificationHost,
				() => this.deps.getGoalStateSnapshot(),
				() => this._mutationAdmissionClosed,
			),
		);
		const settingsManager = this.deps.getSettingsManager();
		const autoResizeImages = settingsManager.getImageAutoResize();
		const shell = readShellSettings(settingsManager);
		const fileEncodings = settingsManager.getFileEncodings();
		const baseToolsOverride = this.deps.getBaseToolsOverride();
		// A new generation decides its own omissions; names an earlier generation decided do not linger.
		this._accessOmissions.clear();
		this._toolSurfaceNeedsRebuild = false;
		this._policyRebuildPending = false;
		const toolAccess = this._createToolAccessPolicy();
		// Artifact-producing tools must not emit a "Full output: artifact tool-output:<id>" handle nothing can resolve: when
		// artifact_retrieve is excluded, blocked or outside an allowlist, grep/find/run_toolkit_script get no artifact store
		// and fall back to their bounded preview, with no payload or meta file written and no retrieval promised.
		const toolArtifactStore =
			!baseToolsOverride && toolAccess.allows("artifact_retrieve") ? this.deps.getToolArtifactStore() : undefined;
		const resourceLoader = this.deps.getResourceLoader();
		const toolOutputSettings = this.deps.getSettingsManager().getToolOutputSettings();
		const outputReduction: OutputReductionToolOptions = {
			enabled: toolOutputSettings.reduction !== "off",
			level:
				toolOutputSettings.level === "auto"
					? () => this.deps.getCapabilityTierPolicy().outputReduction
					: toolOutputSettings.level,
			rulesFiles: toolOutputSettings.rulesFile ? [toolOutputSettings.rulesFile] : [],
			agentDir: this.deps.getAgentDir(),
		};
		const shellOperations = this.deps.getShellOperations();
		const bash = {
			...shell,
			outputReduction,
			platform: process.platform,
			...(shellOperations ? { operations: shellOperations } : {}),
		};
		const codeMode = settingsManager.getCodeModeSettings();
		const toolOptions: ToolDefinitionOptions = {
			codemode: codeModeOptions(
				codeMode,
				() => this.getActiveToolsForCodeMode(),
				this.deps.admitNestedToolCall,
				() => this.deps.getCwd(),
			),
			read: { autoResizeImages, fileEncodings },
			bash: {
				...bash,
				sessionKey: this.deps.mutationIdentity.mutationAnnouncer,
				...this.deps.mutationIdentity,
				getShellSessionContext: this.commandEnvironment.sessionContext,
				spawnHook: this.commandEnvironment.spawnHook,
			},
			python: { outputReduction, ...this.commandEnvironment.python, ...this.deps.mutationIdentity },
			write: { intentController: this._fileMutationIntents },
			edit: {
				intentController: this._fileMutationIntents,
				fileEncodings,
				initiativeEdits: this.deps.initiativeEdits,
			},
			grep: { artifactStore: toolArtifactStore },
			find: { artifactStore: toolArtifactStore },
			artifact_retrieve: {
				artifactStore: toolArtifactStore,
				getContextStoreDir: () => this.deps.getContextGcStoreDir?.(),
			},
			decision_ledger_read: {
				getLedger: () => this.deps.getDecisionLedger?.(),
				getSessionId: () => this.deps.getSessionManager().getSessionId(),
				getCwd: () => this.deps.getCwd(),
			},
			webfetch: { artifactStore: toolArtifactStore },
			web_search: { artifactStore: toolArtifactStore },
			skill_audit: { getSkills: () => resourceLoader.getSkills().skills },
			skillify: { getSkills: () => resourceLoader.getSkills().skills, agentDir: this.deps.getAgentDir() },
			extensionify: {
				agentDir: this.deps.getAgentDir(),
				loadExtension: async ({ extensionPath: p, cwd }) => {
					const denied = extensionDenial(resourceLoader, resolveExactOrNormalizedPath(p, cwd), "temporary");
					if (denied !== undefined) return { extension: null, error: denied };
					return resourceLoader.loadIsolatedExtension
						? resourceLoader.loadIsolatedExtension(p, cwd)
						: { extension: null, error: "Isolated extension loading is unavailable in this runtime" };
				},
			},
		};
		this._sharedLaneToolOptions = {
			codeMode,
			getVerification: () => this.deps.getSystemOneController?.()?.verification,
			bash,
			python: { outputReduction, omitEnvironmentVariables: ["BW_SESSION"] },
			read: { autoResizeImages, fileEncodings },
			edit: { fileEncodings },
			...(toolArtifactStore ? { artifactStore: toolArtifactStore } : {}),
		};
		this._baseToolDefinitions = baseToolsOverride
			? new Map(
					Object.entries(baseToolsOverride)
						.filter(([name]) => toolAccess.allows(name))
						.map(([name, tool]) => [name, createToolDefinitionFromAgentTool(tool)]),
				)
			: new Map(
					[...allToolNames]
						.filter((name) => codeMode.enabled || !isCodeModeTool(name))
						.filter((name) => toolAccess.allows(name))
						.map((name) => [
							name,
							this.bindNativeDefinition((cwd, shellKey) =>
								createToolDefinitionWithRuntime(name, cwd, {
									...toolOptions,
									bash: { ...toolOptions.bash, ...(shellKey ? { sessionKey: shellKey, forceCwd: true } : {}) },
								}),
							),
						]),
				);
		const toolTaskDependencies = this.deps.getToolTaskDependencies?.();
		if (toolTaskDependencies && toolAccess.allows("tool_task")) {
			this._baseToolDefinitions.set("tool_task", createToolTaskToolDefinition(toolTaskDependencies));
		}
		if (!baseToolsOverride) {
			const getScripts = () =>
				this._taskAutomationAdapter.getCombinedScripts(this.deps.getSettingsManager().getToolkitScripts());
			const source = this.deps.systemOne?.source;
			const systemOneEvidenceStore =
				this.isSystemOneEnabled() && this.deps.getSystemOneController?.() && toolAccess.allows(SYSTEM_ONE_TOOL_NAME)
					? TypeSafeEvidenceStore.forSession(
							this.deps.getOrchestrationHome(),
							this.deps.getSessionManager(),
							this.deps.getAgentDir(),
							this.deps.getTurnIndex,
						)
					: undefined;
			if (this.deps.getScopedModelCandidates && toolAccess.allows("peer")) {
				this._peerReviewController ??= new PeerReviewController({
					getLead: () => {
						const state = this.deps.getAgent().state;
						return state.model ? { model: state.model, thinkingLevel: state.thinkingLevel } : undefined;
					},
					getModels: (selectedRef) =>
						this.deps.getScopedModelCandidates?.(selectedRef, {
							includeAllAuthenticatedWhenNoFavorites: true,
							bypassScopedModelsForSelectedAdvisor: true,
						}) ?? [],
					getAdvisorSettings: () => ({
						...this.deps.getSettingsManager().getAdvisorSettings(),
						revision: this.deps.getSettingsManager().getAdvisorSettingsRevision(),
					}),
					subscribeAdvisorSettings: (listener) => this.deps.getSettingsManager().subscribeChanges(listener),
					hasAuth: (model) => this.deps.getModelRegistry().hasConfiguredAuth(model),
					isExhausted: (model) => this.deps.isModelExhausted(model),
					getJudge: () => (this.isSystemOneEnabled() ? this.deps.getSystemOneController?.() : undefined),
					runCompletion: (options) => this.deps.runIsolatedCompletion(options),
					runtime: createPeerReviewRuntime({
						getSessionManager: () => this.deps.getSessionManager(),
						getGoal: () => this.deps.getGoalStateSnapshot(),
						getCwd: () => this._taskDirectories.cwd,
						isCurrent: () =>
							this._peerReviewController !== undefined &&
							this.getPeerReviewController() === this._peerReviewController,
						isSystemOneEnabled: () => this.isSystemOneEnabled(),
						getVerification: () => this.deps.getSystemOneController?.()?.verification,
						getOrdinaryOpeningEntryId: this.deps.getOrdinaryOpeningEntryId,
						credentialBoundary: this._credentialExposureBoundary,
					}),
				});
				this._baseToolDefinitions.set("peer", createPeerReviewToolDefinition(this._peerReviewController));
			}
			if (systemOneEvidenceStore) {
				const reviewer = sessionSystemOneReviewer({
					settings: this.deps.getSettingsManager(),
					credentials: this.deps.getModelRegistry().authStorage,
					source,
					credentialBoundary: this._credentialExposureBoundary,
					// Resolved per review: the session's usage delivery is bound after this builder is built.
					usage: {
						captureOrigin: () => captureSessionAccountingOrigin(this.deps.getSessionManager()),
						begin: (_route, origin) => this.deps.getSemanticUsage().begin("system_one_tool", origin),
					},
				});
				this._baseToolDefinitions.set(
					SYSTEM_ONE_TOOL_NAME,
					createSystemOneToolDefinition(
						reviewer,
						systemOneEvidenceStore,
						undefined,
						new TypeSafeEvidenceMaterializer({
							getCwd: () => this._taskDirectories.cwd,
							getAdditionalScopes: () =>
								filterAdditionalVerificationScopes(systemOne?.verification, this.deps.getSessionManager()),
							...(toolArtifactStore ? { artifactStore: toolArtifactStore } : {}),
							credentialBoundary: this._credentialExposureBoundary,
						}),
						this.deps.getSemanticUncertainties?.(),
						new FileLocator({
							getCwd: () => this._taskDirectories.cwd,
							getAdapter: () => this.deps.getSystemOneController?.()?.adapter,
							getObserver: () => this.deps.getSystemOneController?.()?.getEvaluationObserver(),
							redact: (text) => {
								const controller = this.deps.getSystemOneController?.();
								return controller ? controller.projector.redactText(text) : redactSecrets(text);
							},
							credentialBoundary: this._credentialExposureBoundary,
						}),
						// The root reviewer records each paid response through the session's usage delivery.
						true,
					),
				);
			}
			if (toolAccess.allows("task_directory")) {
				const definition = createTaskDirectoryToolDefinition(this._taskDirectories, () =>
					this.deps.getTaskStepsStateSnapshot(),
				);
				this._baseToolDefinitions.set(definition.name, definition);
			}
			if (toolAccess.allows("image_generate")) {
				const definition = this.bindNativeDefinition((cwd) =>
					createImageGenerateToolDefinition(cwd, {
						getModel: () => this.deps.getAgent().state.model,
						getOAuthToken: () => this.deps.getModelRegistry().authStorage.getOAuthApiKey("openai-codex"),
						getCredentialHeaders: (token) =>
							this.deps.getModelRegistry().authStorage.getOAuthRequestHeaders("openai-codex", token),
						getImageStore: () => this.deps.getSessionImageStore(),
						getMessages: () => this.deps.getAgent().state.messages,
					}),
				);
				this._baseToolDefinitions.set(definition.name, definition);
			}
			if (toolAccess.allows("runtime_update")) {
				const definition = this.deps.getRuntimeUpdateTool?.();
				if (definition) this._baseToolDefinitions.set(definition.name, definition);
			}
			if (toolAccess.allows(SELF_COMPACT_TOOL_NAME)) {
				const definition = this.deps.getSelfCompactTool?.();
				if (definition) this._baseToolDefinitions.set(definition.name, definition);
			}
			if (toolAccess.allows(PROACTIVITY_TOOL_NAME)) {
				const definition = this.deps.getProactivityTool?.();
				if (definition) this._baseToolDefinitions.set(definition.name, definition);
			}
			this._applyBackgroundLaneTools(toolAccess);
			if (toolAccess.allows("skill")) {
				const skillOptions = { getSettingsManager: () => this.deps.getSettingsManager() };
				// Skill sources are the owner's: only a session that curates them carries `repair` in its schema.
				const definition = this.deps.standing.curatesOwnerSkills
					? createSkillVaultToolDefinition(this.deps.skillVault, skillOptions)
					: createWorkerSkillVaultToolDefinition(this.deps.skillVault, skillOptions);
				this._baseToolDefinitions.set(definition.name, definition);
			}
			if (toolAccess.allows("run_process")) {
				const orchestrationProfile = this.deps.getOrchestrationProfile?.();
				if (orchestrationProfile?.executionPolicy) {
					const policy = orchestrationProfile.executionPolicy;
					this._baseToolDefinitions.set(
						"run_process",
						this.bindNativeDefinition((cwd) =>
							createRunProcessToolDefinition(cwd, {
								policy,
								maxWallClockMs: orchestrationProfile.budget.maxWallClockMs ?? 0,
								...this.commandEnvironment.runProcess,
							}),
						),
					);
				}
			}
			if (toolAccess.allows("context_audit")) {
				for (const definition of createCoreDiagnosticsToolDefinitions(
					() => this.deps.getActiveToolNames(),
					() => this.getAllTools(),
					(messages) => this.deps.getContextGcReport(messages),
					() => this.deps.memory.getMemoryAuditDiagnostics(),
					() => this.deps.getSelfCompactionView?.(),
					() => this.deps.getContinuousChatAudit?.(),
				)) {
					this._baseToolDefinitions.set(definition.name, definition);
				}
			}
			// Declared above the goal tools so one settings/deps factory backs both the goal's lane-first dispatch
			// (`createLaneWorktree`, below) and the `worktree_sync` tool registered later in this method.
			const worktreeSyncSettings =
				toolAccess.allows(LEGACY_GOAL_TOOL_NAME) || toolAccess.allows("worktree_sync")
					? settingsManager.getWorktreeSyncSettings()
					: undefined;
			const worktreeSyncEngineDeps = () => this.deps.getWorktreeSyncEngineDeps(this._taskDirectories.cwd);
			if (toolAccess.allows(LEGACY_GOAL_TOOL_NAME) || GOAL_LIFECYCLE_TOOL_NAMES.some(toolAccess.allows)) {
				const goalClock = this.deps.goalClock;
				const goalToolDefinition = createGoalToolDefinition({
					getGoalState: () => this.deps.getGoalStateSnapshot(),
					getAutoContinueNote: () => this.deps.getGoalAutoContinueNote?.(),
					...(goalClock ? { now: () => new Date(goalClock.now()).toISOString() } : {}),
					...(systemOneEvidenceStore && {
						retainCompletionEvidence: (toolCallId, decision) =>
							systemOneEvidenceStore.save(toolCallId, { completionDecision: decision }),
					}),
					...this.goalCompletionSources(),
					executionSignal: this.deps.goalExecutionSignal,
					getSystemOneController: () => this.deps.getSystemOneController?.(),
					requirementCoverageEngine: () => this.deps.getSemanticDecisionEngine?.(),
					isCheckCoverageEstablished: (requirement) =>
						ownerSpecifiedRequirementCheck(
							this.deps.getSessionManager(),
							this.deps.getGoalStateSnapshot(),
							requirement,
						),
					getCompletionRuleRefusal: (toolCallId) => this.deps.getCompletionRuleRefusal?.(toolCallId),
					admitRequirementCheck: (check) => sessionRequirementCheckViolation(check, this, this.taskCwd),
					buildCompletionProofSheet: (input) => {
						const sessionManager = this.deps.getSessionManager();
						return buildGoalProofSheet({
							...input,
							sessionManager,
							cwd: this._taskDirectories.cwd,
							agentDir: this.deps.getAgentDir(),
							// The sheet being built is the newest result waiting for the owner, so it counts too.
							reviewWaiting: proofSheetsAwaitingReview(sessionManager.getBranch()).length + 1,
						});
					},
					runRequirementCheck: (check, signal) => runSessionRequirementCheck(check, this, this.taskCwd, signal),
					grantEdge: this.deps.grantEdgeFromInstructions
						? (grant) => this.deps.grantEdgeFromInstructions?.(grant)
						: undefined,
					resolveToolkitScriptScope: (script: string, args: readonly string[]) =>
						resolveToolkitScriptScope(script, args, getScripts(), this._taskDirectories.cwd),
					admitWork: this.deps.getGoalWorkSource
						? (proposal, signal) =>
								admitGoalWork(
									proposal,
									() => this.deps.getGoalWorkSource?.(),
									this.deps.getSemanticDecisionEngine?.(),
									signal,
								)
						: undefined,
					authorizeStart: (input) => this.deps.authorizeGoalStartFromTool?.(input) ?? { tokenBudget: null },
					prepareCompletionPresentation: this.deps.prepareCompletionPresentation,
					saveGoalState: (...args) => this.deps.saveGoalStateSnapshot(...args),
					resolveToolEvidence: this._goalEvidence.resolve,
					resolveUserEvidence: (summary, uri) =>
						resolveSessionUserEvidence(this.deps.getSessionManager(), summary, uri),
					// Live lane/claim accessors shared with delegate action=status.
					getWorkerClaimSnapshots: () => this.deps.getWorkerClaimSnapshots(),
					getTaskRuntimeSnapshot: () => this.deps.getTaskRuntimeSnapshot?.(),
					// dispatch_worker's tool-layer side effect for the default (in_process) route: starts a
					// real in-process worker lane through the SAME starter the delegate tool uses (below),
					// adapted from its `{started:true;record}|{started:false;skipReason}` shape onto this
					// tool's narrower `{laneId}|{skipReason}` shape.
					startWorkerDelegation: async (args, signal) => {
						const outcome = await this.deps.startWorkerDelegation(
							{
								...createGoalWorkerDelegationRequest(args),
								executionContext: this._taskDirectories.executionContext,
							},
							signal,
						);
						return outcome.started ? { laneId: outcome.record.laneId } : { skipReason: outcome.skipReason };
					},
					// Goal dispatch uses the same admitted pi_collaboration fire_task path as a model call.
					dispatchCollaborationWorker: (args, signal) =>
						dispatchCollaborationWorker(
							{
								getToolDefinition: (name) => this.getToolDefinition(name),
								createExtensionContext: () => {
									const runner = this.deps.getExtensionRunner();
									const tool = this._toolDefinitions.get("pi_collaboration");
									if (tool) return runner.createToolContext(tool, this._taskDirectories.executionContext);
									return runner.createContext();
								},
								resolveManagedLaneId: (id) => this.deps.resolveManagedLaneId(id),
								getGoalId: () => this.deps.getGoalStateSnapshot()?.goalId,
								evaluateWorkerLaneRefusal: () => this.deps.getLaneWorkerRefusal(),
								// Lane-first dispatch, wired ONLY when worktree-sync is enabled -- absent otherwise,
								// so a disabled/default session gets the existing byte-identical fire_task params.
								createLaneWorktree: worktreeSyncSettings?.enabled
									? async (laneArgs) => {
											const created = await createLane(worktreeSyncEngineDeps(), {
												...(laneArgs.goalId !== undefined ? { goalId: laneArgs.goalId } : {}),
												requirementId: laneArgs.requirementId,
											});
											// Never fake a lane: any non-"ok" engine code (max lanes, invalid key, git
											// error, ...) is refused, mapped by the caller onto the stable
											// "worktree_create_failed" skip reason before any fire_task call runs.
											if (created.code !== "ok") return { skipReason: created.code };
											return { laneKey: created.lane.laneKey, worktreePath: created.lane.worktreePath };
										}
									: undefined,
								releaseLaneWorktree: worktreeSyncSettings?.enabled
									? async (laneKey) => {
											const released = await releaseLane(worktreeSyncEngineDeps(), { laneKey });
											return released.code === "released" ? undefined : released.code;
										}
									: undefined,
							},
							args,
							signal,
						),
					cwd: () => this._taskDirectories.cwd,
					// Reuses the branch-scoped getTaskStepsStateSnapshot dep: the cross-visibility nudge needs no new read.
				});
				if (toolAccess.allows(LEGACY_GOAL_TOOL_NAME)) {
					this._baseToolDefinitions.set(
						goalToolDefinition.name,
						this.bindNativeDefinition(() => goalToolDefinition),
					);
				}
				for (const definition of createGoalLifecycleToolDefinitions(goalToolDefinition, {
					admitRequirementCheck: (check) => sessionRequirementCheckViolation(check, this, this.taskCwd),
				})) {
					if (toolAccess.allows(definition.name)) {
						this._baseToolDefinitions.set(
							definition.name,
							this.bindNativeDefinition(() => definition),
						);
					}
				}
			}
			if (toolAccess.allows("task_steps")) {
				const taskStepsToolDefinition = createTaskStepsToolDefinition({
					getTaskStepsState: () => this.deps.getTaskStepsStateSnapshot(),
					saveTaskStepsState: (state) => this.deps.saveTaskStepsStateSnapshot(state),
					getActivePipelineScope: () => {
						const run = resolveActiveProjectPipelineRun(
							this._taskDirectories.cwd,
							this.deps.getPipelineRunSnapshot(),
						);
						if (!run) return undefined;
						const definition = resolvePipelineDefinitionForRun(
							{
								agentPipelinesDir: resourceDir("pipelines", this.deps.getAgentDir()),
								cwd: this._taskDirectories.cwd,
							},
							run,
						);
						return { runId: run.runId, stageIds: definition?.stages.map((stage) => stage.id) ?? [] };
					},
				});
				this._baseToolDefinitions.set(
					taskStepsToolDefinition.name,
					this.bindNativeDefinition(() => taskStepsToolDefinition),
				);
			}
			if (toolAccess.allows("task_automation")) {
				const taskAutomationToolDefinition = this.bindNativeDefinition(() =>
					this._taskAutomationAdapter.createToolDefinition(),
				);
				this._baseToolDefinitions.set(taskAutomationToolDefinition.name, taskAutomationToolDefinition);
			}
			if (toolAccess.allows("pipeline")) {
				const pipelineToolDefinition = createPipelineToolDefinition({
					cwd: () => this._taskDirectories.cwd,
					agentPipelinesDir: () => resourceDir("pipelines", this.deps.getAgentDir()),
					getPipelineRun: () => this.deps.getPipelineRunSnapshot(),
					savePipelineRun: (run) => {
						this.deps.savePipelineRunSnapshot(run);
					},
					getGoalState: () => this.deps.getGoalStateSnapshot(),
					getOpenTaskSteps: () => deriveOpenTaskStepRefs(this.deps.getTaskStepsStateSnapshot()),
					getBackgroundToolTasks: () => this.deps.getToolTaskDependencies?.().list() ?? [],
					getContextMode: () => {
						const memorySystem = this.deps.getSettingsManager().getMemorySystem();
						return memorySystem === "icm" ? "on-demand" : "inline";
					},
				});
				this._baseToolDefinitions.set(pipelineToolDefinition.name, pipelineToolDefinition);
			}
			// Batch lookup: each request runs through the registry's own executor for its kind and the session gate's
			// admission, so it is offered only where at least one of those tools is allowed; a kind whose tool is
			// withheld refuses at the request.
			const admitNestedToolCall = this.deps.admitNestedToolCall;
			const lookupTools = LOOKUP_SUB_TOOL_NAMES.filter((name) => toolAccess.allows(name));
			if (admitNestedToolCall && toolAccess.allows(LOOKUP_TOOL_NAME) && lookupTools.length) {
				const lookupToolDefinition: ToolDef = createLookupToolDefinition(
					{
						resolveTool: (name) => this._toolRegistry.get(name),
						admit: admitNestedToolCall,
					},
					lookupTools,
				);
				this._baseToolDefinitions.set(LOOKUP_TOOL_NAME, lookupToolDefinition);
			}
			if (toolAccess.allows("ask_question")) {
				// Objective correlation is live only while a goal is actually executing: an ask outside
				// one keeps the tool's original behavior, with no ledger write and no arbitration.
				const activeObjective = (): GoalState | undefined => {
					const goal = this.deps.getGoalStateSnapshot();
					return goal && isGoalExecutionActive(goal.status) ? goal : undefined;
				};
				const askQuestionToolDefinition = createAskQuestionToolDefinition({
					sessionManager: this.deps.getSessionManager(),
					artifactStore: toolArtifactStore,
					getImageStore: () => this.deps.getSessionImageStore(),
					getObjectiveId: () => activeObjective()?.goalId,
					getObjectiveClarificationState: () => {
						const goal = activeObjective();
						if (!goal) return undefined;
						return {
							userGoal: goal.userGoal,
							clarifications: goal.clarifications ?? [],
							acceptanceCriteria: goal.requirements.map((requirement) => requirement.text),
						};
					},
					getSemanticDecisionEngine: () => this.deps.getSemanticDecisionEngine?.(),
					...this.deps.askQuestionRouting?.(),
					recordObjectiveClarification: sessionClarificationWriter(this.deps),
				});
				this._baseToolDefinitions.set(askQuestionToolDefinition.name, askQuestionToolDefinition);
			}
			if (toolAccess.allows("secret_store")) {
				const secretStoreToolDefinition = createSecretStoreToolDefinition({
					manager: this._credentialManager,
					discoverMigrationSources: (cwd, signal) =>
						discoverCredentialMigrationSources(cwd, signal, process.env, {
							additionalRoots: this._credentialDiscoveryRoots,
							excludedFiles: this._credentialBootstrapFiles,
						}),
				});
				this._baseToolDefinitions.set(secretStoreToolDefinition.name, secretStoreToolDefinition);
			}
			if (toolAccess.allows("delegate")) {
				const workerAgentControl = this.deps.workerAgentControl;
				const profileWriter = bindTaskProfileWriter(workerAgentControl);
				const delegateToolDefinition = createDelegateToolDefinition({
					caller: { kind: "session_root" },
					resolveMessageReplayScope: () => {
						const sessionManager = this.deps.getSessionManager();
						return {
							sessionId: sessionManager.getSessionId(),
							branchId: sessionManager.getLeafId() ?? sessionManager.getSessionId(),
						};
					},
					startWorkerDelegation: (args, signal) => {
						const sessionManager = this.deps.getSessionManager();
						const receiptOriginAnchor = captureWorkerReceiptAnchor(sessionManager);
						const assertBranchCurrent = sessionManager.captureBranchContext();
						const assertReceiptAdmission = () => {
							if (sessionManager !== this.deps.getSessionManager())
								throw new Error("Session changed before worker admission.");
							assertBranchCurrent();
						};
						return this._taskDirectories.withContext((executionContext) => {
							return this.deps.startWorkerDelegation(
								{ ...args, executionContext, assertReceiptAdmission, receiptOriginAnchor },
								signal,
							);
						}, signal);
					},
					getGoalStateSnapshot: () => this.deps.getGoalStateSnapshot(),
					...(this.deps.describeWorkerGrant
						? { describeWorkerGrant: (laneId: string) => this.deps.describeWorkerGrant?.(laneId) }
						: {}),
					orchestrationProfiles: this.deps.getOrchestrationProfileCatalog(),
					checkFanoutRoom: this.deps.checkFanoutRoom,
					getDispatchCwd: this.deps.getCwd,
					withFanoutExecutionContext: (operation, signal) => this._taskDirectories.withContext(operation, signal),
					resolveWorkerModelReference: bindDelegateModelResolver(this.deps),
					workerModelPinPolicy: settingsManager.getWorkerModelPinPolicy(),
					...(workerAgentControl ? { workerAgentControl } : {}),
					status: delegateStatusPort(this.deps),
					...(profileWriter ? { profileWriter } : {}),
				});
				this._baseToolDefinitions.set(delegateToolDefinition.name, delegateToolDefinition);
				const assignToolDefinition = createAssignToolDefinition(delegateToolDefinition);
				this._baseToolDefinitions.set(assignToolDefinition.name, assignToolDefinition);
			}
			// Registered but not default-active: probes spend tokens on the probed model, so
			// activation is an explicit choice (settings/profile/setActiveTools or /autonomy fitness).
			if (toolAccess.allows("model_fitness")) {
				const modelFitnessToolDefinition = createModelFitnessToolDefinition({
					runProbe: (args) => this.deps.runModelFitness(args),
				});
				this._baseToolDefinitions.set(modelFitnessToolDefinition.name, modelFitnessToolDefinition);
			}
			if (toolAccess.allows("context_scout")) {
				if (settingsManager.getScoutSettings().enabled) {
					const contextScoutToolDefinition = createContextScoutToolDefinition({
						runScout: (input, signal) =>
							this._runContextScout(input.query, input.maxTurns, toolArtifactStore, signal),
					});
					this._baseToolDefinitions.set(contextScoutToolDefinition.name, contextScoutToolDefinition);
				} else {
					this._accessOmissions.set("context_scout", {
						tool: "context_scout",
						code: "settings-disabled",
						owner: "scout settings",
						detail: "scout.enabled is false",
					});
				}
			}
			if (toolAccess.allows("improvement_loop")) {
				const improvementLoopTool: ToolDef = createImprovementLoopTool(async (command, args, options) =>
					execCommand(command, args, options?.cwd ?? this.deps.getCwd(), {
						timeout: options?.timeout,
						signal: options?.signal,
						maxBuffer: options?.maxBuffer,
						env: getShellEnv(),
					}),
				);
				this._baseToolDefinitions.set("improvement_loop", improvementLoopTool);
			}
			if (toolAccess.allows("run_toolkit_script")) {
				const authorizedScriptCwds = new WeakMap<object, string>();
				const runToolkitScriptToolDefinition = createRunToolkitScriptToolDefinition({
					getScripts,
					execute: (script, scriptArgs, signal) => {
						const executionCwd = this._taskDirectories.cwd;
						const authorizedCwd = authorizedScriptCwds.get(script);
						if (
							script.danger &&
							authorizedCwd &&
							authorizedCwd !== executionCwd &&
							this.deps.getSettingsManager().getEdgeSettings().mode !== "yolo"
						) {
							throw new Error(
								`Execution cwd changed from authorized "${authorizedCwd}" to "${executionCwd}". Reauthorization required.`,
							);
						}
						return this._taskAutomationAdapter.executeScript(script, scriptArgs, signal);
					},
					artifactStore: toolArtifactStore,
					authorize: (request, signal) => {
						const executionCwd = this._taskDirectories.cwd;
						authorizedScriptCwds.set(request.script, executionCwd);
						return this._taskAutomationAdapter.authorizeToolkitScript(
							request,
							(req, sig) => this._authorizeToolkitScriptAt(executionCwd, req, sig),
							signal,
						);
					},
					// Reflex brain (fitness-gated local model): resolves ambiguous requests into a
					// registry pick. Best-effort — absent/unfit brain keeps the shortlist behavior.
					interpret: async (request, scripts) => {
						const model = this.deps.resolveCurationModelIfFit();
						if (!model) return undefined;
						return runReflexInterpreterCompletion({
							request,
							scripts,
							model,
							laneKind: "toolkit-brain",
							usageKind: "toolkit-brain",
							usageLabel: "toolkit-brain",
							sessionId: this.deps.getSessionManager().getSessionId(),
							completionRunner: this.deps,
							usageReporter: this.deps,
						});
					},
				});
				this._baseToolDefinitions.set(runToolkitScriptToolDefinition.name, runToolkitScriptToolDefinition);
			}
			// Worktree-sync (opt-in): the closed-action lane workflow tool, plus -- for a session
			// launched lane-bound (PI_WORKTREE_LANE) -- the G8/G10 lane gate wrapped UNDER the
			// file-mutation tools (edit/write, plus integration-sensitive bash checks), so a sync_required lane fails closed with the
			// exact recovery step rather than relying on prompt compliance. `worktreeSyncSettings` /
			// `worktreeSyncEngineDeps` are hoisted above (declared before the goal-tool registration)
			// so the goal->herdr lane-first dispatch dep and this tool share one settings/deps source.
			if (toolAccess.allows("worktree_sync") && worktreeSyncSettings?.enabled) {
				const worktreeSyncToolDefinition = createWorktreeSyncToolDefinition({
					engineDeps: worktreeSyncEngineDeps,
					settings: () => this.deps.getSettingsManager().getWorktreeSyncSettings(),
					boundLaneKey: () => getBoundWorktreeLaneKey(),
					isWorker: () => isWorkerSession(),
				});
				this._baseToolDefinitions.set(worktreeSyncToolDefinition.name, worktreeSyncToolDefinition);
				const boundLaneKey = getBoundWorktreeLaneKey();
				if (boundLaneKey) {
					const laneGate = new WorktreeLaneGate({
						laneKey: boundLaneKey,
						engineDeps: worktreeSyncEngineDeps,
						policy: () => this.deps.getSettingsManager().getWorktreeSyncSettings().syncPolicy,
						pushesForbidden: () => Boolean(this.deps.integrationBranch?.()),
					});
					for (const gatedToolName of ["edit", "write", "bash"]) {
						const original = this._baseToolDefinitions.get(gatedToolName);
						if (!original) continue;
						this._baseToolDefinitions.set(
							gatedToolName,
							wrapToolExecution(original, (executor, context) => ({
								...executor,
								execute: async (toolCallId, params, signal, onUpdate, ctx) => {
									const bashCommand =
										gatedToolName === "bash"
											? (params as { command?: string } | undefined)?.command
											: undefined;
									const rawPath =
										gatedToolName === "edit" || gatedToolName === "write"
											? (params as { path?: string } | undefined)?.path
											: undefined;
									const targetPath =
										rawPath !== undefined
											? resolveToCwd(rawPath, context?.cwd ?? this.deps.getCwd())
											: undefined;
									const check = await laneGate.checkMutation(gatedToolName, bashCommand, targetPath);
									if (!check.allowed) {
										return {
											content: [{ type: "text" as const, text: check.message }],
											details: { code: check.code } as never,
										};
									}
									return executor.execute(toolCallId, params, signal, onUpdate, ctx);
								},
							})),
						);
					}
				}
			}
		}
		const { extensions, runtime } = this._resolveRuntimeExtensions(options.flagValues);
		const runner = new ExtensionRunner(
			extensions,
			runtime,
			this.deps.getCwd(),
			this.deps.getSessionManager(),
			this.deps.getModelRegistry(),
			(ext) => this._runtimeExtensionDenial(ext),
			(toolName) => this._isToolAllowedAtRuntime(toolName),
		);
		const offBuildErrors = options.onError ? runner.onError(options.onError) : undefined;
		this.deps.setExtensionRunner(runner);
		try {
			if (options.mutationLease) {
				options.mutationLease.runCandidateConstruction(runner, () =>
					this.deps.extensionBinding().bindExtensionCore(runner),
				);
			} else {
				this.deps.extensionBinding().bindExtensionCore(runner);
			}
		} catch (error) {
			offBuildErrors?.();
			throw error;
		}
		this.deps.extensionBinding().applyExtensionBindings(runner);
		const boundLaneKey = getBoundWorktreeLaneKey();
		const laneWorker = boundLaneKey !== undefined && isWorkerSession();
		const defaultActiveToolNames = mapToolNamesForPlatform(
			baseToolsOverride
				? Object.keys(baseToolsOverride)
				: [...DEFAULT_ACTIVE_TOOL_NAMES, ...(settingsManager.getScoutSettings().enabled ? ["context_scout"] : [])],
		);
		const baseActiveToolNames = mapToolNamesForPlatform([
			...(options.activeToolNames ?? defaultActiveToolNames),
			...(!baseToolsOverride && codeMode.enabled && options.activeToolNames?.length !== 0
				? CODEMODE_PROMPT_TOOL_NAMES
				: []),
		]);
		if (
			laneWorker &&
			settingsManager.getWorktreeSyncSettings().enabled &&
			!baseActiveToolNames.includes("worktree_sync")
		) {
			baseActiveToolNames.push("worktree_sync");
		}
		this.refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
			assertCurrent: options.mutationLease?.assertCurrent,
		});
		return offBuildErrors;
	}
	/** A tool-authored exact path still passes the existing explicit import/profile boundary. */
	async reloadExtension(extensionPath: string, options?: RuntimeReloadOptions): Promise<void> {
		const writer = this._beginMutation("reload extension", options);
		try {
			const path = resolveExactOrNormalizedPath(extensionPath, this.deps.getCwd());
			this._assertExtensionLoadAllowed(path, "explicit", this.deps.getCwd());
			const alreadyGranted = this._explicitLiveExtensionPaths.has(path);
			this._explicitLiveExtensionPaths.add(path);
			try {
				options?.beforeReload?.();
				await this._reloadOnce(writer, path);
			} catch (error) {
				if (!alreadyGranted) this._explicitLiveExtensionPaths.delete(path);
				throw error;
			}
		} finally {
			writer.release();
		}
	}
	reload(options?: RuntimeReloadOptions): Promise<void> {
		if (this._reloadPromise) {
			this._assertMutationAdmissionOpen();
			// State can change while a generation is being validated. Coalesce any number of
			// overlapping requests into one follow-up generation instead of silently treating a
			// later profile/settings mutation as part of the already-snapshotted generation.
			this._reloadRequested = true;
			if (options?.beforeReload) this._reloadPreludes.add(options.beforeReload);
			return this._reloadPromise;
		}
		const writer = this._beginMutation("reload", options);
		if (options?.beforeReload) this._reloadPreludes.add(options.beforeReload);
		// Publish the coalescing promise before a lifecycle callback can request another reload.
		const reloadPromise = Promise.resolve().then(() => this._drainReloadRequests(writer));
		this._reloadPromise = reloadPromise;
		return reloadPromise;
	}
	private async _drainReloadRequests(writer: RuntimeMutationLease): Promise<void> {
		let finalError: unknown;
		try {
			do {
				this._reloadRequested = false;
				try {
					const preludes = [...this._reloadPreludes];
					this._reloadPreludes.clear();
					for (const prelude of preludes) prelude();
					await this._reloadOnce(writer);
					finalError = undefined;
				} catch (error) {
					finalError = error;
				}
			} while (this._reloadRequested && !this._mutationAdmissionClosed);
			if (finalError !== undefined) throw finalError;
		} finally {
			this._reloadPromise = undefined;
			this._reloadRequested = false;
			this._reloadPreludes.clear();
			writer.release();
		}
	}
	private _beginMutation(action: string, options?: RuntimeReloadOptions): RuntimeMutationLease {
		const admission = this._assertMutationAdmissionOpen();
		this._assertReloadQuiescent(action);
		const writer = admission.tryBeginMutation({
			action,
			ownerCommandLease: options?.ownerCommandLease,
			ownerHandoff: options?.ownerHandoff,
		});
		const settled = Promise.withResolvers<void>();
		const mutation = { writer, completion: settled.promise };
		this._activeMutation = mutation;
		return {
			...writer,
			release: () => {
				try {
					writer.release();
				} finally {
					if (this._activeMutation === mutation) this._activeMutation = undefined;
					settled.resolve();
				}
			},
		};
	}
	/** Synchronous reload quiescence check across streaming, compaction, and in-process background work. */
	private _assertReloadQuiescent(action: string): void {
		assertReloadQuiescent(this.deps.getAgentDir(), this.deps.isStreaming(), this.deps.isCompacting(), action);
	}
	private readonly _prunePendingMemory = (ownedMem: ReadonlySet<unknown>, ownedCtxMem: ReadonlySet<unknown>) =>
		this.deps.memory.restoreReloadSnapshot(
			prunePendingMemoryProviders(this.deps.memory.createReloadSnapshot(), ownedMem, ownedCtxMem),
		);
	private async _reloadOnce(writer: RuntimeMutationLease, requiredExtensionPath?: string): Promise<void> {
		writer.assertCurrent();
		if (this._mutationAdmissionClosed) throw new Error("Runtime mutation aborted: session disposal began.");
		const candidateAttempt = writer.beginCandidateAttempt();
		const deps = this.deps;
		const registry = deps.getModelRegistry();
		const binding = deps.extensionBinding();
		const loader = deps.getResourceLoader();
		try {
			const previousRunner = deps.getExtensionRunner();
			const snapshot = this._createReloadRuntimeSnapshot();
			const rebuild = this._extensionRebuildOptions(previousRunner, writer);
			const previousExtensionProviders = previousRunner.getRegisteredProviders();
			const reloadTx = registry.beginProviderTransaction();
			const reloadErrors: string[] = [];
			let newRunner: ExtensionRunner | undefined;
			let offReloadErrors: (() => void) | undefined;
			let previousShutdownStarted = false;
			let reloadCommitted = false;
			try {
				await deps.getSettingsManager().reload();
				// Reuse the reloaded settings generation; derive tool filter after embedded profiles are discovered.
				const getExtensionAdmissionDenial = (p: string, s?: PathMetadata["scope"]) => extensionDenial(loader, p, s);
				await writer.runCandidateCallback(previousRunner, () =>
					loader.reload({
						failOnExtensionErrors: true,
						deferExtensionDispose: true,
						skipSettingsReload: true,
						getExtensionAdmissionDenial,
					}),
				);
				if (this._mutationAdmissionClosed) throw new Error("Runtime mutation aborted: session disposal began.");
				deps.setToolProfileFilter(deps.profileFilter().deriveToolProfileFilter());
				// Restore approved live-load paths into the new generation before binding it.
				for (const extPath of this._explicitLiveExtensionPaths) {
					const required = extPath === requiredExtensionPath;
					const loaded = loader.getLoadedExtension(extPath);
					if (!deps.profileFilter().isExtensionPathAllowed(extPath, "explicit", deps.getCwd())) {
						if (required) this._assertExtensionLoadAllowed(extPath, "explicit", deps.getCwd());
						continue;
					}
					const denial = extensionDenial(loader, extPath, loaded?.sourceInfo.scope ?? "temporary");
					if (denial !== undefined) {
						if (!required) continue;
						throw new Error(denial);
					}
					if (!loaded) await this._importExtension(extPath, writer, undefined, "explicit");
				}
				// Replace previous extension providers before binding the new generation.
				binding.setReloadProviderTransaction(reloadTx);
				registry.unregisterProvidersIfGenerationMatches(previousExtensionProviders, reloadTx);
				offReloadErrors = this.buildRuntime({
					...rebuild,
					onError: (e) => reloadErrors.push(`${e.extensionPath} ${e.event}: ${e.error}`),
				});
				const candidateRunner = deps.getExtensionRunner();
				newRunner = candidateRunner;
				const assertRequired = (r: ExtensionRunner) => {
					const req = requiredExtensionPath ? loader.getLoadedExtension(requiredExtensionPath) : undefined;
					if (requiredExtensionPath === undefined || (req && r.ownsExtension(req))) return;
					this._assertExtensionLoadAllowed(requiredExtensionPath, "explicit", deps.getCwd());
					throw new Error(`Extension reload was denied for: ${requiredExtensionPath}`);
				};
				assertRequired(candidateRunner);
				const reapplyAndRefresh = async () => {
					await deps.profileFilter().reapplyActiveProfileModelSettings(writer.assertCurrent);
					this.refreshToolRegistry({
						activeToolNames: rebuild.activeToolNames,
						includeAllExtensionTools: rebuild.includeAllExtensionTools,
						assertCurrent: writer.assertCurrent,
					});
				};
				await reapplyAndRefresh();
				try {
					this._doctorReloadRuntime();
					deps.memory.clearPendingProviders();
					const hasBindings =
						deps.getExtensionUIContext() ||
						deps.getExtensionCommandContextActions() ||
						deps.getExtensionShutdownHandler() ||
						deps.getExtensionErrorListener();
					if (hasBindings) {
						await writer.runCandidateCallback(candidateRunner, async () => {
							await candidateRunner.emit({ type: "session_start", reason: "reload" });
							await binding.extendResourcesFromExtensions("reload");
						});
						this._doctorReloadRuntime();
					}
				} finally {
					offReloadErrors?.();
					offReloadErrors = undefined;
				}
				if (reloadErrors.length > 0)
					throw new Error(`Extension reload failed doctor: ${reloadErrors.slice(0, 6).join("; ")}`);
				binding.setReloadProviderTransaction(undefined);
				previousShutdownStarted = previousRunner.hasHandlers("session_shutdown");
				newRunner = await binding.commitDeferredReload(previousRunner, candidateRunner, writer, {
					reloadTx,
					isClosing: () => this._mutationAdmissionClosed,
					onCommitStart: () => {
						reloadCommitted = Boolean(loader.commitReload);
					},
					pruneMemory: this._prunePendingMemory,
					rebuildAfterDrift: async () => {
						deps.setToolProfileFilter(deps.profileFilter().deriveToolProfileFilter());
						this.buildRuntime(rebuild);
						const rebuilt = deps.getExtensionRunner();
						await reapplyAndRefresh();
						assertRequired(rebuilt);
						return rebuilt;
					},
				});
				if (this._mutationAdmissionClosed) throw new Error("Runtime mutation aborted: session disposal began.");
				registry.commitProviderTransaction(reloadTx);
			} catch (error) {
				candidateAttempt.discard();
				offReloadErrors?.();
				const restoreOpts = { skipProviders: true, assertCurrent: writer.assertCurrent };
				await binding.rollbackDeferredReload(previousRunner, newRunner, writer, {
					reloadTx,
					reloadCommitted,
					previousShutdownStarted,
					isClosing: () => this._mutationAdmissionClosed,
					restoreSnapshot: () => this._restoreReloadRuntimeSnapshot(snapshot, restoreOpts),
				});
				throw error;
			}
			// Accepted resource disposal is the commit boundary.
			previousRunner.invalidate();
			candidateAttempt.commit();
			// Retain the new generation on post-commit failures so repair never uses disposed resources.
			const acceptedMemoryAttempt = writer.beginCandidateAttempt();
			try {
				await writer.runCandidateCallback(newRunner!, () => this.deps.memory.initialize());
				this.deps.reconcileLocalRuntimes?.();
			} finally {
				acceptedMemoryAttempt.commit();
			}
		} finally {
			candidateAttempt.discard();
		}
	}
	/** Unload one extension, rebuild the runtime, and fall back to full reload on error. */
	async unloadExtensionLive(extensionPath: string, options?: RuntimeReloadOptions): Promise<void> {
		const writer = this._beginMutation("unload extension", options);
		return this._settleLiveExtensionMutation(writer, () =>
			this._changeExtensionLive(extensionPath, "unload", true, writer),
		);
	}
	/** Keep unload, compare-and-restore, and optional reload under one runtime writer. */
	async rollbackExtensionLive(
		path: string,
		verify: () => boolean,
		restore: () => boolean,
		reload: boolean,
		begin: () => void,
	): Promise<void> {
		if (!verify()) throw new Error("Extension rollback target changed");
		const resolvedPath = reload ? resolveExactOrNormalizedPath(path, this.deps.getCwd()) : path;
		if (reload) this._assertExtensionLoadAllowed(resolvedPath, "explicit", this.deps.getCwd());
		const writer = this._beginMutation("roll back extension");
		return this._settleLiveExtensionMutation(writer, async () => {
			begin();
			await this._changeExtensionLive(path, "unload", false, writer);
			writer.assertCurrent();
			if (!restore()) throw new Error("Extension rollback context or target changed");
			if (reload) await this._changeExtensionLive(resolvedPath, "explicit", false, writer);
			this.deps.notifyExtensionsChanged();
		});
	}
	/** One recovery/release path for live mutations after their import authority has been validated. */
	private async _settleLiveExtensionMutation(
		writer: RuntimeMutationLease,
		mutate: (markRolledBack: () => void) => Promise<void>,
	): Promise<void> {
		let rolledBack = false;
		try {
			await mutate(() => {
				rolledBack = true;
			});
		} catch (error) {
			if (!rolledBack && !this._mutationAdmissionClosed) await this._reloadOnce(writer).catch(() => {});
			throw error;
		} finally {
			writer.release();
		}
	}
	private _resolveRuntimeExtensions(flags?: ReadonlyMap<string, boolean | string>) {
		const loader = this.deps.getResourceLoader();
		const { extensions: loaded, runtime } = loader.getExtensions();
		if (flags) for (const [k, v] of flags) runtime.flagValues.set(k, v);
		const admitted = loaded.filter((e) => extensionDenial(loader, e.path, e.sourceInfo.scope) === undefined);
		const extensions = this.deps
			.profileFilter()
			.filterExtensionsForRuntime(admitted, this._explicitLiveExtensionPaths);
		return { loadedExtensions: loaded, extensions, runtime };
	}
	/** A capability or profile filter can narrow active tools for one generation without changing the request. */
	private get requestedTools(): string[] {
		return this.deps.getRequestedActiveToolNames() ?? this.deps.getActiveToolNames();
	}
	private _extensionRebuildOptions(previousRunner: ExtensionRunner, writer: RuntimeMutationLease) {
		return {
			mutationLease: writer,
			activeToolNames: this.requestedTools,
			flagValues: previousRunner.getFlagValues(),
			includeAllExtensionTools: true,
		};
	}
	/** Load one extension live with fresh import, runtime rebuild, and session_start. */
	async loadExtensionLive(extensionPath: string, options?: RuntimeReloadOptions): Promise<void> {
		const resolvedPath = resolveExactOrNormalizedPath(extensionPath, this.deps.getCwd());
		const writer = this._beginMutation("load extension", options);
		try {
			this._assertExtensionLoadAllowed(resolvedPath, "explicit", this.deps.getCwd());
		} catch (error) {
			writer.release();
			throw error;
		}
		return this._settleLiveExtensionMutation(writer, (markRolledBack) =>
			this._changeExtensionLive(resolvedPath, "explicit", true, writer, undefined, markRolledBack),
		);
	}
	/** A profile deactivation unloads the extension without revoking an explicit grant. */
	private async _changeExtensionLive(
		extensionPath: string,
		action: ExtensionImportAuthority | "unload" | "deactivate",
		notify: boolean,
		writer: RuntimeMutationLease,
		metadata?: PathMetadata,
		onRollbackComplete?: () => void,
	): Promise<void> {
		writer.assertCurrent();
		if (this._mutationAdmissionClosed) throw new Error("Runtime mutation aborted: session disposal began.");
		const unloading = action === "unload" || action === "deactivate";
		const ext = unloading ? this.deps.getResourceLoader().getLoadedExtension(extensionPath) : undefined;
		const grantPath = ext?.path ?? extensionPath;
		const revoked = action === "unload" && this._explicitLiveExtensionPaths.delete(grantPath);
		if (unloading && !ext) return;
		const previousRunner = this.deps.getExtensionRunner();
		const candidateAttempt = writer.beginCandidateAttempt();
		let addedGrant: string | undefined;
		try {
			const binding = this.deps.extensionBinding();
			const runtime = this.deps.getResourceLoader().getExtensions().runtime;
			if (ext) {
				await binding.retireLoadedExtension(previousRunner, runtime, ext, writer, {
					pruneMemory: this._prunePendingMemory,
				});
				this.deps.getResourceLoader().removeLoadedExtension(extensionPath);
				if (this._mutationAdmissionClosed) throw new Error("Runtime mutation aborted: session disposal began.");
				this.buildRuntime(this._extensionRebuildOptions(previousRunner, writer));
			} else {
				const snapshot = this._createReloadRuntimeSnapshot();
				const rebuild = this._extensionRebuildOptions(previousRunner, writer);
				await binding.runLiveExtensionLoad(previousRunner, runtime, writer, {
					importExtension: async () => {
						const authority: ExtensionImportAuthority =
							action === "unload" || action === "deactivate" ? "explicit" : action;
						const loaded = await this._importExtension(extensionPath, writer, metadata, authority);
						if (action === "explicit" && !this._explicitLiveExtensionPaths.has(loaded.extension.path)) {
							addedGrant = loaded.extension.path;
							this._explicitLiveExtensionPaths.add(addedGrant);
						}
						return loaded;
					},
					buildCandidate: (_ext, onError) => this.buildRuntime({ ...rebuild, onError }),
					restoreSnapshot: () =>
						this._restoreReloadRuntimeSnapshot(snapshot, {
							skipProviders: true,
							skipSettings: true,
							assertCurrent: writer.assertCurrent,
						}),
					pruneMemory: this._prunePendingMemory,
					onRollbackComplete,
				});
			}
			await writer.runCandidateCallback(this.deps.getExtensionRunner(), () => this.deps.memory.initialize());
			previousRunner.retire();
			candidateAttempt.commit();
			if (notify) this.deps.notifyExtensionsChanged();
		} catch (error) {
			if (revoked) this._explicitLiveExtensionPaths.add(grantPath);
			if (addedGrant !== undefined) this._explicitLiveExtensionPaths.delete(addedGrant);
			throw error;
		} finally {
			candidateAttempt.discard();
		}
	}
	private async _importExtension(
		extensionPath: string,
		writer: RuntimeMutationLease,
		metadata?: PathMetadata,
		authority: ExtensionImportAuthority = "explicit",
	): Promise<{ extension: Extension; displaced: Extension[] }> {
		const loader = this.deps.getResourceLoader();
		const baseDir = this.deps.getCwd();
		const meta: PathMetadata = metadata ?? { source: "local", scope: "temporary", origin: "top-level", baseDir };
		const assertAdmitted = () => {
			assertExtensionAdmitted(loader, extensionPath, meta.scope);
			this._assertExtensionLoadAllowed(extensionPath, authority, meta.baseDir ?? baseDir, meta.scope);
		};
		assertAdmitted();
		const { extension, error, displaced } = await writer.runCandidateCallback(this.deps.getExtensionRunner(), () =>
			loader.loadSingleExtension(extensionPath, { exact: true, metadata: meta, authority, assertAdmitted }),
		);
		if (error || !extension) throw new Error(error || `Failed to load extension: ${extensionPath}`);
		return { extension, displaced: displaced ?? [] };
	}
	private _runtimeExtensionDenial(ext: Extension): string | undefined {
		return (
			extensionDenial(this.deps.getResourceLoader(), ext.path, ext.sourceInfo.scope) ??
			this.deps.profileFilter().getRuntimeExtensionDenial(ext, this._explicitLiveExtensionPaths)
		);
	}
	private _assertExtensionLoadAllowed(p: string, a: ExtensionImportAuthority, b = "", s?: PathMetadata["scope"]) {
		if (!this.deps.profileFilter().isExtensionPathAllowed(p, a, b, s))
			throw new Error(`Cannot load extension outside the active resource profile: ${p}`);
	}
	/** Reconcile loaded extensions with the active profile, falling back to full reload on failure. */
	async reconcileLoadedExtensions(options?: RuntimeReloadOptions): Promise<void> {
		const writer = this._beginMutation("reconcile extensions", options);
		return this._settleLiveExtensionMutation(writer, async (markRolledBack) => {
			const loader = this.deps.getResourceLoader();
			const cwd = this.deps.getCwd();
			const map = (path: string): ReconcilableExtensionCandidate => ({ path, authority: "profile", baseDir: cwd });
			const deny = {
				getExtensionAdmissionDenial: (p: string, s?: PathMetadata["scope"]) => extensionDenial(loader, p, s),
			};
			const getCands = loader.getReconcilableExtensionCandidates?.bind(loader);
			const candidates = getCands
				? await getCands(deny)
				: (await loader.getDiscoverableExtensionPaths(deny)).map(map);
			const { loadedExtensions, extensions } = this._resolveRuntimeExtensions();
			const profileFilter = this.deps.profileFilter();
			const prevFilter = this.deps.getToolProfileFilter();
			const nextFilter = profileFilter.deriveToolProfileFilter();
			const filterChanged = !profileFilter.areToolProfileFiltersEqual(prevFilter, nextFilter);
			const prev = new Set(extensions.map((ext) => ext.path));
			this.deps.setToolProfileFilter(nextFilter);
			if (filterChanged) this._toolSurfaceNeedsRebuild = true;
			try {
				const plans = profileFilter.planReconciledExtensions({
					candidates,
					extensions,
					explicitLivePaths: this._explicitLiveExtensionPaths,
					hasPlan: Boolean(getCands),
					isAdmitted: (p, scope) => extensionDenial(loader, p, scope) === undefined,
				});
				let rebuilt = false;
				for (const ext of [...loadedExtensions]) {
					if (plans.has(ext.path) || plans.has(ext.resolvedPath)) continue;
					await this._changeExtensionLive(ext.path, "deactivate", false, writer);
					rebuilt = true;
				}
				for (const [path, plan] of plans) {
					if (plan.authority === "loaded" || loader.getLoadedExtension(path)) continue;
					this._assertExtensionLoadAllowed(path, plan.authority, plan.baseDir, plan.metadata?.scope);
					const onRollback = rebuilt ? undefined : markRolledBack;
					await this._changeExtensionLive(path, plan.authority, false, writer, plan.metadata, onRollback);
					rebuilt = true;
				}
				const activeChanged = prev.size !== plans.size || [...prev].some((p) => !plans.has(p));
				if (!rebuilt && (filterChanged || activeChanged || this._toolSurfaceNeedsRebuild)) {
					const previousRunner = this.deps.getExtensionRunner();
					const candidateAttempt = writer.beginCandidateAttempt();
					try {
						this.buildRuntime(this._extensionRebuildOptions(previousRunner, writer));
						previousRunner.retire();
						candidateAttempt.commit();
					} finally {
						candidateAttempt.discard();
					}
				}
				this.deps.notifyExtensionsChanged();
			} catch (err) {
				const derived = profileFilter.deriveToolProfileFilter();
				const changed = !profileFilter.areToolProfileFiltersEqual(prevFilter, derived);
				this.deps.setToolProfileFilter(changed ? derived : prevFilter);
				if (changed) this._toolSurfaceNeedsRebuild = true;
				throw err;
			}
		});
	}
	checkDirectScriptExecution(
		toolName: string,
		args: unknown,
		cwd?: string,
	): { block: true; reason: string } | undefined {
		if (toolName === "bash" || toolName === "shell" || toolName === "powershell") {
			const command =
				typeof (args as { command?: unknown })?.command === "string"
					? (args as { command: string }).command
					: undefined;
			if (command) return this._taskAutomationAdapter.checkDirectScriptExecution(command, cwd);
		}
		if (toolName === "run_process") {
			const executable =
				typeof (args as { executable?: unknown })?.executable === "string"
					? (args as { executable: string }).executable
					: undefined;
			const processArgs = Array.isArray((args as { args?: unknown })?.args)
				? (args as { args: string[] }).args.filter((a): a is string => typeof a === "string")
				: [];
			if (executable) return this._taskAutomationAdapter.checkDirectProcessExecution(executable, processArgs, cwd);
		}
		return undefined;
	}
	assertTaskStepsTransition(
		previous: readonly { id: string; status?: string }[] | undefined,
		next: readonly { id: string; status?: string }[],
	): void {
		this._taskAutomationAdapter.assertTaskStepsTransition(previous, next);
	}
	previewTaskAutomationContext(): TaskAutomationContextPlan {
		return this._taskAutomationAdapter.previewContext();
	}
	/** Whether executing the call reaches the edge again with no call: a `task_automation` run of a dangerous automation passes its toolkit authorizer (`enforceEdgeOperation`), which holds it once more on a remote-owner run. */
	holdsAgainAtExecution(call: { readonly toolName: string; readonly args: unknown }): boolean {
		if (call.toolName !== "task_automation" || typeof call.args !== "object" || call.args === null) return false;
		const { action, name } = call.args as { action?: unknown; name?: unknown };
		if (action !== "run" || typeof name !== "string") return false;
		return this._taskAutomationAdapter.getController().getAutomation(name)?.danger === true;
	}
}
