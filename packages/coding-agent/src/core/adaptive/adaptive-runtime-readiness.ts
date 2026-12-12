/**
 * Adaptive Runtime Readiness.
 * Diagnostic gate ensuring required production wiring, Jev credentials,
 * persistence, and policy are sound before objective admission.
 * Implements LIVE_RUNTIME_WIRING.md and PH-037, PH-038.
 */

import { sha256Json } from "../../kernel/utils/sha256.ts";
import type { ExecutionCharter } from "../autonomy/execution-charter.ts";
import type { SemanticResponsibilityController } from "../dedup/semantic-responsibility-controller.ts";
import type { ExpertSelectionService } from "../expert-routing/service.ts";
import type { ObjectiveExecutionController } from "../objective-execution/objective-execution-controller.ts";
import type { SystemOneSteeringPlane } from "../steering/system-one-steering-plane.ts";
import type { AdaptiveCapabilityController } from "./adaptive-capability-controller.ts";
import type { AdaptiveResolutionController } from "./adaptive-resolution-controller.ts";
import {
	CAPABILITY_KIND_SUPPORT,
	type CapabilityKindSupport,
	verifyCapabilityKindActivationTruth,
} from "./capability-kind-support.ts";
import type { RuntimeAdaptationCoordinator } from "./runtime-adaptation-coordinator.ts";
import type { SpecialistSynthesisController } from "./specialist-synthesis-controller.ts";
import type { CapabilityKind, PortProvenance } from "./types.ts";

export interface AdaptiveRuntimeReadinessDeps {
	readonly steeringPlane?: SystemOneSteeringPlane;
	readonly adaptiveResolution?: AdaptiveResolutionController;
	readonly specialistSynthesis?: SpecialistSynthesisController;
	readonly adaptiveCapabilities?: AdaptiveCapabilityController;
	readonly responsibilityController?: SemanticResponsibilityController;
	readonly runtimeAdaptation?: RuntimeAdaptationCoordinator;
	readonly objectiveController?: ObjectiveExecutionController;
	readonly expertService?: ExpertSelectionService;
	readonly charter?: ExecutionCharter;
	readonly workerDispatcher?: unknown;
	readonly capabilityBuilder?: unknown;
	readonly runtimeUpdater?: unknown;
	readonly mechanicalVerifier?: unknown;
	readonly isUnbound?: boolean;
	/** Capability-kind support matrix; defaults to the runtime's own. */
	readonly kindSupport?: Readonly<Record<CapabilityKind, CapabilityKindSupport>>;
	readonly mode?: "production" | "test";
	readonly provenance?: PortProvenance;
}

export interface AdaptiveRuntimeStatus {
	readonly ready: boolean;
	readonly steeringModel?: string;
	readonly steeringMode?: string;
	readonly certificatePersistenceHealth: "healthy" | "degraded" | "unavailable";
	readonly controllerWiring: {
		readonly steeringPlane: boolean;
		readonly adaptiveResolution: boolean;
		readonly specialistSynthesis: boolean;
		readonly adaptiveCapability: boolean;
		readonly semanticResponsibility: boolean;
		readonly hmoeService: boolean;
		readonly runtimeAdaptation: boolean;
		readonly objectiveExecution: boolean;
	};
	readonly charterDigest?: string;
	readonly specialistCatalogRevision: number;
	readonly capabilityCatalogRevision: number;
	readonly responsibilityDiscoveryMethods: readonly string[];
	readonly hmoeHealth: "healthy" | "degraded" | "unavailable";
	/**
	 * Per-kind activation truth (ACT-001, ACT-006). An unavailable optional kind is reported and
	 * does not make the runtime unready; an advertised kind with no owner does.
	 */
	readonly capabilityKindSupport: readonly CapabilityKindSupport[];
	readonly issues: readonly string[];
}

export class AdaptiveRuntimeReadiness {
	private readonly deps: AdaptiveRuntimeReadinessDeps;

	constructor(deps: AdaptiveRuntimeReadinessDeps) {
		this.deps = deps;
	}

	getStatus(): AdaptiveRuntimeStatus {
		const issues: string[] = [];

		const matrix = this.deps.adaptiveCapabilities?.kindSupport ?? this.deps.kindSupport ?? CAPABILITY_KIND_SUPPORT;
		for (const broken of verifyCapabilityKindActivationTruth(matrix)) {
			issues.push(`capability kind '${broken.kind}': ${broken.detail} (ACT-002)`);
		}
		const patchAdapter = this.deps.runtimeAdaptation?.runtimeUpdater;
		if (matrix.runtime_patch?.available && !patchAdapter)
			issues.push("Missing transactional runtime patch adapter (PH-080)");

		if (this.deps.isUnbound === true) {
			issues.push(
				"Session adaptive ports are unbound (Phase A). Complete Phase B adaptive binding before asserting readiness (ERC-002)",
			);
		}

		const steeringPlane = Boolean(this.deps.steeringPlane);
		const adaptiveResolution = Boolean(this.deps.adaptiveResolution);
		const specialistSynthesis = Boolean(this.deps.specialistSynthesis);
		const adaptiveCapability = Boolean(this.deps.adaptiveCapabilities);
		const semanticResponsibility = Boolean(this.deps.responsibilityController);
		const hmoeService = Boolean(this.deps.expertService);
		const runtimeAdaptation = Boolean(this.deps.runtimeAdaptation);
		const objectiveExecution = Boolean(this.deps.objectiveController);

		if (!steeringPlane) issues.push("steeringPlane (SystemOneSteeringPlane) is not wired");
		if (!adaptiveResolution) issues.push("adaptiveResolution (AdaptiveResolutionController) is not wired");
		if (!specialistSynthesis) issues.push("specialistSynthesis (SpecialistSynthesisController) is not wired");
		if (!adaptiveCapability) issues.push("adaptiveCapabilities (AdaptiveCapabilityController) is not wired");
		if (!semanticResponsibility)
			issues.push("responsibilityController (SemanticResponsibilityController) is not wired");
		if (!hmoeService) issues.push("expertService (ExpertSelectionService H-MoE) is not wired");
		if (!runtimeAdaptation) issues.push("runtimeAdaptation (RuntimeAdaptationCoordinator) is not wired");
		if (!objectiveExecution) issues.push("objectiveController (ObjectiveExecutionController) is not wired");

		const isProduction = this.deps.mode === "production" || this.deps.provenance === "production-live";
		if (isProduction) {
			const required = {
				workerDispatcher: ["ERC-007", "dispatch", "dispatchEscalated", "continueWorker", "dispatchSpecialist"],
				capabilityBuilder: ["ERC-004, PRC-007, PRC-040", "build"],
				runtimeUpdater: ["ERC-003", "createTool", "getState", "settle", "cancel"],
				patchAdapter: [
					"PH-080",
					"createSnapshot",
					"applyUpdate",
					"verifyRuntime",
					"runTaskProof",
					"rollback",
					"commit",
				],
				mechanicalVerifier: ["ERC-005, RCG-022", "verifyCandidate", "verifyActivation", "runTaskSpecificProof"],
			} as const;
			for (const name of Object.keys(required) as (keyof typeof required)[]) {
				const [code, ...methods] = required[name];
				if (name === "patchAdapter" && !patchAdapter) continue;
				if (name === "runtimeUpdater" && !this.deps.runtimeUpdater && patchAdapter) continue;
				const port = (name === "patchAdapter" ? patchAdapter : this.deps[name]) as
					| Record<string, unknown>
					| undefined;
				if (!port) {
					issues.push(`${name} is not wired (${code})`);
					continue;
				}
				if (port.provenance === "unbound" || port.provenance === "test-fixture") {
					issues.push(`${name} has non-live provenance (ERC-008)`);
				}
				if (port.isSynthetic || port.isDummy || port.isNoOp === true || port.isAlwaysPass === true) {
					issues.push(`${name} is synthetic, dummy, no-op or always-pass (${code})`);
				}
				for (const method of methods) {
					if (typeof port[method] !== "function") issues.push(`${name} lacks ${method} (${code})`);
				}
			}
			if (!this.deps.charter || ("isDummy" in this.deps.charter && this.deps.charter.isDummy)) {
				issues.push("ExecutionCharter is missing or a dummy charter (ERC-007)");
			}
		}

		const steeringModel = this.deps.steeringPlane?.policy?.model?.id;
		const steeringMode = this.deps.steeringPlane?.policy?.mode;

		let certHealth: "healthy" | "degraded" | "unavailable" = "healthy";
		if (!this.deps.steeringPlane) {
			certHealth = "unavailable";
		} else if (!this.deps.steeringPlane.certificates?.hasDurableBackend()) {
			certHealth = "degraded";
		}

		const specRev = this.deps.specialistSynthesis?.catalog?.revision?.() ?? 1;
		const capRev = this.deps.adaptiveCapabilities?.catalog?.revision?.() ?? 1;

		const ready = issues.length === 0 && certHealth !== "unavailable" && Boolean(steeringModel);

		const charterDigest = this.deps.charter ? sha256Json(this.deps.charter) : undefined;

		return {
			ready,
			steeringModel,
			steeringMode,
			certificatePersistenceHealth: certHealth,
			controllerWiring: {
				steeringPlane,
				adaptiveResolution,
				specialistSynthesis,
				adaptiveCapability,
				semanticResponsibility,
				hmoeService,
				runtimeAdaptation,
				objectiveExecution,
			},
			charterDigest,
			specialistCatalogRevision: specRev,
			capabilityCatalogRevision: capRev,
			responsibilityDiscoveryMethods: this.deps.responsibilityController?.discoveryMethods ?? [],
			hmoeHealth: hmoeService ? "healthy" : "unavailable",
			capabilityKindSupport: Object.values(matrix),
			issues,
		};
	}

	assertReady(input?: {
		systemOneRequired?: boolean;
		startOnly?: boolean;
		adaptiveEnabled?: boolean;
		profile?: { systemOneRequired?: boolean; startOnly?: boolean; adaptiveEnabled?: boolean };
	}): void {
		const p = input?.profile ?? input;
		const status = this.getStatus();

		if (p?.systemOneRequired && status.certificatePersistenceHealth !== "healthy") {
			throw new Error(
				"Adaptive runtime is not ready: Durable certificate persistence backend is required in system_one_required mode (FC-004)",
			);
		}

		const isRequired = p === undefined || p.systemOneRequired || p.startOnly || p.adaptiveEnabled;

		if (isRequired && !status.ready) {
			throw new Error(`Adaptive runtime is not ready: ${status.issues.join("; ")}`);
		}
	}
}
