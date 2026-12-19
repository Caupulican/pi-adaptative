/**
 * Finite L0 composition model of the harness across turn phase, prompt-prefix custody epoch, speculative
 * idle compaction prep, deferred SkillVault updates, bounded swarm handoff depth, non-blocking TUI overlays,
 * durable cowork review blocks, and crash recovery.
 */

import { defineModel, type ModelAction, replaceModelStep, withoutModelSteps } from "./machine-model.ts";

export type TurnPhase = "idle" | "running" | "draining";
export type PrefixEpochState = "clean" | "dirty_pending_swap" | "epoch_bumped";
export type IdlePrepState = "none" | "preparing" | "ready" | "stale";
export type SkillVaultState = "empty" | "deferred";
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
}

type Step = ModelAction<HarnessCompositionState>;

function applyPrefixSwap(s: HarnessCompositionState): HarnessCompositionState {
	return {
		...s,
		skillVault: "empty",
		prefixEpoch: "epoch_bumped",
		idlePrep: s.idlePrep === "preparing" || s.idlePrep === "ready" ? "stale" : s.idlePrep,
	};
}

const startTurnStep: Step = {
	name: "start-turn",
	actor: "host",
	guard: (s) => s.crash === "alive" && s.turn === "idle" && s.idlePrep !== "preparing",
	apply: (s) => ({
		...s,
		turn: "running",
		swarmDepth: 0,
		swarmReturned: false,
		coworkBlockedThisTurn: s.coworkBlock === "blocked",
	}),
};

const swarmHandoffStep: Step = {
	name: "swarm-handoff",
	actor: "swarm",
	guard: (s) => s.crash === "alive" && s.turn === "running" && !s.swarmReturned && s.swarmDepth < 2,
	apply: (s) => ({ ...s, swarmDepth: (s.swarmDepth + 1) as SwarmDepth }),
};

const swarmReturnStep: Step = {
	name: "swarm-return",
	actor: "swarm",
	guard: (s) => s.crash === "alive" && s.turn === "running" && s.swarmDepth > 0,
	apply: (s) => ({ ...s, swarmDepth: (s.swarmDepth - 1) as SwarmDepth, swarmReturned: true }),
};

const beginDrainStep: Step = {
	name: "begin-drain",
	actor: "host",
	guard: (s) => s.crash === "alive" && s.turn === "running" && s.swarmDepth === 0,
	apply: (s) => ({ ...s, turn: "draining", swarmReturned: false }),
};

const completeTurnStep: Step = {
	name: "complete-turn",
	actor: "host",
	guard: (s) => s.crash === "alive" && s.turn === "draining" && s.swarmDepth === 0 && s.coworkBlock === "clear",
	apply: (s) => ({ ...s, turn: "idle", coworkBlockedThisTurn: false }),
};

const queueSkillVaultStep: Step = {
	name: "queue-skill-vault",
	actor: "skill-vault",
	guard: (s) => s.crash === "alive" && s.skillVault === "empty" && s.prefixEpoch === "clean",
	apply: (s) => ({ ...s, skillVault: "deferred", prefixEpoch: "dirty_pending_swap" }),
};

const flushPrefixSwapStep: Step = {
	name: "flush-prefix-swap",
	actor: "host",
	guard: (s) =>
		s.crash === "alive" && s.turn === "idle" && s.skillVault === "deferred" && s.prefixEpoch === "dirty_pending_swap",
	apply: applyPrefixSwap,
};

const ackEpochCleanStep: Step = {
	name: "ack-epoch-clean",
	actor: "host",
	guard: (s) => s.crash === "alive" && s.turn === "idle" && s.prefixEpoch === "epoch_bumped" && s.idlePrep === "none",
	apply: (s) => ({ ...s, prefixEpoch: "clean" }),
};

const startIdlePrepStep: Step = {
	name: "start-idle-prep",
	actor: "compaction",
	guard: (s) => s.crash === "alive" && s.turn === "idle" && s.prefixEpoch === "clean" && s.idlePrep === "none",
	apply: (s) => ({ ...s, idlePrep: "preparing" }),
};

const finishIdlePrepStep: Step = {
	name: "finish-idle-prep",
	actor: "compaction",
	guard: (s) => s.crash === "alive" && s.turn === "idle" && s.idlePrep === "preparing" && s.prefixEpoch === "clean",
	apply: (s) => ({ ...s, idlePrep: "ready" }),
};

const cancelIdlePrepStep: Step = {
	name: "cancel-idle-prep",
	actor: "compaction",
	guard: (s) => s.crash === "alive" && s.idlePrep === "preparing",
	apply: (s) => ({ ...s, idlePrep: "none" }),
};

const commitIdlePrepStep: Step = {
	name: "commit-idle-prep",
	actor: "compaction",
	guard: (s) => s.crash === "alive" && s.turn === "idle" && s.idlePrep === "ready" && s.prefixEpoch === "clean",
	apply: (s) => ({ ...s, idlePrep: "none" }),
};

const discardStaleIdlePrepStep: Step = {
	name: "discard-stale-idle-prep",
	actor: "compaction",
	guard: (s) => s.crash === "alive" && s.idlePrep === "stale",
	apply: (s) => ({ ...s, idlePrep: "none" }),
};

const openTuiOverlayStep: Step = {
	name: "open-tui-overlay",
	actor: "tui",
	guard: (s) => s.crash === "alive" && s.tuiOverlay === "closed",
	apply: (s) => ({ ...s, tuiOverlay: "open" }),
};

const closeTuiOverlayStep: Step = {
	name: "close-tui-overlay",
	actor: "tui",
	guard: (s) => s.crash === "alive" && s.tuiOverlay === "open",
	apply: (s) => ({ ...s, tuiOverlay: "closed" }),
};

const setCoworkBlockStep: Step = {
	name: "set-cowork-block",
	actor: "cowork",
	guard: (s) => s.crash === "alive" && s.coworkBlock === "clear" && !s.coworkBlockedThisTurn,
	apply: (s) => ({ ...s, coworkBlock: "blocked", coworkBlockedThisTurn: true }),
};

const clearCoworkBlockStep: Step = {
	name: "clear-cowork-block",
	actor: "cowork",
	guard: (s) => s.crash === "alive" && s.coworkBlock === "blocked",
	apply: (s) => ({ ...s, coworkBlock: "clear" }),
};

const recoverFromCrashStep: Step = {
	name: "recover-from-crash",
	actor: "host",
	guard: (s) => s.crash === "crashed",
	apply: (s) => ({
		...s,
		crash: "alive",
		turn: "idle",
		idlePrep: "none",
		tuiOverlay: "closed",
		swarmDepth: 0,
		swarmReturned: false,
		coworkBlockedThisTurn: s.coworkBlock === "blocked",
	}),
};

const actions: Step[] = [
	startTurnStep,
	swarmHandoffStep,
	swarmReturnStep,
	beginDrainStep,
	completeTurnStep,
	queueSkillVaultStep,
	flushPrefixSwapStep,
	ackEpochCleanStep,
	startIdlePrepStep,
	finishIdlePrepStep,
	cancelIdlePrepStep,
	commitIdlePrepStep,
	discardStaleIdlePrepStep,
	openTuiOverlayStep,
	closeTuiOverlayStep,
	setCoworkBlockStep,
	clearCoworkBlockStep,
	recoverFromCrashStep,
];

export const HARNESS_COMPOSITION_CASCADES: Readonly<Record<string, readonly string[]>> = {};

export const harnessCompositionModel = defineModel<HarnessCompositionState>({
	name: "harness composition",
	vars: {
		durable: [
			"turn",
			"prefixEpoch",
			"idlePrep",
			"skillVault",
			"swarmDepth",
			"swarmReturned",
			"coworkBlockedThisTurn",
			"tuiOverlay",
			"coworkBlock",
			"sentPrefixMutatedDuringTurn",
			"staleIdlePrepCommitted",
			"completedWhileCoworkBlocked",
			"tuiMutatedTurnOrPrefix",
			"badCrashRecovery",
		],
		volatile: { crash: "crashed" },
	},
	init: [
		{
			turn: "idle",
			prefixEpoch: "clean",
			idlePrep: "none",
			skillVault: "empty",
			swarmDepth: 0,
			swarmReturned: false,
			coworkBlockedThisTurn: false,
			tuiOverlay: "closed",
			coworkBlock: "clear",
			crash: "alive",
			sentPrefixMutatedDuringTurn: false,
			staleIdlePrepCommitted: false,
			completedWhileCoworkBlocked: false,
			tuiMutatedTurnOrPrefix: false,
			badCrashRecovery: false,
		},
	],
	actions,
	crashes: [{ actor: "host", volatile: { crash: "crashed" } }],
	invariants: [
		{
			name: "sent prefix never mutates while turn is running",
			holds: (s) => !s.sentPrefixMutatedDuringTurn,
			brokenVariant: "mutatePrefixWhileRunning",
		},
		{
			name: "stale idle prep never commits after prefix epoch bumps",
			holds: (s) => !s.staleIdlePrepCommitted,
			brokenVariant: "commitStaleIdlePrep",
		},
		{
			name: "completion never commits while cowork review is blocked",
			holds: (s) => !s.completedWhileCoworkBlocked,
			brokenVariant: "completeWhileBlocked",
		},
		{
			name: "TUI overlay open/close never transitions turn or prefix epoch",
			holds: (s) => !s.tuiMutatedTurnOrPrefix,
			brokenVariant: "tuiBlocksTurn",
		},
		{
			name: "swarm handoff depth stays bounded at 2",
			holds: (s) => s.swarmDepth <= 2,
			brokenVariant: "unboundedSwarmHandoff",
		},
		{
			name: "crash recovery resets volatile state without losing cowork block or corrupting prefix epoch",
			holds: (s) => !s.badCrashRecovery,
			brokenVariant: "corruptCrashRecovery",
		},
	],
	liveness: [
		{
			name: "every active turn and crash recovers cleanly to idle",
			goal: (s) => s.crash === "alive" && s.turn === "idle",
			fair: ["recover-from-crash", "swarm-return", "begin-drain", "clear-cowork-block", "complete-turn"],
			brokenVariant: "stallAfterCrash",
		},
	],
	// Upper bound: 176 alive base states × 3 crash layers = 528 states (variants <= ~1,056).
	bounds: { maxStates: 2500, maxCrashes: 1, maxDrops: 0 },
	covers: [
		{ path: "kernel/cowork-contracts.ts", symbols: ["SessionCoworkPort", "CoworkBlockRecord"] },
		{ path: "kernel/swarm-contracts.ts", symbols: ["DEFAULT_SWARM_MAX_HANDOFFS", "SwarmHandoffToolSpec"] },
		{ path: "core/execution/swarm/handoff-loop.ts", symbols: ["SwarmHandoffLoop"] },
		{ path: "core/skill-vault.ts", symbols: ["SkillVaultController", "previewRequestSystemPrompt"] },
		{ path: "core/compaction-controller.ts", symbols: ["CompactionController", "cancelIdlePreparationAndWait"] },
		{ path: "modes/interactive/editor-overlay-host.ts", symbols: ["EditorOverlayHost"] },
	],
	variants: {
		mutatePrefixWhileRunning: (spec) =>
			replaceModelStep(spec, flushPrefixSwapStep.name, {
				guard: (s) =>
					s.crash === "alive" &&
					(s.turn === "idle" || s.turn === "running") &&
					s.skillVault === "deferred" &&
					s.prefixEpoch === "dirty_pending_swap",
				apply: (s) => ({
					...applyPrefixSwap(s),
					sentPrefixMutatedDuringTurn: s.sentPrefixMutatedDuringTurn || s.turn === "running",
				}),
			}),
		commitStaleIdlePrep: (spec) =>
			replaceModelStep(spec, commitIdlePrepStep.name, {
				guard: (s) =>
					s.crash === "alive" &&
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
			replaceModelStep(spec, completeTurnStep.name, {
				guard: (s) => s.crash === "alive" && s.turn === "draining" && s.swarmDepth === 0,
				apply: (s) => ({
					...s,
					turn: "idle",
					completedWhileCoworkBlocked: s.completedWhileCoworkBlocked || s.coworkBlock === "blocked",
				}),
			}),
		tuiBlocksTurn: (spec) =>
			replaceModelStep(spec, openTuiOverlayStep.name, {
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
			replaceModelStep(spec, swarmHandoffStep.name, {
				guard: (s) => s.crash === "alive" && s.turn === "running" && !s.swarmReturned && s.swarmDepth < 3,
			}),
		corruptCrashRecovery: (spec) =>
			replaceModelStep(spec, recoverFromCrashStep.name, {
				apply: (s) => ({
					...s,
					crash: "alive",
					turn: "idle",
					idlePrep: "none",
					tuiOverlay: "closed",
					swarmDepth: 0,
					swarmReturned: false,
					coworkBlock: "clear",
					badCrashRecovery: s.badCrashRecovery || s.coworkBlock === "blocked",
				}),
			}),
		stallAfterCrash: (spec) => withoutModelSteps(spec, recoverFromCrashStep.name),
	},
	machine: {
		states: (s) =>
			`${s.crash}:${s.turn}:${s.swarmDepth}:${s.swarmReturned ? "r1" : "r0"}:${s.prefixEpoch}:${s.skillVault}:${s.idlePrep}:${s.tuiOverlay}:${s.coworkBlock}`,
		events: actions.map((step) => step.name),
	},
});
