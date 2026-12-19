/** Brackets adaptive patch activation and proof with a single snapshot and commit. */
import { randomUUID } from "node:crypto";
import { strictCanonicalDigest, withoutUndefinedMembers } from "../../kernel/canonical.ts";
import type { SystemOneSteeringPlane } from "../steering/system-one-steering-plane.ts";
import type {
	AdaptiveCapabilityControllerDeps,
	CandidateArtifact,
	CapabilityActivator,
} from "./adaptive-capability-controller.ts";
import type { CapabilityGap, CapabilitySpec } from "./types.ts";

export class RuntimeAdaptationUnavailableError extends Error {
	readonly code = "RUNTIME_ADAPTATION_UNAVAILABLE";

	constructor(message: string = "Runtime adaptation updater is unavailable") {
		super(message);
		this.name = "RuntimeAdaptationUnavailableError";
	}
}

export interface RollbackSnapshot {
	readonly snapshotId: string;
	readonly baselineRevision: string;
	readonly backupState: unknown;
	readonly timestamp: string;
}

export interface RuntimeUpdateAdapter {
	createSnapshot(): Promise<RollbackSnapshot>;
	applyUpdate(spec: CapabilitySpec, diff: string): Promise<{ applied: boolean; restartRequired: boolean }>;
	verifyRuntime(): Promise<{ healthy: boolean; reason?: string }>;
	rollback(snapshot: RollbackSnapshot): Promise<void>;
	commit(spec: CapabilitySpec): Promise<void>;
	runTaskProof(spec: CapabilitySpec, signal?: AbortSignal): Promise<string>;
}

export interface RuntimeAdaptationTransaction {
	readonly transactionId: string;
	readonly objectiveId: string;
	readonly taskId: string;
	readonly specDigest: string;
	readonly candidateRevision: string;
	readonly certificateRefs: readonly string[];
	readonly snapshot?: RollbackSnapshot;
	readonly state: "initiated" | "applied" | "rollback_failed" | "failed" | "committed" | "rolled_back";
	readonly createdAt: string;
	readonly updatedAt: string;
}

interface ActivationInput {
	objectiveId: string;
	taskId: string;
	spec: CapabilitySpec;
	candidate: CandidateArtifact;
	gap: CapabilityGap;
	verifier: NonNullable<AdaptiveCapabilityControllerDeps["mechanicalVerifier"]>;
	activator?: CapabilityActivator;
	evidenceRevision: number;
	signal?: AbortSignal;
	certificateRefs: string[];
}

/** A queued runtime_update tool call is not a transaction. Only an explicit patch adapter can apply a diff. */
export class RuntimeAdaptationCoordinator {
	private transaction?: RuntimeAdaptationTransaction;
	private busy = false;
	private readonly steering: SystemOneSteeringPlane;
	readonly runtimeUpdater?: RuntimeUpdateAdapter;

	constructor(steering: SystemOneSteeringPlane, runtimeUpdater?: RuntimeUpdateAdapter) {
		this.steering = steering;
		this.runtimeUpdater = runtimeUpdater;
	}

	private computeDigest(data: unknown): string {
		return strictCanonicalDigest(withoutUndefinedMembers(data));
	}

	getActiveTransaction(): RuntimeAdaptationTransaction | undefined {
		return this.transaction;
	}

	async activate(input: ActivationInput): ReturnType<CapabilityActivator["activate"]> {
		const {
			objectiveId,
			taskId,
			evidenceRevision,
			signal,
			candidate,
			gap,
			spec,
			verifier,
			certificateRefs,
			activator,
		} = input;
		const scope = { objectiveId, taskId, evidenceRevision, signal };
		const id = spec.capability_id;
		signal?.throwIfAborted();
		if (candidate.capabilityId !== id || candidate.kind !== spec.kind || !candidate.digest) {
			throw new Error(`Builder returned a mismatched candidate for ${id}`);
		}
		if (!verifier.runTaskSpecificProof) throw new Error("Missing task-specific proof runner (PH-064)");
		const verification = await verifier.verifyCandidate(candidate, spec);
		if (!verification.passed) {
			throw new Error(
				`Mechanical candidate verification failed for ${id}: ${verification.failures?.join(", ") ?? "unspecified failure"}`,
			);
		}
		const approval = await this.steering.requireCertificate(
			"JEV-013",
			{
				spec,
				candidateDigest: candidate.digest,
				candidateKind: candidate.kind,
				mechanicalVerification: verification,
				testCount: verification.testCount,
			},
			scope,
		);
		certificateRefs.push(approval.certificate_id);
		signal?.throwIfAborted();

		const verify = async (projection: unknown, runPatchProof?: () => Promise<string>) => {
			if (!(await verifier.verifyActivation(projection, spec))) {
				throw new Error(`Mechanical activation verification failed for capability '${id}'`);
			}
			const evidence = projection as Record<string, unknown> | undefined;
			const smoke = await this.steering.requireCertificate(
				"JEV-015",
				{
					spec,
					activationSucceeded: true,
					runtimeHealthy: true,
					...(projection !== undefined ? { activation: projection, smokeVerification: projection } : {}),
					ownerOperationId: evidence?.operationId ?? `op-${id}`,
					lookupResult: evidence?.lookupResult ?? "unknown",
					smokeEvidence: evidence?.smokeEvidence ?? "unknown",
					artifactDigest: candidate.digest,
				},
				scope,
			);
			certificateRefs.push(smoke.certificate_id);
			signal?.throwIfAborted();
			const taskProof = await verifier.runTaskSpecificProof?.(spec, signal);
			if (!taskProof?.trim()) throw new Error(`Missing proof for '${id}' (PH-064)`);
			signal?.throwIfAborted();
			const patchProof = await runPatchProof?.();
			if (runPatchProof && !patchProof?.trim()) throw new Error("Missing applied runtime proof (PH-064)");
			const proof = await this.steering.requireCertificate(
				"JEV-016",
				{
					gap,
					spec,
					taskProof,
					...(patchProof ? { patchProof } : {}),
					taskProofPassed: true,
				},
				scope,
			);
			certificateRefs.push(proof.certificate_id);
			signal?.throwIfAborted();
		};

		if (spec.kind === "runtime_patch") {
			const projection = await this.executeRuntimeModification(input, verify);
			return { active: true, projection };
		}
		if (!activator) throw new Error(`No activator registered for capability kind '${spec.kind}' (PH-065)`);
		const result = await activator.activate(candidate, spec, signal);
		if (!result.active) throw new Error(`Activation failed for capability '${id}'`);
		await verify(result.projection);
		return result;
	}

	private async executeRuntimeModification(
		input: ActivationInput,
		verify: (projection: unknown, runPatchProof: () => Promise<string>) => Promise<void>,
	) {
		const updater = this.runtimeUpdater;
		if (!updater) throw new RuntimeAdaptationUnavailableError();
		if (this.transaction?.state === "rollback_failed") {
			throw new RuntimeAdaptationUnavailableError(
				"The previous patch failed to roll back. Restore the runtime before patching again.",
			);
		}
		if (this.busy) throw new Error("A runtime patch is already in progress");
		input.signal?.throwIfAborted();
		const { objectiveId, taskId, candidate, spec, signal, evidenceRevision, certificateRefs } = input;
		const diff = candidate.code;
		if (candidate.diff !== undefined && candidate.diff !== diff)
			throw new Error("Patch differs from verified artifact");
		if (spec.kind !== "runtime_patch" || !diff.trim()) throw new Error("A runtime patch requires a nonempty diff");
		const transactionId = `tx_adapt_${randomUUID()}`;
		const createdAt = new Date().toISOString();
		const specDigest = this.computeDigest(spec);
		const candidateRevision = this.computeDigest(diff);
		let snapshot: RollbackSnapshot | undefined;
		let attempted = false;
		const record = (state: RuntimeAdaptationTransaction["state"]) => {
			this.transaction = {
				transactionId,
				objectiveId,
				taskId,
				specDigest,
				candidateRevision,
				certificateRefs: [...certificateRefs],
				snapshot,
				state,
				createdAt,
				updatedAt: new Date().toISOString(),
			};
		};

		this.busy = true;
		try {
			snapshot = await updater.createSnapshot();
			if (!snapshot?.snapshotId?.trim() || !snapshot.baselineRevision?.trim()) {
				throw new Error("Missing pre-mutation rollback snapshot (PH-081)");
			}
			record("initiated");
			const scope = await this.steering.requireCertificate(
				"JEV-014",
				{ spec, diff, snapshotId: snapshot.snapshotId, baselineRevision: snapshot.baselineRevision },
				{ objectiveId, taskId, evidenceRevision, signal },
			);
			certificateRefs.push(scope.certificate_id);
			signal?.throwIfAborted();
			attempted = true;
			const result = await updater.applyUpdate(spec, diff);
			if (result.applied !== true) throw new Error("Runtime patch was not applied");
			record("applied");
			signal?.throwIfAborted();
			const health = await updater.verifyRuntime();
			if (health.healthy !== true)
				throw new Error(`Runtime health verification failed: ${health.reason ?? "unhealthy"}`);
			const projection = {
				operationId: transactionId,
				digest: candidate.digest,
				runtimeModified: true,
				restartRequired: result.restartRequired,
				rolledBack: false,
				lookupResult: "runtime_adaptation_applied",
				smokeEvidence: `runtime_adaptation:${transactionId}:healthy`,
				activatedAt: new Date().toISOString(),
			};
			signal?.throwIfAborted();
			await verify(projection, () => updater.runTaskProof(spec, signal));
			signal?.throwIfAborted();
			await updater.commit(spec);
			record("committed");
			return { ...projection, lookupResult: "runtime_adaptation_committed" };
		} catch (error) {
			if (attempted && snapshot) {
				try {
					await updater.rollback(snapshot);
				} catch (rollbackError) {
					record("rollback_failed");
					throw new AggregateError([error, rollbackError], "Runtime patch and rollback both failed");
				}
				record("rolled_back");
			} else record("failed");
			throw error;
		} finally {
			this.busy = false;
		}
	}
}
