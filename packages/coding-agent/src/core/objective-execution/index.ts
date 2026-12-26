/**
 * Public Objective Execution Module Exports.
 */

export {
	CompletionCoordinator,
	type CompletionEvaluationContext,
	type CompletionEvaluationResult,
	type CompletionVerdict,
	type IndependentReviewerVerdict,
	type SemanticEnhancedFallbackPolicy,
} from "./completion-coordinator.ts";
export {
	buildDeliveryBundle,
	type DeliveryArtifact,
	type DeliveryBundle,
	type DeliveryTerminalStatus,
	type DeliveryVerificationRecord,
	type SideEffectReceipt,
	sideEffectDetail,
	sideEffectSucceeded,
} from "./delivery-bundle.ts";
export {
	createRepoGitDelivery,
	type DeliveryGitExecutor,
} from "./delivery-proof.ts";
export {
	GoalCompatibilityAdapter,
	type GoalCompatibilityAdapterDeps,
	type LegacyEvidence,
	type LegacyGoalStart,
	type LegacyRequirement,
	type LegacySatisfyRequirement,
} from "./goal-compatibility-adapter.ts";
export {
	CURRENT_GOAL_MIGRATION_VERSION,
	computeGoalStateDigest,
	GOAL_MIGRATION_SCHEMA_VERSION,
	GoalMigrationError,
	type GoalMigrationRecord,
	migrateGoalState,
} from "./goal-state-migration.ts";
export {
	type DisagreementTelemetryEvent,
	type ExecutionLoopMode,
	ObjectiveExecutionController,
	type ObjectiveExecutionControllerDeps,
} from "./objective-execution-controller.ts";
export {
	type DeliveryOwnershipBlock,
	hashFileContents,
	normalizeRepoRelativePath,
	ObjectiveMutationLedger,
	type OwnedPathDigest,
} from "./objective-mutation-ledger.ts";
export {
	completionFailuresToRepairWork,
	REPAIR_WORK_SCHEMA_VERSION,
	type RepairWork,
	type RepairWorkClass,
	RepairWorkValidationError,
	validateRepairWork,
} from "./objective-repair-work.ts";
export {
	OBJECTIVE_ROUTE_SCHEMA_VERSION,
	type ObjectiveRoute,
	type ObjectiveRouteName,
	ObjectiveRouteValidationError,
	type ObjectiveTerminalResult,
	routeToTerminal,
	VALID_OBJECTIVE_ROUTES,
	validateObjectiveRoute,
} from "./objective-route.ts";
export {
	composeObjectiveRoute,
	type RouteCompositionInput,
} from "./objective-route-policy.ts";
export {
	type BoundedCombinedStateProjection,
	type ObjectiveRouteProjection,
	projectBoundedCombinedState,
	projectObjectiveForRouting,
	type SemanticRouteJudgments,
} from "./objective-route-projector.ts";
export {
	ObjectiveStallDetector,
	type StallEvaluation,
	type StallTrackerState,
} from "./objective-stall-fingerprint.ts";
export {
	RepositoryMutationObserver,
	type RepositoryWorkEvidenceJournal,
	type RepositoryWorkEvidenceScope,
} from "./repository-mutation-observer.ts";
export {
	repairTaskId,
	SessionObjectiveRuntime,
	type SessionObjectiveRuntimeDeps,
} from "./session-objective-runtime.ts";
