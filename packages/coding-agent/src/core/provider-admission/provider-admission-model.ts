/**
 * Finite model of cross-process provider admission, ESTOP fencing, stale-completion cooldown preservation,
 * and admission-ledger hold cleanup (`gate.ts` + `ledger.ts` + `limit-state.ts`).
 */

import { defineModel, type ModelAction, replaceModelStep } from "../../kernel/machine-model.ts";

export type LimitKind = "none" | "rate_limit" | "usage_window";
export type RequestWireState = "idle" | "pre_send" | "wire_sent";

export interface AdmissionModelState {
	limit: LimitKind;
	limitEpoch: 0 | 1;
	estop: boolean;
	/** Durable PID-file holds on disk in ProviderAdmissionLedger. */
	fgLedgerHold: boolean;
	workerLedgerHold: boolean;
	/** Finite per-run admission bounds so interleaved retries cannot form unfair baton-pass cycles. */
	fgDone: boolean;
	fgAborted: boolean;
	workerDone: boolean;
	/** Ghost invariants. */
	staleSuccessClearedLimit: boolean;
	workerBypassedEstop: boolean;
	preSendAbortLeakedHold: boolean;
	/** Volatile per-process stream state lost on crash. */
	fg: RequestWireState;
	worker: RequestWireState;
	fgEpoch: 0 | 1;
	workerEpoch: 0 | 1;
}

type Step = ModelAction<AdmissionModelState>;

const fgAdmitStep: Step = {
	name: "fg-admit",
	actor: "foreground",
	guard: (s) => s.fg === "idle" && !s.fgLedgerHold && !s.fgDone && s.limit === "none",
	apply: (s) => ({ ...s, fg: "pre_send", fgLedgerHold: true, fgEpoch: s.limitEpoch }),
};

const fgMarkWireStep: Step = {
	name: "fg-mark-wire",
	actor: "foreground",
	guard: (s) => s.fg === "pre_send",
	apply: (s) => ({ ...s, fg: "wire_sent" }),
};

const fgAbortPreSendStep: Step = {
	name: "fg-abort-pre-send",
	actor: "foreground",
	guard: (s) => s.fg === "pre_send" && !s.fgAborted,
	apply: (s) => ({ ...s, fg: "idle", fgLedgerHold: false, fgEpoch: 0, fgAborted: true }),
};

const fgFailRateLimitStep: Step = {
	name: "fg-fail-rate-limit",
	actor: "provider",
	guard: (s) => s.fg === "wire_sent",
	apply: (s) => ({
		...s,
		fg: "idle",
		fgLedgerHold: false,
		fgEpoch: 0,
		fgDone: true,
		limit: "rate_limit",
		limitEpoch: 1,
	}),
};

const fgCompleteOkStep: Step = {
	name: "fg-complete-ok",
	actor: "provider",
	guard: (s) => s.fg === "wire_sent",
	apply: (s) => ({
		...s,
		fg: "idle",
		fgLedgerHold: false,
		fgEpoch: 0,
		fgDone: true,
		limit: s.limit === "rate_limit" && s.fgEpoch >= s.limitEpoch ? "none" : s.limit,
	}),
};

const workerAdmitStep: Step = {
	name: "worker-admit",
	actor: "worker",
	guard: (s) => s.worker === "idle" && !s.workerLedgerHold && !s.workerDone && s.limit === "none" && !s.estop,
	apply: (s) => ({ ...s, worker: "pre_send", workerLedgerHold: true, workerEpoch: s.limitEpoch }),
};

const workerMarkWireStep: Step = {
	name: "worker-mark-wire",
	actor: "worker",
	guard: (s) => s.worker === "pre_send",
	apply: (s) => ({ ...s, worker: "wire_sent" }),
};

const workerFailUsageWindowStep: Step = {
	name: "worker-fail-usage-window",
	actor: "provider",
	guard: (s) => s.worker === "wire_sent",
	apply: (s) => ({
		...s,
		worker: "idle",
		workerLedgerHold: false,
		workerEpoch: 0,
		workerDone: true,
		limit: "usage_window",
		limitEpoch: 1,
	}),
};

const workerCompleteOkStep: Step = {
	name: "worker-complete-ok",
	actor: "provider",
	guard: (s) => s.worker === "wire_sent",
	apply: (s) => ({
		...s,
		worker: "idle",
		workerLedgerHold: false,
		workerEpoch: 0,
		workerDone: true,
		// Only a request started strictly at/after the limit epoch clears rate_limit; usage_window never clears by success.
		limit: s.limit === "rate_limit" && s.workerEpoch >= s.limitEpoch ? "none" : s.limit,
	}),
};

const triggerEstopStep: Step = {
	name: "trigger-estop",
	actor: "owner",
	guard: (s) => !s.estop && !s.workerDone,
	apply: (s) => ({ ...s, estop: true }),
};

const clearEstopStep: Step = {
	name: "clear-estop",
	actor: "owner",
	guard: (s) => s.estop,
	apply: (s) => ({ ...s, estop: false }),
};

const cooldownExpireStep: Step = {
	name: "cooldown-expire",
	actor: "provider",
	guard: (s) => s.limit !== "none",
	apply: (s) => ({ ...s, limit: "none", limitEpoch: 0 }),
};

const pruneStaleHoldStep: Step = {
	name: "prune-stale-hold",
	actor: "host",
	guard: (s) => (s.fgLedgerHold && s.fg === "idle") || (s.workerLedgerHold && s.worker === "idle"),
	apply: (s) => ({
		...s,
		fgLedgerHold: s.fg === "idle" ? false : s.fgLedgerHold,
		workerLedgerHold: s.worker === "idle" ? false : s.workerLedgerHold,
	}),
};

const actions: Step[] = [
	fgAdmitStep,
	fgMarkWireStep,
	fgAbortPreSendStep,
	fgFailRateLimitStep,
	fgCompleteOkStep,
	workerAdmitStep,
	workerMarkWireStep,
	workerFailUsageWindowStep,
	workerCompleteOkStep,
	triggerEstopStep,
	clearEstopStep,
	cooldownExpireStep,
	pruneStaleHoldStep,
];

export const PROVIDER_ADMISSION_CASCADES: Readonly<Record<string, readonly string[]>> = {};

export const providerAdmissionModel = defineModel<AdmissionModelState>({
	name: "provider admission gate",
	vars: {
		durable: [
			"limit",
			"limitEpoch",
			"estop",
			"fgLedgerHold",
			"workerLedgerHold",
			"fgDone",
			"fgAborted",
			"workerDone",
			"staleSuccessClearedLimit",
			"workerBypassedEstop",
			"preSendAbortLeakedHold",
		],
		volatile: { fg: "idle", worker: "idle", fgEpoch: 0, workerEpoch: 0 },
	},
	init: [
		{
			limit: "none",
			limitEpoch: 0,
			estop: false,
			fgLedgerHold: false,
			workerLedgerHold: false,
			fgDone: false,
			fgAborted: false,
			workerDone: false,
			staleSuccessClearedLimit: false,
			workerBypassedEstop: false,
			preSendAbortLeakedHold: false,
			fg: "idle",
			worker: "idle",
			fgEpoch: 0,
			workerEpoch: 0,
		},
	],
	actions,
	crashes: [{ actor: "host", volatile: { fg: "idle", worker: "idle", fgEpoch: 0, workerEpoch: 0 } }],
	invariants: [
		{
			name: "older sibling completions never clear a newer shared provider limit",
			holds: (s) => !s.staleSuccessClearedLimit,
			brokenVariant: "staleSuccessClearsLimit",
		},
		{
			name: "ESTOP blocks non-foreground worker admission while foreground keeps admission",
			holds: (s) => !s.workerBypassedEstop,
			brokenVariant: "workerIgnoresEstop",
		},
		{
			name: "pre-send cancellation always releases the ledger hold immediately",
			holds: (s) => !s.preSendAbortLeakedHold,
			brokenVariant: "leakHoldOnPreSendAbort",
		},
	],
	liveness: [
		{
			name: "active ledger holds, limits, and ESTOP eventually drain to quiescent",
			goal: (s) => !s.fgLedgerHold && !s.workerLedgerHold && s.limit === "none" && !s.estop,
			fair: [
				"fg-mark-wire",
				"fg-complete-ok",
				"fg-abort-pre-send",
				"worker-mark-wire",
				"worker-complete-ok",
				"clear-estop",
				"cooldown-expire",
				"prune-stale-hold",
			],
			brokenVariant: "stallOnOrphanedLedgerHold",
		},
	],
	terminal: (s) =>
		s.fgDone && s.workerDone && !s.fgLedgerHold && !s.workerLedgerHold && s.limit === "none" && !s.estop,
	bounds: { maxStates: 1500, maxCrashes: 1, maxDrops: 0 },
	covers: [
		{
			path: "core/provider-admission/gate.ts",
			symbols: ["admitProviderRequest", "withProviderAdmission", "EmergencyStopError", "ModelQuotaExhaustedError"],
		},
		{ path: "core/provider-admission/ledger.ts", symbols: ["ProviderAdmissionLedger"] },
		{
			path: "core/provider-admission/limit-state.ts",
			symbols: ["ProviderLimitStore", "observeProviderResult", "providerLimitFromFailure"],
		},
	],
	variants: {
		staleSuccessClearsLimit: (spec) =>
			replaceModelStep(spec, workerCompleteOkStep.name, {
				apply: (s) => {
					const staleClear = s.limit === "rate_limit" && s.workerEpoch < s.limitEpoch;
					return {
						...s,
						worker: "idle",
						workerLedgerHold: false,
						workerEpoch: 0,
						workerDone: true,
						limit: s.limit === "rate_limit" ? "none" : s.limit,
						staleSuccessClearedLimit: s.staleSuccessClearedLimit || staleClear,
					};
				},
			}),
		workerIgnoresEstop: (spec) =>
			replaceModelStep(spec, workerAdmitStep.name, {
				guard: (s) => s.worker === "idle" && !s.workerLedgerHold && !s.workerDone && s.limit === "none",
				apply: (s) => ({
					...s,
					worker: "pre_send",
					workerLedgerHold: true,
					workerEpoch: s.limitEpoch,
					workerBypassedEstop: s.workerBypassedEstop || s.estop,
				}),
			}),
		leakHoldOnPreSendAbort: (spec) =>
			replaceModelStep(spec, fgAbortPreSendStep.name, {
				apply: (s) => ({ ...s, fg: "idle", fgEpoch: 0, fgAborted: true, preSendAbortLeakedHold: true }),
			}),
		stallOnOrphanedLedgerHold: (spec) => ({
			...spec,
			actions: spec.actions.filter((step) => step.name !== pruneStaleHoldStep.name),
		}),
	},
	machine: {
		states: (s) =>
			`${s.limit}:${s.limitEpoch}:${s.estop ? "stop" : "run"}:${s.fg}${s.fgEpoch}:${s.worker}${s.workerEpoch}:${s.fgLedgerHold ? "F" : "_"}${s.workerLedgerHold ? "W" : "_"}:${s.fgDone ? "fd" : ""}${s.fgAborted ? "fa" : ""}${s.workerDone ? "wd" : ""}`,
		events: actions.map((step) => step.name),
	},
});
