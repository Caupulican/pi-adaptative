/**
 * Finite L0 composition model of the harness across turn phase, prompt-prefix custody epoch, speculative
 * idle compaction prep, deferred SkillVault updates, bounded swarm handoff depth, non-blocking TUI overlays,
 * durable cowork review blocks, and crash recovery.
 */

import { defineModel, type ModelAction, replaceModelStep, withoutModelSteps } from "./machine-model.ts";

export type TurnPhase = "idle" | "running" | "draining";
export type PrefixEpochState = "clean" | "dirty_pending_swap" | "epoch_bumped";
export type IdlePrepState = "none" | "waiting_lease" | "preparing" | "draining" | "ready" | "stale";
export type SkillVaultState = "empty" | "loaded_pending" | "active" | "deferred";
export type SwarmDepth = 0 | 1 | 2 | 3;
export type TuiOverlayState = "closed" | "open";
export type CoworkBlockState = "clear" | "blocked";
export type CrashState = "alive" | "crashed";

export interface HarnessCompositionState {
	turn: TurnPhase;
	prefixEpoch: PrefixEpochState;
	idlePrep: IdlePrepState;
	skillVault: SkillVaultState;
	swarmDepth: SwarmDepth;
	/** Bounds return-then-handoff oscillation within a single turn so weak fairness reflects finite handoff budgets. */
	swarmReturned: boolean;
	/** Bounds repeated block-then-clear cowork oscillation within a single turn so weak fairness reflects finite review cycles. */
	coworkBlockedThisTurn: boolean;
	tuiOverlay: TuiOverlayState;
	coworkBlock: CoworkBlockState;
	crash: CrashState;
	/** Durable ghost flags (always false in the base model; flipped only by mutation variants). */
	sentPrefixMutatedDuringTurn: boolean;
	staleIdlePrepCommitted: boolean;
	completedWhileCoworkBlocked: boolean;
	tuiMutatedTurnOrPrefix: boolean;
	badCrashRecovery: boolean;
	revokedDeferredFlushed: boolean;
	reloadedWhileDraining: boolean;
}

type Step = ModelAction<HarnessCompositionState>;
type Hc = HarnessCompositionState;
const hc = (name: string, actor: string, guard: (s: Hc) => boolean, patch: Partial<Hc> | ((s: Hc) => Hc)): Step => ({
	name,
	actor,
	guard,
	apply: (s) => (typeof patch === "function" ? patch(s) : { ...s, ...patch }),
});
const alive = (s: Hc) => s.crash === "alive";
const idleClean = (s: Hc) => alive(s) && s.turn === "idle" && s.prefixEpoch === "clean";
const applyPrefixSwap = (s: Hc): Hc => ({
	...s,
	skillVault: "empty",
	prefixEpoch: "epoch_bumped",
	idlePrep:
		s.idlePrep === "preparing" || s.idlePrep === "ready" || s.idlePrep === "waiting_lease" ? "stale" : s.idlePrep,
});
const recover = (s: Hc): Hc => ({
	...s,
	crash: "alive",
	turn: "idle",
	idlePrep: "none",
	tuiOverlay: "closed",
	swarmDepth: 0,
	swarmReturned: false,
	coworkBlockedThisTurn: s.coworkBlock === "blocked",
});
const inv = (name: string, holds: (s: Hc) => boolean, brokenVariant: string) => ({ name, holds, brokenVariant });
const actions: Step[] = [
	hc(
		"start-turn",
		"host",
		(s) => alive(s) && s.turn === "idle" && s.idlePrep !== "preparing" && s.idlePrep !== "draining",
		(s) => ({
			...s,
			turn: "running",
			idlePrep: s.idlePrep === "waiting_lease" ? "none" : s.idlePrep,
			swarmDepth: 0,
			swarmReturned: false,
			coworkBlockedThisTurn: s.coworkBlock === "blocked",
		}),
	),
	hc(
		"swarm-handoff",
		"swarm",
		(s) => alive(s) && s.turn === "running" && !s.swarmReturned && s.swarmDepth < 2,
		(s) => ({
			...s,
			swarmDepth: (s.swarmDepth + 1) as SwarmDepth,
		}),
	),
	hc(
		"swarm-return",
		"swarm",
		(s) => alive(s) && s.turn === "running" && s.swarmDepth > 0,
		(s) => ({
			...s,
			swarmDepth: (s.swarmDepth - 1) as SwarmDepth,
			swarmReturned: true,
		}),
	),
	hc("begin-drain", "host", (s) => alive(s) && s.turn === "running" && s.swarmDepth === 0, {
		turn: "draining",
		swarmReturned: false,
	}),
	hc(
		"complete-turn",
		"host",
		(s) => alive(s) && s.turn === "draining" && s.swarmDepth === 0 && s.coworkBlock === "clear",
		{
			turn: "idle",
			coworkBlockedThisTurn: false,
		},
	),
	hc("load-skill-pending", "skill-vault", (s) => alive(s) && s.skillVault === "empty" && s.prefixEpoch === "clean", {
		skillVault: "loaded_pending",
	}),
	hc(
		"activate-skill",
		"skill-vault",
		(s) => alive(s) && s.skillVault === "loaded_pending" && s.prefixEpoch === "clean",
		{
			skillVault: "active",
		},
	),
	hc(
		"queue-skill-vault",
		"skill-vault",
		(s) => alive(s) && (s.skillVault === "empty" || s.skillVault === "active") && s.prefixEpoch === "clean",
		{ skillVault: "deferred", prefixEpoch: "dirty_pending_swap" },
	),
	hc(
		"invalidate-deferred-skill",
		"skill-vault",
		(s) => alive(s) && s.skillVault === "deferred" && s.prefixEpoch === "dirty_pending_swap",
		{
			skillVault: "empty",
			prefixEpoch: "clean",
		},
	),
	hc(
		"flush-prefix-swap",
		"host",
		(s) =>
			alive(s) &&
			s.turn === "idle" &&
			s.idlePrep !== "draining" &&
			s.skillVault === "deferred" &&
			s.prefixEpoch === "dirty_pending_swap",
		applyPrefixSwap,
	),
	hc(
		"ack-epoch-clean",
		"host",
		(s) => alive(s) && s.turn === "idle" && s.prefixEpoch === "epoch_bumped" && s.idlePrep === "none",
		{ prefixEpoch: "clean" },
	),
	hc("wait-idle-lease", "compaction", (s) => idleClean(s) && s.idlePrep === "none", { idlePrep: "waiting_lease" }),
	hc(
		"start-idle-prep",
		"compaction",
		(s) => idleClean(s) && (s.idlePrep === "none" || s.idlePrep === "waiting_lease"),
		{
			idlePrep: "preparing",
		},
	),
	hc("finish-idle-prep", "compaction", (s) => idleClean(s) && s.idlePrep === "preparing", { idlePrep: "ready" }),
	hc("cancel-idle-prep", "compaction", (s) => alive(s) && s.idlePrep === "preparing", { idlePrep: "draining" }),
	hc("drain-idle-prep", "compaction", (s) => alive(s) && s.idlePrep === "draining", { idlePrep: "none" }),
	hc("commit-idle-prep", "compaction", (s) => idleClean(s) && s.idlePrep === "ready", { idlePrep: "none" }),
	hc("discard-stale-idle-prep", "compaction", (s) => alive(s) && s.idlePrep === "stale", { idlePrep: "none" }),
	hc("open-tui-overlay", "tui", (s) => alive(s) && s.tuiOverlay === "closed", { tuiOverlay: "open" }),
	hc("close-tui-overlay", "tui", (s) => alive(s) && s.tuiOverlay === "open", { tuiOverlay: "closed" }),
	hc("set-cowork-block", "cowork", (s) => alive(s) && s.coworkBlock === "clear" && !s.coworkBlockedThisTurn, {
		coworkBlock: "blocked",
		coworkBlockedThisTurn: true,
	}),
	hc("clear-cowork-block", "cowork", (s) => alive(s) && s.coworkBlock === "blocked", { coworkBlock: "clear" }),
	hc("recover-from-crash", "host", (s) => s.crash === "crashed", recover),
];

export const HARNESS_COMPOSITION_CASCADES: Readonly<Record<string, readonly string[]>> = {};
const INITIAL_DURABLE = {
	turn: "idle" as TurnPhase,
	prefixEpoch: "clean" as PrefixEpochState,
	idlePrep: "none" as IdlePrepState,
	skillVault: "empty" as SkillVaultState,
	swarmDepth: 0 as SwarmDepth,
	swarmReturned: false,
	coworkBlockedThisTurn: false,
	tuiOverlay: "closed" as TuiOverlayState,
	coworkBlock: "clear" as CoworkBlockState,
	sentPrefixMutatedDuringTurn: false,
	staleIdlePrepCommitted: false,
	completedWhileCoworkBlocked: false,
	tuiMutatedTurnOrPrefix: false,
	badCrashRecovery: false,
	revokedDeferredFlushed: false,
	reloadedWhileDraining: false,
};

export const harnessCompositionModel = defineModel<HarnessCompositionState>({
	name: "harness composition",
	vars: {
		durable: Object.keys(INITIAL_DURABLE) as (keyof Hc)[],
		volatile: { crash: "crashed" },
	},
	init: [{ ...INITIAL_DURABLE, crash: "alive" }],
	actions,
	crashes: [{ actor: "host", volatile: { crash: "crashed" } }],
	invariants: [
		inv(
			"sent prefix never mutates while turn is running",
			(s) => !s.sentPrefixMutatedDuringTurn,
			"mutatePrefixWhileRunning",
		),
		inv(
			"stale idle prep never commits after prefix epoch bumps",
			(s) => !s.staleIdlePrepCommitted,
			"commitStaleIdlePrep",
		),
		inv(
			"completion never commits while cowork review is blocked",
			(s) => !s.completedWhileCoworkBlocked,
			"completeWhileBlocked",
		),
		inv(
			"TUI overlay open/close never transitions turn or prefix epoch",
			(s) => !s.tuiMutatedTurnOrPrefix,
			"tuiBlocksTurn",
		),
		inv("swarm handoff depth stays bounded at 2", (s) => s.swarmDepth <= 2, "unboundedSwarmHandoff"),
		inv(
			"crash recovery resets volatile state without losing cowork block or corrupting prefix epoch",
			(s) => !s.badCrashRecovery,
			"corruptCrashRecovery",
		),
		inv(
			"threat or exclusion invalidates deferred skill slots",
			(s) => !s.revokedDeferredFlushed,
			"skipDeferredInvalidation",
		),
		inv(
			"prefix reload never runs while idle preparation lease is draining",
			(s) => !s.reloadedWhileDraining,
			"reloadWhileIdleDraining",
		),
	],
	liveness: [
		{
			name: "every active turn and crash recovers cleanly to idle",
			goal: (s) => s.crash === "alive" && s.turn === "idle",
			fair: ["recover-from-crash", "swarm-return", "begin-drain", "clear-cowork-block", "complete-turn"],
			brokenVariant: "stallAfterCrash",
		},
	],
	bounds: { maxStates: 10000, maxCrashes: 1, maxDrops: 0 },
	covers: [
		{ path: "kernel/cowork-contracts.ts", symbols: ["SessionCoworkPort", "CoworkBlockRecord"] },
		{ path: "kernel/swarm-contracts.ts", symbols: ["DEFAULT_SWARM_MAX_HANDOFFS", "SwarmHandoffToolSpec"] },
		{ path: "core/execution/swarm/handoff-loop.ts", symbols: ["SwarmHandoffLoop"] },
		{
			path: "core/skill-vault.ts",
			symbols: ["SkillVaultController", "previewRequestSystemPrompt", "deferredSlots", "loaded_pending"],
		},
		{ path: "core/compaction-controller.ts", symbols: ["CompactionController", "cancelIdlePreparationAndWait"] },
		{ path: "core/compaction/idle-preparation.ts", symbols: ["IdlePreparation", "tryAdmitWork", "draining"] },
		{ path: "modes/interactive/editor-overlay-host.ts", symbols: ["EditorOverlayHost"] },
	],
	variants: {
		mutatePrefixWhileRunning: (spec) =>
			replaceModelStep(spec, "flush-prefix-swap", {
				guard: (s) =>
					alive(s) &&
					(s.turn === "idle" || s.turn === "running") &&
					s.skillVault === "deferred" &&
					s.prefixEpoch === "dirty_pending_swap",
				apply: (s) => ({
					...applyPrefixSwap(s),
					sentPrefixMutatedDuringTurn: s.sentPrefixMutatedDuringTurn || s.turn === "running",
				}),
			}),
		commitStaleIdlePrep: (spec) =>
			replaceModelStep(spec, "commit-idle-prep", {
				guard: (s) =>
					alive(s) &&
					s.turn === "idle" &&
					(s.idlePrep === "ready" || s.idlePrep === "stale") &&
					(s.prefixEpoch === "clean" || s.prefixEpoch === "epoch_bumped"),
				apply: (s) => ({
					...s,
					idlePrep: "none",
					staleIdlePrepCommitted:
						s.staleIdlePrepCommitted || (s.idlePrep === "stale" && s.prefixEpoch === "epoch_bumped"),
				}),
			}),
		completeWhileBlocked: (spec) =>
			replaceModelStep(spec, "complete-turn", {
				guard: (s) => alive(s) && s.turn === "draining" && s.swarmDepth === 0,
				apply: (s) => ({
					...s,
					turn: "idle",
					completedWhileCoworkBlocked: s.completedWhileCoworkBlocked || s.coworkBlock === "blocked",
				}),
			}),
		tuiBlocksTurn: (spec) =>
			replaceModelStep(spec, "open-tui-overlay", {
				apply: (s) => ({
					...s,
					tuiOverlay: "open",
					turn: s.turn === "running" ? "draining" : s.turn,
					swarmDepth: s.turn === "running" ? 0 : s.swarmDepth,
					swarmReturned: s.turn === "running" ? false : s.swarmReturned,
					tuiMutatedTurnOrPrefix: s.tuiMutatedTurnOrPrefix || s.turn === "running",
				}),
			}),
		unboundedSwarmHandoff: (spec) =>
			replaceModelStep(spec, "swarm-handoff", {
				guard: (s) => alive(s) && s.turn === "running" && !s.swarmReturned && s.swarmDepth < 3,
			}),
		corruptCrashRecovery: (spec) =>
			replaceModelStep(spec, "recover-from-crash", {
				apply: (s) => ({
					...recover(s),
					coworkBlock: "clear",
					badCrashRecovery: s.badCrashRecovery || s.coworkBlock === "blocked",
				}),
			}),
		skipDeferredInvalidation: (spec) =>
			replaceModelStep(spec, "invalidate-deferred-skill", {
				apply: (s) => ({ ...s, revokedDeferredFlushed: true }),
			}),
		reloadWhileIdleDraining: (spec) =>
			replaceModelStep(spec, "flush-prefix-swap", {
				guard: (s) =>
					alive(s) && s.turn === "idle" && s.skillVault === "deferred" && s.prefixEpoch === "dirty_pending_swap",
				apply: (s) => ({
					...applyPrefixSwap(s),
					reloadedWhileDraining: s.reloadedWhileDraining || s.idlePrep === "draining",
				}),
			}),
		stallAfterCrash: (spec) => withoutModelSteps(spec, "recover-from-crash"),
	},
	machine: {
		states: (s) =>
			`${s.crash}:${s.turn}:${s.swarmDepth}:${s.swarmReturned ? "r1" : "r0"}:${s.prefixEpoch}:${s.skillVault}:${s.idlePrep}:${s.tuiOverlay}:${s.coworkBlock}`,
		events: actions.map((step) => step.name),
	},
});
