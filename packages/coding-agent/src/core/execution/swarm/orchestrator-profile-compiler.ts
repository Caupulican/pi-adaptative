/**
 * Compiler turning a validated `OrchestratorProfileV2` into runtime overlays and Swarm agents.
 *
 * Emits sparse model-router and advisor overlays, worker model pins, concrete
 * `OrchestrationProfile` records per agent, `SwarmAgent` definitions for direct handoffs,
 * and cross-provider independence constraints.
 */

import type { OrchestratorProfileV2, SwarmAgent } from "../../../kernel/swarm-contracts.ts";
import type { HmoeIndependence, HmoePreset, HmoeTeamStrategy, HmoeWeights } from "../../expert-routing/vocabulary.ts";
import {
	type HarnessCapability,
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationModelBinding,
	type OrchestrationProfile,
	type RiskBudget,
	type WorkerRole,
} from "../../orchestration/contracts.ts";
import type { WorkerModelPinsSettings } from "../../orchestration/worker-model-pins.ts";
import type { AdvisorSettings, ModelRouterSettings } from "../../settings/settings-schema.ts";

const DEFAULT_MAX_CONCURRENT = 1;
const DEFAULT_LEASE_TTL_MS = 300_000;
const LEASE_HEADROOM_MS = 60_000;
const DEFAULT_EPOCH_ISO = "1970-01-01T00:00:00.000Z";

export interface CompiledOrchestratorProfile {
	readonly profileId: string;
	readonly name: string;
	readonly description: string;
	readonly entryAgent: string;
	readonly maxHandoffs: number;
	readonly maxTurnsPerAgent?: number;
	readonly warmSpecialistLimit?: number;
	readonly modelRouterOverlay: ModelRouterSettings;
	readonly advisorOverlay: AdvisorSettings;
	readonly workerModelPins: WorkerModelPinsSettings;
	readonly roleProfiles: Record<string, OrchestrationProfile>;
	readonly swarmAgents: Record<string, SwarmAgent>;
	readonly independenceConstraints: Record<string, readonly string[]>;
}

export interface CompileOrchestratorProfileOptions {
	readonly now?: string;
}

/** Whether two provider identifiers represent distinct providers (case-insensitive trimmed check). */
export function areProvidersIndependent(leftProvider: string, rightProvider: string): boolean {
	return leftProvider.trim().toLowerCase() !== rightProvider.trim().toLowerCase();
}

function compiledAgentProfileId(orchestratorProfileId: string, agentId: string): string {
	return `${orchestratorProfileId}.${agentId}`;
}

function compileModelRouterOverlay(profile: OrchestratorProfileV2): ModelRouterSettings {
	const src = profile.modelRouter;
	if (!src) return {};
	const overlay: ModelRouterSettings = {};
	if (src.enabled !== undefined) overlay.enabled = src.enabled;
	if (src.selectionMode !== undefined) overlay.selectionMode = src.selectionMode;
	if (src.poolPreference !== undefined) overlay.poolPreference = src.poolPreference;
	if (src.cheapModel !== undefined) overlay.cheapModel = src.cheapModel;
	if (src.mediumModel !== undefined) overlay.mediumModel = src.mediumModel;
	if (src.expensiveModel !== undefined) overlay.expensiveModel = src.expensiveModel;
	if (src.cheapThinking !== undefined) overlay.cheapThinking = src.cheapThinking;
	if (src.mediumThinking !== undefined) overlay.mediumThinking = src.mediumThinking;
	if (src.expensiveThinking !== undefined) overlay.expensiveThinking = src.expensiveThinking;
	if (src.hmoePreset !== undefined) overlay.hmoePreset = src.hmoePreset as HmoePreset;
	if (src.hmoeTeamStrategy !== undefined) overlay.hmoeTeamStrategy = src.hmoeTeamStrategy as HmoeTeamStrategy;
	if (src.hmoeIndependence !== undefined) overlay.hmoeIndependence = src.hmoeIndependence as HmoeIndependence;
	if (src.hmoeWeights !== undefined) overlay.hmoeWeights = { ...src.hmoeWeights } as HmoeWeights;
	return overlay;
}

function compileAdvisorOverlay(profile: OrchestratorProfileV2): AdvisorSettings {
	const src = profile.advisor;
	if (!src) return {};
	const overlay: AdvisorSettings = {};
	if (src.enabled !== undefined) overlay.enabled = src.enabled;
	if (src.model !== undefined) overlay.model = src.model;
	if (src.thinkingLevel !== undefined) overlay.thinkingLevel = src.thinkingLevel;
	if (src.planThinkingLevel !== undefined) overlay.planThinkingLevel = src.planThinkingLevel;
	if (src.timeoutMs !== undefined) overlay.timeoutMs = src.timeoutMs;
	return overlay;
}

/** Compile a validated `OrchestratorProfileV2` into runtime routing overlays and executable agent definitions. */
export function compileOrchestratorProfile(
	profile: OrchestratorProfileV2,
	options: CompileOrchestratorProfileOptions = {},
): CompiledOrchestratorProfile {
	const timestamp = options.now ?? DEFAULT_EPOCH_ISO;
	const roleProfiles: Record<string, OrchestrationProfile> = {};
	const swarmAgents: Record<string, SwarmAgent> = {};
	const independenceConstraints: Record<string, readonly string[]> = {};
	const rolePins: Partial<Record<WorkerRole, OrchestrationModelBinding>> = {};

	const entryConfig = profile.agents[profile.entryAgent];
	const entryPrimary = entryConfig?.modelPolicy.candidates[0];
	const workerModelPins: WorkerModelPinsSettings = {
		...(entryPrimary && entryConfig?.role === "orchestrator" ? { leader: { ...entryPrimary } } : {}),
	};

	for (const [agentId, config] of Object.entries(profile.agents)) {
		const candidates = config.modelPolicy.candidates.map((candidate) => ({ ...candidate }));
		const primary = candidates[0]!;
		const budget: RiskBudget = config.budget ? { ...config.budget } : {};
		const minLease =
			budget.maxWallClockMs !== undefined ? budget.maxWallClockMs + LEASE_HEADROOM_MS : DEFAULT_LEASE_TTL_MS;
		const leaseTtlMs = config.leaseTtlMs ?? minLease;
		const verificationProfileId = config.verificationAgentId
			? compiledAgentProfileId(profile.profileId, config.verificationAgentId)
			: undefined;

		const dispatchProfileIds =
			config.role === "orchestrator"
				? config.allowedHandoffs.map((target) => compiledAgentProfileId(profile.profileId, target))
				: [];

		roleProfiles[agentId] = {
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			profileId: compiledAgentProfileId(profile.profileId, agentId),
			description: config.description,
			role: config.role,
			modelPolicy: {
				mode: config.modelPolicy.mode,
				candidates,
			},
			capabilityCeiling: [...config.capabilities] as HarnessCapability[],
			toolNames: [...config.toolNames],
			...(config.readOnly === true ? { readOnly: true } : {}),
			...(config.shellReadOnly === true ? { shellReadOnly: true } : {}),
			resourceProfileNames: [],
			dispatchProfileIds,
			delegationLimits: { maxDepth: 0, maxChildrenPerAgent: 0 },
			budget,
			maxConcurrent: config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
			leaseTtlMs,
			requireIndependentVerification: config.requireIndependentVerification === true,
			...(verificationProfileId ? { verificationProfileId } : {}),
			...(profile.sourcePath ? { sourcePath: profile.sourcePath } : {}),
			createdAt: timestamp,
			updatedAt: timestamp,
		};

		swarmAgents[agentId] = {
			id: agentId,
			role: config.role,
			description: config.description,
			instructions: config.instructions ?? config.description,
			allowedHandoffs: [...config.allowedHandoffs],
			modelPolicy: {
				mode: config.modelPolicy.mode,
				candidates,
			},
			...(config.readOnly !== undefined ? { readOnly: config.readOnly } : {}),
			...(config.maxTurns !== undefined || profile.maxTurnsPerAgent !== undefined
				? { maxTurns: config.maxTurns ?? profile.maxTurnsPerAgent }
				: {}),
		};

		if (config.requireIndependentProviderFrom && config.requireIndependentProviderFrom.length > 0) {
			independenceConstraints[agentId] = [...config.requireIndependentProviderFrom];
		}

		// Entry agent wins its role slot if multiple agents share one role.
		if (!rolePins[config.role] || agentId === profile.entryAgent) {
			rolePins[config.role] = { ...primary };
		}
	}

	if (Object.keys(rolePins).length > 0) {
		workerModelPins.roles = rolePins;
	}

	return {
		profileId: profile.profileId,
		name: profile.name,
		description: profile.description,
		entryAgent: profile.entryAgent,
		maxHandoffs: profile.maxHandoffs,
		...(profile.maxTurnsPerAgent !== undefined ? { maxTurnsPerAgent: profile.maxTurnsPerAgent } : {}),
		...(profile.warmSpecialistLimit !== undefined ? { warmSpecialistLimit: profile.warmSpecialistLimit } : {}),
		modelRouterOverlay: compileModelRouterOverlay(profile),
		advisorOverlay: compileAdvisorOverlay(profile),
		workerModelPins,
		roleProfiles,
		swarmAgents,
		independenceConstraints,
	};
}
