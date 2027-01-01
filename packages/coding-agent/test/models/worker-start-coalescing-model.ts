/** Finite two-caller model of canonical worker admission, replay observation and credential settlement. */
import { defineModel, type ModelAction, replaceModelStep } from "../../src/kernel/machine-model.ts";

type Caller = "absent" | "live" | "cancelled";
type Phase = "preparing" | "admitted" | "settled" | "failed" | "abandoned";
interface StartState {
	phase: Phase;
	callers: [Caller, Caller];
	notices: [number, number];
	admitted: boolean;
	withdrawnAt: [number | null, number | null];
	credential: "pending" | "usable" | "rejected" | "unrequested";
	outcome: "pending" | "success" | "failure";
	replayed: boolean;
}
type Step = ModelAction<StartState>;
const initial: StartState = {
	phase: "preparing",
	callers: ["live", "absent"],
	notices: [0, 0],
	admitted: false,
	withdrawnAt: [null, null],
	credential: "pending",
	outcome: "pending",
	replayed: false,
};
const live = (s: StartState) => s.callers.some((caller) => caller === "live");
const notify = (s: StartState): [number, number] =>
	s.callers.map((caller, i) => (caller === "live" ? 1 : s.notices[i])) as [number, number];
const join: Step = {
	name: "join-replay",
	actor: "caller",
	guard: (s) => s.callers[1] === "absent" && (s.phase === "preparing" || s.phase === "admitted") && live(s),
	apply: (s) => ({ ...s, callers: [s.callers[0], "live"], notices: [s.notices[0], s.admitted ? 1 : 0] }),
};
const cancel = (i: 0 | 1): Step => ({
	name: `withdraw-${i}`,
	actor: "caller",
	guard: (s) => s.callers[i] === "live" && (s.phase === "preparing" || s.phase === "admitted"),
	apply: (s) => {
		const callers: [Caller, Caller] = [...s.callers];
		callers[i] = "cancelled";
		const withdrawnAt: StartState["withdrawnAt"] = [...s.withdrawnAt];
		withdrawnAt[i] = s.notices[i];
		return { ...s, callers, withdrawnAt, phase: callers.includes("live") ? s.phase : "abandoned" };
	},
});
const admit: Step = {
	name: "materialize",
	actor: "runtime",
	guard: (s) => s.phase === "preparing" && live(s),
	apply: (s) => ({ ...s, phase: "admitted", admitted: true, notices: notify(s) }),
};
const refuse: Step = {
	name: "refuse-before-materialization",
	actor: "runtime",
	guard: (s) => s.phase === "preparing" && live(s),
	apply: (s) => ({ ...s, phase: "failed", credential: "unrequested", outcome: "failure" }),
};
const success: Step = {
	name: "settle-credentials",
	actor: "credential",
	guard: (s) => s.phase === "admitted",
	apply: (s) => ({ ...s, phase: "settled", credential: "usable", outcome: "success" }),
};
const failure: Step = {
	name: "reject-credentials",
	actor: "credential",
	guard: (s) => s.phase === "admitted",
	apply: (s) => ({ ...s, phase: "failed", credential: "rejected", outcome: "failure" }),
};
const replay: Step = {
	name: "observe-existing-identity",
	actor: "caller",
	guard: (s) => s.phase === "admitted" && !s.replayed,
	apply: (s) => ({ ...s, replayed: true }),
};
const withdrawFirst = cancel(0);
const actions = [join, withdrawFirst, cancel(1), admit, refuse, success, failure, replay];
export const WORKER_START_COALESCING_CASCADES: Readonly<Record<string, readonly string[]>> = {};
export const workerStartCoalescingModel = defineModel<StartState>({
	name: "worker start coalescing",
	// shortcut: two callers share one process-local flight; durable recovery is modeled separately.
	// Joining after all callers withdraw waits for this flight to settle, then creates a different flight.
	vars: { durable: [], volatile: initial },
	init: [initial],
	actions,
	terminal: (s) => ["settled", "failed", "abandoned"].includes(s.phase),
	invariants: [
		{
			name: "admission notices require canonical materialization",
			holds: (s) => s.admitted || s.notices.every((n) => n === 0),
			brokenVariant: "notifyRefusal",
		},
		{
			name: "every live admitted caller observes its identity",
			holds: (s) => !s.admitted || s.callers.every((caller, i) => caller !== "live" || s.notices[i] > 0),
			brokenVariant: "dropReplayObserver",
		},
		{
			name: "an observer receives its identity at most once",
			holds: (s) => s.notices.every((n) => n <= 1),
			brokenVariant: "notifyReplayTwice",
		},
		{
			name: "withdrawn callers receive no later notice",
			holds: (s) => s.callers.every((caller, i) => caller !== "cancelled" || s.notices[i] === s.withdrawnAt[i]),
			brokenVariant: "retainCancelledObserver",
		},
		{
			name: "a surviving replay caller keeps the shared start alive",
			holds: (s) => s.phase !== "abandoned" || !live(s),
			brokenVariant: "abortSharedStartOnFirstWithdrawal",
		},
		{
			name: "credential rejection cannot report successful startup",
			holds: (s) => s.outcome !== "success" || s.credential === "usable",
			brokenVariant: "swallowCredentialRejection",
		},
	],
	bounds: { maxStates: 2000, maxCrashes: 0, maxDrops: 0 },
	covers: [
		{
			path: "core/delegation/worker-start-phases.ts",
			symbols: ["observeWorkerAdmission", "coalesceWorkerStart", "startCaptured"],
		},
		{
			path: "core/delegation/worker-credential-health.ts",
			symbols: ["awaitWorkerStartSettlement", "WorkerStartSettlement"],
		},
		{ path: "core/tools/assign-batch-context.ts", symbols: ["assignBatchContext"] },
	],
	variants: {
		notifyRefusal: (spec) =>
			replaceModelStep(spec, refuse.name, {
				apply: (s) => ({
					...s,
					phase: "failed",
					credential: "unrequested",
					outcome: "failure",
					notices: notify(s),
				}),
			}),
		dropReplayObserver: (spec) =>
			replaceModelStep(spec, join.name, { apply: (s) => ({ ...s, callers: [s.callers[0], "live"] }) }),
		notifyReplayTwice: (spec) =>
			replaceModelStep(spec, replay.name, {
				apply: (s) => ({
					...s,
					replayed: true,
					notices: s.notices.map((n, i) => (s.callers[i] === "live" && n > 0 ? n + 1 : n)) as [number, number],
				}),
			}),
		retainCancelledObserver: (spec) =>
			replaceModelStep(spec, admit.name, {
				apply: (s) => ({
					...s,
					phase: "admitted",
					admitted: true,
					notices: s.callers.map((caller, i) => (caller !== "absent" ? 1 : s.notices[i])) as [number, number],
				}),
			}),
		abortSharedStartOnFirstWithdrawal: (spec) =>
			replaceModelStep(spec, withdrawFirst.name, {
				apply: (s) => ({
					...s,
					callers: ["cancelled", s.callers[1]],
					withdrawnAt: [s.notices[0], s.withdrawnAt[1]],
					phase: "abandoned",
				}),
			}),
		swallowCredentialRejection: (spec) =>
			replaceModelStep(spec, failure.name, {
				apply: (s) => ({ ...s, phase: "settled", credential: "rejected", outcome: "success" }),
			}),
	},
	machine: {
		states: (s) =>
			s.phase === "preparing" || s.phase === "admitted"
				? `${s.phase}_${s.callers.filter((caller) => caller === "live").length === 2 ? "shared" : "single"}`
				: s.phase,
		events: actions.map((step) => step.name),
	},
});
