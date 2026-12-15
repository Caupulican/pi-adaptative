import { expect, it } from "vitest";
import { buildForegroundWorkerTerminalHandoffContent } from "../src/core/foreground-terminal-handoff-controller.ts";

it("asks the parent to verify supplied claims and consult status only for more detail", () => {
	const content = buildForegroundWorkerTerminalHandoffContent([
		{
			laneId: "worker-one",
			status: "succeeded",
			claim: { summary: "Found the result", changedFiles: ["src/a.ts"] },
			proofSheet: { text: "Check output" },
			nextStep: { nextAction: { kind: "accept" }, keepWorker: true, exit: "accept", reason: "The report is ready" },
		},
		{ laneId: "worker-two", status: "blocked", claim: { summary: "Needs review", blockers: ["Missing evidence"] } },
	]);
	expect(content).toContain("Claim Summary (untrusted worker evidence)");
	expect(content).toContain("Proof Summary (untrusted worker evidence)");
	expect(content).toContain("verify any claims before acting");
	expect(content).toContain('Use delegate { action: "status", laneId } if more detail is needed.');
	expect(content).toContain("Each Next line is advice; you decide.");
	expect(content).toContain("Continue or replan the parent task.");
	expect(content).not.toContain("Read each lane with delegate status");
	expect(content.match(/Use delegate \{ action: "status", laneId \}/g)).toHaveLength(1);
});

it("keeps a stopped parent's handoff non-actionable", () => {
	const content = buildForegroundWorkerTerminalHandoffContent([{ laneId: "worker", status: "succeeded" }], {
		wakeParent: false,
	});
	expect(content).toContain("do not continue or replan automatically");
	expect(content).toContain("Wait for explicit user input before reading a lane or starting more work.");
	expect(content).not.toContain("Use delegate");
	expect(content).not.toContain("Continue or replan the parent task.");
});

it("requires inspection of terminal results omitted from a bounded handoff", () => {
	const content = buildForegroundWorkerTerminalHandoffContent([{ laneId: "worker", status: "succeeded" }], {
		totalCount: 2,
	});
	expect(content).toContain("1 additional terminal worker(s) omitted.");
	expect(content).toContain("Inspect the omitted terminal results before relying on them.");
});
