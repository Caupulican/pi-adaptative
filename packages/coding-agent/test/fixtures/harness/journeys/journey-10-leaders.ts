/** A linked leader delegates a read, asks the owner, and finishes from the durable answer without foreground helper noise. */
import { expect } from "vitest";
import type { AgentSession } from "../../../../src/core/agent-session.ts";
import { leadRequestFrom } from "../../../../src/core/delegation/leader-delegation.ts";
import type { DelegationRecord } from "../../../../src/core/delegation/leader-delegation-ledger.ts";
import type { RemoteHubController } from "../../../../src/core/remote/hub-controller.ts";
import { JobStore } from "../../../../src/core/remote/job-store.ts";
import { RETRY_MAX_MS } from "../../../../src/core/util/retry-backoff.ts";
import { calls, createBarrier, type ScriptedRequest } from "../scripted-provider.ts";
import { type HarnessWorld, projectPath, withDeadline } from "../session-fixture.ts";
import { acceptedJson, loadBotToolStep, offeredTools, refusedResult } from "./journey-7-shared.ts";
import {
	batchResultById,
	enqueueHubRoot,
	hasAppliedUsage,
	INTAKE_JUDGMENTS,
	isJoinerPlacedJob,
	JOINER_MACHINE_NAME,
	JOINER_OWNER_SECRET_MEMORY,
	reportStep,
	waitForPlacerJob,
} from "./journey-10-shared.ts";
import { currentRequestCarries } from "./shared.ts";

const GOAL = "J10_LINKED_LEADER_GOAL: report the configured retry limit after inspecting the linked checkout.";
const HELPER_TASK = "J10_LINKED_HELPER_READ: read src/limits.ts and report the retry limit and backoff interval.";
const HELPER_READ_ID = "j10-linked-helper-read-1";
const HELPER_SUMMARY = "The checkout configures three retries and a 250ms backoff interval.";
const QUESTION = "Should the final answer include the backoff interval?";
const ANSWER = "Yes. Include the configured backoff interval beside the retry limit.";
const FINAL_SUMMARY = "The retry limit is three attempts with a 250ms backoff interval, as requested.";
const CANCEL_GOAL = "J10_LINKED_LEADER_CANCEL: inspect the retry values until the owner stops the goal.";

function reportsLeaderActions(request: ScriptedRequest): boolean {
	const report = request.context.tools?.find((tool) => tool.name === "submit_report");
	const shape = report?.parameters as { properties?: Record<string, unknown> } | undefined;
	return Object.hasOwn(shape?.properties ?? {}, "leaderAction");
}

function assertReadOnlyLinkedRequest(request: ScriptedRequest): void {
	const tools = (request.context.tools ?? []).map((tool) => tool.name);
	expect(tools).toContain("submit_report");
	for (const forbidden of ["write", "edit", "memory", "memory_read", "bot", "bot_message", "delegate", "plan"])
		expect(tools, `linked leader work never receives ${forbidden}`).not.toContain(forbidden);
	expect(request.context.systemPrompt).not.toContain(JOINER_OWNER_SECRET_MEMORY);
}

async function whenDelegation(
	world: HarnessWorld,
	root: AgentSession,
	objectiveId: string,
	label: string,
	holds: (record: DelegationRecord) => boolean,
): Promise<DelegationRecord> {
	const leaders = root.backgroundLanes.getLeaders();
	let unsubscribe: (() => void) | undefined;
	try {
		return await withDeadline(
			world.trace,
			label,
			new Promise<DelegationRecord>((resolve) => {
				const check = () => {
					const record = leaders.snapshot().find((entry) => entry.objectiveId === objectiveId);
					if (record && holds(record)) resolve(record);
				};
				unsubscribe = leaders.subscribe(check);
				check();
			}),
		);
	} finally {
		unsubscribe?.();
	}
}

/** The helper's report may arrive before its bill. Drive only the admitted retry after billing.
 * The five-minute goal deadline is longer than every retry and remains on the virtual clock.
 */
async function waitForLinkedQuestion(world: HarnessWorld, question: Promise<void>): Promise<void> {
	const controller = new AbortController();
	const afterRetry = async () => {
		for (;;) {
			const retry = world.timers.armedSnapshot("leaders").find(({ delayMs }) => delayMs <= RETRY_MAX_MS);
			if (retry) {
				expect(world.timers.advance("leaders", retry.remainingMs), "one pending continuation retry").toBe(1);
				return question;
			}
			await world.timers.nextArmed("leaders", controller.signal);
		}
	};
	try {
		await withDeadline(
			world.trace,
			"linked leader's question reaches the hub",
			Promise.race([question, afterRetry()]),
		);
	} finally {
		controller.abort();
	}
}

export async function linkedLeaderGoal(
	world: HarnessWorld,
	root: AgentSession,
	hub: RemoteHubController,
	machineId: string,
): Promise<void> {
	world.systemOne.enterPhase("j10-linked-leader", {});
	const leaders = root.backgroundLanes.getLeaders();
	const helperStarted = createBarrier();
	const releaseHelper = createBarrier();
	const questionSeen = createBarrier();
	const outcomeSeen = createBarrier();
	const rootRequests = () => world.provider.requests.filter((request) => request.model.id === "root").length;
	const rootRequestsBefore = rootRequests();
	const agentDir = root.backgroundLanes.getBotTeamStore().getAgentDir();
	const store = new JobStore(agentDir);
	const placedBefore = store.out.list().length;
	root.upsertPersistentBot({ agentId: JOINER_MACHINE_NAME, leader: true });
	expect(hub.jobs?.machines.byName(JOINER_MACHINE_NAME)?.machineId).toBe(machineId);

	world.provider.enqueueTrack(
		"j10-linked-leader",
		"worker-b",
		(request) => isJoinerPlacedJob(request) && reportsLeaderActions(request),
		reportStep(
			"j10-linked-leader-delegate",
			{
				status: "completed",
				summary: "Inspect the checkout before answering.",
				leaderAction: { action: "delegate", tasks: [HELPER_TASK] },
			},
			undefined,
			(request) => {
				assertReadOnlyLinkedRequest(request);
				expect(currentRequestCarries(request, GOAL)).toBe(true);
			},
		),
		reportStep(
			"j10-linked-leader-question",
			{
				status: "completed",
				summary: "The read is complete; clarify the final format.",
				leaderAction: { action: "ask_root", question: QUESTION },
			},
			undefined,
			(request) => {
				assertReadOnlyLinkedRequest(request);
				expect(currentRequestCarries(request, HELPER_SUMMARY), "leader receives its helper's durable result").toBe(
					true,
				);
			},
		),
		reportStep("j10-linked-leader-final", { status: "completed", summary: FINAL_SUMMARY }, undefined, (request) => {
			assertReadOnlyLinkedRequest(request);
			expect(currentRequestCarries(request, ANSWER), "continuation includes the owner's recorded answer").toBe(true);
			expect(currentRequestCarries(request, HELPER_SUMMARY), "continuation retains the inspected evidence").toBe(
				true,
			);
		}),
	);
	world.provider.enqueueTrack(
		"j10-linked-leader-helper",
		"worker-b",
		(request) =>
			isJoinerPlacedJob(request) &&
			!reportsLeaderActions(request) &&
			(currentRequestCarries(request, HELPER_TASK) || batchResultById(request, HELPER_READ_ID) !== undefined),
		{
			...calls("j10-linked-helper-read", [
				{ id: HELPER_READ_ID, name: "read", arguments: { path: projectPath("src", "limits.ts") } },
			]),
			gate: releaseHelper.promise,
			check: (request) => {
				assertReadOnlyLinkedRequest(request);
				expect(reportsLeaderActions(request), "helper cannot request another leader action").toBe(false);
				helperStarted.release();
			},
		},
		reportStep("j10-linked-helper-report", { status: "completed", summary: HELPER_SUMMARY }, undefined, (request) => {
			const read = batchResultById(request, HELPER_READ_ID);
			expect(read?.isError, read?.text).toBe(false);
			expect(read?.text).toContain("MAX_RETRIES = 3");
			expect(read?.text).toContain("RETRY_BACKOFF_MS = 250");
		}),
	);
	const loadBot = loadBotToolStep("j10-linked-leader-question-wake");
	enqueueHubRoot(
		world,
		{
			...loadBot,
			check: (request) => {
				loadBot.check?.(request);
				expect(currentRequestCarries(request, QUESTION), "question reaches the hub once").toBe(true);
				questionSeen.release();
			},
		},
		{
			...calls("j10-linked-leader-untrusted-answer", [
				{
					id: "j10-linked-leader-blocked-answer",
					name: "bot",
					arguments: { action: "ask", agentId: JOINER_MACHINE_NAME, message: "A machine cannot answer itself." },
				},
			]),
			check: (request) => expect(offeredTools(request)).toContain("bot"),
		},
		{
			name: "j10-linked-leader-await-owner",
			check: (request) => {
				expect(refusedResult(request, "bot").text).toContain("a worker report carrying third-party words");
			},
			reply: { content: [{ type: "text", text: QUESTION }] },
		},
		calls("j10-linked-leader-owner-answer", [
			{
				id: "j10-linked-leader-owner-answer",
				name: "bot",
				arguments: { action: "ask", agentId: JOINER_MACHINE_NAME, message: ANSWER },
			},
		]),
		{
			name: "j10-linked-leader-answer-accepted",
			check: (request) => {
				expect(acceptedJson(request, "bot")).toMatchObject({ sent: true, agentId: JOINER_MACHINE_NAME });
			},
			reply: { content: [{ type: "text", text: "The linked leader has the answer." }] },
		},
		{
			name: "j10-linked-leader-outcome-wake",
			check: (request) => {
				expect(currentRequestCarries(request, FINAL_SUMMARY), "final report reaches the hub once").toBe(true);
				outcomeSeen.release();
			},
			reply: { content: [{ type: "text", text: "The linked leader completed its read-only goal." }] },
		},
	);

	const result = leaders.delegate(
		leadRequestFrom({
			agentId: JOINER_MACHINE_NAME,
			goal: GOAL,
			budgetUsd: 1,
			requirements: [{ id: "inspect", text: "Inspect the linked checkout before reporting the configured values." }],
			constraints: ["Change no files and retain the configured values exactly."],
			files: [],
			minutes: 5,
		}),
		"j10-linked-leader-goal",
	);
	expect(result).toMatchObject({ delegated: true, leader: JOINER_MACHINE_NAME, goalLeader: false });
	expect(result.envelope).toMatchObject({ writePaths: [], leaderMayWrite: false });
	expect(result.envelope.chain.at(-1)?.machineId, "goal binds the paired installation").toBe(machineId);
	const record = leaders.snapshot().find((entry) => entry.charter.lead.goal === GOAL)!;
	expect(record).toBeDefined();
	try {
		await withDeadline(world.trace, "linked leader's helper started", helperStarted.promise);
		expect(rootRequests(), "leader dispatch and helper work stay silent in the foreground").toBe(rootRequestsBefore);
		releaseHelper.release();
		const billedHelper = await waitForPlacerJob(
			world.trace,
			"linked helper's usage is applied on the hub",
			agentDir,
			(job) =>
				job.offer.leader?.objectiveId === record.objectiveId &&
				job.offer.leader.role === "helper" &&
				hasAppliedUsage(job),
		);
		expect(
			billedHelper.outcome?.status,
			`helper outcome and invoice: ${JSON.stringify({ outcome: billedHelper.outcome, finalInvoice: billedHelper.finalInvoice, invoiceAppliedAt: billedHelper.invoiceAppliedAt })}`,
		).toBe("succeeded");
		expect((billedHelper.outcome?.usage ?? billedHelper.finalInvoice)?.totalTokens).toBeGreaterThan(0);
		expect(
			root.backgroundLanes.getTaskRuntimeSnapshot()?.attempts[billedHelper.attemptId!]?.usageAccounting?.total
				.meteredCostUsd,
			"the hub recorded the helper's actual zero charge before releasing its budget",
		).toBe(0);
		await waitForLinkedQuestion(world, questionSeen.promise);
		await whenDelegation(
			world,
			root,
			record.objectiveId,
			"linked leader waits for the owner's answer",
			(entry) => entry.askedAt.length === 1,
		);
		expect(leaders.snapshot().find((entry) => entry.objectiveId === record.objectiveId)?.state).toBe("running");
		await withDeadline(world.trace, "the hub waits for a real owner turn", root.waitForForegroundIdle());
		expect(leaders.currentFor(JOINER_MACHINE_NAME)?.updates).toEqual([]);
		world.systemOne.enterPhase("j10-linked-leader-answer", INTAKE_JUDGMENTS);
		await withDeadline(
			world.trace,
			"the owner answers the linked leader",
			root.prompt(`Tell ${JOINER_MACHINE_NAME} this. ${ANSWER}`),
		);
		const closed = await whenDelegation(
			world,
			root,
			record.objectiveId,
			"linked leader completed after the owner's answer",
			(entry) => entry.state === "closed",
		);
		expect(closed.closeReason).toBe("settled");
		expect(closed.outcome?.status).toBe("succeeded");
		expect(closed.updates).toEqual([ANSWER]);
		await withDeadline(world.trace, "linked leader's final report reaches the hub", outcomeSeen.promise);
		await withDeadline(world.trace, "hub idle after linked leader result", root.waitForForegroundIdle());
		expect(
			rootRequests() - rootRequestsBefore,
			"question, tool load, refusal, owner answer, receipt and final result",
		).toBe(6);

		const jobs = store.out.list();
		expect(jobs.length - placedBefore, "one initial leader, one helper, question and answer continuations").toBe(4);
		const turns = jobs.filter((job) => job.offer.leader?.objectiveId === record.objectiveId);
		expect(turns.map((job) => job.offer.leader!.role).sort()).toEqual(["helper", "leader", "leader", "leader"]);
		const snapshot = root.backgroundLanes.getTaskRuntimeSnapshot()!;
		for (const turn of turns) {
			expect(turn.executorId, "all work remains on the approved installation").toBe(machineId);
			expect(turn.offer.envelope.writes).toBe(false);
			expect(turn.offer.leader?.budgetUsd).toBeGreaterThan(0);
			expect(turn.offer.leader?.budgetUsd).toBeLessThanOrEqual(1);
			expect(turn.outcome?.status).toBe("succeeded");
			const billed = await waitForPlacerJob(
				world.trace,
				"linked turn reports actual usage",
				agentDir,
				(job) => job.jobId === turn.jobId && hasAppliedUsage(job),
			);
			expect(
				(billed.outcome?.usage ?? billed.finalInvoice)?.totalTokens,
				"each turn reports actual provider usage",
			).toBeGreaterThan(0);
			const attempt = snapshot.attempts[turn.attemptId!];
			expect(attempt?.agentId, "linked jobs never acquire a native bot identity").toBeUndefined();
			expect(attempt?.dispatch.turnOrigin?.thirdParty).toBe(true);
			expect(snapshot.tasks[attempt!.taskId]?.task.objectiveId).toBe(record.objectiveId);
		}
		world.trace.mark("root", "j10.linked-leader-helper-question-and-completion");
	} finally {
		releaseHelper.release();
	}
	await linkedLeaderCancellation(world, root);
}

async function linkedLeaderCancellation(world: HarnessWorld, root: AgentSession): Promise<void> {
	const leaders = root.backgroundLanes.getLeaders();
	const started = createBarrier();
	const release = createBarrier();
	const stoppedNotice = createBarrier();
	world.provider.enqueueTrack(
		"j10-linked-leader-cancel",
		"worker-b",
		(request) => isJoinerPlacedJob(request) && reportsLeaderActions(request),
		reportStep(
			"j10-linked-leader-cancel-held",
			{
				status: "completed",
				summary: "A cancelled turn must never launch this follow-up.",
				leaderAction: { action: "delegate", tasks: ["J10_CANCELLED_HELPER_MUST_NOT_RUN"] },
			},
			release.promise,
			(request) => {
				assertReadOnlyLinkedRequest(request);
				expect(currentRequestCarries(request, CANCEL_GOAL)).toBe(true);
				started.release();
			},
		),
	);
	enqueueHubRoot(world, {
		name: "j10-linked-leader-cancel-notice",
		check: (request) => {
			expect(currentRequestCarries(request, "cancelled")).toBe(true);
			stoppedNotice.release();
		},
		reply: { content: [{ type: "text", text: "The owner stopped the linked goal." }] },
	});
	leaders.delegate(
		leadRequestFrom({ agentId: JOINER_MACHINE_NAME, goal: CANCEL_GOAL, files: [], minutes: 5 }),
		"j10-linked-leader-cancel",
	);
	const opened = leaders.snapshot().find((record) => record.charter.lead.goal === CANCEL_GOAL)!;
	expect(opened).toBeDefined();
	try {
		await withDeadline(world.trace, "linked leader starts the cancellable turn", started.promise);
		await leaders.cancel(JOINER_MACHINE_NAME);
		const closed = await whenDelegation(
			world,
			root,
			opened.objectiveId,
			"linked leader stopped by the owner",
			(record) => record.state === "closed",
		);
		expect(closed.closeReason).toBe("cancelled");
		expect(closed.outcome?.status).toBe("cancelled");
		await withDeadline(world.trace, "linked cancellation reaches the hub", stoppedNotice.promise);
		await withDeadline(world.trace, "hub idle after linked cancellation", root.waitForForegroundIdle());
		const turns = new JobStore(root.backgroundLanes.getBotTeamStore().getAgentDir()).out
			.list()
			.filter((job) => job.offer.leader?.objectiveId === opened.objectiveId);
		expect(turns, "cancellation prevents the pending delegate action from placing a helper").toHaveLength(1);
		expect(turns[0]?.cancel, "owner cancellation reaches the placed job").toBe("owner");
		expect(turns[0]?.outcome?.leaderAction).toBeUndefined();
		world.trace.mark("root", "j10.linked-leader-cancel-stops-pending-action");
	} finally {
		release.release();
	}
}
