/**
 * Finite model of the continuous-chat summary spend circuit and receipt custody protocol
 * (`continuous-chat-spend.ts` + `semantic-usage-journal.ts`).
 */

import { defineModel, type ModelAction, replaceModelStep } from "../../kernel/machine-model.ts";

export type SpendCircuitPhase = "none" | "reserved" | "flight" | "unknown" | "held" | "settled";
export type SpendAckPhase = "none" | "awaiting_confirm" | "started";
export type SpendJournalState = "empty" | "canonical" | "undispatched" | "acknowledged";

export interface SpendModelState {
	circuit: SpendCircuitPhase;
	pendingCancel: boolean;
	pendingAck: SpendAckPhase;
	journal: SpendJournalState;
	/** Ghost: a crashed in-flight attempt reconciled directly back to reserved/retry instead of unknown. */
	reconciledCrashToRetry: boolean;
	/** Ghost: pendingAck settled without first transitioning through ackStarted. */
	settledOverPendingAck: boolean;
	/** Ghost: pendingCancel cleared without writing an undispatched marker to the semantic journal. */
	lostPendingCancel: boolean;
	/** Volatile process ownership lost across crash/restart. */
	inFlightAttempt: boolean;
	reservedInMemory: boolean;
}

type Step = ModelAction<SpendModelState>;

const claimStep: Step = {
	name: "claim",
	actor: "host",
	guard: (s) => s.circuit === "none" && !s.inFlightAttempt && !s.reservedInMemory,
	apply: (s) => ({ ...s, circuit: "reserved", reservedInMemory: true }),
};

const attemptPhysicalStep: Step = {
	name: "attempt-physical",
	actor: "host",
	guard: (s) => s.circuit === "reserved" && s.reservedInMemory && !s.inFlightAttempt,
	apply: (s) => ({ ...s, circuit: "flight", reservedInMemory: false, inFlightAttempt: true }),
};

const settleUndispatchedStep: Step = {
	name: "settle-undispatched",
	actor: "host",
	guard: (s) => s.circuit === "reserved" && s.reservedInMemory && !s.inFlightAttempt,
	apply: (s) => ({ ...s, circuit: "held", reservedInMemory: false, pendingCancel: true }),
};

const dispatchOkDebitStep: Step = {
	name: "dispatch-ok-debit",
	actor: "host",
	guard: (s) => s.circuit === "flight" && s.inFlightAttempt,
	apply: (s) => ({
		...s,
		circuit: "settled",
		inFlightAttempt: false,
		journal: "canonical",
		pendingAck: "awaiting_confirm",
	}),
};

const dispatchFailUnknownStep: Step = {
	name: "dispatch-fail-unknown",
	actor: "transport",
	guard: (s) => s.circuit === "flight" && s.inFlightAttempt,
	apply: (s) => ({ ...s, circuit: "unknown", inFlightAttempt: false }),
};

const reconcileCrashedReservedStep: Step = {
	name: "reconcile-crashed-reserved",
	actor: "host",
	guard: (s) => s.circuit === "reserved" && !s.reservedInMemory,
	apply: (s) => ({ ...s, circuit: "held", pendingCancel: true }),
};

const reconcileCrashedFlightUnknownStep: Step = {
	name: "reconcile-crashed-flight-unknown",
	actor: "host",
	guard: (s) => s.circuit === "flight" && !s.inFlightAttempt,
	apply: (s) => ({ ...s, circuit: "unknown" }),
};

const reconcileRecoveredReceiptStep: Step = {
	name: "reconcile-recovered-receipt",
	actor: "host",
	guard: (s) => ((s.circuit === "flight" && !s.inFlightAttempt) || s.circuit === "unknown") && s.pendingAck === "none",
	apply: (s) => ({ ...s, circuit: "held", journal: "canonical", pendingAck: "awaiting_confirm" }),
};

const manualRepairUnresolvedStep: Step = {
	name: "manual-repair-unresolved",
	actor: "owner",
	guard: (s) =>
		s.circuit === "unknown" || ((s.circuit === "held" || s.circuit === "settled") && s.pendingAck !== "none"),
	apply: (s) => ({ ...s, circuit: "settled", pendingAck: "none" }),
};

const ackStartStep: Step = {
	name: "ack-start",
	actor: "host",
	guard: (s) => (s.circuit === "held" || s.circuit === "settled") && s.pendingAck === "awaiting_confirm",
	apply: (s) => ({ ...s, pendingAck: "started" }),
};

const ackJournalStep: Step = {
	name: "ack-journal",
	actor: "host",
	guard: (s) =>
		(s.circuit === "held" || s.circuit === "settled") && s.pendingAck === "started" && s.journal !== "acknowledged",
	apply: (s) => ({ ...s, journal: "acknowledged" }),
};

const ackConfirmStep: Step = {
	name: "ack-confirm",
	actor: "host",
	guard: (s) =>
		(s.circuit === "held" || s.circuit === "settled") && s.pendingAck === "started" && s.journal === "acknowledged",
	apply: (s) => ({ ...s, pendingAck: "none" }),
};

const drainPendingCancelStep: Step = {
	name: "drain-pending-cancel",
	actor: "host",
	guard: (s) => s.pendingCancel,
	apply: (s) => ({ ...s, pendingCancel: false, journal: "undispatched" }),
};

const cooldownSettleStep: Step = {
	name: "cooldown-settle",
	actor: "host",
	guard: (s) => s.circuit === "held" && !s.pendingCancel && s.pendingAck === "none",
	apply: (s) => ({ ...s, circuit: "settled" }),
};

const actions: Step[] = [
	claimStep,
	attemptPhysicalStep,
	settleUndispatchedStep,
	dispatchOkDebitStep,
	dispatchFailUnknownStep,
	reconcileCrashedReservedStep,
	reconcileCrashedFlightUnknownStep,
	reconcileRecoveredReceiptStep,
	manualRepairUnresolvedStep,
	ackStartStep,
	ackJournalStep,
	ackConfirmStep,
	drainPendingCancelStep,
	cooldownSettleStep,
];

export const CONTINUOUS_CHAT_SPEND_CASCADES: Readonly<Record<string, readonly string[]>> = {};

export const continuousChatSpendModel = defineModel<SpendModelState>({
	name: "continuous-chat spend custody",
	vars: {
		durable: [
			"circuit",
			"pendingCancel",
			"pendingAck",
			"journal",
			"reconciledCrashToRetry",
			"settledOverPendingAck",
			"lostPendingCancel",
		],
		volatile: { inFlightAttempt: false, reservedInMemory: false },
	},
	init: [
		{
			circuit: "none",
			pendingCancel: false,
			pendingAck: "none",
			journal: "empty",
			reconciledCrashToRetry: false,
			settledOverPendingAck: false,
			lostPendingCancel: false,
			inFlightAttempt: false,
			reservedInMemory: false,
		},
	],
	actions,
	crashes: [{ actor: "host", volatile: { inFlightAttempt: false, reservedInMemory: false } }],
	invariants: [
		{
			name: "crashed in-flight attempts always reconcile to unknown or recovered debit rather than auto-retrying",
			holds: (s) => !s.reconciledCrashToRetry,
			brokenVariant: "retryCrashedFlight",
		},
		{
			name: "pendingAck never settles before ackStarted confirms journal acknowledgement",
			holds: (s) => !s.settledOverPendingAck,
			brokenVariant: "skipAckStart",
		},
		{
			name: "pendingCancel is cleared only after marking undispatched spend in the journal",
			holds: (s) => !s.lostPendingCancel,
			brokenVariant: "dropPendingCancel",
		},
	],
	liveness: [
		{
			name: "every claimed summary spend circuit resolves to settled with no queued cancel or ack",
			goal: (s) => s.circuit === "settled" && !s.pendingCancel && s.pendingAck === "none",
			fair: [
				"claim",
				"attempt-physical",
				"dispatch-ok-debit",
				"reconcile-crashed-reserved",
				"reconcile-crashed-flight-unknown",
				"reconcile-recovered-receipt",
				"ack-start",
				"ack-journal",
				"ack-confirm",
				"drain-pending-cancel",
				"cooldown-settle",
			],
			brokenVariant: "stallPendingAck",
		},
	],
	terminal: (s) => s.circuit === "settled" && !s.pendingCancel && s.pendingAck === "none",
	bounds: { maxStates: 600, maxCrashes: 2, maxDrops: 0 },
	covers: [
		{
			path: "core/memory/continuous-chat-spend.ts",
			symbols: [
				"ContinuousChatSpendMeter",
				"ContinuousChatAccountingUnresolved",
				"ContinuousChatAccountingClaimWriteError",
				"sessionContinuousChatSpendMeter",
			],
		},
		{
			path: "core/cost/semantic-usage-journal.ts",
			symbols: ["reconcileCanonicalSummarySpend", "acknowledgeSummarySpend", "markUndispatchedSummarySpend"],
		},
	],
	variants: {
		retryCrashedFlight: (spec) =>
			replaceModelStep(spec, reconcileCrashedFlightUnknownStep.name, {
				apply: (s) => ({
					...s,
					circuit: "reserved",
					reservedInMemory: true,
					reconciledCrashToRetry: true,
				}),
			}),
		skipAckStart: (spec) =>
			replaceModelStep(spec, ackConfirmStep.name, {
				guard: (s) => (s.circuit === "held" || s.circuit === "settled") && s.pendingAck !== "none",
				apply: (s) => ({
					...s,
					circuit: "settled",
					pendingAck: "none",
					settledOverPendingAck: s.settledOverPendingAck || s.pendingAck === "awaiting_confirm",
				}),
			}),
		dropPendingCancel: (spec) =>
			replaceModelStep(spec, drainPendingCancelStep.name, {
				apply: (s) => ({ ...s, pendingCancel: false, lostPendingCancel: true }),
			}),
		stallPendingAck: (spec) => ({
			...spec,
			actions: spec.actions.filter(
				(step) => step.name !== ackConfirmStep.name && step.name !== manualRepairUnresolvedStep.name,
			),
		}),
	},
	machine: {
		states: (s) => `${s.circuit}:${s.pendingAck}:${s.pendingCancel ? "cancel" : "clean"}:${s.journal}`,
		events: actions.map((step) => step.name),
	},
});
