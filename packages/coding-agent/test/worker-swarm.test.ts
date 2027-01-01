import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserMessage } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import type { LaneRecord } from "../src/core/autonomy/lane-tracker.ts";
import { preflightWorkerBatch } from "../src/core/delegation/worker-batch-conflict-guard.ts";
import type { WorkerDelegationRequest } from "../src/core/delegation/worker-delegation-request.ts";
import { aggregateWorkerFanout } from "../src/core/delegation/worker-fanout-aggregate.ts";
import { matchWorkerBirthPrefix } from "../src/core/delegation/worker-prefix-warmer.ts";
import { assignBatchContext, createAssignBatchBinder } from "../src/core/tools/assign-batch-context.ts";
import { createDelegateToolDefinition, type DelegateToolDependencies } from "../src/core/tools/delegate.ts";
import { formatDelegateFanoutStatus } from "../src/core/tools/delegate-status.ts";
import { workerAdmissionText } from "../src/core/tools/delegate-status-live.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { linkWorkerDependencies, unlinkWorkerDependencies } from "../src/core/worktree-sync/worker-dependency-links.ts";
import { immutableHistoryMessage, isImmutableHistoryMessage } from "../src/kernel/message-revision.ts";
import { bindToolCallBatch } from "../src/kernel/tool-call-batch.ts";
import type { AgentToolCall } from "../src/kernel/types.ts";

const assignCall = (id: string): AgentToolCall => ({ type: "toolCall", id, name: "assign", arguments: {} });

it.skipIf(process.platform !== "linux")(
	"unlinks a lane's owned dependency overlay and preserves unowned entries",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "worker-overlay-"));
		try {
			const source = join(root, "source");
			const lane = join(root, "lane");
			const receipt = join(root, "fixture-receipt");
			const original = join(source, "node_modules", "dependency");
			const overlay = join(lane, "node_modules");
			await mkdir(join(source, "node_modules"), { recursive: true });
			await mkdir(lane);
			await writeFile(original, "read-only source fixture");
			await linkWorkerDependencies(
				{
					cwd: source,
					worktreesBaseDir: root,
					options: { maxLanes: 1, linkDependencies: true },
					exec: async () => ({
						code: 0,
						stdout: "",
						stderr: "",
						killed: false,
						stdoutTruncated: false,
						stderrTruncated: false,
					}),
				},
				source,
				lane,
				["node_modules"],
				receipt,
			);
			const unowned = join(overlay, "local-file");
			await writeFile(unowned, "keep");
			await expect(unlinkWorkerDependencies(lane, receipt)).rejects.toThrow("unowned entry");
			expect(await readFile(unowned, "utf8")).toBe("keep");
			expect((await lstat(join(overlay, "dependency"))).isSymbolicLink()).toBe(true);
			await rm(unowned);
			await unlinkWorkerDependencies(lane, receipt);
			await expect(lstat(overlay)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await readFile(original, "utf8")).toBe("read-only source fixture");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

it("rotates a refused first assign and gives its first admitted sibling the specialist route", async () => {
	const calls = ["a", "b", "c"].map(assignCall);
	const signal = new AbortController().signal;
	const bound = bindToolCallBatch(signal, calls);
	const first = assignBatchContext("a", bound)!;
	const second = assignBatchContext("b", bound)!;
	const third = assignBatchContext("c", bound)!;
	const secondIntent = second.intent();
	const thirdIntent = third.intent();
	await expect(first.intent()).resolves.toBeUndefined();
	first.settle();
	await expect(secondIntent).resolves.toBeUndefined();
	second.settle("worker-b");
	await expect(thirdIntent).resolves.toEqual({
		independentOf: ["worker-b"],
		justification: "same-turn parallel assign batch",
	});
	third.settle("worker-c");
	expect(assignBatchContext("a", bindToolCallBatch(signal, calls.slice(0, 1)))).toBeUndefined();
	expect(assignBatchContext("b", signal)).toBeUndefined();
});

it("keeps independentOf populated when a batch repeats a toolCall id", async () => {
	const calls = ["dup", "dup", "c"].map(assignCall);
	const bound = bindToolCallBatch(new AbortController().signal, calls);
	const first = assignBatchContext("dup", bound)!;
	const second = assignBatchContext("dup", bound)!;
	const third = assignBatchContext("c", bound)!;
	const secondIntent = second.intent();
	await expect(first.intent()).resolves.toBeUndefined();
	first.settle("worker-a");
	await expect(secondIntent).resolves.toEqual({
		independentOf: ["worker-a"],
		justification: "same-turn parallel assign batch",
	});
	second.settle("worker-b");
	// Request the third intent after both earlier arrivals have actually been admitted.
	await expect(third.intent()).resolves.toEqual({
		independentOf: ["worker-a", "worker-b"],
		justification: "same-turn parallel assign batch",
	});
	third.settle();
});

it("rejects a cancelled first assignment and keeps settled batch identities stable", async () => {
	const calls = ["a", "b"].map(assignCall);
	const aborted = new AbortController();
	aborted.abort(new Error("already cancelled"));
	const boundAborted = bindToolCallBatch(aborted.signal, calls);
	const firstAborted = assignBatchContext("a", boundAborted)!;
	await expect(firstAborted.intent()).rejects.toThrow("already cancelled");
	firstAborted.settle();

	const bound = bindToolCallBatch(new AbortController().signal, calls);
	const first = assignBatchContext("a", bound)!;
	await expect(first.intent()).resolves.toBeUndefined();
	first.settle("worker-a");
	first.settle("worker-late");
	const second = assignBatchContext("b", bound)!;
	const before = await second.intent();
	expect(before).toEqual({ independentOf: ["worker-a"], justification: "same-turn parallel assign batch" });
	second.settle();
});

it.each([true, false])(
	"settles a sibling assign in arrival order when cancellation comes first = %s",
	async (cancelFirst) => {
		const controller = new AbortController();
		const bound = bindToolCallBatch(controller.signal, ["a", "b"].map(assignCall));
		const first = assignBatchContext("a", bound)!;
		const intent = assignBatchContext("b", bound)!.intent();
		if (cancelFirst) controller.abort();
		first.settle("worker-a");
		if (cancelFirst) await expect(intent).rejects.toBe(bound.reason);
		else {
			controller.abort();
			await expect(intent).resolves.toMatchObject({ independentOf: ["worker-a"] });
		}
	},
);

it("does not join later Code Mode assigns to an earlier pending cohort", async () => {
	const bind = createAssignBatchBinder();
	const signal = () => new AbortController().signal;
	const firstSignal = bind(signal(), assignCall("a"));
	const siblingSignal = bind(signal(), assignCall("b"));
	const first = assignBatchContext("a", firstSignal)!;
	const sibling = assignBatchContext("b", siblingSignal)!;
	await Promise.resolve();
	expect(assignBatchContext("c", bind(signal(), assignCall("c")))).toBeUndefined();
	first.settle("worker-a");
	await expect(sibling.intent()).resolves.toMatchObject({ independentOf: ["worker-a"] });
	sibling.settle();
});

it("admits ready slices together and resolves a dependent slice to the admitted predecessor lane", async () => {
	const gate = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<void>();
	const calls: WorkerDelegationRequest[] = [];
	const headroom = vi.fn<NonNullable<DelegateToolDependencies["checkFanoutRoom"]>>(() => undefined);
	const tool = createDelegateToolDefinition({
		caller: { kind: "session_root" },
		checkFanoutRoom: headroom,
		startWorkerDelegation: async (request) => {
			calls.push(request);
			const match = /\| slice ([a-z]) \|/u.exec(request.instructions)?.[1];
			if (calls.length === 2) ready.resolve();
			await gate.promise;
			return {
				started: true,
				record: {
					laneId: `lane-${match}`,
					type: "worker",
					status: "queued",
					...(match === "a" ? { isolation: "worktree" as const } : {}),
				},
			};
		},
	});
	const { execute } = wrapToolDefinition(tool);
	const pending = execute("fanout-fixture", {
		action: "start",
		instructions: "Review the contract",
		readOnly: true,
		slices: [
			{ id: "a", instructions: "Review inputs" },
			{ id: "b", instructions: "Review outputs" },
			{ id: "c", instructions: "Review both reports", dependsOn: ["a", "b"] },
		],
	});
	try {
		await Promise.race([ready.promise, pending]);
		expect(headroom).toHaveBeenCalledOnce();
		expect(headroom.mock.calls[0]?.[0].map(({ dependencyGated }) => dependencyGated)).toEqual([false, false, true]);
		expect(calls).toHaveLength(2);
	} finally {
		gate.resolve();
	}
	const receipt = await pending;
	expect(receipt.details).toMatchObject({
		started: true,
		agentIds: ["lane-a", "lane-b", "lane-c"],
		fanout: { members: ["a", "b", "c"].map((memberId) => ({ memberId, status: "queued" })) },
	});
	const text = receipt.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	expect(text).toContain("3 admitted");
	expect(text).toContain("lane lane-a agent lane-a (queued; worktree)");
	expect(text).toContain("lane lane-b agent lane-b (queued)");
	expect(text).toContain("keeps its checkout and grants on follow_up");
	expect(text).not.toContain("3 started");
	expect(calls[2]?.taskContext?.dependsOnTaskIds).toEqual(["lane-a", "lane-b"]);
});

it("rejects concurrent overlapping scopes and accepts an explicit serialization edge", () => {
	const a = { memberId: "a", authority: { writePaths: ["src"] } };
	const b = { memberId: "b", authority: { writePaths: ["src/item.ts"] } };
	expect(() => preflightWorkerBatch(process.cwd(), [a, b])).toThrow(/a.*src.*b.*src\/item\.ts/u);
	expect(() => preflightWorkerBatch(process.cwd(), [a, { ...b, dependsOn: ["a"] }])).not.toThrow();
	expect(() => preflightWorkerBatch(process.cwd(), [a, { memberId: "unscoped" }])).toThrow(/need files/u);
	expect(() =>
		preflightWorkerBatch(process.cwd(), [
			{ memberId: "focused", executionCwd: "/fixture/task", authority: { path: "project", writePaths: ["src"] } },
			{ memberId: "absolute", authority: { writePaths: ["/fixture/task/src/item.ts"] } },
		]),
	).toThrow(/overlap/u);
});

it("includes every declared status under the aggregate byte cap", () => {
	const records: LaneRecord[] = Array.from({ length: 24 }, (_, index) => ({
		type: "worker",
		laneId: `lane-${index}`,
		attemptId: `attempt-${index}`,
		status: "succeeded",
	}));
	const members = records.map(({ laneId }) => ({ memberId: laneId, laneId, state: "accepted" as const }));
	const aggregate = aggregateWorkerFanout(
		{
			groupId: "fo-12345678",
			kind: "partition",
			declared: members.map(({ memberId }) => memberId),
			members,
			settled: true,
			covered: true,
		},
		records,
		{ getWorkerClaimSnapshot: () => undefined },
	);
	expect(aggregate.summaryCounts).toEqual({ accepted: 24 });
	expect(aggregate.members).toHaveLength(24);
	expect(Buffer.byteLength(JSON.stringify(aggregate))).toBeLessThanOrEqual(16 * 1024);
});

it("preserves every fanout wait while trimming only terminal proof under the byte cap", () => {
	const long = "文".repeat(100);
	const records: LaneRecord[] = Array.from({ length: 24 }, (_, index) => ({
		type: "worker",
		laneId: `lane-${index}-${long}`,
		agentId: `agent-${index}-${long}`,
		attemptId: `attempt-${index}`,
		status: index < 8 ? "succeeded" : "running",
		workerWait: index > 9 ? "verification" : undefined,
		agentStatus: index === 9 ? "suspended" : "active",
		reasonCode: index === 8 ? "retry_scheduled:rate_limit" : long,
	}));
	const members = records.map(({ laneId, agentId, reasonCode, status }, index) => ({
		memberId: `m${index}`.padEnd(24, "x"),
		laneId,
		agentId,
		reasonCode,
		state: status === "running" ? ("pending" as const) : ("accepted" as const),
	}));
	const result = formatDelegateFanoutStatus(
		{
			groupId: "fo-12345678",
			kind: "partition",
			declared: members.map(({ memberId }) => memberId),
			members,
			settled: false,
			covered: false,
		},
		{
			getLaneRecords: () => records,
			getWorkerClaimSnapshot: (requestId) => ({
				version: 1,
				claim: {
					requestId,
					status: "completed",
					summary: long,
					changedFiles: [long, long, long, long],
					blockers: [long, long],
				},
			}),
		},
		undefined,
	);
	const aggregate = result.details.fanoutAggregate!;
	expect(result.details).toMatchObject({ running: 1, suspended: 1, verification: 14, terminal: 8 });
	expect(aggregate.summaryCounts).toEqual({ accepted: 8, pending: 16 });
	expect(aggregate.members).toHaveLength(24);
	expect(aggregate.members[8]?.reasonCode).toBeUndefined();
	expect(aggregate.members[9]).toMatchObject({ status: "running", workerWait: "suspended" });
	expect(aggregate.members.slice(10).every((member) => member.workerWait === "verification")).toBe(true);
	const proofs = aggregate.members.filter((member) => "claimSummary" in member);
	expect(proofs.length).toBeGreaterThan(0);
	expect(proofs.length).toBeLessThan(8);
	expect(proofs.every((member) => member.status === "succeeded")).toBe(true);
	expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(16 * 1024);
});

it("marks the birth row without changing the original history or the unique task", () => {
	const birth: UserMessage = { role: "user", content: "Pinned view", timestamp: 1 };
	const task: UserMessage = { role: "user", content: "Task", timestamp: 2 };
	const history = [birth, task];
	const prefix = { messages: [birth], view: birth };
	const matched = matchWorkerBirthPrefix(history, prefix);
	expect(matched?.head).toEqual([{ ...birth, content: [{ type: "text", text: "Pinned view", cacheBoundary: true }] }]);
	expect(history.map((row) => row.content)).toEqual(["Pinned view", "Task"]);
	expect(matchWorkerBirthPrefix([task, birth], prefix)).toBeUndefined();
	const arrayBirth: UserMessage = { role: "user", content: [{ type: "text", text: "Pinned blocks" }], timestamp: 3 };
	const immutableSource = immutableHistoryMessage(arrayBirth)!;
	const arrayMatched = matchWorkerBirthPrefix([immutableSource, task], { messages: [arrayBirth], view: arrayBirth });
	expect(arrayMatched?.head[0]).toBe(immutableSource);
	expect(isImmutableHistoryMessage(arrayMatched!.head[0]!)).toBe(true);
});

it("reports exact hold states in admission text and refused delegate resume output", async () => {
	const base: LaneRecord = { laneId: "lane-hold", type: "worker", status: "running" };
	expect(workerAdmissionText(base)).toMatchObject({ verb: "started", status: "running" });
	expect(workerAdmissionText({ ...base, status: "queued" })).toMatchObject({ verb: "admitted", status: "queued" });
	expect(workerAdmissionText({ ...base, workerWait: "leased" })).toMatchObject({ verb: "admitted", status: "leased" });
	expect(workerAdmissionText({ ...base, workerWait: "suspended" })).toMatchObject({
		verb: "admitted",
		status: "suspended",
	});
	expect(workerAdmissionText({ ...base, workerWait: "resuming" })).toMatchObject({
		verb: "admitted",
		status: "resuming",
	});
	expect(workerAdmissionText({ ...base, workerWait: "verification" })).toMatchObject({
		verb: "admitted",
		status: "awaiting verification",
	});
	const record: LaneRecord = { ...base, workerWait: "leased" };
	const tool = createDelegateToolDefinition({
		caller: { kind: "session_root" },
		startWorkerDelegation: async () => ({ started: false, skipReason: "unused" }),
		workerAgentControl: {
			resumeWorkerAgent: () => ({ started: false, skipReason: "agent_already_running", record }),
		} as unknown as NonNullable<DelegateToolDependencies["workerAgentControl"]>,
	});
	const { execute } = wrapToolDefinition(tool);
	const result = await execute("resume-hold", { action: "resume", agentId: "worker-1" });
	const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	expect(text).toContain("active lane lane-hold (leased)");
	expect(text).not.toContain("(running)");
	expect(result.details).toMatchObject({
		started: false,
		action: "resume",
		laneId: "lane-hold",
		status: "running",
		workerWait: "leased",
	});
});
