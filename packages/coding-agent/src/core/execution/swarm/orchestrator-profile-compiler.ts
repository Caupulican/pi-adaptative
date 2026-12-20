/** Compiler turning a validated `OrchestratorProfileV2` into runtime overlays, role profiles, and Swarm agents. */

import type { OrchestratorProfileV2, SwarmAgent } from "../../../kernel/swarm-contracts.ts";
import {
	type HarnessCapability,
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationModelBinding,
	type OrchestrationProfile,
	type RiskBudget,
	type WorkerRole,
	type WorkerVerifierProviderPolicy,
} from "../../orchestration/contracts.ts";
import {
	resolveWorkerModelPin,
	type WorkerModelPinPolicy,
	type WorkerModelPinStart,
	type WorkerModelPinsSettings,
} from "../../orchestration/worker-model-pins.ts";
import { normalizeModelRouterSettings } from "../../settings/settings-rules.ts";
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
export interface ResolveProfileWorkerModelOptions {
	readonly role: WorkerRole;
	readonly agentId?: string;
	readonly excludedProviders?: readonly string[];
	readonly basePinPolicy?: WorkerModelPinPolicy;
	readonly modelPinStart?: WorkerModelPinStart;
}
export interface ResolvedProfileWorkerModel {
	readonly binding?: OrchestrationModelBinding;
	readonly agentId?: string;
	readonly candidates: readonly OrchestrationModelBinding[];
	readonly source: "agent-candidate" | "profile-pin" | "base-pin" | "none";
	readonly independentFromProviders: readonly string[];
}

export const areProvidersIndependent = (left: string, right: string): boolean =>
	left.trim().toLowerCase() !== right.trim().toLowerCase();

const isIndependentFromAll = (provider: string, excluded: readonly string[]): boolean =>
	excluded.every((peer) => areProvidersIndependent(provider, peer));

export function assertProviderIndependence(candidate: string, peers: readonly string[], label = "agent"): void {
	const conflict = peers.find((peer) => !areProvidersIndependent(candidate, peer));
	if (conflict !== undefined)
		throw new Error(
			`Provider independence violation for '${label}': provider '${candidate}' must differ from '${conflict}'.`,
		);
}

export function findProfileAgentForRole(
	compiled: CompiledOrchestratorProfile,
	role: WorkerRole,
	agentId?: string,
	leaderRuntime?: boolean,
) {
	if (agentId && compiled.roleProfiles[agentId]?.role === role)
		return { agentId, profile: compiled.roleProfiles[agentId] };
	const entry = compiled.roleProfiles[compiled.entryAgent];
	if (entry?.role === role || (leaderRuntime && entry?.role === "orchestrator"))
		return { agentId: compiled.entryAgent, profile: entry };
	for (const [id, profile] of Object.entries(compiled.roleProfiles))
		if (profile.role === role) return { agentId: id, profile };
	return undefined;
}

/** A live profile may add a provider restriction, but cannot revoke the admitted one. */
export function resolveProfileProviderPolicy(
	compiled: CompiledOrchestratorProfile | undefined,
	role: WorkerRole,
	agentId?: string,
	admitted?: WorkerVerifierProviderPolicy,
): WorkerVerifierProviderPolicy | undefined {
	if (admitted?.requireIndependentProvider || !compiled) return admitted;
	const match = findProfileAgentForRole(compiled, role, agentId ?? admitted?.agentId);
	if (!match) return admitted;
	return {
		agentId: match.agentId,
		requireIndependentProvider: Boolean(compiled.independenceConstraints[match.agentId]?.length),
	};
}

export function hasProfileIndependenceConflict(
	compiled: CompiledOrchestratorProfile | undefined,
	role: WorkerRole,
	candidateProvider: string,
	peerProviders: readonly string[],
	agentId?: string,
	admitted?: WorkerVerifierProviderPolicy,
): boolean {
	if (peerProviders.length === 0) return false;
	const policy = resolveProfileProviderPolicy(compiled, role, agentId, admitted);
	return Boolean(policy?.requireIndependentProvider && !isIndependentFromAll(candidateProvider, peerProviders));
}

export function resolveProfileWorkerModel(
	compiled: CompiledOrchestratorProfile,
	options: ResolveProfileWorkerModelOptions,
): ResolvedProfileWorkerModel {
	const excluded = options.excludedProviders ?? [];
	const match = findProfileAgentForRole(compiled, options.role, options.agentId, options.modelPinStart?.leaderRuntime);
	const independentFromProviders = match ? (compiled.independenceConstraints[match.agentId] ?? []) : [];
	const none = { candidates: [], source: "none" as const, independentFromProviders };
	if (options.basePinPolicy?.status === "invalid") return none;
	const base =
		options.basePinPolicy &&
		resolveWorkerModelPin(options.basePinPolicy, options.role, options.modelPinStart)?.binding;
	if (base) {
		if (!isIndependentFromAll(base.provider, excluded)) return none;
		return { binding: { ...base }, candidates: [{ ...base }], source: "base-pin", independentFromProviders };
	}
	if (match) {
		const raw = match.profile.modelPolicy.candidates;
		const eligible = excluded.length ? raw.filter((c) => isIndependentFromAll(c.provider, excluded)) : raw;
		return {
			...(eligible[0] ? { binding: { ...eligible[0] } } : {}),
			agentId: match.agentId,
			candidates: eligible.map((c) => ({ ...c })),
			source: "agent-candidate",
			independentFromProviders,
		};
	}
	const pin =
		options.modelPinStart?.leaderRuntime === true && compiled.workerModelPins.leader
			? compiled.workerModelPins.leader
			: compiled.workerModelPins.roles?.[options.role];
	return pin && isIndependentFromAll(pin.provider, excluded)
		? { binding: { ...pin }, candidates: [{ ...pin }], source: "profile-pin", independentFromProviders }
		: none;
}

export function compileOrchestratorProfile(
	profile: OrchestratorProfileV2,
	options: CompileOrchestratorProfileOptions = {},
): CompiledOrchestratorProfile {
	const timestamp = options.now ?? DEFAULT_EPOCH_ISO;
	const roleProfiles: Record<string, OrchestrationProfile> = {};
	const swarmAgents: Record<string, SwarmAgent> = {};
	const independenceConstraints: Record<string, readonly string[]> = {};
	const rolePins: Partial<Record<WorkerRole, OrchestrationModelBinding>> = {};
	const agentProfileId = (id: string) => `${profile.profileId}.${id}`;
	const entryCfg = profile.agents[profile.entryAgent];
	const entryPrimary = entryCfg?.modelPolicy.candidates[0];
	const workerModelPins: WorkerModelPinsSettings =
		entryPrimary && entryCfg?.role === "orchestrator" ? { leader: { ...entryPrimary } } : {};

	for (const [agentId, config] of Object.entries(profile.agents)) {
		const candidates = config.modelPolicy.candidates.map((c) => ({ ...c }));
		const budget: RiskBudget = config.budget ? { ...config.budget } : {};
		const minLease =
			budget.maxWallClockMs !== undefined ? budget.maxWallClockMs + LEASE_HEADROOM_MS : DEFAULT_LEASE_TTL_MS;
		roleProfiles[agentId] = {
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			profileId: agentProfileId(agentId),
			description: config.description,
			role: config.role,
			modelPolicy: { mode: config.modelPolicy.mode, candidates },
			capabilityCeiling: [...config.capabilities] as HarnessCapability[],
			toolNames: [...config.toolNames],
			preserveExecutionCeiling: true,
			...(config.readOnly === true ? { readOnly: true } : {}),
			...(config.shellReadOnly === true ? { shellReadOnly: true } : {}),
			resourceProfileNames: [],
			dispatchProfileIds:
				config.role === "orchestrator" ? config.allowedHandoffs.map((target) => agentProfileId(target)) : [],
			delegationLimits: { maxDepth: 0, maxChildrenPerAgent: 0 },
			budget,
			maxConcurrent: config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
			leaseTtlMs: config.leaseTtlMs ?? minLease,
			requireIndependentVerification: config.requireIndependentVerification === true,
			...(config.verificationAgentId ? { verificationProfileId: agentProfileId(config.verificationAgentId) } : {}),
			...(profile.sourcePath ? { sourcePath: profile.sourcePath } : {}),
			createdAt: timestamp,
			updatedAt: timestamp,
		};
		const maxTurns = config.maxTurns ?? profile.maxTurnsPerAgent;
		swarmAgents[agentId] = {
			id: agentId,
			role: config.role,
			description: config.description,
			instructions: config.instructions ?? config.description,
			allowedHandoffs: [...config.allowedHandoffs],
			modelPolicy: { mode: config.modelPolicy.mode, candidates },
			...(config.readOnly !== undefined ? { readOnly: config.readOnly } : {}),
			...(maxTurns !== undefined ? { maxTurns } : {}),
		};
		if (config.requireIndependentProviderFrom?.length)
			independenceConstraints[agentId] = [...config.requireIndependentProviderFrom];
		// Entry agent wins its role slot if multiple agents share one role.
		if (!rolePins[config.role] || agentId === profile.entryAgent) rolePins[config.role] = { ...candidates[0]! };
	}
	if (Object.keys(rolePins).length > 0) workerModelPins.roles = rolePins;

	return {
		profileId: profile.profileId,
		name: profile.name,
		description: profile.description,
		entryAgent: profile.entryAgent,
		maxHandoffs: profile.maxHandoffs,
		...(profile.maxTurnsPerAgent !== undefined ? { maxTurnsPerAgent: profile.maxTurnsPerAgent } : {}),
		...(profile.warmSpecialistLimit !== undefined ? { warmSpecialistLimit: profile.warmSpecialistLimit } : {}),
		modelRouterOverlay: normalizeModelRouterSettings(profile.modelRouter) ?? {},
		advisorOverlay: { ...profile.advisor },
		workerModelPins,
		roleProfiles,
		swarmAgents,
		independenceConstraints,
	};
}
