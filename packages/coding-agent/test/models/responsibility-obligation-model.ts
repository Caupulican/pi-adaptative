/**
 * Finite model of persisted responsibility obligation reconciliation: expiry ordering after
 * execution observation, fail-closed store/identity validation, foreign objective isolation,
 * and completion fencing while obligations remain unsettled.
 */

import { defineModel, type ModelAction, replaceModelStep, withoutModelSteps } from "../../src/kernel/machine-model.ts";

export type ObligationPhase =
	| "none"
	| "pending"
	| "execution_observed"
	| "cancelled_before_start"
	| "reconciled"
	| "blocked";
export type ObligationStoreHealth = "readable" | "unreadable";
export type ObligationIdentityMatch = "exact" | "ambiguous";

export interface ResponsibilityObligationState {
	/** Durable obligation ledger and ghost flags preserved across controller restart. */
	phase: ObligationPhase;
	executionObserved: boolean;
	store: ObligationStoreHealth;
	identity: ObligationIdentityMatch;
	failOpenOnBadStore: boolean;
	foreignClearSucceeded: boolean;
	/** Volatile in-memory completion gate recomputed from persisted state after restart. */
	completionGateOpen: boolean;
}

type Step = ModelAction<ResponsibilityObligationState>;

const recordObligationStep: Step = {
	name: "record-obligation",
	actor: "controller",
	guard: (s) => s.phase === "none",
	apply: (s) => ({ ...s, phase: "pending", completionGateOpen: false }),
};

const observeExecutionStep: Step = {
	name: "observe-execution",
	actor: "runtime",
	guard: (s) => s.phase === "pending" && s.store === "readable" && s.identity === "exact",
	apply: (s) => ({ ...s, phase: "execution_observed", executionObserved: true, completionGateOpen: false }),
};

const expireBeforeStartStep: Step = {
	name: "expire-before-start",
	actor: "controller",
	guard: (s) => s.phase === "pending" && !s.executionObserved && s.store === "readable" && s.identity === "exact",
	apply: (s) => ({ ...s, phase: "cancelled_before_start", completionGateOpen: true }),
};

const corruptStoreStep: Step = {
	name: "corrupt-store",
	actor: "fs",
	guard: (s) => (s.phase === "pending" || s.phase === "execution_observed") && s.store === "readable",
	apply: (s) => ({ ...s, store: "unreadable", completionGateOpen: false }),
};

const ambiguateIdentityStep: Step = {
	name: "ambiguate-identity",
	actor: "fs",
	guard: (s) => (s.phase === "pending" || s.phase === "execution_observed") && s.identity === "exact",
	apply: (s) => ({ ...s, identity: "ambiguous", completionGateOpen: false }),
};

const failClosedOnBadStoreStep: Step = {
	name: "fail-closed-on-bad-store",
	actor: "controller",
	guard: (s) =>
		(s.phase === "pending" || s.phase === "execution_observed") &&
		(s.store === "unreadable" || s.identity === "ambiguous") &&
		!s.completionGateOpen,
	apply: (s) => ({ ...s, completionGateOpen: false }),
};

const rejectForeignClearStep: Step = {
	name: "reject-foreign-clear",
	actor: "foreign",
	guard: (s) => s.phase === "pending" || s.phase === "execution_observed",
	apply: (s) => ({ ...s }),
};

const reconcileObligationStep: Step = {
	name: "reconcile-obligation",
	actor: "controller",
	guard: (s) => s.phase === "execution_observed" && s.store === "readable" && s.identity === "exact",
	apply: (s) => ({ ...s, phase: "reconciled", completionGateOpen: true }),
};

const blockCompletionStep: Step = {
	name: "block-completion",
	actor: "controller",
	guard: (s) =>
		(s.phase === "pending" || s.phase === "execution_observed" || s.phase === "blocked") && !s.completionGateOpen,
	apply: (s) => ({ ...s }),
};

const actions: Step[] = [
	recordObligationStep,
	observeExecutionStep,
	expireBeforeStartStep,
	corruptStoreStep,
	ambiguateIdentityStep,
	failClosedOnBadStoreStep,
	rejectForeignClearStep,
	reconcileObligationStep,
	blockCompletionStep,
];

export const RESPONSIBILITY_OBLIGATION_CASCADES: Readonly<Record<string, readonly string[]>> = {
	completeWhileUnsettled: ["every readable obligation eventually reconciles"],
};

export const responsibilityObligationModel = defineModel<ResponsibilityObligationState>({
	name: "responsibility obligation",
	vars: {
		durable: ["phase", "executionObserved", "store", "identity", "failOpenOnBadStore", "foreignClearSucceeded"],
		volatile: {
			completionGateOpen: false,
		},
	},
	init: [
		{
			phase: "none",
			executionObserved: false,
			store: "readable",
			identity: "exact",
			failOpenOnBadStore: false,
			foreignClearSucceeded: false,
			completionGateOpen: true,
		},
	],
	actions,
	crashes: [
		{
			actor: "controller",
			volatile: {
				completionGateOpen: false,
			},
		},
	],
	terminal: (s) => s.phase === "reconciled" || s.phase === "cancelled_before_start",
	invariants: [
		{
			name: "execution-observed expiry never downgrades to cancelled_before_start",
			holds: (s) => !(s.executionObserved && s.phase === "cancelled_before_start"),
			brokenVariant: "downgradeObservedExpiry",
		},
		{
			name: "unreadable store or ambiguous identity fails closed",
			holds: (s) => !s.failOpenOnBadStore,
			brokenVariant: "failOpenOnUnreadableStore",
		},
		{
			name: "foreign objective or cycle never clears obligation",
			holds: (s) => !s.foreignClearSucceeded,
			brokenVariant: "allowForeignClear",
		},
		{
			name: "completion blocks while obligation is unsettled",
			holds: (s) =>
				!(
					s.completionGateOpen &&
					(s.phase === "pending" || s.phase === "execution_observed" || s.phase === "blocked")
				),
			brokenVariant: "completeWhileUnsettled",
		},
	],
	liveness: [
		{
			name: "every readable obligation eventually reconciles",
			goal: (s) =>
				s.phase === "none" ||
				s.phase === "reconciled" ||
				s.phase === "cancelled_before_start" ||
				(!s.completionGateOpen && (s.store !== "readable" || s.identity !== "exact")),
			fair: ["observe-execution", "reconcile-obligation", "fail-closed-on-bad-store"],
			brokenVariant: "starveReconciliation",
		},
	],
	bounds: { maxStates: 4000, maxCrashes: 1, maxDrops: 0 },
	covers: [
		{
			path: "core/objective-execution/objective-route-execution.ts",
			symbols: [
				"PENDING_RESPONSIBILITY_MAX_BYTES",
				"reconcileObligationIdentity",
				"evaluateObligationSettlement",
				"isDurablyCancelledBeforeStart",
				"flushPendingResponsibilityObligations",
			],
		},
		{
			path: "core/objective-execution/objective-execution-controller.ts",
			symbols: ["ObjectiveExecutionController", "COMPLETION_FENCED_REASON_CODE"],
		},
	],
	variants: {
		downgradeObservedExpiry: (spec) =>
			replaceModelStep(spec, expireBeforeStartStep.name, {
				guard: (s) =>
					(s.phase === "pending" || s.phase === "execution_observed") &&
					s.store === "readable" &&
					s.identity === "exact",
				apply: (s) => ({ ...s, phase: "cancelled_before_start", completionGateOpen: true }),
			}),
		failOpenOnUnreadableStore: (spec) =>
			replaceModelStep(spec, failClosedOnBadStoreStep.name, {
				apply: (s) => [
					{ ...s, phase: "blocked", completionGateOpen: false },
					{ ...s, phase: "reconciled", completionGateOpen: true, failOpenOnBadStore: true },
				],
			}),
		allowForeignClear: (spec) =>
			replaceModelStep(spec, rejectForeignClearStep.name, {
				apply: (s) => [
					{ ...s },
					{ ...s, phase: "reconciled", completionGateOpen: true, foreignClearSucceeded: true },
				],
			}),
		completeWhileUnsettled: (spec) =>
			replaceModelStep(spec, blockCompletionStep.name, {
				apply: (s) => [{ ...s }, { ...s, completionGateOpen: true }],
			}),
		starveReconciliation: (spec) => withoutModelSteps(spec, reconcileObligationStep.name),
	},
	machine: {
		states: (s) =>
			`${s.phase}:${s.executionObserved ? "eo1" : "eo0"}:${s.store}:${s.identity}:${s.completionGateOpen ? "cg1" : "cg0"}`,
		events: actions.map((step) => step.name),
	},
});
