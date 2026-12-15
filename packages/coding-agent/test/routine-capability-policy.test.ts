import { describe, expect, it } from "vitest";
import { evaluateToolGate } from "../src/core/autonomy/gates.ts";
import { ROUTINE_TOOL_NAME } from "../src/core/routines/routine-tool-names.ts";
import type { RoutineCallFacts } from "../src/core/tool-capability-policy.ts";

const noWorker: RoutineCallFacts = { tool: ROUTINE_TOOL_NAME, targetRunsWorkers: false };
const worker: RoutineCallFacts = { tool: ROUTINE_TOOL_NAME, targetRunsWorkers: true };
const envelope = { id: "plan-only", capabilities: ["workflow.plan"] as const };

describe("routine capability admission", () => {
	it.each(["create", "update", "run", "resume"])(
		"allows %s without delegation only when the owner resolves a non-worker call",
		(action) => {
			const args = { action };
			const gate = (facts?: RoutineCallFacts) =>
				evaluateToolGate({ toolName: ROUTINE_TOOL_NAME, args, facts, cwd: "/", envelope });
			expect(gate(noWorker).outcome).toBe("allow");
			expect(gate(worker)).toMatchObject({ outcome: "block", reasonCode: "missing_capability" });
			expect(gate()).toMatchObject({ outcome: "block", reasonCode: "missing_capability" });
		},
	);

	it("does not treat an unvalidated watch-shaped request as authority to skip delegation", () => {
		const args = { action: "create", schedule: { kind: "event", source: "watch" }, invalid: true };
		expect(evaluateToolGate({ toolName: ROUTINE_TOOL_NAME, args, cwd: "/", envelope })).toMatchObject({
			outcome: "block",
			reasonCode: "missing_capability",
		});
	});

	it("still respects explicit tool denial and requires planning authority", () => {
		const input = { toolName: ROUTINE_TOOL_NAME, args: { action: "run" }, facts: noWorker, cwd: "/" };
		expect(evaluateToolGate({ ...input, envelope: { ...envelope, deniedTools: [ROUTINE_TOOL_NAME] } })).toMatchObject(
			{
				outcome: "block",
				reasonCode: "tool_denied",
			},
		);
		expect(
			evaluateToolGate({ ...input, envelope: { id: "delegate-only", capabilities: ["workflow.delegate"] } }),
		).toMatchObject({
			outcome: "block",
			reasonCode: "missing_capability",
		});
	});
});
