import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateToolArguments } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { searchCodeModeCatalog } from "../src/core/codemode/catalog.ts";
import type { WorkerAgentControlPort } from "../src/core/delegation/worker-agent-control.ts";
import { buildWorkerExecutionPlan } from "../src/core/delegation/worker-execution-policy.ts";
import { formatFanoutHeader, parseFanoutHeader } from "../src/core/delegation/worker-fanout-header.ts";
import { refusalForSkip } from "../src/core/fleet/local-admit.ts";
import { EMPTY_ATTEMPT_USAGE } from "../src/core/orchestration/attempt-usage.ts";
import {
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationEvent,
	type OrchestrationProfile,
} from "../src/core/orchestration/contracts.ts";
import {
	dispatchForStorage,
	projectionForStorage,
	projectionRecordForStorage,
} from "../src/core/orchestration/dispatch-storage.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { dispatchFromValue, projectionFromSnapshot } from "../src/core/orchestration/task-runtime-codecs.ts";
import { MAX_WORKER_BRIEF_CHARS } from "../src/core/orchestration/worker-brief-attachment.ts";
import { carriedPlansFold } from "../src/core/plan/plan-carry.ts";
import { planRecordFromValue, planRuntimeStateFromValue } from "../src/core/plan/plan-codec.ts";
import { PLAN_RECORD_VERSION } from "../src/core/plan/plan-graph.ts";
import { reducePlanEvent } from "../src/core/plan/plan-reducer.ts";
import { MAX_JOB_INSTRUCTIONS_BYTES, MIN_JOB_DEADLINE_MS, parseJobFrame } from "../src/core/remote/job-protocol.ts";
import { parseRoutineToolInput } from "../src/core/routines/routine-tool.ts";
import { resolveWorkerDelegationSettings } from "../src/core/settings/worker-delegation-settings.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import { createDelegateToolDefinition, type DelegateToolDependencies } from "../src/core/tools/delegate.ts";
import { inboxReplyPageJson } from "../src/core/tools/delegate-inbox-page.ts";
import { delegateValidationCorrection } from "../src/core/tools/delegate-rejections.ts";
import { createPlanToolDefinition } from "../src/core/tools/plan.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";

it("delivers a long task alias as the original content at the dispatch limit", async () => {
	const startWorkerDelegation = vi.fn<DelegateToolDependencies["startWorkerDelegation"]>().mockResolvedValue({
		started: true,
		record: { type: "worker", status: "queued", agentId: "worker", laneId: "lane" },
	});
	const tool = wrapToolDefinition(
		createDelegateToolDefinition({ caller: { kind: "session_root" }, startWorkerDelegation }),
	);
	const task = "x".repeat(MAX_WORKER_BRIEF_CHARS);
	const args = { action: "start" as const, task };
	expect(validateToolArguments(tool, { type: "toolCall", id: "brief", name: "delegate", arguments: args })).toBe(args);
	const { signal } = new AbortController();
	const result = await tool.execute("brief", args, signal);
	expect(startWorkerDelegation).toHaveBeenCalledWith(expect.objectContaining({ instructions: task }), signal);
	expect(result.details).toMatchObject({ started: true, agentId: "worker", laneId: "lane", h: ["QUEUED"] });
	expect(result.details).not.toHaveProperty("modelPinBypass");
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining("terminal handoff") });
});

it("screens caller scope and normalized recipient identity before dispatch", async () => {
	const startWorkerDelegation = vi.fn<DelegateToolDependencies["startWorkerDelegation"]>();
	const rootOnly = vi.fn((): never => {
		throw new Error("worker reached a root-only operation");
	});
	const worker = wrapToolDefinition(
		createDelegateToolDefinition({
			caller: { kind: "worker", agentId: "w" },
			startWorkerDelegation,
			status: { getLaneRecords: rootOnly, getWorkerClaimSnapshot: rootOnly, acknowledgeWorkerReview: rootOnly },
			profileWriter: { inspectTaskProfileOptions: rootOnly, createTaskProfile: rootOnly },
			workerAgentControl: {
				listSessionRootReplies: rootOnly,
				waitForSessionRootReplies: rootOnly,
				acknowledgeSessionRootReply: rootOnly,
			} as unknown as WorkerAgentControlPort,
		}),
	);
	for (const action of [
		"status",
		"review",
		"profile_create",
		"profile_inspect",
		"inbox",
		"inbox_wait",
		"inbox_ack",
	] as const) {
		expect((await worker.execute("scope", { action })).details).toMatchObject({ skipReason: "action_unavailable" });
	}
	const root = wrapToolDefinition(
		createDelegateToolDefinition({ caller: { kind: "session_root" }, startWorkerDelegation }),
	);
	const args = {
		action: "start" as const,
		instructions: "Read",
		agentId: " w ",
		parallelWork: { independentOf: ["w"], justification: " Separate work " },
	};
	expect((await root.execute("same", args)).details).toMatchObject({ skipReason: "worker_parallel_intent_invalid" });
	expect(args.agentId).toBe(" w ");
	expect(rootOnly).not.toHaveBeenCalled();
	expect(startWorkerDelegation).not.toHaveBeenCalled();
});

it("keeps the named replay key off the compatible retry and retains the original task", async () => {
	const startWorkerDelegation = vi
		.fn<DelegateToolDependencies["startWorkerDelegation"]>()
		.mockResolvedValueOnce({ started: false, skipReason: "worker_reuse_overrides_incompatible" })
		.mockResolvedValueOnce({
			started: true,
			record: { type: "worker", status: "running", agentId: "other", laneId: "new", modelRef: "test/review" },
			modelPinBypass: "explorer",
		});
	const tool = wrapToolDefinition(
		createDelegateToolDefinition({
			caller: { kind: "session_root" },
			startWorkerDelegation,
			workerAgentControl: {} as WorkerAgentControlPort,
			resolveMessageReplayScope: () => ({ sessionId: "s", branchId: "b" }),
		}),
	);
	const result = await tool.execute("retry", {
		action: "start",
		agentId: " w ",
		instructions: " Read ",
		model: { provider: "test", modelId: "review" },
		readOnly: true,
		requirementId: " a ",
		requirementIds: [" b "],
	});
	expect(result.details).toMatchObject({
		started: true,
		agentId: "other",
		laneId: "new",
		modelRef: "test/review",
		modelPinBypass: "explorer",
	});
	expect(startWorkerDelegation).toHaveBeenCalledTimes(2);
	const [[named], [retry]] = startWorkerDelegation.mock.calls;
	expect(named).toMatchObject({
		reuseAgentId: "w",
		messageReplayKey: expect.any(String),
		instructions: " Read ",
		taskContext: { requirementIds: ["a", "b"] },
	});
	const { reuseAgentId, messageReplayKey, ...task } = named;
	expect(retry).toEqual(task);
});

it.each([
	{ action: "start", instructions: "a".repeat(MAX_WORKER_BRIEF_CHARS + 1), expected: "Shorten the brief" },
	{
		action: "follow_up",
		agentId: "worker-1",
		message: "a".repeat(MAX_WORKER_BRIEF_CHARS + 1),
		expected: "Split the message",
	},
])("gives a usable correction for an oversized $action before any worker action", ({ expected, ...args }) => {
	const actions = ["start", "follow_up"];
	expect(delegateValidationCorrection(args, actions)).toContain(expected);
});

it("distinguishes permanent write-scope refusals from a temporary reservation conflict", () => {
	expect(refusalForSkip("write_reservation_scope_invalid")).toMatchObject({ reason: "preflight" });
	expect(refusalForSkip("write_reservation_unavailable")).toMatchObject({ reason: "ceiling" });
});

function longStepPlan() {
	const intent = "w".repeat(2_865);
	const node = {
		id: "work",
		kind: "work",
		intent,
		inputs: [],
		after: [],
		writeScope: [],
		requirementIds: [],
		effort: "normal",
		since: 1,
	};
	return {
		v: PLAN_RECORD_VERSION,
		planId: "pl-12345678",
		version: 1,
		objectiveId: "obj-1",
		title: "Plan",
		nodes: [node],
		rootOwned: [],
		final: "work",
		status: "active",
		unjudged: true,
		judgments: [],
		createdAt: "2026-11-19T00:00:00Z",
		revisedAt: "2026-11-19T00:00:00Z",
	};
}

it("round-trips a long step intention with the plan that owns it and preserves historical decoding limits", () => {
	const record = longStepPlan();
	const [node] = record.nodes;
	expect(planRecordFromValue(record, "plan")).toEqual(record);
	expect(() => planRecordFromValue({ ...record, v: 3 }, "plan")).toThrow("2000 characters");
	expect(() => planRecordFromValue({ ...record, nodes: [{ ...node, intent: "x".repeat(4_097) }] }, "plan")).toThrow(
		"4096 characters",
	);
});

it("agrees on fan-out identity across the durable header and plan record", () => {
	const record = longStepPlan();
	const replay = (groupId: string, memberId: string) =>
		planRecordFromValue(
			{
				...record,
				nodes: [{ ...record.nodes[0], id: memberId }],
				final: memberId,
				fanout: { groupId, kind: "race", toolCallId: "call" },
			},
			"plan",
		);
	const header = (groupId: string, memberId: string) =>
		parseFanoutHeader(
			formatFanoutHeader({
				groupId,
				kind: "race",
				memberId,
				declared: [memberId, "other"],
			}),
		);
	const group = "fo-12345678";
	const member = "w_01.".padEnd(24, "a");
	expect(header(group, member)?.membership.memberId).toBe(member);
	expect(replay(group, member)).toMatchObject({ final: member, fanout: { groupId: group } });
	for (const [id, step] of [
		["fo-1234567X", member],
		[group, ".bad"],
		[group, `${member}a`],
	] as const) {
		expect(header(id, step)).toBeUndefined();
		expect(() => replay(id, step)).toThrow();
	}
});

it("shares reference validation while preserving plan replay and stricter grant admission", () => {
	const record = longStepPlan();
	const replay = (knowledge: unknown[]) =>
		planRecordFromValue({ ...record, nodes: [{ ...record.nodes[0], authority: { knowledge } }] }, "plan");
	const admit = (knowledge: unknown[]) =>
		parseRoutineToolInput({ routineId: "review", prompt: "Review", schedule: { kind: "once", at: 1 }, knowledge });
	const ref = { id: "a".repeat(64), revision: Number.MAX_SAFE_INTEGER };
	expect(admit([ref]).knowledge).toEqual([ref]);
	for (const historical of [[ref, ref], [Object.create(ref)]]) {
		expect(replay(historical)).toMatchObject({ nodes: [{ authority: { knowledge: historical.map(() => ref) } }] });
		expect(() => admit(historical)).toThrow("invalid or duplicate record reference");
	}
	for (const [invalid, diagnostic] of [
		[{ ...ref, id: ref.id.toUpperCase() }, "id is not a knowledge id"],
		[{ ...ref, revision: ref.revision + 1 }, "revision must be a whole number"],
		[{ ...ref, body: "unwanted" }, "body is unsupported"],
	] as const) {
		expect(() => replay([invalid])).toThrow(`plan.nodes[0].authority.knowledge[0].${diagnostic}`);
		expect(() => admit([invalid])).toThrow("invalid or duplicate record reference");
	}
});

it("takes a hold timestamp only from the journal and requires it on restore", () => {
	const record = longStepPlan();
	const plans = {
		[record.planId]: planRuntimeStateFromValue({ record, nodes: { work: { since: 1 } }, retired: [] }, "plan"),
	};
	const held = { planId: record.planId, nodeId: "work", reason: "replan", detail: "revisit", generation: 1 };
	const event: OrchestrationEvent = {
		schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
		ordinal: 1,
		eventId: "hold",
		type: "plan.node_held",
		aggregateId: record.planId,
		actor: "runtime",
		occurredAt: record.createdAt,
		payload: held,
	};
	reducePlanEvent(plans, {}, event);
	const saved = plans[record.planId]!;
	expect(saved.nodes.work?.held).toEqual({
		reason: "replan",
		detail: "revisit",
		generation: 1,
		heldAt: record.createdAt,
	});
	expect(planRuntimeStateFromValue(saved, "snapshot")).toEqual(saved);
	expect(() => reducePlanEvent(plans, {}, { ...event, payload: { ...held, heldAt: "forged" } })).toThrow(
		"unsupported",
	);
	expect(() => reducePlanEvent(plans, {}, { ...event, occurredAt: "" })).toThrow("occurredAt");
	expect(plans[record.planId]).toBe(saved);
	const { heldAt: _time, ...missingTime } = saved.nodes.work!.held!;
	expect(() =>
		planRuntimeStateFromValue({ ...saved, nodes: { work: { since: 1, held: missingTime } } }, "snapshot"),
	).toThrow("heldAt");
});

it("advertises the proof requirement on writable work steps before intake", () => {
	const tool = wrapToolDefinition(createPlanToolDefinition(() => undefined));
	const write = { id: "work", do: "Update the named file.", files: ["src/limit.ts"] };
	const validate = (step: Record<string, unknown>, action = "start") =>
		validateToolArguments(tool, {
			id: "plan",
			name: "plan",
			type: "toolCall",
			arguments: { action, title: "Update", steps: [step] },
		});
	expect(() => validate(write)).toThrow();
	// Re-stating an unchanged vintage node may be legal; intake owns the revision comparison.
	expect(validate(write, "revise")).toHaveProperty("steps");
	expect(() => validate({ ...write, req: [] })).toThrow();
	expect(validate({ ...write, req: ["R1"] })).toHaveProperty("steps");
	expect(validate({ ...write, proof: "diff" })).toHaveProperty("steps");
	expect(validate({ id: "read", do: "Read a file." })).toHaveProperty("steps");
});

it("applies pending approvals to atomic and separate queues and rechecks live leases at append", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-queue-admission-"));
	try {
		const now = Date.UTC(2026, 0, 1);
		let journalTime = now;
		const store = new OrchestrationEventStore({
			orchestrationHome: ownerOrchestrationHome(dir),
			sessionId: "parent",
			now: () => new Date(journalTime).toISOString(),
		});
		const badInput = { type: "plan.recorded", aggregateId: "plan", actor: "runtime", payload: {}, "": true } as const;
		expect(() => store.append(badInput)).toThrow("unsupported");
		expect(store.readAll()).toEqual([]);
		const runtime = new DurableTaskRuntime({ store, now: () => now });
		const { objectiveId } = runtime.createObjective({ title: "Work", description: "Queue one attempt" });
		const task = {
			taskId: "existing",
			objectiveId,
			role: "implementer" as const,
			title: "Read",
			description: "Read",
		};
		const dispatch = { taskId: task.taskId, instructions: "Read", profileId: "reader", resourcePointerIds: [] };
		runtime.createTask(task);
		const request = {
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			objectiveId,
			reasonCode: "requested",
			summary: "Review",
			requestedCapabilities: ["filesystem.read" as const],
			reversible: true,
			createdAt: new Date(now).toISOString(),
		};
		expect(() =>
			runtime.requestApproval({
				...request,
				approvalId: "duplicate",
				requestedCapabilities: ["filesystem.read", "filesystem.read"],
			}),
		).toThrow("contains duplicates");
		runtime.requestApproval({ ...request, approvalId: "objective-hold" });
		const before = store.lastCommittedOrdinal();
		expect(() => runtime.queueAttempt(task.taskId, dispatch)).toThrow("awaiting approval 'objective-hold'");
		expect(() => runtime.prepareTaskAttempt({ ...task, taskId: "new" }, { ...dispatch, taskId: "new" })).toThrow(
			"awaiting approval 'objective-hold'",
		);
		expect(runtime.getSnapshot().tasks.new).toBeUndefined();
		expect(store.lastCommittedOrdinal()).toBe(before);
		runtime.resolveApproval("objective-hold", "approved", "reviewed");
		const { attemptId } = runtime.queueAttempt(task.taskId, dispatch);
		const scoped = { ...request, taskId: task.taskId, attemptId };
		runtime.requestApproval({ ...scoped, approvalId: "first" });
		runtime.resolveApproval("first", "approved", "reviewed");
		runtime.requestApproval({ ...scoped, approvalId: "second" });
		const bind = () =>
			runtime.bindAttemptGrant(attemptId, {
				schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
				objectiveId,
				attemptId,
				taskId: task.taskId,
				subjectId: "worker",
				role: task.role,
				grantId: "grant",
				capabilities: request.requestedCapabilities,
				allowedTools: ["read"],
				resources: [],
				readPaths: [],
				writePaths: [],
				deniedPaths: [],
				budget: {},
				policyVersion: "fixture",
				decisionTrace: [],
				issuedAt: request.createdAt,
			});
		expect(bind).toThrow("awaiting approval 'second'");
		runtime.resolveApproval("second", "approved", "reviewed");
		bind();
		const lease = runtime.leaseAttempt(attemptId, "worker", 100);
		// Rebuild a schema-v1 journal that admitted the grant and lease while request two was pending.
		const legacy = new OrchestrationEventStore({
			orchestrationHome: ownerOrchestrationHome(dir),
			sessionId: "legacy",
			now: () => request.createdAt,
		});
		const reopen = () => new DurableTaskRuntime({ store: legacy, now: () => now });
		for (const { type, aggregateId, actor, payload, idempotencyKey } of store.readAll()) {
			if (idempotencyKey === "approval-resolved:second") continue;
			if (type === "attempt.leased") {
				expect(() => reopen().leaseAttempt(attemptId, "worker", 100)).toThrow("awaiting approval 'second'");
			}
			legacy.append({ type, aggregateId, actor, payload });
		}
		expect(reopen().getSnapshot().attempts[attemptId]?.status).toBe("leased");
		runtime.startAttempt(attemptId, lease.leaseId, lease.fencingToken);
		const move = (token: number) =>
			runtime.recordAttemptRunningModel(attemptId, lease.leaseId, token, {
				provider: "test",
				modelId: "fallback",
				thinkingLevel: "off",
			});
		const notice = runtime.enqueueNotification({
			objectiveId,
			attemptId,
			message: "Started",
			notificationId: "start",
		});
		const snapshot = runtime.getSnapshot();
		const stored = projectionForStorage(snapshot);
		const restored = projectionFromSnapshot(stored, snapshot.lastOrdinal);
		expect(restored.notifications[notice.notificationId]?.status).toBe("pending");
		expect(restored.notifications["approval-requested:second"]?.status).toBe("delivered");
		const withCheckpoint = structuredClone(stored);
		const running = withCheckpoint.attempts as Record<string, { checkpointIds: string[] }>;
		running[attemptId]!.checkpointIds.push("missing-child");
		expect(() => projectionFromSnapshot(withCheckpoint, snapshot.lastOrdinal)).toThrow("cross-attempt checkpoint");
		const entries = stored.attempts as Record<string, { grant: { taskId: string } }>;
		entries[attemptId]!.grant.taskId = "other";
		expect(() => projectionFromSnapshot(stored, snapshot.lastOrdinal)).toThrow("inconsistent grant");
		const observer = new DurableTaskRuntime({ store, now: () => journalTime });
		const report = { ...EMPTY_ATTEMPT_USAGE, toolCalls: 1 };
		expect(() => observer.recordAttemptUsage(lease, report)).toThrow("Usage generation is not registered");
		runtime.beginAttemptUsage(lease, EMPTY_ATTEMPT_USAGE);
		const ordinal = store.lastCommittedOrdinal();
		expect(() => move(lease.fencingToken + 1)).toThrow("fencing token is stale");
		journalTime += 100;
		expect(() => move(lease.fencingToken)).toThrow("lease expired");
		expect(store.lastCommittedOrdinal()).toBe(ordinal);
		expect(runtime.getSnapshot().attempts[attemptId]!.runningModel).toBeUndefined();
		// A different runtime must pick up the registration even after execution authority expires.
		expect(observer.recordAttemptUsage(lease, report)).toEqual(report);
		expect(() => observer.suspendBoundAttempt({ ...lease, reasonCode: "paused" })).toThrow(
			"not a live agent-bound attempt",
		);
		expect(store.lastCommittedOrdinal()).toBe(ordinal + 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rejects misnumbered events on reads and compaction even when the append index is warm", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ordinal-"));
	try {
		const store = new OrchestrationEventStore({
			orchestrationHome: ownerOrchestrationHome(dir),
			sessionId: "parent",
		});
		const runtime = new DurableTaskRuntime({ store });
		runtime.createObjective({ title: "Work", description: "Preserve order" });
		const state = runtime.getSnapshot();
		const [first] = store.readAll();
		const name = readdirSync(store.eventsDir).find((entry) => entry.endsWith(".json"))!;
		writeFileSync(join(store.eventsDir, name), JSON.stringify({ ...first, ordinal: 2 }));
		expect(() => store.readAll()).toThrow("ordinal does not match file name");
		expect(() => store.readAfter(0)).toThrow("ordinal does not match file name");
		expect(() => store.compactIfNeeded(state.lastOrdinal, carriedPlansFold(state), undefined, true)).toThrow(
			"ordinal does not match file name",
		);
		expect(store.readProjectionSnapshot()).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("retains a long dispatch across journal replay, compaction and restart without needing a worker file grant", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-worker-brief-"));
	try {
		const open = () =>
			new OrchestrationEventStore({ orchestrationHome: ownerOrchestrationHome(dir), sessionId: "parent" });
		const store = open();
		const runtime = new DurableTaskRuntime({ store });
		const { objectiveId } = runtime.createObjective({ title: "Work", description: "Prepare one worker" });
		const taskId = "long-task";
		const instructions = `${"\0📌".repeat(8_200)} exact trailing requirement. `;
		const { attempt } = runtime.prepareTaskAttempt(
			{ taskId, objectiveId, title: "Work", description: "Retain instructions", role: "implementer" },
			{ taskId, profileId: "reader", instructions, resourcePointerIds: [] },
		);
		const read = () =>
			new DurableTaskRuntime({ store: open() }).getSnapshot().attempts[attempt.attemptId]?.dispatch.instructions;
		expect(read()).toBe(instructions);
		expect(store.readAll()).toEqual(store.readAfter(0));
		const queued = store.readAfter(0).find((event) => event.type === "task.attempt_prepared");
		expect(queued?.payload.dispatch).toMatchObject({ instructions: { v: 1, encoding: "utf16le-base64" } });
		const state = runtime.getSnapshot();
		store.compactIfNeeded(state.lastOrdinal, carriedPlansFold(state), undefined, true);
		expect(store.readProjectionSnapshot()?.projection.attempts).toMatchObject({
			[attempt.attemptId]: { dispatch: { instructions: { v: 1, encoding: "utf16le-base64" } } },
		});
		expect(read()).toBe(instructions);
		const snapshot = store.readProjectionSnapshot()!;
		expect(store.readAll()).toEqual(store.readAfter(snapshot.throughOrdinal));
		expect(() => store.readAfter(0)).toThrow(/snapshot/i);
		for (const [field, id, childList, error] of [
			["objectives", objectiveId, "taskIds", "unknown or cross-objective task"],
			["tasks", taskId, "attemptIds", "unknown or cross-task attempt"],
			["attempts", attempt.attemptId, "checkpointIds", "contains live execution state"],
		] as const) {
			const broken = structuredClone(snapshot.projection);
			const rows = broken[field] as Record<string, Record<string, string[]>>;
			rows[id]![childList]!.push("missing-child");
			expect(() => projectionFromSnapshot(broken, snapshot.throughOrdinal)).toThrow(error);
		}
		const corrupted = structuredClone(snapshot.projection);
		const attempts = corrupted.attempts as Record<string, { dispatch: { instructions: { sha256: string } } }>;
		attempts[attempt.attemptId]!.dispatch.instructions.sha256 = "0".repeat(64);
		expect(() => projectionFromSnapshot(corrupted, snapshot.throughOrdinal)).toThrow(
			"Worker brief attachment failed integrity validation",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("delivers every code unit of an escaped long root reply through bounded pages before acknowledging", () => {
	const content = '\u0000📌\\"'.repeat(10_000);
	const reply = {
		messageId: "reply-4",
		sourceAgentId: "worker-2",
		requestMessageId: "request-4",
		content,
		createdAt: "2026-11-19T00:00:00Z",
		ackToken: "final-page-token",
	};
	let cursor = 0;
	let received = "";
	while (cursor < content.length) {
		const json = inboxReplyPageJson([reply], cursor, 16 * 1024, (replies, omittedCount) => ({
			replies,
			omittedCount,
		}));
		expect(Buffer.byteLength(json)).toBeLessThanOrEqual(16 * 1024);
		const page = JSON.parse(json).replies[0];
		received += page.content;
		if (!page.next) {
			expect(page.ackToken).toBe(reply.ackToken);
			break;
		}
		expect(page.ackToken).toBeUndefined();
		expect(page.next).toMatchObject({ action: "inbox", messageId: reply.messageId });
		expect(page.next.cursor).toBeGreaterThan(cursor);
		cursor = page.next.cursor;
	}
	expect(received).toBe(content);
});

it("retains the full last task of a pruned specialist in its own agent record", () => {
	const instructions = "original task ".repeat(1_800);
	const dispatch = { taskId: "task-1", profileId: "reader", resourcePointerIds: [], instructions };
	const agent = { prunedTurns: { count: 1, last: { taskId: dispatch.taskId, attemptId: "attempt-1", dispatch } } };
	const stored = projectionRecordForStorage("agents", agent);
	const restored = JSON.parse(JSON.stringify(stored)).prunedTurns.last.dispatch;
	expect(restored.instructions).toMatchObject({ v: 1, encoding: "utf16le-base64" });
	expect(dispatchFromValue(restored, "last dispatch").instructions).toBe(instructions);
	expect(agent.prunedTurns.last.dispatch.instructions).toBe(instructions);
});

it("keeps legacy linked-job admission byte bounded and rejects local attachments as network instructions", () => {
	const parse = (instructions: unknown) =>
		parseJobFrame({
			t: "job.offer",
			offer: {
				v: 1,
				jobId: "offer-1",
				kind: "task",
				label: "Read",
				instructions,
				envelope: { writes: false },
				deadlineMs: MIN_JOB_DEADLINE_MS,
				hops: ["parent"],
			},
		});
	expect(parse("a".repeat(MAX_JOB_INSTRUCTIONS_BYTES))).toBeDefined();
	expect(parse("é".repeat(MAX_JOB_INSTRUCTIONS_BYTES / 2 + 1))).toBeUndefined();
	const dispatch = { taskId: "task-1", profileId: "reader", resourcePointerIds: [], instructions: "z".repeat(24_377) };
	expect(parse(dispatchForStorage(dispatch).instructions)).toBeUndefined();
});

it("keeps parentCwd readable alongside cross-repo workspacePath and exposes readPaths on delegate", async () => {
	const parentCwd = resolve(tmpdir(), "pi-adaptative-fixture");
	const siblingCwd = resolve(tmpdir(), "BinaryAnalysis-fixture");
	const baseProfile: OrchestrationProfile = {
		schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
		profileId: "cross-repo",
		description: "Cross repo worker",
		role: "implementer",
		modelPolicy: { mode: "fixed", candidates: [{ provider: "openai", modelId: "gpt-4o", thinkingLevel: "off" }] },
		capabilityCeiling: ["filesystem.read", "filesystem.write", "process.exec"],
		toolNames: ["read", "write", "edit", "bash"],
		workspacePath: siblingCwd,
		resourceProfileNames: [],
		dispatchProfileIds: [],
		budget: {},
		maxConcurrent: 1,
		leaseTtlMs: 60_000,
		requireIndependentVerification: false,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
	const settings = resolveWorkerDelegationSettings({});
	const crossRepoPlan = buildWorkerExecutionPlan({
		profile: baseProfile,
		settings,
		cwd: parentCwd,
		deniedPaths: [],
		memoryEnabled: false,
		parentCeiling: "unbounded",
	});
	expect(crossRepoPlan.readPaths).toEqual([siblingCwd, parentCwd]);
	expect(crossRepoPlan.readConfined).toBe(false);

	const explicitPlan = buildWorkerExecutionPlan({
		profile: { ...baseProfile, readPaths: [siblingCwd] },
		settings,
		cwd: parentCwd,
		deniedPaths: [],
		memoryEnabled: false,
		parentCeiling: "unbounded",
	});
	expect(explicitPlan.readPaths).toEqual([siblingCwd]);
	expect(explicitPlan.readConfined).toBe(true);

	const startWorkerDelegation = vi.fn<DelegateToolDependencies["startWorkerDelegation"]>().mockResolvedValue({
		started: false,
		skipReason: "worker_dispatch_queue_full",
	});
	const tool = wrapToolDefinition(
		createDelegateToolDefinition({
			caller: { kind: "session_root" },
			getDispatchCwd: () => parentCwd,
			startWorkerDelegation,
		}),
	);
	const args = {
		action: "start" as const,
		path: "../BinaryAnalysis-fixture",
		readPaths: [".", "../BinaryAnalysis-fixture"],
		instructions: "Inspect both repositories.",
	};
	expect(validateToolArguments(tool, { type: "toolCall", id: "rp", name: "delegate", arguments: args })).toBe(args);
	expect((await tool.execute("rp", args)).details).toMatchObject({ skipReason: "worker_dispatch_queue_full" });
	expect(startWorkerDelegation).toHaveBeenCalledWith(
		expect.objectContaining({
			authority: expect.objectContaining({
				path: "../BinaryAnalysis-fixture",
				readPaths: [parentCwd, siblingCwd],
			}),
		}),
		undefined,
	);
});

it("accepts delegate transcript envelopes up to 48 KiB messages / 64 KiB control response", async () => {
	const readWorkerAgentTranscript = vi.fn(() => ({
		agentId: "worker-1",
		cursor: 0,
		cursorTag: "start",
		resumeCursor: 70,
		resumeTag: "end",
		messages: Array.from({ length: 64 }, (_, index) => ({
			role: "user" as const,
			content: `msg-${index}:${"x".repeat(600)}`,
			timestamp: index + 1,
		})),
		omittedMessages: 0,
		serializedBytes: 40_000,
	}));
	const tool = wrapToolDefinition(
		createDelegateToolDefinition({
			caller: { kind: "session_root" },
			startWorkerDelegation: vi.fn<DelegateToolDependencies["startWorkerDelegation"]>(),
			workerAgentControl: { readWorkerAgentTranscript } as unknown as WorkerAgentControlPort,
		}),
	);
	const match = searchCodeModeCatalog([tool], { query: "delegate" }).matches[0]!;
	expect(match.signature).toContain('{ action: "transcript"; agentId: string }');
	expect(match.signature).not.toContain('{ action: "transcript" }');
	const result = await tool.execute("tr", { action: "transcript", agentId: "worker-1", cursor: 0, maxMessages: 64 });
	expect(result.isError).toBeUndefined();
	const text = result.content[0];
	expect(text?.type === "text" && JSON.parse(text.text)).toMatchObject({
		cursor: 0,
		resumeCursor: 70,
		resumeTag: "end",
	});
	expect(readWorkerAgentTranscript).toHaveBeenCalledWith(
		"worker-1",
		expect.objectContaining({ cursor: 0, maxMessages: 64, maxBytes: 48 * 1024 }),
	);
});
