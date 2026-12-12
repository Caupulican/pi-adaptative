import "../builtin-install.ts";
import { expect } from "vitest";
import { AUTONOMY_TELEMETRY_EVENT_TYPES } from "../../../../src/core/autonomy/telemetry-events.ts";
import type { Outcome } from "../../../../src/core/delegation/worker-outcome.ts";
import { subscribeOutcomes } from "../../../../src/core/delegation/worker-outcome.ts";
import { createGoalState, type GoalState } from "../../../../src/core/goals/goal-state.ts";
import { appendGoalStateSnapshot } from "../../../../src/core/goals/session-goal-state.ts";
import { createBarrier, fail, HARNESS_PROVIDER, type ScriptedRequest } from "../scripted-provider.ts";
import { HARNESS_PROJECT_CWD, type HarnessWorld, withDeadline } from "../session-fixture.ts";
import {
	carriesTask,
	delegateStart,
	handoffBlocks,
	J9_ROOT_JUDGMENTS,
	J9_SETTINGS,
	recordedOutcome,
	stalledWorkerAttempt,
	taskForInstructions,
} from "./journey-9-shared.ts";
import { latestBatchResults } from "./shared.ts";

const INFRA_PROMPT = "Start an unbound read-only worker to inspect MAX_RETRIES under transient outage conditions.";
const INFRA_TASK = "Confirm MAX_RETRIES while tolerating transient provider degradation.";
const INFRA_REQ_ID = "j9-infra-req";
const CHECK_COMMAND = "grep -n MAX_RETRIES src/limits.ts";

function extractReceiptId(request: ScriptedRequest): string {
	const match = /\b(c-[0-9a-f]+)\b/.exec(JSON.stringify(request.context.messages));
	if (!match?.[1]) {
		throw new Error(`Missing command receipt id: ${JSON.stringify(request.context.messages)}`);
	}
	return match[1];
}

const NEGATIVE_PROMPT = "Start an unbound read-only worker that hits a normal wall-clock cap without retries.";
const NEGATIVE_TASK = "Inspect MAX_RETRIES without transient retries until the wall-clock cap trips.";
const NEGATIVE_REQ_ID = "j9-infra-neg-req";

const NOW = "2026-10-08T00:00:00.000Z";

const GOAL_STEP_JUDGMENTS = {
	step_relevant: { kind: "noul", probability: 0.97 },
	evidence_sufficient_to_act: { kind: "noul", probability: 0.97 },
	unsupported_assumption_present: { kind: "noul", probability: 0.02 },
	route: { kind: "choice", choice: "reason", confidence: 0.97 },
	action_accomplished_step: { kind: "noul", probability: 0.02 },
	conclusions_supported: { kind: "noul", probability: 0.97 },
	scope_violation: { kind: "noul", probability: 0.02 },
	unrelated_behavior_change: { kind: "noul", probability: 0.02 },
	replan_required: { kind: "noul", probability: 0.02 },
	next_status: { kind: "choice", choice: "continue", confidence: 0.97 },
} as const;

function infraGoal(goalId: string, reqId: string): GoalState {
	const goal = createGoalState({ goalId, userGoal: "Verify infra_degraded escalation attribution.", now: NOW });
	return {
		...goal,
		requirements: [
			{
				id: reqId,
				text: "Confirm MAX_RETRIES in src/limits.ts.",
				status: "open",
				evidenceIds: [],
				createdAt: NOW,
				updatedAt: NOW,
			},
		],
	};
}

function readInfraDegradedTelemetry(sessionManager: {
	getEntries: () => ReadonlyArray<{ type: string; customType?: string; data?: unknown }>;
}) {
	return sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === "autonomy-telemetry")
		.map((entry) => entry.data as { type?: string; payload?: Record<string, unknown> })
		.filter((data) => data?.type === AUTONOMY_TELEMETRY_EVENT_TYPES.infraDegraded);
}

/**
 * Infra degradation attribution leg:
 * 1. Transient worker provider retry waits (>= 10s on `worker-provider-retry`) followed by `wall_clock_exceeded`
 *    reclassify to `infra_degraded`, emit `autonomy.infra_degraded` telemetry, project to `provider_transient`, and
 *    take exit E5b onto fallback model `worker-b` (`E0` succeeds).
 * 2. Negative control: a clean `wall_clock_exceeded` with zero retry/stall waits keeps `time_exhausted` and emits no
 *    `autonomy.infra_degraded` telemetry event.
 */
export async function runJourney9InfraDegradedPhase(world: HarnessWorld): Promise<void> {
	const trace = world.trace;
	const accepted = createBarrier();
	const reported = createBarrier();
	const stallAttempt1 = stalledWorkerAttempt(world, 5_000);
	const recorded: Outcome[] = [];
	const sessionManager = world.createSessionManager();
	appendGoalStateSnapshot(sessionManager, infraGoal("j9-infra-goal", INFRA_REQ_ID));
	const unsubscribe = subscribeOutcomes((outcome) => {
		if (!outcome.coverage.required.includes(INFRA_REQ_ID)) return;
		recorded.push(outcome);
		if (outcome.nextAction.kind !== "rerun_uncovered" && outcome.nextAction.kind !== "host_check") {
			accepted.release();
		}
	});
	world.provider.enqueue(
		"root",
		{
			name: "j9-infra-start",
			reply: {
				content: [
					delegateStart("j9-infra-call", {
						instructions: INFRA_TASK,
						readOnly: true,
						thinkingLevel: "off",
						requirementIds: [INFRA_REQ_ID],
					}),
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "j9-infra-reply",
			check: (request) => {
				const started = latestBatchResults(request).find((result) => result.toolName === "delegate");
				if (started?.isError || !started?.text.includes("delegate started (running)")) {
					throw new Error(`the infra-degraded worker did not start: ${started?.text ?? "no result"}`);
				}
			},
			reply: { content: [{ type: "text", text: "Noted." }] },
		},
		{
			name: "j9-infra-handoff",
			maxRequests: 12,
			until: (request) => {
				const done = handoffBlocks(request).some(
					(block) =>
						block.outcome.includes("Outcome: succeeded") && block.outcome.includes(`covered: ${INFRA_REQ_ID}`),
				);
				if (!done) return false;
				reported.release();
				return true;
			},
			reply: { content: [{ type: "text", text: "Noted." }] },
		},
	);
	world.provider.enqueueTrack(
		"j9-infra-a",
		"worker-a",
		carriesTask(INFRA_TASK),
		fail("j9-infra-a-503", "HTTP 503 Service Unavailable. Please try again in 12s"),
		{
			name: "j9-infra-a-stall",
			gate: stallAttempt1.promise,
			check: stallAttempt1.check,
			reply: { content: [{ type: "text", text: "Unreachable: wall-clock cap aborts attempt 1 first." }] },
		},
	);
	world.shell.enqueue({
		name: "j9-infra-b-bash",
		command: CHECK_COMMAND,
		cwd: HARNESS_PROJECT_CWD,
		output: "1:export const MAX_RETRIES = 3;\n",
		exitCode: 0,
	});
	world.provider.enqueueTrack(
		"j9-infra-b",
		"worker-b",
		carriesTask(INFRA_TASK),
		{
			name: "j9-infra-b-bash",
			reply: {
				content: [
					{ type: "toolCall", id: "j9-infra-b-bash-call", name: "bash", arguments: { command: CHECK_COMMAND } },
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "j9-infra-b-draft",
			check: (request) => {
				const bash = latestBatchResults(request).find((r) => r.toolName === "bash");
				if (bash?.isError || !bash?.text.includes("MAX_RETRIES = 3")) {
					throw new Error(`j9-infra-b bash failed: ${bash?.text ?? "missing"}`);
				}
			},
			reply: { content: [{ type: "text", text: "MAX_RETRIES = 3 is present in src/limits.ts." }] },
		},
		{
			name: "j9-infra-b-report",
			reply: (request) => ({
				content: [
					{
						type: "toolCall",
						id: "j9-infra-b-report-call",
						name: "submit_report",
						arguments: {
							status: "completed",
							summary: "Confirmed MAX_RETRIES is 3 on fallback model.",
							requirements: [{ id: INFRA_REQ_ID, status: "met", evidence: [extractReceiptId(request)] }],
						},
					},
				],
				stopReason: "toolUse",
			}),
		},
	);
	world.systemOne.enterPhase("j9-infra", {
		...J9_ROOT_JUDGMENTS,
		...GOAL_STEP_JUDGMENTS,
	});
	try {
		const { session } = await world.createRootSession("root", {
			sessionManager,
			settings: {
				autonomy: { goalAutoContinue: false },
				workerDelegation: {
					routeProviders: ["worker-a", "worker-b"].map((id) => `${HARNESS_PROVIDER}/${id}`),
					maxWallClockMs: 5_000,
					outcomes: { escalation: { enabled: true, maxRungs: 2 } },
				},
			},
		});
		const retryWaitPromise = world.timers.whenArmed("worker-provider-retry");
		await withDeadline(trace, "J9 infra turn", session.prompt(INFRA_PROMPT));
		const retryDelayMs = await withDeadline(trace, "J9 infra retry timer armed", retryWaitPromise);
		expect(retryDelayMs).toBeGreaterThanOrEqual(12_000);
		expect(world.timers.advance("worker-provider-retry", retryDelayMs)).toBe(1);
		await stallAttempt1.expire();

		await withDeadline(trace, "J9 infra E0", accepted.promise, 60_000);
		await withDeadline(trace, "J9 infra handoff", reported.promise, 60_000);
		await withDeadline(trace, "J9 infra idle", session.waitForForegroundIdle());

		const taskId = taskForInstructions(session, INFRA_TASK);
		const final = recordedOutcome(session, taskId);
		expect(
			recorded.map((outcome) => ({
				exit: outcome.ladder.exit,
				status: outcome.status,
				blocker: outcome.blocker,
				next: outcome.nextAction,
			})),
			"worker retry wait before timeout attributes infra_degraded -> provider_transient -> E5b fallback to worker-b -> E0",
		).toEqual([
			{
				exit: "E5b",
				status: "failed",
				blocker: "provider_transient",
				next: {
					kind: "rerun_uncovered",
					requirementIds: [INFRA_REQ_ID],
					rung: 2,
					modelRef: `${HARNESS_PROVIDER}/worker-b`,
					thinking: "off",
				},
			},
			{
				exit: "E0",
				status: "succeeded",
				blocker: "none",
				next: { kind: "accept" },
			},
		]);
		const attempt0Id = final.attempts[0]?.attemptId;
		const snapshotAttempt0 = attempt0Id
			? session.backgroundLanes.getTaskRuntimeSnapshot()?.attempts[attempt0Id]
			: undefined;
		expect(snapshotAttempt0?.result?.reasonCode ?? snapshotAttempt0?.reasonCode).toBe("infra_degraded");
		expect(final.attempts[0]?.laneStatus).toBe("timeout");
		expect(final.attempts[1]?.laneStatus).toBe("succeeded");

		const telemetryEvents = readInfraDegradedTelemetry(sessionManager);
		expect(telemetryEvents.length, "autonomy.infra_degraded telemetry is emitted once").toBeGreaterThanOrEqual(1);
		expect(telemetryEvents[0]?.payload).toMatchObject({
			source: "worker_runner",
			reasonCode: "infra_degraded",
			degraded: true,
			retryCount: 1,
			retryWaitMs: retryDelayMs,
			totalElapsedMs: 5_000,
		});
		expect(Number(telemetryEvents[0]?.payload?.retryWaitMs ?? 0)).toBeGreaterThanOrEqual(12_000);
		expect(await world.disposeSessionInBody(session), "infra leg disposes cleanly").toBeUndefined();
		trace.mark("root", "j9.infra-degraded-fallback");
	} finally {
		stallAttempt1.release();
		unsubscribe();
	}

	// Negative control: clean wall_clock_exceeded without retry/stall waits stays time_exhausted with no telemetry.
	const negEnded = createBarrier();
	const negStall = stalledWorkerAttempt(world, 300);
	const negOutcomes: Outcome[] = [];
	const negSm = world.createSessionManager();
	appendGoalStateSnapshot(negSm, infraGoal("j9-infra-neg-goal", NEGATIVE_REQ_ID));
	const unsubNeg = subscribeOutcomes((outcome) => {
		if (!outcome.coverage.required.includes(NEGATIVE_REQ_ID)) return;
		negOutcomes.push(outcome);
		negEnded.release();
	});
	world.provider.enqueue(
		"root",
		{
			name: "j9-infra-neg-start",
			reply: {
				content: [
					delegateStart("j9-infra-neg-call", {
						instructions: NEGATIVE_TASK,
						readOnly: true,
						thinkingLevel: "off",
						requirementIds: [NEGATIVE_REQ_ID],
					}),
				],
				stopReason: "toolUse",
			},
		},
		{ name: "j9-infra-neg-reply", reply: { content: [{ type: "text", text: "Noted." }] } },
		{ name: "j9-infra-neg-handoff", maxRequests: 6, reply: { content: [{ type: "text", text: "Noted." }] } },
	);
	world.provider.enqueueTrack("j9-infra-neg-a", "worker-a", carriesTask(NEGATIVE_TASK), {
		name: "j9-infra-neg-stall",
		gate: negStall.promise,
		check: negStall.check,
		reply: { content: [{ type: "text", text: "Unreachable." }] },
	});
	world.systemOne.enterPhase("j9-infra-neg", {
		...J9_ROOT_JUDGMENTS,
		...GOAL_STEP_JUDGMENTS,
	});
	try {
		const { session } = await world.createRootSession("root", {
			sessionManager: negSm,
			settings: {
				...J9_SETTINGS,
				autonomy: { goalAutoContinue: false },
				workerDelegation: {
					routeProviders: [`${HARNESS_PROVIDER}/worker-a`, `${HARNESS_PROVIDER}/worker-b`],
					maxWallClockMs: 300,
					outcomes: { escalation: { enabled: true, maxRungs: 0 } },
				},
			},
		});
		await withDeadline(trace, "J9 infra neg turn", session.prompt(NEGATIVE_PROMPT));
		await negStall.expire();
		await withDeadline(trace, "J9 infra neg ended", negEnded.promise);
		await withDeadline(trace, "J9 infra neg idle", session.waitForForegroundIdle());

		expect(negOutcomes[0]?.blocker).toBe("time_exhausted");
		expect(readInfraDegradedTelemetry(negSm)).toHaveLength(0);
		expect(await world.disposeSessionInBody(session), "infra negative control disposes cleanly").toBeUndefined();
		trace.mark("root", "j9.infra-degraded-negative-control");
	} finally {
		negStall.release();
		unsubNeg();
	}
}
