import { Value } from "typebox/value";
import { expect, it } from "vitest";
import type { WorkerClaim } from "../src/core/autonomy/contracts.ts";
import { normalizeWorkerClaimForHost } from "../src/core/delegation/worker-claim.ts";
import {
	reportCapabilitiesOf,
	submitReportParametersFor,
	submittedReportFromArguments,
} from "../src/core/delegation/worker-report.ts";
import { type LeaderAction, leaderActionSchema, parseLeaderAction } from "../src/core/orchestration/leader-action.ts";
import { resultFromValue } from "../src/core/orchestration/task-runtime-codecs.ts";
import { LEAF_WORKER_DELEGATION_LIMITS } from "../src/core/orchestration/worker-fleet-limits.ts";
import { createWorkerResultContract } from "../src/core/orchestration/worker-result-adapter.ts";

const action = {
	action: "delegate",
	tasks: ["Inspect the bounded worker log", "Read the export query"],
} satisfies LeaderAction;
const report = { status: "completed" as const, summary: "Delegate two independent reads.", leaderAction: action };
const leaf = { rootAnswer: false, progress: false };
const leader = { ...leaf, leaderActions: true };
const at = "2026-12-13T15:00:00.000Z";
function acceptedClaim(): WorkerClaim {
	return {
		requestId: "leader-turn-1",
		status: "completed",
		summary: report.summary,
		changedFiles: [],
		outputFormat: "report",
		report: submittedReportFromArguments(report, leader).report,
		hostVerdict: {
			verdict: "accepted",
			coveredRequirementIds: [],
			missing: [],
			reasonCodes: [],
			judgedBy: "code",
			at,
		},
	};
}
function result(claim = acceptedClaim(), authorized = true) {
	return createWorkerResultContract({
		handle: {
			objectiveId: "objective-1",
			taskId: "task-1",
			attemptId: "attempt-1",
			leaseId: "lease-1",
			fencingToken: 1,
			expiresAt: at,
		},
		claim,
		accepted: true,
		...(authorized ? { reportsLeaderActions: true as const } : {}),
		cwd: "/unused",
		wallClockMs: 1,
		toolCalls: 1,
		createdAt: at,
	});
}

it("offers the action schema only under the immutable leader report capability", () => {
	expect(reportCapabilitiesOf(undefined).leaderActions).toBeUndefined();
	const profile = { delegationLimits: LEAF_WORKER_DELEGATION_LIMITS };
	expect(reportCapabilitiesOf({ profile })).toEqual(leaf);
	expect(reportCapabilitiesOf({ profile: { ...profile, reportsLeaderActions: true } })).toEqual(leader);
	expect(Value.Check(submitReportParametersFor(leaf), report)).toBe(false);
	expect(Value.Check(submitReportParametersFor(leader), report)).toBe(true);
	expect(() => submittedReportFromArguments(report, leaf)).toThrow("authorized leader report");
	expect(() => submittedReportFromArguments({ ...report, status: "blocked" }, leader)).toThrow(
		"authorized leader report",
	);
});

it.each([
	null,
	{ action: "ask_root", question: " " },
	{ action: "ask_root", question: "x".repeat(2001) },
	{ action: "ask_root", question: "valid", authority: "owner" },
	{ action: "ask_root", question: "valid", tasks: [] },
	{ action: "delegate", tasks: [] },
	{ action: "delegate", tasks: ["same", "same"] },
	{ action: "delegate", tasks: ["same", " same "] },
	{ action: "delegate", tasks: ["a", "b", "c", "d", "e"] },
	{ action: "delegate", tasks: [" "] },
	{ action: "delegate", tasks: ["x".repeat(2001)] },
	{ action: "delegate", tasks: new Array(1) },
	{ action: "send", agentId: "outside-goal", message: "run" },
])("refuses malformed, ambiguous and excessive leader actions %#", (input) => {
	expect(parseLeaderAction(input)).toBeUndefined();
});

it("parses bounded data without invoking accessors and returns isolated task arrays", () => {
	let read = false;
	const foreign = {
		action: "ask_root",
		get question() {
			read = true;
			return "run";
		},
	};
	expect(parseLeaderAction(foreign)).toBeUndefined();
	expect(read).toBe(false);
	const task = { action: "delegate", tasks: ["one"] };
	Object.defineProperty(task.tasks, "0", {
		get() {
			read = true;
			return "run";
		},
	});
	expect(parseLeaderAction(task)).toBeUndefined();
	expect(read).toBe(false);
	const parsed = parseLeaderAction(action);
	expect(parsed).toEqual(action);
	expect(parsed).not.toBe(action);
	if (parsed?.action === "delegate" && action.action === "delegate") expect(parsed.tasks).not.toBe(action.tasks);
	expect(parseLeaderAction({ action: "ask_root", question: "  Confirm this requirement  " })).toEqual({
		action: "ask_root",
		question: "Confirm this requirement",
	});
	expect(Value.Check(leaderActionSchema, parsed)).toBe(true);
});

it("preserves accepted action identity through claim normalization and durable replay", () => {
	expect(normalizeWorkerClaimForHost(acceptedClaim()).report?.leaderAction).toEqual(action);
	const written = result();
	expect(written.leaderAction).toEqual(action);
	expect(resultFromValue(JSON.parse(JSON.stringify(written)), "remote result").leaderAction).toEqual(action);
	expect(() => result(acceptedClaim(), false)).toThrow("does not permit leader action reports");
	expect(() => resultFromValue({ ...written, status: "blocked" }, "remote result")).toThrow("leaderAction");
	expect(() => resultFromValue({ ...written, leaderAction: { ...action, origin: "owner" } }, "remote result")).toThrow(
		"leaderAction",
	);
});

it("withholds actions when host evidence rejects or leaves the report unresolved", () => {
	for (const patch of [
		{ status: "blocked" as const },
		{ blockers: ["Permission denied"] },
		{ inconclusive: ["No evidence"] },
		{ parentReviewRequired: true },
		{ hostVerdict: { ...acceptedClaim().hostVerdict!, verdict: "rejected" as const } },
	])
		expect(result({ ...acceptedClaim(), ...patch }).leaderAction).toBeUndefined();
});

it("validates trusted managed actions and refuses a conflict with the reported request", () => {
	const args = {
		handle: {
			objectiveId: "objective-1",
			taskId: "task-1",
			attemptId: "attempt-1",
			leaseId: "lease-1",
			fencingToken: 1,
			expiresAt: at,
		},
		claim: { ...acceptedClaim(), report: undefined },
		accepted: true,
		cwd: "/unused",
		wallClockMs: 1,
		toolCalls: 1,
	};
	expect(createWorkerResultContract({ ...args, leaderAction: action }).leaderAction).toEqual(action);
	expect(() => createWorkerResultContract({ ...args, leaderAction: { action: "delegate", tasks: [] } })).toThrow(
		"invalid",
	);
	expect(() =>
		createWorkerResultContract({
			...args,
			claim: acceptedClaim(),
			leaderAction: { action: "ask_root", question: "Different" },
		}),
	).toThrow("conflict");
});
