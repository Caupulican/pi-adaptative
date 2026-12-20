/** Compiler turning a validated `OrchestratorProfileV2` into runtime overlays, role profiles, and Swarm agents. */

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
import {
	type ResolvedWorkerModelPin,
	resolveWorkerModelPin,
	type WorkerModelPinPolicy,
	type WorkerModelPinStart,
	type WorkerModelPinsSettings,
} from "../../orchestration/worker-model-pins.ts";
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
export interface AppliedOrchestratorProfilePolicy {
	readonly profileId: string;
	readonly modelRouter: ModelRouterSettings;
	readonly advisor: AdvisorSettings;
	readonly modelPinPolicy: WorkerModelPinPolicy;
	readonly roleProfiles: Record<string, OrchestrationProfile>;
	readonly independenceConstraints: Record<string, readonly string[]>;
	readonly hasCrossProviderConstraint: boolean;
}

const pickDefined = <T extends object, K extends keyof T>(src: T, keys: readonly K[]): Partial<Pick<T, K>> => {
	const out: Partial<Pick<T, K>> = {};
	for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
	return out;
};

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

function findProfileAgentForRole(compiled: CompiledOrchestratorProfile, role: WorkerRole, agentId?: string) {
	if (agentId && compiled.roleProfiles[agentId]) return { agentId, profile: compiled.roleProfiles[agentId] };
	const entry = compiled.roleProfiles[compiled.entryAgent];
	if (entry?.role === role) return { agentId: compiled.entryAgent, profile: entry };
	for (const [id, profile] of Object.entries(compiled.roleProfiles))
		if (profile.role === role) return { agentId: id, profile };
	return undefined;
}

export function hasProfileIndependenceConflict(
	compiled: CompiledOrchestratorProfile,
	role: WorkerRole,
	candidateProvider: string,
	peerProviders: readonly string[],
	agentId?: string,
): boolean {
	if (peerProviders.length === 0) return false;
	const match = findProfileAgentForRole(compiled, role, agentId);
	return Boolean(
		match &&
			compiled.independenceConstraints[match.agentId]?.length &&
			!isIndependentFromAll(candidateProvider, peerProviders),
	);
}

export function resolveProfileWorkerModel(
	compiled: CompiledOrchestratorProfile,
	options: ResolveProfileWorkerModelOptions,
): ResolvedProfileWorkerModel {
	const excluded = options.excludedProviders ?? [];
	const match = findProfileAgentForRole(compiled, options.role, options.agentId);
	const independentFromProviders = match ? (compiled.independenceConstraints[match.agentId] ?? []) : [];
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
	const eligiblePin = (b: OrchestrationModelBinding | undefined) =>
		b && (!excluded.length || isIndependentFromAll(b.provider, excluded)) ? b : undefined;
	const pin = eligiblePin(
		options.modelPinStart?.leaderRuntime === true && compiled.workerModelPins.leader
			? compiled.workerModelPins.leader
			: compiled.workerModelPins.roles?.[options.role],
	);
	if (pin) return { binding: { ...pin }, candidates: [{ ...pin }], source: "profile-pin", independentFromProviders };
	const base = options.basePinPolicy
		? eligiblePin(resolveWorkerModelPin(options.basePinPolicy, options.role, options.modelPinStart)?.binding)
		: undefined;
	return base
		? { binding: { ...base }, candidates: [{ ...base }], source: "base-pin", independentFromProviders }
		: { candidates: [], source: "none", independentFromProviders };
}

export function applyOrchestratorProfilePolicy(
	compiled: CompiledOrchestratorProfile,
	base: {
		readonly modelRouter?: ModelRouterSettings;
		readonly advisor?: AdvisorSettings;
		readonly modelPinPolicy?: WorkerModelPinPolicy;
	} = {},
): AppliedOrchestratorProfilePolicy {
	const basePolicy = base.modelPinPolicy ?? ({ status: "absent" } as const);
	let modelPinPolicy: WorkerModelPinPolicy = basePolicy;
	if (basePolicy.status !== "invalid") {
		const byRole: Partial<Record<WorkerRole, ResolvedWorkerModelPin>> =
			basePolicy.status === "active" ? { ...basePolicy.byRole } : {};
		for (const [role, binding] of Object.entries(compiled.workerModelPins.roles ?? {}) as [
			WorkerRole,
			OrchestrationModelBinding,
		][])
			byRole[role] ??= { binding: { ...binding }, source: "directoryProfile", tier: "role" };
		const leader =
			(basePolicy.status === "active" ? basePolicy.leader : undefined) ??
			(compiled.workerModelPins.leader
				? { binding: { ...compiled.workerModelPins.leader }, source: "directoryProfile", tier: "leader" }
				: undefined);
		modelPinPolicy =
			Object.keys(byRole).length > 0 || leader
				? {
						status: "active",
						...(leader ? { leader } : {}),
						byRole,
						...(basePolicy.status === "active" && basePolicy.diagnostics
							? { diagnostics: basePolicy.diagnostics }
							: {}),
					}
				: { status: "absent" };
	}
	return {
		profileId: compiled.profileId,
		modelRouter: { ...base.modelRouter, ...compiled.modelRouterOverlay },
		advisor: { ...base.advisor, ...compiled.advisorOverlay },
		modelPinPolicy,
		roleProfiles: compiled.roleProfiles,
		independenceConstraints: compiled.independenceConstraints,
		hasCrossProviderConstraint: Object.keys(compiled.independenceConstraints).length > 0,
	};
}

const ROUTER_KEYS = [
	"enabled",
	"selectionMode",
	"poolPreference",
	"cheapModel",
	"mediumModel",
	"expensiveModel",
	"cheapThinking",
	"mediumThinking",
	"expensiveThinking",
] as const;
const ADVISOR_KEYS = ["enabled", "model", "thinkingLevel", "planThinkingLevel", "timeoutMs"] as const;

const compileModelRouterOverlay = ({ modelRouter: src }: OrchestratorProfileV2): ModelRouterSettings =>
	src
		? {
				...pickDefined(src, ROUTER_KEYS),
				...(src.hmoePreset !== undefined ? { hmoePreset: src.hmoePreset as HmoePreset } : {}),
				...(src.hmoeTeamStrategy !== undefined
					? { hmoeTeamStrategy: src.hmoeTeamStrategy as HmoeTeamStrategy }
					: {}),
				...(src.hmoeIndependence !== undefined
					? { hmoeIndependence: src.hmoeIndependence as HmoeIndependence }
					: {}),
				...(src.hmoeWeights !== undefined ? { hmoeWeights: { ...src.hmoeWeights } as HmoeWeights } : {}),
			}
		: {};

const compileAdvisorOverlay = ({ advisor: src }: OrchestratorProfileV2): AdvisorSettings =>
	src ? pickDefined(src, ADVISOR_KEYS) : {};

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
		modelRouterOverlay: compileModelRouterOverlay(profile),
		advisorOverlay: compileAdvisorOverlay(profile),
		workerModelPins,
		roleProfiles,
		swarmAgents,
		independenceConstraints,
	};
}
