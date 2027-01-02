import "./setup-tool-catalog.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createEmptyUsage } from "@caupulican/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { requirementKey } from "../src/core/goals/goal-acceptance.ts";
import { EXPIRED_WORKER_RECHECK_MS } from "../src/core/goals/goal-continuation-defaults.ts";
import { goalEvidenceHasRoom, MAX_GOAL_EVIDENCE } from "../src/core/goals/goal-evidence-ledger.ts";
import { buildGoalRuntimeSnapshot } from "../src/core/goals/goal-runtime-snapshot.ts";
import { GoalSessionController, type GoalSessionControllerDeps } from "../src/core/goals/goal-session-controller.ts";
import { clearSessionGoal, saveSessionGoal } from "../src/core/goals/goal-snapshot-admission.ts";
import { applyGoalEvent, createGoalState, type GoalState } from "../src/core/goals/goal-state.ts";
import { applyGoalAction } from "../src/core/goals/goal-tool-core.ts";
import { proveRequirementChecks, recordHostRequirementCheckProof } from "../src/core/goals/prove-requirement-checks.ts";
import {
	appendGoalClearedSnapshot,
	appendGoalStateSnapshot,
	GOAL_STATE_CUSTOM_TYPE,
	getLatestGoalStateSnapshot,
	goalIdentityConflict,
	hasRecordedGoalEvidence,
} from "../src/core/goals/session-goal-state.ts";
import { acceptedWorkerEvidenceId } from "../src/core/goals/worker-requirement-evidence.ts";
import { GoalExecutionCustody } from "../src/core/objective-execution/current-objective-execution.ts";
import { ObjectiveExecutionController } from "../src/core/objective-execution/objective-execution-controller.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import { SYSTEM_TIMER_SOURCE } from "../src/core/util/timer-port.ts";
import { encodeSessionEntry } from "../src/kernel/session/lifecycle-ledger.ts";
import {
	captureSessionAppendIdentity,
	captureSessionAppendWriteIdentity,
	SessionAppendUncertainError,
} from "../src/kernel/session/session-append-receipt.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { runtimeFixture } from "./fixtures/session-runtime.ts";

const now = "2026-11-26T12:00:00.000Z";
const passed = { passed: true, exitCode: 0, output: "ready", reason: "The service responded." };
const failed = { passed: false, exitCode: 1, output: "unavailable", reason: "The service did not respond." };

function checkedGoal(requirements = 1): GoalState {
	let state = createGoalState({ goalId: "retention", userGoal: "Observe readiness", now });
	for (let index = 0; index < requirements; index++) {
		state = applyGoalEvent(state, {
			type: "add_requirement",
			id: `ready-${index}`,
			text: `Observe service ${index} readiness`,
			check: { command: `read-service-${index}` },
			now,
		});
	}
	return state;
}

function withFullOrdinaryEvidence(state: GoalState): GoalState {
	return {
		...state,
		evidence: [
			...state.evidence,
			...Array.from({ length: MAX_GOAL_EVIDENCE }, (_, index) => ({
				id: `ordinary-${index}`,
				kind: "file" as const,
				summary: `Artifact ${index}`,
				uri: `artifact-${index}.json`,
				verified: true,
				createdAt: now,
			})),
		],
	};
}

function goalController(
	manager: SessionManager,
	synchronizeGoalState: () => void,
	prompt: GoalSessionControllerDeps["prompt"] = async () => {},
	objective?: ObjectiveExecutionController,
	runtimeFacts: GoalSessionControllerDeps["runtimeFacts"] = () => ({}),
	timers: GoalSessionControllerDeps["timers"] = SYSTEM_TIMER_SOURCE,
	waitForObjectiveWorkers: GoalSessionControllerDeps["waitForObjectiveWorkers"] = async () => undefined,
	mode?: "legacy_goal" | "objective_shadow" | "objective_primary",
) {
	const controller = new GoalSessionController({
		getSessionManager: () => manager,
		getObjectiveExecutionController: () => objective,
		getExecutionLoopMode: () => mode ?? (objective ? "objective_primary" : "legacy_goal"),
		timers,
		getModel: () => undefined,
		runtimeFacts,
		waitForObjectiveWorkers,
		getOwnerEvidence: () => {
			throw new Error("Unexpected owner evidence access");
		},
		synchronizeGoalState,
		scheduleGoalAutoContinueFromIdle: vi.fn(),
		prompt: async (text, options) => {
			try {
				await prompt(text, options);
			} finally {
				controller.endSubmissionExecution(1);
			}
		},
		getForegroundSubmissionEpoch: () => 1,
		emitWarning: vi.fn(),
	});
	return controller;
}

function reply(input: number, spend: number): AssistantMessage {
	const usage = createEmptyUsage();
	usage.input = usage.totalTokens = input;
	usage.cost.total = spend;
	return {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		stopReason: "stop",
		usage,
		timestamp: 1,
	};
}

it.each([false, true])("settles a response exactly once when the journal throws (published=%s)", (published) => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const goal = checkedGoal();
	appendGoalStateSnapshot(manager, goal);
	const controller = goalController(manager, vi.fn());
	controller.beginExecution(goal.goalId);
	const append = manager.appendCustomEntry.bind(manager);
	vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce((type, data) => {
		if (published) append(type, data);
		throw new Error("write interrupted");
	});
	expect(() => controller.recordExecutionUsage(reply(12, 0.75))).toThrow("write interrupted");
	controller.endSubmissionExecution(1);
	expect(controller.getState()).toMatchObject({ tokensUsed: 12, continuationSpendUsd: 0.75 });
});

it.each(["absent", "published", "teardown", "rollback", "candidate rollback"])(
	"settles the completed goal's final response across actual session replacement (%s)",
	async (outcome) => {
		const directory = mkdtempSync(join(tmpdir(), "pi-goal-reopen-"));
		const roots = ownerSessionStorageRoots(directory);
		const manager = SessionManager.create(directory, roots);
		const goal = checkedGoal();
		appendGoalStateSnapshot(manager, goal);
		function loseFinalUsage(view: SessionManager) {
			const controller = goalController(view, vi.fn());
			controller.beginExecution(goal.goalId);
			const parentId = appendGoalStateSnapshot(
				view,
				applyGoalEvent(goal, { type: "complete_goal_manually", now }),
				goal,
			);
			view.flushBufferedEntries();
			const append = view.appendCustomEntry.bind(view);
			vi.spyOn(view, "appendCustomEntry").mockImplementationOnce((customType, data) => {
				const entry =
					outcome === "published"
						? view.getEntry(append(customType, data))!
						: { type: "custom" as const, id: "missing", parentId, timestamp: now, customType, data };
				const identity = captureSessionAppendIdentity(view.getSessionId(), view.getSessionFile(), [entry]);
				throw new SessionAppendUncertainError(
					captureSessionAppendWriteIdentity(identity, [encodeSessionEntry(entry)]),
					new Error("lost receipt"),
				);
			});
			const fence = vi.spyOn(view, "isPersistenceStateUncertain").mockReturnValue(true);
			expect(() => controller.recordExecutionUsage(reply(12, 0.75))).toThrow(SessionAppendUncertainError);
			controller.endSubmissionExecution(1);
			fence.mockRestore();
		}
		const activate = vi.fn(async () => {});
		const { runtime, resource } = runtimeFixture(activate, manager);
		try {
			manager.flushBufferedEntries();
			const file = manager.getSessionFile()!;
			if (outcome !== "candidate rollback") loseFinalUsage(manager);
			if (outcome !== "absent" && outcome !== "published") {
				const phase = outcome === "teardown" ? "teardown" : "activation";
				const error = new Error(phase);
				if (outcome === "teardown") resource.stop.mockRejectedValueOnce(error);
				if (outcome === "rollback") activate.mockRejectedValueOnce(error);
				await expect(
					runtime.switchSession(file, {
						beforeSessionResourcesStart: () => {
							loseFinalUsage(runtime.sessionManager);
							throw error;
						},
					}),
				).rejects.toMatchObject({ phase, recovered: true, transitionError: error });
				expect(runtime.sessionManager).toBe(manager);
			} else {
				await runtime.newSession();
				await runtime.switchSession(file);
				expect(runtime.sessionManager).not.toBe(manager);
			}
			for (const view of [runtime.sessionManager, SessionManager.open(file, roots)]) {
				expect(getLatestGoalStateSnapshot(view)).toMatchObject({
					status: "completed",
					tokensUsed: 12,
					continuationSpendUsd: 0.75,
				});
			}
		} finally {
			await runtime.dispose();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it.each(["absent", "present", "conflicting"])(
	"reconciles an uncertain usage append only after reopening (%s)",
	(outcome) => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const goal = checkedGoal();
		const parentId = appendGoalStateSnapshot(manager, goal);
		const controller = goalController(manager, vi.fn());
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
		try {
			controller.beginExecution(goal.goalId);
			const append = manager.appendCustomEntry.bind(manager);
			const fenced = vi.spyOn(manager, "isPersistenceStateUncertain").mockReturnValue(true);
			const saves = vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce((customType, data) => {
				const entry =
					outcome === "absent"
						? { type: "custom" as const, id: "missing", parentId, timestamp: now, customType, data }
						: manager.getEntry(append(customType, data))!;
				const identity = captureSessionAppendIdentity(manager.getSessionId(), manager.getSessionFile(), [entry]);
				throw new SessionAppendUncertainError(
					captureSessionAppendWriteIdentity(identity, [
						outcome === "conflicting" ? "{}" : encodeSessionEntry(entry),
					]),
					new Error("lost receipt"),
				);
			});
			expect(() => controller.recordExecutionUsage(reply(12, 0.75))).toThrow(SessionAppendUncertainError);
			controller.endSubmissionExecution(1);
			expect(() => controller.beginExecution(goal.goalId)).toThrow(SessionAppendUncertainError);
			expect(saves).toHaveBeenCalledTimes(1);
			fenced.mockReturnValue(false);
			if (outcome === "conflicting") {
				expect(() => controller.beginExecution(goal.goalId)).toThrow(SessionAppendUncertainError);
				expect(saves).toHaveBeenCalledTimes(1);
				return;
			}
			controller.beginExecution(goal.goalId);
			controller.recordExecutionUsage(reply(2, 0.25));
			controller.endSubmissionExecution(1);
			expect(controller.getState()).toMatchObject({ tokensUsed: 14, continuationSpendUsd: 1 });
		} finally {
			clock.mockRestore();
		}
	},
);

it.each([false, true])(
	"retains usage on its original branch after a failed save (navigated before release=%s)",
	(navigated) => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const goal = checkedGoal();
		const fork = appendGoalStateSnapshot(manager, goal);
		const controller = goalController(manager, vi.fn());
		const nowMs = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(nowMs);
		try {
			controller.beginExecution(goal.goalId);
			const original = manager.appendCustomEntry("first branch", {});
			clock.mockReturnValue(nowMs + 70);
			const blocked = vi.spyOn(manager, "appendCustomEntry").mockImplementation(() => {
				throw new Error("disk unavailable");
			});
			expect(() => controller.recordExecutionUsage(reply(12, 0.75))).toThrow("disk unavailable");
			if (navigated) {
				blocked.mockRestore();
				manager.branch(fork);
			}
			controller.endSubmissionExecution(1);
			if (!navigated) {
				blocked.mockRestore();
				manager.branch(fork);
			}
			manager.appendCustomEntry("sibling", {});
			controller.beginExecution(goal.goalId);
			controller.recordExecutionUsage(reply(5, 0.25));
			controller.endSubmissionExecution(1);
			expect(controller.getState()).toMatchObject({
				tokensUsed: 5,
				continuationSpendUsd: 0.25,
				continuationWallClockMs: 0,
			});
			manager.branch(original);
			controller.beginExecution(goal.goalId);
			controller.recordExecutionUsage(reply(2, 0.25));
			controller.endSubmissionExecution(1);
			expect(controller.getState()).toMatchObject({
				tokensUsed: 14,
				continuationSpendUsd: 1,
				continuationWallClockMs: 70,
			});
		} finally {
			clock.mockRestore();
		}
	},
);

it.each([false, true])(
	"charges direct one-shot and bounded continuations only after preflight (accepted=%s)",
	async (accepted) => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		appendGoalStateSnapshot(manager, checkedGoal());
		const controller = goalController(manager, vi.fn(), async (_text, options) => {
			if (accepted) {
				controller.beginExecution(options?.goalExecutionId);
				options?.onGoalExecutionStart?.();
			}
			options?.preflightResult?.(accepted);
		});
		const once = await controller.continueOnce({ maxStallTurns: 3 });
		expect(once.submitted).toBe(accepted);
		expect(controller.getState()?.continuationTurnsUsed ?? 0).toBe(Number(accepted));
		const result = await controller.continueLoop({ maxTurns: 1, maxStallTurns: 3 });
		expect(result.turnsSubmitted).toBe(Number(accepted));
		expect(getLatestGoalStateSnapshot(manager)?.continuationTurnsUsed ?? 0).toBe(accepted ? 2 : 0);
	},
);

it.each(["pause", "edit", "intercept"] as const)(
	"prevents a stale direct turn during preflight (%s)",
	async (event) => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const goal = checkedGoal();
		appendGoalStateSnapshot(manager, goal);
		const controller = goalController(manager, vi.fn(), async (_text, options) => {
			if (event === "intercept") {
				// An unrelated foreground submission is live while an extension takes this input.
				controller.beginExecution(undefined);
				options?.preflightResult?.(true);
				return;
			}
			controller.saveState(
				applyGoalEvent(
					goal,
					event === "pause" ? { type: "pause_goal", now } : { type: "edit_goal", userGoal: "Updated", now },
				),
			);
			expect(options?.signal?.aborted).toBe(true);
			if (event === "pause") expect(() => controller.beginExecution(goal.goalId)).toThrow(/goal_changed/);
			options?.preflightResult?.(false);
		});
		expect((await controller.continueOnce({ maxStallTurns: 3 })).submitted).toBe(false);
		expect(controller.getState()?.continuationTurnsUsed ?? 0).toBe(0);
	},
);

it.each([false, true])(
	"settles a direct one-shot provider error once against its execution (edited=%s)",
	async (edited) => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const goal = checkedGoal();
		appendGoalStateSnapshot(manager, goal);
		const controller = goalController(manager, vi.fn(), async (_text, options) => {
			controller.beginExecution(options?.goalExecutionId);
			options?.onGoalExecutionStart?.();
			if (edited) controller.saveState(applyGoalEvent(goal, { type: "edit_goal", userGoal: "Updated", now }));
			manager.appendMessage({ ...reply(0, 0), stopReason: "error", errorMessage: "fixture failure" });
		});
		await expect(controller.continueOnce({ maxStallTurns: 3 })).resolves.toMatchObject({
			submitted: true,
			turnOutcome: "errored",
			turnError: "fixture failure",
		});
		expect(controller.getState()).toMatchObject({ status: edited ? "active" : "blocked", continuationTurnsUsed: 1 });
	},
);

it.each(["tool", "external"] as const)("follows only the foreground's own requirement edits (%s)", async (author) => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const goal = checkedGoal();
	appendGoalStateSnapshot(manager, goal);
	const controller = goalController(manager, vi.fn(), async (_text, options) => {
		controller.beginExecution(options?.goalExecutionId);
		options?.onGoalExecutionStart?.();
		const next = applyGoalEvent(goal, {
			type: "set_requirement_check",
			id: "ready-0",
			check: { command: "new check" },
			now,
		});
		if (author === "tool") controller.saveToolState(next);
		else controller.saveState(next);
		expect(options?.signal?.aborted).toBe(author === "external");
	});
	const competing = controller.executionCustody.openForeground(goal);
	await controller.continueOnce({ maxStallTurns: 3 });
	expect(competing.signal.aborted).toBe(true);
	expect(controller.getState()?.continuationTurnsUsed).toBe(1);
});

it("does not bill a preparation error or a turn that changed branches", async () => {
	for (const navigated of [false, true]) {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const entry = appendGoalStateSnapshot(manager, checkedGoal());
		const controller = goalController(manager, vi.fn(), async (_text, options) => {
			if (!navigated) throw new Error("preparation failed");
			controller.beginExecution(options?.goalExecutionId);
			options?.onGoalExecutionStart?.();
			manager.appendCustomEntry("turn", {});
			manager.branch(entry);
		});
		const work = controller.continueLoop({ maxTurns: 1, maxStallTurns: 3 });
		if (navigated) await expect(work).resolves.toMatchObject({ stopReason: "continuation_not_allowed" });
		else await expect(work).rejects.toThrow("preparation failed");
		expect(controller.getState()?.continuationTurnsUsed ?? 0).toBe(0);
	}
});

it.each([
	["legacy", "fresh"],
	["legacy", "expired-rebind"],
	["legacy", "new-attempt"],
	["timeout-route", "fresh"],
	["timeout-route", "expired-rebind"],
	["independent-route", "fresh"],
	["independent-route", "new-attempt"],
] as const)(
	"retires a resolved worker timeout and preserves independent route scope (%s, transition=%s)",
	async (mode, transition) => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const original = applyGoalEvent(checkedGoal(), {
			type: "dispatch_worker",
			id: "ready-0",
			instructions: "Measure",
			laneId: "old-lane",
			now: "2000-01-01T00:00:00Z",
		});
		appendGoalStateSnapshot(manager, original);
		let laneId = "old-lane";
		let attemptId = "attempt-1";
		const objective =
			mode === "legacy"
				? undefined
				: new ObjectiveExecutionController({
						runtime: { reconcileObjective: async () => emptyProjection() },
					});
		const controller = goalController(
			manager,
			vi.fn(),
			async (_text, options) => {
				controller.beginExecution(options?.goalExecutionId);
				options?.onGoalExecutionStart?.();
				const admitted = controller.getGoalTurnContext();
				expect(admitted?.decision).toMatchObject({
					reasonCode: "worker_wait_timeout",
					timedOutRequirementIds: ["ready-0"],
				});
				expect(controller.getGoalTurnContext()).toBe(admitted);
				if (transition === "new-attempt") {
					attemptId = "attempt-2";
				} else {
					laneId = "new-lane";
					controller.saveToolState(
						applyGoalEvent(controller.getState()!, {
							type: "dispatch_worker",
							id: "ready-0",
							instructions: "Measure again",
							laneId,
							now: transition === "fresh" ? new Date().toISOString() : "2000-01-01T00:00:00Z",
						}),
					);
				}
				expect(controller.getRuntimeSnapshot({ maxStallTurns: 3 }).continuation.reasonCode).toBe(
					transition === "fresh" ? "worker_in_flight" : "worker_wait_timeout",
				);
				const afterRebind = controller.getGoalTurnContext();
				if (mode === "independent-route") {
					expect(afterRebind?.route).toMatchObject({
						route: "deterministic_test",
						target_requirement_ids: ["ready-0"],
					});
					expect(afterRebind?.decision).toBeUndefined();
				} else expect(afterRebind).toBeUndefined();
				expect(controller.getGoalTurnContext()).toBe(afterRebind);
				// A later expired attempt for the same requirement cannot resurrect this pass's old instruction.
				laneId = "old-lane";
				attemptId = "attempt-1";
				controller.saveToolState(
					applyGoalEvent(controller.getState()!, {
						type: "dispatch_worker",
						id: "ready-0",
						instructions: "Retry",
						laneId,
						now: "2000-01-01T00:00:00Z",
					}),
				);
				expect(controller.getRuntimeSnapshot({ maxStallTurns: 3 }).continuation.reasonCode).toBe(
					"worker_wait_timeout",
				);
				expect(controller.getGoalTurnContext()).toBe(afterRebind);
			},
			objective,
			() => ({ laneRecords: [{ laneId, attemptId, type: "worker", status: "running", goalId: "retention" }] }),
		);
		if (objective) {
			vi.spyOn(objective, "runCycles").mockImplementation(async (objective_id, _count, signal) => {
				await controller.objectiveRootExecutor().execute(
					{
						schema_version: "1.0",
						cycle_id: "cycle",
						objective_id,
						route: mode === "timeout-route" ? "replan" : "deterministic_test",
						reason_codes: [mode === "timeout-route" ? "worker_wait_timeout" : "same_lane_verification_required"],
						target_requirement_ids: ["ready-0"],
					},
					signal,
				);
				return undefined;
			});
		}
		expect((await controller.continueOnce({ maxStallTurns: 3 })).submitted).toBe(true);
		expect(controller.getGoalTurnContext()).toBeUndefined();
	},
);

it("retires an admitted goal instruction on owner steering before the turn ends", async () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	appendGoalStateSnapshot(manager, checkedGoal());
	const controller = goalController(manager, vi.fn(), async (_text, options) => {
		controller.beginExecution(options?.goalExecutionId);
		options?.onGoalExecutionStart?.();
		const admitted = controller.getGoalTurnContext();
		expect(admitted).toBeDefined();
		expect(controller.getGoalTurnContext()).toBe(admitted);
		controller.noteUserMessageRead();
		expect(controller.getGoalTurnContext()).toBeUndefined();
	});
	expect((await controller.continueOnce({ maxStallTurns: 3 })).submitted).toBe(true);
	expect(controller.getGoalTurnContext()).toBeUndefined();
});

function timeoutRecoveryFixture(
	mode: "legacy" | "shadow" | "primary",
	outcome: "completed" | "interrupted" | "steered" | "unadmitted" | "independent" = "completed",
	duringPreparation?: "settled" | "replaced",
	settings?: {
		runtime: () => ReturnType<typeof emptyProjection>;
		wait: GoalSessionControllerDeps["waitForObjectiveWorkers"];
		beforeAssert?: () => void;
	},
) {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const goal = applyGoalEvent(checkedGoal(), {
		type: "dispatch_worker",
		id: "ready-0",
		instructions: "Measure",
		laneId: "lane",
		now: "2000-01-01T00:00:00Z",
	});
	appendGoalStateSnapshot(manager, goal);
	let time = Date.parse("2026-01-01T00:00:00Z");
	let attemptId = "attempt-1";
	let live = true;
	let calls = 0;
	const objective =
		mode === "primary"
			? new ObjectiveExecutionController({
					runtime: { reconcileObjective: async () => emptyProjection() },
				})
			: undefined;
	const timers: GoalSessionControllerDeps["timers"] = {
		...SYSTEM_TIMER_SOURCE,
		port: (owner) =>
			owner === "goal-continuation"
				? { ...SYSTEM_TIMER_SOURCE.port(owner), now: () => time }
				: SYSTEM_TIMER_SOURCE.port(owner),
	};
	const controller = goalController(
		manager,
		vi.fn(),
		async (_text, options) => {
			calls++;
			if (outcome === "unadmitted") return;
			if (duringPreparation === "settled") live = false;
			if (duringPreparation === "replaced") attemptId = "attempt-2";
			settings?.beforeAssert?.();
			options?.assertGoalExecutionCurrent?.();
			controller.beginExecution(options?.goalExecutionId);
			options?.onGoalExecutionStart?.();
			if (outcome === "steered") controller.noteUserMessageRead();
			const message = reply(0, 0);
			manager.appendMessage(outcome === "interrupted" ? { ...message, stopReason: "aborted" } : message);
		},
		objective,
		() => ({
			...(settings ? { taskRuntime: settings.runtime() } : {}),
			laneRecords: live
				? [{ laneId: "lane", attemptId, type: "worker", status: "running", goalId: goal.goalId }]
				: [],
		}),
		timers,
		settings?.wait,
		mode === "shadow" ? "objective_shadow" : undefined,
	);
	if (objective) {
		vi.spyOn(objective, "runCycles").mockImplementation(async (objective_id, _count, signal) => {
			await controller.objectiveRootExecutor().execute(
				{
					schema_version: "1.0",
					cycle_id: "cycle",
					objective_id,
					route: outcome === "independent" ? "deterministic_test" : "replan",
					reason_codes: [outcome === "independent" ? "same_lane_verification_required" : "worker_wait_timeout"],
					target_requirement_ids: ["ready-0"],
				},
				signal,
			);
			return undefined;
		});
	}
	return {
		controller,
		goal,
		calls: () => calls,
		advance: (ms: number) => {
			time += ms;
		},
		changeAttempt: () => {
			attemptId = "attempt-2";
		},
	};
}

it.each(["legacy", "primary"] as const)(
	"declines obsolete timeout recovery before billing a turn (%s)",
	async (mode) => {
		for (const change of ["settled", "replaced"] as const) {
			const f = timeoutRecoveryFixture(mode, "completed", change);
			const result = await f.controller.continueOnce({ maxStallTurns: 3 });
			expect(f.calls()).toBe(1);
			expect(result.submitted).toBe(false);
			expect(result.turnOutcome).toBeUndefined();
			expect(f.controller.getState()?.continuationTurnsUsed ?? 0).toBe(0);
			expect(f.controller.getGoalTurnContext()).toBeUndefined();
			if (change === "settled") expect(result.snapshot.continuation.reasonCode).not.toBe("worker_wait_timeout");
			else expect(result.snapshot.continuation.timeoutIdentity?.workers[0]?.attemptId).toBe("attempt-2");
		}
	},
);

function recoveryAttempts() {
	const runtime = emptyProjection();
	runtime.tasks = {
		own: { task: { taskId: "own", objectiveId: "goal:retention", status: "running" }, attemptIds: ["attempt-1"] },
		foreign: {
			task: { taskId: "foreign", objectiveId: "goal:other", status: "running" },
			attemptIds: ["foreign-attempt"],
		},
	} as never;
	runtime.attempts = {
		"attempt-1": { attemptId: "attempt-1", taskId: "own", status: "running", checkpointIds: [], dispatch: {} },
		"foreign-attempt": {
			attemptId: "foreign-attempt",
			taskId: "foreign",
			status: "running",
			checkpointIds: [],
			dispatch: {},
		},
	} as never;
	return runtime;
}

it.each(["legacy", "shadow"] as const)(
	"joins live objective and foreign work before direct timeout recovery (%s)",
	async (mode) => {
		const runtime = recoveryAttempts();
		const wait = vi.fn<GoalSessionControllerDeps["waitForObjectiveWorkers"]>(async () => ({ kind: "timed_out" }));
		const f = timeoutRecoveryFixture(mode, "completed", undefined, { runtime: () => runtime, wait });
		const result = await f.controller.continueOnce({ maxStallTurns: 3 });
		expect(wait).toHaveBeenCalledOnce();
		expect(wait.mock.calls[0]?.[0]).toMatchObject({
			recovery: true,
			inFlightAttempts: [
				expect.objectContaining({ attemptId: "attempt-1" }),
				expect.objectContaining({ attemptId: "foreign-attempt" }),
			],
		});
		expect(result.submitted).toBe(false);
		expect(f.calls()).toBe(0);
		expect(f.controller.getState()?.continuationTurnsUsed ?? 0).toBe(0);
	},
);

it("does not join a foreign attempt whose authority is read-only", async () => {
	const runtime = recoveryAttempts();
	runtime.attempts = {
		"foreign-attempt": {
			...runtime.attempts["foreign-attempt"]!,
			grant: { capabilities: [], allowedTools: [], writePaths: [] } as never,
		},
	};
	const wait = vi.fn<GoalSessionControllerDeps["waitForObjectiveWorkers"]>();
	const f = timeoutRecoveryFixture("legacy", "completed", undefined, { runtime: () => runtime, wait });
	expect((await f.controller.continueOnce({ maxStallTurns: 3 })).submitted).toBe(true);
	expect(wait).not.toHaveBeenCalled();
	expect(f.calls()).toBe(1);
});

it.each(["legacy", "primary"] as const)(
	"rejects timeout recovery when work appears during prompt preparation (%s)",
	async (mode) => {
		let runtime = emptyProjection();
		const wait = vi.fn<GoalSessionControllerDeps["waitForObjectiveWorkers"]>();
		const f = timeoutRecoveryFixture(mode, "completed", undefined, {
			runtime: () => runtime,
			wait,
			beforeAssert: () => {
				runtime = recoveryAttempts();
			},
		});
		const result = await f.controller.continueOnce({ maxStallTurns: 3 });
		expect(result.submitted).toBe(false);
		expect(f.calls()).toBe(1);
		expect(wait).not.toHaveBeenCalled();
		expect(f.controller.getState()?.continuationTurnsUsed ?? 0).toBe(0);
	},
);

it("admits independent verification even when the expired worker settles during preparation", async () => {
	const f = timeoutRecoveryFixture("primary", "independent", "settled");
	expect((await f.controller.continueOnce({ maxStallTurns: 3 })).submitted).toBe(true);
	expect(f.controller.getState()?.continuationTurnsUsed).toBe(1);
});

it.each(["legacy", "primary"] as const)("waits at one fixed deadline after a timeout recovery (%s)", async (mode) => {
	const f = timeoutRecoveryFixture(mode);
	expect((await f.controller.continueOnce({ maxStallTurns: 3 })).submitted).toBe(true);
	const waiting = f.controller.getRuntimeSnapshot({ maxStallTurns: 3 }).continuation;
	expect(waiting).toMatchObject({ action: "waiting", reasonCode: "worker_recovery_backoff" });
	const deadline = waiting.resumeAt;
	expect(deadline).toBe(new Date(Date.parse("2026-01-01T00:00:00Z") + EXPIRED_WORKER_RECHECK_MS).toISOString());
	f.advance(EXPIRED_WORKER_RECHECK_MS / 2);
	f.controller.recordContinuationTelemetry({ turns: 1, wallClockMs: 20 });
	expect(f.controller.getRuntimeSnapshot({ maxStallTurns: 3 }).continuation).toMatchObject({
		action: "waiting",
		resumeAt: deadline,
	});
	expect((await f.controller.continueOnce({ maxStallTurns: 3 })).submitted).toBe(false);
	expect(f.calls()).toBe(1);
	f.advance(EXPIRED_WORKER_RECHECK_MS / 2);
	expect(f.controller.getRuntimeSnapshot({ maxStallTurns: 3 }).continuation.reasonCode).toBe("worker_wait_timeout");
});

it.each(["legacy", "primary"] as const)(
	"releases the recovery wait for a new attempt or trusted evidence (%s)",
	async (mode) => {
		for (const change of ["attempt", "evidence"] as const) {
			const f = timeoutRecoveryFixture(mode);
			await f.controller.continueOnce({ maxStallTurns: 3 });
			expect(f.controller.getRuntimeSnapshot({ maxStallTurns: 3 }).continuation.reasonCode).toBe(
				"worker_recovery_backoff",
			);
			if (change === "attempt") f.changeAttempt();
			else {
				f.controller.saveState(
					applyGoalEvent(f.controller.getState()!, {
						type: "add_evidence",
						id: "unverified",
						kind: "file",
						summary: "Unverified claim",
						now,
					}),
				);
				expect(f.controller.getRuntimeSnapshot({ maxStallTurns: 3 }).continuation.reasonCode).toBe(
					"worker_recovery_backoff",
				);
				f.controller.saveState(
					applyGoalEvent(f.controller.getState()!, {
						type: "add_evidence",
						id: "host-check",
						kind: "check",
						summary: "New host measurement",
						verified: true,
						directHostCheck: true,
						now,
					}),
				);
			}
			expect(f.controller.getRuntimeSnapshot({ maxStallTurns: 3 }).continuation.reasonCode).toBe(
				"worker_wait_timeout",
			);
		}
	},
);

it.each([
	["legacy", "interrupted"],
	["legacy", "steered"],
	["legacy", "unadmitted"],
	["primary", "interrupted"],
	["primary", "steered"],
	["primary", "unadmitted"],
	["primary", "independent"],
] as const)("does not defer after an %s %s turn", async (mode, outcome) => {
	const f = timeoutRecoveryFixture(mode, outcome);
	const result = await f.controller.continueOnce({ maxStallTurns: 3 });
	expect(result.submitted).toBe(outcome !== "unadmitted");
	if (outcome === "interrupted") expect(result.turnOutcome).toBe("interrupted");
	expect(f.calls()).toBe(1);
	expect(f.controller.getRuntimeSnapshot({ maxStallTurns: 3 }).continuation.reasonCode).toBe("worker_wait_timeout");
});

it("keeps a concurrent no-root route from claiming a different cycle's admission", async () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	appendGoalStateSnapshot(manager, checkedGoal());
	const objective = new ObjectiveExecutionController({
		runtime: { reconcileObjective: async () => emptyProjection() },
	});
	const controller = goalController(
		manager,
		vi.fn(),
		async (_text, options) => {
			controller.beginExecution(options?.goalExecutionId);
			options?.onGoalExecutionStart?.();
		},
		objective,
	);
	const waiting = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.spyOn(objective, "runCycles")
		.mockImplementationOnce(async () => {
			waiting.resolve();
			await release.promise;
			return undefined;
		})
		.mockImplementationOnce(async (objective_id, _count, signal) => {
			await controller
				.objectiveRootExecutor()
				.execute(
					{ schema_version: "1.0", cycle_id: "solo", objective_id, route: "retrieve", reason_codes: [] },
					signal,
				);
			return undefined;
		});
	const first = controller.continueOnce({ maxStallTurns: 3 });
	await waiting.promise;
	try {
		expect((await controller.continueOnce({ maxStallTurns: 3 })).submitted).toBe(true);
	} finally {
		release.resolve();
	}
	expect((await first).submitted).toBe(false);
	expect(controller.getState()?.continuationTurnsUsed).toBe(1);
});

it.each([false, true])(
	"applies a late continuation failure only to its admitted execution (edited=%s)",
	async (edited) => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const goal = createGoalState({ goalId: "ongoing", userGoal: "Original request", now });
		appendGoalStateSnapshot(manager, goal);
		const error = new Error("late turn failure");
		const controller = goalController(manager, vi.fn(), async (_text, options) => {
			controller.beginExecution(options?.goalExecutionId);
			options?.onGoalExecutionStart?.();
			if (edited)
				appendGoalStateSnapshot(
					manager,
					applyGoalEvent(goal, { type: "edit_goal", userGoal: "Edited request", now }),
					goal,
				);
			throw error;
		});
		await expect(controller.continueLoop({ maxStallTurns: 3, maxTurns: 1 })).rejects.toBe(error);
		expect(controller.getState()).toMatchObject({
			userGoal: edited ? "Edited request" : "Original request",
			status: edited ? "active" : "blocked",
			continuationTurnsUsed: 1,
		});
	},
);

describe("goal check evidence retention", () => {
	it.each([
		"different creation time",
		"same clock after clear",
		"same clock after completion",
		"higher revision after completion",
	])("recognizes historical ID reuse on restore (%s)", (variant) => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const state = checkedGoal();
		const original = manager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, { version: 1, state });
		const terminal = variant.endsWith("after completion")
			? appendGoalStateSnapshot(manager, applyGoalEvent(state, { type: "complete_goal_manually", now }), state)
			: appendGoalClearedSnapshot(manager, state, now);
		manager.branch(original);
		manager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, { version: 2, kind: "checkpoint", state });
		expect(goalIdentityConflict(manager, state)).toBeUndefined();
		manager.branch(terminal);
		let next = createGoalState({
			goalId: state.goalId,
			userGoal: "Different work",
			now: variant === "different creation time" ? "2026-11-27T12:00:00.000Z" : now,
		});
		if (variant === "higher revision after completion")
			for (const id of ["one", "two", "three"])
				next = applyGoalEvent(next, { type: "add_requirement", id, text: id, now });
		manager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, { version: 2, kind: "checkpoint", state: next });
		expect(goalIdentityConflict(manager, next)).toMatch(/multiple durable lifetimes/);
		const runtime = buildGoalRuntimeSnapshot({ sessionManager: manager, settings: { maxStallTurns: 3 } });
		expect(runtime.continuation).toMatchObject({ action: "waiting", reasonCode: "goal_identity_conflict" });
		const synchronizeGoalState = vi.fn();
		const controller = goalController(manager, synchronizeGoalState);
		expect(() => controller.beginExecution(next.goalId)).toThrow(/multiple durable lifetimes/);
		controller.clearState(controller.getState()!, now);
		expect(synchronizeGoalState).not.toHaveBeenCalled();
		expect(controller.getState()).toBeUndefined();
		const fresh = createGoalState({ goalId: "fresh", userGoal: next.userGoal, now });
		expect(() => appendGoalStateSnapshot(manager, fresh)).not.toThrow();
		expect(goalIdentityConflict(manager, fresh)).toBeUndefined();
	});

	it("recognizes an explicit same-lifetime reopen in the journal before a later checkpoint", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const state = applyGoalEvent(checkedGoal(), { type: "satisfy_requirement", id: "ready-0", evidenceIds: [], now });
		appendGoalStateSnapshot(manager, state);
		const completed = applyGoalEvent(state, { type: "complete_goal", now });
		expect(completed.status).toBe("completed");
		appendGoalStateSnapshot(manager, completed, state);
		const reopened = applyGoalEvent(completed, {
			type: "reopen_unproven_completion",
			reason: "Measurement expired",
			now,
		});
		appendGoalStateSnapshot(manager, reopened, completed);
		manager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, { version: 2, kind: "checkpoint", state: reopened });
		expect(goalIdentityConflict(manager, reopened)).toBeUndefined();
	});

	it("keeps a used goal ID allocated through completion, clearing and a branch switch", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const root = manager.appendCustomEntry("root", {});
		const state = checkedGoal();
		appendGoalStateSnapshot(manager, state);
		const completed = applyGoalEvent(state, { type: "complete_goal_manually", now });
		appendGoalStateSnapshot(manager, completed, state);
		const start = { action: "start" as const, goalId: state.goalId, userGoal: "Second lifetime" };
		expect(applyGoalAction(completed, start, now)).toMatchObject({
			ok: false,
			error: expect.stringMatching(/new goal ID/),
		});
		appendGoalClearedSnapshot(manager, completed, now);
		const replacement = createGoalState({ ...start, now });
		expect(() => appendGoalStateSnapshot(manager, replacement, completed)).toThrow(/new goal ID/);
		manager.branch(root);
		expect(() => appendGoalStateSnapshot(manager, replacement)).toThrow(/new goal ID/);
		const fresh = createGoalState({ ...start, goalId: "fresh", now });

		expect(() =>
			appendGoalStateSnapshot(manager, fresh, undefined, {
				hasDurableObjective: () => true,
			}),
		).toThrow(/new goal ID/);
		expect(() => appendGoalStateSnapshot(manager, fresh)).not.toThrow();
	});

	it("records a contradictory measurement with all ordinary evidence slots occupied", async () => {
		let state = checkedGoal();
		const save = (next: GoalState) => {
			state = next;
		};
		await proveRequirementChecks({
			state,
			save,
			now: () => now,
			runCheck: async () => passed,
			requireVerifiedEvidenceForCompletion: true,
			isCheckCoverageEstablished: () => true,
		});
		state = withFullOrdinaryEvidence(state);
		const previousPass = state.evidence.find((evidence) => evidence.kind === "check")!;
		const proof = await proveRequirementChecks({
			state,
			save,
			now: () => now,
			runCheck: async () => failed,
			requireVerifiedEvidenceForCompletion: true,
		});
		expect(proof.failures).toHaveLength(1);
		expect(state.requirements[0]?.status).toBe("open");
		expect(state.evidence).toHaveLength(MAX_GOAL_EVIDENCE + 1);
		expect(state.evidence.filter((evidence) => evidence.kind === "file")).toHaveLength(MAX_GOAL_EVIDENCE);
		expect(state.evidence.some((evidence) => evidence.id === previousPass.id)).toBe(false);
		expect(state.evidence.find((evidence) => evidence.kind === "check")?.outcome).toBe("failed");
		expect(goalEvidenceHasRoom(state)).toBe(false);
		expect(
			applyGoalAction(
				state,
				{ action: "add_evidence", evidenceId: "overflow", kind: "file", summary: "Extra artifact" },
				now,
			).ok,
		).toBe(false);
	});

	it("bounds a full ordinary ledger plus the current measurement for every supported requirement", async () => {
		let state = withFullOrdinaryEvidence(checkedGoal(256));
		await proveRequirementChecks({
			state,
			save: (next) => {
				state = next;
			},
			now: () => now,
			runCheck: async () => failed,
			requireVerifiedEvidenceForCompletion: true,
		});
		expect(state.evidence).toHaveLength(MAX_GOAL_EVIDENCE + 256);
		expect(state.evidence.filter((evidence) => evidence.kind === "check")).toHaveLength(256);
		await proveRequirementChecks({
			state,
			save: (next) => {
				state = next;
			},
			now: () => now,
			runCheck: async () => failed,
			requireVerifiedEvidenceForCompletion: true,
		});
		expect(state.evidence).toHaveLength(MAX_GOAL_EVIDENCE + 256);
	});

	it("records distinct sequential checks when the command, output, and clock are identical", async () => {
		let state = checkedGoal();
		const measuredIds: string[] = [];
		for (let index = 0; index < 2; index++) {
			await proveRequirementChecks({
				state,
				save: (next) => {
					state = next;
				},
				now: () => now,
				runCheck: async () => passed,
				requireVerifiedEvidenceForCompletion: true,
				isCheckCoverageEstablished: () => true,
			});
			measuredIds.push(state.evidence.find((evidence) => evidence.kind === "check")!.id);
		}
		expect(new Set(measuredIds).size).toBe(2);
		expect(state.requirements[0]?.status).toBe("satisfied");
	});

	it("rejects a worker check replay after pruning and only reads the active branch's history", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		let state = checkedGoal();
		const initial = state;
		const initialEntry = appendGoalStateSnapshot(manager, state);
		const save = (next: GoalState) => {
			appendGoalStateSnapshot(manager, next, state);
			state = next;
		};
		const writer = {
			getGoalState: () => state,
			saveGoalState: save,
			warn: (message: string) => {
				throw new Error(message);
			},
			hasRecordedEvidence: (goal: GoalState, id: string) => hasRecordedGoalEvidence(manager, goal, id),
			isCheckCoverageEstablished: () => true,
		};
		const input = {
			attemptId: "attempt-one",
			goalId: state.goalId,
			requirementId: "ready-0",
			definition: requirementKey(state.requirements[0]!),
			result: passed,
			now: () => now,
		};
		expect(await recordHostRequirementCheckProof(writer, input)).toBe(true);
		const originalReceipt = state.evidence.find((evidence) => evidence.kind === "check")!.id;
		await proveRequirementChecks({
			state,
			save,
			now: () => now,
			runCheck: async () => failed,
			requireVerifiedEvidenceForCompletion: true,
		});
		expect(state.evidence.some((evidence) => evidence.id === originalReceipt)).toBe(false);
		expect(hasRecordedGoalEvidence(manager, state, originalReceipt)).toBe(true);
		const beforeReplay = state;
		expect(await recordHostRequirementCheckProof(writer, input)).toBe(false);
		expect(state).toBe(beforeReplay);
		manager.branch(initialEntry);
		expect(hasRecordedGoalEvidence(manager, initial, originalReceipt)).toBe(false);
	});

	it("keeps opt-out and blocked historical citations from retaining every superseded measurement", async () => {
		let state = withFullOrdinaryEvidence(checkedGoal());
		state = applyGoalEvent(state, {
			type: "add_requirement",
			id: "override",
			text: "Owner-specified bookkeeping override",
			now,
		});
		state = applyGoalEvent(state, { type: "add_requirement", id: "held", text: "Blocked bookkeeping", now });
		for (let index = 0; index < 4; index++) {
			await proveRequirementChecks({
				state,
				save: (next) => {
					state = next;
				},
				now: () => now,
				runCheck: async () => passed,
				requireVerifiedEvidenceForCompletion: true,
				isCheckCoverageEstablished: () => true,
			});
			const id = state.evidence.find((evidence) => evidence.kind === "check")!.id;
			for (const requirementId of ["override", "held"]) {
				const satisfied = applyGoalAction(
					state,
					{ action: "satisfy_requirement", requirementId, evidenceIds: [id] },
					now,
					{ requireVerifiedEvidenceForCompletion: false },
				);
				if (!satisfied.ok) throw new Error(satisfied.error);
				state = satisfied.state;
			}
			state = applyGoalEvent(state, {
				type: "block_requirement",
				id: "held",
				blockedReason: "Waiting for owner",
				now,
			});
		}
		await proveRequirementChecks({
			state,
			save: (next) => {
				state = next;
			},
			now: () => now,
			runCheck: async () => failed,
			requireVerifiedEvidenceForCompletion: true,
		});
		expect(state.evidence).toHaveLength(MAX_GOAL_EVIDENCE + 1);
		expect(state.requirements.find((requirement) => requirement.id === "override")).toMatchObject({
			status: "satisfied",
			evidenceIds: [],
		});
		expect(state.requirements.find((requirement) => requirement.id === "held")).toMatchObject({
			status: "blocked",
			evidenceIds: [],
		});
	});

	it("keeps worker generation and requirement identity unambiguous when IDs contain colons", () => {
		expect(acceptedWorkerEvidenceId("attempt:part", "requirement")).not.toBe(
			acceptedWorkerEvidenceId("attempt", "part:requirement"),
		);
		expect(acceptedWorkerEvidenceId("attempt:part", "requirement")).toBe(
			acceptedWorkerEvidenceId("attempt:part", "requirement"),
		);
	});
});

describe("goal journal publication and execution", () => {
	it("leaves neither a declared work unit nor a goal when the starting append is refused", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const before = manager.getLeafId();
		const append = vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce(() => {
			throw new Error("unwritable");
		});
		expect(() =>
			saveSessionGoal(manager, checkedGoal(), undefined, new GoalExecutionCustody(), { runtimeFacts: () => ({}) }),
		).toThrow("unwritable");
		expect(append).toHaveBeenCalledTimes(1);
		expect(append).toHaveBeenCalledWith(
			GOAL_STATE_CUSTOM_TYPE,
			expect.objectContaining({ opensWorkUnit: true, kind: "checkpoint" }),
		);
		expect(manager.getLeafId()).toBe(before);
		expect(getLatestGoalStateSnapshot(manager)).toBeUndefined();
	});

	it.each([true, false])(
		"matches the execution signal to the durable record when an append throws (published %s)",
		(published) => {
			const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
			const state = checkedGoal();
			appendGoalStateSnapshot(manager, state);
			const custody = new GoalExecutionCustody();
			const signal = custody.signalFor("goal:retention", state, true)!;
			const append = manager.appendCustomEntry.bind(manager);
			vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce((kind, data) => {
				if (published) append(kind, data);
				throw new Error("failed append");
			});
			const paused = applyGoalEvent(state, { type: "pause_goal", now });
			expect(() => saveSessionGoal(manager, paused, state, custody, { runtimeFacts: () => ({}) })).toThrow(
				"failed append",
			);
			expect(signal.aborted).toBe(published);
			expect(getLatestGoalStateSnapshot(manager)?.status).toBe(published ? "paused" : "active");
		},
	);

	it("revokes execution as soon as cancellation is durable, even if worker synchronization fails", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const state = checkedGoal();
		appendGoalStateSnapshot(manager, state);
		const custody = new GoalExecutionCustody();
		const signal = custody.signalFor("goal:retention", state, true)!;
		expect(() =>
			clearSessionGoal(manager, custody, state, now, () => {
				expect(signal.aborted).toBe(true);
				throw new Error("worker journal unavailable");
			}),
		).toThrow("worker journal unavailable");
		expect(getLatestGoalStateSnapshot(manager)?.status).toBe("cancelled");
	});

	it("keeps a goal selected during worker synchronization", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const root = manager.appendCustomEntry("root", {});
		const state = checkedGoal();
		appendGoalStateSnapshot(manager, state);
		const next = createGoalState({ goalId: "other", userGoal: "Another goal", now });
		expect(() =>
			clearSessionGoal(manager, new GoalExecutionCustody(), state, now, () => {
				manager.branch(root);
				appendGoalStateSnapshot(manager, next);
			}),
		).toThrow(/changed during synchronization/);
		expect(getLatestGoalStateSnapshot(manager)?.goalId).toBe("other");
	});

	it("releases only bindings whose requirement definition changed", () => {
		const state = applyGoalEvent(checkedGoal(), {
			type: "dispatch_worker",
			id: "ready-0",
			instructions: "Measure",
			laneId: "lane",
			now,
		});
		const check = state.requirements[0]!.check!;
		const same = applyGoalEvent(state, { type: "set_requirement_check", id: "ready-0", check, now });
		expect(same.requirements[0]?.boundLaneId).toBe("lane");
		const amended = applyGoalEvent(state, {
			type: "set_requirement_check",
			id: "ready-0",
			check: { command: "read-new-service" },
			now,
		});
		expect(amended.requirements[0]?.boundLaneId).toBeUndefined();
		expect(amended.requirements[0]?.boundAt).toBeUndefined();
		expect(state.requirements[0]?.boundLaneId).toBe("lane");
	});

	it.each(["missing", "same revision sibling"])(
		"records the worker measurement without reviewing a changed branch (%s)",
		async (variant) => {
			const state = checkedGoal();
			let current: GoalState | undefined = state;
			const coverage = vi.fn(() => true);
			const writer = {
				getGoalState: () => current,
				saveGoalState: vi.fn((next: GoalState) => {
					current = variant === "missing" ? undefined : { ...next, evidence: [] };
				}),
				warn: vi.fn(),
				isCheckCoverageEstablished: coverage,
			};
			expect(
				await recordHostRequirementCheckProof(writer, {
					attemptId: "worker",
					goalId: state.goalId,
					requirementId: "ready-0",
					definition: requirementKey(state.requirements[0]!),
					result: passed,
					now: () => now,
				}),
			).toBe(true);
			expect(writer.saveGoalState).toHaveBeenCalledTimes(1);
			expect(coverage).not.toHaveBeenCalled();
			expect(writer.warn).not.toHaveBeenCalled();
		},
	);

	it("keeps the submitting foreground turn alive on self pause_goal and block_goal", () => {
		const active = checkedGoal();
		const custody = new GoalExecutionCustody();
		const turn = custody.openForeground(active);
		const paused = applyGoalEvent(active, { type: "pause_goal", now });
		custody.requirementPublished(turn, active, paused);
		custody.changed(paused);
		expect(turn.signal.aborted).toBe(false);

		const blocked = applyGoalEvent(active, { type: "block_goal", reason: "Owner needed", now });
		const blockTurn = custody.openForeground(active);
		custody.requirementPublished(blockTurn, active, blocked);
		custody.changed(blocked);
		expect(blockTurn.signal.aborted).toBe(false);

		const resumed = applyGoalEvent(paused, { type: "resume_goal", source: "owner", now });
		custody.changed(resumed);
		expect(turn.signal.aborted).toBe(true);
	});
});
