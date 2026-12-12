/**
 * Adaptive Capability Controller.
 * Resolves, synthesizes, tests, activates, and records lifecycle of capabilities.
 * Implements S1A-070..S1A-081, S1A-140, S1A-141, JEV-009..JEV-016.
 */

import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readBoundedFileSync } from "../../kernel/storage/bounded-file.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import type { ExecutionCharter } from "../autonomy/execution-charter.ts";
import { EXPERT_ROUTING_SCHEMA_VERSION, type WorkerCapabilityRequest } from "../expert-routing/contracts.ts";
import type { ExpertSelectionService } from "../expert-routing/service.ts";
import type { AdaptationProjection } from "../operator-projection/types.ts";
import { MAX_WORKER_ARTIFACT_HASH_BYTES } from "../orchestration/worker-result-adapter.ts";
import type { SystemOneSteeringPlane } from "../steering/system-one-steering-plane.ts";
import type { CapabilityCatalog } from "./capability-catalog.ts";
import {
	CAPABILITY_KIND_SUPPORT,
	type CapabilityKindSupport,
	replanToSupportedKind,
	supportedCapabilityKinds,
} from "./capability-kind-support.ts";
import {
	artifactLoadProofSource,
	capabilityArtifactPath,
	compileCapabilityProofObligations,
	compileNodeProofCommand,
} from "./capability-proof-obligations.ts";
import type { CapabilityProofRunnerPort } from "./capability-proof-runner.ts";
import { type CapabilityNeed, CapabilityResolver } from "./capability-resolution.ts";
import type { RuntimeAdaptationCoordinator } from "./runtime-adaptation-coordinator.ts";
import type {
	CapabilityGap,
	CapabilityKind,
	CapabilityRecord,
	CapabilitySpec,
	EstablishedCapability,
	PortProvenance,
} from "./types.ts";

export interface CandidateArtifact {
	readonly capabilityId: string;
	readonly kind: CapabilityKind;
	readonly code: string;
	readonly digest: string;
	readonly diff?: string;
	readonly artifactUri?: string;
	readonly changedFiles?: readonly string[];
	readonly builderEvidence?: Record<string, unknown>;
	readonly provenance?: PortProvenance;
}

export interface CandidateVerificationResult {
	readonly passed: boolean;
	readonly testCount: number;
	readonly failures: readonly string[];
}

export interface CapabilityActivator {
	activate(
		candidate: CandidateArtifact,
		spec: CapabilitySpec,
		signal?: AbortSignal,
	): Promise<{ active: boolean; projection: unknown }>;
}

export class UnsupportedCapabilityKindError extends Error {
	readonly requestedKind: CapabilityKind;
	readonly reason: string;

	constructor(requestedKind: CapabilityKind, reason: string) {
		super(
			`Capability kind '${requestedKind}' is not activatable by this runtime and no adequate supported kind replaces it: ${reason} (ACT-005)`,
		);
		this.name = "UnsupportedCapabilityKindError";
		this.requestedKind = requestedKind;
		this.reason = reason;
	}
}

/** Returns the kind to build, replanning an unsupported request or refusing it outright. */
export function resolveActivatableKind(
	requestedKind: CapabilityKind,
	matrix: Readonly<Record<CapabilityKind, CapabilityKindSupport>>,
): CapabilityKind {
	const replanned = replanToSupportedKind(requestedKind, matrix);
	if (!replanned) {
		throw new UnsupportedCapabilityKindError(
			requestedKind,
			matrix[requestedKind]?.reason ?? "no support record for this kind",
		);
	}
	return replanned;
}

/**
 * Digest of the artifact's bytes on disk, or null when it has none.
 *
 * The path comes from `fileURLToPath`, never from stripping the `file://` prefix: a file URL
 * percent-encodes characters that are legal in paths (`~` becomes `%7E`) and carries a leading
 * slash before a Windows drive letter, so a string strip yields a path that exists nowhere.
 */
export function computeArtifactDiskDigest(artifactUri: string): string | null {
	try {
		const filePath = artifactUri.startsWith("file:") ? fileURLToPath(artifactUri) : artifactUri;
		return sha256Hex(readBoundedFileSync(filePath, MAX_WORKER_ARTIFACT_HASH_BYTES, "Capability artifact"));
	} catch {
		return null;
	}
}

export interface ResolveOrBuildInput {
	objectiveId: string;
	taskId: string;
	need: CapabilityNeed;
	charter?: ExecutionCharter;
	evidenceRevision?: number;
	signal?: AbortSignal;
}

export interface AdaptiveCapabilityControllerDeps {
	readonly steering: SystemOneSteeringPlane;
	/** Told when a capability is being built, verified or activated, and `undefined` when synthesis ends. */
	readonly onAdaptation?: (adaptation: AdaptationProjection | undefined) => void;
	readonly catalog: CapabilityCatalog;
	readonly resolver?: CapabilityResolver;
	readonly experts?: ExpertSelectionService;
	readonly builder?: {
		build(spec: CapabilitySpec, signal?: AbortSignal, expertBinding?: unknown): Promise<CandidateArtifact>;
	};
	readonly mechanicalVerifier?: {
		verifyCandidate(candidate: CandidateArtifact, spec: CapabilitySpec): Promise<CandidateVerificationResult>;
		verifyActivation(activation: unknown, spec: CapabilitySpec): Promise<boolean>;
		runTaskSpecificProof?(spec: CapabilitySpec, signal?: AbortSignal): Promise<string>;
	};
	readonly activators?: Partial<Record<CapabilityKind, CapabilityActivator>>;
	readonly activator?: CapabilityActivator;
	readonly runtimeAdaptation: RuntimeAdaptationCoordinator;
	/** Bounded execution owner for the ephemeral-script activation smoke (ACT-007). */
	readonly proofRunner?: CapabilityProofRunnerPort;
	/** Session working directory the activation smoke runs in. */
	readonly cwd?: string;
	/**
	 * Agent-owned root synthesized capability artifacts are written to and proved against.
	 * Never inside the project worktree: a synthesized artifact is runtime state, not a project
	 * source change.
	 */
	readonly capabilityArtifactRoot?: string;
	/** Live extension runtime: loads an extension by path and exposes the active registry (ACT-009). */
	readonly extensionRuntime?: {
		reload(extensionPath: string): Promise<void>;
		listActive(): readonly { name: string; path: string }[];
	};
	/** Capability-kind support matrix; defaults to the runtime's own. */
	readonly kindSupport?: Readonly<Record<CapabilityKind, CapabilityKindSupport>>;
}

export class AdaptiveCapabilityController {
	readonly steering: SystemOneSteeringPlane;
	readonly catalog: CapabilityCatalog;
	readonly resolver: CapabilityResolver;
	private readonly deps: AdaptiveCapabilityControllerDeps;
	private adaptationSink?: (adaptation: AdaptationProjection | undefined) => void;

	/** Late-bound: the session that owns the operator projection binds it after the stack is built. */
	setAdaptationSink(sink: ((adaptation: AdaptationProjection | undefined) => void) | undefined): void {
		this.adaptationSink = sink;
	}

	private reportAdaptation(label: string, state: AdaptationProjection["state"] | undefined): void {
		this.adaptationSink?.(state ? { kind: "capability", label, state } : undefined);
	}
	private readonly experts?: ExpertSelectionService;
	private readonly builder?: AdaptiveCapabilityControllerDeps["builder"];
	private readonly mechanicalVerifier?: AdaptiveCapabilityControllerDeps["mechanicalVerifier"];
	private readonly activator?: CapabilityActivator;
	private readonly activators = new Map<CapabilityKind, CapabilityActivator>();
	/** The capability kinds this runtime can actually activate (ACT-001). */
	readonly kindSupport: Readonly<Record<CapabilityKind, CapabilityKindSupport>>;
	constructor(deps: AdaptiveCapabilityControllerDeps) {
		this.deps = deps;
		this.adaptationSink = deps.onAdaptation;
		this.steering = deps.steering;
		this.catalog = deps.catalog;
		this.resolver = deps.resolver ?? new CapabilityResolver(this.catalog, this.steering);
		this.experts = deps.experts;
		this.builder = deps.builder;
		this.mechanicalVerifier = deps.mechanicalVerifier;
		this.activator = deps.activator;
		this.kindSupport = deps.kindSupport ?? CAPABILITY_KIND_SUPPORT;

		this.registerDefaultActivators();
		if (deps.activators) {
			for (const [k, v] of Object.entries(deps.activators)) {
				if (v) this.activators.set(k as CapabilityKind, v);
			}
		}
	}

	/**
	 * Registers an activator for every kind the runtime can actually activate, and none for the
	 * kinds it cannot. An unsupported kind therefore has no activator at all, so activation fails
	 * closed at the "no activator registered" check rather than returning a metadata projection.
	 */
	private registerDefaultActivators(): void {
		// The approval may have waited on steering. Recheck the file immediately before the host loads it.
		const verifiedPath = (candidate: CandidateArtifact) => {
			if (
				!candidate.artifactUri ||
				!candidate.digest ||
				computeArtifactDiskDigest(candidate.artifactUri) !== candidate.digest
			) {
				throw new Error("Activation requires the approved artifact on disk (ACT-007, ACT-009)");
			}
			return fileURLToPath(candidate.artifactUri);
		};
		this.activators.set("ephemeral_script", {
			activate: async (candidate, spec, signal) => {
				const code = candidate.code ?? "";
				if (!code || code.trim().length === 0) {
					throw new Error("Empty code for ephemeral script (ERC-030)");
				}
				// ACT-007: the smoke is an actual bounded execution of the artifact. A syntax check and a
				// digest say the bytes are well-formed, not that the capability runs.
				const proofRunner = this.deps.proofRunner;
				if (!proofRunner) {
					throw new Error(
						"Ephemeral script activation requires the capability proof runner for its execution smoke (ACT-007)",
					);
				}
				const scriptPath = verifiedPath(candidate);
				const smoke = await proofRunner.runProof({
					proofId: `${spec.capability_id}:activation_smoke`,
					kind: "task_specific_test",
					command: compileNodeProofCommand(artifactLoadProofSource(scriptPath, "invoke")),
					cwd: this.deps.cwd ?? dirname(scriptPath),
					signal,
				});
				if (smoke.status !== "passed") {
					throw new Error(
						`Ephemeral script activation smoke failed for '${spec.capability_id}' (exit ${smoke.exitCode}): ${smoke.outputTail.trim()} (ACT-007)`,
					);
				}

				return {
					active: true,
					projection: {
						operationId: `op-ephemeral-${spec.capability_id}`,
						capabilityId: candidate.capabilityId,
						kind: "ephemeral_script",
						scriptPath,
						lookupResult: "active_ephemeral",
						smokeEvidence: smoke.evidenceRef,
						smokeExitCode: smoke.exitCode,
						smokeOutputDigest: smoke.outputDigest,
						smokeElapsedMs: smoke.elapsedMs,
						digest: candidate.digest,
						activatedAt: new Date().toISOString(),
					},
				};
			},
		});

		this.activators.set("extension", {
			activate: async (candidate, spec) => {
				const extensions = this.deps.extensionRuntime;
				if (!extensions) {
					throw new Error("Extension activation requires the live extension runtime (ACT-009)");
				}
				const extensionPath = verifiedPath(candidate);

				// ACT-009: the real owner loads it, and the live registry is queried afterwards. A reload
				// that raises, or a registry that does not contain the extension, is not activation.
				await extensions.reload(extensionPath);
				const loaded = extensions.listActive().find((active) => active.path === extensionPath);
				if (!loaded) {
					throw new Error(
						`Extension '${spec.capability_id}' is absent from the live extension registry after reload (ACT-009)`,
					);
				}

				return {
					active: true,
					projection: {
						operationId: `op-extension-${spec.capability_id}`,
						capabilityId: candidate.capabilityId,
						kind: "extension",
						extensionId: loaded.name,
						extensionPath,
						lookupResult: "active_in_extension_runner",
						smokeEvidence: `extension_registry_lookup:${loaded.name}`,
						digest: candidate.digest,
						activatedAt: new Date().toISOString(),
					},
				};
			},
		});
	}

	async resolveOrBuild(input: ResolveOrBuildInput): Promise<EstablishedCapability> {
		try {
			return await this.resolveOrBuildUnreported(input);
		} finally {
			// Synthesis is over, one way or the other: the projection leaves ADAPT.
			this.reportAdaptation("", undefined);
		}
	}

	private async resolveOrBuildUnreported(input: ResolveOrBuildInput): Promise<EstablishedCapability> {
		if (input.signal?.aborted) {
			throw new Error("Adaptive capability resolution aborted.");
		}

		const scope = {
			objectiveId: input.objectiveId,
			taskId: input.taskId,
			evidenceRevision: input.evidenceRevision ?? 1,
			signal: input.signal,
		};

		// 1. Wide catalog resolution
		const wide = await this.resolver.rankWide(input.need, scope);

		// 2. Deep shortlist rerank / absolute fit
		const deep = await this.resolver.rerankDeep(input.need, wide, scope);

		if (deep.establishedCapability) {
			return deep.establishedCapability;
		}

		// 3. Mandatory gap certificate: JEV-009
		const gapId = `GAP-${Date.now()}-${randomUUID().slice(0, 8)}`;
		const gap: CapabilityGap = {
			schema_version: "1.0",
			gap_id: gapId,
			objective_id: input.objectiveId,
			task_id: input.taskId,
			required_outcome: input.need.requiredOutcome,
			required_inputs: input.need.requiredInputs ? [...input.need.requiredInputs] : [],
			required_outputs: input.need.requiredOutputs ? [...input.need.requiredOutputs] : [],
			proof_obligations: ["isolated_mechanical_verification", "task_specific_proof"],
			existing_candidates_rejected: deep.shortlistedCandidates.map((c) => ({
				id: c.capabilityId,
				fit: deep.absoluteFits[c.capabilityId] ?? 0,
			})),
		};

		const lineageCerts: string[] = [wide.certificateId, deep.certificateId];

		const gapCert = await this.steering.requireCertificate("JEV-009", gap, scope);
		lineageCerts.push(gapCert.certificate_id);

		// 4. Choose smallest adequate adaptation class: JEV-010 (S1A-072)
		const suggestedLevels = input.need.kind
			? [resolveActivatableKind(input.need.kind, this.kindSupport)]
			: supportedCapabilityKinds(this.kindSupport);
		const synthesisCert = await this.steering.requireCertificate("JEV-010", { gap, suggestedLevels }, scope);
		lineageCerts.push(synthesisCert.certificate_id);
		const choice = (synthesisCert.answers.adaptation_class as { choice?: unknown })?.choice;
		const kind = suggestedLevels.find((level) => level === choice);
		if (!kind) throw new Error("JEV-010 did not choose an available capability kind (ACT-005)");

		const capabilityId = `cap_${kind}_${randomUUID()}`;
		// The builder is what a capability is built by, so its absence is still reported first
		// (PH-060, PH-061); the spec below already depends on where that builder will write.
		if (!this.builder) {
			throw new Error("Capability synthesis requires a configured builder (PH-061)");
		}
		// Proofs target the file the host publishes from the worker's verified bytes.
		// Without a configured agent-owned root there is no such path, so synthesis fails rather
		// than falling back to the project worktree.
		const artifactRoot = this.deps.capabilityArtifactRoot;
		if (!artifactRoot) {
			throw new Error(
				"Capability synthesis requires an agent-owned capability artifact root; synthesized artifacts are never written into the project worktree.",
			);
		}
		const spec: CapabilitySpec = {
			schema_version: "1.0",
			capability_id: capabilityId,
			version: "1.0",
			kind,
			lifetime: kind === "ephemeral_script" ? "one_shot" : "session",
			purpose: input.need.requiredOutcome,
			interface: {
				inputs: input.need.requiredInputs ?? [],
				outputs: input.need.requiredOutputs ?? [],
			},
			side_effects: ["local_read_write"],
			denied_behavior: ["bypass_security_isolation", "elevate_root_authority"],
			// Real, runnable obligations against the artifact the builder will write. A placeholder
			// test identifier here can only ever be asserted downstream, never executed.
			proof: compileCapabilityProofObligations(kind, capabilityArtifactPath(artifactRoot, capabilityId)),
			activation: { method: kind === "runtime_patch" ? "runtime_adaptation_patch" : "dynamic_load" },
			rollback: { method: kind === "runtime_patch" ? "restore_snapshot" : "unload_and_discard" },
		};

		// JEV-011: CapabilitySpec completeness
		const specCert = await this.steering.requireCertificate("JEV-011", spec, scope);
		lineageCerts.push(specCert.certificate_id);

		// PH-066: JEV-012 capability synthesis plan validation
		const planCert = await this.steering.requireCertificate(
			"JEV-012",
			{
				gap,
				spec,
				builderProfile: {
					kind,
					lifetime: spec.lifetime,
					purpose: spec.purpose,
				},
			},
			scope,
		);
		lineageCerts.push(planCert.certificate_id);

		// 5. Build candidate (PH-060: no dummy builder; PH-061: builder mandatory, asserted above).
		// RCG-018: the builder's model binding must be the H-MoE selection's own binding. Without a
		// selector there is no binding to equal, so the build fails instead of picking a model.
		if (!this.experts) {
			throw new Error(
				"Capability synthesis requires an expert selection service so the builder's model binding is the actual H-MoE binding (RCG-018)",
			);
		}
		const workerCapRequest: WorkerCapabilityRequest = {
			schema_version: EXPERT_ROUTING_SCHEMA_VERSION,
			request_id: `cap-build-${spec.capability_id}-${Date.now()}`,
			objective_id: input.objectiveId,
			task_id: input.taskId,
			work_class: "implement",
			worker_role: "capability_engineer",
			consequence: "medium",
			required_capabilities: [spec.kind],
		};
		const selection = await this.experts.select(workerCapRequest, { signal: input.signal });
		let candidate: CandidateArtifact;
		try {
			input.signal?.throwIfAborted();
			this.reportAdaptation(capabilityId, "building");
			candidate = await this.builder.build(spec, input.signal, selection.primary);
		} finally {
			this.experts.release(selection);
		}
		input.signal?.throwIfAborted();
		if (!this.mechanicalVerifier) throw new Error("Capability synthesis requires a mechanical verifier (PH-063)");
		this.reportAdaptation(capabilityId, "verifying");
		const activationRes = await this.deps.runtimeAdaptation.activate({
			...scope,
			spec,
			gap,
			candidate,
			certificateRefs: lineageCerts,
			verifier: this.mechanicalVerifier,
			activator: this.activators.get(kind) ?? this.activator,
		});
		this.reportAdaptation(capabilityId, "active");

		// 11. Establish capability (PH-072: full certificate lineage stored)
		const record: CapabilityRecord = {
			schema_version: "1.0",
			capability_id: capabilityId,
			version: spec.version,
			kind: spec.kind,
			state: kind === "ephemeral_script" ? "active_ephemeral" : "active_session",
			artifact_uri: candidate.artifactUri ?? null,
			artifact_digest: candidate.digest,
			certificate_refs: lineageCerts,
			usage_count: 1,
			success_count: 1,
			created_at: new Date().toISOString(),
		};

		this.catalog.registerCapability(spec, record);

		return {
			capabilityId,
			kind,
			lifetime: spec.lifetime,
			spec,
			record,
			isExisting: false,
			active: activationRes.active,
			...(activationRes.projection !== undefined
				? { activationProof: activationRes.projection as Record<string, unknown> }
				: {}),
			activation: {
				active: activationRes.active,
				method: kind === "runtime_patch" ? "runtime_adaptation_patch" : `${kind}_activation`,
				...(activationRes.projection !== undefined
					? { projection: activationRes.projection as Record<string, unknown> }
					: {}),
			},
		};
	}
}
