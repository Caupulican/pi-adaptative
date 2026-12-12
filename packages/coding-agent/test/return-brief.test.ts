import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { stateFile } from "../src/core/agent-paths.ts";
import {
	advanceOwnerDecisionSeen,
	OWNER_DECISION_SEEN_MAX_KEYS,
	type OwnerDecisionItem,
} from "../src/core/owner-decisions/owner-decision-queue.ts";
import { renderReturnBrief } from "../src/core/owner-decisions/return-brief.ts";
import {
	RETURN_BRIEF_IDLE_GAP_MS,
	ReturnBriefController,
} from "../src/core/owner-decisions/return-brief-controller.ts";
import type { OwnerInputDelivery, OwnerInputId } from "../src/core/owner-input-ledger.ts";
import { appendOwnerFollowUp, ownerFollowUpPath } from "../src/core/system-one/owner-question-routing.ts";

vi.mock("../src/core/exec.ts", () => ({
	execCommand: async () => ({ code: 1 }),
	withoutInheritedGitLocation: () => ({}),
}));

it.each([10, 6])("marks only the %i decisions that fit, preserving first sight of hidden waiting items", (limit) => {
	const queue = Array.from(
		{ length: 12 },
		(_, i): OwnerDecisionItem => ({
			source: "follow_up",
			key: `follow_up:${i}`,
			id: String(i),
			what: `Question ${i}? ${"x".repeat(limit === 10 ? 0 : 140)}`,
		}),
	);
	const previous = { v: 1 as const, seen: { "follow_up:11": 0, "follow_up:removed": 1 } };
	const facts = { queue, previous, now: 3, awaySince: 0, plansSettled: [], workerOutcomes: {}, commits: undefined };
	const brief = renderReturnBrief(facts)!;
	expect(brief.shown).toBe(limit);
	expect(brief.text).not.toContain(`Question ${limit}?`);
	const next = advanceOwnerDecisionSeen(previous, queue, brief.shown, 4);
	expect(Object.keys(next.seen)).toEqual([...queue.slice(0, limit).map((item) => item.key), "follow_up:11"]);
	expect(next.seen["follow_up:11"]).toBe(0);
	expect(renderReturnBrief({ ...facts, previous: next, queue: queue.slice(limit) })?.text).toContain(
		`[new] Question ${limit}?`,
	);
});

it("bounds retained decisions after a newly shown item moves ahead of old keys", () => {
	const queue = Array.from(
		{ length: OWNER_DECISION_SEEN_MAX_KEYS + 1 },
		(_, i): OwnerDecisionItem => ({
			source: "follow_up",
			key: `follow_up:${i}`,
			id: String(i),
			what: "Question",
		}),
	);
	const previous = { v: 1 as const, seen: Object.fromEntries(queue.slice(1).map((item) => [item.key, 1])) };
	const { seen } = advanceOwnerDecisionSeen(previous, queue, 1, 2);
	expect(Object.keys(seen)).toHaveLength(OWNER_DECISION_SEEN_MAX_KEYS);
	expect(seen["follow_up:0"]).toBe(2);
	expect(seen["follow_up:1"]).toBe(1);
});

it("projects one branch and ledger per brief and does not commit a stale preview after switching sessions", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-brief-"));
	let sessionId = "first";
	const branch = [0, RETURN_BRIEF_IDLE_GAP_MS].map((timestamp, i) => ({
		type: "message" as const,
		id: String(i),
		parentId: i ? "0" : null,
		timestamp: new Date(timestamp).toISOString(),
		ownerInputId: `prompt:${i}` as OwnerInputId,
		message: { role: "user" as const, content: "hello", timestamp },
	}));
	let deliver!: (delivery: OwnerInputDelivery) => void;
	const taskProjection = vi.fn(() => undefined);
	const getBranch = vi.fn(() => branch);
	const controller = new ReturnBriefController({
		getSessionId: () => sessionId,
		getAgentDir: () => agentDir,
		getCwd: () => agentDir,
		now: () => RETURN_BRIEF_IDLE_GAP_MS,
		ownerInputs: {
			onDelivered(listener) {
				deliver = listener;
				return () => {};
			},
		},
		sessionManager: { getBranch },
		taskProjection,
		currentSubmissionEpoch: () => 1,
		liveRun: () => undefined,
		warn: vi.fn(),
	});
	try {
		const last = branch[1]!;
		appendOwnerFollowUp(ownerFollowUpPath(agentDir, sessionId), {
			question: "Proceed?",
			reason: "Review",
			request: "Check",
			at: last.timestamp,
		});
		deliver({ id: last.ownerInputId, message: last.message, entryId: last.id });
		getBranch.mockClear();
		const brief = await controller.previewReturnBrief();
		expect(brief.content).toContain("[new] Proceed?");
		expect(getBranch).toHaveBeenCalledTimes(1);
		expect(taskProjection).toHaveBeenCalledTimes(1);
		sessionId = "second";
		expect(brief.isCurrent()).toBe(false);
		brief.commit!();
		for (const id of ["first", "second"])
			expect(existsSync(stateFile(agentDir, "owner-decisions", `${id}.json`))).toBe(false);
	} finally {
		controller.dispose();
		rmSync(agentDir, { recursive: true, force: true });
	}
});
