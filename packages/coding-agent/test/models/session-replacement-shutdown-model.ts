/**
 * Finite model of session replacement and shutdown: bundle lease lifetime across late work,
 * unfinished-only teardown retries on rollback, concurrent quit superseding candidate install,
 * and SEND_NOW input preservation when replacement admission rejects.
 */

import { defineModel, type ModelAction, replaceModelStep, withoutModelSteps } from "../../src/kernel/machine-model.ts";

export type SessionLifecyclePhase = "active" | "replacing" | "tearing_down" | "rolling_back" | "closing" | "settled";
export type TeardownProgress = "pending" | "done";

export interface SessionReplacementShutdownState {
	/** Durable fault flags preserved across host restart. */
	stepRetriedAfterDone: boolean;
	staleCandidateInstalled: boolean;
	/** Volatile runtime replacement and shutdown state lost on host restart. */
	phase: SessionLifecyclePhase;
	leaseHeld: boolean;
	lateWorkPending: boolean;
	teardownA: TeardownProgress;
	teardownB: TeardownProgress;
	quitRequested: boolean;
	sendNowPreserved: boolean;
}

type Step = ModelAction<SessionReplacementShutdownState>;

const startLateWorkStep: Step = {
	name: "start-late-work",
	actor: "runtime",
	guard: (s) => s.phase === "active" && !s.lateWorkPending,
	apply: (s) => ({ ...s, lateWorkPending: true }),
};

const settleLateWorkStep: Step = {
	name: "settle-late-work",
	actor: "runtime",
	guard: (s) => s.lateWorkPending && (s.phase === "active" || s.phase === "closing" || s.phase === "tearing_down"),
	apply: (s) => ({ ...s, lateWorkPending: false }),
};

const beginReplacementStep: Step = {
	name: "begin-replacement",
	actor: "runtime",
	guard: (s) => s.phase === "active",
	apply: (s) => ({
		...s,
		phase: "replacing",
		teardownA: "pending",
		teardownB: "pending",
		quitRequested: false,
	}),
};

const rejectReplacementAdmissionStep: Step = {
	name: "reject-replacement-admission",
	actor: "admission",
	guard: (s) => s.phase === "replacing",
	apply: (s) => ({ ...s, phase: "active", sendNowPreserved: true }),
};

const concurrentQuitStep: Step = {
	name: "concurrent-quit",
	actor: "operator",
	guard: (s) => s.phase === "replacing" && !s.quitRequested,
	apply: (s) => ({ ...s, quitRequested: true }),
};

const installCandidateStep: Step = {
	name: "install-candidate",
	actor: "runtime",
	guard: (s) => s.phase === "replacing" && !s.quitRequested,
	apply: (s) => ({ ...s, phase: "tearing_down", teardownA: "pending", teardownB: "pending" }),
};

const abortStaleCandidateStep: Step = {
	name: "abort-stale-candidate",
	actor: "runtime",
	guard: (s) => s.phase === "replacing" && s.quitRequested,
	apply: (s) => ({ ...s, phase: "closing", quitRequested: false }),
};

const finishTeardownAStep: Step = {
	name: "finish-teardown-a",
	actor: "shutdown",
	guard: (s) => s.phase === "tearing_down" && s.teardownA === "pending",
	apply: (s) => ({ ...s, teardownA: "done" }),
};

const failTeardownBStep: Step = {
	name: "fail-teardown-b",
	actor: "shutdown",
	guard: (s) => s.phase === "tearing_down" && s.teardownA === "done" && s.teardownB === "pending",
	apply: (s) => ({ ...s, phase: "rolling_back" }),
};

const retryUnfinishedTeardownStep: Step = {
	name: "retry-unfinished-teardown",
	actor: "shutdown",
	guard: (s) => s.phase === "rolling_back" && s.teardownB === "pending",
	apply: (s) => ({ ...s, phase: "tearing_down", teardownB: "done" }),
};

const finishTeardownBStep: Step = {
	name: "finish-teardown-b",
	actor: "shutdown",
	guard: (s) => s.phase === "tearing_down" && s.teardownA === "done" && s.teardownB === "pending",
	apply: (s) => ({ ...s, teardownB: "done" }),
};

const beginCloseStep: Step = {
	name: "begin-close",
	actor: "operator",
	guard: (s) => s.phase === "active",
	apply: (s) => ({ ...s, phase: "closing" }),
};

const releaseLeaseSettleStep: Step = {
	name: "release-lease-settle",
	actor: "shutdown",
	guard: (s) =>
		!s.lateWorkPending &&
		((s.phase === "tearing_down" && s.teardownA === "done" && s.teardownB === "done") || s.phase === "closing"),
	apply: (s) => ({ ...s, phase: "settled", leaseHeld: false }),
};

const actions: Step[] = [
	startLateWorkStep,
	settleLateWorkStep,
	beginReplacementStep,
	rejectReplacementAdmissionStep,
	concurrentQuitStep,
	installCandidateStep,
	abortStaleCandidateStep,
	finishTeardownAStep,
	failTeardownBStep,
	retryUnfinishedTeardownStep,
	finishTeardownBStep,
	beginCloseStep,
	releaseLeaseSettleStep,
];

export const SESSION_REPLACEMENT_SHUTDOWN_CASCADES: Readonly<Record<string, readonly string[]>> = {};

export const sessionReplacementShutdownModel = defineModel<SessionReplacementShutdownState>({
	name: "session replacement shutdown",
	vars: {
		durable: ["stepRetriedAfterDone", "staleCandidateInstalled"],
		volatile: {
			phase: "active",
			leaseHeld: true,
			lateWorkPending: false,
			teardownA: "pending",
			teardownB: "pending",
			quitRequested: false,
			sendNowPreserved: true,
		},
	},
	init: [
		{
			stepRetriedAfterDone: false,
			staleCandidateInstalled: false,
			phase: "active",
			leaseHeld: true,
			lateWorkPending: false,
			teardownA: "pending",
			teardownB: "pending",
			quitRequested: false,
			sendNowPreserved: true,
		},
	],
	actions,
	crashes: [
		{
			actor: "host",
			volatile: {
				phase: "active",
				leaseHeld: true,
				lateWorkPending: false,
				teardownA: "pending",
				teardownB: "pending",
				quitRequested: false,
				sendNowPreserved: true,
			},
		},
	],
	terminal: (s) => s.phase === "settled",
	invariants: [
		{
			name: "bundle lease is never released while late work is unsettled",
			holds: (s) => s.leaseHeld || !s.lateWorkPending,
			brokenVariant: "releaseLeaseWithLateWork",
		},
		{
			name: "rollback retries only unfinished teardown steps",
			holds: (s) => !s.stepRetriedAfterDone,
			brokenVariant: "retryFinishedTeardownStep",
		},
		{
			name: "concurrent quit never installs a stale candidate",
			holds: (s) => !s.staleCandidateInstalled,
			brokenVariant: "installStaleCandidateOnQuit",
		},
		{
			name: "admission-rejected replacement preserves SEND_NOW input",
			holds: (s) => s.sendNowPreserved,
			brokenVariant: "dropSendNowOnReject",
		},
	],
	liveness: [
		{
			name: "every closing or replacing session eventually reaches a settled state",
			goal: (s) => s.phase === "active" || s.phase === "settled",
			fair: [
				"settle-late-work",
				"abort-stale-candidate",
				"install-candidate",
				"finish-teardown-a",
				"retry-unfinished-teardown",
				"finish-teardown-b",
				"release-lease-settle",
			],
			brokenVariant: "starveLeaseRelease",
		},
	],
	bounds: { maxStates: 4000, maxCrashes: 1, maxDrops: 0 },
	covers: [
		{
			path: "core/agent-session-runtime.ts",
			symbols: ["AgentSessionRuntime", "prepareAgentSessionRuntime", "SessionRetirementPhase"],
		},
		{
			path: "core/session-shutdown.ts",
			symbols: ["shutdownSessionRuntime", "createSessionShutdownTracker", "joinShutdownOperations"],
		},
		{ path: "core/session-runtime-admission-controller.ts", symbols: ["SessionRuntimeAdmissionController"] },
		{ path: "modes/interactive/queued-message-controller.ts", symbols: ["QueuedMessageController"] },
	],
	variants: {
		releaseLeaseWithLateWork: (spec) =>
			replaceModelStep(spec, releaseLeaseSettleStep.name, {
				guard: (s) =>
					(s.phase === "tearing_down" && s.teardownA === "done" && s.teardownB === "done") ||
					s.phase === "closing",
			}),
		retryFinishedTeardownStep: (spec) =>
			replaceModelStep(spec, retryUnfinishedTeardownStep.name, {
				apply: (s) => [
					{ ...s, phase: "tearing_down", teardownB: "done" },
					{ ...s, phase: "tearing_down", teardownB: "done", stepRetriedAfterDone: true },
				],
			}),
		installStaleCandidateOnQuit: (spec) =>
			replaceModelStep(spec, abortStaleCandidateStep.name, {
				apply: (s) => [
					{ ...s, phase: "closing", quitRequested: false },
					{
						...s,
						phase: "tearing_down",
						teardownA: "pending",
						teardownB: "pending",
						quitRequested: false,
						staleCandidateInstalled: true,
					},
				],
			}),
		dropSendNowOnReject: (spec) =>
			replaceModelStep(spec, rejectReplacementAdmissionStep.name, {
				apply: (s) => [
					{ ...s, phase: "active", sendNowPreserved: true },
					{ ...s, phase: "active", sendNowPreserved: false },
				],
			}),
		starveLeaseRelease: (spec) => withoutModelSteps(spec, releaseLeaseSettleStep.name),
	},
	machine: {
		states: (s) =>
			`${s.phase}:${s.leaseHeld ? "lh1" : "lh0"}:${s.lateWorkPending ? "lw1" : "lw0"}:a${s.teardownA[0]}:b${s.teardownB[0]}:${s.quitRequested ? "q1" : "q0"}:${s.sendNowPreserved ? "sn1" : "sn0"}`,
		events: actions.map((step) => step.name),
	},
});
