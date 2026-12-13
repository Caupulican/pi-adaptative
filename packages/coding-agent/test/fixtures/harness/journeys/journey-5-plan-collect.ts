import {
	installPlanBot,
	PLAN_BOT_ID,
	PLAN_BOT_MEMORY,
	PLAN_BOT_PROFILE,
	PLAN_BOT_SOUL,
	PLAN_PROFILE_SOUL,
} from "./plan-bot-target.ts";
import "../builtin-install.ts";
import { expect } from "vitest";
import type { AgentSession } from "../../../../src/core/agent-session.ts";
import { isAdaptiveProfileId } from "../../../../src/core/delegation/worker-authority-resolver.ts";
import { planView } from "../../../../src/core/plan/plan-view.ts";
import { createBarrier } from "../scripted-provider.ts";
import { type HarnessWorld, withDeadline } from "../session-fixture.ts";
import {
	enqueueRoot,
	enqueueStepWorker,
	latestAttemptOf,
	PLAN_CALL_JUDGMENTS,
	planCallSteps,
	planStepOf,
	planTitled,
	planUpdateStep,
	planUpdatesIn,
	reportStep,
	rootReached,
	stepReached,
	stepWriteAuthority,
} from "./journey-5-shared.ts";

const TITLE = "Survey the limits module from two angles and combine the findings";
/**
 * Start and collect: the root starts a plan of two independent read-only steps and a collect join over them. Both steps are
 * released before either finishes, the join settles in code once both report, and the root is told once.
 */
export async function runJourney5PlanCollectPhase(world: HarnessWorld, session: AgentSession): Promise<void> {
	const trace = world.trace;
	const profile = installPlanBot(world, session);
	const started = createBarrier();
	const done = createBarrier();
	const releaseWorkers = createBarrier();
	let planUpdates = 0;
	const mark = world.provider.reached.length;
	world.provider.enqueueTrack(
		"j5-survey-exports",
		"worker-b",
		(request) => planStepOf(request) === "survey-exports",
		reportStep(
			"j5-survey-exports-report",
			{ status: "completed", summary: "Result of survey-exports: MAX_RETRIES is 3." },
			releaseWorkers.promise,
		),
	);
	for (const nodeId of ["survey-usage"]) {
		enqueueStepWorker(
			world,
			nodeId,
			reportStep(
				`j5-${nodeId}-report`,
				{ status: "completed", summary: `Result of ${nodeId}: MAX_RETRIES is 3.` },
				releaseWorkers.promise,
			),
		);
	}
	enqueueRoot(
		world,
		...planCallSteps(
			"j5-collect",
			{
				action: "start",
				title: TITLE,
				steps: [
					{
						id: "survey-exports",
						do: "Read src/limits.ts and list every exported constant with its value. Change no file. Report the list as your result.",
						by: PLAN_BOT_ID,
					},
					{
						id: "survey-usage",
						do: "Search the project for every place that reads MAX_RETRIES and report each file and line. Change no file.",
					},
					{
						id: "combined",
						do: "Combine both surveys into one result.",
						join: "collect",
						uses: ["survey-exports", "survey-usage"],
					},
				],
			},
			"PLAN_STARTED",
			() => started.release(),
		),
		planUpdateStep("j5-collect-wake", "PLAN_DONE", (request) => {
			planUpdates = planUpdatesIn(request);
			done.release();
		}),
	);
	world.systemOne.enterPhase("j5-collect", PLAN_CALL_JUDGMENTS);
	await withDeadline(
		trace,
		"J5 collect turn",
		session.prompt("Survey the limits module from two angles and combine the findings."),
	);
	await withDeadline(trace, "J5 plan started", started.promise);
	// Both steps are in flight, each held at its first request, before either reports: the plan runs them in parallel.
	await withDeadline(
		trace,
		"J5 both steps in flight",
		Promise.all([
			world.provider.whenReached(stepReached("survey-exports", "j5-survey-exports-report"), mark),
			world.provider.whenReached(stepReached("survey-usage", "j5-survey-usage-report"), mark),
		]),
	);
	releaseWorkers.release();
	await withDeadline(trace, "J5 the plan's result woke the root", done.promise);
	await withDeadline(trace, "J5 root idle", session.waitForForegroundIdle());
	const plan = planTitled(session, TITLE);
	const targetTask = plan.nodes["survey-exports"]?.release?.taskId;
	const targetAttempt = latestAttemptOf(session, targetTask);
	const targetDispatch = targetAttempt?.dispatch;
	const targetWorker = targetDispatch?.executionContract?.worker;
	const targetRuntime = targetAttempt?.agentId ?? targetDispatch?.logicalLaneId;
	expect(planView(session.backgroundLanes.getTaskRuntimeSnapshot()!, plan.record.planId)?.counts).toMatchObject({
		total: 3,
		settled: 3,
		accepted: 3,
		running: 0,
	});
	const join = plan.nodes.combined?.join;
	// An outcome written by a newer build is opaque; this build wrote this one.
	const joined = join && "status" in join.outcome ? join.outcome : undefined;
	expect(
		{
			workers: [plan.nodes["survey-exports"]?.release?.taskId, plan.nodes["survey-usage"]?.release?.taskId].map(
				(taskId) => typeof taskId === "string",
			),
			ownWorkerEach: plan.nodes["survey-exports"]?.release?.taskId !== plan.nodes["survey-usage"]?.release?.taskId,
			settled: [plan.nodes["survey-exports"]?.settled, plan.nodes["survey-usage"]?.settled].map(
				(settlement) => settlement !== undefined,
			),
			mayChange: ["survey-exports", "survey-usage"].map((nodeId) =>
				stepWriteAuthority(session, plan.nodes[nodeId]?.release?.taskId),
			),
			namedBotPlacement: targetDispatch?.placement,
			// Narrowing the writer to a read gives the worker a new identity, retaining the source resources.
			narrowedProfile: targetWorker && isAdaptiveProfileId(targetWorker.profile.profileId),
			namedBotProfile: targetWorker?.profile.resourceProfileNames,
			sourceDescription: targetWorker?.profile.description,
			workerLimit: targetWorker?.profile.maxConcurrent,
			namedBotSoul: targetWorker?.botSoul,
			profileSoul: targetWorker?.soul,
			selectedModel: targetWorker?.modelBinding.modelId,
			profileMemory: targetDispatch?.instructions.includes(PLAN_BOT_MEMORY),
			isolatedChat: targetRuntime !== undefined && session.backgroundLanes.botOfRuntime(targetRuntime) === undefined,
			workerStatus: targetAttempt?.status,
			workerReceipt: targetAttempt?.result?.summary,
			joinRanNoWorker: plan.nodes.combined?.release === undefined,
			join: joined && { status: joined.status, scope: joined.scope, blocker: joined.blocker },
			closed: plan.closed?.status,
			retired: plan.retired,
		},
		"each step ran read-only on its own worker and settled, the collect join settled in code, and the plan closed",
	).toEqual({
		workers: [true, true],
		ownWorkerEach: true,
		settled: [true, true],
		// A step that names no files is read-only work: its worker holds no write path and no edit tool.
		mayChange: [
			{ readOnly: true, writePaths: [], editTools: [] },
			{ readOnly: true, writePaths: [], editTools: [] },
		],
		namedBotPlacement: {
			idempotencyKey: `plan:${plan.record.planId}:survey-exports:v${plan.nodes["survey-exports"]?.since}`,
			plan: { planId: plan.record.planId, nodeId: "survey-exports", version: plan.nodes["survey-exports"]?.since },
			botId: PLAN_BOT_ID,
		},
		narrowedProfile: true,
		namedBotProfile: [PLAN_BOT_PROFILE],
		sourceDescription: profile.description,
		workerLimit: profile.maxConcurrent,
		namedBotSoul: PLAN_BOT_SOUL,
		profileSoul: PLAN_PROFILE_SOUL,
		selectedModel: "worker-b",
		profileMemory: true,
		isolatedChat: true,
		workerStatus: "completed",
		workerReceipt: "Result of survey-exports: MAX_RETRIES is 3.",
		joinRanNoWorker: true,
		join: { status: "succeeded", scope: "join", blocker: "none" },
		closed: "settled",
		retired: [],
	});
	const result = JSON.parse(String(world.io.readFileSync(join!.artifact, "utf8"))) as {
		kind: string;
		members: { nodeId: string; status: string }[];
		gaps: string[];
		conflicts: unknown[];
	};
	expect(
		{ kind: result.kind, members: result.members.map((member) => [member.nodeId, member.status]), gaps: result.gaps },
		"the join's result file names both members as succeeded with no gap",
	).toEqual({
		kind: "collect",
		members: [
			["survey-exports", "succeeded"],
			["survey-usage", "succeeded"],
		],
		gaps: [],
	});
	expect(
		world.provider.reached.slice(mark),
		"each step asked its model once, and the root was woken by the plan's one result",
	).toEqual([
		rootReached("j5-collect-call"),
		rootReached("j5-collect-result"),
		stepReached("survey-exports", "j5-survey-exports-report"),
		stepReached("survey-usage", "j5-survey-usage-report"),
		rootReached("j5-collect-wake"),
	]);
	expect(planUpdates, "the root received exactly one plan update, the plan's result").toBe(1);
	trace.mark("root", "j5.plan-collect");
}
