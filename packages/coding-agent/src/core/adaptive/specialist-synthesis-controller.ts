/**
 * Specialist Synthesis Controller.
 * Synthesizes and materializes task-scoped specialists using H-MoE and TaskProfileWriter.
 * Implements S1A-177..S1A-199, JEV-031..JEV-036, PH-040..PH-051.
 */

import { randomUUID } from "node:crypto";
import { readNoul, settledFromBand } from "../../kernel/decision/noul.ts";
import { choiceAct } from "../../kernel/decision/thresholds.ts";
import type { ExecutionCharter } from "../autonomy/execution-charter.ts";
import { parseWorkerDelegationAuthorityRequest } from "../delegation/worker-delegation-request.ts";
import type { WorkerCapabilityRequest } from "../expert-routing/contracts.ts";
import type { ExpertSelectionResult, ExpertSelectionService } from "../expert-routing/service.ts";
import type { TaskProfileWriterPort } from "../orchestration/task-profile-writer.ts";
import { isOrchestrationThinkingLevel } from "../orchestration/thinking-level-guard.ts";
import type { SystemOneSteeringPlane } from "../steering/system-one-steering-plane.ts";
import type { SpecialistCatalog, SpecialistCatalogEntry } from "./specialist-catalog.ts";
import type { MaterializedSpecialist, SpecialistCognitiveRequirements, SpecialistSpec } from "./types.ts";

export class SpecialistMaterializationError extends Error {
	constructor(message: string) {
		super(`Specialist materialization failed: ${message}`);
		this.name = "SpecialistMaterializationError";
	}
}

export interface SpecialistNeed {
	readonly specialty: string;
	readonly specialties?: readonly string[];
	readonly purpose: string;
	readonly mission?: string;
	readonly requiredTools?: readonly string[];
	readonly requiredSkills?: readonly string[];
	readonly cognitiveRequirements?: Partial<SpecialistCognitiveRequirements>;
	readonly authorityRole?: string;
	readonly requiredCapabilities?: readonly string[];
	readonly obligations?: readonly string[];
}

export interface WorkerExecutionContractFactory {
	createContract(request: MaterializedSpecialist["workerRequest"]): object;
}

export interface SpecialistSynthesisControllerDeps {
	readonly steering: SystemOneSteeringPlane;
	readonly catalog: SpecialistCatalog;
	readonly experts?: ExpertSelectionService;
	readonly capabilityController?: {
		resolveOrBuild(input: {
			objectiveId: string;
			taskId: string;
			need: unknown;
			charter?: ExecutionCharter;
			signal?: AbortSignal;
		}): Promise<unknown>;
	};
	readonly taskProfiles?: TaskProfileWriterPort;
	readonly contractFactory?: WorkerExecutionContractFactory;
}

export class SpecialistSynthesisController {
	readonly steering: SystemOneSteeringPlane;
	readonly catalog: SpecialistCatalog;
	private readonly experts?: ExpertSelectionService;
	private readonly capabilityController?: SpecialistSynthesisControllerDeps["capabilityController"];
	private readonly taskProfiles?: TaskProfileWriterPort;
	private readonly contractFactory?: WorkerExecutionContractFactory;

	constructor(deps: SpecialistSynthesisControllerDeps) {
		this.steering = deps.steering;
		this.catalog = deps.catalog;
		this.experts = deps.experts;
		this.capabilityController = deps.capabilityController;
		this.taskProfiles = deps.taskProfiles;
		this.contractFactory = deps.contractFactory;
	}

	async resolveOrCreate(input: {
		objectiveId: string;
		taskId: string;
		need: SpecialistNeed;
		charter?: ExecutionCharter;
		evidenceRevision?: number;
		signal?: AbortSignal;
	}): Promise<MaterializedSpecialist & { request: WorkerCapabilityRequest; selection: ExpertSelectionResult }> {
		if (input.signal?.aborted) {
			throw new Error("Specialist synthesis aborted.");
		}

		// PH-044, PH-045, FC-020: H-MoE, TaskProfileWriter, and WorkerExecutionContractFactory are mandatory
		if (!this.experts) {
			throw new SpecialistMaterializationError(
				"ExpertSelectionService (H-MoE) is required for specialist synthesis",
			);
		}
		if (!this.contractFactory)
			throw new SpecialistMaterializationError(
				"WorkerExecutionContractFactory is required for specialist synthesis",
			);
		if (!this.taskProfiles) {
			throw new SpecialistMaterializationError("TaskProfileWriter is required for specialist synthesis");
		}

		const evidenceRevision = input.evidenceRevision ?? 1;
		const allSpecialties = input.need.specialties ?? [input.need.specialty];
		const candidates = this.catalog.searchBySpecialties(allSpecialties);
		const certScope = {
			objectiveId: input.objectiveId,
			taskId: input.taskId,
			evidenceRevision,
			signal: input.signal,
		};

		// 1-2. When catalog candidates exist, batch JEV-031 (need) and JEV-032 (candidate fit) in one pass.
		let existingEntry: SpecialistCatalogEntry | undefined;
		if (candidates.length > 0) {
			const sharedState = {
				need: input.need,
				currentSpecialists: this.catalog.compactSummary(),
				candidates: candidates.map((c) => ({
					id: c.specialistId,
					role: c.authorityRole,
					specialties: c.specialties,
					outcomes: c.verifiedOutcomeCount,
				})),
			};
			const [needOutcome, fitOutcome] = await this.steering.requireCertificates(
				["JEV-031", "JEV-032"],
				sharedState,
				certScope,
			);
			if (needOutcome.status === "rejected") throw needOutcome.reason;
			if (fitOutcome.status === "rejected") throw fitOutcome.reason;
			const fitCert = fitOutcome.value;

			// The pick is acted on at the reversible floor on P(chosen option), and the picked candidate's own
			// absolute fit must settle a yes (advisory pass, 0.7), as the capability rerank requires.
			const fitChoice =
				choiceAct(fitCert.answers.best_candidate, undefined, "reversible") === "act"
					? (fitCert.answers.best_candidate as { choice?: string })?.choice
					: undefined;
			const fits =
				fitChoice !== undefined &&
				readNoul(fitCert.answers[`fits::${fitChoice}`], "required_true", "advisory") === "hard_pass";
			// Reusing the existing specialist needs a settled "no new one is required". Undecided or unasked
			// keeps the synthesis path rather than reusing a candidate the judgment did not endorse.
			const newSpecialist = readNoul(fitCert.answers.new_specialist_required, "required_false");
			const noNewSpecialist =
				newSpecialist !== "unasked" && settledFromBand(newSpecialist, "required_false") === false;
			if (fitChoice && fitChoice !== "none" && fits && noNewSpecialist) {
				existingEntry = this.catalog.get(fitChoice);
			}
		} else {
			await this.steering.requireCertificate(
				"JEV-031",
				{
					need: input.need,
					currentSpecialists: this.catalog.compactSummary(),
				},
				certScope,
			);
		}

		let spec: SpecialistSpec;
		let isExisting = false;

		if (existingEntry) {
			isExisting = true;
			spec = {
				schema_version: "1.0",
				specialist_id: existingEntry.specialistId,
				version: "1.0",
				objective_id: input.objectiveId,
				task_id: input.taskId,
				purpose: existingEntry.purpose,
				authority_role: existingEntry.authorityRole,
				specialties: [...existingEntry.specialties],
				mission: input.need.mission ?? existingEntry.purpose,
				cognitive_requirements: existingEntry.cognitiveRequirements,
				required_capabilities: [],
				required_tools: [],
				required_skills: [],
				resource_profiles: ["standard"],
				context_policy: { mode: "fresh", requirement_ids: [], evidence_ids: [] },
				proof_obligations: ["specialist_mission_verification"],
				lifetime: existingEntry.lifetime,
			};
		} else {
			// 3. Build SpecialistSpec
			const specialistId = `spec_${input.need.specialty}_${Date.now()}`;
			const authorityRole = input.need.authorityRole ?? "implementer";
			const cognitive: SpecialistCognitiveRequirements = {
				reasoning: input.need.cognitiveRequirements?.reasoning ?? "medium",
				vision:
					input.need.cognitiveRequirements?.vision ??
					allSpecialties.some((s) => s.toLowerCase().includes("ui") || s.toLowerCase().includes("visual")),
				long_context: input.need.cognitiveRequirements?.long_context ?? true,
				tool_calling: input.need.cognitiveRequirements?.tool_calling ?? true,
			};

			spec = {
				schema_version: "1.0",
				specialist_id: specialistId,
				version: "1.0",
				objective_id: input.objectiveId,
				task_id: input.taskId,
				purpose: input.need.purpose,
				authority_role: authorityRole,
				specialties: allSpecialties,
				mission: input.need.mission ?? input.need.purpose,
				cognitive_requirements: cognitive,
				required_capabilities: input.need.requiredCapabilities ? [...input.need.requiredCapabilities] : [],
				required_tools: input.need.requiredTools ? [...input.need.requiredTools] : [],
				required_skills: input.need.requiredSkills ? [...input.need.requiredSkills] : [],
				resource_profiles: ["standard"],
				context_policy: {
					mode: "fresh",
					requirement_ids: [],
					evidence_ids: [],
				},
				proof_obligations: ["specialist_mission_verification"],
				lifetime: "one_task",
			};

			// JEV-033: SpecialistSpec completeness
			await this.steering.requireCertificate("JEV-033", spec, {
				objectiveId: input.objectiveId,
				taskId: input.taskId,
				evidenceRevision,
				signal: input.signal,
			});
		}

		// 4. Resolve missing dependencies through capability loop (PH-045, PH-046)
		const resolvedCaps: string[] = [];
		const missingCaps: string[] = [];
		if (spec.required_capabilities.length > 0) {
			for (const capName of spec.required_capabilities) {
				if (this.capabilityController) {
					try {
						await this.capabilityController.resolveOrBuild({
							objectiveId: input.objectiveId,
							taskId: input.taskId,
							need: { requiredOutcome: capName },
							charter: input.charter,
							signal: input.signal,
						});
						resolvedCaps.push(capName);
					} catch {
						missingCaps.push(capName);
					}
				} else {
					missingCaps.push(capName);
				}
			}
		}

		const dependenciesComplete = missingCaps.length === 0;
		// Unresolved dependencies are a code fact that ends materialization; no judgment can change it.
		if (!dependenciesComplete) {
			throw new SpecialistMaterializationError(
				`Specialist dependencies could not be resolved: ${missingCaps.join(", ")}`,
			);
		}

		// JEV-034: Specialist dependencies resolution status (PH-046: never pass constant true)
		await this.steering.requireCertificate(
			"JEV-034",
			{
				spec,
				dependenciesComplete,
				resolvedCapabilities: resolvedCaps,
				missingCapabilities: missingCaps,
				availableTools: spec.required_tools,
			},
			{
				objectiveId: input.objectiveId,
				taskId: input.taskId,
				evidenceRevision,
				signal: input.signal,
			},
		);

		// 5. Select model via H-MoE (PH-040, PH-044)
		const routingBand = "expensive";
		const consequence = spec.cognitive_requirements?.reasoning === "critical" ? "critical" : "high";
		const request: WorkerCapabilityRequest = {
			schema_version: "1.0",
			request_id: `req_${Date.now()}_${randomUUID().slice(0, 6)}`,
			objective_id: input.objectiveId,
			task_id: input.taskId,
			work_class: "implement",
			worker_role: spec.authority_role,
			consequence,
			routing_band: routingBand,
			required_tools: spec.required_tools,
			required_capabilities: spec.required_capabilities,
		};
		const plan = await this.experts.plan(request, { signal: input.signal });
		const expertBinding = {
			providerId: plan.primary.provider,
			modelId: plan.primary.model_id,
			routingBand,
			capabilityTier: spec.cognitive_requirements?.reasoning === "critical" ? "tier_3" : "tier_2",
		};

		const thinkingLevel = plan.primary.thinking_level;
		if (!isOrchestrationThinkingLevel(thinkingLevel))
			throw new SpecialistMaterializationError("Expert selection returned an invalid thinking level");
		input.signal?.throwIfAborted();

		// 6. Materialize task profile via real TaskProfileWriter API (PH-041, PH-043)
		const profileResult = this.taskProfiles.createTaskProfile({
			task: spec.mission,
			model: {
				provider: expertBinding.providerId,
				modelId: expertBinding.modelId,
			},
			thinkingLevel,
			toolNames: spec.required_tools,
		});

		if (!profileResult.created || !profileResult.profileId) {
			throw new SpecialistMaterializationError(
				profileResult.reason ?? "TaskProfileWriter failed to create task profile",
			);
		}

		const profileId = profileResult.profileId;

		// Preview exactly the request native worker admission will revalidate at dispatch.
		const workerRequest: MaterializedSpecialist["workerRequest"] = {
			objectiveId: input.objectiveId,
			profileId,
			instructions: spec.mission,
			requireExactModel: true,
			authority: parseWorkerDelegationAuthorityRequest({
				role: spec.authority_role,
				model: { provider: expertBinding.providerId, modelId: expertBinding.modelId },
				thinkingLevel,
			}),
		};
		let executionContract: object;
		try {
			executionContract = this.contractFactory.createContract(workerRequest);
		} catch (error) {
			throw new SpecialistMaterializationError(error instanceof Error ? error.message : String(error));
		}
		if (!executionContract || typeof executionContract !== "object")
			throw new SpecialistMaterializationError("Native worker admission returned no contract");
		// JEV-035: Materialization fit (PH-047: receives actual spec, expertBinding, profileId, contract)
		await this.steering.requireCertificate(
			"JEV-035",
			{
				spec,
				expert: expertBinding,
				profileId,
				contract: executionContract,
				charter: input.charter,
			},
			{
				objectiveId: input.objectiveId,
				taskId: input.taskId,
				evidenceRevision,
				signal: input.signal,
			},
		);

		return {
			request,
			selection: plan,
			specialistId: spec.specialist_id,
			spec,
			expert: expertBinding,
			workerRequest,
			executionContract,
			isExisting,
		};
	}

	/**
	 * Evaluates effectiveness after a specialist attempt completes.
	 * S1A-188, PH-049: JEV-036 missing answer is a failure, no default.
	 */
	async evaluateEffectiveness(
		specialist: MaterializedSpecialist,
		hostEvidence: unknown,
		options: { objectiveId: string; taskId: string; evidenceRevision?: number } = {
			objectiveId: "obj",
			taskId: "task",
		},
	): Promise<boolean> {
		const cert = await this.steering.requireCertificate(
			"JEV-036",
			{
				specialist: specialist.spec,
				evidence: hostEvidence,
			},
			{
				objectiveId: options.objectiveId,
				taskId: options.taskId,
				evidenceRevision: options.evidenceRevision ?? 1,
			},
		);

		const missionFulfilled = readNoul(cert.answers.mission_fulfilled, "required_true", "advisory");
		if (missionFulfilled === "unasked") {
			throw new SpecialistMaterializationError("Missing JEV-036 mission_fulfilled answer");
		}
		// The advisory family's pass (0.7): retaining a specialist is reversible work.
		return missionFulfilled === "hard_pass";
	}
}
