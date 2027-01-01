/** Request ownership, expiry, and settled evidence at the root and worker boundaries. */
import { createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { applyContextGc } from "../src/core/context/context-gc.ts";
import type { WorkerAttemptExecutorOptions } from "../src/core/delegation/worker-attempt-executor.ts";
import { createWorkerAttemptRequestPlanner } from "../src/core/delegation/worker-attempt-request-planner.ts";
import {
	MetacognitiveSteering,
	noteClaimContradiction,
	settledGoalFacts,
} from "../src/core/execution/metacognitive-delivery.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import type { MetacognitiveInterventionRow } from "../src/core/operator-projection/decision-ledger-store.ts";
import { ProviderRequestContextController } from "../src/core/provider-request-context-controller.ts";
import type { MetacognitionSettings } from "../src/core/settings/metacognition-settings.ts";
import { METACOGNITIVE_STEERING_CUSTOM_TYPE } from "../src/core/steering/metacognitive-steering.ts";
import { recordDuplicateReview, recordMutation } from "../src/core/system-one/mutation-receipts.ts";
import type { AgentContextPlan, SettledProviderTurn } from "../src/kernel/loop-config.ts";
import { createCustomMessage } from "../src/kernel/messages.ts";
import { bindToolCallBatch } from "../src/kernel/tool-call-batch.ts";
import { retainedToolInvocation, stampToolInvocation } from "../src/kernel/tool-invocation-receipt.ts";
import { toolResultBatchSignature } from "../src/kernel/tool-result-progress.ts";
import { adaptHostTransients, HOST_REQUEST_ONLY_DETAILS } from "../src/kernel/transient-records.ts";
import type { AgentRequestId } from "../src/kernel/types.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";
import type { VerificationRecord } from "../src/kernel/verification-obligations.ts";

function fixture(metacognition?: MetacognitionSettings) {
	const rows: MetacognitiveInterventionRow[] = [];
	const outcomes = vi.fn();
	let sessionId = "session";
	let attemptId = "submission:1";
	const host = {
		getSessionId: () => sessionId,
		getSettings: () => ({ metacognition }),
		isDisposed: () => false,
		getLedger: () => ({
			recordMetacognitiveIntervention: (row: MetacognitiveInterventionRow) => rows.push(row),
			recordMetacognitiveOutcome: outcomes,
		}),
	};
	const steering = new MetacognitiveSteering(host, "root", () => ({ sessionId, attemptId, cwd: "." }));
	const controller = new ProviderRequestContextController({
		steering,
		applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
		applyPathAliases: (messages) => ({ messages }),
	});
	return {
		host,
		rows,
		outcomes,
		steering,
		move: () => {
			attemptId = "submission:2";
		},
		switchSession: () => {
			sessionId = "different";
		},
		root: (id: string, signal?: AbortSignal, carry?: true) =>
			controller.plan([], 0, signal, { requestId: () => id as AgentRequestId, carry }),
	};
}

function advice(plan: AgentContextPlan) {
	return (plan.transientMessages ?? []).filter(
		(row) => row.role === "custom" && row.customType === METACOGNITIVE_STEERING_CUSTOM_TYPE,
	);
}

function accept(plan: AgentContextPlan) {
	expect(plan.prepareCommit?.()).not.toBe(false);
	plan.commit?.();
	expect(plan.isDispatchCurrent?.()).not.toBe(false);
	plan.acceptProviderHistory?.(1);
}

function blocked(id: string): SettledProviderTurn {
	return {
		requestId: id as AgentRequestId,
		assistant: {
			role: "assistant",
			api: "openai-completions",
			provider: "openai",
			model: "sample",
			content: [],
			timestamp: 1,
			usage: createEmptyUsage(),
			stopReason: "stop",
		},
		verificationBlocksCompletion: true,
		toolResults: [],
	};
}

function completed(id: string, unchangedBatches: number, failure = false): SettledProviderTurn {
	const turn = blocked(id);
	return {
		...turn,
		verificationBlocksCompletion: false,
		unchangedBatches,
		assistant: {
			...turn.assistant,
			content: [{ type: "toolCall", id, name: "read", arguments: { path: "private-name" } }],
		},
		toolResults: [
			{
				role: "toolResult",
				toolName: "read",
				toolCallId: id,
				timestamp: 2,
				isError: failure,
				content: [{ type: "text", text: "raw tool output" }],
				details: stampToolInvocation(
					{},
					{
						version: 1,
						execution: "completed",
						operationStatus: failure ? "error" : "success",
						requestId: id,
						postprocessingFailures: [],
					},
				),
			},
		],
	};
}

it("replans without consuming, releases each failed attempt once and expires on a usable response", async () => {
	const { root, rows, outcomes } = fixture();
	const seed = await root("first");
	accept(seed);
	seed.observeSettledTurn?.(blocked("first"));
	const preview = await root("preview");
	const candidate = await root("again");
	expect(advice(preview)).toEqual(advice(candidate));
	expect(advice(preview)).toMatchObject([
		{ details: HOST_REQUEST_ONLY_DETAILS, content: expect.stringContaining("Verify end-to-end") },
	]);
	expect(adaptHostTransients(advice(candidate)).requestOnly).toHaveLength(1);
	expect(rows).toHaveLength(1);
	preview.discard?.();
	preview.discard?.();
	preview.commit?.();
	preview.acceptProviderHistory?.();
	candidate.commit?.();
	candidate.rejectProviderHistory?.();
	candidate.commit?.();
	candidate.acceptProviderHistory?.();
	candidate.observeSettledTurn?.(blocked("again"));
	const abort = new AbortController();
	const aborted = await root("aborted", abort.signal);
	aborted.commit?.();
	abort.abort();
	expect(aborted.isDispatchCurrent?.()).toBe(false);
	aborted.acceptProviderHistory?.();
	expect(rows.map((row) => row.deliveryState)).toEqual(["suppressed", "discarded", "rejected", "rejected"]);
	const final = await root("sent");
	expect(advice(final)).toEqual(advice(preview));
	expect(final.messages).toEqual([]);
	accept(final);
	final.acceptProviderHistory?.();
	final.observeSettledTurn?.(completed("other", 2));
	final.observeSettledTurn?.({ ...blocked("sent"), verificationBlocksCompletion: false, usedTokens: 42 });
	final.observeSettledTurn?.(blocked("sent"));
	expect(outcomes).toHaveBeenCalledTimes(2);
	expect(outcomes).toHaveBeenLastCalledWith("session", "sent", expect.objectContaining({ usedTokens: 42 }));
	expect(rows.at(-1)).toMatchObject({ deliveryState: "accepted", selectedOperators: ["VERIFY"], evidenceRevision: 1 });
	expect(rows.at(-1)!.tokenOverhead).toBeGreaterThan(0);
	expect(advice(await root("expired"))).toEqual([]);
});

it("keeps unchecked edits across cycles until an independent verification settles", async () => {
	const { root, rows } = fixture();
	async function batch(id: string, names: string[]) {
		const turn = completed(id, 0);
		const plan = await root(id);
		accept(plan);
		const calls = names.map((name, i) => ({
			type: "toolCall" as const,
			id: id + i,
			name,
			arguments: { path: "source" },
		}));
		plan.observeSettledTurn?.({
			...turn,
			assistant: { ...turn.assistant, content: calls },
			toolResults: calls.map((call) => ({
				...turn.toolResults[0]!,
				toolName: call.name,
				toolCallId: call.id,
				details: stampToolInvocation(
					call.name === "bash"
						? {
								piVerification: {
									version: 1,
									id: "check",
									status: "passed",
									outcome: "executed",
									evidence: "command",
								},
							}
						: {},
					{
						version: 1,
						requestId: id,
						execution: "completed",
						operationStatus: "success",
						postprocessingFailures: [],
					},
				),
			})),
		});
	}
	await batch("first", ["edit"]);
	await batch("second", ["edit", "bash"]);
	await batch("third", ["write"]);
	await batch("independent", ["bash"]);
	expect(rows.at(-1)?.features.unverifiedChanges).toBe(3);
	expect(rows.at(-1)?.rankedScores).toContainEqual({ operator: "VERIFY", score: 90 });
	expect(rows.at(-1)).toMatchObject({ deliveryState: "accepted", selectedOperators: ["VERIFY"] });
	await batch("next", ["read"]);
	expect(rows.at(-1)?.features.unverifiedChanges).toBe(0);
});

it("does not renew high-priority advice for the same blocked answer without fresh receipts", async () => {
	const { root, outcomes } = fixture();
	for (const id of ["first", "second"]) {
		const plan = await root(id);
		accept(plan);
		plan.observeSettledTurn?.(blocked(id));
	}
	expect(advice(await root("unchanged"))).toEqual([]);
	expect(outcomes).toHaveBeenLastCalledWith("session", "second", expect.objectContaining({ evidenceRevision: 1 }));
});

it("fences stale parallel plans, changed submissions and late outcomes", async () => {
	const { root, rows, move, outcomes } = fixture();
	const first = await root("a");
	const stale = await root("b");
	accept(first);
	stale.commit?.();
	expect(stale.isDispatchCurrent?.()).toBe(false);
	stale.acceptProviderHistory?.();
	first.observeSettledTurn?.(blocked("a"));
	const old = await root("c");
	expect(advice(old)).toHaveLength(1);
	old.commit?.();
	move();
	expect(old.isDispatchCurrent?.()).toBe(false);
	old.acceptProviderHistory?.();
	old.observeSettledTurn?.(completed("c", 2));
	expect(outcomes).toHaveBeenCalledTimes(1);
	expect(rows.at(-1)).toMatchObject({ deliveryState: "rejected", suppressionReason: "stale_scope" });
	expect(advice(await root("new"))).toEqual([]);
});

it("protects continuous-chat history, preserves base callbacks and does not expose unobserved metrics", async () => {
	const { root, steering, rows } = fixture();
	const seed = await root("seed");
	accept(seed);
	seed.observeSettledTurn?.(completed("seed", 2));
	const carried = await root("prefix", undefined, true);
	expect(advice(carried)).toEqual([]);
	accept(carried);
	expect(rows.at(-1)).toMatchObject({ suppressionReason: "preserve_prefix", tokenOverhead: 0 });
	expect(rows.at(-1)?.features.evidenceCoverage).toBeUndefined();
	expect(JSON.stringify(rows)).not.toMatch(/private-name|raw tool output/);
	const base = { messages: [], commit: vi.fn(), acceptProviderHistory: vi.fn(), observeSettledTurn: vi.fn() };
	const plan = steering.plan<AgentContextPlan>(base, { requestId: () => "next" as AgentRequestId });
	accept(plan);
	plan.observeSettledTurn?.(blocked("next"));
	expect(base.commit).toHaveBeenCalledOnce();
	expect(base.acceptProviderHistory).toHaveBeenCalledWith(1);
	expect(base.observeSettledTurn).toHaveBeenCalledOnce();
	expect(steering.plan(base, {})).toBe(base);
});

it("does not ingest running, mismatched or missing receipts", async () => {
	const { root } = fixture();
	const turn = completed("a", 2);
	const result = turn.toolResults[0]!;
	for (const details of [
		undefined,
		stampToolInvocation(
			{},
			{
				version: 1,
				requestId: "a",
				execution: "running",
				postprocessingFailures: [],
			},
		),
		completed("other", 2).toolResults[0]?.details,
	]) {
		const plan = await root("a");
		expect(advice(plan)).toEqual([]);
		accept(plan);
		plan.observeSettledTurn?.({ ...turn, toolResults: [{ ...result, details }] });
	}
	expect(advice(await root("end"))).toEqual([]);
});

it("binds a grounded contradiction to its original host message and accepts it once", () => {
	const { steering, rows } = fixture();
	const correction = createCustomMessage(
		"claim_delivery",
		"Review the evidence.",
		true,
		undefined,
		"2026-01-01T00:00:00Z",
	);
	noteClaimContradiction(correction);
	const plan = (id: string, opening = correction) =>
		steering.plan<AgentContextPlan>(
			{ messages: [opening] },
			{ requestId: () => id as AgentRequestId },
			undefined,
			undefined,
			opening,
		);
	expect(advice(plan("forged", { ...correction }))).toEqual([]);
	const candidate = plan("discarded");
	expect(advice(candidate)).toHaveLength(1);
	candidate.discard?.();
	accept(plan("accepted"));
	expect(rows.at(-1)?.features.contradictoryEvidence).toBe(true);
	expect(advice(plan("expired"))).toEqual([]);
});

it("uses an active goal's actual budget and changed rejection, never filling in unknown evidence", () => {
	const goal = createGoalState({ goalId: "goal", userGoal: "Review", now: "2026-01-01T00:00:00Z", tokenBudget: 100 });
	const next = { ...goal, tokensUsed: 90, lastCompletionRejection: { fingerprint: "one", count: 1, reasons: [] } };
	expect(settledGoalFacts(goal, next)).toMatchObject({ budgetRemaining: 0.1, completionRejected: true });
	expect(settledGoalFacts(next, next)?.completionRejected).toBe(false);
	expect(settledGoalFacts(goal, next)?.evidenceCoverage).toBeUndefined();
	expect(settledGoalFacts(goal, { ...next, tokensUsed: undefined })?.budgetRemaining).toBeUndefined();
	expect(settledGoalFacts(goal, { ...next, executionEpoch: 2 })).toBeUndefined();
});

it("records eligible baseline decisions without a prompt and keeps the outcome linked to its request", async () => {
	const { root, rows, outcomes } = fixture({ baselineNoOp: true });
	const seed = await root("seed");
	accept(seed);
	seed.observeSettledTurn?.(completed("seed", 2));
	const baseline = await root("baseline");
	expect(advice(baseline)).toEqual([]);
	accept(baseline);
	baseline.observeSettledTurn?.(completed("baseline", 0));
	expect(rows.at(-1)).toMatchObject({
		baselineNoOp: true,
		suppressionReason: "baseline_no_op",
		selectedOperators: ["REMODEL", "REFLECT"],
		tokenOverhead: 0,
	});
	expect(outcomes).toHaveBeenLastCalledWith("session", "baseline", expect.objectContaining({ progressing: true }));
});

it("applies the same lifecycle before a worker's no-knowledge return, with a measured budget and a fresh attempt", async () => {
	const { host, rows, switchSession } = fixture();
	function worker(attempt: string) {
		const options = {
			model: { maxTokens: 100 },
			grant: { budget: { maxTokens: 1000 } },
			toolSurface: { gateway: { remainingAttemptTokenBudget: () => 100 } },
			steering: MetacognitiveSteering.worker(host, attempt, "."),
		} as unknown as WorkerAttemptExecutorOptions;
		const planner = createWorkerAttemptRequestPlanner(options, {
			attemptTools: [],
			checkpointUsage: vi.fn(),
			runIsolatedCompletion: vi.fn(),
			filesChanged: () => 0,
			progressFor: () => undefined,
		});
		const { planContext: plan } = planner.completionHooks(
			new AbortController().signal,
			vi.fn(),
			{ cacheRetention: "short" },
			undefined,
		);
		return (id: string) =>
			plan({ messages: [], attempt: 0, sentPrefixCount: 0, wire: { requestId: () => id as AgentRequestId } });
	}
	const plan = worker("attempt");
	const first = await plan("first");
	accept(first);
	first.observeSettledTurn?.(completed("first", 0));
	const second = await plan("second");
	expect(advice(second)).toEqual([]);
	accept(second);
	expect(rows.at(-1)).toMatchObject({
		scopeKind: "worker",
		suppressionReason: "progressing",
		features: { budgetRemaining: 0.1 },
	});
	second.observeSettledTurn?.(completed("second", 2));
	const released = await plan("discard");
	expect(advice(released)).toHaveLength(1);
	released.discard?.();
	const sent = await plan("sent");
	expect(advice(sent)).toEqual(advice(released));
	accept(sent);
	expect(rows.at(-1)).toMatchObject({ deliveryState: "accepted", attemptId: "attempt" });
	expect(advice(await plan("expired"))).toEqual([]);
	expect(advice(await worker("new-attempt")("restart"))).toEqual([]);
	const stale = await plan("stale");
	switchSession();
	expect(stale.isCurrent?.()).toBe(false);
});

it("still calls base.acceptProviderHistory when steering config drifts mid-flight", () => {
	let settings: MetacognitionSettings = { enabled: true };
	const rows: MetacognitiveInterventionRow[] = [];
	const steering = new MetacognitiveSteering(
		{
			getSessionId: () => "session",
			getSettings: () => ({ metacognition: settings }),
			isDisposed: () => false,
			getLedger: () => ({
				recordMetacognitiveIntervention: (row) => rows.push(row),
				recordMetacognitiveOutcome: vi.fn(),
			}),
		},
		"root",
		() => ({ sessionId: "session", attemptId: "submission:1", cwd: "." }),
	);
	const acceptBase = vi.fn();
	const rejectBase = vi.fn();
	const base: AgentContextPlan = {
		messages: [],
		acceptProviderHistory: acceptBase,
		rejectProviderHistory: rejectBase,
	};
	const planned = steering.plan(base, { requestId: () => "req-1" as AgentRequestId });
	planned.commit?.();
	settings = { enabled: true, baselineNoOp: true };
	planned.acceptProviderHistory?.(1);
	expect(acceptBase).toHaveBeenCalledWith(1);
	expect(rejectBase).not.toHaveBeenCalled();
	expect(rows.at(-1)).toMatchObject({
		requestId: "req-1",
		deliveryState: "rejected",
		suppressionReason: "stale_scope",
	});
});

it("clears one-cycle contradiction provenance under preserve_prefix without polluting the rolling window", () => {
	const { rows, steering } = fixture();
	const opening = createCustomMessage(
		"claim_delivery",
		"Contradicted claim.",
		true,
		undefined,
		"2026-01-01T00:00:00Z",
	);
	noteClaimContradiction(opening);
	const firstBase: AgentContextPlan = { messages: [] };
	const first = steering.plan(
		firstBase,
		{ requestId: () => "c-1" as AgentRequestId, carry: true },
		undefined,
		undefined,
		opening,
	);
	expect(advice(first)).toEqual([]);
	accept(first);
	expect(rows.at(-1)).toMatchObject({
		requestId: "c-1",
		deliveryState: "suppressed",
		suppressionReason: "preserve_prefix",
	});
	// A later ordinary request must NOT re-see the deleted contradiction or carry it inside trajectory.window.
	const second = steering.plan(
		{ messages: [] },
		{ requestId: () => "c-2" as AgentRequestId },
		undefined,
		undefined,
		opening,
	);
	expect(advice(second)).toEqual([]);
	accept(second);
	expect(rows.at(-1)?.features.contradictoryEvidence).toBeUndefined();
});

/** A completed direct invocation, with the same batch identity the kernel passes to native tools. */
function invocation(
	id: string,
	name: string,
	options: {
		path?: string;
		output?: string;
		failed?: boolean;
		check?: VerificationRecord;
		change?: [string | undefined, string];
		duplicate?: boolean;
		details?: Record<string, unknown>;
	} = {},
): SettledProviderTurn {
	const turn = completed(id, 0, options.failed);
	const path = options.path ?? "source.ts";
	const call = { type: "toolCall" as const, id, name, arguments: { path } };
	const signal = bindToolCallBatch(undefined, [call]);
	if (options.change) {
		const [before, after] = options.change;
		recordMutation(
			signal,
			"edit",
			id,
			path,
			{ digest: sha256Hex(after), byteLength: after.length },
			before === undefined ? undefined : sha256Hex(before),
		);
		if (options.duplicate) recordDuplicateReview(signal, id, { note: "review", confirmedProductionDuplicates: 1 });
	}
	return {
		...turn,
		assistant: { ...turn.assistant, content: [call] },
		toolResults: [
			{
				...turn.toolResults[0]!,
				toolName: name,
				content: [{ type: "text", text: options.output ?? "same" }],
				details: {
					...(turn.toolResults[0]!.details as object),
					...options.details,
					...(options.check && { piVerification: options.check }),
				},
			},
		],
	};
}

function combineBatch(requestId: AgentRequestId, ...turns: SettledProviderTurn[]): SettledProviderTurn {
	return {
		...turns[0]!,
		requestId,
		assistant: {
			...turns[0]!.assistant,
			content: turns.flatMap((turn) => turn.assistant.content),
		},
		toolResults: turns.flatMap((turn) =>
			turn.toolResults.map((result) => ({
				...result,
				details: stampToolInvocation(result.details, {
					...retainedToolInvocation(result.details)!,
					requestId,
				}),
			})),
		),
	};
}

function sequence() {
	const { root, rows, move } = fixture();
	return {
		move,
		async settle(turn: SettledProviderTurn) {
			const plan = await root(turn.requestId);
			accept(plan);
			plan.observeSettledTurn?.(turn);
		},
		async decision() {
			accept(await root(`next-${rows.length}`));
			return rows.at(-1)!;
		},
	};
}

it("counts distinct targets and changed outcomes, including a failed check that later succeeds", async () => {
	const { settle, decision, move } = sequence();
	await settle(invocation("a", "read"));
	await settle(invocation("b", "read"));
	await settle(invocation("c", "read", { output: "updated" }));
	await settle(invocation("d", "read", { output: "updated", path: "different" }));
	await settle(invocation("e", "bash", { failed: true }));
	await settle(invocation("f", "bash", { failed: true }));
	const first = await decision();
	expect(first.features.informationGain).toBe(4 / 6);
	expect(first.features.explorationRatio).toBeUndefined();
	await settle(invocation("g", "bash"));
	expect((await decision()).features.informationGain).toBe(4 / 6);
	move();
	await settle(invocation("h", "read"));
	expect((await decision()).features.informationGain).toBe(1);
});

it("emits a regression only for an executed check with a pre-mutation pass in this scope", async () => {
	const { settle, decision, move } = sequence();
	const check = (
		callId: string,
		status: VerificationRecord["status"],
		outcome: VerificationRecord["outcome"] = "executed",
		checkId = "suite",
		repairGroup = "suite",
	) =>
		invocation(callId, "bash", {
			failed: status === "failed",
			check: { version: 1, id: checkId, repairGroup, outcome, status, evidence: "tests" },
		});
	await settle(check("initial", "failed"));
	expect((await decision()).features.regressionDetected).toBeUndefined();
	await settle(check("green", "passed"));
	await settle(check("flaky", "failed"));
	expect((await decision()).features.regressionDetected).toBeUndefined();
	await settle(check("again", "passed"));
	await settle(invocation("mutation", "write"));
	await settle(check("setup", "failed", "setup_failed"));
	await settle(check("unknown", "failed", "unconfirmed"));
	await settle(check("other", "failed", "executed", "packages/coding-agent", "suite"));
	expect((await decision()).features.regressionDetected).toBeUndefined();
	await settle(check("red", "failed"));
	const detected = await decision();
	expect(detected.features.regressionDetected).toBe(true);
	expect(detected.selectedOperators[0]).toBe("PRESERVE");
	await settle(check("recovered", "passed"));
	expect((await decision()).features.unresolvedValidationFailures).toBe(0);
	move();
	await settle(invocation("change", "edit"));
	await settle(check("isolated", "failed"));
	expect((await decision()).features.regressionDetected).toBeUndefined();
});

it("advances pass baselines on mixed edit+check batches without clearing unverified debt on failed sibling checks", async () => {
	const { settle, decision } = sequence();
	const editCall = invocation("m1", "edit", { change: ["0", "1"] });
	const passCall = invocation("p1", "bash", {
		check: {
			version: 1,
			id: "suite",
			repairGroup: "suite",
			outcome: "executed",
			status: "passed",
			evidence: "tests",
		},
	});
	await settle(combineBatch(passCall.requestId, editCall, passCall));
	await settle(
		invocation("f1", "bash", {
			failed: true,
			check: {
				version: 1,
				id: "suite",
				repairGroup: "suite",
				outcome: "executed",
				status: "failed",
				evidence: "tests",
			},
		}),
	);
	expect((await decision()).features.regressionDetected).toBeUndefined();
	await settle(
		invocation("p2", "bash", {
			check: {
				version: 1,
				id: "suite",
				repairGroup: "suite",
				outcome: "executed",
				status: "passed",
				evidence: "tests",
			},
		}),
	);
	const mixedEdit = invocation("m2", "edit", { change: ["1", "2"] });
	const mixedPass = invocation("p3", "bash", {
		check: {
			version: 1,
			id: "suite",
			repairGroup: "suite",
			outcome: "executed",
			status: "passed",
			evidence: "tests",
		},
	});
	await settle(combineBatch(mixedPass.requestId, mixedEdit, mixedPass));
	await settle(invocation("m3", "edit", { change: ["2", "3"] }));
	await settle(
		invocation("f2", "bash", {
			failed: true,
			check: {
				version: 1,
				id: "suite",
				repairGroup: "suite",
				outcome: "executed",
				status: "failed",
				evidence: "tests",
			},
		}),
	);
	expect((await decision()).features.regressionDetected).toBe(true);
});

it("does not clear unverifiedChanges on a mixed batch containing a passing foreground check and a failed sibling check", async () => {
	const { settle, decision } = sequence();
	await settle(invocation("e1", "edit", { change: ["0", "1"] }));
	const passCall = invocation("p1", "bash", {
		check: { version: 1, id: "fg", outcome: "executed", status: "passed", evidence: "tests" },
	});
	const bgFail = invocation("bg1", "tool_task", {
		details: { taskId: "task-1", status: "failed" },
		check: {
			version: 1,
			id: "bg",
			originTaskId: "task-1",
			outcome: "executed",
			status: "failed",
			evidence: "tests",
		},
	});
	await settle(combineBatch(passCall.requestId, passCall, bgFail));
	const state = await decision();
	expect(state.features.validationResolved).toBe(false);
	expect(state.features.unverifiedChanges).toBe(1);
});

it("breaks reversal continuity when an edit preimage is unmeasured (>256 KiB)", async () => {
	const { settle, decision } = sequence();
	await settle(invocation("first", "edit", { change: ["0", "1"] }));
	await settle(invocation("gap", "edit", { change: [undefined, "0"] }));
	expect((await decision()).features.strategyReversals).toBe(0);
	await settle(invocation("after-gap", "edit", { change: ["0", "1"] }));
	expect((await decision()).features.strategyReversals).toBe(0);
	await settle(invocation("return-after-gap", "edit", { change: ["1", "0"] }));
	expect((await decision()).features.strategyReversals).toBe(1);
});

it("counts returns to a prior owned state, isolates intervening writes and consumes only typed duplicate evidence", async () => {
	const { settle, decision } = sequence();
	await settle(invocation("first", "edit", { change: ["0", "1"] }));
	await settle(invocation("next", "edit", { change: ["1", "2"] }));
	const forward = await decision();
	expect(forward.features.strategyReversals).toBe(0);
	expect(forward.features.complexityDelta).toBeUndefined();
	await settle(invocation("back", "edit", { change: ["2", "0"] }));
	expect((await decision()).features.strategyReversals).toBe(1);
	await settle(invocation("return", "edit", { change: ["0", "2"] }));
	const oscillating = await decision();
	expect(oscillating.features.strategyReversals).toBe(2);
	expect(oscillating.selectedOperators).toContain("DAMP");
	await settle(invocation("external", "edit", { change: ["unrelated", "1"] }));
	expect((await decision()).features.strategyReversals).toBe(2);
	const duplicate = invocation("duplicate", "edit", { change: ["1", "3"], duplicate: true });
	const signature = toolResultBatchSignature(duplicate.toolResults);
	const original = structuredClone(duplicate.toolResults);
	await settle(duplicate);
	const reviewed = await decision();
	expect(reviewed.features.complexityDelta).toBe(1);
	expect(reviewed.rankedScores).toContainEqual({ operator: "SIMPLIFY", score: 80 });
	expect(duplicate.toolResults).toEqual(original);
	expect(toolResultBatchSignature(duplicate.toolResults)).toBe(signature);
	expect(JSON.stringify(reviewed)).not.toContain(sha256Hex("3"));
});

it.each([
	["implementer", false, "edit", 1],
	["explorer", false, "write", undefined],
	["verifier", false, "edit", undefined],
	["implementer", true, "write", undefined],
	["implementer", false, "read", undefined],
] as const)("gates exploration on %s with readOnly=%s and admitted %s", async (role, readOnly, tool, expected) => {
	const { host, rows } = fixture();
	const options = {
		model: { maxTokens: 100 },
		grant: { role, budget: {} },
		executionPlan: { readOnly, writePaths: ["."] },
		toolSurface: {},
		steering: MetacognitiveSteering.worker(host, "attempt", "."),
	} as unknown as WorkerAttemptExecutorOptions;
	const planner = createWorkerAttemptRequestPlanner(options, {
		attemptTools: [{ name: tool }] as Parameters<typeof createWorkerAttemptRequestPlanner>[1]["attemptTools"],
		checkpointUsage: vi.fn(),
		runIsolatedCompletion: vi.fn(),
		filesChanged: () => 0,
		progressFor: () => undefined,
	});
	const { planContext: plan } = planner.completionHooks(
		new AbortController().signal,
		vi.fn(),
		{ cacheRetention: "short" },
		undefined,
	);
	for (const id of ["first", "second"]) {
		const request = await plan({
			messages: [],
			attempt: 0,
			sentPrefixCount: 0,
			wire: { requestId: () => id as AgentRequestId },
		});
		accept(request);
		request.observeSettledTurn?.(invocation(id, "read"));
	}
	expect(rows.at(-1)?.features.explorationRatio).toBe(expected);
});
