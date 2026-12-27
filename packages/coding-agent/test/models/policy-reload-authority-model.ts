/**
 * Finite model of policy reload authority across trust tiers, project restrictions, alias drift,
 * rollback surface reconciliation, and live-reload custody.
 */

import { defineModel, type ModelAction, replaceModelStep, withoutModelSteps } from "../../src/kernel/machine-model.ts";

export type PolicyPhase = "steady" | "rediscovering" | "reloading" | "rollback";
export type AliasDriftState = "canonical" | "partial_drift" | "deleted";
export type PolicyTrustTier = "untrusted" | "trusted";
export type PolicySurfaceState = "clean" | "stale" | "pruned";

export interface PolicyReloadAuthorityState {
	/** Durable policy inputs and ghost flags preserved across host restart. */
	trustTier: PolicyTrustTier;
	aliasState: AliasDriftState;
	overlayCreatedPerm: boolean;
	permGrantedWhileMissing: boolean;
	rollbackUnreconciled: boolean;
	deletedTargetRetained: boolean;
	historyDependentAlias: boolean;
	/** Volatile in-memory reload and surface custody state lost on host restart. */
	phase: PolicyPhase;
	denyOverlay: boolean;
	restrictionsMissing: boolean;
	embeddedPerm: boolean;
	surface: PolicySurfaceState;
	aliasPolicyActive: boolean;
	survivorProjected: boolean;
	seenTrustedHistory: boolean;
}

type Step = ModelAction<PolicyReloadAuthorityState>;

const isSteadyClean = (s: PolicyReloadAuthorityState): boolean =>
	s.phase === "steady" && !s.restrictionsMissing && s.surface === "clean";

const toggleTrustStep: Step = {
	name: "toggle-trust",
	actor: "owner",
	guard: isSteadyClean,
	apply: (s) => {
		const nextTrust: PolicyTrustTier = s.trustTier === "untrusted" ? "trusted" : "untrusted";
		return {
			...s,
			trustTier: nextTrust,
			seenTrustedHistory: s.seenTrustedHistory || nextTrust === "trusted",
			aliasPolicyActive: s.aliasState !== "deleted" && nextTrust === "trusted",
		};
	},
};

const applyDenyOverlayStep: Step = {
	name: "apply-deny-overlay",
	actor: "policy",
	guard: (s) => isSteadyClean(s) && !s.denyOverlay,
	apply: (s) => ({ ...s, denyOverlay: true, embeddedPerm: false }),
};

const grantEmbeddedPermStep: Step = {
	name: "grant-embedded-perm",
	actor: "policy",
	guard: (s) => isSteadyClean(s) && !s.denyOverlay && !s.embeddedPerm,
	apply: (s) => ({ ...s, embeddedPerm: true }),
};

const loseProjectRestrictionsStep: Step = {
	name: "lose-project-restrictions",
	actor: "fs",
	guard: isSteadyClean,
	apply: (s) => ({ ...s, phase: "rediscovering", restrictionsMissing: true, embeddedPerm: false }),
};

const completeRediscoveryStep: Step = {
	name: "complete-rediscovery",
	actor: "loader",
	guard: (s) => s.phase === "rediscovering" && s.restrictionsMissing,
	apply: (s) => ({ ...s, phase: "steady", restrictionsMissing: false }),
};

const aliasPartialDriftStep: Step = {
	name: "alias-partial-drift",
	actor: "fs",
	guard: (s) => isSteadyClean(s) && s.aliasState === "canonical",
	apply: (s) => ({
		...s,
		aliasState: "partial_drift",
		survivorProjected: true,
		aliasPolicyActive: s.trustTier === "trusted",
	}),
};

const deleteCanonicalTargetStep: Step = {
	name: "delete-canonical-target",
	actor: "fs",
	guard: (s) => isSteadyClean(s) && s.aliasState !== "deleted",
	apply: (s) => ({ ...s, aliasState: "deleted", aliasPolicyActive: false, survivorProjected: false }),
};

const restoreCanonicalAliasStep: Step = {
	name: "restore-canonical-alias",
	actor: "fs",
	guard: (s) => isSteadyClean(s) && s.aliasState === "deleted",
	apply: (s) => ({ ...s, aliasState: "canonical", survivorProjected: true, aliasPolicyActive: false }),
};

const beginReloadStep: Step = {
	name: "begin-reload",
	actor: "loader",
	guard: isSteadyClean,
	apply: (s) => ({ ...s, phase: "reloading" }),
};

const commitReloadStep: Step = {
	name: "commit-reload",
	actor: "loader",
	guard: (s) => s.phase === "reloading",
	apply: (s) => ({ ...s, phase: "steady" }),
};

const rollbackReloadStep: Step = {
	name: "rollback-reload",
	actor: "loader",
	guard: (s) => s.phase === "reloading",
	apply: (s) => ({ ...s, phase: "rollback", surface: "stale" }),
};

const reconcileRollbackStep: Step = {
	name: "reconcile-rollback",
	actor: "lifecycle",
	guard: (s) => s.phase === "rollback" && s.surface === "stale",
	apply: (s) => ({ ...s, phase: "steady", surface: "pruned" }),
};

const pruneSurfaceStep: Step = {
	name: "prune-surface",
	actor: "lifecycle",
	guard: (s) => s.phase === "steady" && s.surface === "pruned",
	apply: (s) => ({ ...s, surface: "clean", denyOverlay: false }),
};

const actions: Step[] = [
	toggleTrustStep,
	applyDenyOverlayStep,
	grantEmbeddedPermStep,
	loseProjectRestrictionsStep,
	completeRediscoveryStep,
	aliasPartialDriftStep,
	deleteCanonicalTargetStep,
	restoreCanonicalAliasStep,
	beginReloadStep,
	commitReloadStep,
	rollbackReloadStep,
	reconcileRollbackStep,
	pruneSurfaceStep,
];

export const POLICY_RELOAD_AUTHORITY_CASCADES: Readonly<Record<string, readonly string[]>> = {};

export const policyReloadAuthorityModel = defineModel<PolicyReloadAuthorityState>({
	name: "policy reload authority",
	vars: {
		durable: [
			"trustTier",
			"aliasState",
			"overlayCreatedPerm",
			"permGrantedWhileMissing",
			"rollbackUnreconciled",
			"deletedTargetRetained",
			"historyDependentAlias",
		],
		volatile: {
			phase: "steady",
			denyOverlay: false,
			restrictionsMissing: false,
			embeddedPerm: false,
			surface: "clean",
			aliasPolicyActive: false,
			survivorProjected: true,
			seenTrustedHistory: false,
		},
	},
	init: [
		{
			trustTier: "untrusted",
			aliasState: "canonical",
			overlayCreatedPerm: false,
			permGrantedWhileMissing: false,
			rollbackUnreconciled: false,
			deletedTargetRetained: false,
			historyDependentAlias: false,
			phase: "steady",
			denyOverlay: false,
			restrictionsMissing: false,
			embeddedPerm: false,
			surface: "clean",
			aliasPolicyActive: false,
			survivorProjected: true,
			seenTrustedHistory: false,
		},
	],
	actions,
	crashes: [
		{
			actor: "host",
			volatile: {
				phase: "steady",
				denyOverlay: false,
				restrictionsMissing: false,
				embeddedPerm: false,
				surface: "clean",
				aliasPolicyActive: false,
				survivorProjected: true,
				seenTrustedHistory: false,
			},
		},
	],
	invariants: [
		{
			name: "retained deny overlay never creates permission",
			holds: (s) => !s.overlayCreatedPerm,
			brokenVariant: "overlayCreatesPermission",
		},
		{
			name: "missing project restrictions withhold embedded-dependent permissions until rediscovery",
			holds: (s) => !s.permGrantedWhileMissing,
			brokenVariant: "grantPermWhileMissing",
		},
		{
			name: "rollback always reconciles restored tool surface fail-closed",
			holds: (s) => !s.rollbackUnreconciled,
			brokenVariant: "skipRollbackReconcile",
		},
		{
			name: "deleted canonical target never retains policy",
			holds: (s) => !s.deletedTargetRetained && (s.aliasState !== "deleted" || !s.aliasPolicyActive),
			brokenVariant: "retainDeletedTarget",
		},
		{
			name: "partial alias drift re-projects the surviving spelling",
			holds: (s) => s.aliasState !== "partial_drift" || s.survivorProjected,
			brokenVariant: "dropSurvivingAlias",
		},
		{
			name: "non-AGENTS alias discovery is history-independent across trust tiers",
			holds: (s) => !s.historyDependentAlias,
			brokenVariant: "leakTrustHistory",
		},
	],
	liveness: [
		{
			name: "pending rediscovery, reload rollback, and pruned surface eventually converge",
			goal: (s) => s.phase === "steady" && !s.restrictionsMissing && s.surface === "clean",
			fair: ["complete-rediscovery", "commit-reload", "reconcile-rollback", "prune-surface"],
			brokenVariant: "starveSurfacePrune",
		},
	],
	bounds: { maxStates: 4000, maxCrashes: 1, maxDrops: 0 },
	covers: [
		{ path: "core/settings/settings-manager.ts", symbols: ["SettingsManager"] },
		{
			path: "core/settings/resource-profile-blocks.ts",
			symbols: ["mergeResourceProfileSettings", "parseResourceProfileBlocks"],
		},
		{ path: "core/runtime-builder.ts", symbols: ["RuntimeBuilder"] },
		{
			path: "core/extensions/lifecycle.ts",
			symbols: ["pruneToolSurfaceAfterPolicyDrift", "collectDeniedExtensionOwners"],
		},
		{
			path: "core/context-file-discovery.ts",
			symbols: ["projectAdmittedAgentsFiles", "dropDriftedContextFiles", "selectAdmittedAgentsFile"],
		},
		{ path: "core/resource-loader.ts", symbols: ["DefaultResourceLoader"] },
		{ path: "core/package-manager.ts", symbols: ["DefaultPackageManager"] },
		{ path: "core/live-reload-custody.ts", symbols: ["LiveReloadCustody"] },
	],
	variants: {
		overlayCreatesPermission: (spec) =>
			replaceModelStep(spec, applyDenyOverlayStep.name, {
				apply: (s) => ({ ...s, denyOverlay: true, embeddedPerm: true, overlayCreatedPerm: true }),
			}),
		grantPermWhileMissing: (spec) =>
			replaceModelStep(spec, grantEmbeddedPermStep.name, {
				guard: (s) =>
					(s.phase === "steady" || s.phase === "rediscovering") &&
					!s.denyOverlay &&
					!s.embeddedPerm &&
					s.surface === "clean",
				apply: (s) => ({
					...s,
					embeddedPerm: true,
					permGrantedWhileMissing: s.permGrantedWhileMissing || s.restrictionsMissing,
				}),
			}),
		skipRollbackReconcile: (spec) =>
			replaceModelStep(spec, reconcileRollbackStep.name, {
				apply: (s) => [
					{ ...s, phase: "steady", surface: "pruned" },
					{ ...s, phase: "steady", surface: "clean", rollbackUnreconciled: true },
				],
			}),
		retainDeletedTarget: (spec) =>
			replaceModelStep(spec, deleteCanonicalTargetStep.name, {
				apply: (s) => ({
					...s,
					aliasState: "deleted",
					aliasPolicyActive: true,
					survivorProjected: false,
					deletedTargetRetained: true,
				}),
			}),
		dropSurvivingAlias: (spec) =>
			replaceModelStep(spec, aliasPartialDriftStep.name, {
				apply: (s) => ({
					...s,
					aliasState: "partial_drift",
					survivorProjected: false,
					aliasPolicyActive: s.trustTier === "trusted",
				}),
			}),
		leakTrustHistory: (spec) =>
			replaceModelStep(spec, toggleTrustStep.name, {
				apply: (s) => {
					const nextTrust: PolicyTrustTier = s.trustTier === "untrusted" ? "trusted" : "untrusted";
					const leaked = nextTrust === "untrusted" && s.seenTrustedHistory;
					return {
						...s,
						trustTier: nextTrust,
						seenTrustedHistory: s.seenTrustedHistory || nextTrust === "trusted",
						aliasPolicyActive: s.aliasState !== "deleted" && (nextTrust === "trusted" || leaked),
						historyDependentAlias: s.historyDependentAlias || leaked,
					};
				},
			}),
		starveSurfacePrune: (spec) => withoutModelSteps(spec, pruneSurfaceStep.name),
	},
	machine: {
		states: (s) =>
			`${s.phase}:${s.trustTier}:${s.aliasState}:${s.surface}:${s.denyOverlay ? "ov1" : "ov0"}:${s.restrictionsMissing ? "m1" : "m0"}:${s.embeddedPerm ? "p1" : "p0"}:${s.aliasPolicyActive ? "ap1" : "ap0"}:${s.survivorProjected ? "sv1" : "sv0"}:${s.seenTrustedHistory ? "ht1" : "ht0"}`,
		events: actions.map((step) => step.name),
	},
});
