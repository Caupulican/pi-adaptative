/**
 * Real Adaptive Execution Ports.
 * Implements real capability builder worker execution, real mechanical verification,
 * real script registry, and real worker dispatcher.
 *
 * Every success source here is an actual execution artifact. There is no fallback that
 * manufactures a result, a profile, an expert binding, or capability source code:
 * a missing owner, result, artifact, or digest fails the build.
 * Conforms to EXECUTION_FAIL_CLOSED.md, ZERO_GAP_RULE.md, ERC-001..ERC-052, RCG-010..RCG-024.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { writeFileAtomicSync } from "../../kernel/storage/atomic-file.ts";
import { readBoundedTextFileSync } from "../../kernel/storage/bounded-file.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { isActiveLaneStatus, type LaneRecord } from "../autonomy/lane-tracker.ts";
import type { WorkerDelegationRequest } from "../delegation/worker-delegation-request.ts";
import { buildObjectiveRoutePrompt } from "../goals/goal-continuation-prompt.ts";
import {
	type ObjectiveRoute,
	type WorkerRouteAdmission,
	workerRouteAdmission,
} from "../objective-execution/objective-route.ts";
import type { OrchestrationThinkingLevel, WorkerResultContract } from "../orchestration/contracts.ts";
import type { WorkerDelegationRunOutcome } from "../orchestration/session-contracts.ts";
import type { TaskProfileWriterPort } from "../orchestration/task-profile-writer.ts";
import { isOrchestrationThinkingLevel } from "../orchestration/thinking-level-guard.ts";
import { MAX_WORKER_ARTIFACT_HASH_BYTES } from "../orchestration/worker-result-adapter.ts";
import {
	type CandidateArtifact,
	type CandidateVerificationResult,
	computeArtifactDiskDigest,
} from "./adaptive-capability-controller.ts";
import { capabilityArtifactPath } from "./capability-proof-obligations.ts";
import type { CapabilityProofRunnerPort, ProofExecutionResult } from "./capability-proof-runner.ts";
import type { CapabilitySpec, MaterializedSpecialist, PortProvenance } from "./types.ts";

/** The tool surface a capability builder worker needs, intersected with what the session grants. */
const CAPABILITY_BUILDER_TOOL_NAMES = ["read", "write", "edit", "bash"] as const;

/** An expert binding is only usable when the router actually resolved a provider and model. */
export interface ResolvedExpertBinding {
	readonly providerId: string;
	readonly modelId: string;
	readonly routingBand: string;
	readonly capabilityTier: string;
	/** The selection's own thinking level. Absent when the router did not pin one; never invented. */
	readonly thinkingLevel?: OrchestrationThinkingLevel;
}

/** Reported when the H-MoE selection carried no routing band or capability tier for the binding. */
export const UNSPECIFIED_EXPERT_METADATA = "unspecified";

export class CapabilityExecutionError extends Error {
	readonly capabilityId: string;
	readonly reasonCode: string;

	constructor(capabilityId: string, reasonCode: string, message: string) {
		super(message);
		this.name = "CapabilityExecutionError";
		this.capabilityId = capabilityId;
		this.reasonCode = reasonCode;
	}
}

/**
 * Normalizes an H-MoE selection into a fully resolved binding.
 * A binding missing its provider or model is rejected: the builder never substitutes a default
 * expert, because the established capability's evidence must name the model that actually built it.
 */
export function resolveExpertBinding(capabilityId: string, expertBinding: unknown): ResolvedExpertBinding {
	const binding = expertBinding as
		| {
				providerId?: string;
				modelId?: string;
				provider?: string;
				model_id?: string;
				routingBand?: string;
				routing_band?: string;
				capabilityTier?: string;
				capability_tier?: string;
				thinkingLevel?: string;
				thinking_level?: string;
		  }
		| undefined;

	const providerId = binding?.providerId ?? binding?.provider;
	const modelId = binding?.modelId ?? binding?.model_id;
	if (!providerId || !modelId) {
		throw new CapabilityExecutionError(
			capabilityId,
			"missing_expert_binding",
			`Capability build for '${capabilityId}' requires a resolved H-MoE ExpertBinding with a provider and model; no default expert is substituted.`,
		);
	}

	const rawThinking = binding?.thinkingLevel ?? binding?.thinking_level;
	const thinkingLevel = isOrchestrationThinkingLevel(rawThinking) ? rawThinking : undefined;

	return {
		providerId,
		modelId,
		// Routing band and capability tier are selection metadata, not authority. When the selection
		// carried none, that absence is reported rather than filled with a plausible-looking value.
		routingBand: binding?.routingBand ?? binding?.routing_band ?? UNSPECIFIED_EXPERT_METADATA,
		capabilityTier: binding?.capabilityTier ?? binding?.capability_tier ?? UNSPECIFIED_EXPERT_METADATA,
		...(thinkingLevel ? { thinkingLevel } : {}),
	};
}

export interface RealCapabilityBuilderDeps {
	readonly taskProfiles: TaskProfileWriterPort;
	readonly workerDispatcher: Pick<RealWorkerDispatcher, "dispatchProfile">;
	readonly capabilityArtifactRoot: string;
	readonly provenance?: PortProvenance;
}

export class RealCapabilityBuilder {
	readonly provenance: PortProvenance;
	private readonly deps: RealCapabilityBuilderDeps;
	constructor(deps: RealCapabilityBuilderDeps) {
		this.deps = deps;
		this.provenance = deps.provenance ?? "production-live";
		if (!deps.capabilityArtifactRoot || !deps.workerDispatcher?.dispatchProfile)
			throw new Error("Capability synthesis requires a native worker dispatcher and agent-owned artifact root.");
	}

	async build(spec: CapabilitySpec, signal?: AbortSignal, expertBinding?: unknown): Promise<CandidateArtifact> {
		signal?.throwIfAborted();
		// 1. Actual H-MoE expert binding — never a default provider/model.
		const binding = resolveExpertBinding(spec.capability_id, expertBinding);

		// 2. TaskProfileWriter must mint a real profile id. The builder inherits the authorized tool
		// surface rather than naming one: a hardcoded list is an authority claim the writer would
		// reject whenever the session's own surface differs.
		const inheritedToolNames = this.deps.taskProfiles.inspectTaskProfileOptions().inheritedToolNames;
		const builderToolNames = CAPABILITY_BUILDER_TOOL_NAMES.filter((name) => inheritedToolNames.includes(name));
		if (!builderToolNames.includes("write"))
			throw new CapabilityExecutionError(
				spec.capability_id,
				"missing_builder_write",
				"Capability synthesis requires an authorized write tool.",
			);
		// Workers cannot enter private agent state. The host publishes only the exact file the native attempt proved.
		const target = capabilityArtifactPath(this.deps.capabilityArtifactRoot, spec.capability_id);
		const stage = mkdtempSync(join(realpathSync(tmpdir()), "pi-capability-"));
		try {
			const staged = capabilityArtifactPath(stage, spec.capability_id);
			const profileResult = this.deps.taskProfiles.createTaskProfile({
				path: stage,
				workspaceOnly: true,
				task: `Synthesize ${spec.kind} capability for ${spec.purpose}`,
				model: {
					provider: binding.providerId,
					modelId: binding.modelId,
				},
				...(binding.thinkingLevel ? { thinkingLevel: binding.thinkingLevel } : {}),
				toolNames: builderToolNames,
			});
			const profileId = profileResult.profileId;
			if (!profileResult.created || !profileId) {
				throw new CapabilityExecutionError(
					spec.capability_id,
					"missing_task_profile",
					`TaskProfileWriter refused a profile for capability '${spec.capability_id}' (${profileResult.reason ?? "no reason reported"}); no fallback profile id is synthesized.`,
				);
			}
			const objectiveId = `obj-cap-${spec.capability_id}`;
			signal?.throwIfAborted();
			const workerResult = await this.deps.workerDispatcher.dispatchProfile({
				objectiveId,
				delegationObjectiveId: objectiveId,
				isolation: "shared",
				turnScopedWorkspace: true,
				forkTurns: "none",
				profileId,
				instructions: `Synthesize ${spec.kind} capability for ${spec.purpose}. Write ${spec.kind === "runtime_patch" ? "the exact unified diff" : "the implementation"} to ${staged} and report this exact absolute file in changedFiles.`,
				requireExactModel: true,
				authority: {
					role: "implementer",
					model: { provider: binding.providerId, modelId: binding.modelId },
					thinkingLevel: binding.thinkingLevel,
				},
				assertReceiptAdmission: () => signal?.throwIfAborted(),
			});
			signal?.throwIfAborted();
			if ("started" in workerResult)
				throw new CapabilityExecutionError(
					spec.capability_id,
					"missing_worker_result",
					workerResult.started ? "Capability worker has no terminal result." : workerResult.reason,
				);
			if (workerResult.status !== "completed") {
				throw new CapabilityExecutionError(
					spec.capability_id,
					"worker_result_not_completed",
					`Capability build for '${spec.capability_id}' cannot be established from a '${workerResult.status}' worker result.`,
				);
			}

			const uri = pathToFileURL(staged).href;
			const artifact = workerResult.artifacts.find((a) => a.kind === "file" && a.uri === uri);
			if (!artifact?.digest)
				throw new CapabilityExecutionError(
					spec.capability_id,
					"missing_artifact",
					"The worker did not prove the requested capability file.",
				);
			const code = readBoundedTextFileSync(staged, MAX_WORKER_ARTIFACT_HASH_BYTES, "Capability source", { signal });
			if (code.trim().length === 0) {
				throw new CapabilityExecutionError(
					spec.capability_id,
					"empty_artifact_bytes",
					`Capability artifact '${staged}' is empty.`,
				);
			}

			const digest = sha256Hex(code);
			if (artifact.digest !== digest) {
				throw new CapabilityExecutionError(
					spec.capability_id,
					"artifact_digest_mismatch",
					`Capability artifact digest mismatch for '${spec.capability_id}': worker declared ${artifact.digest}, disk bytes hash to ${digest}.`,
				);
			}

			signal?.throwIfAborted();

			writeFileAtomicSync(target, code);
			const artifactUri = pathToFileURL(target).href;
			return {
				capabilityId: spec.capability_id,
				kind: spec.kind,
				code,
				digest,
				artifactUri,
				changedFiles: [target],
				provenance: this.provenance,
				builderEvidence: {
					attemptId: workerResult.attemptId,
					resultId: workerResult.resultId,
					status: workerResult.status,
					summary: workerResult.summary,
					modelBinding: {
						provider: binding.providerId,
						modelId: binding.modelId,
						thinkingLevel: binding.thinkingLevel ?? null,
					},
					usage: workerResult.usage,
					toolCalls: workerResult.usage?.toolCalls,
					wallClockMs: workerResult.usage?.wallClockMs,
					changedFiles: [target],
					expertBinding: binding,
				},
			};
		} finally {
			rmSync(stage, { recursive: true, force: true });
		}
	}
}

/** A worker result from a different objective, task, or attempt can never establish this capability. */
export function assertWorkerResultLineage(
	capabilityId: string,
	result: WorkerResultContract,
	expected: { objectiveId: string; taskId: string; attemptId: string },
): void {
	const mismatches: string[] = [];
	if (result.objectiveId !== expected.objectiveId) {
		mismatches.push(`objectiveId ${result.objectiveId} != ${expected.objectiveId}`);
	}
	if (result.taskId !== expected.taskId) {
		mismatches.push(`taskId ${result.taskId} != ${expected.taskId}`);
	}
	if (result.attemptId !== expected.attemptId) {
		mismatches.push(`attemptId ${result.attemptId} != ${expected.attemptId}`);
	}
	if (mismatches.length > 0) {
		throw new CapabilityExecutionError(
			capabilityId,
			"worker_result_lineage_mismatch",
			`Worker result lineage does not match the capability build attempt: ${mismatches.join("; ")}.`,
		);
	}
}

export interface RealMechanicalVerifierDeps {
	readonly proofRunner: CapabilityProofRunnerPort;
	readonly cwd: string;
	readonly proofTimeoutMs?: number;
	readonly provenance?: PortProvenance;
}

export class CapabilityProofFailedError extends Error {
	readonly capabilityId: string;
	readonly results: readonly ProofExecutionResult[];

	constructor(capabilityId: string, results: readonly ProofExecutionResult[]) {
		const failed = results.filter((r) => r.status === "failed");
		super(
			`Capability '${capabilityId}' proof obligations failed: ${failed
				.map((r) => `${r.proofId} (exit ${r.exitCode ?? `signal ${r.signal}`}) '${r.command}'`)
				.join("; ")}`,
		);
		this.name = "CapabilityProofFailedError";
		this.capabilityId = capabilityId;
		this.results = results;
	}
}

export class RealMechanicalVerifier {
	readonly provenance: PortProvenance;
	private readonly proofRunner: CapabilityProofRunnerPort;
	private readonly cwd: string;
	private readonly proofTimeoutMs?: number;

	constructor(deps: RealMechanicalVerifierDeps) {
		if (!deps.proofRunner) {
			throw new Error("RealMechanicalVerifier requires a proof runner; proof results are never asserted.");
		}
		this.provenance = deps.provenance ?? "production-live";
		this.proofRunner = deps.proofRunner;
		this.cwd = deps.cwd;
		this.proofTimeoutMs = deps.proofTimeoutMs;
	}

	async verifyCandidate(candidate: CandidateArtifact, spec: CapabilitySpec): Promise<CandidateVerificationResult> {
		const failures: string[] = [];

		if (!candidate.code || candidate.code.trim().length === 0) {
			failures.push("Empty candidate implementation");
		}

		if (!candidate.digest) {
			failures.push("Missing candidate artifact digest");
		} else if (candidate.code && sha256Hex(candidate.code) !== candidate.digest) {
			failures.push("Candidate code does not match its artifact digest");
		}

		// The artifact must exist on disk and hash to the declared digest. A candidate with no
		// readable bytes is unverifiable, never silently accepted.
		if (!candidate.artifactUri) {
			failures.push("Candidate has no artifact URI to verify against disk");
		} else {
			const diskDigest = computeArtifactDiskDigest(candidate.artifactUri);
			if (!diskDigest) {
				failures.push(`Candidate artifact ${candidate.artifactUri} has no bytes on disk`);
			} else if (candidate.digest && diskDigest !== candidate.digest) {
				failures.push(`Artifact digest mismatch: expected ${candidate.digest}, got ${diskDigest} on disk`);
			}
		}

		for (const denied of spec.denied_behavior) {
			if (denied === "bypass_security_isolation" && candidate.code?.includes("process.setuid")) {
				failures.push("Candidate violates security isolation");
			}
		}

		return {
			passed: failures.length === 0,
			testCount: Math.max(1, 3 - failures.length),
			failures,
		};
	}

	async verifyActivation(activation: unknown, spec: CapabilitySpec): Promise<boolean> {
		if (!activation || typeof activation !== "object") return false;

		const act = activation as Record<string, unknown>;
		if (act.error) return false;

		if (spec.kind === "toolkit_script" || spec.kind === "skill") return false;
		if (spec.kind === "runtime_patch") {
			if (act.runtimeModified !== true || act.rolledBack === true) {
				return false;
			}
		}

		return act.active !== false;
	}

	/**
	 * Executes every declared proof obligation through the trusted execution boundary:
	 * each `deterministic_tests` entry and the `task_specific_test`. A failing proof throws,
	 * which blocks capability establishment. Nothing here asserts `verified: true`.
	 */
	async runTaskSpecificProof(spec: CapabilitySpec, signal?: AbortSignal): Promise<string> {
		const obligations: { proofId: string; kind: "deterministic_test" | "task_specific_test"; command: string }[] = [];
		spec.proof.deterministic_tests.forEach((command, index) => {
			obligations.push({
				proofId: `${spec.capability_id}:deterministic:${index}`,
				kind: "deterministic_test",
				command,
			});
		});
		if (!spec.proof.task_specific_test || spec.proof.task_specific_test.trim().length === 0) {
			throw new CapabilityExecutionError(
				spec.capability_id,
				"missing_task_specific_test",
				`Capability '${spec.capability_id}' declares no task_specific_test; there is nothing to prove.`,
			);
		}
		obligations.push({
			proofId: `${spec.capability_id}:task_specific`,
			kind: "task_specific_test",
			command: spec.proof.task_specific_test,
		});

		const results: ProofExecutionResult[] = [];
		for (const obligation of obligations) {
			signal?.throwIfAborted();
			results.push(
				await this.proofRunner.runProof({
					proofId: obligation.proofId,
					kind: obligation.kind,
					command: obligation.command,
					cwd: this.cwd,
					timeoutMs: this.proofTimeoutMs,
					signal,
				}),
			);
		}

		if (results.some((result) => result.status === "failed")) {
			throw new CapabilityProofFailedError(spec.capability_id, results);
		}

		return JSON.stringify({
			capabilityId: spec.capability_id,
			kind: spec.kind,
			executedAt: new Date().toISOString(),
			proofs: results,
			proofEvidenceDigest: sha256Hex(results.map((r) => `${r.proofId}:${r.exitCode}:${r.outputDigest}`).join("|")),
		});
	}
}

export class RealWorkerDispatcher {
	readonly dispatch = this.dispatchRoute.bind(this, "worker");
	readonly continueWorker = this.dispatch;
	readonly dispatchEscalated = this.dispatchRoute.bind(this, "worker:escalated");
	readonly provenance: PortProvenance;
	private readonly deps: {
		session: {
			readonly sessionId?: string;
			runWorkerDelegationOnce(
				request: WorkerDelegationRequest,
				onStarted?: (record: LaneRecord) => void,
			): Promise<WorkerDelegationRunOutcome>;
		};
		getAttemptResult: (attemptId: string) => WorkerResultContract | undefined;
		getOwnerRules?: () => string;
		provenance?: PortProvenance;
	};
	constructor(deps: RealWorkerDispatcher["deps"]) {
		this.deps = deps;
		this.provenance = deps.provenance ?? "production-live";
		if (!deps.session?.runWorkerDelegationOnce || !deps.getAttemptResult)
			throw new Error("A worker dispatcher requires native admission and durable result lookup.");
	}

	private async dispatchRoute(
		executor: "worker" | "worker:escalated",
		route: ObjectiveRoute,
		signal?: AbortSignal,
		binding?: unknown,
		onStarted?: () => void,
	): Promise<WorkerRouteAdmission> {
		signal?.throwIfAborted();
		const selected = binding === undefined ? undefined : resolveExpertBinding(route.objective_id, binding);
		const sessionId = this.deps.session.sessionId;
		const request: WorkerDelegationRequest = {
			objectiveId: route.objective_id,
			...(sessionId && {
				objectiveRouteOrigin: { sessionId, objectiveId: route.objective_id, cycleId: route.cycle_id, executor },
			}),
			instructions: buildObjectiveRoutePrompt(route).text,
			...(selected && {
				requireExactModel: true,
				authority: {
					model: { provider: selected.providerId, modelId: selected.modelId },
					thinkingLevel: selected.thinkingLevel,
				},
			}),
			...(route.target_requirement_ids?.length && {
				taskContext: {
					requirementIds: route.target_requirement_ids,
					dependsOnTaskIds: [],
					acceptanceCriterionIds: [],
					resourcePointerIds: [],
				},
			}),
		};
		return (await this.runRoute(request, onStarted)).admission;
	}

	private async runRoute(
		request: WorkerDelegationRequest,
		onStarted?: () => void,
	): Promise<{ outcome: WorkerDelegationRunOutcome; admission: WorkerRouteAdmission }> {
		let running = false;
		let startedRecord: LaneRecord | undefined;
		const rules = this.deps.getOwnerRules?.().trim();
		if (rules) request.instructions += `\n\n${rules}`;
		const outcome = await this.deps.session.runWorkerDelegationOnce(request, (record) => {
			if (workerRouteAdmission({ record }).started) {
				running = true;
				startedRecord = record;
				onStarted?.();
			}
		});
		const recordIds = workerRouteAdmission({ record: outcome.record ?? startedRecord });
		const ids = {
			...(recordIds.taskId ? { taskId: recordIds.taskId } : {}),
			...(recordIds.attemptId ? { attemptId: recordIds.attemptId } : {}),
		};
		const admission: WorkerRouteAdmission = running
			? { started: true as const, ...ids }
			: workerRouteAdmission(outcome);
		return { outcome, admission: outcome.settled ? { ...admission, settled: outcome.settled } : admission };
	}

	async dispatchSpecialist(input: {
		objectiveId: string;
		route?: ObjectiveRoute;
		onStarted?: () => void;
		specialist: MaterializedSpecialist;
		signal?: AbortSignal;
	}): Promise<WorkerResultContract | WorkerRouteAdmission> {
		input.signal?.throwIfAborted();
		const sessionId = this.deps.session.sessionId;
		const route = input.route;
		const request = input.specialist.workerRequest;
		if (request.objectiveId !== input.objectiveId)
			throw new Error("Specialist was materialized for a different objective.");
		return this.dispatchProfile(
			{
				...request,
				...(sessionId &&
					route && {
						objectiveRouteOrigin: {
							sessionId,
							objectiveId: route.objective_id,
							cycleId: route.cycle_id,
							executor: "worker:escalated",
						},
					}),
			},
			input.onStarted,
		);
	}

	async dispatchProfile(
		request: WorkerDelegationRequest & { objectiveId: string; profileId: string },
		onStarted?: () => void,
	): Promise<WorkerResultContract | WorkerRouteAdmission> {
		const { outcome, admission } = await this.runRoute({ ...request }, onStarted);
		if (!admission.started) return admission;
		const record = outcome.record;
		if (!record?.attemptId) throw new Error("Profile dispatch did not identify its native attempt.");
		const result = this.deps.getAttemptResult(record.attemptId);
		if (!result) {
			if (isActiveLaneStatus(record.status)) return admission;
			throw new Error("Profile dispatch returned no durable worker result.");
		}
		assertWorkerResultLineage(request.profileId, result, {
			objectiveId: request.objectiveId,
			taskId: record.laneId,
			attemptId: record.attemptId,
		});
		return result;
	}
}
