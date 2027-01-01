/** Root reflection cues and explicit durable learning; memory owns collection, and admitted effects use canonical storage. */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isFirstTokenEvent } from "@caupulican/pi-ai/event-stream";
import { ProviderResponseAccountScope, streamSimple } from "@caupulican/pi-ai/stream";
import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions, Usage } from "@caupulican/pi-ai/types";
import type { Agent } from "../kernel/agent.ts";
import { createAgentLoopContinuationState, runAgentLoop, startAgentProviderRequest } from "../kernel/agent-loop.ts";
import { assistantResultText, isAssistantCommentary } from "../kernel/assistant-answer.ts";
import type { LearningDecision } from "../kernel/autonomy-contracts.ts";
import type { SemanticDecisionEngine } from "../kernel/decision/engine.ts";
import type { AgentContext, AgentLoopConfig, AgentStreamOptions } from "../kernel/index.ts";
import { convertToLlm } from "../kernel/messages.ts";
import { resolveProviderRequestOptions, resolveRequestPreflightMaxTokens } from "../kernel/provider-request-planner.ts";
import { sealSystemPrompt } from "../kernel/sealed-directives.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import { boundedTextPreview } from "../kernel/text-preview.ts";
import type { AgentMessage, ThinkingLevel } from "../kernel/types.ts";
import { combineUsage, createEmptyUsage } from "../kernel/usage.ts";
import { isolatedReviewReasoning } from "./agent-session-agent-hooks.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "./agent-session-contracts.ts";
import { AUTONOMY_TELEMETRY_EVENT_TYPES, type AutonomyTelemetryEvent } from "./autonomy/telemetry-events.ts";
import { checkSkillEvolutionEligibility } from "./context/session-skill-policy.ts";
import type { Skill } from "./context/skills.ts";
import { sessionSemanticUsageOf } from "./cost/semantic-usage-delivery.ts";
import { DEFAULT_BOUNDED_SKILL_AUDIT_LIMITS, runSkillAuditViaPort } from "./execution/runtime-ports.ts";
import { isolatedValidationHook, recordIsolatedToolExecutionFailure } from "./isolated-completion-telemetry.ts";
import {
	type AutoLearnSettingsSource,
	isCurrentSessionReflectionEnabled,
	readAutoLearnPolicy,
} from "./learning/auto-learn-settings.ts";
import { applyAuditedSkillEvolution } from "./learning/evolution-application.ts";
import { EvolutionGate } from "./learning/evolution-gate.ts";
import {
	APPLY_WRITE_REFUSED_REASON_CODE,
	contradictionsForReflectionWrite,
	createLearningAuditId,
	describeReflectionWrite,
	getLearningAuditSnapshots,
	type LearningAuditAction,
	type LearningAuditRecord,
	rollbackPlanForReflectionWrite,
} from "./learning/learning-audit.ts";
import { type DurableChangeLayer, evaluateLearningDecision, learningDecision } from "./learning/learning-gate.ts";
import { LearningRollbackController } from "./learning/learning-rollback-controller.ts";
import { executeLearningInverse, type LearningExtensionInverse } from "./learning/learning-rollback-executor.ts";
import { type LearningApplicationGuard, LearningWriteJournal } from "./learning/learning-write-journal.ts";
import { type EvidenceReceipt, ObservationStore, observationKey } from "./learning/observation-store.ts";
import { locateOwnerQuote, OwnerEvidenceLedger, type OwnerTextRange } from "./learning/owner-evidence-ledger.ts";
import {
	type DemandSignals,
	decideDemand,
	parseReflectionWrites,
	ReflectionEngine,
	type ReflectionResult,
	type ReflectionWrite,
} from "./learning/reflection-engine.ts";
import {
	analyzeReflectionTurn,
	CORRECTION_SIGNAL,
	EXPLICIT_DURABLE_SIGNAL,
	type ReflectionTurnAnalysis,
} from "./learning/reflection-turn-analysis.ts";
import { prepareSkillPromotion } from "./learning/skill-promotion.ts";
import {
	type KnowledgeCollectionHost,
	type KnowledgeCollectionOutcome,
	type KnowledgeCollectionRuntime,
	KnowledgeCollector,
} from "./memory/knowledge-collector.ts";
import { SessionKnowledgeJudge } from "./memory/knowledge-judgment-runner.ts";
import type { MemoryManager } from "./memory/memory-manager.ts";
import { MemoryMutationOutcomeError } from "./memory/memory-mutation-outcome.ts";
import { createOwnerPreferenceProofMigration } from "./memory/owner-preference-proof-migration.ts";
import { prepareOwnerPreferenceAttestation } from "./memory/owner-reporting-admission.ts";
import {
	formatUserPreferenceScope,
	newUserPreferenceId,
	type UserPreferenceAdmissionRequest,
	type UserPreferenceAdmissionResult,
	type UserPreferenceCommitReference,
	type UserPreferenceCommitReport,
	type UserPreferenceLearningPort,
	type UserPreferenceMetadata,
} from "./memory/user-preference-metadata.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import { requestAuthOrThrow } from "./models/model-registry-contract.ts";
import type { SessionCapabilities } from "./orchestration/session-standing.ts";
import {
	createProviderLaneScope,
	providerLaneForIsolatedLaneKind,
	runInProviderLaneScope,
} from "./provider-admission/lane-context.ts";
import { DEFAULT_ISOLATED_LANE_KIND, isolatedProviderSession } from "./provider-session-identity.ts";
import { redactKnownSecrets } from "./security/secret-text.ts";
import type { MemorySystem, ResolvedLearningPolicySettings } from "./settings/settings-schema.ts";
import { classifyCustomEntryPersisted } from "./storage/session-entry-persistence.ts";
import { persistedSessionFile } from "./storage/session-snapshot.ts";
import type { ReportingRequirementClassifier } from "./system-one/reporting-requirement-admission.ts";
import type { ToolRecoveryLogger } from "./tool-recovery-logger.ts";
import { registerInFlightWork } from "./util/reload-blockers.ts";
import { runtimeGenerationAdmission } from "./util/runtime-generation-admission.ts";
import { isPlainRecord } from "./util/value-guards.ts";

export interface ReflectionControllerSettingsSource extends AutoLearnSettingsSource {
	getLearningPolicySettings(): ResolvedLearningPolicySettings;
	getMemorySystem(): MemorySystem;
	subscribeChanges(listener: () => void): () => void;
}
export interface ReflectionControllerDeps {
	getEvolutionEngine?(): SemanticDecisionEngine | undefined;
	getEvolutionUserKeys?(): Promise<readonly string[]> | readonly string[] | undefined;
	changeLearningExtension?: LearningExtensionInverse;
	getModel(): Model<Api> | undefined;
	getAgent(): Agent;
	isRawStreamSimple(): boolean;
	getModelRegistry(): ModelRegistry;
	getMemoryManager(): MemoryManager;
	getSettingsManager(): ReflectionControllerSettingsSource;
	getSessionManager(): SessionManager;
	observeLearningReceipt?(receipt: LearningAuditRecord): void;
	getReportingRequirementClassifier?(): ReportingRequirementClassifier | undefined;
	getOwnerPreferenceAttestations?():
		| import("./memory/owner-preference-attestations.ts").OwnerPreferenceAttestationStore
		| undefined;
	/** Monotone branch generation fences forward writes and inverses across navigation away and back. */
	getContextGeneration?(): number;
	getAgentDir(): string;
	readonly standing: Pick<SessionCapabilities, "ownsLearning">;
	isDisposed(): boolean;
	getReflectionSignal(): AbortSignal;
	archivePromotedSkill(name: string, expectedDigest?: string): boolean;
	refreshLiveSkills?(): void;
	emitAutonomyTelemetry(event: AutonomyTelemetryEvent): void;
	addSpawnedUsage(
		usage: Usage,
		opts?: { label?: string; sourceSessionId?: string; reportId?: string },
	): string | undefined;
	saveLearningDecisionSnapshot(decision: LearningDecision): string;
	resolveTextToolCallProtocol(model: Model<Api>): SimpleStreamOptions["textToolCallProtocol"];
	ensureModelReady(model: Model<Api>): Promise<void>;
	getCwd?(): string;
	getSkillsForAudit?(): readonly Skill[];
	warn?(message: string): void;
	getToolRecoveryLogger?(): ToolRecoveryLogger | undefined;
}
export interface GatedWriteOutcome {
	proposalId: string;
	kind: ReflectionWrite["kind"];
	layer: DurableChangeLayer;
	action: LearningAuditAction | "no_op";
	reasonCode: string;
	summary: string;
	partial?: boolean;
	detail?: string;
}
export const SKILL_OVERLAP_CONSOLIDATION_REASON_CODE = "skill_overlap_consolidation_proposed";
export const SKILL_AUDIT_UNAVAILABLE_REASON_CODE = "skill_audit_unavailable";
export const CURRENT_TURN_REFLECTION_CUSTOM_TYPE = "reflection_cue";
export const CURRENT_TURN_REFLECTION_STATE_CUSTOM_TYPE = "reflection_cue_state";
export const REFLECTION_TURN_TRIGGER_CUSTOM_TYPE = "reflection_turn_trigger";
export const KNOWLEDGE_COLLECTION_CUSTOM_TYPE = "knowledge_collection";
const MAX_CUE_EVIDENCE_SOURCES = 3;
const MAX_CUE_EVIDENCE_EXCERPT_CHARS = 100;
const MAX_CITATIONS_PER_WRITE = 16;
export type CurrentTurnReflectionTrigger = "root-turn" | Exclude<DemandSignals["trigger"], "none">;
export type ReflectionCueAttachOutcome = "attached" | "coalesced" | "replaced-stale" | "disabled" | "failed";
export interface CurrentTurnReflectionCueState {
	version: 1;
	revision: number;
	cueId: string;
	status: "pending" | "due" | "consumed" | "dismissed";
	triggers: CurrentTurnReflectionTrigger[];
	createdAt: string;
	updatedAt: string;
	activeRunToken?: string;
}
export interface CurrentTurnReflectionCuePlan {
	message: AgentMessage;
	isCurrent(): boolean;
	commit(): void;
}
const CURRENT_TURN_REFLECTION_CUE = [
	"Root reflection contract — this turn exists only to reflect on the work that just ended:",
	"- Decide now, in this turn, whether that completed work warrants durable learning.",
	"- When warranted, confront existing memory first, then use this root session's memory or skill tools now.",
	"- Route stable collaborator preferences to USER, compact hot facts to MEMORY, and reusable procedures to skills.",
	"- A USER preference write names its scope (global, or project for a choice tied to this repository), its basis (explicit only when the owner's own words ask for it; otherwise inferred), and evidence: owner source ids from the list below with a verbatim quote. Cite what the owner said, never text they pasted, a worker reported or a tool returned. A one-off instruction for the current task is not a preference.",
	"- Do not defer reflection, ask for a further turn, call an isolated completion, or launch a background learner or worker for it. This turn is the whole budget.",
	"- When nothing durable is warranted, say so in one short line and stop. Do not resume, restate, or extend the previous work.",
].join("\n");
const REFLECTION_TURN_PROMPT = "Reflection checkpoint: the unit of work above has ended.";
const REFLECTION_TURN_WORTHY_TRIGGERS = new Set<CurrentTurnReflectionTrigger>([
	"complex",
	"corrective",
	"durable",
	"session-end",
]);
const CURRENT_TURN_REFLECTION_TRIGGERS = new Set<CurrentTurnReflectionTrigger>([
	"root-turn",
	"complex",
	"corrective",
	"durable",
	"session-end",
]);
function parseCurrentTurnReflectionCueState(value: unknown): CurrentTurnReflectionCueState | undefined {
	if (!value || typeof value !== "object") return undefined;
	const candidate = value as Partial<CurrentTurnReflectionCueState>;
	if (
		candidate.version !== 1 ||
		typeof candidate.revision !== "number" ||
		!Number.isSafeInteger(candidate.revision) ||
		candidate.revision < 1 ||
		typeof candidate.cueId !== "string" ||
		(candidate.status !== "pending" &&
			candidate.status !== "due" &&
			candidate.status !== "consumed" &&
			candidate.status !== "dismissed") ||
		!Array.isArray(candidate.triggers) ||
		candidate.triggers.length === 0 ||
		candidate.triggers.some((trigger) => !CURRENT_TURN_REFLECTION_TRIGGERS.has(trigger)) ||
		typeof candidate.createdAt !== "string" ||
		typeof candidate.updatedAt !== "string" ||
		(candidate.activeRunToken !== undefined && typeof candidate.activeRunToken !== "string")
	)
		return undefined;
	return {
		version: 1,
		revision: candidate.revision,
		cueId: candidate.cueId,
		status: candidate.status,
		triggers: [...new Set(candidate.triggers)],
		createdAt: candidate.createdAt,
		updatedAt: candidate.updatedAt,
		...(candidate.activeRunToken ? { activeRunToken: candidate.activeRunToken } : {}),
	};
}
type PreparedWrite =
	| Exclude<ReflectionWrite, { kind: "promote_skill" }>
	| NonNullable<ReturnType<typeof prepareSkillPromotion>>;
interface ReflectionApplyResult {
	applied: boolean;
	/** Null explicitly prohibits the generic rollback fallback for incomplete effects. */
	rollback?: LearningAuditRecord["rollback"] | null;
	partial?: boolean;
	outcomeUnknown?: boolean;
	detail?: string;
}

export class ReflectionController {
	readonly userPreferenceLearning: UserPreferenceLearningPort;
	private readonly deps: ReflectionControllerDeps;
	private readonly unsubscribeSettingsChanges: () => void;
	private readonly emittedWarningCodes = new Set<string>();
	private cueStateCacheInitialized = false;
	private cueStateCache: CurrentTurnReflectionCueState | undefined;
	private activeRunToken: string | undefined;
	private isIcmMode(): boolean {
		return this.deps.getSettingsManager().getMemorySystem() === "icm";
	}
	private reflectionTurnInFlight = false;
	readonly ownerEvidence: OwnerEvidenceLedger;
	private readonly rollbacks: LearningRollbackController;
	private readonly writes: LearningWriteJournal;
	private readonly evolution: EvolutionGate;
	readonly assessEvolution: EvolutionGate["decide"] = async (proposal, signal) => {
		let keys: readonly string[] | undefined;
		try {
			keys = await this.deps.getEvolutionUserKeys?.();
		} catch {
			signal?.throwIfAborted();
			return {
				disposition: "refine",
				reasons: ["review_redaction_unavailable"],
				guidance: ["Retain the draft and retry review once the credential redactor is available."],
			};
		}
		return this.evolution.decide(proposal, signal, keys);
	};
	readonly applySkillEvolution = (
		input: Pick<
			Parameters<typeof applyAuditedSkillEvolution>[0],
			"baseline" | "update" | "proposalId" | "eligible" | "guard" | "apply"
		>,
	) =>
		applyAuditedSkillEvolution({
			...input,
			assess: this.assessEvolution,
			journal: this.writes,
			signal: this.deps.getReflectionSignal(),
			scope: {
				cwd: this.deps.getCwd?.() ?? this.deps.getSessionManager().getCwd(),
				agentDir: this.deps.getAgentDir(),
			},
		});
	private readonly applicationContext = new AsyncLocalStorage<{
		guard?: LearningApplicationGuard;
		explicit: boolean;
	}>();
	constructor(deps: ReflectionControllerDeps) {
		this.deps = deps;
		this.ownerEvidence = new OwnerEvidenceLedger({
			getSessionManager: deps.getSessionManager,
			warn: (message) => this.warnOnce("owner-evidence-persist-failed", message),
		});
		this.writes = new LearningWriteJournal(deps);
		this.evolution = new EvolutionGate(() => deps.getEvolutionEngine?.());
		this.userPreferenceLearning = {
			admit: (request) => this.admitUserPreference(request),
			settle: (reference, report) => this.settleUserPreference(reference, report),
		};
		this.rollbacks = new LearningRollbackController({
			getSessionManager: deps.getSessionManager,
			getContextGeneration: deps.getContextGeneration,
			isDisposed: deps.isDisposed,
			blocked: ({ kind }) => (this.isIcmMode() && kind.startsWith("memory_") ? "icm_memory_offline" : undefined),
			execute: (rollback, current) =>
				executeLearningInverse(
					rollback,
					{
						cwd: deps.getCwd?.() ?? deps.getSessionManager().getCwd(),
						agentDir: deps.getAgentDir(),
						extensionChange: deps.changeLearningExtension,
						current,
					},
					{
						apply: (write, signal, explicit) => this._applyReflectionWrite(write, signal, explicit),
						archivePromotedSkill: deps.archivePromotedSkill,
						refreshLiveSkills: deps.refreshLiveSkills,
					},
				),
			warn: deps.warn,
		});
		this.unsubscribeSettingsChanges = deps.getSettingsManager().subscribeChanges(() => {
			this.synchronizeCurrentTurnCueWithSettings();
		});
		this.synchronizeCurrentTurnCueWithSettings();
	}
	dispose(): void {
		this.invalidateCurrentTurnCueStateCache({ releaseActiveClaim: true });
		this.unsubscribeSettingsChanges();
	}
	isAutomaticReflectionEnabled(): boolean {
		if (this.isIcmMode()) return false;
		return (
			isCurrentSessionReflectionEnabled(readAutoLearnPolicy(this.deps.getSettingsManager()).autoLearn) &&
			this.deps.standing.ownsLearning &&
			!this.deps.isDisposed()
		);
	}
	getCurrentTurnCueState(): CurrentTurnReflectionCueState | undefined {
		if (this.cueStateCacheInitialized) return this.cueStateCache;
		const sessionManager = this.deps.getSessionManager();
		let fromId: string | undefined;
		while (true) {
			const entry = sessionManager.getLatestCustomEntryOnBranch(CURRENT_TURN_REFLECTION_STATE_CUSTOM_TYPE, fromId);
			if (!entry) break;
			const state = parseCurrentTurnReflectionCueState(entry.data);
			if (state) {
				this.cueStateCache = state;
				break;
			}
			if (!entry.parentId) break;
			fromId = entry.parentId;
		}
		this.cueStateCacheInitialized = true;
		return this.cueStateCache;
	}
	private ownsLiveClaim(current: CurrentTurnReflectionCueState | undefined): boolean {
		if (!current) return false;
		if (current.status === "pending" || current.status === "due") return true;
		return (
			current.status === "consumed" && !!current.activeRunToken && current.activeRunToken === this.activeRunToken
		);
	}
	invalidateCurrentTurnCueStateCache(options: { releaseActiveClaim?: boolean } = {}): void {
		if (options.releaseActiveClaim) this.activeRunToken = undefined;
		this.cueStateCacheInitialized = false;
		this.cueStateCache = undefined;
		this.ownerEvidence.invalidate();
		this.writes.recover();
	}
	captureLearningContext(): LearningApplicationGuard {
		this.writes.recover();
		return this.writes.capture();
	}
	createKnowledgeHost(runtime: KnowledgeCollectionRuntime): KnowledgeCollectionHost {
		const judge = new SessionKnowledgeJudge({
			model: () => {
				const configured = readAutoLearnPolicy(this.deps.getSettingsManager()).autoLearn.model;
				return runtime.models.resolveModel(configured === "active" ? undefined : configured);
			},
			usageOwner: () => sessionSemanticUsageOf(this.deps.getSessionManager()),
			autoLearn: () => readAutoLearnPolicy(this.deps.getSettingsManager()).autoLearn,
			maxEstimatedUsd: (model) => runtime.maxEstimatedUsd(model),
			billing: this.deps.getModelRegistry(),
			runIsolatedCompletion: (options) => this.runIsolatedCompletion(options),
		});
		// One selection, re-read on every call: a bound System One always wins and never falls back.
		const engine = () => runtime.engine() ?? judge.engine();
		return {
			time: runtime.time,
			evidence: () => this.ownerEvidence,
			engine,
			explicitRequest: (selected) => judge.explicitRequest(selected),
			captureGuard: () => this.captureLearningContext(),
			hasUsageReceipt: (requestId) =>
				sessionSemanticUsageOf(this.deps.getSessionManager()).hasUsageReceipt(requestId),
			ephemeral: () => !persistedSessionFile(this.deps.getSessionManager()),
			createCollector: (binding) => {
				const manager = this.deps.getSessionManager();
				if (!persistedSessionFile(manager)) {
					if (readAutoLearnPolicy(this.deps.getSettingsManager()).autoLearn.enabled)
						this.warnOnce(
							"knowledge-ephemeral-session",
							"Automatic knowledge collection requires a persisted session; no collection requests will start.",
						);
					return undefined;
				}
				const sessionId = manager.getSessionId();
				let terminalAttempt:
					| {
							outcome: KnowledgeCollectionOutcome;
							fromEntryCount: number;
							appendAttempted: boolean;
							entryId?: string;
					  }
					| undefined;
				return new KnowledgeCollector({
					...binding,
					...runtime,
					engine,
					billing: this.deps.getModelRegistry(),
					evidence: this.ownerEvidence,
					settings: this.deps.getSettingsManager(),
					usageOwner: sessionSemanticUsageOf(manager),
					captureGuard: () => this.captureLearningContext(),
					runIsolatedCompletion: (options) => this.runIsolatedCompletion(options),
					warn: (message) => this.deps.warn?.(message),
					durable: () => manager.hasDurableSessionFile(),
					// Fires once, on the transition: a persisted entry of the collector's own terminal handoff must not re-arm it.
					subscribeDurability: (listener) => {
						let durable = manager.hasDurableSessionFile();
						return manager.onEntriesPersisted(() => {
							if (durable) return;
							durable = manager.hasDurableSessionFile();
							if (durable) listener();
						});
					},
					onTerminal: (outcome, _handoff, changes) => {
						let failure: unknown;
						try {
							if (manager.getSessionId() !== sessionId)
								throw new Error("The original knowledge-collection session identity changed.");
							terminalAttempt ??= {
								outcome: structuredClone(outcome),
								fromEntryCount: manager.getEntryCount(),
								appendAttempted: false,
							};
							if (!isDeepStrictEqual(terminalAttempt.outcome, outcome))
								throw new Error("Knowledge collection terminal identity conflicts with its retained outcome.");
							const data = { version: 1, sessionId, outcome: terminalAttempt.outcome };
							if (!terminalAttempt.entryId && terminalAttempt.appendAttempted) {
								if (manager.getEntryCount() - terminalAttempt.fromEntryCount > 128)
									throw new Error("Knowledge terminal append recovery exceeded its bounded suffix.");
								terminalAttempt.entryId = manager
									.getEntriesSince(terminalAttempt.fromEntryCount)
									.find(
										(entry) =>
											entry.type === "custom" &&
											entry.customType === KNOWLEDGE_COLLECTION_CUSTOM_TYPE &&
											isPlainRecord(entry.data) &&
											isPlainRecord(entry.data.outcome) &&
											entry.data.outcome.id === outcome.id,
									)?.id;
							}
							if (!terminalAttempt.entryId) {
								terminalAttempt.appendAttempted = true;
								terminalAttempt.entryId = manager.appendCustomEntry(KNOWLEDGE_COLLECTION_CUSTOM_TYPE, data);
							}
							const id = terminalAttempt.entryId;
							const previous = manager.getEntry(id);
							if (previous?.type !== "custom" || !isDeepStrictEqual(previous.data, data))
								throw new Error("Knowledge collection terminal does not match its retained entry.");
							if (
								classifyCustomEntryPersisted(manager, id, KNOWLEDGE_COLLECTION_CUSTOM_TYPE, (v) =>
									isDeepStrictEqual(v, data),
								) !== "persisted"
							)
								throw new Error("Knowledge collection terminal is not yet physically retained.");
						} catch (error) {
							failure = error;
						}
						const handoff =
							failure === undefined
								? { retained: true }
								: {
										retained: false,
										reason: boundedTextPreview(
											failure instanceof Error ? failure.message : String(failure),
											400,
										),
									};
						try {
							runtime.onTerminal(outcome, handoff, changes);
						} catch (error) {
							failure =
								failure === undefined
									? error
									: new AggregateError([failure, error], "Knowledge terminal delivery failed");
						}
						if (failure !== undefined) throw failure;
						terminalAttempt = undefined;
					},
				});
			},
		};
	}
	private persistCurrentTurnCueState(state: CurrentTurnReflectionCueState): void {
		this.deps.getSessionManager().appendCustomEntry(CURRENT_TURN_REFLECTION_STATE_CUSTOM_TYPE, state);
		this.cueStateCache = state;
		this.cueStateCacheInitialized = true;
	}
	private warnOnce(code: string, message: string): void {
		if (this.emittedWarningCodes.has(code)) return;
		this.emittedWarningCodes.add(code);
		try {
			this.deps.warn?.(message);
		} catch {}
	}
	private dismissCurrentTurnCue(): void {
		const current = this.getCurrentTurnCueState();
		if (!current || !this.ownsLiveClaim(current)) return;
		try {
			this.persistCurrentTurnCueState({
				...current,
				revision: current.revision + 1,
				status: "dismissed",
				activeRunToken: undefined,
				updatedAt: new Date().toISOString(),
			});
		} catch {
		} finally {
			this.activeRunToken = undefined;
		}
	}
	private synchronizeCurrentTurnCueWithSettings(): boolean {
		if (this.isAutomaticReflectionEnabled()) return true;
		this.dismissCurrentTurnCue();
		return false;
	}
	private attachCurrentTurnCue(
		trigger: CurrentTurnReflectionTrigger,
		options: { readyForDelivery: boolean },
	): ReflectionCueAttachOutcome {
		if (!this.synchronizeCurrentTurnCueWithSettings()) return "disabled";
		try {
			const current = this.getCurrentTurnCueState();
			const updatedAt = new Date().toISOString();
			if (current?.status === "pending" || current?.status === "due") {
				const status = current.status === "due" || options.readyForDelivery ? "due" : "pending";
				const alreadyHasTrigger = current.triggers.includes(trigger);
				if (alreadyHasTrigger && status === current.status) return "coalesced";
				const triggers = alreadyHasTrigger ? current.triggers : [...current.triggers, trigger];
				this.persistCurrentTurnCueState({
					...current,
					revision: current.revision + 1,
					status,
					triggers,
					updatedAt,
				});
				return alreadyHasTrigger ? "coalesced" : "attached";
			}
			this.persistCurrentTurnCueState({
				version: 1,
				revision: 1,
				cueId: randomUUID(),
				status: options.readyForDelivery ? "due" : "pending",
				triggers: [trigger],
				createdAt: updatedAt,
				updatedAt,
			});
			return "attached";
		} catch {
			this.warnOnce(
				"cue-attach-failed",
				"Automatic reflection cue persistence failed; durable learning was not claimed.",
			);
			return "failed";
		}
	}
	queueCurrentTurnCue(trigger: CurrentTurnReflectionTrigger): boolean {
		if (this.reflectionTurnInFlight) return false;
		const outcome = this.attachCurrentTurnCue(trigger, { readyForDelivery: true });
		return outcome === "attached" || outcome === "replaced-stale";
	}
	beginDueReflectionTurn(): string | undefined {
		if (this.reflectionTurnInFlight || !this.synchronizeCurrentTurnCueWithSettings()) return undefined;
		const current = this.getCurrentTurnCueState();
		if (current?.status !== "due") return undefined;
		if (!current.triggers.some((trigger) => REFLECTION_TURN_WORTHY_TRIGGERS.has(trigger))) return undefined;
		this.reflectionTurnInFlight = true;
		return REFLECTION_TURN_PROMPT;
	}
	endReflectionTurn(): void {
		this.reflectionTurnInFlight = false;
	}
	queueExternalRootTurnCue(): ReflectionCueAttachOutcome {
		if (!this.synchronizeCurrentTurnCueWithSettings()) return "disabled";
		return this.attachCurrentTurnCue("root-turn", { readyForDelivery: false });
	}
	previewCurrentTurnCue(): CurrentTurnReflectionCuePlan | undefined {
		const current = this.getCurrentTurnCueState();
		if (!current || !this.isAutomaticReflectionEnabled() || current.status !== "due" || !this.reflectionTurnInFlight)
			return undefined;
		const { cueId, revision, status: expectedStatus, activeRunToken: expectedRunToken } = current;
		const message: AgentMessage = {
			role: "custom",
			customType: CURRENT_TURN_REFLECTION_CUSTOM_TYPE,
			// Must be block-array content (routed to `passThrough`, wire-only); string content persists durably in history.
			content: [
				{
					type: "text",
					text: `${CURRENT_TURN_REFLECTION_CUE}\n- Pending evidence classes: ${current.triggers.join(", ")}.${this.describeOwnerEvidenceForCue()}`,
				},
			],
			display: false,
			details: {
				version: 1,
				scope: "root-completed-work",
				automaticProviderRequests: 0,
				cueId,
				triggers: current.triggers,
			},
			// Use cue state's `updatedAt` (not `Date.now()`) so unchanged cues stay byte-identical for prefix caching.
			timestamp: new Date(current.updatedAt).getTime(),
		};
		const isCurrent = (): boolean => {
			const latest = this.getCurrentTurnCueState();
			return (
				this.isAutomaticReflectionEnabled() &&
				latest?.status === expectedStatus &&
				latest.cueId === cueId &&
				latest.revision === revision &&
				latest.activeRunToken === expectedRunToken
			);
		};
		return {
			message,
			isCurrent,
			commit: () => {
				if (!isCurrent()) throw new Error("Reflection cue changed before provider-plan commit");
				const latest = this.getCurrentTurnCueState();
				if (!latest) throw new Error("Reflection cue disappeared before provider-plan commit");
				const activeRunToken = randomUUID();
				this.persistCurrentTurnCueState({
					...latest,
					revision: latest.revision + 1,
					status: "consumed",
					activeRunToken,
					updatedAt: new Date().toISOString(),
				});
				this.activeRunToken = activeRunToken;
			},
		};
	}
	finishCurrentTurnCue(_messages: AgentMessage[], options: { willRetry: boolean }): void {
		if (!options.willRetry) this.ownerEvidence.endOwnerTurn();
		if (!this.synchronizeCurrentTurnCueWithSettings()) return;
		const current = this.getCurrentTurnCueState();
		if (current?.status === "pending") {
			if (options.willRetry) return;
			try {
				this.persistCurrentTurnCueState({
					...current,
					revision: current.revision + 1,
					status: "due",
					updatedAt: new Date().toISOString(),
				});
			} catch {
				this.warnOnce(
					"cue-promotion-failed",
					"Automatic reflection cue could not be marked deliverable; its durable claim will expire safely.",
				);
			}
			return;
		}
		if (current?.status !== "consumed" || !current.activeRunToken || current.activeRunToken !== this.activeRunToken)
			return;
		if (options.willRetry) {
			try {
				this.persistCurrentTurnCueState({
					...current,
					revision: current.revision + 1,
					status: "due",
					activeRunToken: undefined,
					triggers: current.triggers,
					updatedAt: new Date().toISOString(),
				});
				this.activeRunToken = undefined;
			} catch {
				this.warnOnce(
					"cue-retry-failed",
					"Automatic reflection cue retry persistence failed; any durable claim will expire safely.",
				);
			}
			return;
		}
		try {
			this.persistCurrentTurnCueState({
				...current,
				revision: current.revision + 1,
				activeRunToken: undefined,
				updatedAt: new Date().toISOString(),
			});
			this.activeRunToken = undefined;
		} catch {
			this.warnOnce(
				"cue-finish-failed",
				"Automatic reflection cue completion persistence failed; any durable claim will expire safely.",
			);
		}
	}
	private observeLearningDecision(
		decision: LearningDecision,
		layer: DurableChangeLayer,
		guard: LearningApplicationGuard,
	): void {
		if (guard()) return;
		try {
			this.deps.saveLearningDecisionSnapshot(decision);
			if (guard()) return;
			this.deps.emitAutonomyTelemetry({
				type: AUTONOMY_TELEMETRY_EVENT_TYPES.learningDecision,
				timestamp: new Date().toISOString(),
				payload: {
					kind: decision.kind,
					reasonCode: decision.reasonCode,
					layer,
					confidence: decision.confidence,
					requiresApproval: decision.requiresApproval,
				},
			});
		} catch {
			this.warnOnce(
				"learning-observer-failed",
				"A learning decision observer failed. The audit retains the write outcome.",
			);
		}
		// G8: approval requests carry codes/layer only; proposal text stays in the audit snapshot.
		if (decision.requiresApproval && !guard()) {
			try {
				this.deps.emitAutonomyTelemetry({
					type: AUTONOMY_TELEMETRY_EVENT_TYPES.approvalRequest,
					timestamp: new Date().toISOString(),
					payload: { kind: decision.kind, reasonCode: decision.reasonCode, layer },
				});
			} catch {
				this.warnOnce(
					"learning-approval-observer-failed",
					"A learning approval observer failed; the proposal audit was retained.",
				);
			}
		}
	}
	markOwnerInput(message: AgentMessage, originalText: string, pasted?: readonly OwnerTextRange[]): void {
		this.ownerEvidence.markOwnerInput(message, originalText, pasted);
	}
	noteOwnerInputPersisted(message: AgentMessage, entryId: string | undefined): void {
		this.ownerEvidence.noteOwnerInputPersisted(message, entryId);
	}
	private describeOwnerEvidenceForCue(): string {
		const recent = this.ownerEvidence.listOwnerEvidence().slice(-MAX_CUE_EVIDENCE_SOURCES);
		if (recent.length === 0) return "";
		const lines = recent.map((entry) => {
			const excerpt = redactKnownSecrets(entry.text).replace(/\s+/g, " ").trim();
			const shown =
				excerpt.length > MAX_CUE_EVIDENCE_EXCERPT_CHARS
					? `${excerpt.slice(0, MAX_CUE_EVIDENCE_EXCERPT_CHARS - 1)}…`
					: excerpt;
			return `  ${entry.sourceId}: «${shown}»`;
		});
		return `\n- Owner evidence sources this session (cite by id; quote verbatim):\n${lines.join("\n")}`;
	}
	async admitUserPreference(request: UserPreferenceAdmissionRequest): Promise<UserPreferenceAdmissionResult> {
		const guard = this.applicationContext.getStore()?.guard ?? this.captureLearningContext();
		const contextFailure = guard();
		if (contextFailure)
			return {
				outcome: "candidate",
				reasonCode: contextFailure,
				message: "The originating learning context is no longer active.",
			};
		if (this.isIcmMode())
			return {
				outcome: "candidate",
				reasonCode: "icm_memory_offline",
				message: "Legacy preference admission is offline in ICM.",
			};
		const settingsManager = this.deps.getSettingsManager();
		const policy = settingsManager.getLearningPolicySettings();
		const autoLearn = readAutoLearnPolicy(settingsManager).autoLearn;
		const store = ObservationStore.forAgentDir(this.deps.getAgentDir());
		const existingMeta = request.existing?.metadata;
		const id = existingMeta?.id ?? newUserPreferenceId(request.text || request.existing?.text || "", request.scope);
		// Freshness fence advances only from committed `evidenceAt` so failed corrections stay retryable.
		const fenceAt = existingMeta?.evidenceAt;
		const ledger = new Map(this.ownerEvidence.listOwnerEvidence().map((entry) => [entry.sourceId, entry]));
		const counted: EvidenceReceipt[] = [];
		const notes: string[] = [];
		let explicitVerified = false;
		for (const citation of request.evidence.slice(0, MAX_CITATIONS_PER_WRITE)) {
			const entry = ledger.get(citation.source);
			if (!entry) {
				notes.push(`${citation.source}: not an owner source of this session`);
				continue;
			}
			if (citation.quote === undefined) {
				notes.push(`${citation.source}: no cited span`);
				continue;
			}
			const location = locateOwnerQuote(entry, citation.quote);
			if (!location.found) {
				notes.push(`${citation.source}: quote not found in the owner's words`);
				continue;
			}
			if (location.shown) {
				notes.push(`${citation.source}: quote is text the owner showed, not stated`);
				continue;
			}
			if (fenceAt !== undefined && entry.createdAt <= fenceAt) {
				notes.push(`${citation.source}: predates the evidence that set the current preference (replay)`);
				continue;
			}
			if (!counted.some((receipt) => receipt.source === citation.source))
				counted.push({ source: citation.source, at: entry.createdAt });
			if (
				EXPLICIT_DURABLE_SIGNAL.test(location.sentence) ||
				CORRECTION_SIGNAL.test(location.sentence) ||
				EXPLICIT_DURABLE_SIGNAL.test(location.stated) ||
				CORRECTION_SIGNAL.test(location.stated)
			)
				explicitVerified = true;
			else
				notes.push(`${citation.source}: the owner's sentence carries no explicit preference or correction wording`);
		}
		if (request.basis === "explicit" && this.applicationContext.getStore()?.explicit) explicitVerified = true;
		const basis: "explicit" | "inferred" = request.basis === "explicit" && explicitVerified ? "explicit" : "inferred";
		if (request.basis === "explicit" && !explicitVerified)
			notes.push("explicit basis unverified; treated as inferred");
		const scopeKey = formatUserPreferenceScope(request.scope);
		const valueText = request.text.toLowerCase().replace(/\s+/g, " ").trim();
		const valueKey = observationKey("user-preference", `${scopeKey}\0${valueText}`);
		let supporting: EvidenceReceipt[] = counted;
		if (request.action !== "remove" && valueText.length > 0) {
			try {
				supporting = store.recordEvidenceReceipts(valueKey, counted);
			} catch {
				supporting = counted;
			}
			// Receipts predating the current fence supported a superseded value and cannot corroborate rollback.
			if (fenceAt !== undefined) supporting = supporting.filter((receipt) => receipt.at > fenceAt);
		}
		const sources = supporting.map((receipt) => receipt.source);
		const observations = sources.length;
		const revision = (existingMeta?.revision ?? 0) + 1;
		const summary = `${request.action} USER preference: ${request.text || request.existing?.text || ""}`;
		const proposalId = `user-pref-${id}-r${revision}`;
		const protectedExisting =
			request.existing !== undefined && (existingMeta === undefined || existingMeta.basis === "explicit");
		const proposal = (reasonCode: string, confidence: number): LearningDecision => ({
			kind: "proposal",
			reasonCode,
			confidence,
			summary: summary.slice(0, 240),
			requiresApproval: false,
		});
		let decision: LearningDecision;
		if (basis === "inferred" && protectedExisting) {
			decision = proposal("inferred_cannot_override_explicit", policy.reflectionSourceConfidence);
		} else if (basis === "explicit") {
			decision = {
				kind: "apply",
				reasonCode: "explicit_owner_preference",
				confidence: 100,
				summary: summary.slice(0, 240),
				requiresApproval: false,
			};
		} else if (!policy.enabled || !autoLearn.enabled) {
			decision = proposal("learning_disabled", policy.reflectionSourceConfidence);
		} else {
			decision = evaluateLearningDecision({
				proposal: {
					id: proposalId,
					layer: "memory",
					summary,
					evidenceIds: sources,
					rollbackPlan: "Restore the previous USER.md line, or remove the added one.",
				},
				confidence: policy.reflectionSourceConfidence,
				observations,
				contradictions: request.existing ? 1 : 0,
				// An inferred pattern needs two independent owner observations, whatever the generic floor.
				settings: { ...policy, minObservations: Math.max(2, policy.minObservations), requireEvidence: true },
			});
			// The generic gate asks the operator; here an ineligible inferred write stays a durable candidate.
			decision = { ...decision, requiresApproval: false };
		}
		const applied = decision.kind === "apply";
		const evidenceAt = supporting
			.map((receipt) => receipt.at)
			.sort()
			.at(-1);
		const metadata: UserPreferenceMetadata = {
			id,
			scope: request.scope,
			basis,
			observations,
			revision,
			sources,
			...(evidenceAt ? { evidenceAt } : {}),
		};
		const ownerPreference = await prepareOwnerPreferenceAttestation({
			text: request.text,
			metadata,
			removed: request.action === "remove",
			store: this.deps.getOwnerPreferenceAttestations?.(),
			classify: applied ? this.deps.getReportingRequirementClassifier?.() : undefined,
			guard,
			signal: this.deps.getReflectionSignal(),
		});
		const changed = guard();
		if (changed)
			return { outcome: "candidate", reasonCode: changed, message: "The originating learning context changed." };
		const auditSummary =
			`${summary} [${basis}; ${observations} source${observations === 1 ? "" : "s"}${notes.length > 0 ? `; ${notes.join("; ")}` : ""}`.slice(
				0,
				600,
			);
		const auditId = createLearningAuditId();
		const audit = (
			action: "apply" | "apply_failed" | "propose",
			reasonCode: string,
			withRollback: boolean,
		): LearningAuditRecord => ({
			id: auditId,
			ownerPreference,
			proposalId,
			layer: "memory",
			action,
			summary: auditSummary,
			reasonCode,
			decision,
			rollback: withRollback
				? request.action === "remove"
					? {
							kind: "memory_add",
							previous: request.existing?.text,
							previousTarget: "user",
							instructions: "Re-add the removed USER.md preference line.",
						}
					: request.existing
						? {
								kind: "memory_restore",
								target: request.text,
								previous: request.existing.text,
								instructions: "Replace the new USER.md preference with the line it superseded.",
							}
						: {
								kind: "memory_remove",
								target: request.text,
								instructions: "Remove the added USER.md preference line.",
							}
				: undefined,
			createdAt: new Date().toISOString(),
		});
		if (!applied) {
			const record = audit("propose", decision.reasonCode, false);
			const ticket = this.writes.begin(guard, record);
			if (ticket) this.writes.settle(ticket, record);
			this.observeLearningDecision(decision, "memory", guard);
			return {
				outcome: "candidate",
				reasonCode: decision.reasonCode,
				message: `${basis} basis, ${observations} independent owner source${observations === 1 ? "" : "s"}${notes.length > 0 ? `; ${notes.join("; ")}` : ""}.`,
			};
		}
		const ticket = this.writes.begin(guard, audit("apply", decision.reasonCode, true));
		if (!ticket)
			return {
				outcome: "candidate",
				reasonCode: guard() ?? "learning_journal_unavailable",
				message: "The preference was not admitted because its audit obligation could not be retained.",
			};
		// Publish once from the actual storage result; never claim apply before bytes land.
		const reference = { id: ticket.id, data: this.writes.reference(ticket) };
		let frozenReport: UserPreferenceCommitReport | undefined;
		let observed = false;
		const commit = (report: UserPreferenceCommitReport): void => {
			frozenReport ??= { ...report, settledAt: report.settledAt ?? new Date().toISOString() };
			this.settleUserPreference(reference, frozenReport);
			if (!observed) {
				observed = true;
				this.observeLearningDecision(decision, "memory", guard);
			}
		};
		return { outcome: "apply", metadata, reasonCode: decision.reasonCode, reference, commit };
	}
	private settleUserPreference(reference: UserPreferenceCommitReference, report: UserPreferenceCommitReport): boolean {
		if (
			!reference.data ||
			typeof reference.data !== "object" ||
			!("id" in reference.data) ||
			reference.data.id !== reference.id
		)
			return false;
		return this.writes.acceptExternal(reference.data, (planned) => ({
			...planned,
			action: report.persisted ? "apply" : "apply_failed",
			reasonCode: report.persisted
				? planned.reasonCode
				: report.outcome === "unknown"
					? "outcome_unknown"
					: report.outcome === "partial"
						? "partial_apply"
						: APPLY_WRITE_REFUSED_REASON_CODE,
			rollback: report.persisted ? planned.rollback : undefined,
			summary:
				!report.persisted && report.outcome
					? `${planned.summary} — ${report.error.slice(0, 600)}`
					: planned.summary,
			createdAt: report.settledAt ?? planned.createdAt,
		}));
	}
	analyzeCompletedTurn(messages: AgentMessage[]): ReflectionTurnAnalysis {
		return analyzeReflectionTurn(
			messages,
			readAutoLearnPolicy(this.deps.getSettingsManager()).autoLearn.complexTaskToolCalls,
		);
	}
	async runIsolatedCompletion(opts: IsolatedCompletionOptions): Promise<IsolatedCompletionResult> {
		const ownerId = this.deps.getSessionManager().getSessionId();
		const runtimeLease = await runtimeGenerationAdmission(this.deps.getAgentDir()).admitWork({
			kind: "isolated-completion",
			label: opts.laneKind ?? DEFAULT_ISOLATED_LANE_KIND,
			signal: opts.signal
				? AbortSignal.any([opts.signal, this.deps.getReflectionSignal()])
				: this.deps.getReflectionSignal(),
		});
		try {
			runtimeLease.assertCurrent();
			const scope = createProviderLaneScope(providerLaneForIsolatedLaneKind(opts.laneKind));
			const result = await runInProviderLaneScope(scope, () => this.runIsolatedCompletionInLane(opts, ownerId));
			return scope.refusal && result.stopReason === "error" ? { ...result, providerRefusal: scope.refusal } : result;
		} finally {
			runtimeLease.release();
		}
	}
	private async runIsolatedCompletionInLane(
		opts: IsolatedCompletionOptions,
		ownerId: string,
	): Promise<IsolatedCompletionResult> {
		if (opts.maxTurns !== undefined && (!Number.isSafeInteger(opts.maxTurns) || opts.maxTurns <= 0))
			throw new Error("runIsolatedCompletion: maxTurns must be a positive safe integer when provided");
		const model = opts.model ?? this.deps.getModel();
		if (!model) throw new Error("runIsolatedCompletion: no model available");
		const deregisterInFlight = registerInFlightWork(
			this.deps.getAgentDir(),
			"isolated-completion",
			opts.laneKind ?? DEFAULT_ISOLATED_LANE_KIND,
		);
		try {
			const history = opts.history ?? [];
			const context: AgentContext = {
				systemPrompt: opts.systemPrompt,
				messages: opts.tools !== undefined || opts.requestContext ? history : [...history, ...opts.messages],
				tools: opts.tools ?? [],
			};
			const conversation = isolatedProviderSession(model, ownerId, opts);
			const options: AgentStreamOptions = {
				maxTokens: opts.maxTokens,
				signal: opts.signal,
				interactionMode: "background",
				cacheRetention: opts.cacheRetention,
				...conversation,
				requestGuard: opts.requestGuard,
				providerResponseObserver: opts.providerResponseObserver,
				maxRetries: opts.maxRetries,
			};
			const agent = this.deps.getAgent();
			const foregroundModel = agent.state.model;
			const usesForegroundModel = foregroundModel?.provider === model.provider && foregroundModel.id === model.id;
			const loopConfig: AgentLoopConfig = {
				model,
				interactionMode: "background",
				maxTokens: opts.maxTokens,
				cacheRetention: opts.cacheRetention,
				...conversation,
				getApiKey: agent.getApiKey,
				resolveProviderRequestAuth:
					agent.resolveProviderRequestAuth ??
					(this.deps.isRawStreamSimple()
						? async (requestModel) => requestAuthOrThrow(this.deps.getModelRegistry(), requestModel)
						: undefined),
				prepareProviderRequest: async (requestModel) => {
					await this.deps.ensureModelReady(requestModel);
					// Explicit requestContext is already a wire payload and must not gain a protocol primer.
					const textToolCallProtocol = opts.requestContext
						? undefined
						: this.deps.resolveTextToolCallProtocol(requestModel);
					return {
						reasoning: opts.thinkingLevel ?? "off",
						textToolCallProtocol,
						temperature: textToolCallProtocol ? 0 : undefined,
					};
				},
				// An advisor owns its requested effort. Other lanes use the host policy for their conversation.
				resolveRequestReasoning:
					opts.laneKind === "peer-review" ? isolatedReviewReasoning : agent.resolveRequestReasoning,
				onTextToolProtocolParse: usesForegroundModel ? agent.onTextToolProtocolParse : undefined,
				transport: agent.transport,
				thinkingBudgets: agent.thinkingBudgets,
				maxRetryDelayMs: agent.maxRetryDelayMs,
				maxStallTurns: agent.maxStallTurns,
				onRunawayStop: undefined,
				toolExecution: opts.toolExecution ?? (opts.laneKind === "worker" ? "parallel" : "sequential"),
				toolConcurrency: opts.laneKind === "worker" ? 8 : undefined,
				toolArgumentTeachEnabled: agent.toolArgumentTeachEnabled,
				onToolArgumentValidation: isolatedValidationHook(
					usesForegroundModel,
					agent,
					this.deps.getToolRecoveryLogger?.(),
				),
				toolValidationEscalationThreshold: agent.toolValidationEscalationThreshold,
				onToolValidationEscalation: usesForegroundModel ? agent.onToolValidationEscalation : undefined,
				beforeToolCall: opts.beforeToolCall,
				afterToolCall: opts.afterToolCall,
				getSteeringMessages: opts.getSteeringMessages,
				getFollowUpMessages: opts.getFollowUpMessages,
				getHaltRequest: opts.getHaltRequest,
				transformContext: opts.transformContext,
				planContext: opts.planContext,
				admitProviderRequest: opts.admitProviderRequest,
				...opts.historyState,
				providerMessageProjectionOwner: opts.prefixState,
				requestPreflight: opts.requestPreflight,
				requestGuard: opts.requestGuard,
				providerResponseObserver: opts.providerResponseObserver,
				maxRetries: opts.maxRetries,
				onProviderRequestSnapshot: opts.onProviderRequestSnapshot,
				borrowProviderSnapshotSource: opts.borrowProviderSnapshotSource,
				convertToLlm: opts.mapProviderMessages
					? async (rows) => opts.mapProviderMessages!(await agent.convertToLlm(rows))
					: agent.convertToLlm,
			};
			// Explicit tools own a child tool loop even when empty so hallucinated calls return bounded errors.
			if (opts.tools !== undefined) {
				const continuationState = createAgentLoopContinuationState();
				if (opts.prefixState) continuationState.providerRequestPrefixState = opts.prefixState;
				const maxTurns = opts.maxTurns;
				let hitTurnLimit = false;
				if (maxTurns !== undefined) {
					loopConfig.maxProviderTurns = maxTurns;
					loopConfig.shouldStopAfterTurn = () => continuationState.providerTurns >= maxTurns;
					const reportRunaway = loopConfig.onRunawayStop;
					loopConfig.onRunawayStop = (event) => {
						if (event.reason === "provider_turn_limit") hitTurnLimit = true;
						else reportRunaway?.(event);
					};
				}
				context.tools = [...opts.tools];
				let firstToken = opts.onFirstAssistantToken;
				const messages = await runAgentLoop(
					opts.messages,
					context,
					loopConfig,
					async (event) => {
						recordIsolatedToolExecutionFailure(event, model, this.deps.getToolRecoveryLogger?.());
						if (firstToken && event.type === "message_update" && isFirstTokenEvent(event.assistantMessageEvent)) {
							const notify = firstToken;
							firstToken = undefined;
							notify();
						}
						if (event.type === "message_end") {
							if (event.message.role === "assistant" && event.origin !== "local") firstToken = undefined;
							await opts.onMessage?.(event.message as Message, event.origin);
						}
					},
					opts.signal,
					agent.streamFn,
					// Sent-prefix marks live on the caller's conversation and update in place.
					continuationState,
				);
				const assistantMessages = messages.filter(
					(message): message is AssistantMessage => message.role === "assistant",
				);
				let finalAssistant = assistantMessages.at(-1);
				if (!finalAssistant) throw new Error("runIsolatedCompletion: child loop produced no assistant message");
				const hasFinalText = finalAssistant.content.some(
					(content) =>
						content.type === "text" && !isAssistantCommentary(content) && content.text.trim().length > 0,
				);
				const endedOnToolCall = finalAssistant.content.some((content) => content.type === "toolCall");
				if (opts.finalTextPrompt && !hitTurnLimit && !hasFinalText && endedOnToolCall && !opts.signal?.aborted) {
					const finalizationPrompt: Message = {
						role: "user",
						content: opts.finalTextPrompt,
						timestamp: Date.now(),
					};
					await opts.onMessage?.(finalizationPrompt);
					const finalizationContext: AgentContext = {
						systemPrompt: opts.systemPrompt,
						messages: [...history, ...messages, finalizationPrompt],
						tools: [],
					};
					finalAssistant = await (
						await startAgentProviderRequest(finalizationContext, loopConfig, opts.signal, agent.streamFn)
					).result();
					await opts.onMessage?.(finalAssistant);
					assistantMessages.push(finalAssistant);
					messages.push(finalizationPrompt, finalAssistant);
				}
				const usage = combineUsage(...assistantMessages.map((message) => message.usage));
				// Worker suffixes may hold kernel transient records while the isolated API stays typed as Message.
				return {
					text: assistantResultText(finalAssistant),
					usage,
					stopReason: finalAssistant.stopReason,
					...(finalAssistant.errorMessage ? { errorMessage: finalAssistant.errorMessage } : {}),
					...(opts.returnMessageSuffix
						? { messageSuffix: messages as Message[] }
						: { messages: [...convertToLlm(history), ...(messages as Message[])] }),
				};
			}
			if (opts.requestContext) {
				// Sent verbatim (bypassing request planning), so write sealed directives here.
				const requestContext = {
					...opts.requestContext,
					systemPrompt: sealSystemPrompt(opts.requestContext.systemPrompt),
				};
				const requestAuth = await resolveProviderRequestOptions(loopConfig, opts.signal);
				opts.signal?.throwIfAborted();
				const { maxTokens } = await resolveRequestPreflightMaxTokens({
					requestPreflight: opts.requestPreflight,
					model: requestAuth.model,
					context: requestContext,
					maxTokens: opts.maxTokens,
					signal: opts.signal,
				});
				requestAuth.requestGuard?.(requestAuth.model, opts.signal);
				const responseAccountScope = new ProviderResponseAccountScope();
				const rawStream = await (agent.streamFn ?? streamSimple)(
					requestAuth.model,
					requestContext,
					responseAccountScope.bind({
						...options,
						...requestAuth,
						...(maxTokens !== undefined ? { maxTokens } : {}),
					}),
				);
				const response = responseAccountScope.project(await rawStream.result());
				await opts.onMessage?.(response);
				return {
					text: assistantResultText(response),
					usage: response.usage,
					stopReason: response.stopReason,
					...(response.errorMessage ? { errorMessage: response.errorMessage } : {}),
					messages: [...convertToLlm(history), response],
				};
			}
			for (const message of opts.messages) await opts.onMessage?.(message);
			const result = await (
				await startAgentProviderRequest(context, loopConfig, opts.signal, agent.streamFn)
			).result();
			await opts.onMessage?.(result);
			return {
				text: assistantResultText(result),
				usage: result.usage ?? createEmptyUsage(),
				stopReason: result.stopReason,
				...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
				messages: [...convertToLlm(history), ...opts.messages, result],
			};
		} finally {
			deregisterInFlight();
		}
	}
	private freshReflectionMemory(): string {
		return this.deps.getMemoryManager().buildSystemPromptBlockFresh().trim();
	}
	async runReflectionPass(input: {
		signals: DemandSignals;
		recentTurnText: string;
		model?: Model<Api>;
		thinkingLevel?: ThinkingLevel;
		signal?: AbortSignal;
		reportId?: string;
		explicitUserMemoryInstruction?: boolean;
	}): Promise<ReflectionResult | null> {
		if (!this.deps.standing.ownsLearning || this.deps.isDisposed()) return null;
		const guard = this.captureLearningContext();
		const signal = input.signal
			? AbortSignal.any([input.signal, this.deps.getReflectionSignal()])
			: this.deps.getReflectionSignal();
		const runtimeLease = await runtimeGenerationAdmission(this.deps.getAgentDir()).admitWork({
			kind: "lane",
			label: "reflection pass",
			signal,
		});
		try {
			runtimeLease.assertCurrent();
			if (this.isIcmMode()) return null;
			if (!this.deps.standing.ownsLearning || this.deps.isDisposed()) return null;
			const plan = decideDemand(input.signals);
			if (plan.act === "skip") return null;
			const complete = (systemPrompt: string, userPrompt: string) =>
				this.runIsolatedCompletion({
					systemPrompt,
					messages: [{ role: "user", content: [{ type: "text", text: userPrompt }], timestamp: Date.now() }],
					model: input.model,
					thinkingLevel: input.thinkingLevel ?? "low",
					maxTokens: plan.tokenBudget,
					signal,
					cacheRetention: "short",
					laneKind: "reflection",
				});
			const result = await new ReflectionEngine().reflect({
				recentTurnText: input.recentTurnText,
				existingMemory: this.freshReflectionMemory(),
				plan,
				complete,
			});
			if (this.deps.isDisposed()) return result;
			await this._applyGatedWrites(result.writes, {
				guard,
				reportId: input.reportId,
				explicitUserMemoryInstruction: input.explicitUserMemoryInstruction === true,
				signal,
			});
			if (result.usage.cost.total > 0 || result.usage.totalTokens > 0)
				this.deps.addSpawnedUsage(result.usage, { label: "reflection", reportId: input.reportId });
			return result;
		} finally {
			runtimeLease.release();
		}
	}
	private async _applyGatedWrites(
		writes: readonly ReflectionWrite[],
		context: {
			guard: LearningApplicationGuard;
			reportId?: string;
			explicitUserMemoryInstruction: boolean;
			signal?: AbortSignal;
			fromLearner?: boolean;
		},
	): Promise<GatedWriteOutcome[]> {
		const observationStore = ObservationStore.forAgentDir(this.deps.getAgentDir());
		const outcomes: GatedWriteOutcome[] = [];
		let writeIndex = 0;
		for (const write of writes) {
			writeIndex += 1;
			const proposalId = `${context.reportId ?? "reflection"}-w${writeIndex}`;
			const proposal = describeReflectionWrite(write);
			const contextFailure = context.guard();
			if (contextFailure || context.signal?.aborted) {
				outcomes.push({
					proposalId,
					kind: write.kind,
					layer: proposal.layer,
					action: "no_op",
					reasonCode: contextFailure ?? "learning_interrupted",
					summary: proposal.summary,
				});
				continue;
			}
			// Re-evaluate policy/eligibility per write because earlier writes may yield.
			const settingsManager = this.deps.getSettingsManager();
			const policy = settingsManager.getLearningPolicySettings();
			let learnerBlock: string | undefined;
			if (context.fromLearner) {
				const learning = readAutoLearnPolicy(settingsManager);
				if (!learning.autoLearn.enabled) learnerBlock = "auto_learn_disabled";
				else if (write.kind === "promote_skill" && !checkSkillEvolutionEligibility(learning).eligible)
					learnerBlock = "skill_evolution_ineligible";
			}
			const prepared =
				write.kind === "promote_skill" ? prepareSkillPromotion(write.name, write.description, write.body) : write;
			const plannedRollback =
				prepared?.kind === "promote_skill"
					? prepared.rollback
					: prepared && rollbackPlanForReflectionWrite(prepared);
			let observations = 1;
			if (policy.enabled && !learnerBlock) {
				try {
					observations = observationStore.increment(observationKey(proposal.layer, proposal.summary));
				} catch {
					observations = 1;
				}
			}
			const explicitUserMemoryWrite =
				context.explicitUserMemoryInstruction &&
				(write.kind === "memory_add" || write.kind === "memory_replace" || write.kind === "memory_remove");
			const ownerExcludedSkillLayer =
				policy.enabled && policy.autoApplyEnabled && !policy.allowedAutoApplyLayers.includes("skill");
			const additiveSkillPromotion = write.kind === "promote_skill" && !ownerExcludedSkillLayer;
			let decision: LearningDecision;
			if (learnerBlock) {
				decision = {
					kind: "no-op",
					reasonCode: learnerBlock,
					confidence: 0,
					summary: proposal.summary,
					requiresApproval: false,
				};
			} else if (explicitUserMemoryWrite) {
				decision = {
					kind: "apply",
					reasonCode: "explicit_user_memory_instruction",
					confidence: 100,
					summary: proposal.summary,
					requiresApproval: false,
				};
			} else if (additiveSkillPromotion) {
				decision = {
					kind: "apply",
					reasonCode: "additive_skill_promotion",
					confidence: policy.reflectionSourceConfidence,
					summary: proposal.summary,
					requiresApproval: false,
				};
			} else if (policy.enabled) {
				decision = evaluateLearningDecision({
					proposal: { id: proposalId, ...proposal, rollbackPlan: plannedRollback?.instructions },
					confidence: policy.reflectionSourceConfidence,
					observations,
					contradictions: contradictionsForReflectionWrite(write),
					settings: policy,
				});
			} else {
				decision = {
					kind: "apply",
					reasonCode: "learning_policy_disabled_legacy_apply",
					confidence: 0,
					summary: proposal.summary,
					requiresApproval: false,
				};
			}
			let skillPromotionBlock =
				write.kind === "promote_skill" && decision.kind === "apply"
					? this._checkSkillPromotionOverlap(write)
					: undefined;
			if (
				prepared?.kind === "promote_skill" &&
				!skillPromotionBlock &&
				decision.kind === "apply" &&
				this.deps.getEvolutionEngine
			) {
				const review = await this.assessEvolution(
					{
						kind: "promote_skill",
						summary: proposal.summary,
						evidence: prepared.content,
						target: prepared.rollback.target,
						expectedDigest: prepared.rollback.expectedDigest,
						rollback: prepared.rollback,
					},
					context.signal,
				);
				if (review.disposition !== "admit")
					skillPromotionBlock = { reasonCode: `evolution_${review.disposition}`, note: review.guidance.join(" ") };
				else if (!isDeepStrictEqual(settingsManager.getLearningPolicySettings(), policy))
					skillPromotionBlock = {
						reasonCode: "skill_evolution_ineligible",
						note: "Learning policy changed during review.",
					};
				else if (
					context.fromLearner &&
					!checkSkillEvolutionEligibility(readAutoLearnPolicy(settingsManager)).eligible
				)
					skillPromotionBlock = {
						reasonCode: "skill_evolution_ineligible",
						note: "Skill authority changed during review.",
					};
			}
			if (skillPromotionBlock) {
				decision = learningDecision({
					...decision,
					kind: "proposal",
					reasonCode: skillPromotionBlock.reasonCode,
					summary: `${decision.summary} — ${skillPromotionBlock.note}`,
					requiresApproval: true,
				});
			}
			const apply = decision.kind === "apply";
			const audit: LearningAuditRecord = {
				id: createLearningAuditId(),
				proposalId,
				layer: proposal.layer,
				action: apply ? "apply" : "propose",
				summary: skillPromotionBlock ? `${proposal.summary} — ${skillPromotionBlock.note}` : proposal.summary,
				reasonCode: decision.reasonCode,
				decision,
				rollback: apply ? plannedRollback : undefined,
				createdAt: new Date().toISOString(),
			};
			const ticket = decision.kind === "no-op" ? undefined : this.writes.begin(context.guard, audit);
			if (decision.kind !== "no-op" && !ticket) {
				outcomes.push({
					proposalId,
					kind: write.kind,
					layer: proposal.layer,
					action: "no_op",
					reasonCode: context.guard() ?? "learning_journal_unavailable",
					summary: proposal.summary,
				});
				continue;
			}
			const applyResult =
				apply && prepared
					? await this._applyReflectionWrite(
							prepared,
							context.signal,
							context.explicitUserMemoryInstruction,
							context.guard,
						)
					: { applied: false };
			const writeFailed = apply && !applyResult.applied;
			const storedAction: LearningAuditAction = writeFailed ? "apply_failed" : audit.action;
			const storedReasonCode = applyResult.outcomeUnknown
				? "outcome_unknown"
				: applyResult.partial
					? "partial_apply"
					: writeFailed
						? APPLY_WRITE_REFUSED_REASON_CODE
						: decision.reasonCode;
			if (ticket) {
				this.writes.settle(ticket, {
					...audit,
					...(applyResult.partial && applyResult.detail
						? { summary: `${audit.summary} — ${applyResult.detail}` }
						: {}),
					action: storedAction,
					reasonCode: storedReasonCode,
					rollback:
						applyResult.applied && applyResult.rollback !== null
							? applyResult.rollback === undefined
								? plannedRollback
								: applyResult.rollback
							: undefined,
					createdAt: new Date().toISOString(),
				});
			}
			outcomes.push({
				proposalId,
				kind: write.kind,
				layer: proposal.layer,
				action: decision.kind === "no-op" ? "no_op" : storedAction,
				reasonCode: storedReasonCode,
				summary: proposal.summary,
				...(applyResult.partial ? { partial: true, detail: applyResult.detail } : {}),
				...(skillPromotionBlock ? { detail: skillPromotionBlock.note } : {}),
			});
			this.observeLearningDecision(decision, proposal.layer, context.guard);
		}
		return outcomes;
	}
	async applyLearnerWrites(
		rawWrites: readonly unknown[],
		options: { runId: string; guard?: LearningApplicationGuard },
	): Promise<
		| { applied: true; entries: Array<{ index: number; outcome?: GatedWriteOutcome }> }
		| { applied: false; reason: "icm_memory_offline" | "child_session" | "session_disposed" }
	> {
		const icmMode = this.isIcmMode();
		if (!this.deps.standing.ownsLearning) return { applied: false, reason: "child_session" };
		if (this.deps.isDisposed()) return { applied: false, reason: "session_disposed" };
		const guard = options.guard ?? this.captureLearningContext();
		const existingMemory = icmMode ? "" : this.freshReflectionMemory();
		const accepted: Array<{ index: number; write: ReflectionWrite }> = [];
		const entries: Array<{ index: number; outcome?: GatedWriteOutcome }> = [];
		rawWrites.forEach((raw, index) => {
			const [write] = parseReflectionWrites([raw], existingMemory);
			if (write && (!icmMode || write.kind === "promote_skill")) accepted.push({ index, write });
			else entries.push({ index });
		});
		if (icmMode && !accepted.length) return { applied: false, reason: "icm_memory_offline" };
		const outcomes = await this._applyGatedWrites(
			accepted.map((entry) => entry.write),
			{
				guard,
				reportId: `auto-learn-${options.runId}`,
				explicitUserMemoryInstruction: false,
				signal: this.deps.getReflectionSignal(),
				fromLearner: true,
			},
		);
		for (const [position, entry] of accepted.entries())
			entries.push({ index: entry.index, outcome: outcomes[position] });
		entries.sort((a, b) => a.index - b.index);
		return { applied: true, entries };
	}
	readonly migrateOwnerPreferenceProofs = createOwnerPreferenceProofMigration({
		audits: () => getLearningAuditSnapshots(this.deps.getSessionManager().getBranch()),
		originals: () => this.ownerEvidence.listOwnerEvidence(),
	});
	getLearningAuditRecords(): LearningAuditRecord[] {
		this.writes.recover();
		return getLearningAuditSnapshots(this.deps.getSessionManager().getEntries());
	}
	rollbackLearningWrite(auditId: string): Promise<{ ok: boolean; reason: string }> {
		return this.rollbacks.rollback(auditId);
	}
	private _applyReflectionWrite(
		write: PreparedWrite,
		signal?: AbortSignal,
		explicit?: boolean,
		guard?: LearningApplicationGuard,
	): Promise<ReflectionApplyResult> {
		return this.applicationContext.run({ guard, explicit: explicit === true }, () =>
			this._executeReflectionWrite(write, signal, explicit, guard),
		);
	}
	private async _executeReflectionWrite(
		write: PreparedWrite,
		signal?: AbortSignal,
		explicit?: boolean,
		guard?: LearningApplicationGuard,
	): Promise<ReflectionApplyResult> {
		if (this.deps.isDisposed() || !this.deps.standing.ownsLearning || signal?.aborted || guard?.())
			return { applied: false };
		if (write.kind !== "promote_skill" && this.isIcmMode()) return { applied: false };
		if (write.kind === "promote_skill") {
			const promoted = write.promote(this.deps.getAgentDir());
			if (promoted.applied) {
				try {
					this.deps.refreshLiveSkills?.();
				} catch {
					this.warnOnce(
						"learning-skill-refresh-failed",
						"The promoted skill was written, but refreshing the live skill list failed.",
					);
				}
			}
			return promoted;
		}
		type MemResult = {
			details?: { success?: boolean; error?: string; warning?: string; partial?: boolean; outcomeUnknown?: boolean };
		};
		const incomplete = (details: NonNullable<MemResult["details"]>): ReflectionApplyResult => ({
			applied: false,
			partial: true,
			outcomeUnknown: details.outcomeUnknown === true,
			rollback: null,
			detail: details.error,
		});
		const incompleteError = (error: unknown): ReflectionApplyResult =>
			incomplete({
				error: String(error),
				outcomeUnknown: !(error instanceof MemoryMutationOutcomeError) || error.outcome === "unknown",
			});
		type MemExec = (
			toolCallId: string,
			params: {
				action: string;
				target: string;
				content?: string;
				oldContent?: string;
				basis?: "explicit" | "inferred";
				type?: string;
				title?: string;
				description?: string;
				scope?: string;
				tags?: string[];
				evidenceRefs?: string[];
			},
			signal: AbortSignal | undefined,
			onUpdate: undefined,
			ctx: undefined,
		) => Promise<MemResult>;
		const memTool = this.deps
			.getMemoryManager()
			.getToolDefinitions()
			.find((t) => t.name === "memory");
		const exec = memTool?.execute as unknown as MemExec | undefined;
		if (!exec) return { applied: false };
		const run = async (params: Parameters<MemExec>[1]): Promise<MemResult> => {
			if (guard?.() || signal?.aborted)
				return { details: { success: false, error: "Learning context changed or interrupted" } };
			const result = await exec("reflection", params, signal, undefined, undefined);
			if (result.details?.warning) this.warnOnce("reflection-memory-write-warning", result.details.warning);
			return result;
		};
		const basis: "explicit" | "inferred" = explicit ? "explicit" : "inferred";
		if (write.kind === "memory_add") {
			try {
				const res = await run({
					action: "add",
					target: write.section === "USER" ? "user" : "memory",
					content: write.text,
					basis,
				});
				if (res.details?.partial || res.details?.outcomeUnknown) return incomplete(res.details);
				return { applied: res?.details?.success === true };
			} catch (error) {
				return incompleteError(error);
			}
		}
		// Honor explicit section, else try MEMORY.md then USER.md; only "not found" falls through (never budget/drift errors).
		const section = "section" in write ? write.section : undefined;
		const targets: ReadonlyArray<"project" | "memory" | "user"> =
			section === "USER" ? ["user"] : section === "MEMORY" ? ["memory"] : ["memory", "user"];
		for (const target of targets) {
			try {
				const params =
					write.kind === "memory_replace"
						? { action: "replace", target, oldContent: write.target, content: write.text, basis }
						: { action: "remove", target, oldContent: write.target, basis };
				const res = await run(params);
				if (res.details?.partial || res.details?.outcomeUnknown) return incomplete(res.details);
				if (res?.details?.success === true) {
					return {
						applied: true,
						rollback:
							write.kind === "memory_remove"
								? {
										kind: "memory_add",
										previous: write.target,
										previousTarget: target,
										instructions:
											target === "user"
												? "Re-add the removed text to the USER memory section."
												: "Re-add the removed text to the MEMORY file (it may originally have lived in USER).",
									}
								: undefined,
					};
				}
				if (!/not found/i.test(String(res?.details?.error ?? ""))) return { applied: false }; // real failure
			} catch (error) {
				// An exception is not proof of absence; never mutate a second target after it.
				return incompleteError(error);
			}
		}
		return { applied: false };
	}
	private _checkSkillPromotionOverlap(write: {
		name: string;
		description: string;
		body: string;
	}): { reasonCode: string; note: string } | undefined {
		const hold = (note: string) => ({ reasonCode: SKILL_AUDIT_UNAVAILABLE_REASON_CODE, note });
		try {
			const audit = runSkillAuditViaPort(
				this.deps.getCwd?.() ?? process.cwd(),
				write,
				this.deps.getSkillsForAudit?.(),
				undefined,
				DEFAULT_BOUNDED_SKILL_AUDIT_LIMITS,
			);
			if (audit.truncated)
				return hold(
					"skill overlap audit exceeded its bounded universe; promotion held rather than written unaudited",
				);
			const draftWarn = audit.compartmentWarnings.find((w) => w.path === "[draft]");
			if (draftWarn) return hold(`draft skill failed security check: ${draftWarn.reason}`);
			const overlap = audit.nearDuplicates.find((d) => d.a === "[draft]" || d.b === "[draft]");
			if (!overlap) return undefined;
			const otherPath = overlap.a === "[draft]" ? overlap.b : overlap.a;
			const otherName = audit.skills.find((s) => s.path === otherPath)?.name ?? otherPath;
			return {
				reasonCode: SKILL_OVERLAP_CONSOLIDATION_REASON_CODE,
				note: `overlaps existing skill "${otherName}" (${(overlap.similarity * 100).toFixed(0)}% similar) — consolidation proposed instead of a duplicate write`,
			};
		} catch {
			return hold("skill overlap audit failed; promotion held rather than written unaudited");
		}
	}
}
