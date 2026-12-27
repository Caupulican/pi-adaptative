// Core session management
import "./entry/register-runtime-ports.ts";

export { type Args, parseArgs } from "./cli/args.ts";
export type { AdaptiveRuntimeReadiness } from "./core/adaptive/adaptive-runtime-readiness.ts";
export {
	AgentSession,
	type AgentSessionConfig,
	type AgentSessionEvent,
	type AgentSessionEventListener,
	type ExtensionBindingController,
	type ExternalCapabilityAcquisitionGate,
	type GoalSessionController,
	type HumanInputController,
	type ModelCycleResult,
	type ParsedSkillBlock,
	type PromptOptions,
	type PromptSubmissionController,
	parseSkillBlock,
	type QueuedInputPersistenceController,
	type SessionCacheController,
	type SessionEdgeIntentController,
	type SessionOperatorProjection,
	type SessionSemanticPlaneController,
	type SessionStats,
	type SessionUnsettledLadderController,
	type ToolProbeReport,
	type ToolProbeResult,
	type ToolProbeVerdict,
	type WorkerSupervisionCoordinator,
} from "./core/agent-session.ts";
export type { SessionHostOptions } from "./core/agent-session-contracts.ts";
export {
	type ActiveSessionContext,
	AgentSessionRuntime,
	type AgentSessionRuntimeResource,
	type AgentSessionSwitchOptions,
	type CreateAgentSessionRuntimeFactory,
	type CreateAgentSessionRuntimeResult,
	createAgentSessionRuntime,
	type ForkResult,
	type PreparedAgentSessionRuntime,
	prepareAgentSessionRuntime,
} from "./core/agent-session-runtime.ts";
export {
	type AgentSessionRuntimeDiagnostic,
	type AgentSessionServices,
	type CreateAgentSessionFromServicesOptions,
	type CreateAgentSessionServicesOptions,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./core/agent-session-services.ts";
export * from "./core/autonomy/index.ts";
// Copied bundled extensions resolve runtime dependencies through this public module. Bun embeds
// this surface; relative imports back into dist/core do not exist beside a compiled executable.
export {
	encodeWorkerSessionAllowedPaths,
	PI_WORKER_ALLOWED_PATHS_ENV,
	type SessionPrivatePathScope,
} from "./core/autonomy/worker-session-private-scope.ts";
export type { ChannelRuntimeState, ChannelStateView } from "./core/channels/channel-views.ts";
export type { SessionChannelsView } from "./core/channels/session-channels.ts";
export { type ChatExtensionOptions, piChatExtension } from "./core/chat/extension.ts";
export { type CollaborationExtensionOptions, piCollaborationExtension } from "./core/collaboration/extension.ts";
export { NativeProviderRegistry, type NativeProviderStrategy } from "./core/collaboration/native-provider.ts";
// Skills
export {
	type LoadSkillsFromDirOptions,
	type LoadSkillsResult,
	loadSkills,
	loadSkillsFromDir,
	MAX_SKILL_FRONTMATTER_BYTES,
	readSkillFrontmatterFile,
	type Skill,
	type SkillFrontmatter,
} from "./core/context/skills.ts";
export * from "./core/decision/index.ts";
// The bound a host sets on each run of a session's workers (`CreateAgentSessionOptions.workerRunCostBound`)
export type { RunCostBound } from "./core/delegation/parent-execution-context.ts";
export {
	type CiAttemptIdentity,
	type CiAttemptTerminalEvent,
	type CiCurrentObservation,
	type CiSubject,
	ciThreadKey,
	createCiAttemptTerminalEvent,
	type HostEventCatchUp,
	type HostEventCatchUpSeal,
	type HostEventConsumerCheckpoint,
	type HostEventEnvelope,
	HostEventError,
	type HostEventReceipt,
	type HostEventReplayGap,
	type HostEventReplayHorizon,
	type HostEventSink,
	type HostEventSource,
	type HostEventSourceRegistration,
	type HostEventSubscriptionInput,
} from "./core/events/host-event-contract.ts";
export type { HostEventPage, HostEventQuery, HostEventSubscriptionView } from "./core/events/host-event-control.ts";
export { mapToolNamesForPlatform } from "./core/execution/default-tool-surface.ts";
export {
	type ExecutionProfileRunOptions,
	type ExecutionRunResult,
	runCompiledOrchestratorProfile,
} from "./core/execution/runtime.ts";
export {
	type CompiledOrchestratorProfile,
	compileOrchestratorProfile,
	type OrchestratorProfileV2,
	OrchestratorProfileValidationError,
	parseOrchestratorProfileV2,
	type SwarmAgentTurnInput,
	type SwarmAgentTurnOutput,
	type SwarmEvent,
	type SwarmToolExecutionInput,
	type SwarmToolResult,
} from "./core/execution/swarm/index.ts";
export { WORKER_FORBIDDEN_TOOLS } from "./core/execution/worker-tool-ceiling.ts";
// Harness Mixture of Experts (H-MoE) Expert Routing Substrate
export * from "./core/expert-routing/index.ts";
// Extension system
export type {
	AgentEndEvent,
	AgentStartEvent,
	AgentToolResult,
	AgentToolUpdateCallback,
	AppKeybinding,
	AutocompleteProviderFactory,
	BashToolCallEvent,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	BeforeProviderRequestEvent,
	BeforeProviderRequestEventResult,
	BuildSystemPromptOptions,
	CompactOptions,
	ContextEvent,
	ContextEventResult,
	ContextUsage,
	CustomToolCallEvent,
	EditToolCallEvent,
	ExecOptions,
	ExecResult,
	Extension,
	ExtensionActions,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionContextActions,
	ExtensionError,
	ExtensionEvent,
	ExtensionFactory,
	ExtensionFlag,
	ExtensionHandler,
	ExtensionRuntime,
	ExtensionShortcut,
	ExtensionStorage,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	ExtensionWorkRunOptions,
	FindToolCallEvent,
	GrepToolCallEvent,
	InputEvent,
	InputEventResult,
	InputSource,
	KeybindingsManager,
	LoadExtensionsResult,
	LsToolCallEvent,
	MessageEndEvent,
	MessageRenderer,
	MessageRenderOptions,
	MessageStartEvent,
	MessageUpdateEvent,
	ProviderConfig,
	ProviderModelConfig,
	ReadToolCallEvent,
	RegisteredCommand,
	RegisteredTool,
	ResolvedCommand,
	SessionBeforeCompactEvent,
	SessionBeforeForkEvent,
	SessionBeforeSwitchEvent,
	SessionBeforeTreeEvent,
	SessionCompactEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	SessionTreeEvent,
	SlashCommandInfo,
	SlashCommandSource,
	SourceInfo,
	TerminalInputHandler,
	ToolCallEvent,
	ToolCallEventResult,
	ToolDefinition,
	ToolExecutionEndEvent,
	ToolExecutionMode,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
	ToolInfo,
	ToolRenderResultOptions,
	ToolResultEvent,
	TurnEndEvent,
	TurnStartEvent,
	UserBashEvent,
	UserBashEventResult,
	WidgetPlacement,
	WorkingIndicatorOptions,
	WriteToolCallEvent,
} from "./core/extensions/index.ts";
export {
	defineTool,
	ExtensionRunner,
	isBashToolResult,
	isEditToolResult,
	isFindToolResult,
	isGrepToolResult,
	isLsToolResult,
	isReadToolResult,
	isToolCallEventType,
	isWriteToolResult,
	wrapRegisteredTool,
	wrapRegisteredTools,
} from "./core/extensions/index.ts";
export { createExtensionRuntime, discoverAndLoadExtensions } from "./core/extensions/loader.ts";
export type { MachineReader } from "./core/fleet/capacity/machine-room.ts";
export type { WorkerTerminalDeliveryInterposer } from "./core/foreground-terminal-handoff-controller.ts";
// Channel and scheduler providers a deployment wrapper registers on a session (see docs/channels.md)
export type {
	ChannelCapabilities,
	ChannelInboundHandler,
	ChannelMessage,
	ChannelMessageKind,
	ChannelProvider,
	ChannelProviderStatus,
	ChannelSender,
	ChannelSenderIds,
	ChannelStatusReporter,
	JobSchedulerProvider,
	ScheduledJob,
} from "./core/gateways/channel-provider.ts";
export {
	appendRunRecord,
	type ConfidenceMode,
	type ConfidenceResult,
	cleanupImprovementSandbox,
	compareMetric,
	computeMadConfidence,
	createImprovementDecisionTool,
	createImprovementLoopTool,
	createImprovementSandbox,
	decideImprovement,
	exportImprovementSandboxPatch,
	type GitStatusEntry,
	type ImprovementDecision,
	type ImprovementDecisionInput,
	type ImprovementDecisionReason,
	type ImprovementDecisionResult,
	type ImprovementLoopConfig,
	type ImprovementLoopExec,
	type ImprovementLoopInitInput,
	type ImprovementLoopPaths,
	type ImprovementLoopRecordInput,
	type ImprovementLoopState,
	type ImprovementLoopStatusInput,
	type ImprovementLoopToolAction,
	type ImprovementLoopToolDetails,
	type ImprovementMeasurementCommandResult,
	type ImprovementMeasurementResult,
	type ImprovementRunRecord,
	type ImprovementSandboxCleanupInput,
	type ImprovementSandboxCreateInput,
	type ImprovementSandboxExportInput,
	type ImprovementSandboxRecord,
	improvementLoopPaths,
	initImprovementLoop,
	type LowConfidenceAction,
	type MetricComparison,
	type MetricDirection,
	median,
	medianAbsoluteDeviation,
	metricMapFromOutput,
	type OwnedDiscardPlan,
	type OwnedDiscardPlanInput,
	parseGitPorcelainStatus,
	parseMetricLines,
	planOwnedDiscard,
	readImprovementLoopState,
	readRunRecords,
	recordImprovementRun,
	runImprovementMeasurement,
	selectPrimaryMetric,
	serializeRunRecord,
} from "./core/improvement-loop.ts";
export type { OwnerTextRange } from "./core/learning/owner-evidence-ledger.ts";
export {
	type CurationDecisionRecord,
	type CurationProposals,
	type CuratorOptions,
	computeCurationProposals,
	computeSkillHealth,
	DEFAULT_CURATOR_OPTIONS,
	type DisuseBreadthGuard,
	isPromotedFrontmatter,
	type PromotedSkillInfo,
	SkillCurator,
	type SkillHealth,
} from "./core/learning/skill-curator.ts";
export { ModelRegistry } from "./core/models/model-registry.ts";
export type { InitialRouterPool, SessionModelScope } from "./core/models/session-model-scope.ts";
// Objective Execution Controller & Jev Substrate
export * from "./core/objective-execution/index.ts";
export type { SessionAutonomyStatus, StatusSection } from "./core/operator-projection/autonomy-status.ts";
export { formatSessionAutonomyStatus } from "./core/operator-projection/autonomy-status-format.ts";
export type { RunToolManifest, ToolDecision, ToolDecisionCode } from "./core/operator-projection/tool-manifest.ts";
export * from "./core/orchestration/capability-gateway.ts";
export * from "./core/orchestration/contracts.ts";
export * from "./core/orchestration/event-store.ts";
export * from "./core/orchestration/event-store-errors.ts";
export * from "./core/orchestration/model-binding.ts";
export { managerSessionHomeNow } from "./core/orchestration/orchestration-homes.ts";
export * from "./core/orchestration/policy-compiler.ts";
export * from "./core/orchestration/profile-registry.ts";
export * from "./core/orchestration/profile-store.ts";
export {
	type RuntimeRestartRequest,
	RuntimeUpdateController,
	type RuntimeUpdateControllerDeps,
	type RuntimeUpdateState,
} from "./core/orchestration/runtime-update-controller.ts";
export {
	acquireSessionBundleLease,
	type OrchestrationHome,
	ownerOrchestrationHome,
	ownerSessionStorageRoots,
	type SessionBundleLease,
	SessionHeldError,
	SessionHomeChangedError,
	type SessionHomeNow,
	SessionHostedError,
	type SessionLeaseHolderRef,
	type SessionLeaseRole,
	type SessionStorageRoots,
	sessionLeaseHolderRef,
} from "./core/orchestration/session-bundle-lifecycle.ts";
export {
	type SessionCapabilities,
	type SessionStanding,
	sessionCapabilities,
} from "./core/orchestration/session-standing.ts";
export {
	SessionReplacementCallbackError,
	SessionReplacementRuntimeError,
} from "./core/orchestration/session-switch-failures.ts";
export * from "./core/orchestration/task-runtime.ts";
export { orchestrationThinkingLevelSchema } from "./core/orchestration/thinking-level-schema.ts";
export type {
	PackageManager,
	ProgressCallback,
	ProgressEvent,
	ResolvedPaths,
	ResolvedResource,
} from "./core/package-manager.ts";
export { DefaultPackageManager } from "./core/package-manager.ts";
export {
	DurableOwnerRuleStore,
	normalizeOwnerRule,
	OWNER_RULE_JUDGED_PHASES,
	type OwnerRulePolicy,
	ownerRuleToSemanticRule,
	renderOwnerRulesForMission,
} from "./core/project-rules/durable-owner-rules.ts";
export {
	BUILTIN_FILE_CHECKS,
	detectDynamicImportCall,
	hasCompletePemBlock,
	hasSyntaxIndependentCredential,
	scanTemplateCredentials,
	scopeChangeEvidence,
} from "./core/project-rules/rule-evidence-helpers.ts";
export {
	boundedChange,
	compileRulesFromText,
	type DecisionEngine,
	type DecisionEngineProgram,
	PROJECT_RULE_PROGRAM_ID,
	type ProjectRuleEngine,
	SemanticProjectRuleController,
} from "./core/project-rules/semantic-project-rule-controller.ts";
export {
	PROJECT_RULE_REPAIR_CUSTOM_TYPE,
	type ProjectRuleAdmission,
	SessionProjectRules,
	type SessionProjectRulesDeps,
	type TrustedRuleSource,
} from "./core/project-rules/session-project-rules.ts";
export {
	blocksRuleTransition,
	type CompletionRuleInput,
	isBlockingViolation,
	type MutationRuleInput,
	type RuleConsequence,
	type RuleDoubt,
	type RuleFileScanFn,
	type RuleFileScanResult,
	type RuleOwner,
	type RulePhase,
	type RuleRepairWork,
	type RuleSource,
	type RuleTransitionResult,
	type RuleValidationResult,
	type RuleViolation,
	type SemanticRule,
	type TaskPostflightRuleInput,
} from "./core/project-rules/types.ts";
export type { SubscriptionAllowancePort } from "./core/provider-admission/subscription-allowance.ts";
export type {
	DefaultResourceLoaderOptions,
	ResourceCollision,
	ResourceDiagnostic,
	ResourceLoader,
} from "./core/resource-loader.ts";
export { DefaultResourceLoader, loadProjectContextFiles } from "./core/resource-loader.ts";
// SDK for programmatic usage
export {
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	type PromptTemplate,
} from "./core/sdk.ts";
export {
	BitwardenCredentialStorage,
	BitwardenCredentialStorageError,
	type BitwardenCredentialStorageErrorCode,
	type BitwardenCredentialStorageOptions,
} from "./core/secrets/bitwarden-credential-storage.ts";
export {
	BitwardenCredentialStorageRouter,
	type BitwardenCredentialStorageRouterOptions,
} from "./core/secrets/bitwarden-credential-storage-router.ts";
export {
	type BitwardenSecretsManagerCommandRequest,
	type BitwardenSecretsManagerCommandResult,
	BitwardenSecretsManagerCredentialStorage,
	type BitwardenSecretsManagerCredentialStorageOptions,
	BitwardenSecretsManagerStorageError,
} from "./core/secrets/bitwarden-secrets-manager-storage.ts";
export {
	type CredentialActivationResult,
	type CredentialConnectionStatus,
	CredentialManager,
	CredentialManagerError,
	type CredentialManagerErrorCode,
	type CredentialManagerOptions,
	type CredentialMutationResult,
	type CredentialProfileRecord,
	type CredentialProfileStorage,
	type CredentialProfileSummary,
	type CredentialProjectIdentity,
	type CredentialProjectResolver,
	CredentialStorageError,
	type CredentialStorageErrorCode,
	type CredentialStorageProvider,
	type CredentialVariable,
	type MachineCredentialSession,
	type MachineCredentialSessionResolver,
	type StoredCredentialProfileSummary,
} from "./core/secrets/credential-manager.ts";
export {
	type CredentialMigrationSource,
	CredentialMigrationSourceError,
	type CredentialMigrationSourceErrorCode,
	type CredentialMigrationSourceResolver,
	resolveCredentialMigrationSources,
} from "./core/secrets/credential-migration-source.ts";
export { createPortableGitProjectKey, resolveCredentialProject } from "./core/secrets/credential-project.ts";
export {
	hasInvisibleUnicode,
	scanContextFileThreats,
	stripInvisibleUnicode,
	type ThreatScope,
} from "./core/security/context-threat-scanner.ts";
export type { TreeNavigationResult } from "./core/session-tree-navigator.ts";
export {
	mergeResourceProfileMap,
	mergeResourceProfileSettings,
	parseResourceProfileBlocks,
	parseResourceProfileInput,
	parseResourceProfileJson,
	type ResourceProfileOptions,
	stripResourceProfileBlocks,
} from "./core/settings/resource-profile-blocks.ts";
export { SettingsManager, type SettingsManagerCreateOptions } from "./core/settings/settings-manager.ts";
export { getDirectoryResourceProfileInfo, matchesResourceProfilePattern } from "./core/settings/settings-rules.ts";
export type {
	CompactionSettings,
	DirectoryResourceProfileInfo,
	ImageSettings,
	MemorySystem,
	PackageSource,
	ResourceProfileFilterSettings,
	ResourceProfileKind,
	ResourceProfileSettings,
	RetrySettings,
} from "./core/settings/settings-schema.ts";
export { readGlobalProjectTrustDefault } from "./core/settings/settings-storage.ts";
export {
	DEFAULT_AUTO_DISCOVERED_SKILL_HEADERS,
	EMPTY_SKILL_PROMPT_SECTIONS,
	MAX_DISCOVERED_SKILL_HEADERS,
	NEAR_DUPLICATE_SKILL_OVERLAP,
	SkillDiscovery,
	type SkillDiscoveryOptions,
	type SkillHeader,
	type SkillPromptSection,
	type SkillSearchResult as SkillDiscoverySearchResult,
	skillTokenOverlap,
} from "./core/skill-header-discovery.ts";
export {
	DEFAULT_SKILL_IDLE_TIMEOUT_MS,
	MAX_ACTIVE_SKILL_BODY_BYTES,
	MAX_LOADED_SKILLS,
	MAX_PINNED_SKILLS,
	MIN_ACTIVE_SKILL_BODY_BYTES,
	resolveActiveSkillBodyByteLimit,
	type SkillLoadResult,
	type SkillSearchResult,
	type SkillSlotStatus,
	SkillVaultController,
	type SkillVaultControllerOptions,
	type SkillVaultStatus,
} from "./core/skill-vault.ts";
export type { SystemOneSteeringPlane } from "./core/steering/system-one-steering-plane.ts";
// Auth and model registry
export {
	type ApiKeyCredential,
	type AuthCredential,
	type AuthStatus,
	AuthStorage,
	type AuthStorageBackend,
	CredentialPersistenceError,
	FileAuthStorageBackend,
	InMemoryAuthStorageBackend,
	type OAuthCredential,
	type ProviderRefreshLease,
} from "./core/storage/auth-storage.ts";
// Config paths
export { getAgentDir, VERSION } from "./core/storage/runtime-config.ts";
export type { SystemOneProviderChoice } from "./core/system-one/access.ts";
export type { FileLister } from "./core/system-one/code-duplicates.ts";
export type { SystemOneController } from "./core/system-one/controller.ts";
export {
	type HookExecutionOptions,
	IntegrityHookCoordinator,
} from "./core/system-one/integrity-hooks.ts";
export {
	InMemoryValidationPolicyProvider,
	PolicyPackDigestMismatchError,
	PolicyPackValidationError,
	resolveVerifiedPolicyPack,
} from "./core/system-one/policy-pack.ts";
export type { SystemOneHostSource, SystemOneSessionSource } from "./core/system-one/session-source.ts";
export {
	createSessionWorkEvidenceJournal,
	readGoalWorkDiff,
	WORK_EVIDENCE_CUSTOM_TYPE,
} from "./core/system-one/session-work-diff.ts";
export {
	hasRepositoryOutcome,
	readWorkDiff,
	type WorkBaseline,
	type WorkDiff,
} from "./core/system-one/work-diff.ts";
export { POLICY_OWNED_RUNTIME_TOOL_NAMES } from "./core/tool-capability-policy.ts";
export {
	type AskQuestion,
	type AskQuestionAnswer,
	AskQuestionDialog,
	type AskQuestionStopReason,
	type AskQuestionToolDetails,
	type AskQuestionToolInput,
	type AskQuestionToolOptions,
	createAskQuestionToolDefinition,
} from "./core/tools/ask-question.ts";
// Tools
export {
	type BashOperations,
	type BashSpawnContext,
	type BashSpawnHook,
	type BashToolDetails,
	type BashToolInput,
	type BashToolOptions,
	createBashToolDefinition,
	createEditToolDefinition,
	createFileFailureRecoveryAuthority,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLocalBashOperations,
	createLsToolDefinition,
	createReadToolDefinition,
	createSecretStoreToolDefinition,
	createWriteToolDefinition,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type EditOperations,
	type EditToolDetails,
	type EditToolInput,
	type EditToolOptions,
	type FileContentReference,
	type FileFailureRecoveryAuthority,
	FileMutationIntentController,
	type FileMutationIntentControllerOptions,
	type FileMutationIntentOperations,
	type FileMutationKind,
	type FileMutationLease,
	type FileMutationPayloadReference,
	FileMutationPreflightError,
	type FileMutationPreflightFailureReason,
	type FilePathIdentity,
	type FilePathInspection,
	type FindOperations,
	type FindToolDetails,
	type FindToolInput,
	type FindToolOptions,
	formatMiddleOmissionMarker,
	formatSize,
	type GrepOperations,
	type GrepToolDetails,
	type GrepToolInput,
	type GrepToolOptions,
	type LsOperations,
	type LsToolDetails,
	type LsToolInput,
	type LsToolOptions,
	localEditOperations,
	normalizeFilePathIdentity,
	type OpenEditFile,
	type OpenEditFileInspection,
	type ReadOperations,
	type ReadToolDetails,
	type ReadToolInput,
	type ReadToolOptions,
	type SecretStoreStatus,
	type SecretStoreToolDetails,
	type SecretStoreToolInput,
	type SecretStoreToolOptions,
	type Tool,
	type ToolsOptions,
	type TruncationOptions,
	type TruncationResult,
	truncateHead,
	truncateKnownHeadTail,
	truncateLine,
	truncateMiddle,
	truncateTail,
	type WriteOperations,
	type WriteToolDetails,
	type WriteToolInput,
	type WriteToolOptions,
	withFileMutationQueue,
} from "./core/tools/index.ts";
export {
	createSkillVaultToolDefinition,
	type SkillToolDetails,
	type SkillToolInput,
} from "./core/tools/skill.ts";
// Skill-audit primitives — exported so extensions (e.g. continuous-learning) can reuse the native
// Jaccard overlap audit via `import { runSkillAudit } from "@caupulican/pi-adaptative"` instead of
// carrying a duplicate copy.
export {
	createSkillAuditTool,
	createSkillAuditToolDefinition,
	draftSecurityWarnings,
	jaccard,
	runSkillAudit,
	type SkillAuditInput,
	type SkillAuditReport,
	type SkillAuditToolDetails,
	type SkillSummary,
	safeAuditLabel,
	tokenize,
} from "./core/tools/skill-audit.ts";
export {
	createSkillifyTool,
	createSkillifyToolDefinition,
	type SkillifyInput,
	type SkillifyReport,
	type SkillifyToolDetails,
	type SkillifyToolOptions,
} from "./core/tools/skillify.ts";
export {
	hasProjectTrustInputs,
	type ProjectTrustDecision,
	ProjectTrustStore,
	resolveProjectTrust,
} from "./core/trust-manager.ts";
export type { AgentIdentity } from "./core/util/agent-identity.ts";
export {
	ACTIVE_TURN_TTL_MS,
	AUTO_RELOAD_COORDINATOR_TTL_MS,
	describeReloadSession,
	getPendingReloadBlockers,
	getReloadCoordinationDir,
	isReloadSessionProcessAlive,
	type PendingReloadBlockers,
	type ReloadBlockerOptions,
	type ReloadSessionRecord,
} from "./core/util/reload-blockers.ts";
export type { TimerSource } from "./core/util/timer-port.ts";
export type { WorktreeSyncEnginePorts } from "./core/worktree-sync/runtime.ts";
export { CiSessionResource } from "./host/ci/ci-session-resource.ts";
export {
	type HostEventSessionBinding,
	HostEventSessionResource,
	type HostEventSessionResourceOptions,
} from "./host/host-event-session-resource.ts";
export type { CapabilityEnvelope } from "./kernel/autonomy-contracts.ts";
export { createEventBus, type EventBus, type EventBusController } from "./kernel/event-bus.ts";
// Footer data provider (git branch + extension statuses - data not otherwise available to extensions)
export type { ReadonlyFooterDataProvider } from "./kernel/footer-data-contract.ts";
// Public Execution-Integrity Substrate SDK
export {
	canonicalJsonStringify,
	computePolicyPackDigest,
	computeSha256,
	type IntegrityAuditRecord,
	type IntegrityDecision,
	type IntegrityExtension,
	type IntegrityGateResult,
	type IntegrityHookContext,
	type IntegrityHookName,
	type IntegrityImpact,
	type IntegrityStateAdapter,
	type IntegrityValidationRequest,
	type IntegrityValidationResult,
	type IntegrityValidationStatus,
	type PolicyPackRef,
	type SemanticValidator,
	type ValidationPolicyPack,
	type ValidationPolicyPackQuestion,
	type ValidationPolicyPackStage,
	type ValidationPolicyProvider,
	validatePolicyPackStructure,
} from "./kernel/hooks.ts";
export {
	Agent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	convertToLlm,
	type ThinkingLevel,
} from "./kernel/index.ts";
// Compaction
export {
	type BranchPreparation,
	type BranchSummaryEntry,
	type BranchSummaryResult,
	buildSessionContext,
	type CollectEntriesResult,
	type CompactionEntry,
	type CompactionResult,
	CURRENT_SESSION_VERSION,
	type CustomEntry,
	type CustomMessageEntry,
	type CutPointResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	type FileEntry,
	type FileOperations,
	findCutPoint,
	findTurnStartIndex,
	type GenerateBranchSummaryOptions,
	generateBranchSummary,
	generateSummary,
	getLastAssistantUsage,
	getLatestCompactionEntry,
	type ModelChangeEntry,
	migrateSessionEntries,
	type NewSessionOptions,
	parseSessionEntries,
	prepareBranchEntries,
	type SessionContext,
	type SessionEntry,
	type SessionEntryBase,
	type SessionHeader,
	type SessionInfo,
	type SessionInfoEntry,
	SessionManager,
	type SessionMessageEntry,
	serializeConversation,
	shouldCompact,
	type ThinkingLevelChangeEntry,
} from "./kernel/node.ts";
export { PI_ORCHESTRATION_AGENT_ID_ENV } from "./kernel/process-identity.ts";
export { SessionMutationBusyError } from "./kernel/session/session-append-order.ts";
export { createSyntheticSourceInfo, type PathMetadata } from "./kernel/source-info.ts";
// Main entry point
export { type MainOptions, main } from "./main.ts";
// Run modes for programmatic SDK usage
export {
	InteractiveMode,
	type InteractiveModeOptions,
	type ModelInfo,
	type PrintModeOptions,
	RpcClient,
	type RpcClientOptions,
	type RpcCommand,
	type RpcEventListener,
	type RpcResponse,
	type RpcSessionState,
	runPrintMode,
	runRpcMode,
} from "./modes/index.ts";
// UI components for extensions
export {
	ArminComponent,
	AssistantMessageComponent,
	BashExecutionComponent,
	BorderedLoader,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomEditor,
	CustomMessageComponent,
	DynamicBorder,
	ExtensionEditorComponent,
	ExtensionInputComponent,
	ExtensionSelectorComponent,
	FooterComponent,
	keyHint,
	keyText,
	LoginDialogComponent,
	ModelSelectorComponent,
	OAuthSelectorComponent,
	type RenderDiffOptions,
	rawKeyHint,
	renderDiff,
	renderTitleBadge,
	renderToolTitle,
	SessionSelectorComponent,
	type SettingsCallbacks,
	type SettingsConfig,
	SettingsSelectorComponent,
	ShowImagesSelectorComponent,
	SkillInvocationMessageComponent,
	ThemeSelectorComponent,
	ThinkingSelectorComponent,
	TitleBadgeComponent,
	type TitleBadgeOptions,
	type TitleBadgeSegment,
	type TitleBadgeStatus,
	ToolExecutionComponent,
	type ToolExecutionOptions,
	ToolTitleComponent,
	type ToolTitleOptions,
	type ToolTitleSegment,
	type ToolTitleStatus,
	TreeSelectorComponent,
	titleBadge,
	toolTitle,
	truncateToVisualLines,
	UserMessageComponent,
	UserMessageSelectorComponent,
	type VisualTruncateResult,
} from "./modes/interactive/components/index.ts";
// Theme utilities for custom tools and extensions
export { initTheme } from "./presentation/theme/theme.ts";
export {
	getLanguageFromPath,
	getMarkdownTheme,
	getSelectListTheme,
	getSettingsListTheme,
	highlightCode,
	Theme,
	type ThemeColor,
} from "./presentation/theme-model.ts";
// Clipboard utilities
export { copyToClipboard } from "./utils/clipboard.ts";
export { parseFrontmatter, stripFrontmatter } from "./utils/frontmatter.ts";
export { convertToPng } from "./utils/image-convert.ts";
export { formatDimensionNote, type ResizedImage, resizeImage } from "./utils/image-resize.ts";
// Shell utilities
export { getShellConfig } from "./utils/shell.ts";
export {
	type AcquireWorkRunOptions,
	acquireWorkRun,
	assertPortablePathSegment,
	boundedWorkRetention,
	createWorkRunId,
	getProcessWorkRun,
	getWorkRoot,
	getWorkRunDir,
	getWorkTenantDir,
	PI_WORK_ROOT_ENV,
	pruneWorkTenant,
	type WorkRetentionOptions,
	type WorkRunLease,
} from "./utils/work-directory.ts";
