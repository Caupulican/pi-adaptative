/**
 * L6 composition-root bootstrap binding all L0/L3 runtime ports before session or tool execution.
 * Imported once by `index.ts`, `core/sdk.ts`, `core/runtime-builder.ts`, and Vitest setup.
 */

import { commandFromToolArgs } from "../core/acquisition/acquisition-boundary.ts";
import { CAPABILITY_KIND_SUPPORT } from "../core/adaptive/capability-kind-support.ts";
import { createSupervision } from "../core/agent-session-composition.ts";
import { computeScriptFileHash } from "../core/automation/task-automation-hash.ts";
import { runBoundedCompletion } from "../core/autonomy/bounded-completion.ts";
import { isPathWithinEnvelope } from "../core/autonomy/envelope-enforcement.ts";
import { loadRepoTiersManifest } from "../core/autonomy/repo-tier-policy.ts";
import { isLocalTestOnDemandActive } from "../core/autonomy/test-execution-guard.ts";
import { loadAwayResources } from "../core/away-resources.ts";
import { botHomeOf, legacyBotSystemOneEvidenceDir } from "../core/bots/bot-home.ts";
import { parseScript } from "../core/codemode/parser.ts";
import { readCodeModeChangedPaths } from "../core/codemode/receipt.ts";
import { createFileArtifactStore } from "../core/context/context-artifacts.ts";
import { invalidateStoredContextOriginals } from "../core/context/context-gc.ts";
import { BoundedCompletionUsage } from "../core/cost/bounded-completion-usage.ts";
import {
	CompletionAccountingAdmissionError,
	CompletionResponseUsage,
	CompletionUsagePending,
} from "../core/cost/completion-response-usage.ts";
import { formatStatusCostSummary } from "../core/cost/cost-summary.ts";
import type { SessionSemanticUsageDelivery } from "../core/cost/semantic-usage-delivery.ts";
import {
	acknowledgeSummarySpend,
	cancelUndispatchedSummarySpend,
	markUndispatchedSummarySpend,
	readSummarySpendReceipt,
	requestSummarySpendRecovery,
} from "../core/cost/semantic-usage-journal.ts";
import {
	STRUCTURED_JUDGMENT_SUBMISSION_SCHEMA,
	StructuredLlmDecisionEngine,
} from "../core/decision/engines/structured-llm-engine.ts";
import { instructionFilePlaces } from "../core/delegation/worker-parent-ceiling.ts";
import { isWorkerReceiptAnchorCurrent } from "../core/delegation/worker-receipt-origin.ts";
import {
	commandReceiptFor,
	isWorkerStaticCheck,
	receiptAlias,
	workerCommandOutcome,
	workerCommandReceiptId,
} from "../core/delegation/worker-receipts.ts";
import { resolvedCheckReceipt } from "../core/delegation/worker-report.ts";
import { deriveWorkerTaskLabel } from "../core/delegation/worker-task-label.ts";
import { backgroundToolInvocationObservations } from "../core/execution/background-tool-task-controller.ts";
import { registerL3SessionRuntimePorts } from "../core/execution/runtime-ports.ts";
import {
	WORKER_FORBIDDEN_TOOLS,
	WORKER_LEAF_LANE_ONLY_FORBIDDEN_TOOLS,
} from "../core/execution/worker-tool-ceiling.ts";
import { decideWorkerTaskFit, WORKER_TASK_FIT_QUESTIONS } from "../core/expert-routing/worker-task-fit-exits.ts";
import { GoalLoopController, goalBudgetExhaustion } from "../core/goal-loop-controller.ts";
import { currentRequirementCheckEvidence, getTrustedRequirementEvidence } from "../core/goals/goal-acceptance.ts";
import { goalEvidenceObservation } from "../core/goals/requirement-coverage.ts";
import {
	currentGoalRequirements,
	hasCurrentCheckProvenance,
	hasCurrentWorkerGeneration,
} from "../core/goals/requirement-proof.ts";
import { producingCommand, pythonCallLanguage } from "../core/goals/session-goal-evidence.ts";
import { wordedNotice } from "../core/harness-notice.ts";
import { interfaceText } from "../core/language/interface-text.ts";
import { resolveCompactionEndFields } from "../core/models/compaction-support.ts";
import { runIsolatedTextCompletion } from "../core/models/isolated-text-completion.ts";
import { isLocalExecutionModel } from "../core/models/model-endpoint.ts";
import { ObjectiveExecutionInterruptedError } from "../core/objective-execution/current-objective-execution.ts";
import { compileDeliveryIntent } from "../core/objective-execution/delivery-intent.ts";
import { toolCallPushesGitAtCwd } from "../core/objective-execution/local-commit-delivery.ts";
import {
	outwardDraftStates,
	outwardOperationsDigest,
	ownerDraftView,
} from "../core/orchestration/agent-session-edge.ts";
import { usageDeltaFromProviderUsage } from "../core/orchestration/attempt-usage.ts";
import { CapabilityGatewayDeniedError } from "../core/orchestration/capability-gateway.ts";
import { isGoalEvidenceMirror } from "../core/orchestration/goal-evidence-mirror.ts";
import { sessionStorageRootsOfDir } from "../core/orchestration/orchestration-homes.ts";
import {
	ordinaryReportEligible,
	ordinaryWorkReviewGate,
	requiresOrdinaryReportReview,
	settleOrdinaryReporting,
} from "../core/orchestration/ordinary-work-policy.ts";
import { withSessionBundleAdmission } from "../core/orchestration/session-bundle-lifecycle.ts";
import { goalObjectiveId } from "../core/orchestration/work-state-projection.ts";
import { createSteerAwareWait } from "../core/pending-input-queue-controller.ts";
import { joinStepGaps } from "../core/plan/joins.ts";
import { clipBytes, planStepEvidence } from "../core/plan/plan-evidence.ts";
import { decideVote, voteFacts, voteStep } from "../core/plan/plan-vote-decision.ts";
import { normalizeOwnerRule } from "../core/project-rules/durable-owner-rules.ts";
import { emergencyStopPath } from "../core/provider-admission/emergency-stop.ts";
import { DefaultResourceLoader, type DefaultResourceLoaderOptions } from "../core/resource-loader.ts";
import { usageScope } from "../core/session-analytics.ts";
import { boundSessionTurnTime } from "../core/session-turn-time-bound.ts";
import { withinPlanRequestBound } from "../core/system-one/plan-request-bound.ts";
import { redactSecrets } from "../core/system-one/projector.ts";
import { noteDecisionTrace, traceJudgmentsFromEvaluation } from "../core/system-one/semantic-evaluation-ledger.ts";
import { formatContextFilesForPrompt } from "../core/system-prompt.ts";
import {
	optionalToolIntentFromAnswers,
	optionalToolRelationAsked,
	traceOptionalToolJudgments,
} from "../core/tool-applicability-gate.ts";
import { collectMutatedPaths } from "../core/tool-gate-controller.ts";
import { applyEditMatchPlanToSource, normalizeToLF, planEditsToNormalizedContent } from "../core/tools/edit-diff.ts";
import { defaultFffSearchBackend } from "../core/tools/fff-search-backend.ts";
import { resolveManagedSearchTool } from "../core/tools/managed-search-tool.ts";
import { parseToolOutputFidelity, toolOutputFidelityFromResult } from "../core/tools/tool-output-fidelity.ts";
import { entryTurnOrigin } from "../core/turn-origin.ts";
import { registerCodeModeScriptParser } from "../kernel/codemode-contracts.ts";
import {
	registerContextL2aRuntimePort,
	subscribeStoredContextOriginalInvalidation,
} from "../kernel/context-contracts.ts";
import { registerL2aPolicyRuntimePort } from "../kernel/l2a-policy-ports.ts";
import { registerL2bRuntimePort } from "../kernel/l2b-runtime-ports.ts";
import { registerUsageDeliveryRuntimePort } from "../kernel/usage-delivery-contracts.ts";
import "../presentation/theme/theme.ts";

let registered = false;

export function registerRuntimePorts(): void {
	if (registered) return;
	registered = true;
	registerCodeModeScriptParser(parseScript);
	registerUsageDeliveryRuntimePort({
		createBoundedCompletionUsage: (owner, route, budget, maxResponses, origin) =>
			new BoundedCompletionUsage(owner as SessionSemanticUsageDelivery, route, budget, maxResponses, origin),
		createCompletionResponseUsage: (owner, route, maxResponses, origin, spending) =>
			new CompletionResponseUsage(owner as SessionSemanticUsageDelivery, route, maxResponses, origin, spending),
		isCompletionAccountingAdmissionError: (error) => error instanceof CompletionAccountingAdmissionError,
		isCompletionUsagePending: (error) => error instanceof CompletionUsagePending,
		readSummarySpendReceipt,
		acknowledgeSummarySpend,
		cancelUndispatchedSummarySpend,
		requestSummarySpendRecovery,
		markUndispatchedSummarySpend,
	});
	registerContextL2aRuntimePort({
		wordedNotice: (reason, line, evidence, audience) =>
			wordedNotice(reason, (words) => line(words), evidence, audience),
		getInterfaceText: () => interfaceText(),
		entryTurnOrigin,
		isLocalExecutionModel,
		backgroundToolInvocationObservations,
		parseToolOutputFidelity,
		toolOutputFidelityFromResult,
	});
	registerL2aPolicyRuntimePort({
		runBoundedCompletion: (args) => runBoundedCompletion(args),
		isPathWithinEnvelope,
		loadRepoTiersManifest,
		isLocalTestOnDemandActive,
		normalizeOwnerRule,
		redactSecrets,
		withinPlanRequestBound,
		traceJudgmentsFromEvaluation,
		noteDecisionTrace,
		createStructuredLlmDecisionEngine: (modelRef, runner) => new StructuredLlmDecisionEngine(modelRef, runner),
		structuredJudgmentSubmissionSchema: STRUCTURED_JUDGMENT_SUBMISSION_SCHEMA,
		resolveCompactionEndFields,
	});
	registerL3SessionRuntimePorts({
		createDefaultResourceLoader: (options) => new DefaultResourceLoader(options as DefaultResourceLoaderOptions),
		loadAwayResources,
		usageScope,
		boundSessionTurnTime,
		createSupervision,
		createSteerAwareWait,
		formatContextFilesForPrompt,
		createGoalLoopController: (deps) => new GoalLoopController(deps),
		goalBudgetExhaustion,
		runIsolatedTextCompletion,
	});
	const workerForbiddenSet: ReadonlySet<string> = new Set([
		...WORKER_FORBIDDEN_TOOLS,
		...WORKER_LEAF_LANE_ONLY_FORBIDDEN_TOOLS,
	]);
	registerL2bRuntimePort({
		compileDeliveryIntent,
		isCapabilityGatewayDeniedError: (error) => error instanceof CapabilityGatewayDeniedError,
		usageDeltaFromProviderUsage,
		deriveWorkerTaskLabel,
		isWorkerReceiptAnchorCurrent,
		outwardDraftStates,
		outwardOperationsDigest,
		ownerDraftView: (state) => ownerDraftView(state as Parameters<typeof ownerDraftView>[0]),
		collectMutatedPaths,
		formatStatusCostSummary,
		emergencyStopPath,
		workerToolAdapterForbiddenNames: () => workerForbiddenSet,
		joinStepGaps,
		producingCommand,
		pythonCallLanguage,
		receiptAlias,
		workerCommandOutcome,
		workerCommandReceiptId,
		isWorkerStaticCheck,
		commandReceiptFor,
		resolvedCheckReceipt,
		legacyBotSystemOneEvidenceDir,
		botHomeOf,
		createFileArtifactStore,
		withSessionBundleAdmission,
		sessionStorageRootsOfDir,
		normalizeToLF,
		planEditsToNormalizedContent,
		applyEditMatchPlanToSource,
		capabilityKindSupport: () => Object.values(CAPABILITY_KIND_SUPPORT),
		currentRequirementCheckEvidence,
		getTrustedRequirementEvidence,
		goalEvidenceObservation,
		currentGoalRequirements,
		hasCurrentCheckProvenance,
		hasCurrentWorkerGeneration,
		isGoalEvidenceMirror,
		goalObjectiveId,
		optionalToolRelationAsked,
		optionalToolIntentFromAnswers,
		traceOptionalToolJudgments,
		readCodeModeChangedPaths,
		defaultFffSearchBackend: () => defaultFffSearchBackend,
		resolveManagedSearchTool,
		decideWorkerTaskFit,
		workerTaskFitQuestions: () => WORKER_TASK_FIT_QUESTIONS,
		createStageInterruptedError: (stage, reason) =>
			Object.assign(new ObjectiveExecutionInterruptedError(reason), { stage }),
		commandFromToolArgs,
		instructionFilePlaces,
		computeScriptFileHash,
		ordinaryReportEligible,
		ordinaryWorkReviewGate,
		requiresOrdinaryReportReview,
		settleOrdinaryReporting,
		clipBytes,
		planStepEvidence: (snapshot, plan, nodeId, outcome, reportOf) =>
			planStepEvidence(
				snapshot as Parameters<typeof planStepEvidence>[0],
				plan as Parameters<typeof planStepEvidence>[1],
				nodeId,
				outcome,
				reportOf as Parameters<typeof planStepEvidence>[4],
			),
		voteFacts,
		decideVote,
		voteStep,
		toolCallPushesGitAtCwd,
	});
	subscribeStoredContextOriginalInvalidation(invalidateStoredContextOriginals);
}

registerRuntimePorts();
