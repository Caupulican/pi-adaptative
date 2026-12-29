import { expect, it, vi } from "vitest";
import { createSupervision } from "../src/core/agent-session-composition.ts";
import { OperatorEventController } from "../src/core/operator-projection/operator-event-controller.ts";
import { OperatorProjectionController } from "../src/core/operator-projection/operator-projection-controller.ts";
import { ProgressObservationWindow } from "../src/core/supervision/progress-observation-window.ts";
import { type SteeringPlane, WorkerSemanticSupervisor } from "../src/core/supervision/worker-semantic-supervisor.ts";
import {
	isValidationChurn,
	VALIDATION_CHURN_DIRECTIVE,
	type WorkerProgressObservation,
	WorkerSupervisionCoordinator,
	workerSupervisionCause,
} from "../src/core/supervision/worker-supervision-coordinator.ts";

const attempt: WorkerProgressObservation = {
	agentId: "worker",
	attemptId: "attempt",
	taskId: "task",
	objectiveId: "objective",
	role: "implementer",
	mission: "Repair the command handling",
	elapsedMs: 4000,
	toolCalls: 5,
};

function supervisionWithoutPlane(enabled: boolean) {
	const emit = vi.fn();
	const steerWorker = vi.fn();
	const eventBridge = new OperatorEventController({
		projectionController: new OperatorProjectionController({
			objectiveId: attempt.objectiveId,
			title: attempt.mission,
			hasGoal: true,
		}),
	});
	const coordinator = createSupervision({
		systemOne: { enabled, steeringPlane: undefined },
		sessionManager: { getSessionId: () => "session" },
		cwd: ".",
		control: { steerWorker, cancelWorker: vi.fn() },
		emit,
		getOperatorProjection: () => ({ eventBridge }),
		getDecisionLedger: () => undefined,
		isAttemptLive: () => true,
	});
	return { coordinator, emit, steerWorker };
}

it("skips semantic supervision when System One is off and still steers repeated broad validation", async () => {
	const { coordinator, emit, steerWorker } = supervisionWithoutPlane(false);
	expect(await coordinator.observe(attempt)).toBeUndefined();
	expect(emit).not.toHaveBeenCalled();

	const check = { name: "bash", args: { command: "npm run check" } };
	const verdict = await coordinator.observe({ ...attempt, toolCalls: 6, recentToolCalls: [check, check, check] });
	expect(verdict?.action).toBe("steer_once");
	expect(verdict && workerSupervisionCause(verdict)).toBe("validation_churn");
	expect(steerWorker).toHaveBeenCalledWith(attempt.agentId, VALIDATION_CHURN_DIRECTIVE, "queue");
	expect(emit).toHaveBeenCalledExactlyOnceWith({ type: "warning", message: verdict?.summaryEvent });
});

it.each([
	["stuck", "steer_once", "queue"],
	["repeating", "steer_once", "queue"],
	["off_track", "steer_now", "now"],
] as const)("keeps the accepted %s state through steering and a later reroute", async (state, action, delivery) => {
	const control = { steerWorker: vi.fn(), cancelWorker: vi.fn() };
	const recordAction = vi.fn();
	const coordinator = new WorkerSupervisionCoordinator({
		supervisor: new WorkerSemanticSupervisor({
			debounceMs: 0,
			steering: {
				requireCertificate: async () => ({
					certificate_id: "semantic",
					answers: { worker_state: state, needs_intervention: 0.9 },
				}),
			},
		}),
		control,
		recordAction,
	});
	const steer = await coordinator.observe(attempt);
	expect(steer).toMatchObject({ action, worker_state: state });
	expect(steer?.reason_codes).toContain(`worker_${state}_${action}`);
	const reroute = await coordinator.observe({ ...attempt, toolCalls: 8, isStalled: true });
	expect(reroute?.action).toBe("stop_and_reroute");
	expect(reroute?.reason_codes).toContain("worker_stalled_repeated_reroute");
	for (const [index, verdict] of [steer, reroute].entries()) {
		expect(verdict && workerSupervisionCause(verdict)).toBe(state);
		expect(recordAction.mock.calls[index]?.[0].reasonCodes).toContain(`supervision_cause:${state}`);
	}
	expect(control.steerWorker).toHaveBeenCalledExactlyOnceWith(
		attempt.agentId,
		expect.stringContaining(attempt.mission),
		delivery,
	);
	expect(control.cancelWorker).toHaveBeenCalledExactlyOnceWith(attempt.agentId, "worker_supervision_rerouted");
});

it("keeps an inconclusive off-track choice out of control attribution and immediate steering", async () => {
	const control = { steerWorker: vi.fn(), cancelWorker: vi.fn() };
	const coordinator = new WorkerSupervisionCoordinator({
		supervisor: new WorkerSemanticSupervisor({
			steering: {
				requireCertificate: async () => ({
					certificate_id: "ambiguous",
					answers: {
						worker_state: { choice: "off_track", probabilities: { off_track: 0.51, stuck: 0.49 } },
						needs_intervention: 0.9,
					},
				}),
			},
		}),
		control,
	});
	const verdict = await coordinator.observe({ ...attempt, isStalled: true });
	expect(verdict?.action).toBe("steer_once");
	expect(verdict?.worker_state).toBeUndefined();
	expect(verdict && workerSupervisionCause(verdict)).toBeUndefined();
	expect(control.steerWorker).toHaveBeenCalledExactlyOnceWith(attempt.agentId, expect.any(String), "queue");
});

it.each(["post_steer_no_new_progress", "validation_churn"] as const)(
	"records %s as a deterministic cancellation without a new steer",
	async (cause) => {
		const supervisor = new WorkerSemanticSupervisor({});
		supervisor.noteSteering(attempt.attemptId, attempt.toolCalls);
		const control = { steerWorker: vi.fn(), cancelWorker: vi.fn() };
		const recordAction = vi.fn();
		const coordinator = new WorkerSupervisionCoordinator({ supervisor, control, recordAction });
		const check = { name: "bash", args: { command: "npm run check" } };
		const verdict = await coordinator.observe({
			...attempt,
			toolCalls: 12,
			callsSinceLastChangeOrSteer: 7,
			recentToolCalls: cause === "validation_churn" ? [check, check, check] : [],
		});
		expect(verdict && workerSupervisionCause(verdict)).toBe(cause);
		expect(recordAction).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				action: "stop_and_reroute",
				outcome: "applied",
				reasonCodes: expect.arrayContaining([`supervision_cause:${cause}`]),
			}),
		);
		expect(control.steerWorker).not.toHaveBeenCalled();
		expect(control.cancelWorker).toHaveBeenCalledTimes(1);
	},
);

it("warns when System One is enabled without a worker supervision steering plane", async () => {
	const { coordinator, emit } = supervisionWithoutPlane(true);
	expect(await coordinator.observe(attempt)).toBeUndefined();
	expect(emit).toHaveBeenCalledExactlyOnceWith({
		type: "warning",
		message: "Worker supervision degraded: System One steering plane is not bound for worker supervision",
	});
});

it("steers a new validation burst after healthy work closes the disabled-mode steering episode", async () => {
	const { coordinator, steerWorker } = supervisionWithoutPlane(false);
	const check = { name: "bash", args: { command: "npm run check" } };
	const churn = { ...attempt, recentToolCalls: [check, check, check], isRepeating: true };
	expect((await coordinator.observe({ ...churn, toolCalls: 3 }))?.action).toBe("steer_once");

	const recentToolCalls = ["read", "edit", "write"].map((name) => ({ name, args: { path: "example.ts" } }));
	expect(await coordinator.observe({ ...attempt, toolCalls: 6, recentToolCalls })).toBeUndefined();
	expect((await coordinator.observe({ ...churn, toolCalls: 9 }))?.action).toBe("steer_once");
	expect(steerWorker).toHaveBeenCalledTimes(2);
});

it.each(["resolves", "rejects"] as const)("drops an assessment that %s after System One turns off", async (settles) => {
	let enabled = true;
	const pending = Promise.withResolvers<Awaited<ReturnType<SteeringPlane["requireCertificate"]>>>();
	const requireCertificate = vi.fn(() => pending.promise);
	const control = { steerWorker: vi.fn(), cancelWorker: vi.fn() };
	const recordAction = vi.fn();
	const onSupervisionError = vi.fn();
	const onIntervention = vi.fn();
	const coordinator = new WorkerSupervisionCoordinator({
		supervisor: new WorkerSemanticSupervisor({ steering: { requireCertificate } }),
		isSemanticEnabled: () => enabled,
		control,
		recordAction,
		onSupervisionError,
		onIntervention,
	});

	const observation = coordinator.observe(attempt);
	expect(requireCertificate).toHaveBeenCalledTimes(1);
	enabled = false;
	if (settles === "resolves") {
		const answers = {
			worker_state: {
				choice: "stuck",
				probabilities: {
					progressing: 0.05,
					stuck: 0.85,
					off_track: 0.03,
					repeating: 0.03,
					ready_for_verify: 0.02,
					blocked: 0.02,
				},
			},
			needs_intervention: 0.9,
		};
		pending.resolve({ certificate_id: "late-assessment", answers });
	} else {
		pending.reject(new Error("Assessment failed after System One was disabled"));
	}

	expect(await observation).toBeUndefined();
	if (settles === "resolves") {
		expect(recordAction).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				action: "steer_once",
				outcome: "stale",
				certificateId: "late-assessment",
				reasonCodes: expect.arrayContaining(["supervision_cause:stuck"]),
			}),
		);
	} else {
		expect(recordAction).not.toHaveBeenCalled();
	}
	expect(control.steerWorker).not.toHaveBeenCalled();
	expect(control.cancelWorker).not.toHaveBeenCalled();
	expect(onIntervention).not.toHaveBeenCalled();
	expect(onSupervisionError).not.toHaveBeenCalled();
});

it("requires repeated whole-project commands for deterministic churn", () => {
	const churn = (...commands: string[]) =>
		isValidationChurn({
			recentToolCalls: commands.map((command) => ({ name: "bash", args: { command } })),
			changedFileCount: 15,
			changedFileCountAtWindowStart: 15,
		});
	const scoped = "npx biome check packages/coding-agent/src/core/session-work-state.ts";
	expect(churn(scoped, "npx tsc --noEmit -p packages/coding-agent/tsconfig.build.json", scoped)).toBe(false);
	expect(churn(scoped, scoped, scoped)).toBe(false);
	expect(isValidationChurn({ recentToolNames: ["bash", "bash", "python"] })).toBe(false);
	expect(churn("npm run check", "npm run check", "npm run check")).toBe(true);
});

it("treats a new stall after recovery as a fresh steering episode", async () => {
	const supervisor = new WorkerSemanticSupervisor({ debounceMs: 0 });
	supervisor.noteSteering(attempt.attemptId, attempt.toolCalls);
	expect((await supervisor.observe({ ...attempt, toolCalls: 6, isStalled: true }))?.action).toBe("continue");
	expect(supervisor.getPriorSteeringCount(attempt.attemptId)).toBe(1);
	expect((await supervisor.observe({ ...attempt, toolCalls: 9 }))?.reason_codes).toContain(
		"worker_progressing_normally",
	);
	expect((await supervisor.observe({ ...attempt, toolCalls: 10, isStalled: true }))?.action).toBe("steer_once");
});

it("uses a unique reason for a low-progress steer and reroutes a post-steer loop", async () => {
	const supervisor = new WorkerSemanticSupervisor({ debounceMs: 0 });
	const steering = await supervisor.observe({ ...attempt, isStalled: true });
	expect(steering?.reason_codes?.filter((reason) => reason === "meaningful_progress_insufficient")).toHaveLength(1);
	supervisor.noteSteering(attempt.attemptId, attempt.toolCalls);
	await expect(
		supervisor.observe({ ...attempt, toolCalls: 12, callsSinceLastChangeOrSteer: 7 }),
	).resolves.toMatchObject({
		action: "stop_and_reroute",
		reason_codes: ["post_steer_no_new_progress"],
	});
});

it.each([
	["read", (index: number) => ({ path: "example.ts", offset: index * 100 + 1, limit: 100 })],
	["grep", (index: number) => ({ path: "src", pattern: `export${index}`, glob: "*.ts" })],
	["find", (index: number) => ({ path: "src", pattern: `**/file${index}.ts` })],
	["edit", (index: number) => ({ path: "example.ts", oldText: `step ${index}`, newText: `step ${index + 1}` })],
] as const)("counts distinct %s arguments on the same path as post-steer progress", async (name, args) => {
	const window = new ProgressObservationWindow(0);
	const supervisor = new WorkerSemanticSupervisor({ debounceMs: 0 });
	const changed = new Set<string>();
	const issues = new Set<string>();
	for (let index = 0; index < 5; index++) window.record({ name, args: args(index), isError: false }, changed, issues);
	supervisor.noteSteering(attempt.attemptId, 5);
	for (let index = 5; index < 13; index++) {
		const facts = window.record({ name, args: args(index), isError: false }, changed, issues);
		expect(facts.callsSinceLastChangeOrSteer).toBe(0);
		const verdict = await supervisor.observe({ ...attempt, ...facts });
		expect(verdict?.reason_codes ?? []).not.toContain("post_steer_no_new_progress");
	}
});
