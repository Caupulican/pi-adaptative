/**
 * Finite model of cache custody gating, warm reasoning pinning, and cold-moment deferred surface flushes
 * (`cache-custody.ts` + `cache-lane-guard.ts` + `live-reload-custody.ts`).
 */

import { defineModel, type ModelAction, replaceModelStep } from "../../kernel/machine-model.ts";

export type ReasoningLevel = "unset" | "low" | "high";
export type CustodyTokenKind = "none" | "reasoning" | "cold_flush" | "safety";

export interface CacheCustodyModelState {
	/** External provider KV cache state for the lane. */
	providerCacheWarm: boolean;
	/** Ghost: a host-only reasoning adjustment mutated the sent level while the cache stayed warm. */
	warmHostAdjustment: boolean;
	/** Ghost: a request sent a divergent reasoning level without a sanction token while warm. */
	unsanctionedSurfaceBreak: boolean;
	/** Ghost: a deferred surface change applied immediately while warm instead of waiting for a cold moment. */
	deferredAppliedWhileWarm: boolean;
	/** Volatile in-memory CacheCustody state lost on host restart. */
	deferredWaiting: boolean;
	pendingToken: CustodyTokenKind;
	pinnedLevel: ReasoningLevel;
	lastSentLevel: ReasoningLevel;
	ownerBase: "low" | "high";
	hostPrefersLow: boolean;
}

type Step = ModelAction<CacheCustodyModelState>;

const ownerChangeReasoningStep: Step = {
	name: "owner-change-reasoning",
	actor: "owner",
	guard: () => true,
	apply: (s) => ({ ...s, ownerBase: s.ownerBase === "high" ? "low" : "high" }),
};

const hostPreferLowStep: Step = {
	name: "host-toggle-downgrade",
	actor: "host",
	guard: () => true,
	apply: (s) => ({ ...s, hostPrefersLow: !s.hostPrefersLow }),
};

const requestDeferredSurfaceStep: Step = {
	name: "request-deferred-surface",
	actor: "extension",
	guard: (s) => !s.deferredWaiting,
	apply: (s) => ({ ...s, deferredWaiting: true }),
};

const requestMandatorySafetyStep: Step = {
	name: "request-mandatory-safety",
	actor: "host",
	guard: (s) => s.pendingToken === "none" && s.providerCacheWarm,
	apply: (s) => ({ ...s, pendingToken: "safety" }),
};

const sendRequestStep: Step = {
	name: "send-request",
	actor: "host",
	guard: (s) => !(s.deferredWaiting && !s.providerCacheWarm),
	apply: (s) => {
		const adjusted: "low" | "high" = s.hostPrefersLow ? "low" : s.ownerBase;
		let nextPinned = s.pinnedLevel;
		let token = s.pendingToken;
		if (s.pinnedLevel === "unset" || adjusted === s.pinnedLevel) {
			nextPinned = adjusted;
		} else if (s.ownerBase !== s.pinnedLevel || !s.providerCacheWarm) {
			nextPinned = adjusted;
			if (token === "none") token = "reasoning";
		}
		const first = s.lastSentLevel === "unset";
		const changed = !first && s.lastSentLevel !== nextPinned;
		const breakWithoutToken = changed && token === "none" && s.providerCacheWarm;
		return {
			...s,
			pinnedLevel: nextPinned,
			lastSentLevel: nextPinned,
			pendingToken: "none",
			providerCacheWarm: true,
			unsanctionedSurfaceBreak: s.unsanctionedSurfaceBreak || breakWithoutToken,
		};
	},
};

const coldMomentFlushStep: Step = {
	name: "flush-cold-moment",
	actor: "host",
	guard: (s) => !s.providerCacheWarm && s.deferredWaiting,
	apply: (s) => ({ ...s, deferredWaiting: false, pendingToken: "cold_flush" }),
};

const cacheExpireStep: Step = {
	name: "provider-cache-expire",
	actor: "provider",
	guard: (s) => s.providerCacheWarm,
	apply: (s) => ({ ...s, providerCacheWarm: false }),
};

const actions: Step[] = [
	ownerChangeReasoningStep,
	hostPreferLowStep,
	requestDeferredSurfaceStep,
	requestMandatorySafetyStep,
	sendRequestStep,
	coldMomentFlushStep,
	cacheExpireStep,
];

function applyBrokenSend(s: CacheCustodyModelState, checkUnsanctioned: boolean): CacheCustodyModelState {
	const adjusted: "low" | "high" = s.hostPrefersLow ? "low" : s.ownerBase;
	const changedWarm = s.providerCacheWarm && s.pinnedLevel !== "unset" && adjusted !== s.pinnedLevel;
	const changed = s.lastSentLevel !== "unset" && s.lastSentLevel !== adjusted;
	return {
		...s,
		pinnedLevel: adjusted,
		lastSentLevel: adjusted,
		pendingToken: "none",
		providerCacheWarm: true,
		warmHostAdjustment: s.warmHostAdjustment || (changedWarm && s.ownerBase === s.pinnedLevel),
		...(checkUnsanctioned
			? {
					unsanctionedSurfaceBreak:
						s.unsanctionedSurfaceBreak || (changed && s.pendingToken === "none" && s.providerCacheWarm),
				}
			: {}),
	};
}

export const CACHE_CUSTODY_CASCADES: Readonly<Record<string, readonly string[]>> = {
	mutateWithoutSanction: ["warm host reasoning adjustments do not silently alter a warm lane"],
};

export const cacheCustodyModel = defineModel<CacheCustodyModelState>({
	name: "cache custody surface",
	vars: {
		durable: ["providerCacheWarm", "warmHostAdjustment", "unsanctionedSurfaceBreak", "deferredAppliedWhileWarm"],
		volatile: {
			deferredWaiting: false,
			pendingToken: "none",
			pinnedLevel: "unset",
			lastSentLevel: "unset",
			ownerBase: "high",
			hostPrefersLow: false,
		},
	},
	init: [
		{
			providerCacheWarm: false,
			warmHostAdjustment: false,
			unsanctionedSurfaceBreak: false,
			deferredAppliedWhileWarm: false,
			deferredWaiting: false,
			pendingToken: "none",
			pinnedLevel: "unset",
			lastSentLevel: "unset",
			ownerBase: "high",
			hostPrefersLow: false,
		},
	],
	actions,
	crashes: [
		{
			actor: "host",
			volatile: {
				deferredWaiting: false,
				pendingToken: "none",
				pinnedLevel: "unset",
				lastSentLevel: "unset",
				ownerBase: "high",
				hostPrefersLow: false,
			},
		},
	],
	invariants: [
		{
			name: "warm host reasoning adjustments do not silently alter a warm lane",
			holds: (s) => !s.warmHostAdjustment,
			brokenVariant: "allowWarmHostDowngrade",
		},
		{
			name: "no warm reasoning break passes classify without a custody sanction token",
			holds: (s) => !s.unsanctionedSurfaceBreak,
			brokenVariant: "mutateWithoutSanction",
		},
		{
			name: "deferred surface breaks never apply immediately while the provider cache is warm",
			holds: (s) => !s.deferredAppliedWhileWarm,
			brokenVariant: "applyDeferredWarm",
		},
	],
	liveness: [
		{
			name: "every deferred surface break eventually flushes at a cold moment",
			goal: (s) => !s.deferredWaiting,
			fair: ["provider-cache-expire", "flush-cold-moment"],
			brokenVariant: "starveColdFlush",
		},
	],
	bounds: { maxStates: 2500, maxCrashes: 1, maxDrops: 0 },
	covers: [
		{
			path: "core/context/cache-custody.ts",
			symbols: ["CacheCustody", "admitReasoning", "overrideReasoning", "classify"],
		},
		{ path: "core/context/cache-lane-guard.ts", symbols: ["CacheLaneGuard", "guardSurface"] },
		{ path: "core/live-reload-custody.ts", symbols: ["LiveReloadCustody"] },
	],
	variants: {
		allowWarmHostDowngrade: (spec) =>
			replaceModelStep(spec, sendRequestStep.name, { apply: (s) => applyBrokenSend(s, false) }),
		mutateWithoutSanction: (spec) =>
			replaceModelStep(spec, sendRequestStep.name, { apply: (s) => applyBrokenSend(s, true) }),
		applyDeferredWarm: (spec) =>
			replaceModelStep(spec, requestDeferredSurfaceStep.name, {
				apply: (s) =>
					s.providerCacheWarm
						? { ...s, deferredAppliedWhileWarm: true, pendingToken: "cold_flush" }
						: { ...s, deferredWaiting: true },
			}),
		starveColdFlush: (spec) => ({
			...spec,
			actions: spec.actions.filter((step) => step.name !== coldMomentFlushStep.name),
		}),
	},
	machine: {
		states: (s) =>
			`${s.providerCacheWarm ? "warm" : "cold"}:${s.deferredWaiting ? "def" : "nodef"}:${s.pendingToken}:${s.pinnedLevel}:${s.lastSentLevel}:${s.ownerBase}:${s.hostPrefersLow ? "low" : "base"}`,
		events: actions.map((step) => step.name),
	},
});
