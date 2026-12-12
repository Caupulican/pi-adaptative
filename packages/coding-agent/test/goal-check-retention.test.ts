import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createEmptyUsage } from "@caupulican/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { requirementKey } from "../src/core/goals/goal-acceptance.ts";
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
) {
	const controller = new GoalSessionController({
		getSessionManager: () => manager,
		getObjectiveExecutionController: () => objective,
		getExecutionLoopMode: () => (objective ? "objective_primary" : "legacy_goal"),
		timers: SYSTEM_TIMER_SOURCE,
		getModel: () => undefined,
		runtimeFacts: () => ({}),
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
});
