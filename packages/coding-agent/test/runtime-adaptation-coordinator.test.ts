import { expect, it, vi } from "vitest";
import {
	RuntimeAdaptationCoordinator,
	type RuntimeUpdateAdapter,
} from "../src/core/adaptive/runtime-adaptation-coordinator.ts";
import type { CapabilityGap, CapabilitySpec } from "../src/core/adaptive/types.ts";
import { SystemOneSteeringPlane } from "../src/core/steering/system-one-steering-plane.ts";
import type { SteeringCertificate } from "../src/core/steering/types.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";

function patch() {
	const scope = { objectiveId: "parent", taskId: "repair", evidenceRevision: 7, signal: new AbortController().signal };
	const code = "-old\n+new";
	const spec = { capability_id: "fix", kind: "runtime_patch" } as CapabilitySpec;
	const snapshot = {
		snapshotId: "before",
		baselineRevision: "rev",
		backupState: "old",
		timestamp: new Date().toISOString(),
	};
	const steering = new SystemOneSteeringPlane();
	const events: string[] = [];
	const ask = vi.spyOn(steering, "requireCertificate").mockImplementation(async (id) => {
		events.push(id);
		return { certificate_id: id } as SteeringCertificate;
	});
	const adapter = {
		createSnapshot: async () => snapshot,
		applyUpdate: vi.fn<RuntimeUpdateAdapter["applyUpdate"]>(async () => ({ applied: true, restartRequired: false })),
		verifyRuntime: vi.fn(async () => ({ healthy: true })),
		runTaskProof: vi.fn<RuntimeUpdateAdapter["runTaskProof"]>(async () => {
			events.push("runtime proof");
			return "observed change";
		}),
		commit: vi.fn(async () => {
			events.push("commit");
		}),
		rollback: vi.fn<RuntimeUpdateAdapter["rollback"]>(async () => {}),
	};
	const coordinator = new RuntimeAdaptationCoordinator(steering, adapter);
	const verifier = {
		verifyCandidate: async () => ({ passed: true, testCount: 1, failures: [] }),
		verifyActivation: async () => true,
		runTaskSpecificProof: vi.fn(async () => "artifact checked"),
	};
	const activate = () =>
		coordinator.activate({
			...scope,
			spec,
			gap: { objective_id: scope.objectiveId, task_id: scope.taskId } as CapabilityGap,
			candidate: { capabilityId: spec.capability_id, kind: spec.kind, code, digest: sha256Hex(code) },
			certificateRefs: ["JEV-012"],
			verifier,
		});
	return { scope, code, spec, snapshot, ask, adapter, verifier, coordinator, activate, events };
}

it("uses one certificate lineage in the requesting task's scope and proves the applied patch before commit", async () => {
	const { scope, code, spec, ask, adapter, coordinator, activate, events } = patch();
	await expect(activate()).resolves.toMatchObject({ active: true });
	const checkpoints = ["JEV-013", "JEV-014", "JEV-015", "JEV-016"];
	expect(ask.mock.calls.map(([id, , options]) => [id, options])).toEqual(checkpoints.map((id) => [id, scope]));
	expect(ask.mock.calls[1][1]).toMatchObject({ diff: code, snapshotId: "before", baselineRevision: "rev" });
	expect(adapter.applyUpdate).toHaveBeenCalledExactlyOnceWith(spec, code);
	expect(adapter.runTaskProof).toHaveBeenCalledExactlyOnceWith(spec, scope.signal);
	expect(ask.mock.calls[3][1]).toMatchObject({ taskProof: "artifact checked", patchProof: "observed change" });
	expect(events).toEqual(["JEV-013", "JEV-014", "JEV-015", "runtime proof", "JEV-016", "commit"]);
	expect(coordinator.getActiveTransaction()).toMatchObject({
		state: "committed",
		certificateRefs: ["JEV-012", ...checkpoints],
	});
	expect(adapter.rollback).not.toHaveBeenCalled();
});

it.each(["unapplied", "missing artifact proof", "missing runtime proof"])(
	"rolls back exactly once without committing (%s)",
	async (failure) => {
		const { snapshot, adapter, verifier, coordinator, activate, events } = patch();
		if (failure === "unapplied") adapter.applyUpdate.mockResolvedValue({ applied: false, restartRequired: false });
		else if (failure === "missing artifact proof") verifier.runTaskSpecificProof.mockResolvedValue("");
		else adapter.runTaskProof.mockResolvedValue(" ");
		await expect(activate()).rejects.toThrow(failure === "unapplied" ? /not applied/ : /PH-064/);
		if (failure === "unapplied") expect(adapter.verifyRuntime).not.toHaveBeenCalled();
		expect(events).not.toContain("JEV-016");
		expect(adapter.commit).not.toHaveBeenCalled();
		expect(adapter.rollback).toHaveBeenCalledExactlyOnceWith(snapshot);
		expect(coordinator.getActiveTransaction()?.state).toBe("rolled_back");
	},
);

it("retains both errors when rollback after an interrupted apply also fails", async () => {
	const { adapter, coordinator, activate, snapshot } = patch();
	const interrupted = new Error("partial apply");
	const restore = new Error("restore failed");
	adapter.applyUpdate.mockRejectedValue(interrupted);
	adapter.rollback.mockRejectedValue(restore);
	await expect(activate()).rejects.toMatchObject({ errors: [interrupted, restore] });
	expect(adapter.rollback).toHaveBeenCalledExactlyOnceWith(snapshot);
	expect(adapter.commit).not.toHaveBeenCalled();
	expect(coordinator.getActiveTransaction()?.state).toBe("rollback_failed");
	await expect(activate()).rejects.toThrow(/previous patch failed to roll back/);
	expect(adapter.applyUpdate).toHaveBeenCalledTimes(1);
	expect(adapter.rollback).toHaveBeenCalledTimes(1);
});
