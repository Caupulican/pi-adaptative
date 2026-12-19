import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WORKER_CLAIM_CUSTOM_TYPE } from "../src/core/delegation/session-worker-claim.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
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
import { stateFile } from "../src/core/storage/agent-paths.ts";
import { appendOwnerFollowUp, ownerFollowUpPath } from "../src/core/system-one/owner-question-routing.ts";
import type { OwnerInputDelivery, OwnerInputId } from "../src/kernel/owner-input-ledger.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";

vi.mock("../src/core/util/exec.ts", () => ({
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

it("groups identical brief lines without dropping distinct queue keys from seen state or replay", () => {
	const what =
		"A worker is waiting for your decision: the result is unverified and no independent verifier is placed automatically; verify it or accept it";
	const queue = Array.from(
		{ length: 7 },
		(_, i): OwnerDecisionItem => ({
			source: "worker_question",
			key: `worker_question:outcome-${i}`,
			id: `outcome-${i}`,
			what,
			since: 100 + i,
		}),
	);
	const facts = {
		queue,
		previous: undefined,
		now: 200,
		awaySince: 0,
		plansSettled: [],
		workerOutcomes: {},
		commits: undefined,
	};
	const brief = renderReturnBrief(facts)!;
	expect(brief.shown).toBe(7);
	expect(brief.text.match(/A worker is waiting for your decision/g)).toHaveLength(1);
	expect(brief.text).toContain("[new] A worker is waiting for your decision");
	expect(brief.text).toContain("(x7)");
	const seen = advanceOwnerDecisionSeen(undefined, queue, brief.shown, 300);
	expect(Object.keys(seen.seen)).toEqual(queue.map((item) => item.key));
	const replay = renderReturnBrief({ ...facts, previous: seen })!;
	expect(replay.shown).toBe(7);
	expect(replay.text).not.toContain("[new]");
	expect(replay.text).toContain("(x7)");

	const mixed = [
		...queue.slice(0, 2),
		{
			source: "follow_up",
			key: "follow_up:other",
			id: "other",
			what: "A different follow-up decision needs your answer",
			since: 102,
		} satisfies OwnerDecisionItem,
		...queue.slice(2, 4),
	];
	const mixedBrief = renderReturnBrief({ ...facts, queue: mixed })!;
	expect(mixedBrief.shown).toBe(5);
	expect(mixedBrief.text).toContain("(x2)");
	expect(mixedBrief.text).toContain("A different follow-up decision needs your answer");

	const many = Array.from(
		{ length: 12 },
		(_, i): OwnerDecisionItem => ({
			source: "worker_question",
			key: `worker_question:many-${i}`,
			id: `many-${i}`,
			what,
			since: 100 + i,
		}),
	);
	const manyBrief = renderReturnBrief({ ...facts, queue: many })!;
	expect(manyBrief.shown).toBe(10);
	expect(manyBrief.text).toContain("(x10)");
	expect(manyBrief.text).toContain("and 2 more in /status");
	expect(Object.keys(advanceOwnerDecisionSeen(undefined, many, manyBrief.shown, 400).seen)).toEqual(
		many.slice(0, 10).map((item) => item.key),
	);
});

it("filters stale superseded, cancelled and older-attempt worker questions at projection source", () => {
	const askOwner = (taskId: string, question: string, outcomeAttemptId = `attempt-${taskId}`) => ({
		outcomeId: `outcome-${taskId}`,
		taskId,
		recordedAt: "2026-01-01T00:00:00.000Z",
		attempts: [{ attemptId: outcomeAttemptId }],
		nextAction: { kind: "ask_owner", question, signature: "sig" },
	});
	const task = (
		taskId: string,
		status: string,
		attemptIds: string[],
		outcome: ReturnType<typeof askOwner> | undefined,
		escalations?: unknown[],
	) => ({
		task: { taskId, status },
		attemptIds,
		...(outcome === undefined ? {} : { outcome }),
		...(escalations === undefined ? {} : { escalations }),
	});
	const pendingReview = (id: string) =>
		task(id, "blocked", [`attempt-${id}`], {
			...askOwner(id, "Verify this result"),
			blocker: "unverified_result",
			ladder: { exit: "E9b" },
		} as ReturnType<typeof askOwner>);
	const projection = {
		tasks: {
			reviewed: pendingReview("reviewed"),
			retry: pendingReview("retry"),
			old: task("old", "completed", ["attempt-old"], askOwner("old", "Stale superseded question")),
			current: task("current", "completed", ["attempt-current"], askOwner("current", "Current owner question"), [
				{
					outcomeId: "outcome-old",
					rung: 1,
					signature: "sig",
					taskId: "current",
					attemptId: "attempt-current",
					placement: "local",
					modelRef: "fixture/model",
					thinking: "low",
					nodeId: "old",
					supersedesTaskId: "old",
					scheduledAt: "2026-01-01T00:00:00.000Z",
				},
			]),
			cancelled: task(
				"cancelled",
				"cancelled",
				["attempt-cancelled"],
				askOwner("cancelled", "Stale cancelled question"),
			),
			olderAttempt: task(
				"olderAttempt",
				"completed",
				["attempt-1", "attempt-2"],
				askOwner("olderAttempt", "Stale older-attempt question", "attempt-1"),
			),
		},
		objectives: {},
		attempts: {},
		agents: {},
		notifications: {},
		plans: {},
	} as unknown as TaskRuntimeProjection;
	const agentDir = mkdtempSync(join(tmpdir(), "pi-brief-"));
	const reviewed = (requestId: string, terminalAttemptId: string): SessionEntry => ({
		type: "custom",
		id: requestId,
		parentId: null,
		timestamp: "2026-01-01T01:00:00.000Z",
		customType: WORKER_CLAIM_CUSTOM_TYPE,
		data: {
			version: 1,
			claim: {
				requestId,
				terminalAttemptId,
				status: "completed",
				summary: "Reviewed",
				changedFiles: [],
				parentReviewRequired: true,
				parentReviewedAt: "2026-01-01T01:00:00.000Z",
			},
		},
	});
	const branch = [
		reviewed("reviewed", "attempt-reviewed"),
		reviewed("retry", "attempt-old"),
		reviewed("current", "attempt-current"),
	];
	let controller: ReturnBriefController | undefined;
	try {
		controller = new ReturnBriefController({
			getSessionId: () => "session",
			getAgentDir: () => agentDir,
			getCwd: () => agentDir,
			now: () => 10,
			ownerInputs: {
				onDelivered: () => () => {},
			},
			sessionManager: { getBranch: () => branch },
			taskProjection: () => projection,
			currentSubmissionEpoch: () => 1,
			liveRun: () => undefined,
			warn: vi.fn(),
		});
		expect(
			controller
				.queue()
				.map((item) => ({ source: item.source, id: item.id, what: item.what }))
				.sort((a, b) => a.id.localeCompare(b.id)),
			"a reviewed result does not suppress a retry or a real owner question",
		).toEqual([
			{
				source: "worker_question",
				id: "outcome-current",
				what: "A worker is waiting for your decision: Current owner question",
			},
			{
				source: "worker_question",
				id: "outcome-retry",
				what: "A worker is waiting for your decision: Verify this result",
			},
		]);
	} finally {
		controller?.dispose();
		rmSync(agentDir, { recursive: true, force: true });
	}
});
