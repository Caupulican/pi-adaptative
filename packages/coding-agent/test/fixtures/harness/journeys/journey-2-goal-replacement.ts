import { FIRST_TURN, NEUTRAL_TURN, ROUTE_JUDGMENTS } from "./journey-2-judgments.ts";
import "../builtin-install.ts";
import { expect } from "vitest";
import { journalSlotOf, readJournal } from "../../../../src/core/cost/semantic-usage-journal.ts";
import { createSessionManagerLedgerPort } from "../../../../src/core/cost/session-ledger-port.ts";
import { persistGoalAction, replaceGoal } from "../../../../src/core/goals/goal-lifecycle.ts";
import { createGoalState } from "../../../../src/core/goals/goal-state.ts";
import { applyGoalAction } from "../../../../src/core/goals/goal-tool-core.ts";
import { appendGoalStateSnapshot } from "../../../../src/core/goals/session-goal-state.ts";
import { ObjectiveExecutionInterruptedError } from "../../../../src/core/objective-execution/current-objective-execution.ts";
import { createBarrier, text } from "../scripted-provider.ts";
import { type HarnessWorld, withDeadline } from "../session-fixture.ts";
import { verifyGoalCancellation } from "./journey-2-goal-cancellation.ts";
import { verifyGoalRetrievalReplacement } from "./journey-2-goal-retrieval-replacement.ts";
import { verifyOwnerGoalIntent } from "./journey-2-owner-goal-intent.ts";
import { verifyStageReplacement } from "./journey-2-stage-replacement.ts";
import { verifyToolHandoffOwnership } from "./journey-2-tool-handoff-ownership.ts";
import { captureSupersededReview, consumeWarning, UNKNOWN_HANDOFF, unknownUsageWarning } from "./shared.ts";

/** Extend journey 2's goal orchestration across a late route judgment and a real goal replacement. */
export async function verifyGoalReplacementDuringRoute(world: HarnessWorld): Promise<void> {
	await verifyStaleRecoveryDuringPreflight(world);
	for (const directReplacement of [false, true]) await verifyReplacementVariant(world, directReplacement);
	await verifyReplacementVariant(world, true, true);
	await verifyGoalRetrievalReplacement(world);
	await verifyStageReplacement(world);
	await verifyGoalCancellation(world);
	await verifyToolHandoffOwnership(world);
	await verifyOwnerGoalIntent(world);
}

/** The prompt adapter must check a recovery after hooks, before taking staged messages or starting the agent. */
async function verifyStaleRecoveryDuringPreflight(world: HarnessWorld): Promise<void> {
	const label = "goal-stale-recovery-preflight";
	const reached = createBarrier();
	const release = createBarrier();
	let hold = true;
	let current = true;
	let admitted = false;
	const { session } = await world.createRootSession("root", {
		agentDir: `${world.agentDir}-${label}`,
		settings: { memorySystem: "okf", autoLearn: { enabled: false } },
		extensionFactories: [
			(pi) => {
				pi.on("before_agent_start", async () => {
					if (!hold) return;
					hold = false;
					reached.release();
					await release.promise;
				});
			},
		],
	});
	await session.bindExtensions({
		uiContext: world.humanInput.ui,
		onError: (error) => {
			throw error.error;
		},
	});
	const pending = `${label}: staged next-turn context`;
	let stale: Promise<void> | undefined;
	try {
		await session.sendCustomMessage(
			{ customType: "recovery-preflight-context", content: pending, display: false },
			{ deliverAs: "nextTurn" },
		);
		const before = world.provider.requests.length;
		const beforeJudgments = world.systemOne.decoded.length;
		expect(session.getGoalStateSnapshot(), `${label}: the auxiliary session has no active goal`).toBeUndefined();
		// This is a direct prompt-admission fence, not a goal continuation that evaluates route or stage judgments.
		world.systemOne.enterPhase(label, {});
		stale = session.prompt("Continue active goal.", {
			internalContextType: "goal_continuation_trigger",
			autoContinueGoal: false,
			assertGoalExecutionCurrent: () => {
				if (!current) throw new ObjectiveExecutionInterruptedError("continuation_changed");
			},
			onGoalExecutionStart: () => {
				admitted = true;
			},
		});
		await withDeadline(world.trace, `${label}: preflight reached`, reached.promise);
		current = false;
		release.release();
		await expect(withDeadline(world.trace, `${label}: stale submission`, stale)).rejects.toMatchObject({
			reason: "continuation_changed",
		});
		expect(admitted).toBe(false);
		expect(world.provider.requests).toHaveLength(before);

		world.systemOne.enterPhase(`${label}-next`, {});
		world.provider.enqueue("root", text(`${label}-next`, "The next turn received its context."));
		await withDeadline(world.trace, `${label}: next turn`, session.prompt("Continue with the retained context."));
		await withDeadline(world.trace, `${label}: foreground idle`, session.waitForForegroundIdle());
		const request = world.provider.requests[before];
		expect(request).toBeDefined();
		expect(JSON.stringify(request?.context.messages).split(pending).length - 1).toBe(1);
		expect(session.getGoalStateSnapshot(), `${label}: the control remains outside a goal`).toBeUndefined();
		expect(
			world.systemOne.decoded
				.slice(beforeJudgments)
				.filter(({ phase }) => phase === label || phase === `${label}-next`),
			`${label}: neither direct prompt requests goal judgments`,
		).toEqual([]);
	} finally {
		release.release();
		if (stale) await stale.catch(() => {});
		expect(await world.disposeSessionInBody(session)).toBeUndefined();
	}
}

async function verifyReplacementVariant(
	world: HarnessWorld,
	directReplacement: boolean,
	holdAtPreflight = false,
): Promise<void> {
	const label = holdAtPreflight
		? "goal-direct-replacement-during-preflight"
		: directReplacement
			? "goal-direct-replacement-during-route"
			: "goal-cancel-start-during-route";
	const agentDir = `${world.agentDir}-${label}`;
	const manager = world.createSessionManager(agentDir);
	const ledger = createSessionManagerLedgerPort(manager);
	const slot = journalSlotOf(ledger.identity());
	if (!slot) throw new Error(`${label}: the replacement witness requires a durable journal`);
	const unresolved = () => readJournal(slot)?.unresolved ?? [];
	const abortsDispatch = world.systemOne.enabled && !holdAtPreflight;
	let cancelledRequest: Awaited<ReturnType<typeof captureSupersededReview>> | undefined;
	const now = new Date().toISOString();
	appendGoalStateSnapshot(
		manager,
		createGoalState({ goalId: `${label}-a`, userGoal: "Inspect the first source boundary.", now }),
	);
	const routeReached = createBarrier();
	const releaseRoute = createBarrier();
	let preflightArmed = false;
	let intercept = false;
	const extensionErrors: string[] = [];
	const { session } = await world.createRootSession("root", {
		agentDir,
		sessionManager: manager,
		settings: { memorySystem: "okf", autoLearn: { enabled: false } },
		extensionFactories: [
			(pi) => {
				pi.on("input", () => {
					if (!intercept) return;
					intercept = false;
					return { action: "handled" };
				});
				pi.on("before_agent_start", async () => {
					if (!preflightArmed) return;
					preflightArmed = false;
					routeReached.release();
					await releaseRoute.promise;
				});
			},
		],
	});
	await session.bindExtensions({
		uiContext: world.humanInput.ui,
		onError: (error) => extensionErrors.push(error.error),
	});
	let oldPass: ReturnType<typeof session.continueGoalOnce> | undefined;
	const failures: unknown[] = [];
	try {
		// Normal-order control also admits A through the real objective certificates before its next route is held.
		world.systemOne.enterPhase(`${label}-a-control`, NEUTRAL_TURN);
		world.provider.enqueue("root", text(`${label}-a-control`, "The first boundary remains under inspection."));
		const first = await withDeadline(
			world.trace,
			`${label}: normal A continuation`,
			session.continueGoalOnce({ maxStallTurns: 3 }),
		);
		expect({ submitted: first.submitted, outcome: first.turnOutcome }).toEqual({
			submitted: true,
			outcome: "completed",
		});
		await withDeadline(world.trace, `${label}: A foreground released`, session.waitForForegroundIdle());
		const beforeRequests = world.provider.requests.length;
		const beforeEntries = manager.getBranch().length;
		const pendingContext = `${label}: retained next-turn evidence`;
		if (world.systemOne.enabled || holdAtPreflight) {
			if (holdAtPreflight) {
				// Accepting input in an extension does not open a foreground model execution.
				intercept = true;
				world.systemOne.enterPhase(`${label}-intercepted-a`, ROUTE_JUDGMENTS);
				const handled = await withDeadline(
					world.trace,
					"extension intercepts the continuation",
					session.continueGoalOnce({ maxStallTurns: 3 }),
				);
				expect(intercept).toBe(false);
				expect(handled.submitted).toBe(false);
				expect(session.getGoalStateSnapshot()?.continuationTurnsUsed).toBe(1);
				expect(world.provider.requests).toHaveLength(beforeRequests);

				await session.sendCustomMessage(
					{ customType: "goal-replacement-context", content: pendingContext, display: false },
					{ deliverAs: "nextTurn" },
				);
				preflightArmed = true;
				// The extension consumed no work, so the unchanged route needs no fresh judgment.
				world.systemOne.enterPhase(`${label}-held-a-preflight`, {});
			} else
				world.systemOne.enterPhase(`${label}-held-a-route`, ROUTE_JUDGMENTS, {
					gate: releaseRoute.promise,
					expect: (request) => {
						expect(
							"completion_plausible" in request.questions,
							`${label}: the held transport is the route judgment`,
						).toBe(true);
						expect(JSON.stringify(request.state), `${label}: the judge reads A's objective`).toContain(
							`${label}-a`,
						);
					},
					onAdmit: () => routeReached.release(),
				});
			oldPass = session.continueGoalOnce({ maxStallTurns: 3 });
			await withDeadline(world.trace, `${label}: A reaches the held production boundary`, routeReached.promise);
		}
		const current = session.getGoalStateSnapshot();
		if (current === undefined) throw new Error(`${label}: no goal A to cancel`);
		expect(current.goalId).toBe(`${label}-a`);
		expect(unresolved(), `${label}: A has no earlier unsettled usage`).toEqual([]);
		const warningMark = world.warnings.length;
		const replacement = {
			goalId: `${label}-b`,
			userGoal: "Inspect the second source boundary.",
			tokenBudget: 50_000,
		};
		const started = directReplacement
			? replaceGoal(replacement, now)
			: (() => {
					const cancelled = persistGoalAction(session, "cancel", now);
					if (!cancelled.ok) throw new Error(cancelled.error);
					return applyGoalAction(cancelled.state, { action: "start", ...replacement }, now);
				})();
		if (!started.ok) throw new Error(started.error);
		session.saveGoalStateSnapshot(started.state);
		const replacementBefore = session.getGoalStateSnapshot();
		expect(replacementBefore?.goalId).toBe(`${label}-b`);
		expect(world.provider.requests, `${label}: replacement needs no provider turn`).toHaveLength(beforeRequests);
		// A held transport request answers from its captured phase. B's script is ready before it
		// settles, so an unintended old turn is observed as a real request rather than an unscripted-I/O failure.
		world.systemOne.enterPhase(`${label}-b-control`, FIRST_TURN);
		const answer = "The second boundary remains under inspection.";
		world.provider.enqueue("root", text(`${label}-b-control`, answer));
		releaseRoute.release();
		if (oldPass !== undefined) {
			const stale = await withDeadline(world.trace, `${label}: late A route settles`, oldPass);
			if (stale.submitted || world.provider.requests.length !== beforeRequests) {
				throw new Error(
					`${label}: stale A executed after replacement; observations=${JSON.stringify({
						submitted: stale.submitted,
						providerRequests: world.provider.requests.length - beforeRequests,
						before: replacementBefore,
						after: session.getGoalStateSnapshot(),
						messages: manager
							.getBranch()
							.slice(beforeEntries)
							.filter((entry) => entry.type === "message"),
					})}`,
				);
			}
			expect(stale.submitted, `${label}: stale A cannot submit a continuation`).toBe(false);
		}
		// Only a route held at the transport was dispatched. Its abort leaves no measured response.
		if (abortsDispatch) {
			cancelledRequest = await captureSupersededReview(world, manager, warningMark);
			expect(cancelledRequest.origin.goalId).toBe(current.goalId);
			expect(cancelledRequest.requestId).toBe(`${cancelledRequest.origin.operationId}:1`);
		}
		expect(unresolved(), `${label}: only an admitted route can leave an accounting obligation`).toEqual(
			cancelledRequest ? [cancelledRequest] : [],
		);
		expect(world.warnings.slice(warningMark), `${label}: no other warning on supersession`).toEqual([]);
		expect(world.provider.requests, `${label}: A's late judgment starts no provider request`).toHaveLength(
			beforeRequests,
		);
		expect(
			session.getGoalStateSnapshot(),
			`${label}: A cannot alter B's goal, budget or continuation counters`,
		).toEqual(replacementBefore);
		expect(
			manager
				.getBranch()
				.slice(beforeEntries)
				.filter((entry) => entry.type === "message"),
			`${label}: stale A adds no user or assistant message`,
		).toEqual([]);

		const control = await withDeadline(
			world.trace,
			`${label}: normal B continuation`,
			session.continueGoalOnce({ maxStallTurns: 3 }),
		);
		expect({ submitted: control.submitted, outcome: control.turnOutcome }).toEqual({
			submitted: true,
			outcome: "completed",
		});
		await withDeadline(world.trace, `${label}: B foreground released`, session.waitForForegroundIdle());
		if (holdAtPreflight) {
			const request = world.provider.requests[beforeRequests];
			expect(request, `${label}: B owns the preserved context request`).toBeDefined();
			expect(
				JSON.stringify(request?.context.messages).split(pendingContext).length - 1,
				`${label}: refused A consumes no next-turn evidence; B receives it once`,
			).toBe(1);
		}
		expect(extensionErrors, `${label}: actual lifecycle hook reports no errors`).toEqual([]);
		expect(world.provider.requests, `${label}: B submits exactly one normal continuation`).toHaveLength(
			beforeRequests + 1,
		);
		expect(session.getGoalStateSnapshot()).toMatchObject({
			goalId: `${label}-b`,
			status: "active",
			tokenBudget: 50_000,
			continuationTurnsUsed: 1,
		});
		expect(
			manager
				.getBranch()
				.filter(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.content.some((block) => block.type === "text" && block.text === answer),
				),
			`${label}: B's final response is durable once`,
		).toHaveLength(1);
	} catch (error) {
		failures.push(error);
	} finally {
		releaseRoute.release();
		if (oldPass !== undefined) {
			try {
				await withDeadline(world.trace, `${label}: released route physically settles`, oldPass);
			} catch (error) {
				if (!failures.includes(error)) failures.push(error);
			}
		}
		try {
			const disposalMark = world.warnings.length;
			expect(await world.disposeSessionInBody(session), `${label}: root disposes without held work`).toBeUndefined();
			consumeWarning(world, disposalMark, UNKNOWN_HANDOFF, abortsDispatch ? 1 : 0);
			expect(unresolved(), `${label}: B and disposal preserve A's exact accounting identity`).toEqual(
				cancelledRequest ? [cancelledRequest] : [],
			);
			if (cancelledRequest) {
				consumeWarning(world, disposalMark, unknownUsageWarning(cancelledRequest.requestId), 0);
				expect(ledger.findCanonical(cancelledRequest.requestId)).toBeUndefined();
			}
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) throw new AggregateError(failures, `${label}: invariant and cleanup failures`);
	world.trace.mark("root", label);
}
