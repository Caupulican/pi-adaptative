/**
 * The orchestration settings the coordinators read through the settings manager: the retention of closed orchestration
 * work (`orchestration.retention`), the leader nesting depth (`leaders`) and the selected Swarm profile.
 */

import { LEADER_MAX_DEPTH_CEILING, LEADER_MAX_DEPTH_DEFAULT } from "../delegation/leader-delegation.ts";
import type { OrchestratorProfileLoadResult } from "../execution/swarm/orchestrator-profile.ts";
import {
	type CompiledOrchestratorProfile,
	compileOrchestratorProfile,
} from "../execution/swarm/orchestrator-profile-compiler.ts";
import { clampIntegerSetting, sanitizeIntegerSetting } from "./settings-rules.ts";
import type { LeaderSettings } from "./settings-schema.ts";

export interface OrchestratorSelection {
	readonly id: string;
	readonly projectTrusted: boolean;
	readonly compiled?: CompiledOrchestratorProfile;
}

/** Cache missing selections too. A reload or an explicit reselection starts a fresh generation. */
export function resolveOrchestratorSelection(
	id: string | undefined,
	projectTrusted: boolean,
	current: OrchestratorSelection | undefined,
	source: { getOrchestratorProfiles(): OrchestratorProfileLoadResult },
): OrchestratorSelection | undefined {
	if (!id) return undefined;
	if (current?.id === id && current.projectTrusted === projectTrusted) return current;
	const profile = source.getOrchestratorProfiles().byId.get(id);
	return { id, projectTrusted, compiled: profile && compileOrchestratorProfile(profile) };
}

export interface OrchestrationRetentionSettings {
	/** Days a closed objective, or a finished session task, stays before idle release; 0 keeps it for the session's life. */
	closedObjectiveDays?: number;
}

export interface OrchestrationSettings {
	retention?: OrchestrationRetentionSettings;
}

/** The retention the orchestration store applies: the day count a closed unit stays, clamped to its range. */
export function resolveOrchestrationRetention(settings: OrchestrationSettings | undefined): {
	closedObjectiveDays: number;
} {
	return { closedObjectiveDays: clampIntegerSetting(settings?.retention?.closedObjectiveDays, 0, 3650) ?? 14 };
}

/** Leaders as sub-orchestrators: the nesting depth, the default when unset or out of range. */
export function resolveLeaderSettings(settings: LeaderSettings | undefined): Required<LeaderSettings> {
	return {
		maxDepth: sanitizeIntegerSetting(settings?.maxDepth, LEADER_MAX_DEPTH_DEFAULT, 1, LEADER_MAX_DEPTH_CEILING),
	};
}
