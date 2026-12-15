import "../builtin-install.ts";
import { expect } from "vitest";
import {
	DEFAULT_GOAL_WORKER_WAIT_MS,
	EXPIRED_WORKER_RECHECK_MS,
} from "../../../../src/core/goals/goal-continuation-defaults.ts";
import { persistGoalAction } from "../../../../src/core/goals/goal-lifecycle.ts";
import { createBarrier } from "../scripted-provider.ts";
import { type HarnessWorld, withDeadline } from "../session-fixture.ts";
import {
	enqueueRoot,
	enqueueStepWorker,
	latestAttemptOf,
	planCallSteps,
	planTitled,
	planUpdateStep,
	ROOT_TRACK,
	reportStep,
	stepReached,
	whenPlanState,
} from "./journey-5-shared.ts";
import { latestBatchResults } from "./shared.ts";

const LABEL = "j5-plan-goal-wait";
/** The port the goal's own wake is armed on. */
const WAKE_OWNER = "goal-continuation";
/** The clock a plan's last movement and its wait are stamped and decided on. */
const CLOCK_OWNER = "orchestration";
/** The port a running worker's lease heartbeat renews on. */
const LEASE_OWNER = "worker-lease";
const TITLE = "Watch the retry limit from two angles and combine the readings";
const FIRST = "watch-first";
const SECOND = "watch-second";
const SUMMARY = "watch-summary";
const GOAL = "Watch the retry limit from two angles and combine the readings.";
const GOAL_ID = `${LABEL}-goal`;
const TEN_MINUTES_MS = 600_000;
/** One step of the orchestration clock the wait runs out on, short enough for the worker's lease to stay live. */
const CLOCK_STEP_MS = 60_000;
/**
 * What the plan's wait timeout is built from: one running step and the default worker wait. The same two numbers the
 * decision's own message reads.
 */
const TIMEOUT_MESSAGE = `The plan has shown no progress for ${Math.round((DEFAULT_GOAL_WORKER_WAIT_MS / 3_600_000) * 10) / 10} h on 1 pending step(s) (${SECOND}). Continue the goal with what is known and re-plan what is stuck.`;

/** A goal waits for a live plan, rechecks an expired wait without a paid root turn, and continues after a real step settles. */
export async function runJourney5PlanGoalWaitPhase(world: HarnessWorld): Promise<void> {
	const trace = world.trace;
	const started = createBarrier();
	const done = createBarrier();
	const firstMayReport = createBarrier();
	const secondMayReport = createBarrier();
	// The session keeps its history in a file, as the plan's other owners do: a plan's update is accepted into stored history.
	const created = await world.createRootSession("root", {
		sessionManager: world.createSessionManager(),
		systemOneEnabled: false,
		settings: { memorySystem: "okf", autoLearn: { enabled: false } },
	});
	const session = created.session;
	world.systemOne.enterPhase(LABEL, {});
	const maxStallTurns = created.settingsManager.getAutonomySettings().maxStallTurns;
	// The plan's two first steps run side by side, so the fleet is given room for the two of them.
	const fleet = created.settingsManager.getGlobalSettings().fleet ?? {};
	created.settingsManager.setFleetSettings({ ...fleet, ceiling: { ...fleet.ceiling, running: 2 } });
	const mark = world.provider.reached.length;
	const rootRequests = () => world.provider.reached.slice(mark).filter((name) => name.startsWith(`${ROOT_TRACK}:`));
	const decision = () => session.getGoalRuntimeSnapshot({ maxStallTurns }).continuation;
	const plan = () => planTitled(session, TITLE);
	const attemptOf = (nodeId: string) => latestAttemptOf(session, plan().nodes[nodeId]?.release?.taskId);
	const settled = (nodeId: string) => plan().nodes[nodeId]?.settled !== undefined;
	// An outcome written by a newer build is opaque; this build wrote this one, so its record names the goal.
	const goalOfPlan = (): string | undefined => (plan().record as { goalId?: string }).goalId;

	// 1. Nothing is armed on the goal's continuation port before the goal exists.
	expect(
		world.timers.armedDelays(WAKE_OWNER),
		`${LABEL}: no goal-continuation alarm is armed before the goal starts`,
	).toEqual([]);

	// 2. A goal, and under it a plan of two read-only steps and a collect join over them, both steps held at their first
	// request.
	for (const nodeId of [FIRST, SECOND]) {
		enqueueStepWorker(
			world,
			nodeId,
			reportStep(
				`${LABEL}-${nodeId}-report`,
				{ status: "completed", summary: `Result of ${nodeId}: MAX_RETRIES is 5 in src/limits.ts.` },
				(nodeId === FIRST ? firstMayReport : secondMayReport).promise,
			),
		);
	}
	const [planCall, planResult] = planCallSteps(
		`${LABEL}-plan`,
		{
			action: "start",
			title: TITLE,
			steps: [
				{ id: FIRST, do: "Read src/limits.ts and report the value of MAX_RETRIES. Change no file." },
				{
					id: SECOND,
					do: "Search the project for every place that reads MAX_RETRIES and report each file and line. Change no file.",
				},
				{
					id: SUMMARY,
					do: "Combine both readings into one result.",
					join: "collect",
					uses: [FIRST, SECOND],
				},
			],
		},
		"PLAN_STARTED",
		() => started.release(),
	);
	if (!planCall || !planResult) throw new Error(`${LABEL}: the plan call has no script`);
	enqueueRoot(
		world,
		{
			name: `${LABEL}-goal-call`,
			reply: {
				content: [
					{
						type: "toolCall",
						id: `${LABEL}-goal-call-1`,
						name: "goal",
						arguments: { action: "start", goalId: GOAL_ID, userGoal: GOAL },
					},
				],
				stopReason: "toolUse",
			},
		},
		// The same turn goes on to the plan: the goal's own continuation never has to start it.
		{
			...planCall,
			check: (request) => {
				const result = latestBatchResults(request).find((entry) => entry.toolName === "goal");
				if (!result || result.isError) throw new Error(`the goal was not started: ${result?.text ?? "no result"}`);
				planCall.check?.(request);
			},
		},
		planResult,
	);
	await withDeadline(trace, `${LABEL} turn`, session.prompt(GOAL));
	await withDeadline(trace, `${LABEL}: the plan started`, started.promise);
	await withDeadline(
		trace,
		`${LABEL}: both steps are in flight`,
		Promise.all([
			world.provider.whenReached(stepReached(FIRST, `${LABEL}-${FIRST}-report`), mark),
			world.provider.whenReached(stepReached(SECOND, `${LABEL}-${SECOND}-report`), mark),
		]),
	);
	expect(
		{
			goalId: goalOfPlan(),
			running: [FIRST, SECOND].map((nodeId) => attemptOf(nodeId)?.status),
		},
		`${LABEL}: the plan runs under the goal, with both read-only steps held at their first request`,
	).toEqual({ goalId: GOAL_ID, running: ["running", "running"] });

	// 3. The wake is armed for what is left of the plan's wait, the decision waits on the plan, and the wait makes no root
	// request of its own.
	await withDeadline(trace, `${LABEL}: the goal's wake is armed`, world.timers.whenArmed(WAKE_OWNER));
	const waiting = decision();
	const armedForWait = world.timers.armedDelays(WAKE_OWNER);
	const rootsAtRest = rootRequests();
	expect(
		{
			action: waiting.action,
			reasonCode: waiting.reasonCode,
			hasResumeAt: waiting.resumeAt !== undefined,
			alarms: armedForWait.length,
			root: rootsAtRest,
		},
		`${LABEL}: the idle root waits on the plan's running steps with one wake armed, and the turn that started the plan is its last request`,
	).toEqual({
		action: "waiting",
		reasonCode: "plan_in_flight",
		hasResumeAt: true,
		alarms: 1,
		root: [
			`${ROOT_TRACK}:${LABEL}-goal-call`,
			`${ROOT_TRACK}:${LABEL}-plan-call`,
			`${ROOT_TRACK}:${LABEL}-plan-result`,
		],
	});
	expect(armedForWait[0], `${LABEL}: the wake is armed for no more than the maximum worker wait`).toBeLessThanOrEqual(
		DEFAULT_GOAL_WORKER_WAIT_MS,
	);
	expect(armedForWait[0], `${LABEL}: the wake is armed for a delay that has not passed`).toBeGreaterThan(0);

	// 4. A wake that fires before the deadline only re-arms: the orchestration clock has not moved, so the plan is still
	// waited on and still no request is made.
	const armedDelay = armedForWait[0]!;
	expect(world.timers.advance(WAKE_OWNER, armedDelay), `${LABEL}: the wake fires at its delay`).toBe(1);
	await withDeadline(trace, `${LABEL}: the wake is armed again`, world.timers.whenArmed(WAKE_OWNER));
	const afterEarlyWake = decision();
	expect(
		{
			action: afterEarlyWake.action,
			reasonCode: afterEarlyWake.reasonCode,
			hasResumeAt: afterEarlyWake.resumeAt !== undefined,
			alarms: world.timers.armedDelays(WAKE_OWNER).length,
			root: rootRequests().length,
		},
		`${LABEL}: an early wake only re-arms, because the orchestration clock did not move`,
	).toEqual({
		action: "waiting",
		reasonCode: "plan_in_flight",
		hasResumeAt: true,
		alarms: 1,
		root: rootsAtRest.length,
	});

	// 5. A step changing re-decides the wake at once: the settlement becomes the plan's new last movement, and the wake is
	// armed for the whole wait again without waiting for the old alarm.
	expect(
		world.timers.advance(WAKE_OWNER, TEN_MINUTES_MS),
		`${LABEL}: ten minutes of the wait pass with nothing to fire`,
	).toBe(0);
	firstMayReport.release();
	await withDeadline(
		trace,
		`${LABEL}: the first step settles`,
		whenPlanState(session, () => settled(FIRST)),
	);
	const afterStep = decision();
	const armedAfterStep = world.timers.armedDelays(WAKE_OWNER);
	expect(
		{
			action: afterStep.action,
			reasonCode: afterStep.reasonCode,
			alarms: armedAfterStep.length,
			longerThanWhatTheOldAlarmHasLeft: (armedAfterStep[0] ?? 0) > armedDelay - TEN_MINUTES_MS,
			withinTheWait: (armedAfterStep[0] ?? 0) <= DEFAULT_GOAL_WORKER_WAIT_MS,
			root: rootRequests().length,
		},
		`${LABEL}: the step's settlement re-decides the wake at once for the plan's new last movement`,
	).toEqual({
		action: "waiting",
		reasonCode: "plan_in_flight",
		alarms: 1,
		longerThanWhatTheOldAlarmHasLeft: true,
		withinTheWait: true,
		root: rootsAtRest.length,
	});

	// 6. The deadline is the orchestration clock's: walked past the plan's last movement plus the maximum worker wait, with
	// the running worker's lease heartbeat between the steps, the decision is the plan's wait timeout while the armed wake
	// is still the old alarm.
	const runningLeaseTtlMs = attemptOf(SECOND)?.dispatch.executionContract?.worker.profile.leaseTtlMs;
	if (runningLeaseTtlMs === undefined) {
		throw new Error(`${LABEL}: the running step carries no lease TTL`);
	}
	const heartbeatMs = Math.floor(runningLeaseTtlMs / 3);
	const alarmBeforeDeadline = world.timers.armedDelays(WAKE_OWNER);
	const rootsBeforeDeadline = rootRequests().length;
	const clockSteps = Math.ceil(DEFAULT_GOAL_WORKER_WAIT_MS / CLOCK_STEP_MS) + 1;
	for (let step = 0; step < clockSteps && decision().reasonCode === "plan_in_flight"; step++) {
		world.timers.advance(CLOCK_OWNER, CLOCK_STEP_MS);
		world.timers.advance(LEASE_OWNER, heartbeatMs);
	}
	const timedOut = decision();
	expect(
		{ action: timedOut.action, reasonCode: timedOut.reasonCode, message: timedOut.message },
		`${LABEL}: the wait runs out on the orchestration clock that stamped the plan's last movement`,
	).toEqual({ action: "continue", reasonCode: "worker_wait_timeout", message: TIMEOUT_MESSAGE });
	expect(
		world.timers.armedDelays(WAKE_OWNER),
		`${LABEL}: the plan's wake is still the alarm armed before the wait ran out, because nothing fired`,
	).toEqual(alarmBeforeDeadline);
	expect(rootRequests().length, `${LABEL}: the timed-out wait makes no root request of its own`).toBe(
		rootsBeforeDeadline,
	);

	// 7. The deadline joins the still-running attempt for a bounded recheck, without a paid root turn.
	const waitStarted = createBarrier();
	const waitEnded = createBarrier();
	const nextWaitStarted = createBarrier();
	const nextWaitEnded = createBarrier();
	let waitEnd: string | undefined;
	let waitBound: { kind: string; ms: number } | undefined;
	let waitSeq: number | undefined;
	let nextWaitSeq: number | undefined;
	let nextWaitEnd: string | undefined;
	const unsubscribeWait = session.subscribe((event) => {
		if (event.type !== "wait" || event.id !== "objective.running_attempts") return;
		if (event.phase === "start") {
			if (waitSeq === undefined) {
				waitSeq = event.seq;
				waitBound = event.bound;
				waitStarted.release();
			} else {
				nextWaitSeq = event.seq;
				nextWaitStarted.release();
			}
		}
		if (event.phase === "end" && event.seq === waitSeq) {
			waitEnd = event.end?.kind;
			waitEnded.release();
		}
		if (event.phase === "end" && event.seq === nextWaitSeq) {
			nextWaitEnd = event.end?.kind;
			nextWaitEnded.release();
		}
	});
	const wakeMark = world.warnings.length;
	const tokensBeforeDeadline = session.getGoalStateSnapshot()?.tokensUsed;
	const deadlineDelay = world.timers.armedDelays(WAKE_OWNER)[0]!;
	expect(world.timers.advance(WAKE_OWNER, deadlineDelay)).toBe(1);
	await withDeadline(trace, `${LABEL}: recovery wait starts`, waitStarted.promise);
	expect(waitBound).toEqual({ kind: "deadline", ms: EXPIRED_WORKER_RECHECK_MS });
	expect(attemptOf(SECOND)?.status).toBe("running");
	expect(rootRequests().length).toBe(rootsBeforeDeadline);
	expect(session.getGoalStateSnapshot()?.tokensUsed).toBe(tokensBeforeDeadline);
	expect(world.timers.advance("worker-wait", EXPIRED_WORKER_RECHECK_MS)).toBeGreaterThanOrEqual(1);
	await withDeadline(trace, `${LABEL}: recovery wait ends`, waitEnded.promise);
	expect(waitEnd).toBe("timed_out");
	await withDeadline(trace, `${LABEL}: continuation is rearmed`, world.timers.whenArmed(WAKE_OWNER));
	expect(rootRequests().length).toBe(rootsBeforeDeadline);
	expect(session.getGoalStateSnapshot()?.tokensUsed).toBe(tokensBeforeDeadline);
	expect(world.warnings.slice(wakeMark)).toEqual([]);
	expect(world.timers.advance(WAKE_OWNER, world.timers.armedDelays(WAKE_OWNER)[0]!)).toBe(1);
	await withDeadline(trace, `${LABEL}: the rearmed recovery joins the attempt`, nextWaitStarted.promise);
	expect(rootRequests().length).toBe(rootsBeforeDeadline);

	// 8. The real result wakes the plan continuation and reaches the root.
	const rootsBeforeRelease = rootRequests().length;
	const resultTurnEnded = createBarrier();
	const unsubscribeEnd = session.subscribe((event) => {
		if (event.type === "agent_end") resultTurnEnded.release();
	});
	enqueueRoot(
		world,
		planUpdateStep(`${LABEL}-plan-done`, "PLAN_DONE", () => done.release()),
	);
	secondMayReport.release();
	await withDeadline(trace, `${LABEL}: the real terminal releases the wait`, nextWaitEnded.promise);
	expect(nextWaitEnd).toBe("satisfied");
	unsubscribeWait();
	await withDeadline(trace, `${LABEL}: the plan's result reaches the root`, done.promise);
	await withDeadline(trace, `${LABEL}: the result turn ends`, resultTurnEnded.promise);
	unsubscribeEnd();
	// An active goal's armed continuation counts as foreground occupancy; hold it after observing the result.
	expect(persistGoalAction(session, "pause").ok).toBe(true);
	await withDeadline(trace, `${LABEL}: the root is idle again`, session.waitForForegroundIdle());
	expect(
		{ closed: plan().closed?.status, root: rootRequests().slice(rootsBeforeRelease) },
		`${LABEL}: the settled plan closes and its result reaches the root`,
	).toEqual({ closed: "settled", root: [`${ROOT_TRACK}:${LABEL}-plan-done`] });

	// 10. The owner of the plan disposes cleanly.
	expect(await world.disposeSessionInBody(session), `${LABEL}: the plan's owner disposes cleanly`).toBeUndefined();
	trace.mark("root", "j5.plan-goal-wait");
}
