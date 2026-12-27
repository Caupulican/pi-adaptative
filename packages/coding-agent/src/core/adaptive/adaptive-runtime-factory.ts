/**
 * Adaptive Runtime Factory.
 * Constructs production and test compositions of the adaptive runtime stack.
 * Implements PRODUCTION_COMPOSITION.md, PRC-001..PRC-010, PRC-020..PRC-025.
 */

import type { Api, Model } from "@caupulican/pi-ai";
import { compileExecutionCharter, type ExecutionCharter } from "../autonomy/execution-charter.ts";
import { CandidateDiscoveryService } from "../dedup/candidate-discovery.ts";
import { ResponsibilityRegistry } from "../dedup/responsibility-registry.ts";
import { SemanticResponsibilityController } from "../dedup/semantic-responsibility-controller.ts";
import { WaiverStore } from "../dedup/waiver-store.ts";
import type { ExpertCatalog } from "../expert-routing/catalog.ts";
import { ExpertOutcomeRecorder } from "../expert-routing/outcome-recorder.ts";
import { ExpertOutcomeStore } from "../expert-routing/outcome-store.ts";
import { ExpertSelectionService } from "../expert-routing/service.ts";
import type { RouteChoiceJudge } from "../expert-routing/system-one-choice.ts";
import type { ModelAdaptationStore } from "../models/adaptation-store.ts";
import type { FitnessStore } from "../models/fitness-store.ts";
import type { ModelRegistry } from "../models/model-registry.ts";
import {
	ObjectiveExecutionController,
	type ObjectiveExecutionControllerDeps,
} from "../objective-execution/objective-execution-controller.ts";
import type { RuntimeUpdateController } from "../orchestration/runtime-update-controller.ts";
import type { TaskProfileWriterPort } from "../orchestration/task-profile-writer.ts";
import { emptyProjection } from "../orchestration/task-runtime-projection.ts";
import type { WorkerModelPinPolicy } from "../orchestration/worker-model-pins.ts";
import type { SteeringCertificateStore } from "../steering/certificate-store.ts";
import { SystemOneSteeringPlane } from "../steering/system-one-steering-plane.ts";
import { steeringCertificatesFile } from "../storage/agent-paths.ts";
import {
	AdaptiveCapabilityController,
	type AdaptiveCapabilityControllerDeps,
} from "./adaptive-capability-controller.ts";
import { AdaptiveResolutionController } from "./adaptive-resolution-controller.ts";
import { AdaptiveRuntimeReadiness } from "./adaptive-runtime-readiness.ts";
import { CapabilityCatalog } from "./capability-catalog.ts";
import { type CapabilityKindSupportContext, resolveCapabilityKindSupport } from "./capability-kind-support.ts";
import type { CapabilityProofRunnerPort } from "./capability-proof-runner.ts";
import { RuntimeAdaptationCoordinator, type RuntimeUpdateAdapter } from "./runtime-adaptation-coordinator.ts";
import { SpecialistCatalog } from "./specialist-catalog.ts";
import {
	SpecialistSynthesisController,
	type WorkerExecutionContractFactory,
} from "./specialist-synthesis-controller.ts";

export interface AdaptiveRuntimeStack {
	readonly provenance?: "production-live" | "test-fixture";
	readonly steeringPlane: SystemOneSteeringPlane;
	readonly certificateStore: SteeringCertificateStore;
	readonly expertService: ExpertSelectionService;
	readonly expertCatalog: ExpertCatalog;
	readonly runtimeAdaptation: RuntimeAdaptationCoordinator;
	readonly capabilityCatalog: CapabilityCatalog;
	readonly adaptiveCapabilities: AdaptiveCapabilityController;
	readonly specialistCatalog: SpecialistCatalog;
	readonly specialistSynthesis: SpecialistSynthesisController;
	readonly responsibilityRegistry: ResponsibilityRegistry;
	readonly responsibilityController: SemanticResponsibilityController;
	readonly adaptiveResolution: AdaptiveResolutionController;
	readonly objectiveController: ObjectiveExecutionController;
	readonly charter: ExecutionCharter;
	readonly readiness: AdaptiveRuntimeReadiness;
}

export interface CreateAdaptiveRuntimeStackOptions {
	readonly mode?: "production" | "test";
	readonly agentDir?: string;
	readonly persistentPath?: string;
	readonly steeringPlane?: SystemOneSteeringPlane;
	readonly charter?: ExecutionCharter;
	readonly runtimeUpdateAdapter?: RuntimeUpdateAdapter;
	readonly runtimeUpdateController?: RuntimeUpdateController;
	/** The objective controller reconciles through the live session. */
	readonly objectiveRuntime?: ObjectiveExecutionControllerDeps["runtime"];
	/** Pre-built objective execution controller to reuse instead of constructing a new one. */
	readonly objectiveController?: ObjectiveExecutionController;
	/** Pre-built adaptive runtime readiness gate to validate and reuse instead of constructing a new one. */
	readonly readiness?: AdaptiveRuntimeReadiness;
	/** Loop mode the objective controller reports (`getMode`); the session's own setting wins at run time. */
	readonly loopMode?: ObjectiveExecutionControllerDeps["mode"];
	readonly completionProfile?: ObjectiveExecutionControllerDeps["completionProfile"];
	/** Root-owned advisor evidence; worker dispatch never receives this port. */
	readonly reviewer?: ObjectiveExecutionControllerDeps["reviewer"];
	readonly modelRegistry?: ModelRegistry;
	readonly getCandidateModels?: () => readonly Model<Api>[];
	readonly fitnessStore?: FitnessStore;
	readonly adaptationStore?: ModelAdaptationStore;
	/** System One, when bound: H-MoE's selection asks it to choose the primary expert. */
	readonly getSelectionJudge?: () => RouteChoiceJudge | undefined;
	readonly modelPinPolicy?: WorkerModelPinPolicy;
	readonly isModelExhausted?: (model: Model<Api>) => boolean;
	readonly taskProfiles?: TaskProfileWriterPort;
	readonly contractFactory?: WorkerExecutionContractFactory;
	readonly capabilityBuilder?: AdaptiveCapabilityControllerDeps["builder"];
	readonly mechanicalVerifier?: AdaptiveCapabilityControllerDeps["mechanicalVerifier"];
	readonly capabilityActivators?: AdaptiveCapabilityControllerDeps["activators"];
	readonly workerDispatcher?: ObjectiveExecutionControllerDeps["workerDispatcher"];
	readonly cwd?: string;
	/** Agent-owned root synthesized capability artifacts are written to and proved against. */
	readonly capabilityArtifactRoot?: string;
	readonly isSynthetic?: boolean;
	/** Root semantic project rules, consulted at task postflight and completion. */
	readonly projectRules?: ObjectiveExecutionControllerDeps["projectRules"];
	/** Bounded execution owner for the ephemeral-script activation smoke (ACT-007). */
	readonly proofRunner?: CapabilityProofRunnerPort;
	/** Live extension runtime owning extension activation and lookup (ACT-009). */
	readonly extensionRuntime?: AdaptiveCapabilityControllerDeps["extensionRuntime"];
	/** Session facts that decide conditionally-supported capability kinds (ACT-001). */
	readonly kindSupportContext?: CapabilityKindSupportContext;
}

/**
 * Production Adaptive Runtime Stack Factory.
 * Enforces live production dependencies, rejects synthetic fixtures,
 * wires live H-MoE, TaskProfileWriter, DurableTaskRuntime, and asserts live readiness.
 * Implements PRC-001..PRC-010, PRC-020..PRC-025, and ERC-001..ERC-008.
 */
export function createProductionAdaptiveRuntimeStack(options: CreateAdaptiveRuntimeStackOptions): AdaptiveRuntimeStack {
	// PRC-010: Reject synthetic fixtures in production mode
	if (options.isSynthetic === true || (options as any).synthetic === true || (options as any).isTestFixture === true) {
		throw new Error("Test fixtures rejected in production mode (PRC-010)");
	}

	// PRC-020: Live ModelRegistry mandatory
	if (!options.modelRegistry) {
		throw new Error("Production adaptive runtime requires ModelRegistry (PRC-020)");
	}

	const objectiveRuntime = options.objectiveRuntime;
	if (
		typeof objectiveRuntime?.reconcileObjective !== "function" ||
		("isDummy" in objectiveRuntime && objectiveRuntime.isDummy)
	) {
		throw new Error("Production adaptive runtime requires live objective reconciliation (PRC-003)");
	}

	// PRC-004: Actual ExecutionCharter mandatory
	if (!options.charter) {
		throw new Error("Production adaptive runtime requires actual ExecutionCharter (PRC-004)");
	}

	// PRC-005: Actual TaskProfileWriter mandatory
	const taskProfiles = options.taskProfiles;
	if (
		typeof taskProfiles?.createTaskProfile !== "function" ||
		typeof taskProfiles.inspectTaskProfileOptions !== "function" ||
		("isDummy" in taskProfiles && taskProfiles.isDummy)
	) {
		throw new Error("Production adaptive runtime requires TaskProfileWriter (PRC-005)");
	}

	// PRC-006: Real WorkerExecutionContract materializer mandatory
	if (
		typeof options.contractFactory?.createContract !== "function" ||
		("isDummy" in options.contractFactory && options.contractFactory.isDummy)
	) {
		throw new Error("Production adaptive runtime requires WorkerExecutionContract materializer (PRC-006)");
	}

	// ERC-003, PRC-002: RuntimeUpdateController mandatory and not a no-op
	const reloadFn =
		(options.runtimeUpdateController as any)?.deps?.reload ?? (options.runtimeUpdateController as any)?.reload;
	const reloadStr = reloadFn?.toString?.().replace(/\s+/g, "") ?? "";
	const isReloadNoOp =
		reloadStr === "async()=>{}" ||
		reloadStr === "()=>Promise.resolve()" ||
		reloadStr === "async()=>undefined" ||
		reloadStr === "()=>undefined";

	if (isReloadNoOp) {
		throw new Error("Missing or no-op RuntimeUpdateController rejected in production mode (ERC-003)");
	}

	const stack = assembleAdaptiveRuntimeStack(
		options,
		"production-live",
		objectiveRuntime,
		taskProfiles,
		options.charter,
	);

	const readinessArgs = {
		systemOneRequired: Boolean(
			options.persistentPath || options.agentDir || stack.certificateStore.hasDurableBackend(),
		),
		startOnly: true,
		adaptiveEnabled: true,
	};
	// PRC-008, ERC-002: Live readiness assertion enforced before completion of construction,
	// including against the actual assembled stack when a caller supplies options.readiness.
	if (options.readiness) {
		const assemblyReadiness = new AdaptiveRuntimeReadiness({
			steeringPlane: stack.steeringPlane,
			adaptiveResolution: stack.adaptiveResolution,
			specialistSynthesis: stack.specialistSynthesis,
			adaptiveCapabilities: stack.adaptiveCapabilities,
			responsibilityController: stack.responsibilityController,
			runtimeAdaptation: stack.runtimeAdaptation,
			objectiveController: stack.objectiveController,
			expertService: stack.expertService,
			charter: stack.charter,
			workerDispatcher: options.workerDispatcher,
			capabilityBuilder: options.capabilityBuilder,
			runtimeUpdater: options.runtimeUpdateController,
			mechanicalVerifier: options.mechanicalVerifier,
			provenance: stack.provenance,
			mode: options.mode,
		});
		assemblyReadiness.assertReady(readinessArgs);
	}
	stack.readiness.assertReady(readinessArgs);

	return stack;
}

/**
 * Common assembly helper for both production and test stacks.
 */
function assembleAdaptiveRuntimeStack(
	options: CreateAdaptiveRuntimeStackOptions,
	provenance: "production-live" | "test-fixture",
	objectiveRuntime: ObjectiveExecutionControllerDeps["runtime"],
	taskProfiles: TaskProfileWriterPort,
	charter: ExecutionCharter,
): AdaptiveRuntimeStack {
	// 1. Steering certificate store and steering plane
	const steeringPlane =
		options.steeringPlane ??
		new SystemOneSteeringPlane({
			persistentPath:
				options.persistentPath ?? (options.agentDir ? steeringCertificatesFile(options.agentDir) : undefined),
		});

	// 2. H-MoE expert selection plane (PRC-020..PRC-025)
	const expertOutcomeStore = new ExpertOutcomeStore();
	const expertOutcomeRecorder = new ExpertOutcomeRecorder(expertOutcomeStore);
	const { expertCatalog, expertService } = ExpertSelectionService.assemble(
		{
			getCandidateModels: options.getCandidateModels,
			modelRegistry: options.modelRegistry,
			fitnessStore: options.fitnessStore,
			adaptationStore: options.adaptationStore,
			modelPinPolicy: options.modelPinPolicy,
			isModelExhausted: options.isModelExhausted,
		},
		options.getSelectionJudge,
		expertOutcomeStore,
	);

	// 3. Runtime adaptation coordinator
	const runtimeAdaptation = new RuntimeAdaptationCoordinator(steeringPlane, options.runtimeUpdateAdapter);

	// 4. Capability controller
	const capabilityCatalog = new CapabilityCatalog();
	const adaptiveCapabilities = new AdaptiveCapabilityController({
		steering: steeringPlane,
		catalog: capabilityCatalog,
		experts: expertService,
		builder: options.capabilityBuilder,
		mechanicalVerifier: options.mechanicalVerifier,
		runtimeAdaptation,
		activators: options.capabilityActivators,
		// Activation owners: bounded execution for the ephemeral-script smoke, and the live
		// extension runtime for extension load + registry lookup (ACT-007, ACT-009).
		proofRunner: options.proofRunner,
		extensionRuntime: options.extensionRuntime,
		cwd: options.cwd,
		capabilityArtifactRoot: options.capabilityArtifactRoot,
		// Availability is resolved against this session: a kind whose precondition is unmet here is
		// unavailable here, rather than advertised and then failing at activation.
		kindSupport: resolveCapabilityKindSupport({
			...options.kindSupportContext,
			transactionalPatches: Boolean(options.runtimeUpdateAdapter),
		}),
	});

	// 5. Specialist synthesis
	const specialistCatalog = new SpecialistCatalog();
	const specialistSynthesis = new SpecialistSynthesisController({
		steering: steeringPlane,
		catalog: specialistCatalog,
		experts: expertService,
		capabilityController: adaptiveCapabilities,
		taskProfiles,
		contractFactory: options.contractFactory,
	});

	// 6. Semantic dedup / responsibility
	const responsibilityRegistry = new ResponsibilityRegistry();
	const responsibilityDiscovery = new CandidateDiscoveryService({
		registry: responsibilityRegistry,
	});
	const waiverStore = new WaiverStore();
	const responsibilityController = new SemanticResponsibilityController({
		steering: steeringPlane,
		registry: responsibilityRegistry,
		discovery: responsibilityDiscovery,
		waivers: waiverStore,
	});

	// 7. Adaptive resolution
	const adaptiveResolution = new AdaptiveResolutionController({
		steering: steeringPlane,
		specialistCatalog,
		capabilityCatalog,
	});

	// 8. Objective execution controller
	const objectiveController =
		options.objectiveController ??
		new ObjectiveExecutionController({
			runtime: objectiveRuntime,
			...(options.loopMode ? { mode: options.loopMode } : {}),
			...(options.completionProfile ? { completionProfile: options.completionProfile } : {}),
			...(options.reviewer ? { reviewer: options.reviewer } : {}),
			steeringPlane,
			adaptiveResolution,
			specialistSynthesis,
			adaptiveCapabilities,
			responsibilityController,
			expertSelector: expertService,
			outcomeRecorder: expertOutcomeRecorder,
			executionCharter: charter,
			workerDispatcher: options.workerDispatcher,
			projectRules: options.projectRules,
		});

	// 9. Adaptive runtime readiness
	const readiness =
		options.readiness ??
		new AdaptiveRuntimeReadiness({
			steeringPlane,
			adaptiveResolution,
			specialistSynthesis,
			adaptiveCapabilities,
			responsibilityController,
			runtimeAdaptation,
			objectiveController,
			expertService,
			charter,
			workerDispatcher: options.workerDispatcher,
			capabilityBuilder: options.capabilityBuilder,
			runtimeUpdater: options.runtimeUpdateController,
			mechanicalVerifier: options.mechanicalVerifier,
			provenance,
			mode: options.mode,
		});

	return {
		provenance,
		steeringPlane,
		certificateStore: steeringPlane.certificates,
		expertService,
		expertCatalog,
		runtimeAdaptation,
		capabilityCatalog,
		adaptiveCapabilities,
		specialistCatalog,
		specialistSynthesis,
		responsibilityRegistry,
		responsibilityController,
		adaptiveResolution,
		objectiveController,
		charter,
		readiness,
	};
}

/**
 * Test Adaptive Runtime Stack Factory.
 * Provides fallback mock fixtures for unit and regression testing.
 */
export function createTestAdaptiveRuntimeStack(options: CreateAdaptiveRuntimeStackOptions = {}): AdaptiveRuntimeStack {
	const objectiveRuntime = options.objectiveRuntime ?? { reconcileObjective: async () => emptyProjection() };
	const taskProfiles = options.taskProfiles ?? {
		createTaskProfile: () => ({ created: true, profileId: `prof-${Date.now()}` }),
		inspectTaskProfileOptions: () => ({
			baseProfiles: [],
			inheritedToolNames: [],
			models: [],
		}),
	};

	const charter =
		options.charter ??
		compileExecutionCharter({
			objectiveId: "test-objective",
			prompt: "Perform safe scoped execution",
		});

	const capabilityBuilder = options.capabilityBuilder ?? {
		build: async (spec) => ({
			capabilityId: spec.capability_id,
			kind: spec.kind,
			code: "// test synthesized capability",
			digest: "cap-digest-test",
		}),
	};

	const contractFactory: WorkerExecutionContractFactory = options.contractFactory ?? {
		createContract: (request) => ({ schemaVersion: 1, profileId: request.profileId, authority: request.authority }),
	};

	return assembleAdaptiveRuntimeStack(
		{
			...options,
			capabilityBuilder,
			mechanicalVerifier: options.mechanicalVerifier ?? {
				verifyCandidate: async (candidate) => ({
					passed: Boolean(candidate.code && candidate.digest),
					testCount: 1,
					failures: [],
				}),
				verifyActivation: async () => true,
				runTaskSpecificProof: async () => "task_proof_verified",
			},
			contractFactory,
		},
		"test-fixture",
		objectiveRuntime,
		taskProfiles,
		charter,
	);
}

/**
 * Dispatcher factory: routes to createProductionAdaptiveRuntimeStack when mode === "production"
 * or creates test stack when mode === "test" or defaults to test when unconfigured.
 */
export function createAdaptiveRuntimeStack(options: CreateAdaptiveRuntimeStackOptions = {}): AdaptiveRuntimeStack {
	if (options.mode === "production") {
		return createProductionAdaptiveRuntimeStack(options);
	}
	return createTestAdaptiveRuntimeStack(options);
}
