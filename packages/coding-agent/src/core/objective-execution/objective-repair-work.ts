/** Converts failed completion gates into validated work with a concrete proof requirement. */
import { randomUUID } from "node:crypto";
import type { Static } from "typebox";
import { Value } from "typebox/value";
import { objectiveWorkError, repairWorkSchema } from "./schemas/objective-work.ts";

export const REPAIR_WORK_SCHEMA_VERSION = repairWorkSchema.properties.schema_version.const;
export interface RepairWork extends Readonly<Static<typeof repairWorkSchema>> {}
export type RepairWorkClass = RepairWork["recommended_work_class"];

export interface FailedGateRecord {
	readonly gate_id?: string;
	readonly id?: string;
	readonly reason?: string;
	readonly required_next_proof?: string;
}

export class RepairWorkValidationError extends Error {
	constructor(message: string) {
		super(`RepairWorkValidationError: ${message}`);
		this.name = "RepairWorkValidationError";
	}
}

export function validateRepairWork(value: unknown): asserts value is RepairWork {
	const error = objectiveWorkError(repairWorkSchema, value);
	if (error) throw new RepairWorkValidationError(error);
}

/**
 * Converts failed completion transaction gates into structured repair work items.
 * Generic try-again prompts are forbidden (Rule 43); concrete proof requirements are derived from failed gate IDs.
 */
export function completionFailuresToRepairWork(
	failedGates: readonly FailedGateRecord[],
	objectiveId: string,
	options?: {
		priorStrategyFingerprint?: string;
		acceptanceCriterionIds?: readonly string[];
	},
): readonly RepairWork[] {
	if (!failedGates || failedGates.length === 0) {
		return [];
	}

	return failedGates.map((gate) => {
		const gateId = gate.gate_id ?? gate.id ?? "unknown_gate";
		const reason = gate.reason || "Completion gate validation failed.";
		let recommendedClass: RepairWorkClass;
		let requiredNextProof: string;
		let independentWorkerRequired = false;

		switch (gateId) {
			case "unresolved_verification_obligations":
				recommendedClass = "deterministic_test";
				requiredNextProof = "Run and provide passing test exit status for all pending verification obligations.";
				break;
			case "hypotheses_untested":
				recommendedClass = "investigate";
				requiredNextProof = "Investigate and provide empirical evidence resolving open hypotheses.";
				break;
			case "review_challenge_gate":
			case "external_completion_gate":
				recommendedClass = "verify";
				requiredNextProof = "Independent verification must confirm all acceptance criteria without bias.";
				independentWorkerRequired = true;
				break;
			case "stale_evidence":
				recommendedClass = "retrieve";
				requiredNextProof = "Fresh tool receipts and repository status after recent mutations.";
				break;
			case "semantic_validation_rejected":
				recommendedClass = "replan";
				requiredNextProof = "Revise approach to address semantic rejection criteria.";
				independentWorkerRequired = true;
				break;
			default:
				recommendedClass = "implement";
				requiredNextProof = Value.Check(repairWorkSchema.properties.required_next_proof, gate.required_next_proof)
					? gate.required_next_proof
					: `Provide concrete proof resolving failure in ${gateId}: ${reason}`;
				break;
		}

		const repair: RepairWork = {
			schema_version: REPAIR_WORK_SCHEMA_VERSION,
			repair_id: `repair_${randomUUID().slice(0, 8)}`,
			objective_id: objectiveId,
			failed_gate_id: gateId,
			reason,
			required_next_proof: requiredNextProof,
			recommended_work_class: recommendedClass,
			...(options?.acceptanceCriterionIds ? { acceptance_criterion_ids: options.acceptanceCriterionIds } : {}),
			...(options?.priorStrategyFingerprint
				? { prior_failed_strategy_fingerprints: [options.priorStrategyFingerprint] }
				: {}),
			...(independentWorkerRequired ? { independent_worker_required: true } : {}),
		};

		validateRepairWork(repair);
		return repair;
	});
}
