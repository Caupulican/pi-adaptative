import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createEmptyUsage, getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { LaneToolUsage } from "../src/core/autonomy/lane-tool-usage.ts";
import { workerExecutionEvidence } from "../src/core/delegation/worker-attempt-tools.ts";
import { type WorkerConversation, WorkerConversationStore } from "../src/core/delegation/worker-conversation-store.ts";
import { WorkerMutationEvidence } from "../src/core/delegation/worker-mutation-evidence.ts";
import {
	commandReceiptFor,
	type WorkerReceiptReader,
	workerReceiptReader,
} from "../src/core/delegation/worker-receipts.ts";
import { WorkerRecoveryCoordinator } from "../src/core/delegation/worker-recovery-coordinator.ts";
import {
	reportOffersInitiativePass,
	resolvedCheckReceipt,
	type SubmittedWorkerReport,
	type WorkerReportCapture,
} from "../src/core/delegation/worker-report.ts";
import {
	buildInitiativePassRequest,
	createWorkerReportFollowUp,
	isAuthenticParentFollowUp,
	MAX_INITIATIVE_PASS_TOOL_CALLS,
	type WorkerReportFollowUp,
	type WorkerReportFollowUpOptions,
} from "../src/core/delegation/worker-report-follow-up.ts";
import { workerRecoveryToolResults } from "../src/core/delegation/worker-transcript-projection.ts";
import type { InitiativeDecision, InitiativeOpportunity } from "../src/core/models/initiative.ts";
import { editAnchors } from "../src/core/models/initiative-proof.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import type { WorkerCommandReceipt, WorkerHostVerdict } from "../src/kernel/autonomy-contracts.ts";
import { AgentToolPolicyDeniedError } from "../src/kernel/index.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";
import { stampToolInvocation } from "../src/kernel/tool-invocation-receipt.ts";
import type { AgentMessage, AgentRequestId } from "../src/kernel/types.ts";
import { stampWorkerControl } from "../src/kernel/worker-control-stamp.ts";

const CWD = "/repo";
const CHANGED_FILE = "src/limit.ts";
const REGRESSION = "Callers may assume the old limit.";

function decision(level: 0 | 1 | 2 | 3): InitiativeDecision {
	const action = (["observe", "investigate", "prepare", "own"] as const)[level];
	return {
		level,
		action,
		reason: level === 0 ? "cold" : "evidence",
		taskClass: "implementer_write_1",
		verified: level === 0 ? 0 : 2,
		voluntary: 0,
		failures: 0,
		weight: level,
	};
}

function acceptedVerdict(): WorkerHostVerdict {
	return {
		verdict: "accepted",
		coveredRequirementIds: [],
		missing: [],
		reasonCodes: ["report_matches_receipts"],
		judgedBy: "code",
		at: "2026-01-01T00:00:00.000Z",
	};
}

function report(
	overrides: { status?: "completed" | "blocked"; report?: Partial<SubmittedWorkerReport["report"]> } = {},
): SubmittedWorkerReport {
	const baseReport: SubmittedWorkerReport["report"] = {
		requirements: [],
		checks: [],
		changes: [{ file: CHANGED_FILE, what: "Raised the limit." }],
		assumptions: [],
		regressions: [REGRESSION],
		remaining: [],
		...overrides.report,
	};
	return {
		status: overrides.status ?? "completed",
		summary: baseReport.changes.length
			? "Raised the limit and verified the caller."
			: "Inspected the caller without editing.",
		blockers: [],
		inconclusive: [],
		findings: [],
		reasonCodes: [],
		report: baseReport,
	};
}

const state = { providerTurns: 1, providerTurnLimit: 0, lastReplyEmpty: false };

function setup(
	overrides: Partial<Omit<WorkerReportFollowUpOptions, "capture">> & {
		initiativeDecision?: InitiativeDecision | (() => InitiativeDecision);
	} = {},
): {
	capture: WorkerReportCapture;
	controller: WorkerReportFollowUp;
	calls: () => number;
} {
	const capture: WorkerReportCapture = {};
	let calls = 0;
	const { initiativeDecision, ...rest } = overrides;
	const initiative = vi.fn((opportunity: InitiativeOpportunity) => {
		calls++;
		if (opportunity !== "optional") throw new Error("optional initiative opportunity expected");
		return typeof initiativeDecision === "function" ? initiativeDecision() : (initiativeDecision ?? decision(3));
	});
	const controller = createWorkerReportFollowUp({
		attemptId: "attempt-1",
		cwd: CWD,
		requirementIds: [],
		writeEnabled: true,
		verifier: false,
		role: "implementer",
		capabilities: { rootAnswer: false, progress: false },
		capture,
		receipts: () => [],
		changedFiles: () => [CHANGED_FILE],
		initiative,
		...rest,
	});
	return { capture, controller, calls: () => calls };
}

function messageContent(messages: AgentMessage[]): string {
	const first = messages[0];
	return first?.role === "user" && typeof first.content === "string" ? first.content : "";
}

function controlledMessage(record: Parameters<typeof stampWorkerControl>[1]): AgentMessage {
	const message = { role: "user", content: "parent message", timestamp: 1 } as AgentMessage;
	stampWorkerControl(message, record);
	return message;
}

it("offers an initiative pass only for an accepted, complete, changed, regression-named report of a non-verifier/non-routine/non-leader worker", () => {
	const base = {
		submitted: report(),
		verdict: acceptedVerdict(),
		context: { requirementIds: [], writeCapable: true, verifier: false },
		capabilities: { rootAnswer: false, progress: false },
		changedFiles: [CHANGED_FILE],
		role: "implementer",
	};
	expect(reportOffersInitiativePass(base)).toBe(true);
	expect(reportOffersInitiativePass({ ...base, verdict: { ...acceptedVerdict(), verdict: "needs_more" } })).toBe(
		false,
	);
	expect(reportOffersInitiativePass({ ...base, submitted: report({ status: "blocked" }) })).toBe(false);
	expect(reportOffersInitiativePass({ ...base, submitted: report({ report: { remaining: ["one fix left"] } }) })).toBe(
		false,
	);
	expect(reportOffersInitiativePass({ ...base, submitted: report({ report: { regressions: [] } }) })).toBe(false);
	expect(reportOffersInitiativePass({ ...base, changedFiles: [] })).toBe(false);
	expect(
		reportOffersInitiativePass({ ...base, context: { requirementIds: [], writeCapable: true, verifier: true } }),
	).toBe(false);
	expect(reportOffersInitiativePass({ ...base, role: "verifier" })).toBe(false);
	expect(reportOffersInitiativePass({ ...base, capabilities: { rootAnswer: false, progress: true } })).toBe(false);
	expect(
		reportOffersInitiativePass({
			...base,
			capabilities: { rootAnswer: false, progress: false, leaderActions: true },
		}),
	).toBe(false);
});

it("builds the fixed initiative brief per level without copying worker prose", () => {
	expect(buildInitiativePassRequest(decision(0))).toBeUndefined();
	const l1 = buildInitiativePassRequest(decision(1)) ?? "";
	const l2 = buildInitiativePassRequest(decision(2)) ?? "";
	const l3 = buildInitiativePassRequest(decision(3)) ?? "";
	expect(l1).toContain("Inspect locally without changing anything");
	expect(l2).toContain("draft a minimal reversible diff in your reply only");
	expect(l3).toContain("fix only the affected lines in files you already changed");
	for (const text of [l1, l2, l3]) {
		expect(text).toContain("INITIATIVE PASS");
		expect(text).toContain("Submit an updated report with submit_report");
		expect(text).not.toContain(REGRESSION);
	}
	expect(l3).toContain("direct local read tools, edit on files this attempt already changed");
	expect(l1).not.toContain("edit on files this attempt already changed");
});

it("uses one additional pass for an eligible accepted report, then refuses a second pass on resubmission", () => {
	const { capture, controller, calls } = setup({ initiativeDecision: decision(3) });
	capture.submitted = report();
	const messages = controller.followUp(state);
	expect(calls()).toBe(1);
	expect(messages).toHaveLength(1);
	const text = messageContent(messages);
	expect(text).toContain("INITIATIVE PASS");
	expect(text).toContain("fix only the affected lines");
	expect(text).not.toContain(REGRESSION);
	expect(capture.submitted).toBeUndefined();

	// The worker answered with an updated accepted report; no second pass is offered.
	capture.submitted = report();
	expect(controller.followUp(state)).toEqual([]);
	expect(calls()).toBe(1);
	expect(controller.settle().submittedReport).toBeDefined();
});

it("starts no pass at L0 and does not restrict tools", () => {
	const { capture, controller, calls } = setup({ initiativeDecision: decision(0) });
	capture.submitted = report();
	expect(controller.followUp(state)).toEqual([]);
	expect(calls()).toBe(1);
	expect(controller.restrictToolCall("bash", { command: "npm test" })).toBeUndefined();
	expect(controller.settle().submittedReport).toBeDefined();
});

it("withholds the optional pass when the worker, report, role, budget, cancellation or recovery does not qualify", () => {
	const cases: Array<
		Partial<Omit<WorkerReportFollowUpOptions, "capture">> & {
			submitted?: SubmittedWorkerReport;
		}
	> = [
		{ changedFiles: () => [], submitted: report({ report: { changes: [] } }) },
		{ submitted: report({ report: { regressions: [] } }) },
		{ submitted: report({ report: { remaining: ["unfinished"] } }) },
		{ verifier: true, submitted: { ...report(), verdict: "accepted", reasonCodes: ["checked"] } },
		{ role: "verifier" },
		{ capabilities: { rootAnswer: false, progress: true } },
		{ capabilities: { rootAnswer: false, progress: false, leaderActions: true } },
		{ initiativeBudgetAvailable: () => false },
		{ aborted: () => true },
		{ recovered: true },
	];
	for (const testCase of cases) {
		const { submitted, ...rest } = testCase;
		const { capture, controller, calls } = setup(rest);
		capture.submitted = submitted ?? report();
		expect(controller.followUp(state)).toEqual([]);
		expect(calls()).toBe(0);
		expect(controller.restrictToolCall("bash", {})).toBeUndefined();
	}
});

it("requests a correction for an unrecorded change and accepts the corrected report without an initiative pass", () => {
	const { capture, controller, calls } = setup({ changedFiles: () => [] });
	capture.submitted = report();
	expect(messageContent(controller.followUp(state))).toContain("host recorded no change");
	expect(capture.submitted).toBeUndefined();
	capture.submitted = report({ report: { changes: [] } });
	expect(controller.followUp(state)).toEqual([]);
	expect(controller.settle().hostVerdict?.verdict).toBe("accepted");
	expect(calls()).toBe(0);
});

it("keeps mandatory needs-more rounds ahead of the optional pass", () => {
	const { capture, controller, calls } = setup({ requirementIds: ["req-1"] });
	capture.submitted = report();
	const review = controller.followUp(state);
	expect(calls()).toBe(0);
	expect(messageContent(review)).toContain("REPORT REVIEW");
	expect(capture.submitted).toBeUndefined();
	expect(controller.restrictToolCall("edit", { path: CHANGED_FILE })).toBeUndefined();

	// The one allowed review round is spent; a second needs_more report gets neither pass nor another review.
	capture.submitted = report();
	expect(controller.followUp(state)).toEqual([]);
	expect(calls()).toBe(0);
});

function openPass(
	level: 1 | 2 | 3,
	overrides: Partial<Omit<WorkerReportFollowUpOptions, "capture">> = {},
): WorkerReportFollowUp {
	const { capture, controller } = setup({ initiativeDecision: decision(level), ...overrides });
	capture.submitted = report();
	expect(controller.followUp(state)).toHaveLength(1);
	return controller;
}

it("restricts L1 and L2 to local reads and submit_report, blocking edits, shell, network, host and carriers", () => {
	const readTools = ["read", "grep", "find", "ls", "repo_read"];
	const blockedTools = [
		"edit",
		"write",
		"bash",
		"python",
		"run_process",
		"web_search",
		"webfetch",
		"execute",
		"search",
		"lookup",
		"task_events",
		"task_watch",
		"delegate",
		"memory_read",
	];
	for (const level of [1, 2] as const) {
		for (const tool of [...readTools, "submit_report"])
			expect(openPass(level).restrictToolCall(tool, { path: CHANGED_FILE })).toBeUndefined();
		for (const tool of blockedTools) {
			const restricted = openPass(level).restrictToolCall(tool, { path: CHANGED_FILE });
			expect(restricted?.block).toBe(true);
			expect(restricted?.failureCode).toBe("worker_initiative_restricted");
		}
	}
});

it("allows L3 to replace only text introduced by an earlier successful edit in a previously changed file", () => {
	for (const tool of ["read", "grep", "find", "ls", "repo_read", "submit_report"])
		expect(openPass(3).restrictToolCall(tool, { path: CHANGED_FILE })).toBeUndefined();
	for (const file of [CHANGED_FILE, "/repo/src/limit.ts", "./src/limit.ts"]) {
		const anchors = editAnchors(
			{ path: file, edits: [{ oldText: "before", newText: "introduced line" }] },
			"newText",
		);
		const controller = openPass(3, { editAnchors: () => anchors });
		expect(
			controller.restrictToolCall("edit", {
				path: file,
				edits: [{ oldText: "introduced line", newText: "fixed line" }],
			}),
		).toBeUndefined();
	}
	const sameFileAnchors = editAnchors(
		{ path: CHANGED_FILE, edits: [{ oldText: "before", newText: "introduced line" }] },
		"newText",
	);
	const sameFile = openPass(3, { editAnchors: () => sameFileAnchors });
	for (const args of [
		{ path: CHANGED_FILE, edits: [{ oldText: "unrelated line", newText: "fixed" }] },
		{ path: CHANGED_FILE },
		{ path: CHANGED_FILE, payloadRef: "whole-file-payload" },
	]) {
		const restricted = sameFile.restrictToolCall("edit", args);
		expect(restricted?.block).toBe(true);
		expect(restricted?.failureCode).toBe("worker_initiative_restricted");
	}
	const otherFileAnchors = editAnchors(
		{ path: "src/other.ts", edits: [{ oldText: "before", newText: "introduced line" }] },
		"newText",
	);
	const otherFile = openPass(3, { editAnchors: () => otherFileAnchors });
	expect(
		otherFile.restrictToolCall("edit", {
			path: "src/other.ts",
			edits: [{ oldText: "introduced line", newText: "fixed line" }],
		})?.block,
	).toBe(true);
	for (const tool of ["write", "bash", "execute", "lookup", "task_watch"]) {
		const restricted = openPass(3).restrictToolCall(tool, { path: CHANGED_FILE });
		expect(restricted?.block).toBe(true);
		expect(restricted?.failureCode).toBe("worker_initiative_restricted");
	}
});

it("never broadens an optional pass when a replacement report needs more evidence", () => {
	const { capture, controller } = setup({ initiativeDecision: decision(1) });
	capture.submitted = report();
	expect(messageContent(controller.followUp(state))).toContain("INITIATIVE PASS");
	capture.submitted = report({ report: { changes: [] } });
	expect(messageContent(controller.followUp(state))).toContain("REPORT REVIEW");
	expect(controller.restrictToolCall("bash", {})?.block).toBe(true);
});

it("hard-caps non-submit calls per initiative pass while still allowing submit_report", () => {
	const { capture, controller } = setup({ initiativeDecision: decision(1) });
	capture.submitted = report();
	controller.followUp(state);
	for (let index = 0; index < MAX_INITIATIVE_PASS_TOOL_CALLS; index++)
		expect(controller.restrictToolCall("read", { path: CHANGED_FILE })).toBeUndefined();
	const blocked = controller.restrictToolCall("read", { path: CHANGED_FILE });
	expect(blocked?.block).toBe(true);
	expect(blocked?.failureCode).toBe("worker_initiative_call_limit");
	expect(controller.restrictToolCall("submit_report", {})).toBeUndefined();
});

it("clears initiative restrictions when an authentic parent follow-up supersedes the pass", () => {
	const parent = controlledMessage({ v: 1, k: "follow_up", id: "parent-1" });
	const parentSteer = controlledMessage({ v: 1, k: "steer", id: "parent-2" });
	const external = controlledMessage({ v: 1, k: "follow_up", id: "peer-1", externalEvidence: true });
	const task = controlledMessage({ v: 1, k: "task", id: "task-1" });
	expect(isAuthenticParentFollowUp(parent)).toBe(true);
	expect(isAuthenticParentFollowUp(parentSteer)).toBe(true);
	expect(isAuthenticParentFollowUp(parent, "parent-1")).toBe(false);
	expect(isAuthenticParentFollowUp(external)).toBe(false);
	expect(isAuthenticParentFollowUp(task)).toBe(false);

	const { capture, controller } = setup({ initiativeDecision: decision(1) });
	capture.submitted = report();
	controller.followUp(state);
	expect(controller.restrictToolCall("bash", {})?.block).toBe(true);
	controller.clearInitiativeRestrictions();
	expect(controller.restrictToolCall("bash", {})).toBeUndefined();
});

it("keeps the fallback report honest when a mutation follows the accepted report", () => {
	const { capture, controller } = setup({ initiativeDecision: decision(3) });
	const original = report();
	capture.submitted = original;
	expect(controller.followUp(state)).toHaveLength(1);
	// No mutation: the unchanged fallback remains the accepted report.
	expect(controller.settle().submittedReport).toBe(original);

	// A mutation makes the prior report stale; it is withheld until an updated report arrives.
	controller.noteMutation();
	expect(controller.settle().submittedReport).toBeUndefined();
	controller.beginRequest();
	expect(controller.settle().submittedReport).toBeUndefined();
	const updated = report();
	capture.submitted = updated;
	expect(controller.followUp(state)).toEqual([]);
	expect(controller.settle().submittedReport).toBe(updated);
});

it("withholds a captured report when a mutation follows before follow-up, then accepts the updated report", () => {
	const { capture, controller, calls } = setup({ initiativeDecision: decision(0) });
	const original = report();
	capture.submitted = original;
	controller.noteMutation();
	expect(controller.settle().submittedReport).toBeUndefined();
	const review = controller.followUp(state);
	expect(calls()).toBe(0);
	expect(messageContent(review)).toContain("REPORT REVIEW");
	expect(messageContent(review)).toContain("a file operation may have changed the result");
	expect(capture.submitted).toBeUndefined();
	expect(controller.settle().submittedReport).toBeUndefined();

	controller.beginRequest();
	expect(controller.settle().submittedReport).toBeUndefined();
	const updated = report();
	capture.submitted = updated;
	expect(controller.followUp(state)).toEqual([]);
	expect(controller.settle().submittedReport).toBe(updated);
});

it("bounds stale-report updates without consuming the mandatory needs-more round", () => {
	const { capture, controller } = setup({ initiativeDecision: decision(0), requirementIds: ["req-1"] });
	capture.submitted = report();
	controller.noteMutation();
	expect(messageContent(controller.followUp(state))).toContain("a file operation may have changed the result");

	const second = report();
	capture.submitted = second;
	controller.noteMutation();
	expect(controller.followUp(state)).toEqual([]);
	expect(controller.settle().submittedReport).toBeUndefined();

	controller.beginRequest();
	const fresh = report();
	capture.submitted = fresh;
	const review = controller.followUp(state);
	expect(messageContent(review)).toContain("requirement req-1 has no entry");
	expect(capture.submitted).toBeUndefined();
});

it("preserves a current recovered report as the non-optional recovery contrast", () => {
	const { controller } = setup({ initiativeDecision: decision(0) });
	const recovered = report();
	controller.recover(recovered);
	const settled = controller.settle();
	expect(settled.submittedReport).toBe(recovered);
	expect(settled.hostVerdict?.verdict).toBe("accepted");
});

it("guards nested carrier calls through the worker execution observer", () => {
	const evidence = workerExecutionEvidence({
		admittedCalls: new Set(["carrier-1"]),
		mutations: { start() {}, end: () => undefined },
		successfulMutations: new Map(),
		commandReceipts: [],
		reportHandshake: true,
		reportCapture: {},
		requestId: () => "request-1",
		restrictNestedTool: (toolName: string) =>
			toolName === "bash"
				? { block: true, reason: "blocked during initiative", correction: "read locally" }
				: undefined,
	} as unknown as Parameters<typeof workerExecutionEvidence>[0]);
	expect(() => evidence.start("child-1", "bash", { command: "npm test" }, "carrier-1")).toThrow(
		AgentToolPolicyDeniedError,
	);
	expect(() => evidence.start("child-2", "read", { path: CHANGED_FILE }, "carrier-1")).not.toThrow();
});

const recoveryUsage = createEmptyUsage();
const submitArgs = {
	status: "completed",
	summary: "Raised the limit.",
	checks: [],
	changes: [{ file: CHANGED_FILE, what: "Raised the limit." }],
	regressions: [REGRESSION],
};

type RecoveryTool = {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	operationStatus?: "success" | "error";
	details?: Record<string, unknown>;
};

function recoveryAssistant(
	entryId: string,
	tools: RecoveryTool[] = [],
	text?: string,
): { entryId: string; message: AssistantMessage } {
	return {
		entryId,
		message: {
			role: "assistant",
			content: [
				...tools.map((tool) => ({
					type: "toolCall" as const,
					id: tool.id,
					name: tool.name,
					arguments: tool.arguments,
				})),
				...(text !== undefined ? [{ type: "text" as const, text }] : []),
			],
			api: "openai-completions",
			provider: "fixture",
			model: "fixture",
			timestamp: 1,
			usage: recoveryUsage,
			stopReason: tools.length > 0 ? "toolUse" : "stop",
		},
	};
}

function recoveryTranscript(...rounds: RecoveryTool[][]) {
	return recoverRounds(rounds);
}

function recoverRounds(rounds: RecoveryTool[][], overlap?: "snapshot" | "assistant", read?: WorkerReceiptReader) {
	const attemptId = "attempt-recover";
	const entries: { entryId: string; message: unknown }[] = [];
	const branch: SessionEntry[] = [];
	const append = (id: string, fields: Record<string, unknown>) => {
		branch.push({
			...fields,
			id,
			parentId: branch.at(-1)?.id ?? null,
			timestamp: "2026-01-01T00:00:00Z",
		} as SessionEntry);
	};
	for (const [index, tools] of rounds.entries()) {
		const assistantMessageEntryId = `assistant-${index}`;
		const requestId = `request-${index}`;
		append(`snapshot-${index}`, { type: "request_snapshot", requestId });
		const assistant = recoveryAssistant(assistantMessageEntryId, tools);
		entries.push(assistant);
		append(assistantMessageEntryId, { type: "message", message: assistant.message });
		for (const tool of tools) {
			const entryId = `result-${tool.id}`;
			const details = stampToolInvocation(tool.details ?? {}, {
				version: 1,
				requestId,
				execution: "completed",
				operationStatus: tool.operationStatus ?? "success",
				postprocessingFailures: [],
			});
			entries.push({
				entryId,
				message: {
					role: "toolResult",
					toolCallId: tool.id,
					toolName: tool.name,
					content: [{ type: "text", text: "ok" }],
					isError: tool.operationStatus === "error",
					timestamp: 2,
					details,
				},
			});
			append(entryId, { type: "message", message: entries.at(-1)!.message });
		}
	}
	const bindings = workerRecoveryToolResults(branch)!;
	// Simulate a correctly bound concurrent response even if the strict ledger would refuse its interleaved results.
	if (overlap) {
		const first = bindings[0]!;
		bindings[1] = { ...bindings[1]!, requestPosition: first.position };
		first.position += overlap === "assistant" ? 2 : 1;
		if (overlap === "assistant") [entries[1], entries[2]] = [entries[2]!, entries[1]!];
	}
	entries.push(recoveryAssistant("assistant-final", [], "Done."));
	const conversation = {
		getAttemptTranscript: () => ({ attemptId, messages: entries, toolResults: bindings }),
		commandHistory: (_id: string, replay: ReadonlyMap<string, WorkerCommandReceipt>) => ({
			read: read ?? workerReceiptReader((each) => replay.forEach(each)),
		}),
	};
	return recoverAttempt(conversation as unknown as WorkerConversation, attemptId);
}

function recoverAttempt(conversation: WorkerConversation, attemptId: string) {
	const attempt = { taskId: "task-1", dispatch: {} };
	const coordinator = {
		options: {
			lifecycle: {
				getTaskRuntimeSnapshot: () => ({ attempts: { [attemptId]: attempt } }),
			},
		},
	} as unknown as WorkerRecoveryCoordinator;
	return WorkerRecoveryCoordinator.prototype.recoveredTerminalCompletion.call(coordinator, conversation, attemptId);
}

it("replays interleaved direct results and host command receipts in durable order after a cold open", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-worker-mixed-receipts-"));
	try {
		const options = {
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "owner-session",
			logicalAgentId: "mixed-receipts",
			cwd: agentDir,
			resourceProfileNames: [],
			contextPointers: [],
		};
		const conversation = new WorkerConversationStore().create(options);
		const attemptId = "mixed";
		conversation.beginAttemptUsage(attemptId);
		const history = conversation.commandHistory(attemptId);
		const snapshot = (id: string) =>
			conversation.appendRequestSnapshot({
				model: getModel("openai", "gpt-4o")!,
				requestId: id as AgentRequestId,
				attempt: 0,
				reasoning: undefined,
				sourceContext: { systemPrompt: "", messages: [], tools: [] },
				context: { messages: [] },
				nonCompactableContext: { messages: [] },
			});
		const observe = (id: string, command: string, exitCode: number) =>
			history.push(
				commandReceiptFor({
					requestId: id,
					toolCallId: id,
					toolName: "bash",
					args: { command },
					isError: exitCode !== 0,
					result: { details: { exitCode } },
				})!,
			);
		const direct = (
			id: string,
			name: string,
			args: Record<string, unknown>,
			exitCode = 0,
			beforeResult?: () => void,
		) => {
			snapshot(id);
			conversation.appendMessage(recoveryAssistant(id, [{ id, name, arguments: args }]).message);
			beforeResult?.();
			conversation.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: name,
				content: [],
				timestamp: 2,
				isError: exitCode !== 0,
				details: stampToolInvocation(
					{ exitCode },
					{
						version: 1,
						requestId: id,
						execution: "completed",
						operationStatus: exitCode === 0 ? "success" : "error",
						postprocessingFailures: [],
					},
				),
			});
		};
		direct("old", "bash", { command: "pwd" });
		observe("later", "pwd", 1);
		observe("early", "ls", 0);
		for (let i = 0; i < 64; i++) observe(`nested-${i}`, `echo ${i}`, 0);
		direct("new", "bash", { command: "ls" }, 1);
		direct("both", "bash", { command: "whoami" }, 0, () => observe("both", "whoami", 0));
		direct("recent", "bash", { command: "date" });
		direct("report", "submit_report", {
			...submitArgs,
			checks: [
				{ command: "pwd", result: "passed" },
				{ command: "ls", result: "passed" },
			],
		});
		snapshot("terminal");
		conversation.appendMessage(recoveryAssistant("terminal", [], "Done.").message);
		const reopened = new WorkerConversationStore().open({
			...options,
			resumeContext: conversation.getResumeContext(),
			expectedLogicalAgentId: options.logicalAgentId,
		});
		const recovered = recoverAttempt(reopened, attemptId)!;
		expect(recovered.commandReceipts).toHaveLength(64);
		expect(recovered.commandReceipts[0]).toMatchObject({ command: "pwd", exitCode: 1 });
		expect(recovered.commandReceipts.slice(-4).map(({ command, exitCode }) => [command, exitCode])).toEqual([
			["echo 63", 0],
			["ls", 1],
			["whoami", 0],
			["date", 0],
		]);
		expect(
			recovered.submittedReport!.report.checks.map(
				(check) => resolvedCheckReceipt(check, recovered.commandReceipts)?.outcome,
			),
		).toEqual(["failed", "failed"]);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("withholds a recovered terminal report that cannot cover a concurrent or later operation", () => {
	const submit: RecoveryTool = { id: "call-submit", name: "submit_report", arguments: submitArgs };
	const edit: RecoveryTool = {
		id: "call-edit",
		name: "edit",
		arguments: { path: CHANGED_FILE, edits: [{ oldText: "before", newText: "after" }] },
	};
	const read: RecoveryTool = { id: "call-read", name: "read", arguments: { path: CHANGED_FILE } };
	const codeModeMutationDetails = {
		kind: "codemode_execute",
		settledMutations: 1,
		codeMode: { tools: ["edit"], outcomes: { ok: 1 }, changedPaths: [CHANGED_FILE] },
	};
	const codeModeReadOnlyDetails = { kind: "codemode_execute", readOnlyExecute: true, settledMutations: 0 };
	const executeEdit: RecoveryTool = {
		id: "call-execute",
		name: "execute",
		arguments: { code: "tools.edit({})" },
		details: codeModeMutationDetails,
	};

	const stale = recoveryTranscript([submit, edit]);
	expect(stale).toBeDefined();
	expect(stale?.submittedReport).toBeUndefined();
	expect(stale?.blockers.join(" ")).toContain("invalidated the worker report");
	const staleRead = vi.fn(() => []);
	expect(recoverRounds([[submit, edit]], undefined, staleRead)?.outdatedReport).toBe(true);
	expect(staleRead).toHaveBeenCalledTimes(1);
	expect(staleRead).toHaveBeenCalledWith(undefined);
	expect(
		recoverRounds([[read]], undefined, () => {
			throw new Error("corrupt receipt");
		}),
	).toBeUndefined();

	const codeModeStale = recoveryTranscript([submit, executeEdit]);
	expect(codeModeStale?.submittedReport).toBeUndefined();

	const mutationBeforeReport = recoveryTranscript([edit, submit]);
	expect(mutationBeforeReport?.submittedReport).toBeUndefined();
	expect(recoveryTranscript([edit], [submit])?.submittedReport).toBeDefined();
	for (const overlap of ["snapshot", "assistant"] as const) {
		expect(recoverRounds([[edit], [submit]], overlap)?.outdatedReport).toBe(true);
		expect(recoverRounds([[read], [submit]], overlap)?.submittedReport).toBeDefined();
	}
	for (const codeMode of [
		{ readOnly: false, tools: ["edit"] },
		{ readOnly: true, tools: ["write"] },
		{ readOnly: false, tools: ["read"] },
	]) {
		const mixed = { ...executeEdit, details: { ...codeModeReadOnlyDetails, codeMode } };
		expect(recoveryTranscript([submit, mixed], [read])?.outdatedReport).toBe(true);
		expect(recoveryTranscript([mixed], [submit])?.submittedReport).toBeDefined();
	}
	expect(
		recoveryTranscript([
			submit,
			{
				...executeEdit,
				details: {
					...codeModeReadOnlyDetails,
					codeMode: { readOnly: true, settledMutations: 1 },
				},
			},
		])?.outdatedReport,
	).toBe(true);
	expect(recoveryTranscript([submit], [edit], [read])?.outdatedReport).toBe(true);
	expect(recoveryTranscript([submit], [edit], [{ ...submit, id: "fresh" }])?.submittedReport).toBeDefined();

	const failedEditAfterReport = recoveryTranscript([submit, { ...edit, operationStatus: "error" }]);
	expect(failedEditAfterReport?.outdatedReport).toBe(true);

	const readAfterReport = recoveryTranscript([submit, read]);
	expect(readAfterReport?.submittedReport).toBeDefined();
	expect(readAfterReport?.blockers).toEqual([]);

	expect(recoveryTranscript([submit, { ...executeEdit, operationStatus: "error" }])?.outdatedReport).toBe(true);
	expect(
		recoveryTranscript([submit, { ...executeEdit, details: codeModeReadOnlyDetails }])?.submittedReport,
	).toBeDefined();
	expect(recoveryTranscript([submit], [{ id: "process", name: "run_process", arguments: {} }])?.outdatedReport).toBe(
		true,
	);
});

function physicalCalls() {
	const { controller, capture } = setup({ initiativeDecision: decision(3) });
	const mutations = new WorkerMutationEvidence({
		attemptId: "a",
		cwd: CWD,
		shellReadOnly: false,
		store: {
			getMutationProgress: () => ({ changedFiles: [], uncertain: false, matched: true }),
			recordChangedFile: () => undefined,
			recordNativeWriteProgress: () => undefined,
			recordUncertainMutation: () => undefined,
		},
		onPossibleMutation: controller.noteMutation,
		onPersistenceFailure: (message) => {
			throw new Error(message);
		},
	});
	const evidence = workerExecutionEvidence({
		admittedCalls: new Set(["edit", "process", "carrier"]),
		mutations,
		successfulMutations: new Map(),
		commandReceipts: [],
		reportHandshake: true,
		reportCapture: capture,
		requestId: () => "r",
	});
	const edit = { path: CHANGED_FILE, edits: [{ oldText: "old", newText: "new" }] };
	return { controller, capture, evidence, mutations, edit };
}

it("keeps a submitted report but never its stop signal when a later request reuses a carrier ID", () => {
	const { controller, capture, evidence } = physicalCalls();
	const result = { content: [], details: {} };
	const submit = () => {
		evidence.start("carrier#1", "submit_report", {}, "carrier");
		capture.submitted = report();
		capture.submittedCallId = "carrier#1";
		evidence.end("carrier#1", result);
		expect(capture.endCarrierCallId).toBe("carrier");
	};
	submit();
	const original = capture.submitted;
	expect(() => evidence.start("carrier#2", "read", {}, "carrier")).toThrow(AgentToolPolicyDeniedError);
	controller.beginRequest();
	expect(capture.submittedCallId).toBeUndefined();
	expect(capture.endCarrierCallId).toBeUndefined();
	// If this request fails before producing another assistant, its valid fallback remains available.
	expect(controller.settle().submittedReport).toBe(original);
	controller.beginRequest();
	evidence.start("carrier#1", "read", {}, "carrier");
	evidence.end("carrier#1", result);
	expect(capture.endCarrierCallId).toBeUndefined();
	controller.beginRequest();
	submit();
	expect(controller.settle().submittedReport).toBe(capture.submitted);
});

it("keeps a report stale across a request boundary until the physical operation settles", () => {
	for (const [id, tool] of [
		["edit", "edit"],
		["process", "run_process"],
		["carrier", "execute"],
	] as const) {
		const { controller, capture, evidence, edit } = physicalCalls();
		evidence.start(id, tool, edit);
		controller.beginRequest();
		capture.submitted = report();
		evidence.end(id, { content: [], details: {}, isError: false });
		expect(controller.settle().outdated).toBe(true);
		controller.beginRequest();
		capture.submitted = report();
		evidence.end(id, undefined);
		expect(controller.settle().submittedReport).toBe(capture.submitted);
	}
});

it("refuses an overlapping carrier before it can replace a live edit with the same ID", async () => {
	const usage = new LaneToolUsage();
	const { controller, capture, evidence, edit } = physicalCalls();
	const result = { content: [], details: {} };
	await usage.run(
		"edit",
		async () => {
			evidence.start("edit", "edit", edit);
			controller.beginRequest();
			capture.submitted = report();
			expect(() => usage.assertAvailable("edit")).toThrow("already active");
			await expect(
				usage.run("edit", () => {
					evidence.start("edit", "execute", {});
					evidence.end("edit", result);
					return result;
				}),
			).rejects.toThrow("already active");
			evidence.end("edit", result);
			return result;
		},
		true,
	);
	expect(controller.settle().outdated).toBe(true);
	expect(() => usage.assertAvailable("edit")).not.toThrow();
	usage.close();
});

it("seals a pending edit before settlement and ignores its late completion", () => {
	const { controller, capture, evidence, mutations, edit } = physicalCalls();
	evidence.start("edit", "edit", edit);
	controller.beginRequest();
	capture.submitted = report();
	mutations.seal();
	evidence.end("edit", { content: [], details: {}, isError: false });
	expect(mutations.finding()?.code).toBe("mutation_uncertain");
	expect(mutations.changedFiles.size).toBe(0);
	expect(controller.settle().outdated).toBe(true);
});

it("invalidates sibling reports in either execution order only after admission, even for a failed operation", () => {
	for (const first of [true, false]) {
		const { controller, capture, evidence, edit } = physicalCalls();
		if (first) capture.submitted = report();
		evidence.start("denied", "edit", edit);
		if (first) expect(controller.settle().submittedReport).toBeDefined();
		evidence.start("edit", "edit", edit);
		evidence.end("edit", { content: [], details: {}, isError: true });
		if (!first) capture.submitted = report();
		controller.beginRequest();
		expect(controller.settle().outdated).toBe(true);
		expect(controller.settle().submittedReport).toBeUndefined();
		capture.submitted = report();
		expect(controller.settle().submittedReport).toBe(capture.submitted);
	}
});
