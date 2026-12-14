import { expect, it } from "vitest";
import { TestVerificationOutput } from "../src/core/tools/test-verification-output.ts";
import { VitestVerificationParser } from "../src/core/tools/vitest-verification-parser.ts";
import { createCompactionSummaryMessage, createCustomMessage } from "../src/kernel/messages.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import type { AgentMessage } from "../src/kernel/types.ts";
import {
	VERIFICATION_DISMISSAL_CUSTOM_TYPE,
	VERIFICATION_OVERFLOW_ID,
	VerificationObligationTracker,
	type VerificationRecord,
} from "../src/kernel/verification-obligations.ts";

const timestamp = "2026-01-01T00:00:00Z";

function result(details: object): Extract<AgentMessage, { role: "toolResult" }> {
	return {
		role: "toolResult",
		toolCallId: "call",
		toolName: "bash",
		timestamp: 1,
		content: [],
		isError: false,
		details,
	};
}

function check(id: string, status: VerificationRecord["status"], extra: Partial<VerificationRecord> = {}) {
	return result({ piVerification: { version: 1, id, status, command: id, ...extra }, taskId: extra.originTaskId });
}

function checkpoint(tracker: VerificationObligationTracker): AgentMessage {
	const details = tracker.createSnapshotDetails();
	expect(details).toBeDefined();
	return createCompactionSummaryMessage("Checkpoint", 100, timestamp, details);
}

function dismiss(tracker: VerificationObligationTracker, ids: readonly string[]): AgentMessage {
	const details = tracker.createDismissalDetails(ids, "owner review");
	expect(details).toBeDefined();
	return createCustomMessage(VERIFICATION_DISMISSAL_CUSTOM_TYPE, "Owner dismissal", true, details, timestamp);
}

it.each(["setup", "corrected"])("preserves an unrelated failure across setup repair by %s and compaction", (id) => {
	const tracker = new VerificationObligationTracker();
	tracker.record([
		check("setup", "failed", { outcome: "setup_failed", repairGroup: "suite", cwd: "/repo" }),
		check("unrelated", "failed"),
		check(id, "passed", { outcome: "executed", repairGroup: "suite", repairOf: "setup" }),
	]);
	expect(tracker.getIdsOpenedThisRun()).toEqual(["unrelated"]);
	const resumed = new VerificationObligationTracker([checkpoint(tracker)]);
	expect(resumed.getActiveObligations()).toEqual([{ id: "unrelated", command: "unrelated" }]);
});

it("ignores older background outcomes in either direction after fork and replay", () => {
	const start = result({ taskId: "pending", sessionId: "session", status: "running" });
	const history = [start, check("a", "failed"), check("a", "passed"), check("b", "failed")];
	const tracker = new VerificationObligationTracker(history).forkRun();
	const receipts = [
		check("a", "failed", { originTaskId: "pending" }),
		check("b", "passed", { originTaskId: "pending" }),
	];
	tracker.record(receipts);
	expect(tracker.getActiveIds()).toEqual(["b"]);
	tracker.restore([...history, ...receipts]);
	expect(tracker.getActiveIds()).toEqual(["b"]);
	tracker.record([check("a", "failed", { originTaskId: "unknown" })]);
	expect(tracker.getActiveIds()).toEqual(["a", "b"]);
});

it.each([false, true])("keeps newer checks protected after resolution eviction (checkpoint %s)", (reopen) => {
	const tracker = new VerificationObligationTracker([
		result({ taskId: "pending", sessionId: "session", status: "running" }),
		...Array.from({ length: 17 }, (_, i) => check(`check-${i}`, "passed")),
	]);
	const current = reopen ? new VerificationObligationTracker([checkpoint(tracker)]) : tracker;
	const failures = ["check-0", "check-1"].map((id) => check(id, "failed", { originTaskId: "pending" }));
	current.record(failures);
	// The oldest result has no remaining proof of ordering. Require a fresh pass for that ID only.
	expect(current.getActiveIds()).toEqual(["check-0"]);
	current.record([check("check-0", "passed")]);
	expect(current.getActiveIds()).toEqual([]);
});

it("holds a failure when a late pass has lost its start across a checkpoint", () => {
	const starts = Array.from({ length: 17 }, (_, index) =>
		result({ taskId: `task-${index}`, sessionId: "session", status: "running" }),
	);
	const tracker = new VerificationObligationTracker([check("a", "failed"), check("b", "failed"), ...starts]);
	const reopened = new VerificationObligationTracker([checkpoint(tracker)]);
	const piVerificationEvents = ["a", "b"].map((id, i) => ({
		version: 1,
		id,
		status: "passed",
		originTaskId: `task-${i}`,
	}));
	reopened.record([createCustomMessage("terminal", "Finished", true, { piVerificationEvents }, timestamp)]);
	expect(reopened.getActiveIds()).toEqual(["a"]);
	reopened.record([check("a", "passed")]);
	expect(reopened.getActiveIds()).toEqual([]);
});

it("keeps lost failures through compaction and rejects stale, bulk and tool acknowledgments", () => {
	const tracker = new VerificationObligationTracker(
		Array.from({ length: 16 }, (_, i) => check(`check-${i}`, "failed")),
	);
	tracker.record([check("lost", "failed")]);
	expect(tracker.getIdsOpenedThisRun()).toEqual([VERIFICATION_OVERFLOW_ID]);
	expect(tracker.getActiveIds()).toHaveLength(16);
	const stale = dismiss(tracker, [VERIFICATION_OVERFLOW_ID]);
	const resumed = new VerificationObligationTracker([checkpoint(tracker)]);
	resumed.record([check("another", "failed"), stale, check(VERIFICATION_OVERFLOW_ID, "passed")]);
	expect(resumed.getActiveIds()).toContain(VERIFICATION_OVERFLOW_ID);
	resumed.record([dismiss(resumed, resumed.getActiveIds())]);
	expect(resumed.getActiveIds()).toEqual([VERIFICATION_OVERFLOW_ID]);
	const approved = dismiss(resumed, [VERIFICATION_OVERFLOW_ID]);
	const replayed = new VerificationObligationTracker([checkpoint(resumed), approved]);
	expect(replayed.getActiveIds()).toEqual([]);
});

it("retains the visible tail without charging overflow twice or skipping a later check", () => {
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	const failures = Array.from({ length: 17 }, (_, index) => check(`check-${index}`, "failed"));
	const entries = failures.map((message) => session.appendMessage(message));
	const before = new VerificationObligationTracker(session.buildSessionContext().messages);
	const acknowledgment = dismiss(before, [VERIFICATION_OVERFLOW_ID]);
	const snapshot = before.createSnapshotDetails();
	session.appendCompaction("Summary", entries[16], 500, snapshot);
	const projected = session.buildSessionContext().messages;
	expect(projected.map((message) => message.role)).toEqual(["compactionSummary", "toolResult"]);
	const restored = new VerificationObligationTracker(projected);
	expect(restored.createSnapshotDetails()).toEqual(snapshot);
	restored.record([acknowledgment]);
	expect(restored.getActiveIds()).not.toContain(VERIFICATION_OVERFLOW_ID);
	session.appendMessage(check("new-failure", "failed"));
	const updated = new VerificationObligationTracker(session.buildSessionContext().messages);
	updated.record([acknowledgment]);
	expect(updated.getActiveIds()).toContain("new-failure");
	expect(updated.getActiveIds()).toContain(VERIFICATION_OVERFLOW_ID);
});

it("counts a retained custom handoff once even when the session clones the summary and handoff", () => {
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	session.appendMessage(check("other", "failed"));
	const handoff = session.appendCustomMessageEntry("terminal", "Finished", true, {
		piVerificationEvents: Array.from({ length: 17 }, (_, i) => ({ version: 1, id: `check-${i}`, status: "failed" })),
	});
	const before = new VerificationObligationTracker(session.buildSessionContext().messages);
	const snapshot = before.createSnapshotDetails();
	expect(snapshot?.piVerificationObligations.overflowGeneration).toBe(1);
	session.appendCompaction("Summary", handoff, 100, snapshot);
	const messages = session.buildSessionContext().messages;
	expect(messages.map((message) => message.role)).toEqual(["compactionSummary", "custom"]);
	const restored = new VerificationObligationTracker(messages);
	expect(restored.createSnapshotDetails()).toEqual(snapshot);
	restored.record([dismiss(before, [VERIFICATION_OVERFLOW_ID])]);
	expect(restored.getActiveIds()).toEqual(["other"]);
});

it("keeps the failure when malformed checkpoint ordering cannot establish a later pass", () => {
	const summary = createCompactionSummaryMessage("Checkpoint", 100, timestamp, {
		piVerificationObligations: {
			version: 1,
			activeIds: ["suite"],
			order: { starts: [["pending", 1000]], failures: [["suite", 0]], resolutions: [] },
		},
	});
	const tracker = new VerificationObligationTracker([summary, check("suite", "passed", { originTaskId: "pending" })]);
	expect(tracker.getActiveIds()).toEqual(["suite"]);
	tracker.record([check("suite", "passed")]);
	expect(tracker.getActiveIds()).toEqual([]);
});

it.each([true, false])("orders late results across a checkpoint (retain starts %s)", (retain) => {
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	const start = (taskId: string) => result({ taskId, sessionId: "session", status: "running" });
	const first = session.appendMessage(start("older"));
	session.appendMessage(check("red", "failed"));
	session.appendMessage(check("green", "passed"));
	session.appendMessage(start("newer"));
	const tail = session.appendMessage({ role: "user", content: "Continue", timestamp: 2 });
	const snapshot = new VerificationObligationTracker(session.buildSessionContext().messages).createSnapshotDetails();
	session.appendCompaction("Summary", retain ? first : tail, 200, snapshot);
	session.appendMessage(check("red", "passed", { originTaskId: "older" }));
	session.appendMessage(check("green", "failed", { originTaskId: "older" }));
	const context = session.buildSessionContext().messages;
	const tracker = new VerificationObligationTracker(context);
	expect(tracker.getActiveIds()).toEqual(["red"]);
	session.appendMessage(check("red", "passed", { originTaskId: "newer" }));
	tracker.restore(session.buildSessionContext().messages);
	expect(tracker.getActiveIds()).toEqual([]);
});

it("replays retained checks when a checkpoint lacks a usable verification snapshot", () => {
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	const first = session.appendMessage(check("kept", "failed"));
	session.appendCompaction("Summary", first, 100, {
		piVerificationObligations: { version: 1, activeIds: ["invalid id"] },
	});
	expect(new VerificationObligationTracker(session.buildSessionContext().messages).getActiveIds()).toEqual(["kept"]);
});

// The latest start owns the result. Changing arrival order, delivery transport or the cut
// through the same session must leave that answer unchanged.
const schedules = ["AaBb", "ABab", "ABba"] as const;
const outcomes = ["passed", "failed"] as const;
function* verificationSchedules() {
	for (const schedule of schedules)
		for (const earlier of outcomes)
			for (const later of outcomes)
				for (const cut of [1, 2, 3, 4])
					for (const retain of [false, true])
						for (const handoff of [false, true]) yield { schedule, earlier, later, cut, retain, handoff };
}

it.each([...verificationSchedules()])(
	"$schedule ($earlier then $later) cut $cut, retain $retain, handoff $handoff",
	({ schedule, earlier, later, cut, retain, handoff }) => {
		const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
		const first = session.appendMessage({ role: "user", content: "Verify", timestamp: 1 });
		const finish = (taskId: string, status: VerificationRecord["status"], custom = handoff) => {
			if (custom) {
				session.appendCustomMessageEntry("terminal", "Finished", true, {
					piVerificationEvents: [{ version: 1, id: "suite", status, originTaskId: taskId }],
				});
			} else {
				session.appendMessage(check("suite", status, { originTaskId: taskId }));
			}
		};
		for (const [index, event] of [...schedule].entries()) {
			if (event === "A" || event === "B")
				session.appendMessage(result({ taskId: event, sessionId: "session", status: "running" }));
			else if (event === "a") finish("A", earlier);
			else finish("B", later);
			if (index + 1 !== cut) continue;
			const tail = session.appendMessage({ role: "user", content: "Continue", timestamp: 2 });
			const before = new VerificationObligationTracker(session.buildSessionContext().messages);
			const snapshot = before.createSnapshotDetails();
			expect(snapshot).toBeDefined();
			session.appendCompaction("Summary", retain ? first : tail, 100, snapshot);
			const rebuilt = new VerificationObligationTracker(session.buildSessionContext().messages);
			expect(rebuilt.createSnapshotDetails()).toEqual(snapshot);
		}
		const expected = later === "failed" ? ["suite"] : [];
		const final = new VerificationObligationTracker(session.buildSessionContext().messages);
		expect(final.getActiveIds()).toEqual(expected);
		// The same older result can be seen by a waiter and by the terminal handoff.
		finish("A", earlier, !handoff);
		final.restore(session.buildSessionContext().messages);
		expect(final.getActiveIds()).toEqual(expected);
	},
);

it("requires the registered files and a clean Vitest shutdown even with a green summary and exit zero", () => {
	const passed = ["Test Files  1 passed (1)", "Tests  4 passed | 1 skipped (5)"];
	for (const files of [1, 2]) {
		const parser = new VitestVerificationParser();
		for (const line of passed) parser.observe(line);
		expect(parser.finish(1, 0, files)).toBe(files === 1 ? "passed" : "unconfirmed");
	}
	for (const failure of [
		"[vitest-pool]: Timeout terminating forks worker for test files example.test.ts.",
		"\x1b[31m[vitest-pool]: Failed to terminate forks worker for test files example.test.ts.\x1b[0m",
		"close timed out after 10000ms",
	]) {
		const stream = new TestVerificationOutput(["vitest"]);
		stream.append(Buffer.from([...passed, failure.slice(0, 14)].join("\r\n")));
		stream.append(Buffer.from(failure.slice(14)));
		expect(stream.finish(0)).toBe("failed");
		expect(stream.executionOutcome).toBe("executed");
	}
});
