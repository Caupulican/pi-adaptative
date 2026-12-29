/**
 * Resolve Jev's transient steering policy from the effective settings layers.
 * Bound the observation horizon and prompt cost, and keep online learning disabled.
 */

import {
	DEFAULT_METACOGNITION_SETTINGS as defaults,
	MAX_METACOGNITIVE_OPERATORS,
	MAX_METACOGNITIVE_TOKENS,
	MAX_TRAJECTORY_WINDOW,
	type ResolvedMetacognitionSettings,
} from "../steering/metacognitive-steering.ts";
import { clampIntegerSetting, finiteNumberOrUndefined } from "./settings-rules.ts";
import type { Settings } from "./settings-schema.ts";

export {
	MAX_METACOGNITIVE_OPERATORS,
	MAX_METACOGNITIVE_TOKENS,
	MAX_TRAJECTORY_WINDOW,
	type ResolvedMetacognitionSettings,
};

export interface MetacognitionSettings {
	enabled?: boolean;
	deterministic?: boolean;
	baselineNoOp?: boolean;
	steering?: Partial<ResolvedMetacognitionSettings["steering"]>;
	detection?: Partial<ResolvedMetacognitionSettings["detection"]>;
	learning?: Partial<Omit<ResolvedMetacognitionSettings["learning"], "enabled">> & { enabled?: boolean };
}

function toggle(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function ratio(value: unknown, fallback: number): number {
	return Math.min(1, Math.max(0, finiteNumberOrUndefined(value) ?? fallback));
}

export interface HostMetacognitionSettingsSource {
	getGlobalSettings(): Pick<Settings, "metacognition">;
	getDirectoryResourceProfileSettings(): Pick<Settings, "metacognition">;
}

/** Read metacognition policy from host-owned layers only (`global`, overridden by `directoryProfile`). */
export function hostMetacognitionSettings(source: HostMetacognitionSettingsSource): Pick<Settings, "metacognition"> {
	const base = source.getGlobalSettings().metacognition;
	const profile = source.getDirectoryResourceProfileSettings().metacognition;
	if (!base && !profile) return {};
	if (!base) return { metacognition: profile };
	if (!profile) return { metacognition: base };
	return {
		metacognition: {
			...base,
			...profile,
			...(base.steering || profile.steering ? { steering: { ...base.steering, ...profile.steering } } : {}),
			...(base.detection || profile.detection ? { detection: { ...base.detection, ...profile.detection } } : {}),
			...(base.learning || profile.learning ? { learning: { ...base.learning, ...profile.learning } } : {}),
		},
	};
}

export function resolveMetacognitionSettings(
	settings: Pick<Settings, "metacognition"> = {},
): ResolvedMetacognitionSettings {
	const policy = settings.metacognition;
	const steering = policy?.steering;
	const detection = policy?.detection;
	const learning = policy?.learning;
	return {
		enabled: toggle(policy?.enabled, defaults.enabled),
		deterministic: toggle(policy?.deterministic, defaults.deterministic),
		baselineNoOp: toggle(policy?.baselineNoOp, defaults.baselineNoOp),
		steering: {
			maxOperators:
				clampIntegerSetting(steering?.maxOperators, 1, MAX_METACOGNITIVE_OPERATORS) ??
				defaults.steering.maxOperators,
			tokenBudget:
				clampIntegerSetting(steering?.tokenBudget, 1, MAX_METACOGNITIVE_TOKENS) ?? defaults.steering.tokenBudget,
			cooldownIterations:
				clampIntegerSetting(steering?.cooldownIterations, 0, MAX_TRAJECTORY_WINDOW) ??
				defaults.steering.cooldownIterations,
			rollingWindow:
				clampIntegerSetting(steering?.rollingWindow, 1, MAX_TRAJECTORY_WINDOW) ?? defaults.steering.rollingWindow,
			minimumScore: clampIntegerSetting(steering?.minimumScore, 0, 110) ?? defaults.steering.minimumScore,
			suppressWhenProgressing: toggle(steering?.suppressWhenProgressing, defaults.steering.suppressWhenProgressing),
			resolveConflicts: toggle(steering?.resolveConflicts, defaults.steering.resolveConflicts),
		},
		detection: {
			consecutiveFailures:
				clampIntegerSetting(detection?.consecutiveFailures, 1, MAX_TRAJECTORY_WINDOW) ??
				defaults.detection.consecutiveFailures,
			repeatedAttempts:
				clampIntegerSetting(detection?.repeatedAttempts, 1, MAX_TRAJECTORY_WINDOW) ??
				defaults.detection.repeatedAttempts,
			strategyReversals:
				clampIntegerSetting(detection?.strategyReversals, 1, MAX_TRAJECTORY_WINDOW) ??
				defaults.detection.strategyReversals,
			stagnationIterations:
				clampIntegerSetting(detection?.stagnationIterations, 1, MAX_TRAJECTORY_WINDOW) ??
				defaults.detection.stagnationIterations,
			complexityGrowth: ratio(detection?.complexityGrowth, defaults.detection.complexityGrowth),
			lowInformationGain: ratio(detection?.lowInformationGain, defaults.detection.lowInformationGain),
		},
		learning: {
			enabled: false,
			recordInterventions: toggle(learning?.recordInterventions, defaults.learning.recordInterventions),
			recordOutcomes: toggle(learning?.recordOutcomes, defaults.learning.recordOutcomes),
			baselineComparison: toggle(learning?.baselineComparison, defaults.learning.baselineComparison),
		},
	};
}
