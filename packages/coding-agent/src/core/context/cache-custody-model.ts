/**
 * Finite model of cache custody gating, warm reasoning pinning, and cold-moment deferred surface flushes
 * (`cache-custody.ts` + `cache-lane-guard.ts` + `live-reload-custody.ts`).
 */

import { defineModel, type ModelAction, replaceModelStep, withoutModelSteps } from "../../kernel/machine-model.ts";

export type ReasoningLevel = "unset" | "low" | "high";
export type CustodyTokenKind = "none" | "reasoning" | "cold_flush" | "safety_removal";
export type LiveReloadPhase = "idle" | "prepared" | "stale_gen";

export interface CacheCustodyModelState {
	/** External provider KV cache state for the lane. */
	providerCacheWarm: boolean;
	/** Ghost flags (always false in the base model; flipped only by mutation variants). */
	warmHostAdjustment: boolean;
	unsanctionedSurfaceBreak: boolean;
	deferredAppliedWhileWarm: boolean;
	liveReloadAppliedUnsafe: boolean;
	safetyRevocationDeferred: boolean;
	/** Volatile in-memory CacheCustody / LiveReloadCustody state lost on host restart. */
	deferredWaiting: boolean;
	pendingToken: CustodyTokenKind;
	pinnedLevel: ReasoningLevel;
	lastSentLevel: ReasoningLevel;
	ownerBase: "low" | "high";
	hostPrefersLow: boolean;
	reloadPhase: LiveReloadPhase;
	turnBusy: boolean;
}

const INITIAL_VOLATILE = {
	deferredWaiting: false,
	pendingToken: "none" as CustodyTokenKind,
	pinnedLevel: "unset" as ReasoningLevel,
	lastSentLevel: "unset" as ReasoningLevel,
	ownerBase: "high" as "low" | "high",
	hostPrefersLow: false,
	reloadPhase: "idle" as LiveReloadPhase,
	turnBusy: false,
};
const INITIAL_DURABLE = {
	providerCacheWarm: false,
	warmHostAdjustment: false,
	unsanctionedSurfaceBreak: false,
	deferredAppliedWhileWarm: false,
	liveReloadAppliedUnsafe: false,
	safetyRevocationDeferred: false,
};

type Step = ModelAction<CacheCustodyModelState>;
const cc = (
	name: string,
	actor: string,
	guard: (s: CacheCustodyModelState) => boolean,
	patch: Partial<CacheCustodyModelState> | ((s: CacheCustodyModelState) => CacheCustodyModelState),
): Step => ({ name, actor, guard, apply: (s) => (typeof patch === "function" ? patch(s) : { ...s, ...patch }) });
const always = () => true;
const sendRequest = (s: CacheCustodyModelState): CacheCustodyModelState => {
	const adjusted: "low" | "high" = s.hostPrefersLow ? "low" : s.ownerBase;
	let nextPinned = s.pinnedLevel;
	let token = s.pendingToken;
	if (s.pinnedLevel === "unset" || adjusted === s.pinnedLevel) nextPinned = adjusted;
	else if (s.ownerBase !== s.pinnedLevel || !s.providerCacheWarm) {
		nextPinned = adjusted;
		if (token === "none") token = "reasoning";
	}
	const changed = s.lastSentLevel !== "unset" && s.lastSentLevel !== nextPinned;
	return {
		...s,
		pinnedLevel: nextPinned,
		lastSentLevel: nextPinned,
		pendingToken: "none",
		providerCacheWarm: true,
		unsanctionedSurfaceBreak: s.unsanctionedSurfaceBreak || (changed && token === "none" && s.providerCacheWarm),
	};
};
const hold = (name: string, holds: (s: CacheCustodyModelState) => boolean, brokenVariant: string) => ({
	name,
	holds,
	brokenVariant,
});
const actions: Step[] = [
	cc("owner-change-reasoning", "owner", always, (s) => ({ ...s, ownerBase: s.ownerBase === "high" ? "low" : "high" })),
	cc("host-toggle-downgrade", "host", always, (s) => ({ ...s, hostPrefersLow: !s.hostPrefersLow })),
	cc("request-deferred-surface", "extension", (s) => !s.deferredWaiting, { deferredWaiting: true }),
	cc("request-mandatory-safety", "host", (s) => s.pendingToken === "none" && s.providerCacheWarm, {
		pendingToken: "safety_removal",
	}),
	cc("send-request", "host", (s) => !(s.deferredWaiting && !s.providerCacheWarm), sendRequest),
	cc("flush-cold-moment", "host", (s) => !s.providerCacheWarm && s.deferredWaiting, {
		deferredWaiting: false,
		pendingToken: "cold_flush",
	}),
	cc("provider-cache-expire", "provider", (s) => s.providerCacheWarm, { providerCacheWarm: false }),
	cc("toggle-turn-busy", "host", always, (s) => ({ ...s, turnBusy: !s.turnBusy })),
	cc("live-reload-prepare", "extension", (s) => s.reloadPhase === "idle", { reloadPhase: "prepared" }),
	cc("live-reload-invalidate-gen", "host", (s) => s.reloadPhase === "prepared", { reloadPhase: "stale_gen" }),
	cc("live-reload-apply", "host", (s) => s.reloadPhase === "prepared" && !s.turnBusy, { reloadPhase: "idle" }),
	cc("live-reload-drop-stale", "host", (s) => s.reloadPhase === "stale_gen", { reloadPhase: "idle" }),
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
		durable: Object.keys(INITIAL_DURABLE) as (keyof CacheCustodyModelState)[],
		volatile: INITIAL_VOLATILE,
	},
	init: [{ ...INITIAL_DURABLE, ...INITIAL_VOLATILE }],
	actions,
	crashes: [{ actor: "host", volatile: INITIAL_VOLATILE }],
	invariants: [
		hold(
			"warm host reasoning adjustments do not silently alter a warm lane",
			(s) => !s.warmHostAdjustment,
			"allowWarmHostDowngrade",
		),
		hold(
			"no warm reasoning break passes classify without a custody sanction token",
			(s) => !s.unsanctionedSurfaceBreak,
			"mutateWithoutSanction",
		),
		hold(
			"deferred surface breaks never apply immediately while the provider cache is warm",
			(s) => !s.deferredAppliedWhileWarm,
			"applyDeferredWarm",
		),
		hold(
			"live reload never applies while busy or after generation invalidation",
			(s) => !s.liveReloadAppliedUnsafe,
			"applyStaleOrBusyReload",
		),
		hold(
			"mandatory safety_removal revokes immediately without deferral",
			(s) => !s.safetyRevocationDeferred,
			"deferSafetyRevocation",
		),
	],
	liveness: [
		{
			name: "every deferred surface break eventually flushes at a cold moment",
			goal: (s) => !s.deferredWaiting,
			fair: ["provider-cache-expire", "flush-cold-moment"],
			brokenVariant: "starveColdFlush",
		},
	],
	bounds: { maxStates: 8000, maxCrashes: 1, maxDrops: 0 },
	covers: [
		{
			path: "core/context/cache-custody.ts",
			symbols: ["CacheCustody", "admitReasoning", "overrideReasoning", "classify"],
		},
		{ path: "core/context/cache-lane-guard.ts", symbols: ["CacheLaneGuard", "guardSurface"] },
		{ path: "core/live-reload-custody.ts", symbols: ["LiveReloadCustody", "requestRuntime"] },
		{ path: "core/session-cache-controller.ts", symbols: ["safety_removal"] },
	],
	variants: {
		allowWarmHostDowngrade: (spec) =>
			replaceModelStep(spec, "send-request", { apply: (s) => applyBrokenSend(s, false) }),
		mutateWithoutSanction: (spec) =>
			replaceModelStep(spec, "send-request", { apply: (s) => applyBrokenSend(s, true) }),
		applyDeferredWarm: (spec) =>
			replaceModelStep(spec, "request-deferred-surface", {
				apply: (s) =>
					s.providerCacheWarm
						? { ...s, deferredAppliedWhileWarm: true, pendingToken: "cold_flush" }
						: { ...s, deferredWaiting: true },
			}),
		applyStaleOrBusyReload: (spec) =>
			replaceModelStep(spec, "live-reload-apply", {
				guard: (s) => s.reloadPhase !== "idle",
				apply: (s) => ({
					...s,
					reloadPhase: "idle",
					liveReloadAppliedUnsafe: s.liveReloadAppliedUnsafe || s.reloadPhase === "stale_gen" || s.turnBusy,
				}),
			}),
		deferSafetyRevocation: (spec) =>
			replaceModelStep(spec, "request-mandatory-safety", {
				apply: (s) =>
					s.deferredWaiting ? { ...s, safetyRevocationDeferred: true } : { ...s, pendingToken: "safety_removal" },
			}),
		starveColdFlush: (spec) => withoutModelSteps(spec, "flush-cold-moment"),
	},
	machine: {
		states: (s) =>
			`${s.providerCacheWarm ? "warm" : "cold"}:${s.deferredWaiting ? "def" : "nodef"}:${s.pendingToken}:${s.pinnedLevel}:${s.lastSentLevel}:${s.ownerBase}:${s.hostPrefersLow ? "low" : "base"}:${s.reloadPhase}:${s.turnBusy ? "busy" : "idle"}`,
		events: actions.map((step) => step.name),
	},
});
