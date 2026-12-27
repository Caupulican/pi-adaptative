/**
 * Finite model of bound deploy adapter lifecycle: explicit adapterId pinning, exact-registration observation,
 * single-read deploy/observe result fields, receipt revision/public-field verification, and fail-closed missing adapters.
 */

import { defineModel, type ModelAction, replaceModelStep, withoutModelSteps } from "../../src/kernel/machine-model.ts";

export type BoundDeployPhase = "idle" | "bound" | "deployed" | "observed" | "proven" | "failed";
export type RequestedAdapterKind = "explicit_match" | "explicit_missing";
export type RegistrationId = "none" | "reg_a" | "reg_b";

export interface BoundDeliveryLifecycleState {
	/** Durable intent and ghost flag preserved across coordinator restart. */
	requestedAdapter: RequestedAdapterKind;
	wrongRegistrationObserved: boolean;
	/** Volatile binding and receipt verification progress lost on coordinator restart. */
	phase: BoundDeployPhase;
	boundReg: RegistrationId;
	deployedReg: RegistrationId;
	deployReadCount: 0 | 1 | 2;
	observeReadCount: 0 | 1 | 2;
	revisionVerified: boolean;
	publicOnlyReceipt: boolean;
}

type Step = ModelAction<BoundDeliveryLifecycleState>;

const requestMissingAdapterStep: Step = {
	name: "request-missing-adapter",
	actor: "intent",
	guard: (s) => s.phase === "idle" && s.requestedAdapter === "explicit_match",
	apply: (s) => ({ ...s, requestedAdapter: "explicit_missing" }),
};

const bindAdapterStep: Step = {
	name: "bind-adapter",
	actor: "registry",
	guard: (s) => s.phase === "idle" && s.requestedAdapter === "explicit_match",
	apply: (s) => ({ ...s, phase: "bound", boundReg: "reg_a" }),
};

const rejectMissingAdapterStep: Step = {
	name: "reject-missing-adapter",
	actor: "registry",
	guard: (s) => s.phase === "idle" && s.requestedAdapter === "explicit_missing",
	apply: (s) => ({ ...s, phase: "failed" }),
};

const dispatchDeployStep: Step = {
	name: "dispatch-deploy",
	actor: "adapter",
	guard: (s) => s.phase === "bound" && s.boundReg === "reg_a",
	apply: (s) => ({ ...s, phase: "deployed", deployedReg: "reg_a", deployReadCount: 1 }),
};

const dispatchFailStep: Step = {
	name: "dispatch-fail",
	actor: "adapter",
	guard: (s) => s.phase === "bound",
	apply: (s) => ({ ...s, phase: "failed" }),
};

const observeDeployStep: Step = {
	name: "observe-deploy",
	actor: "adapter",
	guard: (s) => s.phase === "deployed" && s.boundReg !== "none" && s.deployedReg === s.boundReg,
	apply: (s) => ({ ...s, phase: "observed", observeReadCount: 1 }),
};

const observeFailStep: Step = {
	name: "observe-fail",
	actor: "adapter",
	guard: (s) => s.phase === "deployed",
	apply: (s) => ({ ...s, phase: "failed" }),
};

const verifyReceiptStep: Step = {
	name: "verify-receipt",
	actor: "coordinator",
	guard: (s) => s.phase === "observed" && s.deployReadCount === 1 && s.observeReadCount === 1,
	apply: (s) => ({ ...s, phase: "proven", revisionVerified: true, publicOnlyReceipt: true }),
};

const resetIntentStep: Step = {
	name: "reset-intent",
	actor: "intent",
	guard: (s) => s.phase === "proven" || s.phase === "failed",
	apply: (s) => ({
		...s,
		requestedAdapter: "explicit_match",
		phase: "idle",
		boundReg: "none",
		deployedReg: "none",
		deployReadCount: 0,
		observeReadCount: 0,
		revisionVerified: false,
		publicOnlyReceipt: false,
	}),
};

const actions: Step[] = [
	requestMissingAdapterStep,
	bindAdapterStep,
	rejectMissingAdapterStep,
	dispatchDeployStep,
	dispatchFailStep,
	observeDeployStep,
	observeFailStep,
	verifyReceiptStep,
	resetIntentStep,
];

export const BOUND_DELIVERY_LIFECYCLE_CASCADES: Readonly<Record<string, readonly string[]>> = {
	dispatchFallbackAdapter: ["every deploy intent terminates in proven or failed"],
	doubleReadResultField: ["every deploy intent terminates in proven or failed"],
};

export const boundDeliveryLifecycleModel = defineModel<BoundDeliveryLifecycleState>({
	name: "bound delivery lifecycle",
	vars: {
		durable: ["requestedAdapter", "wrongRegistrationObserved"],
		volatile: {
			phase: "idle",
			boundReg: "none",
			deployedReg: "none",
			deployReadCount: 0,
			observeReadCount: 0,
			revisionVerified: false,
			publicOnlyReceipt: false,
		},
	},
	init: [
		{
			requestedAdapter: "explicit_match",
			wrongRegistrationObserved: false,
			phase: "idle",
			boundReg: "none",
			deployedReg: "none",
			deployReadCount: 0,
			observeReadCount: 0,
			revisionVerified: false,
			publicOnlyReceipt: false,
		},
	],
	actions,
	crashes: [
		{
			actor: "coordinator",
			volatile: {
				phase: "idle",
				boundReg: "none",
				deployedReg: "none",
				deployReadCount: 0,
				observeReadCount: 0,
				revisionVerified: false,
				publicOnlyReceipt: false,
			},
		},
	],
	invariants: [
		{
			name: "explicit adapterId never dispatches to a different adapter",
			holds: (s) => s.deployedReg === "none" || s.deployedReg === s.boundReg,
			brokenVariant: "dispatchFallbackAdapter",
		},
		{
			name: "observe only runs on the exact registration that deployed",
			holds: (s) => !s.wrongRegistrationObserved,
			brokenVariant: "observeStaleRegistration",
		},
		{
			name: "deploy and observe result fields are read at most once",
			holds: (s) => s.deployReadCount <= 1 && s.observeReadCount <= 1,
			brokenVariant: "doubleReadResultField",
		},
		{
			name: "proven deploy receipt verifies revision and exposes only public fields",
			holds: (s) => s.phase !== "proven" || (s.revisionVerified && s.publicOnlyReceipt),
			brokenVariant: "exposePrivateReceiptField",
		},
		{
			name: "missing explicit adapter never reaches deployed or proven",
			holds: (s) =>
				!(
					s.requestedAdapter === "explicit_missing" &&
					(s.phase === "deployed" || s.phase === "observed" || s.phase === "proven")
				),
			brokenVariant: "deployMissingAdapter",
		},
	],
	liveness: [
		{
			name: "every deploy intent terminates in proven or failed",
			goal: (s) => s.phase === "proven" || s.phase === "failed",
			fair: ["bind-adapter", "reject-missing-adapter", "dispatch-deploy", "observe-deploy", "verify-receipt"],
			brokenVariant: "starveReceiptVerify",
		},
	],
	bounds: { maxStates: 4000, maxCrashes: 1, maxDrops: 0 },
	covers: [
		{
			path: "core/objective-execution/delivery-intent.ts",
			symbols: ["ResolvedPushTarget", "endpointMatchesPinned"],
		},
		{
			path: "core/objective-execution/delivery-coordinator.ts",
			symbols: ["executeDelivery", "deliveryReceiptFailed", "deliveryHasRecordedReceipt"],
		},
		{
			path: "core/objective-execution/release-delivery.ts",
			symbols: ["DEPLOY_BINDING_MACHINE", "TrustedDeployAdapterRegistry", "createRepoReleaseDelivery"],
		},
		{
			path: "core/objective-execution/delivery-bundle.ts",
			symbols: ["DeliveryTerminalStatus", "SideEffectReceipt"],
		},
	],
	variants: {
		dispatchFallbackAdapter: (spec) =>
			replaceModelStep(spec, dispatchDeployStep.name, {
				apply: (s) => [
					{ ...s, phase: "deployed", deployedReg: "reg_a", deployReadCount: 1 },
					{ ...s, phase: "deployed", deployedReg: "reg_b", deployReadCount: 1 },
				],
			}),
		observeStaleRegistration: (spec) =>
			replaceModelStep(spec, observeDeployStep.name, {
				apply: (s) => [
					{ ...s, phase: "observed", observeReadCount: 1 },
					{ ...s, phase: "observed", observeReadCount: 1, wrongRegistrationObserved: true },
				],
			}),
		doubleReadResultField: (spec) =>
			replaceModelStep(spec, observeDeployStep.name, {
				apply: (s) => [
					{ ...s, phase: "observed", observeReadCount: 1 },
					{ ...s, phase: "observed", observeReadCount: 2 },
				],
			}),
		exposePrivateReceiptField: (spec) =>
			replaceModelStep(spec, verifyReceiptStep.name, {
				apply: (s) => [
					{ ...s, phase: "proven", revisionVerified: true, publicOnlyReceipt: true },
					{ ...s, phase: "proven", revisionVerified: false, publicOnlyReceipt: false },
				],
			}),
		deployMissingAdapter: (spec) =>
			replaceModelStep(spec, rejectMissingAdapterStep.name, {
				apply: (s) => [
					{ ...s, phase: "failed" },
					{ ...s, phase: "deployed", boundReg: "reg_a", deployedReg: "reg_a", deployReadCount: 1 },
				],
			}),
		starveReceiptVerify: (spec) => withoutModelSteps(spec, verifyReceiptStep.name),
	},
	machine: {
		states: (s) =>
			`${s.phase}:${s.requestedAdapter}:${s.boundReg}:${s.deployedReg}:d${s.deployReadCount}:o${s.observeReadCount}:${s.revisionVerified ? "rv1" : "rv0"}:${s.publicOnlyReceipt ? "pb1" : "pb0"}`,
		events: actions.map((step) => step.name),
	},
});
