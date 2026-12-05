/**
 * Finite model of session bundle lease admission, deletion tombstones, and retention sweep recovery
 * (`session-bundle-lifecycle.ts` + `session-bundle-retention.ts`).
 */

import { defineModel, type ModelAction, replaceModelStep } from "../machine-model.ts";

export type BundleDeletionPhase = "none" | "reserved" | "removing" | "deleted";
export type BundleDeletionPolicy = "none" | "retention" | "permanent";

export interface BundleLifecycleState {
	phase: BundleDeletionPhase;
	policy: BundleDeletionPolicy;
	bundleExists: boolean;
	cleanupReleaseRecorded: boolean;
	/** Ghost: a session lease or open was admitted while a live remover owned the deletion reservation. */
	openedWhileLiveRemover: boolean;
	/** Ghost: a session write ran without holding a live bundle lease or past a blocking deletion tombstone. */
	writeBypassedLeaseOrTombstone: boolean;
	/** Ghost: a permanent deletion tombstone was reopened/cancelled by a session open. */
	permanentTombstoneReopened: boolean;
	/** Volatile per-process lease & live remover ownership (`activeOperations` / `canRecoverOperation`). */
	liveLease: boolean;
	liveRemover: boolean;
}

type Step = ModelAction<BundleLifecycleState>;

const openSessionStep: Step = {
	name: "open-session",
	actor: "session",
	guard: (s) => !s.liveLease && !s.liveRemover && s.bundleExists && s.phase === "none",
	apply: (s) => ({ ...s, liveLease: true }),
};

const cancelRetentionOnOpenStep: Step = {
	name: "cancel-retention-on-open",
	actor: "session",
	guard: (s) => !s.liveLease && !s.liveRemover && s.bundleExists && s.phase === "reserved" && s.policy === "retention",
	apply: (s) => ({ ...s, phase: "none", policy: "none", liveLease: true }),
};

const openInterruptedRetentionStep: Step = {
	name: "open-interrupted-retention",
	actor: "session",
	guard: (s) => !s.liveLease && !s.liveRemover && s.phase === "removing" && s.policy === "retention",
	apply: (s) => ({
		...s,
		phase: "none",
		policy: "none",
		bundleExists: true,
		cleanupReleaseRecorded: true,
		liveLease: true,
	}),
};

const admitWriteStep: Step = {
	name: "session-admit-write",
	actor: "session",
	guard: (s) => s.liveLease && s.phase === "none" && s.bundleExists,
	apply: (s) => ({ ...s }),
};

const releaseLeaseStep: Step = {
	name: "release-lease",
	actor: "session",
	guard: (s) => s.liveLease,
	apply: (s) => ({ ...s, liveLease: false }),
};

const reserveRetentionStep: Step = {
	name: "reserve-retention",
	actor: "sweeper",
	guard: (s) => !s.liveLease && !s.liveRemover && s.bundleExists && s.phase === "none",
	apply: (s) => ({ ...s, phase: "reserved", policy: "retention", liveRemover: true }),
};

const reclaimRetentionStep: Step = {
	name: "reclaim-interrupted-retention",
	actor: "sweeper",
	guard: (s) => !s.liveLease && !s.liveRemover && s.phase === "removing" && s.policy === "retention",
	apply: (s) => ({ ...s, liveRemover: true }),
};

const reservePermanentStep: Step = {
	name: "reserve-permanent",
	actor: "sweeper",
	guard: (s) => !s.liveLease && !s.liveRemover && s.bundleExists && s.phase === "none",
	apply: (s) => ({ ...s, phase: "reserved", policy: "permanent", liveRemover: true }),
};

const reclaimPermanentStep: Step = {
	name: "reclaim-crashed-permanent",
	actor: "sweeper",
	guard: (s) => !s.liveLease && !s.liveRemover && s.phase === "reserved" && s.policy === "permanent",
	apply: (s) => ({ ...s, liveRemover: true }),
};

const deferUnstartedRetentionStep: Step = {
	name: "defer-unstarted-retention",
	actor: "sweeper",
	lossy: true,
	guard: (s) => s.liveRemover && !s.liveLease && s.phase === "reserved" && s.policy === "retention",
	apply: (s) => ({ ...s, phase: "none", policy: "none", liveRemover: false }),
};

const settleRemoverBarrierStep: Step = {
	name: "settle-remover-barrier",
	actor: "sweeper",
	lossy: true,
	guard: (s) => s.liveRemover && !s.liveLease && (s.phase === "removing" || s.policy === "permanent"),
	apply: (s) => ({ ...s, liveRemover: false }),
};

const markRemovingStep: Step = {
	name: "mark-removing",
	actor: "sweeper",
	guard: (s) => s.liveRemover && s.phase === "reserved" && s.policy === "retention" && !s.liveLease && s.bundleExists,
	apply: (s) => ({ ...s, phase: "removing" }),
};

const finishDeleteStep: Step = {
	name: "finish-delete",
	actor: "sweeper",
	guard: (s) =>
		s.liveRemover && !s.liveLease && (s.phase === "removing" || (s.phase === "reserved" && s.policy === "permanent")),
	apply: (s) => ({ ...s, phase: "deleted", policy: "none", bundleExists: false, liveRemover: false }),
};

const actions: Step[] = [
	openSessionStep,
	cancelRetentionOnOpenStep,
	openInterruptedRetentionStep,
	admitWriteStep,
	releaseLeaseStep,
	reserveRetentionStep,
	reclaimRetentionStep,
	reservePermanentStep,
	reclaimPermanentStep,
	deferUnstartedRetentionStep,
	settleRemoverBarrierStep,
	markRemovingStep,
	finishDeleteStep,
];

export const SESSION_BUNDLE_CASCADES: Readonly<Record<string, readonly string[]>> = {};

export const sessionBundleLifecycleModel = defineModel<BundleLifecycleState>({
	name: "session bundle lifecycle",
	vars: {
		durable: [
			"phase",
			"policy",
			"bundleExists",
			"cleanupReleaseRecorded",
			"openedWhileLiveRemover",
			"writeBypassedLeaseOrTombstone",
			"permanentTombstoneReopened",
		],
		volatile: { liveLease: false, liveRemover: false },
	},
	init: [
		{
			phase: "none",
			policy: "none",
			bundleExists: true,
			cleanupReleaseRecorded: false,
			openedWhileLiveRemover: false,
			writeBypassedLeaseOrTombstone: false,
			permanentTombstoneReopened: false,
			liveLease: false,
			liveRemover: false,
		},
	],
	actions,
	crashes: [
		{ actor: "session", volatile: { liveLease: false } },
		{ actor: "sweeper", volatile: { liveRemover: false } },
	],
	invariants: [
		{
			name: "no session lease can open while a live remover holds the deletion reservation",
			holds: (s) => !s.openedWhileLiveRemover,
			brokenVariant: "openWhileLiveRemover",
		},
		{
			name: "bundle writes run only under a live lease with no blocking deletion tombstone",
			holds: (s) => !s.writeBypassedLeaseOrTombstone,
			brokenVariant: "writeWithoutLease",
		},
		{
			name: "permanent deletion reservations cannot be reopened by a session",
			holds: (s) => !s.permanentTombstoneReopened,
			brokenVariant: "reopenPermanent",
		},
	],
	liveness: [
		{
			name: "any in-progress deletion reservation resolves cleanly to none or deleted",
			goal: (s) => (s.phase === "none" || s.phase === "deleted") && !s.liveRemover,
			fair: [
				"release-lease",
				"open-interrupted-retention",
				"cancel-retention-on-open",
				"reclaim-interrupted-retention",
				"reclaim-crashed-permanent",
				"mark-removing",
				"finish-delete",
			],
			brokenVariant: "stallRemovingAfterCrash",
		},
	],
	terminal: (s) => s.phase === "deleted" && !s.bundleExists,
	bounds: { maxStates: 600, maxCrashes: 2, maxDrops: 1 },
	covers: [
		{
			path: "kernel/session/session-bundle-lifecycle.ts",
			symbols: [
				"acquireSessionBundleLease",
				"reserveSessionBundleDeletion",
				"markSessionBundleRemoving",
				"settleSessionBundleDeletion",
				"withSessionBundleAdmission",
				"withSessionBundleMaintenance",
			],
		},
		{
			path: "core/session-bundle-retention.ts",
			symbols: ["sweepSessionBundles"],
		},
	],
	variants: {
		openWhileLiveRemover: (spec) =>
			replaceModelStep(spec, openSessionStep.name, {
				guard: (s) =>
					!s.liveLease &&
					s.bundleExists &&
					(s.phase === "none" ||
						((s.phase === "reserved" || s.phase === "removing") && s.liveRemover && !s.openedWhileLiveRemover)),
				apply: (s) => ({
					...s,
					liveLease: true,
					openedWhileLiveRemover: s.openedWhileLiveRemover || s.liveRemover,
				}),
			}),
		writeWithoutLease: (spec) =>
			replaceModelStep(spec, admitWriteStep.name, {
				guard: (s) => s.bundleExists && s.phase !== "deleted",
				apply: (s) => ({
					...s,
					writeBypassedLeaseOrTombstone: s.writeBypassedLeaseOrTombstone || !s.liveLease || s.phase !== "none",
				}),
			}),
		reopenPermanent: (spec) =>
			replaceModelStep(spec, cancelRetentionOnOpenStep.name, {
				guard: (s) => !s.liveLease && !s.liveRemover && s.bundleExists && s.phase === "reserved",
				apply: (s) => ({
					...s,
					phase: "none",
					policy: "none",
					liveLease: true,
					permanentTombstoneReopened: s.permanentTombstoneReopened || s.policy === "permanent",
				}),
			}),
		stallRemovingAfterCrash: (spec) => ({
			...spec,
			actions: spec.actions.filter(
				(step) => step.name !== reclaimRetentionStep.name && step.name !== openInterruptedRetentionStep.name,
			),
		}),
	},
	machine: {
		states: (s) =>
			`${s.phase}:${s.policy}:${s.liveLease ? "leased" : "free"}:${s.liveRemover ? "owned" : "unowned"}:${s.bundleExists ? "present" : "gone"}:${s.cleanupReleaseRecorded ? "released" : "clean"}`,
		events: actions.map((step) => step.name),
	},
});
