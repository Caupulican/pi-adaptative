import { expect, it, vi } from "vitest";
import { buildDeliveryBundle } from "../src/core/objective-execution/delivery-bundle.ts";
import { finalizeDelivery } from "../src/core/objective-execution/finalization-coordinator.ts";
import {
	TerminalCompletionConflictError,
	type TerminalCompletionProof,
	TerminalHookRejectedError,
	terminalProofRef,
} from "../src/core/system-one/completion-proof.ts";
import { ExecutionStore } from "../src/core/system-one/execution-state.ts";

function delivery() {
	const bundle = buildDeliveryBundle({
		objectiveId: "goal:delivery",
		terminalStatus: "complete",
		sourceRevision: "candidate",
		diffDigest: "tree",
		finalCommit: "head",
		changedFiles: ["result.ts"],
		steeringCertificateRefs: Object.freeze(["prior"]),
		sideEffects: { commit: { state: "succeeded", detail: { sha: "head" } } },
	});
	return { bundle, evidenceRevision: 1 };
}

it("keeps replay successful and reports a conflicting proof without replacing the stored completion", async () => {
	const store = new ExecutionStore({
		run_id: "delivery",
		objective: { request: "Deliver", normalized_goal: "Deliver", acceptance_criteria: [] },
		repo: { root: process.cwd(), baseline_revision: "base" },
	});
	const systemOne = {
		async commitTerminalCompletion(proof: TerminalCompletionProof) {
			const result = store.noteTerminalProof(terminalProofRef(proof));
			if (result.outcome === "rejected") throw new TerminalCompletionConflictError(result.reason);
		},
	};
	const input = { ...delivery(), systemOne };
	const first = await finalizeDelivery(input);
	expect(first).toMatchObject({ status: "complete", bundle: { terminal_status: "complete" } });
	const original = store.snapshot().completion.final_summary_ref;
	expect(original).toBe(
		terminalProofRef({
			objectiveId: "goal:delivery",
			candidateDigest: "tree",
			deliveryCertificateId: "prior",
			finalCommit: "head",
		}),
	);
	expect(await finalizeDelivery(input)).toEqual(first);
	const changed = { ...input.bundle, diff_digest: "other" };
	const rejected = await finalizeDelivery({ ...input, bundle: changed });
	expect(rejected.status).toBe("unrecoverable");
	expect(rejected.reasonCodes).toEqual(["terminal_completion_rejected", "conflict"]);
	expect(rejected.bundle).toMatchObject({
		...changed,
		terminal_status: rejected.status,
		failed_gates: rejected.reasonCodes,
	});
	expect(store.snapshot().completion.final_summary_ref).toBe(original);
	expect(first.bundle.terminal_status).toBe("complete");
});

it("binds JEV-027 and terminal proof to the bundle snapshot without mutating the replay input", async () => {
	const input = delivery();
	const candidate = {
		repoRoot: process.cwd(),
		baseRevision: "base",
		candidateRevision: "candidate",
		digest: "snapshot",
		untrackedPaths: [],
	};
	const bundle = { ...input.bundle, candidate_snapshot: candidate, push_refs: Object.freeze(["refs/heads/main"]) };
	const requireCertificate = vi.fn(async () => ({ certificate_id: "delivery", semantic_outcome: "pass" }));
	const commitTerminalCompletion = vi.fn(async () => {});
	const args = { ...input, bundle, steeringPlane: { requireCertificate }, systemOne: { commitTerminalCompletion } };
	const result = await finalizeDelivery(args);
	expect(requireCertificate).toHaveBeenCalledWith(
		"JEV-027",
		expect.objectContaining({ candidateSnapshot: candidate }),
		expect.objectContaining({ objectiveId: bundle.objective_id }),
	);
	expect(commitTerminalCompletion).toHaveBeenCalledWith(
		expect.objectContaining({
			objectiveId: bundle.objective_id,
			candidateDigest: "snapshot",
			deliveryCertificateId: "delivery",
			finalCommit: "head",
			pushRefs: bundle.push_refs,
		}),
		expect.anything(),
	);
	expect(result.bundle.steering_certificate_refs).toEqual(["prior", "delivery"]);
	expect(await finalizeDelivery(args)).toEqual(result);
	expect(bundle.steering_certificate_refs).toEqual(["prior"]);
});

it("keeps receipts and the passing certificate when the terminal hook refuses completion", async () => {
	const input = delivery();
	const result = await finalizeDelivery({
		...input,
		steeringPlane: { requireCertificate: async () => ({ certificate_id: "delivery", semantic_outcome: "pass" }) },
		systemOne: {
			commitTerminalCompletion: async () => {
				throw new TerminalHookRejectedError("hook refused");
			},
		},
	});
	expect(result.status).toBe("unrecoverable");
	expect(result.reasonCodes).toEqual(["terminal_completion_rejected", "hook refused"]);
	expect(result.bundle).toMatchObject({
		...input.bundle,
		terminal_status: result.status,
		failed_gates: result.reasonCodes,
		steering_certificate_refs: ["prior", "delivery"],
	});
	expect(input.bundle.terminal_status).toBe("complete");
});

it("stops before the terminal store and retains all rejected predicates", async () => {
	const commitTerminalCompletion = vi.fn();
	const result = await finalizeDelivery({
		...delivery(),
		steeringPlane: {
			requireCertificate: async () => ({
				certificate_id: "delivery",
				semantic_outcome: "fail",
				failed_semantic_predicates: ["missing_output"],
			}),
		},
		systemOne: { commitTerminalCompletion },
	});
	expect(commitTerminalCompletion).not.toHaveBeenCalled();
	expect(result.status).toBe("incomplete");
	expect(result.reasonCodes).toEqual(["delivery_certificate_rejected", "missing_output"]);
	expect(result.bundle).toMatchObject({ terminal_status: result.status, failed_gates: result.reasonCodes });
});

it("retains dispatched effects when verification reopens or a later receipt fails", async () => {
	const input = delivery();
	const commitTerminalCompletion = vi.fn();
	const requireCertificate = vi.fn();
	const deliveryInput = {
		...input,
		systemOne: { commitTerminalCompletion },
		steeringPlane: { requireCertificate },
		bundle: {
			...input.bundle,
			side_effects: { ...input.bundle.side_effects, push: { state: "failed" as const, error: "offline" } },
		},
	};
	const pending = await finalizeDelivery({ ...deliveryInput, pendingVerification: ["verify"] });
	const failed = await finalizeDelivery(deliveryInput);
	expect(pending.status).toBe("incomplete");
	expect(pending.reasonCodes).toEqual(["verify"]);
	expect(failed.status).toBe("unrecoverable");
	expect(failed.reasonCodes).toEqual(["delivery_side_effect_failed"]);
	for (const result of [pending, failed]) {
		expect(result.bundle.terminal_status).toBe(result.status);
		expect(result.bundle.failed_gates).toEqual(result.reasonCodes);
		expect(result.bundle.side_effects).toBe(deliveryInput.bundle.side_effects);
		expect(result.bundle.final_commit).toBe("head");
	}
	expect(requireCertificate).not.toHaveBeenCalled();
	expect(commitTerminalCompletion).not.toHaveBeenCalled();
});
