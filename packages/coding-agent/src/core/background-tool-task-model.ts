/**
 * Finite model of background tool task handoff, terminal delivery receipts, observation, and crash resume
 * (`background-tool-task-controller.ts` + `background-tool-task-persistence.ts`).
 */

import { defineModel, type ModelAction, replaceModelStep } from "../kernel/machine-model.ts";

export type TaskStatus = "none" | "running" | "completed" | "failed" | "canceled";
export type TerminalDeliveryState = "none" | "pending" | "delivered";

export interface BackgroundTaskModelState {
	status: TaskStatus;
	terminalDelivery: TerminalDeliveryState;
	persisted: boolean;
	/** Ghost invariants. */
	duplicateDelivery: boolean;
	observedWhileRunning: boolean;
	unpersistedClaimedSuccess: boolean;
	lateSettledPastShutdown: boolean;
	/** Volatile session/process state reset on crash/restart (`observedAt` is stripped on persist). */
	observed: boolean;
	toolProcessAlive: boolean;
	waitingConsumer: boolean;
	notifQueued: boolean;
	disposed: boolean;
	shutdownSettled: boolean;
}

type Step = ModelAction<BackgroundTaskModelState>;

const handoffStep: Step = {
	name: "handoff",
	actor: "host",
	guard: (s) => s.status === "none" && !s.disposed,
	apply: (s) => ({ ...s, status: "running", persisted: true, toolProcessAlive: true }),
};

const joinWaitStep: Step = {
	name: "join-wait",
	actor: "host",
	guard: (s) => s.status === "running" && s.toolProcessAlive && !s.waitingConsumer && !s.disposed,
	apply: (s) => ({ ...s, waitingConsumer: true }),
};

const settleCompletedStep: Step = {
	name: "settle-completed",
	actor: "tool",
	guard: (s) => s.status === "running" && s.toolProcessAlive && !s.disposed,
	apply: (s) => ({
		...s,
		status: "completed",
		terminalDelivery: "pending",
		observed: s.waitingConsumer,
		toolProcessAlive: false,
		waitingConsumer: false,
		notifQueued: !s.waitingConsumer,
	}),
};

const settlePersistFailStep: Step = {
	name: "settle-persist-failed",
	actor: "tool",
	guard: (s) => s.status === "running" && s.toolProcessAlive && !s.disposed,
	apply: (s) => ({
		...s,
		status: "failed",
		persisted: false,
		terminalDelivery: "pending",
		observed: s.waitingConsumer,
		toolProcessAlive: false,
		waitingConsumer: false,
		notifQueued: !s.waitingConsumer,
	}),
};

const shutdownCancelStep: Step = {
	name: "shutdown-cancel",
	actor: "host",
	guard: (s) => s.status === "running" && s.toolProcessAlive && !s.disposed,
	apply: (s) => ({
		...s,
		status: "canceled",
		disposed: true,
		terminalDelivery: "pending",
		waitingConsumer: false,
		notifQueued: false,
	}),
};

const lateSettleInGraceStep: Step = {
	name: "late-settle-within-grace",
	actor: "tool",
	guard: (s) => s.disposed && !s.shutdownSettled && s.toolProcessAlive && s.status === "canceled",
	apply: (s) => ({ ...s, toolProcessAlive: false }),
};

const shutdownGraceExitStep: Step = {
	name: "shutdown-grace-exit",
	actor: "host",
	guard: (s) => s.disposed && !s.shutdownSettled,
	apply: (s) => ({ ...s, shutdownSettled: true }),
};

const latePhysicalPastShutdownStep: Step = {
	name: "late-physical-past-shutdown",
	actor: "tool",
	guard: (s) => s.disposed && s.shutdownSettled && s.toolProcessAlive,
	apply: (s) => ({ ...s, toolProcessAlive: false }),
};

const deliverWakeStep: Step = {
	name: "deliver-wake",
	actor: "host",
	guard: (s) => s.notifQueued && s.terminalDelivery === "pending" && !s.observed && !s.disposed,
	apply: (s) => ({ ...s, terminalDelivery: "delivered", notifQueued: false }),
};

const observeExplicitWaitStep: Step = {
	name: "observe-explicit-wait",
	actor: "host",
	guard: (s) =>
		(s.status === "completed" || s.status === "failed" || s.status === "canceled") && !s.observed && !s.disposed,
	apply: (s) => ({ ...s, observed: true, notifQueued: false }),
};

const restoreAfterCrashStep: Step = {
	name: "restore-after-crash",
	actor: "host",
	guard: (s) =>
		!s.disposed &&
		!s.toolProcessAlive &&
		!s.notifQueued &&
		(s.status === "running" || (s.status !== "none" && s.terminalDelivery === "pending" && !s.observed)),
	apply: (s) =>
		s.status === "running"
			? { ...s, status: "canceled", terminalDelivery: "pending", notifQueued: true }
			: { ...s, notifQueued: true },
};

const actions: Step[] = [
	handoffStep,
	joinWaitStep,
	settleCompletedStep,
	settlePersistFailStep,
	shutdownCancelStep,
	lateSettleInGraceStep,
	shutdownGraceExitStep,
	latePhysicalPastShutdownStep,
	deliverWakeStep,
	observeExplicitWaitStep,
	restoreAfterCrashStep,
];

export const BACKGROUND_TOOL_TASK_CASCADES: Readonly<Record<string, readonly string[]>> = {};

export const backgroundToolTaskModel = defineModel<BackgroundTaskModelState>({
	name: "background tool task lifecycle",
	vars: {
		durable: [
			"status",
			"terminalDelivery",
			"persisted",
			"duplicateDelivery",
			"observedWhileRunning",
			"unpersistedClaimedSuccess",
			"lateSettledPastShutdown",
		],
		volatile: {
			observed: false,
			toolProcessAlive: false,
			waitingConsumer: false,
			notifQueued: false,
			disposed: false,
			shutdownSettled: false,
		},
	},
	init: [
		{
			status: "none",
			terminalDelivery: "none",
			persisted: false,
			duplicateDelivery: false,
			observedWhileRunning: false,
			unpersistedClaimedSuccess: false,
			lateSettledPastShutdown: false,
			observed: false,
			toolProcessAlive: false,
			waitingConsumer: false,
			notifQueued: false,
			disposed: false,
			shutdownSettled: false,
		},
	],
	actions,
	crashes: [
		{
			actor: "host",
			volatile: {
				observed: false,
				toolProcessAlive: false,
				waitingConsumer: false,
				notifQueued: false,
				disposed: false,
				shutdownSettled: false,
			},
		},
	],
	invariants: [
		{
			name: "a terminal delivery receipt or live observation is never delivered twice",
			holds: (s) => !s.duplicateDelivery,
			brokenVariant: "deliverAlreadyDelivered",
		},
		{
			name: "running tasks are never marked observed before terminal settlement",
			holds: (s) => !s.observedWhileRunning,
			brokenVariant: "observeRunningTask",
		},
		{
			name: "persistence failure never settles as completed",
			holds: (s) => !s.unpersistedClaimedSuccess,
			brokenVariant: "completeWhenPersistFails",
		},
		{
			name: "late physical completion past shutdown grace never mutates persisted terminal state",
			holds: (s) => !s.lateSettledPastShutdown,
			brokenVariant: "lateSettlePastShutdown",
		},
	],
	liveness: [
		{
			name: "every handed-off task reaches a delivered/observed terminal or parks pending past shutdown for resume",
			goal: (s) =>
				s.status === "none" ||
				(s.status !== "running" &&
					(s.terminalDelivery === "delivered" ||
						s.observed ||
						(s.disposed && s.shutdownSettled && !s.toolProcessAlive))),
			fair: [
				"settle-completed",
				"deliver-wake",
				"observe-explicit-wait",
				"restore-after-crash",
				"shutdown-grace-exit",
				"late-physical-past-shutdown",
			],
			brokenVariant: "dropResumeRestore",
		},
	],
	terminal: (s) =>
		s.status !== "none" &&
		s.status !== "running" &&
		(s.terminalDelivery === "delivered" || s.observed || (s.disposed && s.shutdownSettled && !s.toolProcessAlive)),
	bounds: { maxStates: 600, maxCrashes: 1, maxDrops: 0 },
	covers: [
		{
			path: "core/background-tool-task-controller.ts",
			symbols: [
				"BackgroundToolTaskController",
				"backgroundToolTerminalDeliveredTaskIds",
				"projectBackgroundToolTerminalDelivery",
			],
		},
		{ path: "core/background-tool-task-persistence.ts", symbols: ["BackgroundToolTaskPersistence"] },
	],
	variants: {
		deliverAlreadyDelivered: (spec) =>
			replaceModelStep(spec, deliverWakeStep.name, {
				guard: (s) => s.status !== "none" && s.status !== "running" && !s.disposed,
				apply: (s) => ({
					...s,
					terminalDelivery: "delivered",
					notifQueued: false,
					duplicateDelivery: s.duplicateDelivery || s.terminalDelivery === "delivered" || s.observed,
				}),
			}),
		observeRunningTask: (spec) =>
			replaceModelStep(spec, observeExplicitWaitStep.name, {
				guard: (s) => s.status !== "none" && !s.observed && !s.disposed,
				apply: (s) => ({
					...s,
					observed: true,
					notifQueued: false,
					observedWhileRunning: s.observedWhileRunning || s.status === "running",
				}),
			}),
		completeWhenPersistFails: (spec) =>
			replaceModelStep(spec, settlePersistFailStep.name, {
				apply: (s) => ({
					...s,
					status: "completed",
					persisted: false,
					terminalDelivery: "pending",
					observed: s.waitingConsumer,
					toolProcessAlive: false,
					waitingConsumer: false,
					notifQueued: !s.waitingConsumer,
					unpersistedClaimedSuccess: true,
				}),
			}),
		lateSettlePastShutdown: (spec) =>
			replaceModelStep(spec, latePhysicalPastShutdownStep.name, {
				apply: (s) => ({
					...s,
					status: "completed",
					toolProcessAlive: false,
					lateSettledPastShutdown: true,
				}),
			}),
		dropResumeRestore: (spec) => ({
			...spec,
			actions: spec.actions.filter((step) => step.name !== restoreAfterCrashStep.name),
		}),
	},
	machine: {
		states: (s) =>
			`${s.status}:${s.terminalDelivery}:${s.observed ? "obs" : "unobs"}:${s.persisted ? "p" : "np"}:${s.toolProcessAlive ? "alive" : "dead"}:${s.waitingConsumer ? "w" : "nw"}:${s.notifQueued ? "q" : "nq"}:${s.disposed ? (s.shutdownSettled ? "shut" : "disp") : "live"}`,
		events: actions.map((step) => step.name),
	},
});
