/**
 * Finite model of the durable outbox claim-effect-settle protocol. Directly executes `stepOutboxState` from
 * `outbox-machine.ts` so the checked model and runtime choreography share one transition table.
 */

import { defineModel, type ModelAction, type ModelSpec } from "./machine-model.ts";
import { type OutboxState, stepOutboxState } from "./outbox-machine.ts";

interface OutboxModelState {
	durable: OutboxState;
	inFlight: boolean;
	/** Bounds definite pre-send retries in the finite model so non-fair transport loops don't starve liveness. */
	unsentRetried: boolean;
	/** Whether an effect ran and its external delivery may have occurred before failing or crashing. */
	effectMayHaveHappened: boolean;
	/** A second automatic effect ran after an earlier unknown outcome without explicit human override. */
	duplicateSend: boolean;
	/** An ambiguous failure released the claim back to `pending` automatically. */
	ambiguousRelease: boolean;
	/** A settled record transitioned out of `settled`. */
	settledViolated: boolean;
}

type Step = ModelAction<OutboxModelState>;
type Spec = ModelSpec<OutboxModelState>;

function enterClaimed(
	state: OutboxModelState,
	overrides: Partial<Pick<OutboxModelState, "duplicateSend" | "settledViolated">> = {},
): OutboxModelState {
	return {
		...state,
		durable: "claimed",
		inFlight: true,
		...overrides,
	};
}

function applyEffectFailure(
	state: OutboxModelState,
	disposition: "unsent" | "unknown",
	allowRelease: boolean,
): OutboxModelState {
	const next = allowRelease
		? stepOutboxState(state.durable, { kind: "effect_fail", disposition })
		: stepOutboxState(state.durable, { kind: "effect_fail", disposition: "unknown" });
	return {
		...state,
		durable: next,
		inFlight: false,
		effectMayHaveHappened: state.effectMayHaveHappened || disposition === "unknown",
		ambiguousRelease: state.ambiguousRelease || (disposition === "unknown" && next === "pending"),
	};
}

const claimStep: Step = {
	name: "claim",
	actor: "host",
	guard: (s) => s.durable === "pending" && !s.inFlight,
	apply: (s) =>
		enterClaimed(
			{ ...s, durable: stepOutboxState(s.durable, { kind: "claim" }) },
			{ duplicateSend: s.duplicateSend || s.effectMayHaveHappened },
		),
};

const humanReclaimStep: Step = {
	name: "reclaim-unknown",
	actor: "owner",
	guard: (s) => s.durable === "unknown" && !s.inFlight,
	apply: (s) => ({
		...s,
		durable: stepOutboxState(s.durable, { kind: "reclaim_unknown" }),
		inFlight: true,
		// Explicit human reclaim after inspecting unknown outcome resets the unverified ambiguity flag.
		effectMayHaveHappened: false,
	}),
};

const effectOkStep: Step = {
	name: "effect-ok-settle",
	actor: "host",
	guard: (s) => s.durable === "claimed" && s.inFlight,
	apply: (s) => ({
		...s,
		durable: stepOutboxState(s.durable, { kind: "effect_ok" }),
		inFlight: false,
	}),
};

const settleFailStep: Step = {
	name: "settle-fail",
	actor: "host",
	guard: (s) => s.durable === "claimed" && s.inFlight,
	apply: (s) => ({
		...s,
		durable: stepOutboxState(s.durable, { kind: "settle_fail" }),
		inFlight: false,
		effectMayHaveHappened: true,
	}),
};

const failUnsentStep: Step = {
	name: "effect-fail-unsent",
	actor: "transport",
	guard: (s) => s.durable === "claimed" && s.inFlight && !s.unsentRetried,
	apply: (s) => ({ ...applyEffectFailure(s, "unsent", true), unsentRetried: true }),
};

const failUnknownStep: Step = {
	name: "effect-fail-unknown",
	actor: "transport",
	guard: (s) => s.durable === "claimed" && s.inFlight,
	apply: (s) => applyEffectFailure(s, "unknown", true),
};

const crashReconcileStep: Step = {
	name: "reconcile-interrupted-claim",
	actor: "host",
	guard: (s) => s.durable === "claimed" && !s.inFlight,
	apply: (s) => ({
		...s,
		durable: stepOutboxState(s.durable, { kind: "crash_while_claimed" }),
		effectMayHaveHappened: true,
	}),
};

const actions: Step[] = [
	claimStep,
	humanReclaimStep,
	effectOkStep,
	settleFailStep,
	failUnsentStep,
	failUnknownStep,
	crashReconcileStep,
];

function replaceStep(spec: Spec, stepName: string, patch: Partial<Pick<Step, "guard" | "apply">>): Spec {
	return {
		...spec,
		actions: spec.actions.map((step) => (step.name === stepName ? { ...step, ...patch } : step)),
	};
}

export const OUTBOX_CASCADES: Readonly<Record<string, readonly string[]>> = {
	releaseOnUnknown: [
		"no automatic duplicate effect after an unverified unknown outcome",
		"every claimed effect reaches settled or unknown without endless automatic retries",
	],
};

export const outboxIdempotencyModel = defineModel<OutboxModelState>({
	name: "outbox idempotency",
	vars: {
		durable: [
			"durable",
			"unsentRetried",
			"effectMayHaveHappened",
			"duplicateSend",
			"ambiguousRelease",
			"settledViolated",
		],
		volatile: { inFlight: false },
	},
	init: [
		{
			durable: "pending",
			inFlight: false,
			unsentRetried: false,
			effectMayHaveHappened: false,
			duplicateSend: false,
			ambiguousRelease: false,
			settledViolated: false,
		},
	],
	actions,
	crashes: [{ actor: "host", volatile: { inFlight: false } }],
	invariants: [
		{
			name: "ambiguous transport failure never releases a claim to pending",
			holds: (s) => !s.ambiguousRelease,
			brokenVariant: "releaseOnUnknown",
		},
		{
			name: "no automatic duplicate effect after an unverified unknown outcome",
			holds: (s) => !s.duplicateSend,
			brokenVariant: "autoRetryUnknown",
		},
		{
			name: "settled outbox records never leave settled state",
			holds: (s) => !s.settledViolated,
			brokenVariant: "resetSettled",
		},
	],
	liveness: [
		{
			name: "every claimed effect reaches settled or unknown without endless automatic retries",
			goal: (s) => s.durable === "settled" || s.durable === "unknown",
			fair: ["claim", "effect-ok-settle", "reconcile-interrupted-claim"],
			brokenVariant: "loopOnUnsentWithoutSettle",
		},
	],
	terminal: (s) => s.durable === "settled",
	bounds: { maxStates: 500, maxCrashes: 2, maxDrops: 0 },
	covers: [
		{ path: "kernel/outbox-machine.ts", symbols: ["stepOutboxState", "shouldReleaseOutboxClaim"] },
		{ path: "kernel/outbox.ts", symbols: ["claimThenEffect", "OutboxClaim"] },
	],
	variants: {
		releaseOnUnknown: (spec: Spec) =>
			replaceStep(spec, failUnknownStep.name, {
				apply: (s) => ({
					...s,
					durable: "pending",
					inFlight: false,
					effectMayHaveHappened: true,
					ambiguousRelease: true,
				}),
			}),
		autoRetryUnknown: (spec: Spec) =>
			replaceStep(spec, claimStep.name, {
				guard: (s) => (s.durable === "pending" || s.durable === "unknown") && !s.inFlight,
				apply: (s) => enterClaimed(s, { duplicateSend: s.duplicateSend || s.effectMayHaveHappened }),
			}),
		resetSettled: (spec: Spec) =>
			replaceStep(spec, claimStep.name, {
				guard: (s) => (s.durable === "pending" || s.durable === "settled") && !s.inFlight,
				apply: (s) => enterClaimed(s, { settledViolated: s.settledViolated || s.durable === "settled" }),
			}),
		loopOnUnsentWithoutSettle: (spec: Spec) =>
			replaceStep(
				{ ...spec, actions: spec.actions.filter((step) => step.name !== effectOkStep.name) },
				failUnsentStep.name,
				{
					guard: (s) => s.durable === "claimed" && s.inFlight,
					apply: (s) => applyEffectFailure(s, "unsent", true),
				},
			),
	},
	machine: { states: (s) => s.durable, events: actions.map((step) => step.name) },
});
