import { rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type { ParentExecutionContext } from "../src/core/delegation/parent-execution-context.ts";
import { workerExecutionBoundary } from "../src/core/delegation/worker-execution-boundary.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import { lifecycleFor, now, ROOT_AGENT } from "./fixtures/worker-lifecycle.ts";

it("rechecks the current conversation origin while preserving the dispatched owner lineage", () => {
	const { lifecycle, directory, handle } = lifecycleFor(2);
	try {
		const initial = lifecycle.getTaskRuntimeSnapshot();
		const attempt = initial.attempts[handle.attemptId]!;
		const receiptOrigin = { sessionId: "parent-session", leafId: "accepted-owner-input" };
		let snapshot: TaskRuntimeProjection = {
			...initial,
			attempts: {
				...initial.attempts,
				[handle.attemptId]: { ...attempt, dispatch: { ...attempt.dispatch, receiptOrigin } },
			},
		};
		let permitted = true;
		const check = vi.fn<NonNullable<ParentExecutionContext["checkWorkerBoundary"]>>((_name, _args, _cwd, origin) =>
			permitted && !origin?.thirdParty ? undefined : { block: true, reason: "Permission revoked" },
		);
		let at = Date.parse(now);
		const inspect = workerExecutionBoundary(() => snapshot, handle, { now: () => at }, check);
		const finalArgs = { command: "cargo test" };
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toBeUndefined();
		expect(check).toHaveBeenLastCalledWith("bash", finalArgs, "/execution-checkout", undefined, receiptOrigin);
		permitted = false;
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toMatchObject({ block: true });
		permitted = true;
		const thirdParty = { v: 1 as const, k: "inbound-channel" as const, thirdParty: true as const };
		snapshot = {
			...snapshot,
			attempts: {
				...snapshot.attempts,
				[handle.attemptId]: { ...snapshot.attempts[handle.attemptId]!, admittedTurnOrigin: thirdParty },
			},
		};
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toMatchObject({ block: true });
		expect(check).toHaveBeenLastCalledWith("bash", finalArgs, "/execution-checkout", thirdParty, receiptOrigin);
		check.mockClear();
		at = Date.parse(handle.expiresAt);
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toMatchObject({
			block: true,
			reason: expect.stringContaining("lease expired"),
		});
		at = Date.parse(now);
		lifecycle.suspendAgent(ROOT_AGENT, ROOT_AGENT, ROOT_AGENT);
		lifecycle.resumeAgent(ROOT_AGENT, ROOT_AGENT, 60_000);
		snapshot = lifecycle.getTaskRuntimeSnapshot();
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toMatchObject({
			block: true,
			reason: expect.stringContaining("fencing token is stale"),
		});
		snapshot = { ...snapshot, attempts: {} };
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toMatchObject({ block: true });
		expect(check).not.toHaveBeenCalled();
	} finally {
		lifecycle.closeSession();
		rmSync(directory, { recursive: true, force: true });
	}
});
