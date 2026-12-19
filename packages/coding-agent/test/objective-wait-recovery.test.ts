import { expect, it, vi } from "vitest";
import { AgentSessionWorkState } from "../src/core/agent-session-work-state.ts";
import { EXPIRED_WORKER_RECHECK_MS } from "../src/core/goals/goal-continuation-defaults.ts";
import { ObjectiveExecutionController } from "../src/core/objective-execution/objective-execution-controller.ts";
import type { ObjectiveRoute } from "../src/core/objective-execution/objective-route.ts";
import type { ObjectiveWaitContext } from "../src/core/objective-execution/objective-route-execution.ts";
import type { RunningAttemptWaitOutcome } from "../src/core/orchestration/background-lane-deps.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import { sameLaneVerificationDirective } from "../src/core/system-one/control-directive.ts";

function runningWorker(objectiveId = "goal") {
	const runtime = emptyProjection();
	const now = "2026-11-26T12:00:00.000Z";
	runtime.tasks = {
		task: {
			task: {
				schemaVersion: 1,
				taskId: "task",
				objectiveId,
				title: "Work",
				description: "Work",
				role: "implementer",
				status: "running",
				dependsOn: [],
				requiredCapabilities: [],
				acceptanceCriterionIds: [],
				riskBudget: {},
				createdAt: now,
				updatedAt: now,
			},
			attemptIds: ["attempt"],
		},
	};
	runtime.attempts = {
		attempt: {
			taskId: "task",
			attemptId: "attempt",
			status: "running",
			checkpointIds: [],
			createdAt: now,
			updatedAt: now,
			dispatch: { taskId: "task", profileId: "worker", instructions: "Work", resourcePointerIds: [] },
		},
	};
	return runtime;
}

function fixture() {
	let runtime = emptyProjection();
	let current = true;
	const note = vi.fn(async () => {});
	const root = vi.fn<(route: ObjectiveRoute) => Promise<void>>(async () => {});
	const worker = vi.fn(async () => ({ started: true as const }));
	const chooser = vi.fn(() => "worker" as const);
	const waiter = vi.fn<
		(context: ObjectiveWaitContext, signal?: AbortSignal) => Promise<RunningAttemptWaitOutcome | undefined>
	>(async () => ({ kind: "timed_out" }));
	const reconcile = vi.fn(async () => runtime);
	const controller = new ObjectiveExecutionController({
		runtime: { reconcileObjective: reconcile },
		checkpoints: { recordRoute: note },
		rootExecutor: { execute: root },
		chooseExecutor: chooser,
		workerDispatcher: { dispatch: worker, continueWorker: worker, dispatchEscalated: worker },
		waiter: { wait: waiter },
	});
	return {
		controller,
		root,
		worker,
		chooser,
		waiter,
		reconcile,
		note,
		setRuntime: (value: ReturnType<typeof emptyProjection>) => {
			runtime = value;
		},
		stale: () => {
			current = false;
		},
		recovery: (requirementIds: readonly string[] = ["r1", "r2"]) => ({ requirementIds, isCurrent: () => current }),
	};
}

it.each([[["r1", "r2"]], [[]]] as const)("routes expired requirements %j only to the root", async (ids) => {
	const f = fixture();
	await f.controller.runCycles("goal", 1, undefined, f.recovery(ids));
	expect(f.root).toHaveBeenCalledOnce();
	expect(f.root.mock.calls[0]?.[0]).toMatchObject({
		route: "replan",
		reason_codes: ["worker_wait_timeout"],
		target_requirement_ids: ids,
	});
	expect(f.worker).not.toHaveBeenCalled();
});

it.each([[{ kind: "timed_out" }], [{ kind: "changed", attemptIds: ["attempt"] }]] as const)(
	"joins a live attempt using the recovery waiter and short recheck (%j)",
	async (outcome) => {
		const f = fixture();
		f.setRuntime(runningWorker());
		const signalWorkerReceiptDelivery = vi.fn();
		const waitForRunningAttempts = vi.fn(async () => outcome);
		const work = new AgentSessionWorkState({
			isDisposed: () => false,
			backgroundLanes: () => ({ signalWorkerReceiptDelivery, waitForRunningAttempts }),
		} as never);
		f.waiter.mockImplementation((context, signal) => work.waitForObjectiveWorkers(context, signal));
		await f.controller.runCycles("goal", 1, undefined, f.recovery());
		expect(signalWorkerReceiptDelivery).toHaveBeenCalledOnce();
		expect(waitForRunningAttempts).toHaveBeenCalledWith(["attempt"], { timeoutMs: EXPIRED_WORKER_RECHECK_MS });
		expect(f.waiter).toHaveBeenCalledOnce();
		expect(f.root).not.toHaveBeenCalled();
		expect(f.worker).not.toHaveBeenCalled();
	},
);

it("joins another objective's unknown-authority running attempt before recovery", async () => {
	const f = fixture();
	f.setRuntime(runningWorker("other"));
	await f.controller.runCycles("goal", 1, undefined, f.recovery());
	expect(f.waiter).toHaveBeenCalledWith(
		expect.objectContaining({
			recovery: true,
			inFlightAttempts: [expect.objectContaining({ attemptId: "attempt" })],
		}),
		undefined,
	);
	expect(f.root).not.toHaveBeenCalled();
	expect(f.worker).not.toHaveBeenCalled();
});

it("does not execute recovery if it becomes stale during route checkpointing", async () => {
	const f = fixture();
	f.note.mockImplementationOnce(async () => {
		f.stale();
	});
	await f.controller.runCycles("goal", 1, undefined, f.recovery());
	expect(f.root).not.toHaveBeenCalled();
	expect(f.worker).not.toHaveBeenCalled();
	expect(f.waiter).not.toHaveBeenCalled();
});

it("does not execute a stale recovery after reconciliation finds new joined work", async () => {
	const f = fixture();
	f.note.mockImplementationOnce(async () => {
		f.setRuntime(runningWorker("other"));
	});
	await f.controller.runCycles("goal", 1, undefined, f.recovery());
	expect(f.root).not.toHaveBeenCalled();
	expect(f.worker).not.toHaveBeenCalled();
});

it("does not start a stale recovery wait after its checkpoint", async () => {
	const f = fixture();
	f.setRuntime(runningWorker());
	f.note.mockImplementationOnce(async () => {
		f.stale();
	});
	await f.controller.runCycles("goal", 1, undefined, f.recovery());
	expect(f.waiter).not.toHaveBeenCalled();
});

it("keeps owner and verification directives ahead of expired recovery", async () => {
	const runtime = { reconcileObjective: async () => emptyProjection() };
	const recovery = { requirementIds: ["r"], isCurrent: () => true };
	const owner = new ObjectiveExecutionController({ runtime, ownerRequired: () => true });
	expect(await owner.evaluateRouteOnce("goal", { recovery })).toMatchObject({ route: "owner_required" });
	const directive = sameLaneVerificationDirective(["proof"]);
	const verify = new ObjectiveExecutionController({ runtime, systemOne: { peekControlDirective: () => directive } });
	expect(await verify.evaluateRouteOnce("goal", { recovery })).toMatchObject({
		route: directive.objectiveRoute,
		reason_codes: directive.reasonCodes,
	});
});
