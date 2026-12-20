/**
 * Model settings the manager resolves for the session: the model router (with active-profile overrides and its
 * normalizer), the System One switch, the model capability mode, the peer advisor, the model favorites and the Bedrock
 * verification scope. The resolvers are pure; the manager delegates to them.
 */

import type { ThinkingLevel } from "../../kernel/index.ts";
import { modelIdentityKey } from "../models/model-identity.ts";
import { isSystemOneEnabled } from "../system-one/access.ts";
import { isRecordObject } from "../util/value-guards.ts";
import {
	DEFAULT_MODEL_CAPABILITY_MODE,
	DEFAULT_MODEL_ROUTER_POOL_PREFERENCE,
	DEFAULT_MODEL_ROUTER_SELECTION_MODE,
	isThinkingLevel,
	normalizeBedrockScopeSettings,
	normalizeModelRouterSettings,
} from "./settings-rules.ts";
import type {
	AdvisorSettings,
	BedrockScopeSettings,
	ModelCapabilityMode,
	ModelCapabilitySettings,
	ModelFavorite,
	ModelRouterSettings,
	ResolvedModelRouterSettings,
	ResolvedSystemOneSettings,
	Settings,
} from "./settings-schema.ts";
import { MAX_ADVISOR_TIMEOUT_MS } from "./settings-schema.ts";

/** Orchestration supplies defaults. Explicit settings and active resource pins keep their existing priority. */
export function resolveModelRouterSettings(
	settings: ModelRouterSettings | undefined,
	defaultEnabled: boolean,
	profileSettings?: ModelRouterSettings,
	orchestratorDefaults?: ModelRouterSettings,
): ResolvedModelRouterSettings {
	return {
		enabled: defaultEnabled,
		selectionMode: DEFAULT_MODEL_ROUTER_SELECTION_MODE,
		poolPreference: DEFAULT_MODEL_ROUTER_POOL_PREFERENCE,
		fitnessGate: false,
		...orchestratorDefaults,
		...normalizeModelRouterSettings(settings),
		...profileSettings,
	};
}

/** Refuse a local pool when an effective profile or settings layer would route its work elsewhere. */
export function assertLocalModelPool(
	projected: Settings,
	router: ResolvedModelRouterSettings,
	refs: readonly string[],
	expectedModel: string,
): void {
	const primary = refs[0]!;
	const enabled = projected.enabledModels;
	if (
		projected.defaultProvider !== "ollama" ||
		projected.defaultModel !== expectedModel ||
		projected.defaultThinkingLevel !== "off" ||
		projected.localRuntimes?.ollama?.enabled === false ||
		projected.systemOne?.enabled !== true ||
		projected.workerDelegation?.account !== "same" ||
		projected.contextPolicy?.memory?.history?.allowExternalSummaryEgress !== false ||
		!isSystemOneEnabled({ getSystemOneSettings: () => projected.systemOne ?? {} }) ||
		!enabled ||
		enabled.length !== refs.length ||
		enabled.some((ref, i) => ref !== refs[i]) ||
		router.enabled !== true ||
		router.selectionMode !== "auto" ||
		router.fitnessGate !== true ||
		[router.cheapThinking, router.mediumThinking, router.expensiveThinking, router.executorThinking].some(
			(level) => level !== "off",
		) ||
		[router.cheapModel, router.mediumModel, router.expensiveModel].some(
			(ref) => ref !== undefined && ref.trim() !== "",
		) ||
		router.executorModel !== primary ||
		router.learningModel !== primary
	) {
		throw new Error("Project, directory or active profile settings override the requested local model configuration");
	}
}

/** System One's enablement, provider choice, and the loop and completion modes when they hold a known value. */
export function resolveSystemOneSettings(settings: Pick<Settings, "systemOne">): ResolvedSystemOneSettings {
	const raw = settings.systemOne;
	const loopMode =
		raw?.loopMode === "legacy_goal" || raw?.loopMode === "objective_shadow" || raw?.loopMode === "objective_primary"
			? raw.loopMode
			: undefined;
	const completionProfile =
		raw?.completionProfile === "mechanical" ||
		raw?.completionProfile === "mechanical_plus_reviewer" ||
		raw?.completionProfile === "semantic_enhanced" ||
		raw?.completionProfile === "system_one_required"
			? raw.completionProfile
			: undefined;
	return {
		enabled: raw?.enabled ?? true,
		provider: raw?.provider === "typesafe" || raw?.provider === "openrouter" ? raw.provider : "auto",
		...(loopMode ? { loopMode } : {}),
		...(completionProfile ? { completionProfile } : {}),
	};
}

/** The model capability mode, the default when unset or unknown. */
export function resolveModelCapabilitySettings(
	settings: Pick<Settings, "modelCapability">,
): Required<ModelCapabilitySettings> {
	const configured = settings.modelCapability?.mode;
	const mode: ModelCapabilityMode =
		configured === "auto" ||
		configured === "off" ||
		configured === "full" ||
		configured === "lean" ||
		configured === "minimal" ||
		configured === "chat"
			? configured
			: DEFAULT_MODEL_CAPABILITY_MODE;
	return { mode };
}

export interface ResolvedAdvisorSettings extends AdvisorSettings {
	enabled: boolean;
	timeoutMs?: number;
	planThinkingLevel?: ThinkingLevel;
	error?: string;
}

/** Only a saved advisor pin qualifies for the selected-model exception to favorites and session scope. */
export function explicitAdvisorRef(settings: Pick<Settings, "advisor">, selectedRef?: string): string | undefined {
	return selectedRef && resolveAdvisorSettings(settings).model === selectedRef ? selectedRef : undefined;
}

/** The peer advisor settings, or the reason they are off when the stored value is malformed. */
export function resolveAdvisorSettings(
	settings: Pick<Settings, "advisor">,
	orchestratorDefaults?: AdvisorSettings,
): ResolvedAdvisorSettings {
	// An explicit section replaces every inherited field. Invalid explicit settings must still fail closed.
	const configured = (settings.advisor === undefined ? orchestratorDefaults : settings.advisor) as
		| (AdvisorSettings & { timeoutMs?: unknown; planThinkingLevel?: unknown })
		| undefined;
	if (configured === undefined) return { enabled: true };
	if (!isRecordObject(configured)) return { enabled: false, error: "Peer settings must be an object." };
	if (configured.enabled !== undefined && typeof configured.enabled !== "boolean")
		return { enabled: false, error: "Peer enabled must be a boolean." };
	if (
		configured.model !== undefined &&
		(typeof configured.model !== "string" || !configured.model.trim() || !configured.model.includes("/"))
	)
		return { enabled: false, error: "Peer model must be an exact nonempty provider/model reference." };
	if (configured.thinkingLevel !== undefined && !isThinkingLevel(configured.thinkingLevel))
		return { enabled: false, error: "Peer thinkingLevel is unsupported." };
	if (
		configured.timeoutMs !== undefined &&
		(typeof configured.timeoutMs !== "number" ||
			!Number.isFinite(configured.timeoutMs) ||
			configured.timeoutMs <= 0 ||
			configured.timeoutMs > MAX_ADVISOR_TIMEOUT_MS)
	)
		return {
			enabled: false,
			error: `Peer timeoutMs must be a positive finite number up to ${MAX_ADVISOR_TIMEOUT_MS}.`,
		};
	if (configured.planThinkingLevel !== undefined && !isThinkingLevel(configured.planThinkingLevel))
		return { enabled: false, error: "Peer planThinkingLevel is unsupported." };
	return {
		enabled: configured.enabled ?? true,
		model: configured.model?.trim(),
		thinkingLevel: configured.thinkingLevel,
		...(configured.timeoutMs !== undefined ? { timeoutMs: Math.round(configured.timeoutMs) } : {}),
		...(configured.planThinkingLevel !== undefined ? { planThinkingLevel: configured.planThinkingLevel } : {}),
	};
}

/** Delete any `advisor` override from a persisted settings record; returns whether a key existed. */
export function clearAdvisorSettingFromRecord(settings: Pick<Settings, "advisor">): boolean {
	if (!Object.hasOwn(settings, "advisor")) return false;
	delete settings.advisor;
	return true;
}

/** The model favorites, deduplicated and trimmed; malformed entries are skipped. */
export function resolveModelFavorites(
	settings: Pick<Settings, "modelFavorites">,
	refs: readonly string[] = [],
): ModelFavorite[] {
	const favorites = Array.isArray(settings.modelFavorites) ? settings.modelFavorites : [];
	const seen = new Set<string>();
	const result: ModelFavorite[] = [];
	function add(provider: string, modelId: string) {
		const key = modelIdentityKey(provider, modelId);
		if (seen.has(key)) return;
		seen.add(key);
		result.push({ provider, modelId });
	}
	for (const favorite of favorites) {
		if (!favorite || typeof favorite.provider !== "string" || typeof favorite.modelId !== "string") continue;
		const provider = favorite.provider.trim();
		const modelId = favorite.modelId.trim();
		if (provider && modelId) add(provider, modelId);
	}
	for (const ref of refs) {
		const slash = ref.indexOf("/");
		const provider = ref.slice(0, slash).trim();
		const modelId = ref.slice(slash + 1).trim();
		if (slash <= 0 || !provider || !modelId) throw new Error(`Invalid model favorite reference: ${ref}`);
		add(provider, modelId);
	}
	return result;
}

/** The Bedrock verification scope, normalized, or undefined when none is stored. */
export function resolveBedrockScopeSettings(bedrock: Settings["bedrock"]): BedrockScopeSettings | undefined {
	const scope = normalizeBedrockScopeSettings(bedrock);
	return scope
		? {
				...scope,
				modelIds: [...scope.modelIds],
			}
		: undefined;
}
