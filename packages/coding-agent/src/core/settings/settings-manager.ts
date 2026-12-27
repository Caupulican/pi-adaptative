import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { isWorkerSession } from "../../kernel/boundary-ports.ts";
import { DEFAULT_COMPACTION_SETTINGS } from "../../kernel/compaction/compaction.ts";
import type { CostGuardSettings } from "../../kernel/cost-guard.ts";
import type { CoworkSettings } from "../../kernel/cowork-contracts.ts";
import type { FastModePreference } from "../../kernel/fast-mode.ts";
import { harnessLog, type LogLevel } from "../../kernel/harness-log.ts";
import { IndependentObserverSet } from "../../kernel/observer-dispatch.ts";
import { normalizeSteStrictness } from "../../kernel/provider-prompt-contracts.ts";
import { normalizePath } from "../../utils/paths.ts";
import { stripBom } from "../../utils/text.ts";
import { type ChannelPolicyResolution, resolveChannelPolicies } from "../channels/channel-policy.ts";
import { resolveSelfCompactionSettings, type SelfCompactionSettings } from "../compaction/self-compaction.ts";
import { getContextGcSettings } from "../context/context-gc.ts";
import { loadOrchestratorProfiles } from "../execution/swarm/orchestrator-profile.ts";
import { DEFAULT_AUTO_LEARN_SETTINGS } from "../learning/auto-learn-settings.ts";
import { compileWorkerModelPinPolicy, type WorkerModelPinPolicy } from "../orchestration/worker-model-pins.ts";
import { resolveActAheadSettings, resolveProactivityFeedbackSettings } from "../proactivity/proactivity-settings.ts";
import { getAgentDir } from "../storage/runtime-config.ts";
import type { SystemOneProviderChoice } from "../system-one/access.ts";
import type { FileEncodingRule } from "../util/file-encoding-metadata.ts";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "../util/http-dispatcher.ts";
import type { ToolkitScript } from "../util/script-registry.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import {
	resolveAutonomySettings,
	resolveEdgeSettings,
	resolveLearningPolicySettings,
} from "./autonomy-edge-settings.ts";
import {
	normalizeMemoryHistorySettings,
	normalizeMemoryRetrievalSettings,
	resolveContextCurationSettings,
	resolveContextPromptEnforcementSettings,
	resolveMemoryHistorySettings,
	resolveMemoryRetrievalSettings,
} from "./context-memory-settings.ts";
import {
	resolveFleetSettings,
	resolveProcessMatrixSettings,
	resolveProviderAdmissionSettings,
	resolveWorktreeSyncSettings,
} from "./fleet-capacity-settings.ts";
import {
	assertLocalModelPool,
	clearAdvisorSettingFromRecord,
	resolveAdvisorSettings,
	resolveBedrockScopeSettings,
	resolveModelCapabilitySettings,
	resolveModelFavorites,
	resolveModelRouterSettings,
	resolveSystemOneSettings,
} from "./model-routing-settings.ts";
import {
	type OrchestratorSelection,
	resolveLeaderSettings,
	resolveOrchestrationRetention,
	resolveOrchestratorSelection,
} from "./orchestration-settings.ts";
import {
	resolveProactivitySettings,
	resolveResearchLaneSettings,
	resolveRoutineAwaySettings,
	resolveRoutinesSettings,
} from "./proactivity-lane-settings.ts";
import {
	deleteStoredProfileDefinition,
	encodeStoredProfileDefinition,
	mergeProfileDefinition,
	normalizeProfileName,
	normalizeProfileSelection,
	renameStoredProfileDefinition,
	rewriteActiveProfileReference,
	rewriteProfileNames,
	sanitizeProfileResources,
	setActiveProfileInSettings,
	updateStoredProfileDefinition,
} from "./profile-definition-rules.ts";
import { ProfileRegistry, readExternalProfiles } from "./profile-registry.ts";
import {
	extractProfileBlocksOnly,
	mergeResourceProfileMap,
	mergeResourceProfileSettings,
} from "./resource-profile-blocks.ts";
import {
	normalizeCostGuardSettings,
	resolveCuratorSettings,
	resolveLoggingSettings,
	resolveProviderRetrySettings,
	resolveSelfModificationSettings,
	resolveStreamStallSettings,
	resolveWorkbenchSettings,
} from "./session-runtime-settings.ts";
import { migrateSettings } from "./settings-migration.ts";
import {
	clampImageWidthCells,
	collectLegacyDisabledFilterFromSettings,
	DEFAULT_IMAGE_WIDTH_CELLS,
	DEFAULT_MAX_OUTPUT_TOKENS,
	DEFAULT_REVIEW_WAITING_NOTICE_AT,
	deepMergeSettings,
	finiteNumberOrUndefined,
	hasExplicitActiveResourceProfileSelection,
	hasExplicitEmptyActiveResourceProfileSelection,
	hasLegacyStreamStallBounds,
	isRelativeProfilePath,
	isResourceDisabledByTopLevelOverrides,
	isThinkingLevel,
	isValidMemorySystem,
	MAX_REVIEW_WAITING_NOTICE_AT,
	matchesResourceProfilePattern,
	mergeResourceProfileFilters,
	mergeSettingsLayers,
	normalizeActiveResourceProfiles,
	normalizeBedrockScopeSettings,
	normalizeResourceProfileNames,
	normalizeWorkerDelegationLayer,
	parseProfileFileDefinition,
	parseTimeoutSetting,
	RETIRED_WORKER_DELEGATION_KEYS,
	resolveMemorySystem,
	resourceProfileAllowsPath,
	sanitizeIntegerSetting,
} from "./settings-rules.ts";
import type {
	AdvisorSettings,
	AutoLearnSettings,
	AutonomySettings,
	SettingsReloadSnapshot as BaseSettingsReloadSnapshot,
	BedrockScopeSettings,
	CodeModeSettings,
	ContextCurationSettings,
	ContextPromptEnforcementSettings,
	DirectoryResourceProfileInfo,
	FailoverSettings,
	FleetSettings,
	GlobalResourceProfileConfiguration,
	LeaderSettings,
	LearningPolicySettings,
	LocalRuntimesSettings,
	MemoryHistorySettings,
	MemoryRetrievalSettings,
	MemorySystem,
	ModelCapabilitySettings,
	ModelFavorite,
	ModelRouterSettings,
	PackageSource,
	ProactivitySettings,
	ProfileDefinitionInput,
	ProfilePersistenceScope,
	ResearchLaneSettings,
	ResolvedActAheadSettings,
	ResolvedBackgroundToolSettings,
	ResolvedCompactionSettings,
	ResolvedEdgeSettings,
	ResolvedFleetSettings,
	ResolvedLearningPolicySettings,
	ResolvedProactivityFeedbackSettings,
	ResolvedProactivitySettings,
	ResolvedProcessMatrixSettings,
	ResolvedProviderAdmissionSettings,
	ResolvedResearchLaneSettings,
	ResolvedRoutineAwaySettings,
	ResolvedSystemOneSettings,
	ResolvedToolExecutionSettings,
	ResolvedToolOutputSettings,
	ResolvedWindowsShellSettings,
	ResolvedWorkerDelegationSettings,
	ResolvedWorktreeSyncSettings,
	ResourceProfileFilterSettings,
	ResourceProfileKind,
	ResourceProfileLookupOptions,
	ResourceProfileSettings,
	RoutineAwayAutostart,
	RoutinesSettings,
	ScoutSettings,
	SelfModificationSettings,
	Settings,
	SettingsError,
	SettingsErrorScope,
	SettingsReloadRestoreOptions,
	SettingsScope,
	StreamStallModelClass,
	StreamStallSettings,
	SystemOneSettings,
	TerminalSettings,
	ThinkingBudgetsSettings,
	ThinkingLevel,
	ToolkitSettings,
	TransportSetting,
	WarningSettings,
	WorkbenchSettings,
	WorkerAccountRouting,
	WorkerDelegationSettings,
	WorkerThinkingPolicy,
} from "./settings-schema.ts";
import { TREE_FILTER_MODES, type TreeFilterMode } from "./settings-schema.ts";
import {
	FileSettingsStorage,
	InMemorySettingsStorage,
	readSettingsScope,
	type SettingsStorage,
} from "./settings-storage.ts";
import {
	resolveBackgroundToolSettings,
	resolveCodeModeSettings,
	resolveFileEncodingRules,
	resolveToolExecutionSettings,
	resolveToolkitScripts,
	resolveToolOutputSettings,
	resolveWindowsShellSettings,
} from "./tool-runtime-settings.ts";
import {
	applyWorkerDelegationPatch,
	resolveWorkerAccountRouting,
	resolveWorkerDelegationSettings,
	resolveWorkerThinkingPolicy,
	type WorkerDelegationSettingsPatch,
} from "./worker-delegation-settings.ts";
import { type ResolvedWorkerOutcomeSettings, resolveWorkerOutcomeSettings } from "./worker-outcome-settings.ts";

/** The retired worker concurrency keys are reported once per process, however many settings layers or reloads carry them. */
let retiredWorkerDelegationKeysReported = false;
/** The top-level settings whose value is a string, a number or a boolean. These need no rule of their own, so they are read and written through the generic pair below instead of one hand-written getter and setter each. A setting whose value is an object or an array is not in this set and can never be reached through the pair. */
export type PlainSettingKey = {
	[K in keyof Settings]-?: NonNullable<Settings[K]> extends string | number | boolean ? K : never;
}[keyof Settings];
export interface SettingsManagerCreateOptions {
	projectTrusted?: boolean;
}
export {
	FileSettingsStorage,
	InMemorySettingsStorage,
	type SettingsSnapshot,
	type SettingsStorage,
} from "./settings-storage.ts";

type SettingsReloadSnapshot = BaseSettingsReloadSnapshot & { discoveredProfilesSynced?: boolean };
export class SettingsManager {
	private storage: SettingsStorage;
	private globalSettings: Settings;
	private projectSettings: Settings;
	private directoryProfileSettings: Settings;
	private runtimeOverrides: Settings = {};
	private runtimeOverridesVersion = 0;
	private runtimeResourceProfiles: string[] | undefined;
	private runtimeResourceProfilesVersion = 0;
	private inlineResourceProfileDefinitions: Record<string, ProfileDefinitionInput> = {};
	private inlineResourceProfileDefinitionsVersion = 0;
	private discoveredProfilesSynced = false;
	private discoveredResourceProfileDefinitions: Record<string, ResourceProfileSettings> = {};
	private projectTrustDiscoveredResourceProfileDefinitions: Record<string, ResourceProfileSettings> | undefined =
		undefined;
	private projectDiscoveredResourceProfileDefinitions: Record<string, ResourceProfileSettings> | undefined = undefined;
	settings: Settings;
	private projectTrusted: boolean;
	private projectTrustedVersion = 0;
	private profilePolicyVersion = 0;
	private modifiedFields = new Set<keyof Settings>(); // Track global fields modified during session
	private modifiedNestedFields = new Map<keyof Settings, Set<string>>(); // Track global nested field modifications
	private modifiedProjectFields = new Set<keyof Settings>(); // Track project fields modified during session
	private globalSettingsLoadError: Error | null = null; // Track if global settings file had parse errors
	/** An unset `modelRouter.enabled`: off until the session reports that it has System One. */
	private modelRouterDefaultEnabled = false;
	private orchestratorSelection?: OrchestratorSelection;
	private projectSettingsLoadError: Error | null = null; // Track if project settings file had parse errors
	private resolvedSelfCompaction: { key: string; value: SelfCompactionSettings } | undefined;
	private advisorSettingsRevision = 0;
	private observedAdvisorSettings = "";
	private directoryProfileSettingsLoadError: Error | null = null;
	private directoryProfileInfo: DirectoryResourceProfileInfo | null = null;
	private writeQueue: Promise<void> = Promise.resolve();
	private errors: SettingsError[];
	private readonly changeListeners = new IndependentObserverSet<() => void>();
	private constructor(
		storage: SettingsStorage,
		initialGlobal: Settings,
		initialProject: Settings,
		initialDirectoryProfile: Settings = {},
		globalLoadError: Error | null = null,
		projectLoadError: Error | null = null,
		initialErrors: SettingsError[] = [],
		projectTrusted = true,
		directoryProfileInfo: DirectoryResourceProfileInfo | null = null,
		directoryProfileLoadError: Error | null = null,
	) {
		this.storage = storage;
		this.globalSettings = initialGlobal;
		this.projectSettings = initialProject;
		this.directoryProfileSettings = initialDirectoryProfile;
		this.projectTrusted = projectTrusted;
		this.globalSettingsLoadError = globalLoadError;
		this.projectSettingsLoadError = projectLoadError;
		this.directoryProfileSettingsLoadError = directoryProfileLoadError;
		this.directoryProfileInfo = directoryProfileInfo;
		this.errors = [...initialErrors];
		this.reportWorkerDelegationDiagnostics("global", this.globalSettings);
		this.reportWorkerDelegationDiagnostics("project", this.projectSettings);
		this.reportWorkerDelegationDiagnostics("directoryProfile", this.directoryProfileSettings);
		this.settings = this.mergeEffectiveSettings();
		this.observedAdvisorSettings = this.advisorRevisionKey();
		// Reported at construction as well as from the getter so the startup drain in main.ts
		// shows it, rather than only a later request-time read.
		this.reportLegacyStreamStallScopeDiagnostic();
		this.refreshProfileRegistry();
	}
	private profileDiagnosticKeys = new Set<string>();
	private reportProfileDiagnostic(scope: SettingsErrorScope, message: string): void {
		const key = `${scope}:${message}`;
		if (this.profileDiagnosticKeys.has(key)) return;
		this.profileDiagnosticKeys.add(key);
		this.errors.push({ scope, error: new Error(message) });
	}
	private reportWorkerDelegationDiagnostics(scope: SettingsErrorScope, settings: Settings): void {
		const retired = RETIRED_WORKER_DELEGATION_KEYS.filter(
			(key) => settings.workerDelegation !== undefined && Object.hasOwn(settings.workerDelegation, key),
		);
		if (retired.length > 0 && !retiredWorkerDelegationKeysReported) {
			retiredWorkerDelegationKeysReported = true;
			harnessLog.info("settings", "retired worker concurrency settings are ignored; the fleet computes room", {
				scope,
				keys: retired.join(","),
			});
		}
		const diagnostics: string[] = [];
		normalizeWorkerDelegationLayer(settings.workerDelegation, (message) => diagnostics.push(message));
		const pinPolicy = compileWorkerModelPinPolicy({ [scope]: settings.workerDelegation?.modelPins });
		if (pinPolicy.status === "invalid") diagnostics.push(...pinPolicy.diagnostics);
		if (diagnostics.length > 0) {
			this.recordError(scope, new Error(`Worker delegation settings: ${diagnostics.join("; ")}`));
		}
	}
	private legacyStreamStallScopeReported = false;
	/** `retry.stall.{connectMs,activeIdleMs,quietIdleMs}` used to govern every provider. They now govern local and pi-managed models only, so a file raised for a CPU-served model no longer silently leaves a dead cloud stream running for its quiet bound. Reported once, through the same channel the other settings diagnostics use, and only while no cloud budget is set (once the user writes one, the split is deliberate and there is nothing to warn about). */
	private reportLegacyStreamStallScopeDiagnostic(): void {
		if (this.legacyStreamStallScopeReported) return;
		const stall = this.settings.retry?.stall;
		if (!hasLegacyStreamStallBounds(stall) || stall?.cloud !== undefined) return;
		this.legacyStreamStallScopeReported = true;
		const scope: SettingsErrorScope = hasLegacyStreamStallBounds(this.projectSettings.retry?.stall)
			? "project"
			: hasLegacyStreamStallBounds(this.directoryProfileSettings.retry?.stall)
				? "directoryProfile"
				: "global";
		this.recordError(
			scope,
			new Error(
				"retry.stall.connectMs/activeIdleMs/quietIdleMs now apply to local and pi-managed models only; " +
					"cloud providers use retry.stall.cloud (defaults: connect 120000ms, active idle 120000ms, quiet idle 300000ms). " +
					"Move them under retry.stall.local, and set retry.stall.cloud, to make the split explicit.",
			),
		);
	}
	private profileSelection(configured: string[] | undefined, ignoreProject = false) {
		const external = readExternalProfiles(
			this.getEffectiveExternalResourceRoots(ignoreProject ? { ignoreProject } : undefined),
		);
		return { external, names: configured ?? external.names };
	}
	private mergeInlineDefinitions(
		base: Record<string, ProfileDefinitionInput>,
		profiles: Record<string, ResourceProfileSettings | ProfileDefinitionInput>,
	): Record<string, ProfileDefinitionInput> {
		const next = { ...base };
		for (const [name, input] of Object.entries(profiles)) {
			const existing = next[name];
			const definition = Object.hasOwn(input, "resources")
				? (input as ProfileDefinitionInput)
				: { resources: input as ResourceProfileSettings };
			const resources = mergeResourceProfileSettings(existing?.resources, definition.resources);
			next[name] = mergeProfileDefinition(name, definition, resources, existing);
		}
		return next;
	}
	private effectiveDiscoveredResourceProfileDefinitions(
		ignoreProject = false,
	): Record<string, ResourceProfileSettings> {
		if (ignoreProject || !this.projectTrusted) return this.discoveredResourceProfileDefinitions;
		return this.areProjectInstructionsEnabled()
			? (this.projectDiscoveredResourceProfileDefinitions ?? {})
			: (this.projectTrustDiscoveredResourceProfileDefinitions ?? {});
	}
	private isTrustedDiscoveryPending(options?: ResourceProfileLookupOptions): boolean {
		if (
			options?.ignoreProject ||
			options?.includeDiscovered === false ||
			options?.discoveredDefinitions !== undefined ||
			!this.projectTrusted
		)
			return false;
		return this.areProjectInstructionsEnabled()
			? this.projectDiscoveredResourceProfileDefinitions === undefined
			: this.projectTrustDiscoveredResourceProfileDefinitions === undefined &&
					(this.discoveredProfilesSynced || this.projectTrustedVersion > 0);
	}
	private retainedEmbeddedBlockOverlay(
		kind: ResourceProfileKind,
		entries: ReturnType<SettingsManager["resolveActiveResourceProfileEntries"]>,
		options?: ResourceProfileLookupOptions,
	): string[] {
		if (!this.isTrustedDiscoveryPending(options)) return [];
		const maps = [extractProfileBlocksOnly(this.discoveredResourceProfileDefinitions)];
		if (this.areProjectInstructionsEnabled() && this.projectTrustDiscoveredResourceProfileDefinitions)
			maps.push(extractProfileBlocksOnly(this.projectTrustDiscoveredResourceProfileDefinitions));
		const eligible = entries.filter(
			({ ref, profile }) => !isRelativeProfilePath(ref.trim()) && (!profile || profile.source === "embedded"),
		);
		return [
			...new Set([
				...eligible.flatMap(({ ref }) => maps.flatMap((map) => map[ref.trim()]?.[kind]?.block ?? [])),
				...(kind !== "themes" && eligible.length ? ["*"] : []),
			]),
		];
	}

	private buildProfileRegistry(
		{ external, names } = this.profileSelection(this.configuredProfileNames()),
		cwd = this.storage.getProfileResolutionBaseDir?.() ?? process.cwd(),
		discoveredDefinitions: Record<
			string,
			ResourceProfileSettings
		> = this.effectiveDiscoveredResourceProfileDefinitions(),
		ignoreProject = false,
	) {
		const inlineResourceProfileDefinitions = this.runtimeOverrides.resourceProfiles
			? this.mergeInlineDefinitions(this.inlineResourceProfileDefinitions, this.runtimeOverrides.resourceProfiles)
			: this.inlineResourceProfileDefinitions;
		return new ProfileRegistry({
			globalSettings: this.globalSettings,
			projectSettings: ignoreProject ? {} : this.projectSettings,
			directoryProfileSettings: this.directoryProfileSettings,
			inlineResourceProfileDefinitions,
			discoveredResourceProfileDefinitions: discoveredDefinitions,
			profilesDir: this.storage.getProfilesDir?.(),
			external,
			names,
			cwd,
		});
	}
	private refreshProfileRegistry(
		selection = this.profileSelection(this.configuredProfileNames()),
		cwd = this.storage.getProfileResolutionBaseDir?.() ?? process.cwd(),
	) {
		const previousKeys = this.profileDiagnosticKeys;
		this.profileDiagnosticKeys = new Set();
		const registry = this.buildProfileRegistry(selection, cwd);
		const messages: string[] = [];
		for (const diagnostic of registry.listDiagnostics()) {
			const path = diagnostic.path ? ` (${diagnostic.path})` : "";
			messages.push(`Profile diagnostic${path}: ${diagnostic.message}`);
		}
		for (const { ref, profile } of registry.active) {
			if (!profile) messages.push(`Active profile not found: ${ref}`);
		}
		this.errors = this.errors.filter((e) => !previousKeys.has(`${e.scope}:${e.error.message}`));
		for (const message of messages) this.reportProfileDiagnostic("global", message);
		return registry;
	}
	private resolveActiveResourceProfileEntries(cwd?: string, options?: ResourceProfileLookupOptions) {
		const ignoreProject = options?.ignoreProject === true;
		const names = this.configuredProfileNames(ignoreProject);
		if (names?.length === 0) return [];
		const selection = this.profileSelection(names, ignoreProject);
		if (!selection.names.length) return [];
		const temporaryDiscovered =
			options?.discoveredDefinitions !== undefined
				? options.discoveredDefinitions
				: options?.includeDiscovered === false
					? {}
					: ignoreProject
						? this.effectiveDiscoveredResourceProfileDefinitions(true)
						: undefined;
		const registry =
			temporaryDiscovered !== undefined
				? this.buildProfileRegistry(selection, cwd, temporaryDiscovered, ignoreProject)
				: this.refreshProfileRegistry(selection, cwd);
		return registry.active;
	}
	resolveActiveResourceProfiles(cwd?: string, options?: ResourceProfileLookupOptions) {
		return this.resolveActiveResourceProfileEntries(cwd, options).map((entry) => entry.profile);
	}
	resolveProfileRef(profileRef: string, registry = this.getProfileRegistry()) {
		return registry.resolveProfileRef(profileRef, this.storage.getProfileResolutionBaseDir?.() ?? process.cwd());
	}
	private mergeEffectiveSettings(globalSettings: Settings = this.globalSettings, ignoreProject = false): Settings {
		const merged = mergeSettingsLayers(
			globalSettings,
			ignoreProject ? {} : this.projectSettings,
			this.directoryProfileSettings,
		);
		const withOverrides =
			Object.keys(this.runtimeOverrides).length > 0 ? deepMergeSettings(merged, this.runtimeOverrides) : merged;
		return this.runtimeResourceProfiles === undefined
			? withOverrides
			: deepMergeSettings(withOverrides, {
					activeResourceProfile: this.runtimeResourceProfiles,
					activeResourceProfiles: this.runtimeResourceProfiles,
				});
	}
	private recomputeSettings(): void {
		this.settings = this.mergeEffectiveSettings();
		if (!this.areProjectInstructionsEnabled()) this.projectDiscoveredResourceProfileDefinitions = undefined;
		this.profilePolicyVersion += 1;
		this.refreshProfileRegistry();
		this.notifyChanges();
	}
	/** Monotonic version covering profile policy, trust, and project-instruction admission state. */
	getResourcePolicyVersion(): string {
		const enabled = this.areProjectInstructionsEnabled() ? 1 : 0;
		return `${this.profilePolicyVersion}:${this.projectTrustedVersion}:${enabled}:${this.isProjectTrusted() ? 1 : 0}`;
	}
	/** Subscribe to effective-settings transitions. Listeners start synchronously; returned promises are not awaited. */
	subscribeChanges(listener: () => void): () => void {
		return this.changeListeners.subscribe(listener);
	}
	/** The effective value of a plain setting: what the merged settings layers resolve to. */
	getPlain<K extends PlainSettingKey>(key: K): Settings[K] {
		return this.settings[key];
	}
	/** Write a plain setting to the owner's own settings, mark it modified and save. */
	setPlain<K extends PlainSettingKey>(key: K, value: Settings[K]): void {
		this.globalSettings[key] = value;
		this.markModified(key);
		this.save();
	}
	private notifyChanges(): void {
		const advisor = this.advisorRevisionKey();
		if (advisor !== this.observedAdvisorSettings) {
			this.observedAdvisorSettings = advisor;
			this.advisorSettingsRevision += 1;
		}
		this.changeListeners.notifyDetached((listener) => listener());
	}
	static create(
		cwd: string,
		agentDir: string = getAgentDir(),
		options: SettingsManagerCreateOptions = {},
	): SettingsManager {
		return SettingsManager.fromStorage(new FileSettingsStorage(cwd, agentDir), options);
	}
	/** Another session's own manager over this storage (a bot's session): the same settings, its own runtime state. */
	sibling(): SettingsManager {
		return SettingsManager.fromStorage(this.storage, { projectTrusted: this.projectTrusted });
	}
	static fromStorage(storage: SettingsStorage, options: SettingsManagerCreateOptions = {}): SettingsManager {
		const projectTrusted = options.projectTrusted ?? true;
		const globalLoad = SettingsManager.tryLoadFromStorage(storage, "global");
		const projectLoad = SettingsManager.tryLoadFromStorage(storage, "project", projectTrusted);
		const directoryProfileLoad = SettingsManager.tryLoadFromStorage(storage, "directoryProfile");
		const initialErrors: SettingsError[] = [
			...(globalLoad.error ? [{ scope: "global" as const, error: globalLoad.error }] : []),
			...(projectLoad.error ? [{ scope: "project" as const, error: projectLoad.error }] : []),
			...(directoryProfileLoad.error
				? [{ scope: "directoryProfile" as const, error: directoryProfileLoad.error }]
				: []),
		];
		return new SettingsManager(
			storage,
			globalLoad.settings,
			projectLoad.settings,
			directoryProfileLoad.settings,
			globalLoad.error,
			projectLoad.error,
			initialErrors,
			projectTrusted,
			directoryProfileLoad.info,
			directoryProfileLoad.error,
		);
	}
	static inMemory(settings: Partial<Settings> = {}): SettingsManager {
		const storage = new InMemorySettingsStorage();
		const initialSettings = migrateSettings(structuredClone(settings) as Record<string, unknown>);
		storage.withLock("global", () => JSON.stringify(initialSettings, null, 2));
		return SettingsManager.fromStorage(storage);
	}
	private static tryLoadFromStorage(
		storage: SettingsStorage,
		scope: SettingsScope,
		projectTrusted = true,
	): { settings: Settings; error: Error | null; info: DirectoryResourceProfileInfo | null } {
		const directory = scope === "directoryProfile" && storage instanceof FileSettingsStorage ? storage : undefined;
		const info = directory?.getDirectoryResourceProfileInfo() ?? null;
		try {
			const content = scope !== "project" || projectTrusted ? readSettingsScope(storage, scope) : undefined;
			return { settings: content ? migrateSettings(JSON.parse(stripBom(content))) : {}, error: null, info };
		} catch (error) {
			return { settings: {}, error: error as Error, info };
		}
	}
	getGlobalSettings(): Settings {
		return structuredClone(this.globalSettings);
	}
	getProjectSettings(): Settings {
		return structuredClone(this.projectSettings);
	}
	getDirectoryResourceProfileSettings(): Settings {
		return structuredClone(this.directoryProfileSettings);
	}
	getDirectoryResourceProfileInfo(): DirectoryResourceProfileInfo | null {
		return this.directoryProfileInfo ? { ...this.directoryProfileInfo } : null;
	}
	getProfileRegistry(): ProfileRegistry {
		return this.refreshProfileRegistry();
	}
	getActiveResourceProfileNames(options?: { ignoreProject?: boolean }): string[] {
		const ignoreProject = options?.ignoreProject === true;
		return (
			this.configuredProfileNames(ignoreProject) ??
			readExternalProfiles(this.getEffectiveExternalResourceRoots(ignoreProject ? { ignoreProject } : undefined))
				.names
		);
	}
	private configuredProfileNames(ignoreProject = false): string[] | undefined {
		if (this.runtimeResourceProfiles !== undefined) return [...this.runtimeResourceProfiles];
		if (hasExplicitEmptyActiveResourceProfileSelection(this.globalSettings)) return [];
		const settings = ignoreProject ? this.mergeEffectiveSettings(this.globalSettings, true) : this.settings;
		const names = normalizeActiveResourceProfiles(settings);
		return names.length > 0 || hasExplicitActiveResourceProfileSelection(settings) ? names : undefined;
	}
	hasExplicitActiveResourceProfileSelection(): boolean {
		// An explicit empty runtime/settings selection means "no profile", not an invalid profile
		// whose authority should collapse to deny-all. Non-empty unresolved refs remain explicit and
		// are diagnosed/strictly denied through the normal active-profile path.
		return this.getActiveResourceProfileNames().length > 0;
	}
	private resourceDisableLayers(ignoreProject = false): Settings[] {
		return ignoreProject
			? [this.globalSettings, this.directoryProfileSettings, this.runtimeOverrides]
			: [
					this.globalSettings,
					this.projectSettings,
					this.directoryProfileSettings,
					this.runtimeOverrides,
					this.settings,
				];
	}
	private legacyResourceFilter(kind: ResourceProfileKind, ignoreProject = false): ResourceProfileFilterSettings {
		return mergeResourceProfileFilters(
			this.resourceDisableLayers(ignoreProject).map((layer) => collectLegacyDisabledFilterFromSettings(layer, kind)),
		);
	}
	/** Hoist legacy filters, active profiles, and deny overlays once per evaluation pass. */
	createResourcePolicyEvaluator(kind: ResourceProfileKind, options?: ResourceProfileLookupOptions) {
		const ignoreProject = options?.ignoreProject === true;
		const layers = this.resourceDisableLayers(ignoreProject);
		const userDisabled = this.legacyResourceFilter(kind, ignoreProject).block ?? [];
		const entries = this.resolveActiveResourceProfileEntries(undefined, options);
		const overlay = this.retainedEmbeddedBlockOverlay(kind, entries, options);
		let profileOnly = mergeResourceProfileFilters(entries.map(({ profile }) => profile?.resources[kind]));
		// Strict UAC: active profiles are the complete grant; unmentioned non-theme kinds deny outright.
		if (entries.length > 0 && kind !== "themes" && !profileOnly.allow.length && !profileOnly.block.length)
			profileOnly = { allow: [], block: ["*"] };
		const profileFilter = mergeResourceProfileFilters([profileOnly, { block: overlay }]);
		const fullFilter = mergeResourceProfileFilters([{ block: userDisabled }, profileFilter]);
		const explicitBlocks = entries.flatMap(({ profile }) => profile?.resources[kind]?.block ?? []);
		const isExplicitlyDisabled = (resourcePath: string, baseDir: string | readonly string[] = "") =>
			matchesResourceProfilePattern(resourcePath, userDisabled, baseDir) ||
			layers.some((layer) => isResourceDisabledByTopLevelOverrides(layer, kind, resourcePath, baseDir)) ||
			matchesResourceProfilePattern(resourcePath, overlay, baseDir) ||
			matchesResourceProfilePattern(resourcePath, explicitBlocks, baseDir);
		return {
			profileFilter,
			fullFilter,
			isExplicitlyDisabled,
			isAllowed: (resourcePath: string, baseDir: string | readonly string[] = "") =>
				!isExplicitlyDisabled(resourcePath, baseDir) &&
				resourceProfileAllowsPath(fullFilter, resourcePath, baseDir),
		};
	}
	getResourceProfileFilter(
		kind: ResourceProfileKind,
		options?: ResourceProfileLookupOptions,
	): Required<ResourceProfileFilterSettings> {
		return this.createResourcePolicyEvaluator(kind, options).fullFilter;
	}
	/** Explicit off-switch for passive default-on resources. */
	isResourceExplicitlyDisabled(
		kind: ResourceProfileKind,
		resourcePath: string,
		baseDir: string | readonly string[] = "",
		options?: ResourceProfileLookupOptions,
	): boolean {
		return this.createResourcePolicyEvaluator(kind, options).isExplicitlyDisabled(resourcePath, baseDir);
	}
	/** Profile grants the user's own disable list overrides (user disable always wins over a profile allow). */
	getProfileGrantsOverriddenByUserDisable(kind: ResourceProfileKind): string[] {
		const disabled = this.legacyResourceFilter(kind).block ?? [];
		if (disabled.length === 0) return [];
		const conflicts = new Set<string>();
		for (const profile of this.resolveActiveResourceProfiles()) {
			const filter = profile?.resources[kind];
			for (const allowEntry of filter?.allow ?? []) {
				if (allowEntry === "*") continue;
				if (disabled.includes(allowEntry) || matchesResourceProfilePattern(allowEntry, disabled)) {
					conflicts.add(allowEntry);
				}
			}
		}
		return [...conflicts];
	}
	isResourceAllowedByProfile(
		kind: ResourceProfileKind,
		resourcePath: string,
		baseDir: string | readonly string[] = "",
		options?: ResourceProfileLookupOptions,
	): boolean {
		return this.createResourcePolicyEvaluator(kind, options).isAllowed(resourcePath, baseDir);
	}
	/** Whether the ACTIVE PROFILE alone denies this resource — the user's own legacy `disabledResources` list is ignored. A "withheld by the active resource profile" report must use this, not `isResourceAllowedByProfile`: that check merges the user's own disables in, so a plain user-disabled resource (no profile even mentioning it) would otherwise be misattributed to the profile. */
	isResourceDeniedByActiveProfile(
		kind: ResourceProfileKind,
		resourcePath: string,
		baseDir: string | readonly string[] = "",
	): boolean {
		return !resourceProfileAllowsPath(this.createResourcePolicyEvaluator(kind).profileFilter, resourcePath, baseDir);
	}
	/** Situational soul(s) of the currently active profile(s): a system-prompt identity prefix injected while the profile is active. Multiple active profiles' souls are concatenated. */
	getActiveProfileSoul(): string | undefined {
		// First-wins precedence (like profile model/thinking): the most-specific active profile's soul
		// is the identity — concatenating multiple souls would inject contradictory identities.
		for (const profile of this.resolveActiveResourceProfiles()) {
			const soul = profile?.soul?.trim();
			if (soul) return soul;
		}
		return undefined;
	}
	isProjectTrusted(): boolean {
		return this.projectTrusted;
	}
	setProjectTrusted(trusted: boolean): void {
		if (this.projectTrusted === trusted) return;
		this.projectTrusted = trusted;
		this.projectTrustedVersion += 1;
		this.modifiedProjectFields.clear();
		if (!trusted) {
			this.projectSettings = {};
			this.projectSettingsLoadError = null;
			this.projectTrustDiscoveredResourceProfileDefinitions = undefined;
			this.projectDiscoveredResourceProfileDefinitions = undefined;
			this.recomputeSettings();
			return;
		}
		const projectLoad = SettingsManager.tryLoadFromStorage(this.storage, "project", trusted);
		this.projectSettings = projectLoad.settings;
		this.projectSettingsLoadError = projectLoad.error;
		if (projectLoad.error) this.recordError("project", projectLoad.error);
		else this.reportWorkerDelegationDiagnostics("project", this.projectSettings);
		this.recomputeSettings();
	}
	async reload(): Promise<void> {
		await this.writeQueue;
		const globalLoad = SettingsManager.tryLoadFromStorage(this.storage, "global");
		if (!globalLoad.error) {
			this.globalSettings = globalLoad.settings;
			this.globalSettingsLoadError = null;
			this.reportWorkerDelegationDiagnostics("global", this.globalSettings);
		} else {
			this.globalSettingsLoadError = globalLoad.error;
			this.recordError("global", globalLoad.error);
		}
		this.modifiedFields.clear();
		this.modifiedNestedFields.clear();
		this.modifiedProjectFields.clear();
		const projectLoad = SettingsManager.tryLoadFromStorage(this.storage, "project", this.projectTrusted);
		if (!this.projectTrusted) {
			this.projectTrustDiscoveredResourceProfileDefinitions = undefined;
			this.projectDiscoveredResourceProfileDefinitions = undefined;
		}
		if (!projectLoad.error) {
			this.projectSettings = projectLoad.settings;
			this.projectSettingsLoadError = null;
			this.reportWorkerDelegationDiagnostics("project", this.projectSettings);
		} else {
			this.projectSettingsLoadError = projectLoad.error;
			this.recordError("project", projectLoad.error);
		}
		const directoryProfileLoad = SettingsManager.tryLoadFromStorage(this.storage, "directoryProfile");
		this.directoryProfileInfo = directoryProfileLoad.info;
		this.directoryProfileSettingsLoadError = directoryProfileLoad.error;
		if (!directoryProfileLoad.error) {
			this.directoryProfileSettings = directoryProfileLoad.settings;
			this.reportWorkerDelegationDiagnostics("directoryProfile", this.directoryProfileSettings);
		} else {
			this.recordError("directoryProfile", directoryProfileLoad.error);
		}
		this.orchestratorSelection = undefined;
		this.recomputeSettings();
	}
	createReloadSnapshot(): SettingsReloadSnapshot {
		return {
			globalSettings: structuredClone(this.globalSettings),
			projectSettings: structuredClone(this.projectSettings),
			directoryProfileSettings: structuredClone(this.directoryProfileSettings),
			runtimeOverrides: structuredClone(this.runtimeOverrides),
			runtimeOverridesVersion: this.runtimeOverridesVersion,
			runtimeResourceProfiles:
				this.runtimeResourceProfiles === undefined ? undefined : [...this.runtimeResourceProfiles],
			runtimeResourceProfilesVersion: this.runtimeResourceProfilesVersion,
			inlineResourceProfileDefinitions: structuredClone(this.inlineResourceProfileDefinitions),
			inlineResourceProfileDefinitionsVersion: this.inlineResourceProfileDefinitionsVersion,
			discoveredResourceProfileDefinitions: structuredClone(this.discoveredResourceProfileDefinitions),
			discoveredProfilesSynced: this.discoveredProfilesSynced,
			projectTrustDiscoveredResourceProfileDefinitions: structuredClone(
				this.projectTrustDiscoveredResourceProfileDefinitions,
			),
			projectDiscoveredResourceProfileDefinitions: structuredClone(this.projectDiscoveredResourceProfileDefinitions),
			effectiveSettings: structuredClone(this.settings),
			orchestratorSelection: this.orchestratorSelection,
			projectTrusted: this.projectTrusted,
			projectTrustedVersion: this.projectTrustedVersion,
			modifiedFields: new Set(this.modifiedFields),
			modifiedNestedFields: structuredClone(this.modifiedNestedFields),
			modifiedProjectFields: new Set(this.modifiedProjectFields),
			globalSettingsLoadError: this.globalSettingsLoadError,
			projectSettingsLoadError: this.projectSettingsLoadError,
			directoryProfileSettingsLoadError: this.directoryProfileSettingsLoadError,
			directoryProfileInfo: this.directoryProfileInfo ? { ...this.directoryProfileInfo } : null,
			errors: [...this.errors],
		};
	}
	/** Restore a failed runtime reload while preserving newer live host revocations. */
	restoreReloadSnapshot(snapshot: SettingsReloadSnapshot, options?: SettingsReloadRestoreOptions): boolean {
		const changed = (saved: number | undefined, live: number) => saved !== undefined && saved !== live;
		const keepOverrides = changed(snapshot.runtimeOverridesVersion, this.runtimeOverridesVersion);
		const keepTrust = changed(snapshot.projectTrustedVersion, this.projectTrustedVersion);
		const keepProfiles =
			options?.preserveRuntimeProfiles === true &&
			changed(snapshot.runtimeResourceProfilesVersion, this.runtimeResourceProfilesVersion);
		const keepInline =
			options?.preserveRuntimeProfiles === true &&
			changed(snapshot.inlineResourceProfileDefinitionsVersion, this.inlineResourceProfileDefinitionsVersion);
		const keepDisabled =
			!this.areProjectInstructionsEnabled() && snapshot.effectiveSettings.projectContextFiles === "on-demand";
		const restoreLayer = (saved: Settings, live: Settings) => {
			const restored = structuredClone(saved);
			if (!keepDisabled) return restored;
			if (live.projectContextFiles === "off") restored.projectContextFiles = "off";
			else if (live.projectContextFiles === undefined && restored.projectContextFiles === "on-demand")
				delete restored.projectContextFiles;
			return restored;
		};
		this.globalSettings = restoreLayer(snapshot.globalSettings, this.globalSettings);
		if (!keepTrust) {
			this.projectSettings = restoreLayer(snapshot.projectSettings, this.projectSettings);
			this.projectTrusted = snapshot.projectTrusted;
			this.modifiedProjectFields = new Set(snapshot.modifiedProjectFields);
			this.projectSettingsLoadError = snapshot.projectSettingsLoadError;
			this.projectTrustDiscoveredResourceProfileDefinitions = structuredClone(
				snapshot.projectTrustDiscoveredResourceProfileDefinitions,
			);
			this.projectDiscoveredResourceProfileDefinitions = structuredClone(
				snapshot.projectDiscoveredResourceProfileDefinitions,
			);
		}
		this.directoryProfileSettings = restoreLayer(snapshot.directoryProfileSettings, this.directoryProfileSettings);
		if (!keepOverrides) this.runtimeOverrides = structuredClone(snapshot.runtimeOverrides ?? {});
		const profiles = snapshot.runtimeResourceProfiles;
		if (!keepProfiles) this.runtimeResourceProfiles = profiles && [...new Set(profiles)];
		if (!keepInline)
			this.inlineResourceProfileDefinitions = structuredClone(snapshot.inlineResourceProfileDefinitions);
		this.discoveredResourceProfileDefinitions = structuredClone(snapshot.discoveredResourceProfileDefinitions);
		if (!keepTrust) this.discoveredProfilesSynced = snapshot.discoveredProfilesSynced ?? false;
		this.orchestratorSelection = snapshot.orchestratorSelection;
		this.modifiedFields = new Set(snapshot.modifiedFields);
		this.modifiedNestedFields = structuredClone(snapshot.modifiedNestedFields);
		this.globalSettingsLoadError = snapshot.globalSettingsLoadError;
		this.directoryProfileSettingsLoadError = snapshot.directoryProfileSettingsLoadError;
		this.directoryProfileInfo = snapshot.directoryProfileInfo ? { ...snapshot.directoryProfileInfo } : null;
		this.errors = [...snapshot.errors];
		this.recomputeSettings();
		return keepOverrides || keepTrust || keepDisabled || keepProfiles || keepInline;
	}
	applyOverrides(overrides: Partial<Settings>): void {
		const normalizedOverrides = { ...overrides };
		if (Object.hasOwn(overrides, "workerDelegation")) {
			const workerDelegation = normalizeWorkerDelegationLayer(overrides.workerDelegation);
			if (workerDelegation) normalizedOverrides.workerDelegation = workerDelegation;
			else delete normalizedOverrides.workerDelegation;
		}
		this.runtimeOverrides = deepMergeSettings(this.runtimeOverrides, normalizedOverrides);
		this.runtimeOverridesVersion += 1;
		this.recomputeSettings();
	}
	setRuntimeResourceProfiles(profileNames: string[]): void {
		this.runtimeResourceProfiles = normalizeResourceProfileNames(profileNames);
		this.runtimeResourceProfilesVersion += 1;
		this.recomputeSettings();
	}
	/** Add one-shot profile definitions from CLI/SDK/ephemeral agent launch input. Never writes to disk. */
	addInlineResourceProfileDefinitions(
		profiles: Record<string, ResourceProfileSettings | ProfileDefinitionInput>,
	): void {
		this.inlineResourceProfileDefinitions = this.mergeInlineDefinitions(
			this.inlineResourceProfileDefinitions,
			profiles,
		);
		this.inlineResourceProfileDefinitionsVersion += 1;
		this.profilePolicyVersion += 1;
		this.refreshProfileRegistry();
	}
	/** Replace profile definitions discovered inside loaded resource files. Never writes to disk. */
	replaceDiscoveredResourceProfileDefinitions(
		profiles: Record<string, ResourceProfileSettings>,
		projectProfiles?: Record<string, ResourceProfileSettings>,
		projectTrustProfiles?: Record<string, ResourceProfileSettings>,
	): void {
		this.discoveredProfilesSynced = true;
		this.discoveredResourceProfileDefinitions = { ...profiles };
		this.projectTrustDiscoveredResourceProfileDefinitions =
			this.projectTrusted && projectTrustProfiles !== undefined ? { ...projectTrustProfiles } : undefined;
		this.projectDiscoveredResourceProfileDefinitions =
			this.projectTrusted && this.areProjectInstructionsEnabled() && projectProfiles !== undefined
				? { ...projectProfiles }
				: undefined;
		this.profilePolicyVersion += 1;
		this.refreshProfileRegistry();
	}
	/** Add profile definitions discovered after resource resolution, e.g. context agent files. Never writes to disk. */
	addDiscoveredResourceProfileDefinitions(
		profiles: Record<string, ResourceProfileSettings>,
		projectProfiles: Record<string, ResourceProfileSettings> = {},
	): void {
		this.discoveredResourceProfileDefinitions = mergeResourceProfileMap(
			this.discoveredResourceProfileDefinitions,
			profiles,
		);
		if (this.projectTrusted && this.projectTrustDiscoveredResourceProfileDefinitions !== undefined) {
			this.projectTrustDiscoveredResourceProfileDefinitions = mergeResourceProfileMap(
				this.projectTrustDiscoveredResourceProfileDefinitions,
				profiles,
			);
		}
		if (
			this.projectTrusted &&
			this.areProjectInstructionsEnabled() &&
			(this.projectDiscoveredResourceProfileDefinitions !== undefined || Object.keys(projectProfiles).length > 0)
		) {
			const base =
				this.projectDiscoveredResourceProfileDefinitions ??
				this.projectTrustDiscoveredResourceProfileDefinitions ??
				{};
			this.projectDiscoveredResourceProfileDefinitions = mergeResourceProfileMap(
				mergeResourceProfileMap(base, profiles),
				projectProfiles,
			);
		}
		this.profilePolicyVersion += 1;
		this.refreshProfileRegistry();
	}
	private rewriteProfileSelections(scope: "session" | "reusable-file", oldName: string, newName?: string): void {
		if (this.runtimeResourceProfiles?.includes(oldName)) {
			this.runtimeResourceProfiles = rewriteProfileNames(this.runtimeResourceProfiles, oldName, newName);
			this.runtimeResourceProfilesVersion += 1;
		}
		if (scope === "session") {
			this.profilePolicyVersion += 1;
			if (this.runtimeResourceProfiles) this.recomputeSettings();
			else this.refreshProfileRegistry();
			return;
		}
		if (rewriteActiveProfileReference(this.globalSettings, oldName, newName)) {
			this.markModified("activeResourceProfile");
			this.markModified("activeResourceProfiles");
			this.save();
		}
		const projectSettings = structuredClone(this.projectSettings);
		if (rewriteActiveProfileReference(projectSettings, oldName, newName)) {
			this.modifiedProjectFields.add("activeResourceProfile");
			this.modifiedProjectFields.add("activeResourceProfiles");
			this.save(projectSettings);
		}
		if (rewriteActiveProfileReference(this.directoryProfileSettings, oldName, newName)) {
			this.updateScopedSection("directoryProfile", "activeResourceProfile", () => {});
		}
		this.recomputeSettings();
	}
	getProfileFilePath(profileName: string): string {
		const normalized = normalizeProfileName(profileName);
		const profilesDir = this.storage.getProfilesDir?.();
		if (!profilesDir) throw new Error("Profiles directory is not configured");
		return join(resolve(profilesDir), `${normalized}.json`);
	}
	setProfileDefinition(profileName: string, definition: ProfileDefinitionInput, scope: ProfilePersistenceScope): void {
		const name = normalizeProfileName(profileName);
		const resources = sanitizeProfileResources(definition.resources);
		if (scope === "session") {
			const next = { ...this.inlineResourceProfileDefinitions };
			const payload = mergeProfileDefinition(name, definition, resources, next[name]);
			if (encodeStoredProfileDefinition(payload)) {
				next[name] = payload;
			} else {
				delete next[name];
			}
			this.inlineResourceProfileDefinitions = next;
			this.inlineResourceProfileDefinitionsVersion += 1;
			this.profilePolicyVersion += 1;
			this.refreshProfileRegistry();
			return;
		}
		if (scope !== "reusable-file") {
			this.updateScopedSection(scope, "resourceProfiles", (settings) =>
				updateStoredProfileDefinition(settings, name, definition, resources),
			);
			return;
		}
		const path = this.getProfileFilePath(name);
		const existing = existsSync(path)
			? parseProfileFileDefinition(readFileSync(path, "utf-8"), name)
			: { name, resources: {} };
		const payload = mergeProfileDefinition(name, definition, resources, existing);
		this.mutateProfileFiles(() => {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, JSON.stringify(payload, null, 2), "utf-8");
		});
	}
	deleteProfile(profileName: string, scope: ProfilePersistenceScope): void {
		const name = normalizeProfileName(profileName);
		if (scope === "session") {
			const next = { ...this.inlineResourceProfileDefinitions };
			delete next[name];
			this.inlineResourceProfileDefinitions = next;
			this.inlineResourceProfileDefinitionsVersion += 1;
			this.rewriteProfileSelections(scope, name);
			return;
		}
		if (scope !== "reusable-file") {
			this.updateScopedSection(scope, "resourceProfiles", (settings) =>
				deleteStoredProfileDefinition(settings, name),
			);
			return;
		}
		const profilePath = this.getProfileFilePath(name);
		if (!existsSync(profilePath)) throw new Error(`Profile not found: ${name}`);
		this.mutateProfileFiles(() => rmSync(profilePath, { force: true }));
		this.rewriteProfileSelections(scope, name);
	}
	renameProfile(profileName: string, newProfileName: string, scope: ProfilePersistenceScope): void {
		const oldName = normalizeProfileName(profileName);
		const newName = normalizeProfileName(newProfileName);
		if (oldName === newName) return;
		if (scope === "session") {
			const profile = this.inlineResourceProfileDefinitions[oldName];
			if (!profile) throw new Error(`Profile not found: ${oldName}`);
			delete this.inlineResourceProfileDefinitions[oldName];
			this.inlineResourceProfileDefinitions[newName] = profile;
			this.inlineResourceProfileDefinitionsVersion += 1;
			this.rewriteProfileSelections(scope, oldName, newName);
			return;
		}
		if (scope !== "reusable-file") {
			this.updateScopedSection(scope, "resourceProfiles", (settings) =>
				renameStoredProfileDefinition(settings, oldName, newName),
			);
			return;
		}
		const oldPath = this.getProfileFilePath(oldName);
		const newPath = this.getProfileFilePath(newName);
		if (!existsSync(oldPath)) throw new Error(`Profile not found: ${oldName}`);
		if (existsSync(newPath)) throw new Error(`Profile already exists: ${newName}`);
		const parsed = parseProfileFileDefinition(readFileSync(oldPath, "utf-8"), oldName);
		parsed.name = newName;
		this.mutateProfileFiles(() => {
			writeFileSync(newPath, JSON.stringify(parsed, null, 2), "utf-8");
			rmSync(oldPath, { force: true });
		});
		this.rewriteProfileSelections(scope, oldName, newName);
	}
	setActiveProfile(profileName: string | undefined, scope: Exclude<ProfilePersistenceScope, "reusable-file">): void {
		const name = profileName ? normalizeProfileSelection(profileName) : undefined;
		if (scope === "session") {
			this.setRuntimeResourceProfiles(name ? [name] : []);
			return;
		}
		this.updateScopedSection(scope, "activeResourceProfile", (settings) =>
			setActiveProfileInSettings(settings, name),
		);
	}
	/** Atomically replace the global profile/authority fields used by config restore and rollback. */
	replaceGlobalResourceProfileConfiguration(configuration: GlobalResourceProfileConfiguration): void {
		const next = structuredClone(this.globalSettings);
		const replace = <K extends keyof GlobalResourceProfileConfiguration>(key: K): void => {
			const value = configuration[key];
			if (value === undefined) {
				delete next[key];
			} else {
				next[key] = structuredClone(value) as Settings[K];
			}
			this.markModified(key);
		};
		replace("resourceProfiles");
		replace("activeResourceProfile");
		replace("activeResourceProfiles");
		replace("externalResourceRoots");
		replace("trustedResourceRoots");
		this.globalSettings = next;
		this.save();
	}
	/** Restore one profile definition's persistent owner after a post-doctor commit failure. */
	restoreProfileDefinitionFromReloadSnapshot(
		profileName: string,
		scope: Exclude<ProfilePersistenceScope, "reusable-file">,
		snapshot: SettingsReloadSnapshot,
	): void {
		const name = normalizeProfileName(profileName);
		if (scope === "session") {
			const previous = snapshot.inlineResourceProfileDefinitions[name];
			if (previous) this.inlineResourceProfileDefinitions[name] = structuredClone(previous);
			else delete this.inlineResourceProfileDefinitions[name];
			this.inlineResourceProfileDefinitionsVersion += 1;
			this.profilePolicyVersion += 1;
			this.refreshProfileRegistry();
			return;
		}
		const restoreDefinition = (settings: Settings, previous: Settings): void => {
			const definitions = structuredClone(settings.resourceProfiles ?? {});
			const oldDefinition = previous.resourceProfiles?.[name];
			if (oldDefinition) definitions[name] = structuredClone(oldDefinition);
			else delete definitions[name];
			if (Object.keys(definitions).length > 0) settings.resourceProfiles = definitions;
			else delete settings.resourceProfiles;
		};
		const previous =
			scope === "global"
				? snapshot.globalSettings
				: scope === "project"
					? snapshot.projectSettings
					: snapshot.directoryProfileSettings;
		this.updateScopedSection(scope, "resourceProfiles", (settings) => restoreDefinition(settings, previous));
	}
	private markModified(field: keyof Settings, nestedKey?: string): void {
		this.modifiedFields.add(field);
		if (nestedKey) {
			if (!this.modifiedNestedFields.has(field)) this.modifiedNestedFields.set(field, new Set());
			this.modifiedNestedFields.get(field)!.add(nestedKey);
		}
	}
	private assertProjectTrustedForWrite(): void {
		if (!this.projectTrusted) throw new Error("Project is not trusted; refusing to write project settings");
	}
	private recordError(scope: SettingsErrorScope, error: unknown): void {
		const normalizedError = error instanceof Error ? error : new Error(String(error));
		this.errors.push({ scope, error: normalizedError });
	}
	private clearModifiedScope(scope: SettingsScope): void {
		if (scope === "global") {
			this.modifiedFields.clear();
			this.modifiedNestedFields.clear();
			return;
		}
		if (scope === "project") this.modifiedProjectFields.clear();
	}
	/** Reusable profile files (`profiles/<name>.json`) are the one settings artifact written outside the queued scopes: callers read them straight back, so the write stays synchronous and touches no scope's pending-field bookkeeping. They get the same worker suppression as `enqueueWrite`. */
	private mutateProfileFiles(task: () => void): void {
		if (isWorkerSession()) return;
		task();
		this.profilePolicyVersion += 1;
	}
	private enqueueWrite(scope: SettingsScope, task: () => void): void {
		// Zero-footprint (worker session): this is the universal disk-write choke for every settings
		// scope, including separately queued directory profile writes.
		// A worker session never writes settings.json (or any scoped variant) to disk. In-memory
		// settings are already updated by the caller before reaching here, so reads are unaffected.
		if (isWorkerSession()) return;
		this.writeQueue = this.writeQueue
			.then(() => {
				if (scope === "project") this.assertProjectTrustedForWrite();
				task();
				this.clearModifiedScope(scope);
			})
			.catch((error) => {
				this.recordError(scope, error);
			});
	}
	private persistScopedSettings(
		scope: SettingsScope,
		snapshotSettings: Settings,
		modifiedFields: Set<keyof Settings>,
		modifiedNestedFields?: Map<keyof Settings, Set<string>>,
	): void {
		this.storage.withLock(scope, (current) => {
			const currentFileSettings = current
				? migrateSettings(JSON.parse(stripBom(current)) as Record<string, unknown>)
				: {};
			const mergedSettings: Settings = { ...currentFileSettings };
			for (const field of modifiedFields) {
				const value = snapshotSettings[field];
				const nestedModified = modifiedNestedFields?.get(field);
				if (nestedModified && typeof value === "object" && value !== null) {
					const baseNested = (currentFileSettings[field] as Record<string, unknown>) ?? {};
					const inMemoryNested = value as Record<string, unknown>;
					const mergedNested = { ...baseNested };
					for (const nestedKey of nestedModified) {
						mergedNested[nestedKey] = inMemoryNested[nestedKey];
					}
					(mergedSettings as Record<string, unknown>)[field] = mergedNested;
				} else {
					(mergedSettings as Record<string, unknown>)[field] = value;
				}
			}
			return JSON.stringify(mergedSettings, null, 2);
		});
	}
	private save(project?: Settings): void {
		if (project) {
			this.assertProjectTrustedForWrite();
			this.projectSettings = structuredClone(project);
		}
		this.recomputeSettings();
		if (project ? this.projectSettingsLoadError : this.globalSettingsLoadError) return;
		const scope = project ? "project" : "global";
		const snapshot = structuredClone(this.scopeRecord(scope));
		const fields = new Set(project ? this.modifiedProjectFields : this.modifiedFields);
		const nested = project ? undefined : structuredClone(this.modifiedNestedFields);
		this.enqueueWrite(scope, () => this.persistScopedSettings(scope, snapshot, fields, nested));
	}
	/** Validate and publish against the locked, current settings generation. */
	async activateLocalModelPool(
		refs: readonly string[],
		signal?: AbortSignal,
		validate?: (current: SettingsManager, candidate: Settings, projected: Settings) => void,
	): Promise<void> {
		await this.flush();
		signal?.throwIfAborted();
		if (!this.storage.updateGlobalSnapshot) throw new Error("Settings storage cannot atomically validate activation");
		let committed: Settings | undefined;
		let validated: SettingsManager | undefined;
		this.storage.updateGlobalSnapshot((snapshot) => {
			const parent = this.storage;
			const snapshotStorage: SettingsStorage = {
				withLock: (scope, fn) => {
					fn(
						scope === "global"
							? snapshot.global
							: scope === "project"
								? snapshot.project
								: snapshot.directoryProfile,
					);
				},
				getProfilesDir: () => parent.getProfilesDir?.() ?? "",
				getProfileResolutionBaseDir: () => parent.getProfileResolutionBaseDir?.() ?? process.cwd(),
			};
			const current = SettingsManager.fromStorage(snapshotStorage, { projectTrusted: this.projectTrusted });
			if (
				current.globalSettingsLoadError ||
				current.projectSettingsLoadError ||
				current.directoryProfileSettingsLoadError
			)
				throw new Error("Settings could not be loaded; activation refused");
			committed = current.prepareLocalModelPool(refs, signal);
			validate?.(current, committed, current.mergeEffectiveSettings(committed));
			signal?.throwIfAborted();
			validated = current;
			return JSON.stringify(committed, null, 2);
		});
		if (!committed || !validated) throw new Error("Settings activation was not committed");
		this.globalSettings = committed;
		this.projectSettings = validated.projectSettings;
		this.directoryProfileSettings = validated.directoryProfileSettings;
		this.recomputeSettings();
	}
	private prepareLocalModelPool(refs: readonly string[], signal?: AbortSignal): Settings {
		if (refs.length === 0 || refs.some((ref) => !ref.startsWith("ollama/") || ref.length <= "ollama/".length)) {
			throw new Error("A nonempty Ollama model pool is required");
		}
		if (isWorkerSession()) throw new Error("Workers cannot activate a model pool");
		if (this.globalSettingsLoadError) throw new Error("Global settings could not be loaded; activation refused");
		const primary = refs[0]!;
		const next = structuredClone(this.globalSettings);
		next.modelFavorites = this.getModelFavorites(refs);
		next.enabledModels = [...refs];
		next.defaultProvider = "ollama";
		next.defaultModel = primary.slice("ollama/".length);
		next.defaultThinkingLevel = "off";
		next.systemOne = { ...next.systemOne, enabled: true };
		next.compaction = { ...next.compaction, model: primary };
		next.contextPolicy = {
			...next.contextPolicy,
			memory: {
				...next.contextPolicy?.memory,
				history: {
					...next.contextPolicy?.memory?.history,
					summaryModel: primary,
					allowExternalSummaryEgress: false,
				},
			},
		};
		next.workerDelegation = { ...next.workerDelegation, account: "same" };
		next.localRuntimes = { ...next.localRuntimes, ollama: { ...next.localRuntimes?.ollama, enabled: true } };
		next.modelRouter = {
			...next.modelRouter,
			enabled: true,
			selectionMode: "auto",
			fitnessGate: true,
			cheapModel: undefined,
			mediumModel: undefined,
			expensiveModel: undefined,
			executorModel: primary,
			learningModel: primary,
			cheapThinking: "off",
			mediumThinking: "off",
			expensiveThinking: "off",
			executorThinking: "off",
		};
		// Build the effective candidate without publishing a transient settings change.
		const projected = this.mergeEffectiveSettings(next);
		assertLocalModelPool(projected, this.effectiveModelRouter(projected), refs, next.defaultModel);
		signal?.throwIfAborted();
		return next;
	}
	async flush(): Promise<void> {
		await this.writeQueue;
	}
	drainErrors(): SettingsError[] {
		const drained = [...this.errors];
		this.errors = [];
		return drained;
	}
	getLastChangelogVersion(): string | undefined {
		return this.settings.lastChangelogVersion;
	}
	setLastChangelogVersion(version: string): void {
		this.setPlain("lastChangelogVersion", version);
	}
	getSessionDir(): string | undefined {
		const sessionDir = this.settings.sessionDir;
		return sessionDir ? normalizePath(sessionDir) : sessionDir;
	}
	getDefaultProvider(): string | undefined {
		return this.settings.defaultProvider;
	}
	getDefaultModel(): string | undefined {
		return this.settings.defaultModel;
	}
	setDefaultProvider(provider: string): void {
		this.setPlain("defaultProvider", provider);
	}
	setDefaultModel(modelId: string): void {
		this.setPlain("defaultModel", modelId);
	}
	setDefaultModelAndProvider(provider: string, modelId: string): void {
		this.globalSettings.defaultProvider = provider;
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultProvider");
		this.markModified("defaultModel");
		this.save();
	}
	getSteeringMode(): "all" | "one-at-a-time" {
		// Every queued steering message reaches the next model turn together; the census saw the
		// second of two steers wait a whole turn with nothing on screen saying so.
		return this.settings.steeringMode || "all";
	}
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.setPlain("steeringMode", mode);
	}
	getFollowUpMode(): "all" | "one-at-a-time" {
		return this.settings.followUpMode || "one-at-a-time";
	}
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.setPlain("followUpMode", mode);
	}
	getTheme(): string | undefined {
		return this.settings.theme;
	}
	setTheme(theme: string): void {
		this.setPlain("theme", theme);
	}
	/** The configured resource catalog directory, if any (round resource management). */
	getCatalogDir(): string | undefined {
		return this.settings.catalogDir;
	}
	setCatalogDir(dir: string | undefined): void {
		if (dir) {
			this.globalSettings.catalogDir = dir;
		} else {
			delete this.globalSettings.catalogDir;
		}
		this.markModified("catalogDir");
		this.save();
	}
	getDefaultThinkingLevel(): ThinkingLevel | undefined {
		return this.settings.defaultThinkingLevel;
	}
	setDefaultThinkingLevel(level: ThinkingLevel): void {
		this.setPlain("defaultThinkingLevel", level);
	}
	getFastModePreference(provider: string): FastModePreference | undefined {
		const preference = this.settings.fastMode?.[provider];
		return typeof preference === "boolean" || preference === "ultrafast" ? preference : undefined;
	}
	setFastModePreference(provider: string, preference: FastModePreference): void {
		if (!provider || provider === "__proto__" || provider === "constructor" || provider === "prototype") {
			throw new TypeError(`Invalid fast-mode provider '${provider}'.`);
		}
		if (typeof preference !== "boolean" && preference !== "ultrafast") {
			throw new TypeError("Invalid fast-mode preference; expected a boolean or 'ultrafast'.");
		}
		this.globalSettings.fastMode = { ...(this.globalSettings.fastMode ?? {}), [provider]: preference };
		this.markModified("fastMode", provider);
		this.save();
	}
	getFastModeEnabled(provider: string): boolean | undefined {
		const preference = this.getFastModePreference(provider);
		return preference === "ultrafast" ? true : preference;
	}
	setFastModeEnabled(provider: string, enabled: boolean): void {
		this.setFastModePreference(provider, enabled);
	}
	getTransport(): TransportSetting {
		return this.settings.transport ?? "auto";
	}
	setTransport(transport: TransportSetting): void {
		this.setPlain("transport", transport);
	}
	getCompactionEnabled(): boolean {
		return this.settings.compaction?.enabled ?? DEFAULT_COMPACTION_SETTINGS.enabled;
	}
	setCompactionEnabled(enabled: boolean): void {
		this.globalSettings.compaction ??= {};
		this.globalSettings.compaction.enabled = enabled;
		this.markModified("compaction", "enabled");
		this.save();
	}
	getCompactionReserveTokens(): number {
		return this.settings.compaction?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens;
	}
	getCompactionKeepRecentTokens(): number {
		return this.settings.compaction?.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
	}
	getCompactionTriggerPercent(): number {
		const triggerPercent = this.settings.compaction?.triggerPercent ?? DEFAULT_COMPACTION_SETTINGS.triggerPercent;
		if (triggerPercent === undefined) throw new Error("default compaction triggerPercent is not configured");
		return triggerPercent;
	}
	hasExplicitCompactionTriggerPercent(): boolean {
		return this.settings.compaction?.triggerPercent !== undefined;
	}
	/** Skill curator (#32). Auto-archive of stale reflection-promoted skills is ON by default (restorable, announced, promoted-only). Set `autoArchive: false` to make it propose-only (`/curate`). */
	getCuratorSettings(): { autoArchive: boolean; staleDays: number } {
		return resolveCuratorSettings(this.settings);
	}
	/** Optional per-turn cost guard (#34). Explicit `enabled: true` is mandatory; this keeps positive thresholds written by older releases dormant instead of silently restoring a spend guard. */
	getCostGuardSettings(): CostGuardSettings {
		return normalizeCostGuardSettings(this.settings.costGuard ?? {});
	}
	setCostGuardSettings(settings: CostGuardSettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "costGuard", () => normalizeCostGuardSettings(settings));
	}
	private readonly reasoningLevelRejected = new Map<string, unknown>();
	/** One request-local reasoning setting (see {@link ReasoningSettings}). An unrecognized value is reported once by name through the settings diagnostics and then reads as unset, so a typo neither reaches the provider nor passes silently. */
	private readReasoningLevelSetting(
		key: "hostTurnThinking" | "bookkeepingThinking",
		fallbackDescription: string,
	): ThinkingLevel | "inherit" | undefined {
		const configured = this.settings.reasoning?.[key];
		if (configured === undefined || configured === "inherit") return configured;
		if (isThinkingLevel(configured)) return configured;
		if (this.reasoningLevelRejected.get(key) !== configured) {
			this.reasoningLevelRejected.set(key, configured);
			this.recordError(
				"global",
				new Error(
					`reasoning.${key}: unknown value ${JSON.stringify(configured)}; expected a thinking level or "inherit". Using the default (${fallbackDescription}).`,
				),
			);
		}
		return undefined;
	}
	/** Host-turn reasoning policy (see {@link ReasoningSettings.hostTurnThinking}). */
	getHostTurnThinkingLevel(): ThinkingLevel | "inherit" | undefined {
		return this.readReasoningLevelSetting("hostTurnThinking", "one level below the session level");
	}
	/** Bookkeeping-continuation reasoning policy (see {@link ReasoningSettings.bookkeepingThinking}). */
	getBookkeepingThinkingLevel(): ThinkingLevel | "inherit" | undefined {
		return this.readReasoningLevelSetting("bookkeepingThinking", "low, clamped to the session level");
	}
	/** Both request-local reasoning policies, read live for the next request. */
	getCheapTurnSettings(): {
		hostTurn: ThinkingLevel | "inherit" | undefined;
		bookkeeping: ThinkingLevel | "inherit" | undefined;
	} {
		return { hostTurn: this.getHostTurnThinkingLevel(), bookkeeping: this.getBookkeepingThinkingLevel() };
	}
	getFailoverSettings(): Required<FailoverSettings> {
		return { subscriptionHop: this.settings.failover?.subscriptionHop ?? true };
	}
	private effectiveModelRouter(settings: Settings) {
		const merged: ModelRouterSettings = {};
		for (const profile of this.resolveActiveResourceProfiles().reverse()) {
			if (profile?.modelRouter) Object.assign(merged, profile.modelRouter);
		}
		return resolveModelRouterSettings(
			settings.modelRouter,
			this.modelRouterDefaultEnabled,
			merged,
			this.getCompiledOrchestratorProfile()?.modelRouterOverlay,
		);
	}
	/** What an unset `modelRouter.enabled` means for this session: routing is on when the session has System One to judge it, off otherwise. The session sets it once it knows; an explicit setting wins. */
	setModelRouterDefaultEnabled(enabled: boolean): void {
		this.modelRouterDefaultEnabled = enabled;
	}
	getModelRouterSettings(scope?: SettingsScope) {
		return scope
			? resolveModelRouterSettings(this.scopeRecord(scope).modelRouter, this.modelRouterDefaultEnabled)
			: this.effectiveModelRouter(this.settings);
	}
	setModelRouterSettings(settings: ModelRouterSettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "modelRouter", () => resolveModelRouterSettings(settings, false));
	}
	isLocalRuntimeEnabled(runtime: "ollama" | "llamacpp" | "transformers"): boolean {
		const cfg = this.settings.localRuntimes?.[runtime];
		return cfg?.enabled ?? true;
	}
	setLocalRuntimeEnabled(
		runtime: "ollama" | "llamacpp" | "transformers",
		enabled: boolean,
		scope: SettingsScope = "global",
	): void {
		const current = this.settings.localRuntimes ?? {};
		const updated: LocalRuntimesSettings = {
			...current,
			[runtime]: { ...current[runtime], enabled },
		};
		this.updateGlobalOrProjectSection(scope, "localRuntimes", () => updated);
	}
	/** Configured auxiliary summarizer model id, or "auto" (default) to pick the cheapest authed model. */
	getCompactionModel(): string {
		return this.settings.compaction?.model ?? "auto";
	}
	getSelfCompactionSettings(): SelfCompactionSettings {
		const raw = this.settings.compaction?.selfMonitor ?? {};
		const key = JSON.stringify(raw);
		if (this.resolvedSelfCompaction?.key !== key) {
			this.resolvedSelfCompaction = { key, value: resolveSelfCompactionSettings(raw) };
		}
		return this.resolvedSelfCompaction.value;
	}
	getCompactionSettings(): ResolvedCompactionSettings {
		return {
			enabled: this.getCompactionEnabled(),
			reserveTokens: this.getCompactionReserveTokens(),
			keepRecentTokens: this.getCompactionKeepRecentTokens(),
			triggerPercent: this.getCompactionTriggerPercent(),
		};
	}
	getLoggingSettings(): { level?: LogLevel; categories?: string[]; maxFileMb?: number; retainDays?: number } {
		return resolveLoggingSettings(this.settings);
	}
	getOrchestratorSettings(): { delegationGate: boolean } {
		return { delegationGate: this.settings.orchestrator?.delegationGate ?? false };
	}
	getScoutSettings(): { enabled: boolean; model: string } {
		return {
			enabled: this.settings.scout?.enabled ?? false,
			model: this.settings.scout?.model ?? "auto",
		};
	}
	setScoutSettings(settings: ScoutSettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "scout", () => ({ ...settings }));
	}
	getSystemOneSettings(): ResolvedSystemOneSettings {
		return resolveSystemOneSettings(this.settings);
	}
	/** Switches System One's provider; every evaluation resolves it anew, so the next one uses it. */
	setSystemOneProvider(provider: SystemOneProviderChoice): void {
		this.globalSettings.systemOne = { ...this.globalSettings.systemOne, provider };
		this.markModified("systemOne");
		this.save();
	}
	setSystemOneSettings(settings: SystemOneSettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "systemOne", () => ({ ...settings }));
	}
	getOrchestratorProfile(): string | undefined {
		const id = this.settings.orchestratorProfile;
		return typeof id === "string" ? id.trim() || undefined : undefined;
	}
	getOrchestratorProfiles() {
		const profiles = this.storage.getProfilesDir?.();
		return loadOrchestratorProfiles({
			agentDir: profiles ? dirname(profiles) : undefined,
			cwd: this.storage.getProfileResolutionBaseDir?.(),
			projectTrusted: this.projectTrusted,
		});
	}
	getCompiledOrchestratorProfile() {
		this.orchestratorSelection = resolveOrchestratorSelection(
			this.getOrchestratorProfile(),
			this.projectTrusted,
			this.orchestratorSelection,
			this,
		);
		return this.orchestratorSelection?.compiled;
	}
	setOrchestratorProfile(profileId: string | undefined, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "orchestratorProfile", () => {
			this.orchestratorSelection = undefined;
			return profileId;
		});
	}
	getCoworkSettings(): CoworkSettings | undefined {
		return this.settings.cowork;
	}
	setCoworkSettings(settings: CoworkSettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "cowork", () => ({ ...settings }));
	}
	getSystemOneFlags(): { enableRetentionEvalV2?: boolean; enablePriorJudges?: boolean } | undefined {
		return this.settings.systemOneFlags;
	}
	getContextGcSettings() {
		return getContextGcSettings(this.settings.contextGc);
	}
	getContextPromptEnforcementSettings() {
		return resolveContextPromptEnforcementSettings(this.settings, this.getContextGcSettings());
	}
	getContextCurationSettings() {
		return resolveContextCurationSettings(this.settings);
	}
	setContextCurationSettings(settings: ContextCurationSettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "contextPolicy", (policy) => ({ ...policy, curation: { ...settings } }));
	}
	setContextPromptEnforcementSettings(
		settings: ContextPromptEnforcementSettings,
		scope: SettingsScope = "global",
	): void {
		this.updateGlobalOrProjectSection(scope, "contextPolicy", (policy) => ({
			...policy,
			enforcement: { ...settings },
		}));
	}
	getMemoryRetrievalSettings() {
		return resolveMemoryRetrievalSettings(this.settings);
	}
	setMemoryRetrievalSettings(settings: MemoryRetrievalSettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "contextPolicy", (policy) => ({
			...policy,
			memory: { ...normalizeMemoryRetrievalSettings(settings), history: policy?.memory?.history },
		}));
	}
	getMemoryHistorySettings() {
		return resolveMemoryHistorySettings(this.settings);
	}
	setMemoryHistorySettings(settings: MemoryHistorySettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "contextPolicy", (policy) => ({
			...policy,
			memory: { ...policy?.memory, history: normalizeMemoryHistorySettings(settings) },
		}));
	}
	getBranchSummarySettings(): { reserveTokens: number; skipPrompt: boolean } {
		return {
			reserveTokens: this.settings.branchSummary?.reserveTokens ?? 16384,
			skipPrompt: this.settings.branchSummary?.skipPrompt ?? false,
		};
	}
	getBranchSummarySkipPrompt(): boolean {
		return this.settings.branchSummary?.skipPrompt ?? false;
	}
	getRetryEnabled(): boolean {
		return this.settings.retry?.enabled ?? true;
	}
	setRetryEnabled(enabled: boolean): void {
		this.globalSettings.retry ??= {};
		this.globalSettings.retry.enabled = enabled;
		this.markModified("retry", "enabled");
		this.save();
	}
	getRetrySettings(): { enabled: boolean; maxRetries: number; baseDelayMs: number } {
		return {
			enabled: this.getRetryEnabled(),
			maxRetries: this.settings.retry?.maxRetries ?? 3,
			baseDelayMs: this.settings.retry?.baseDelayMs ?? 2000,
		};
	}
	/** Stream-stall watchdog bounds (pi-agent-core reliability/watchdogs.ts) for one model class. Returns only the fields the user set, validated; unset fields fall back to that class's defaults at the wiring site (agent-session's stall resolver), which are DEFAULT_STREAM_IDLE for `local` and DEFAULT_CLOUD_STREAM_IDLE for `cloud`. Resolved per request, so edits apply live. The legacy top-level bounds are the `local` budget; a `local` entry overrides them field by field. See {@link StreamStallBudgetSettings}. */
	getStreamStallSettings(modelClass: StreamStallModelClass): StreamStallSettings {
		this.reportLegacyStreamStallScopeDiagnostic();
		return resolveStreamStallSettings(this.settings, modelClass);
	}
	getHttpIdleTimeoutMs(): number {
		return parseTimeoutSetting(this.settings.httpIdleTimeoutMs, "httpIdleTimeoutMs") ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
	}
	setHttpIdleTimeoutMs(timeoutMs: number): void {
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			throw new Error(`Invalid httpIdleTimeoutMs setting: ${String(timeoutMs)}`);
		}
		this.setPlain("httpIdleTimeoutMs", Math.floor(timeoutMs));
	}
	getProviderRetrySettings(): { timeoutMs?: number; maxRetries?: number; maxRetryDelayMs: number } {
		return resolveProviderRetrySettings(this.settings);
	}
	/** Per-response output cap, in tokens. A model's registry limit is a theoretical maximum (grok-4.6 advertises 500,000), and a request that carries no cap lets a degenerate generation run to it: measured live, one continuation turn streamed for over twenty minutes at the model's output price with nothing persisted. Real responses, a long file write included, stay far below this default; a goal's remaining budget still narrows it further, and a model with a smaller limit keeps that limit. */
	getMaxOutputTokens(): number {
		return sanitizeIntegerSetting(this.settings.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 1, 2_000_000);
	}
	getWebSocketConnectTimeoutMs(): number | undefined {
		return parseTimeoutSetting(this.settings.websocketConnectTimeoutMs, "websocketConnectTimeoutMs");
	}
	getHideThinkingBlock(): boolean {
		return this.settings.hideThinkingBlock ?? true;
	}
	setHideThinkingBlock(hide: boolean): void {
		this.setPlain("hideThinkingBlock", hide);
	}
	getShellPath(): string | undefined {
		return this.settings.shellPath;
	}
	setShellPath(path: string | undefined): void {
		this.setPlain("shellPath", path);
	}
	getExposeSessionEnvironment(): boolean {
		return this.settings.exposeSessionEnvironment ?? true;
	}
	setExposeSessionEnvironment(enabled: boolean | undefined): void {
		this.setPlain("exposeSessionEnvironment", enabled);
	}
	getQuietStartup(): boolean {
		return this.settings.quietStartup ?? true;
	}
	getProjectContextFiles(): "on-demand" | "off" {
		return this.settings.projectContextFiles === "on-demand" ? "on-demand" : "off";
	}
	areProjectInstructionsEnabled(): boolean {
		return this.getProjectContextFiles() === "on-demand";
	}
	getProjectContextFilesScope(): SettingsScope | undefined {
		if (this.directoryProfileSettings.projectContextFiles !== undefined) return "directoryProfile";
		if (this.projectSettings.projectContextFiles !== undefined) return "project";
		if (this.globalSettings.projectContextFiles !== undefined) return "global";
		return undefined;
	}
	setProjectContextFiles(mode: "on-demand" | "off", scope: SettingsScope = "directoryProfile"): void {
		this.updateScopedSection(scope, "projectContextFiles", (settings) => {
			settings.projectContextFiles = mode;
		});
	}
	setQuietStartup(quiet: boolean): void {
		this.setPlain("quietStartup", quiet);
	}
	getShellCommandPrefix(): string | undefined {
		return this.settings.shellCommandPrefix;
	}
	setShellCommandPrefix(prefix: string | undefined): void {
		this.setPlain("shellCommandPrefix", prefix);
	}
	getNpmCommand(): string[] | undefined {
		return this.settings.npmCommand ? [...this.settings.npmCommand] : undefined;
	}
	setNpmCommand(command: string[] | undefined): void {
		this.globalSettings.npmCommand = command ? [...command] : undefined;
		this.markModified("npmCommand");
		this.save();
	}
	getCollapseChangelog(): boolean {
		return this.settings.collapseChangelog ?? false;
	}
	setCollapseChangelog(collapse: boolean): void {
		this.setPlain("collapseChangelog", collapse);
	}
	getPackages(): PackageSource[] {
		return [...(this.settings.packages ?? [])];
	}
	setPackages(packages: PackageSource[]): void {
		this.globalSettings.packages = packages;
		this.markModified("packages");
		this.save();
	}
	setProjectPackages(packages: PackageSource[]): void {
		this.updateScopedSection("project", "packages", (settings) => {
			settings.packages = packages;
		});
	}
	getExtensionPaths(): string[] {
		return [...(this.settings.extensions ?? [])];
	}
	setExtensionPaths(paths: string[]): void {
		this.globalSettings.extensions = paths;
		this.markModified("extensions");
		this.save();
	}
	setProjectExtensionPaths(paths: string[]): void {
		this.updateScopedSection("project", "extensions", (settings) => {
			settings.extensions = paths;
		});
	}
	getSkillPaths(): string[] {
		return [...(this.settings.skills ?? [])];
	}
	setSkillPaths(paths: string[]): void {
		this.globalSettings.skills = paths;
		this.markModified("skills");
		this.save();
	}
	setProjectSkillPaths(paths: string[]): void {
		this.updateScopedSection("project", "skills", (settings) => {
			settings.skills = paths;
		});
	}
	getPromptTemplatePaths(): string[] {
		return [...(this.settings.prompts ?? [])];
	}
	setPromptTemplatePaths(paths: string[]): void {
		this.globalSettings.prompts = paths;
		this.markModified("prompts");
		this.save();
	}
	setProjectPromptTemplatePaths(paths: string[]): void {
		this.updateScopedSection("project", "prompts", (settings) => {
			settings.prompts = paths;
		});
	}
	getThemePaths(): string[] {
		return [...(this.settings.themes ?? [])];
	}
	setThemePaths(paths: string[]): void {
		this.globalSettings.themes = paths;
		this.markModified("themes");
		this.save();
	}
	setProjectThemePaths(paths: string[]): void {
		this.updateScopedSection("project", "themes", (settings) => {
			settings.themes = paths;
		});
	}
	getEnableSkillCommands(): boolean {
		return this.settings.enableSkillCommands ?? true;
	}
	setEnableSkillCommands(enabled: boolean): void {
		this.setPlain("enableSkillCommands", enabled);
	}
	getMemorySystem(): MemorySystem {
		return resolveMemorySystem(this.settings.memorySystem);
	}
	setMemorySystem(system: MemorySystem, scope: SettingsScope = "global"): void {
		if (!isValidMemorySystem(system)) {
			throw new Error(`Invalid memory system '${system}'. Must be 'okf' or 'icm'.`);
		}
		this.updateScopedSection(scope, "memorySystem", (settings) => {
			settings.memorySystem = system;
		});
	}
	getSteStrictness(): number {
		return normalizeSteStrictness(this.settings.steStrictness);
	}
	setSteStrictness(strictness: number): void {
		if (!Number.isInteger(strictness) || strictness < 0 || strictness > 10) {
			throw new Error(`Invalid steStrictness '${strictness}'. Must be an integer from 0 (off) to 10.`);
		}
		this.setPlain("steStrictness", strictness);
	}
	getThinkingBudgets(): ThinkingBudgetsSettings | undefined {
		return this.settings.thinkingBudgets;
	}
	private setTerminal<K extends keyof TerminalSettings>(key: K, value: TerminalSettings[K]): void {
		this.globalSettings.terminal ??= {};
		this.globalSettings.terminal[key] = value;
		this.markModified("terminal", key);
		this.save();
	}
	getShowImages(): boolean {
		return this.settings.terminal?.showImages ?? true;
	}
	setShowImages(show: boolean): void {
		this.setTerminal("showImages", show);
	}
	getImageWidthCells(): number {
		const width = finiteNumberOrUndefined(this.settings.terminal?.imageWidthCells);
		return width === undefined ? DEFAULT_IMAGE_WIDTH_CELLS : clampImageWidthCells(width);
	}
	setImageWidthCells(width: number): void {
		this.setTerminal("imageWidthCells", clampImageWidthCells(width));
	}
	getClearOnShrink(): boolean {
		// Settings takes precedence, then env var, then default false
		if (this.settings.terminal?.clearOnShrink !== undefined) {
			return this.settings.terminal.clearOnShrink;
		}
		return process.env.PI_CLEAR_ON_SHRINK === "1";
	}
	setClearOnShrink(enabled: boolean): void {
		this.setTerminal("clearOnShrink", enabled);
	}
	getShowTerminalProgress(): boolean {
		return this.settings.terminal?.showTerminalProgress ?? false;
	}
	setShowTerminalProgress(enabled: boolean): void {
		this.setTerminal("showTerminalProgress", enabled);
	}
	getTerminalHyperlinks(): boolean | undefined {
		return this.settings.terminal?.hyperlinks;
	}
	setTerminalHyperlinks(enabled: boolean | undefined): void {
		this.setTerminal("hyperlinks", enabled);
	}
	getTerminalImages(): "kitty" | "iterm2" | "none" | null | undefined {
		return this.settings.terminal?.images;
	}
	setTerminalImages(protocol: "kitty" | "iterm2" | "none" | null | undefined): void {
		this.setTerminal("images", protocol);
	}
	getTerminalTrueColor(): boolean | undefined {
		return this.settings.terminal?.trueColor;
	}
	setTerminalTrueColor(enabled: boolean | undefined): void {
		this.setTerminal("trueColor", enabled);
	}
	getShowCacheMissNotices(): boolean {
		return this.settings.showCacheMissNotices ?? false;
	}
	setShowCacheMissNotices(enabled: boolean): void {
		this.setPlain("showCacheMissNotices", enabled);
	}
	getDefaultTools(): string[] | undefined {
		return this.globalSettings.defaultTools ? [...this.globalSettings.defaultTools] : undefined;
	}
	setDefaultTools(tools: string[] | undefined): void {
		this.globalSettings.defaultTools = tools ? [...tools] : undefined;
		this.markModified("defaultTools");
		this.save();
	}
	getImageAutoResize(): boolean {
		return this.settings.images?.autoResize ?? true;
	}
	setImageAutoResize(enabled: boolean): void {
		this.globalSettings.images ??= {};
		this.globalSettings.images.autoResize = enabled;
		this.markModified("images", "autoResize");
		this.save();
	}
	getBlockImages(): boolean {
		return this.settings.images?.blockImages ?? false;
	}
	setBlockImages(blocked: boolean): void {
		this.globalSettings.images ??= {};
		this.globalSettings.images.blockImages = blocked;
		this.markModified("images", "blockImages");
		this.save();
	}
	getClipboardImageDirectory(): string | undefined {
		return this.settings.images?.clipboardDirectory?.trim() || undefined;
	}
	setClipboardImageDirectory(directory: string | undefined): void {
		this.globalSettings.images ??= {};
		if (directory?.trim()) {
			this.globalSettings.images.clipboardDirectory = directory.trim();
		} else {
			delete this.globalSettings.images.clipboardDirectory;
		}
		this.markModified("images", "clipboardDirectory");
		this.save();
	}
	getEnabledModels(): string[] | undefined {
		return this.settings.enabledModels;
	}
	setEnabledModels(patterns: string[] | undefined): void {
		this.globalSettings.enabledModels = patterns;
		this.markModified("enabledModels");
		this.save();
	}
	/** Merge any supplied references into the canonical favorites without persisting them. */
	getModelFavorites(refs?: readonly string[]): ModelFavorite[] {
		return resolveModelFavorites(this.settings, refs);
	}
	isModelFavorite(provider: string, modelId: string): boolean {
		return this.getModelFavorites().some(
			(favorite) => favorite.provider === provider && favorite.modelId === modelId,
		);
	}
	toggleModelFavorite(provider: string, modelId: string): void {
		const favorites = this.getModelFavorites();
		const index = favorites.findIndex((favorite) => favorite.provider === provider && favorite.modelId === modelId);
		if (index >= 0) favorites.splice(index, 1);
		else favorites.push({ provider, modelId });
		this.globalSettings.modelFavorites = favorites;
		this.markModified("modelFavorites");
		this.save();
	}
	getWorkbenchSettings(): Required<WorkbenchSettings> {
		return resolveWorkbenchSettings(this.settings);
	}
	setWorkbenchSetting<K extends keyof WorkbenchSettings>(key: K, value: Required<WorkbenchSettings>[K]): void {
		this.setWorkbenchSettings({ [key]: value });
	}
	/** One write for a geometry change that touches several keys. */
	setWorkbenchSettings(values: Partial<Required<WorkbenchSettings>>): void {
		this.globalSettings.workbench ??= {};
		for (const [key, value] of Object.entries(values) as [keyof WorkbenchSettings, never][]) {
			this.globalSettings.workbench[key] = value;
			this.markModified("workbench", key);
		}
		this.save();
	}
	/** What a project with no saved trust decision gets. Global only: a project cannot decide its own trust. */
	getProjectTrustDefault(): "trusted" | "untrusted" {
		return this.globalSettings.projectTrust === "untrusted" ? "untrusted" : "trusted";
	}
	getDoubleEscapeAction(): "fork" | "tree" | "none" {
		return this.settings.doubleEscapeAction ?? "tree";
	}
	setDoubleEscapeAction(action: "fork" | "tree" | "none"): void {
		this.setPlain("doubleEscapeAction", action);
	}
	getTreeFilterMode(): TreeFilterMode {
		const mode = this.settings.treeFilterMode;
		return mode && TREE_FILTER_MODES.includes(mode) ? mode : "default";
	}
	setTreeFilterMode(mode: TreeFilterMode): void {
		this.setPlain("treeFilterMode", mode);
	}
	getShowHardwareCursor(): boolean {
		return this.settings.showHardwareCursor ?? process.env.PI_HARDWARE_CURSOR === "1";
	}
	setShowHardwareCursor(enabled: boolean): void {
		this.setPlain("showHardwareCursor", enabled);
	}
	getEditorPaddingX(): number {
		return this.settings.editorPaddingX ?? 0;
	}
	setEditorPaddingX(padding: number): void {
		this.setPlain("editorPaddingX", Math.max(0, Math.min(3, Math.floor(padding))));
	}
	getAutocompleteMaxVisible(): number {
		return this.settings.autocompleteMaxVisible ?? 5;
	}
	setAutocompleteMaxVisible(maxVisible: number): void {
		this.setPlain("autocompleteMaxVisible", Math.max(3, Math.min(20, Math.floor(maxVisible))));
	}
	getCodeBlockIndent(): string {
		return this.settings.markdown?.codeBlockIndent ?? "  ";
	}
	getWarnings(): WarningSettings {
		return { ...(this.settings.warnings ?? {}) };
	}
	setWarnings(warnings: WarningSettings): void {
		this.globalSettings.warnings = { ...warnings };
		this.markModified("warnings");
		this.save();
	}
	getSelfModificationSettings(): { enabled: boolean; sourcePath?: string; sourcePaths?: string[] } {
		return resolveSelfModificationSettings(this.settings);
	}
	setSelfModificationSettings(settings: SelfModificationSettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "selfModification", (existing) => ({
			...existing,
			...settings,
			sourcePaths: settings.sourcePaths ?? existing?.sourcePaths,
		}));
	}
	getAutonomySettings(): Required<AutonomySettings> {
		return resolveAutonomySettings(this.settings);
	}
	setAutonomySettings(settings: AutonomySettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "autonomy", () => ({ ...settings }));
	}
	/** Results waiting for the owner's review at which the one review-backlog notice is raised; 0 means never. */
	getReviewWaitingNoticeAt(): number {
		return sanitizeIntegerSetting(
			this.settings.proofSheets?.reviewWaitingNoticeAt,
			DEFAULT_REVIEW_WAITING_NOTICE_AT,
			0,
			MAX_REVIEW_WAITING_NOTICE_AT,
		);
	}
	getProactivitySettings(scope?: "global"): ResolvedProactivitySettings {
		return resolveProactivitySettings(scope === "global" ? this.globalSettings : this.settings);
	}
	/** Acting-ahead bounds, read like standing grants: only from the layers the owner writes under the agent directory (directory profile first, then global), never the project's own settings. Any settings load error turns it off. */
	getActAheadSettings(): ResolvedActAheadSettings {
		const resolved = resolveActAheadSettings([
			this.directoryProfileSettings.proactivity?.actAhead,
			this.globalSettings.proactivity?.actAhead,
		]);
		const loadError =
			this.globalSettingsLoadError ?? this.projectSettingsLoadError ?? this.directoryProfileSettingsLoadError;
		return loadError ? { ...resolved, enabled: false } : resolved;
	}
	/** What delivered notes teach the review, read like acting ahead: only from the layers the owner writes under the agent directory (directory profile first, then global), never the project's own settings. */
	getProactivityFeedbackSettings(): ResolvedProactivityFeedbackSettings {
		return resolveProactivityFeedbackSettings([
			this.directoryProfileSettings.proactivity?.feedback,
			this.globalSettings.proactivity?.feedback,
		]);
	}
	/** Replaces the layer's proactivity settings; the layer's `actAhead` and `feedback` stay unless `settings` sets them. */
	setProactivitySettings(settings: ProactivitySettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "proactivity", (layer) => {
			const actAhead = settings.actAhead ?? layer?.actAhead;
			const feedback = settings.feedback ?? layer?.feedback;
			return { ...settings, ...(actAhead ? { actAhead } : {}), ...(feedback ? { feedback } : {}) };
		});
	}
	/** Leaders as sub-orchestrators: the nesting depth, the default when unset or out of range. */
	getLeaderSettings(): Required<LeaderSettings> {
		return resolveLeaderSettings(this.settings.leaders);
	}
	/** Retention of closed orchestration work: the days a closed unit stays before idle release (0 keeps it). */
	getOrchestrationRetentionSettings(): { closedObjectiveDays: number } {
		return resolveOrchestrationRetention(this.settings.orchestration);
	}
	getRoutinesSettings(): Required<Pick<RoutinesSettings, "automaticIntake" | "maxResultWakesPerDay">> {
		return resolveRoutinesSettings(this.settings);
	}
	/** Bounds of routines run away; the daemon reads them for the whole agent dir. */
	getRoutineAwaySettings(scope?: "global"): ResolvedRoutineAwaySettings {
		return resolveRoutineAwaySettings(scope === "global" ? this.globalSettings : this.settings);
	}
	/** Whether the daemon starts with the owner's login (see `away-service.ts`). It installs a service on this machine, so it is read like a standing grant: only from the layers the owner writes under the agent directory (directory profile first, then global), never the project's own settings. Any settings load error reads as `notify`, which installs nothing. */
	getRoutineAwayAutostart(): RoutineAwayAutostart {
		if (this.globalSettingsLoadError ?? this.projectSettingsLoadError ?? this.directoryProfileSettingsLoadError)
			return "notify";
		const written = [this.directoryProfileSettings.routines, this.globalSettings.routines]
			.map((layer) => (isPlainRecord(layer) && isPlainRecord(layer.away) ? layer.away.autostart : undefined))
			.find((value) => value !== undefined);
		return written === "off" || written === "on" ? written : "notify";
	}
	getResearchLaneSettings(): ResolvedResearchLaneSettings {
		return resolveResearchLaneSettings(this.settings);
	}
	setResearchLaneSettings(settings: ResearchLaneSettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "researchLane", () => ({ ...settings }));
	}
	getToolOutputSettings(): ResolvedToolOutputSettings {
		return resolveToolOutputSettings(this.settings);
	}
	getFleetSettings(): ResolvedFleetSettings {
		return resolveFleetSettings(this.settings);
	}
	setFleetSettings(settings: FleetSettings): void {
		this.globalSettings.fleet = structuredClone(settings);
		this.markModified("fleet");
		this.save();
	}
	getWorktreeSyncSettings(): ResolvedWorktreeSyncSettings {
		return resolveWorktreeSyncSettings(this.settings);
	}
	getProcessMatrixSettings(): ResolvedProcessMatrixSettings {
		return resolveProcessMatrixSettings(this.settings);
	}
	getWindowsShellSettings(): ResolvedWindowsShellSettings {
		return resolveWindowsShellSettings(this.settings);
	}
	getProviderAdmissionSettings(): ResolvedProviderAdmissionSettings {
		return resolveProviderAdmissionSettings(this.settings);
	}
	getToolExecutionSettings(): ResolvedToolExecutionSettings {
		return resolveToolExecutionSettings(this.settings);
	}
	/** The `fileEncodings` rules in the order they are consulted: this project's first, then the global ones it does not already cover. The effective-settings merge cannot express that on its own — merging two maps keeps the global declaration order — so the layers are read directly. */
	getFileEncodings(): FileEncodingRule[] {
		return resolveFileEncodingRules([this.directoryProfileSettings, this.projectSettings, this.globalSettings]);
	}
	getBackgroundToolSettings(): ResolvedBackgroundToolSettings {
		return resolveBackgroundToolSettings(this.settings);
	}
	getEdgeSettings(): ResolvedEdgeSettings {
		const loadError =
			this.globalSettingsLoadError ?? this.projectSettingsLoadError ?? this.directoryProfileSettingsLoadError;
		return resolveEdgeSettings(this.settings, loadError, [
			this.directoryProfileSettings.edge,
			this.globalSettings.edge,
		]);
	}
	/** Channel admission policies, read like standing grants: only from the layers the owner writes under the agent directory (directory profile first, then global), never the project's own settings. Any settings load error withholds every policy, so no channel starts. */
	getChannelPolicies(): ReadonlyMap<string, ChannelPolicyResolution> {
		if (this.globalSettingsLoadError ?? this.projectSettingsLoadError ?? this.directoryProfileSettingsLoadError)
			return new Map();
		return resolveChannelPolicies([this.directoryProfileSettings.channels, this.globalSettings.channels]);
	}
	/** The policies the daemon serves channels under while no session is open: the global layer alone (the daemon has no directory), so only `channels.<name>.awayCwd` written there names where. A global load error withholds them all. */
	getAwayChannelPolicies(): ReadonlyMap<string, ChannelPolicyResolution> {
		if (this.globalSettingsLoadError) return new Map();
		return resolveChannelPolicies([this.globalSettings.channels]);
	}
	getWorkerDelegationSettings(): ResolvedWorkerDelegationSettings {
		return resolveWorkerDelegationSettings(this.settings);
	}
	/** The escalation ladder and outcome ledger settings: hands-off defaults with the owner's overrides on top. */
	getWorkerOutcomeSettings(): ResolvedWorkerOutcomeSettings {
		return resolveWorkerOutcomeSettings(normalizeWorkerDelegationLayer(this.settings.workerDelegation)?.outcomes);
	}
	/** Worker thinking relative to the foreground when neither authority nor profile pins it. */
	getWorkerThinkingPolicy(): WorkerThinkingPolicy {
		return resolveWorkerThinkingPolicy(this.settings);
	}
	/** Which account fresh workers run on and the ordered routing candidates. */
	getWorkerAccountRouting(): WorkerAccountRouting {
		return resolveWorkerAccountRouting(this.settings);
	}
	getWorkerModelPinPolicy(): WorkerModelPinPolicy {
		return compileWorkerModelPinPolicy({
			global: this.globalSettings.workerDelegation?.modelPins,
			project: this.projectSettings.workerDelegation?.modelPins,
			directoryProfile: this.directoryProfileSettings.workerDelegation?.modelPins,
		});
	}
	getActiveOrchestrationProfile(): string | undefined {
		const profileId = this.settings.activeOrchestrationProfile;
		return typeof profileId === "string" && profileId.trim().length > 0 ? profileId.trim() : undefined;
	}
	patchWorkerDelegationSettings(patch: WorkerDelegationSettingsPatch, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "workerDelegation", (layer) =>
			applyWorkerDelegationPatch(layer, patch, scope),
		);
	}
	setWorkerDelegationSettings(settings: WorkerDelegationSettings, scope: SettingsScope = "global"): void {
		this.patchWorkerDelegationSettings(settings, scope);
	}
	getLearningPolicySettings(): ResolvedLearningPolicySettings {
		return resolveLearningPolicySettings(this.settings);
	}
	getToolkitScripts(): ToolkitScript[] {
		return resolveToolkitScripts(this.settings);
	}
	setToolkitSettings(settings: ToolkitSettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "toolkit", () => ({ ...settings }));
	}
	getAdvisorSettings(): AdvisorSettings & { enabled: boolean; error?: string } {
		return resolveAdvisorSettings(this.settings, this.getCompiledOrchestratorProfile()?.advisorOverlay);
	}
	private advisorRevisionKey(): string {
		return JSON.stringify([this.getAdvisorSettingsScope(), this.getAdvisorSettings()]);
	}
	getAdvisorSettingsScope(): SettingsScope | undefined {
		if (Object.hasOwn(this.directoryProfileSettings, "advisor")) return "directoryProfile";
		if (Object.hasOwn(this.projectSettings, "advisor")) return "project";
		return Object.hasOwn(this.globalSettings, "advisor") ? "global" : undefined;
	}
	getAdvisorSettingsRevision(): number {
		return this.advisorSettingsRevision;
	}
	private scopeRecord(scope: SettingsScope): Settings {
		switch (scope) {
			case "global":
				return this.globalSettings;
			case "project":
				return this.projectSettings;
			case "directoryProfile":
				return this.directoryProfileSettings;
			default:
				throw new Error("Unknown settings scope.");
		}
	}
	/** These settings have two writable layers. A directory-profile selection retains the global destination. */
	private updateGlobalOrProjectSection<K extends keyof Settings>(
		scope: SettingsScope,
		key: K,
		update: (current: Settings[K]) => Settings[K],
	): void {
		this.updateScopedSection(scope === "project" ? scope : "global", key, (record) => {
			const next = update(record[key]);
			if (next === undefined) delete record[key];
			else record[key] = next;
		});
	}
	/** Commit a section and any changed profile selection aliases together, preserving unrelated on-disk edits. */
	private updateScopedSection(
		scope: SettingsScope | "directory",
		key: keyof Settings,
		update: (record: Settings) => void,
	): void {
		if (scope === "directory") scope = "directoryProfile";
		if (scope === "project") this.assertProjectTrustedForWrite();
		const next = structuredClone(this.scopeRecord(scope));
		const { activeResourceProfile, activeResourceProfiles } = next;
		update(next);
		const fields = new Set<keyof Settings>([key]);
		if (next.activeResourceProfile !== activeResourceProfile) fields.add("activeResourceProfile");
		if (key === "activeResourceProfile" || next.activeResourceProfiles !== activeResourceProfiles)
			fields.add("activeResourceProfiles");
		if (scope === "directoryProfile") {
			this.directoryProfileSettings = next;
			this.recomputeSettings();
			const snapshot = structuredClone(next);
			this.enqueueWrite(scope, () => this.persistScopedSettings("directoryProfile", snapshot, fields));
		} else if (scope === "project") {
			for (const field of fields) this.modifiedProjectFields.add(field);
			this.save(next);
		} else {
			this.globalSettings = next;
			for (const field of fields) this.markModified(field);
			this.save();
		}
	}
	getAdvisorSettingsForScope(scope: SettingsScope): AdvisorSettings {
		return { ...this.scopeRecord(scope).advisor };
	}
	clearAdvisorSettings(scope: SettingsScope = this.getAdvisorSettingsScope() ?? "global"): void {
		if (Object.hasOwn(this.scopeRecord(scope), "advisor")) {
			this.updateScopedSection(scope, "advisor", (record) => {
				clearAdvisorSettingFromRecord(record);
				this.observedAdvisorSettings = "";
			});
		}
	}
	setAdvisorSettings(settings: AdvisorSettings, scope: SettingsScope = "global"): void {
		this.updateScopedSection(scope, "advisor", (current) => {
			const inherited = scope === "directoryProfile" ? this.projectSettings.advisor : undefined;
			current.advisor = { ...(current.advisor ?? inherited ?? this.globalSettings.advisor), ...settings };
		});
	}
	getCodeModeSettings(): Required<CodeModeSettings> {
		return resolveCodeModeSettings(this.settings);
	}
	setCodeModeSettings(settings: CodeModeSettings, scope: SettingsScope = "global"): void {
		this.updateScopedSection(scope, "codeMode", (record) => {
			record.codeMode = { ...record.codeMode, ...settings };
		});
	}
	getModelCapabilitySettings(): Required<ModelCapabilitySettings> {
		return resolveModelCapabilitySettings(this.settings);
	}
	setModelCapabilitySettings(settings: ModelCapabilitySettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "modelCapability", () => ({ ...settings }));
	}
	getBedrockScopeSettings(): BedrockScopeSettings | undefined {
		return resolveBedrockScopeSettings(this.globalSettings.bedrock);
	}
	setBedrockScopeSettings(scope: BedrockScopeSettings): void {
		const normalized = normalizeBedrockScopeSettings(scope);
		if (!normalized) throw new Error("Cannot persist an invalid or empty Bedrock verification scope.");
		this.globalSettings.bedrock = { ...normalized, modelIds: [...normalized.modelIds] };
		this.markModified("bedrock");
		this.save();
	}
	clearBedrockScopeSettings(): void {
		delete this.globalSettings.bedrock;
		this.markModified("bedrock");
		this.save();
	}
	setLearningPolicySettings(settings: LearningPolicySettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "learningPolicy", () => ({ ...settings }));
	}
	getAutoLearnSettings(): AutoLearnSettings {
		const settings = this.settings.autoLearn ?? {};
		return {
			...settings,
			model: settings.model ?? this.getModelRouterSettings().learningModel,
			thinkingLevel: settings.thinkingLevel ?? DEFAULT_AUTO_LEARN_SETTINGS.thinkingLevel,
			complexTaskToolCalls: settings.complexTaskToolCalls ?? DEFAULT_AUTO_LEARN_SETTINGS.complexTaskToolCalls,
		};
	}
	setAutoLearnSettings(settings: AutoLearnSettings, scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "autoLearn", () => ({ ...settings }));
	}
	getExternalResourceRoots(): string[] {
		return this.settings.externalResourceRoots ?? [];
	}
	setExternalResourceRoots(roots: string[], scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "externalResourceRoots", () => [...roots]);
	}
	getTrustedResourceRoots(): string[] {
		return this.settings.trustedResourceRoots ?? [];
	}
	setTrustedResourceRoots(roots: string[], scope: SettingsScope = "global"): void {
		this.updateGlobalOrProjectSection(scope, "trustedResourceRoots", () => [...roots]);
	}
	addTrustedResourceRoot(path: string, scope: SettingsScope = "global"): void {
		const canonicalPath = this.canonicalizePath(path);
		if (!canonicalPath) return;
		const current = this.getTrustedResourceRoots();
		if (!current.includes(canonicalPath)) {
			this.setTrustedResourceRoots([...current, canonicalPath], scope);
		}
	}
	canonicalizePath(p: string): string | null {
		try {
			const resolved = resolve(p.replace(/^~/, homedir()));
			if (existsSync(resolved)) {
				return realpathSync(resolved);
			}
			return resolved;
		} catch {
			return null;
		}
	}
	getEffectiveExternalResourceRoots(options?: { ignoreProject?: boolean }): string[] {
		const settings = options?.ignoreProject ? this.mergeEffectiveSettings(this.globalSettings, true) : this.settings;
		const roots = settings.externalResourceRoots ?? [];
		const trusted = settings.trustedResourceRoots ?? [];
		const canonicalTrusted = new Set(
			trusted.map((t) => this.canonicalizePath(t)).filter((t): t is string => t !== null),
		);
		const effective: string[] = [];
		for (const r of roots) {
			const canonicalR = this.canonicalizePath(r);
			if (canonicalR && canonicalR.trim() !== "" && canonicalTrusted.has(canonicalR) && existsSync(canonicalR)) {
				effective.push(canonicalR);
			}
		}
		return effective;
	}
}
