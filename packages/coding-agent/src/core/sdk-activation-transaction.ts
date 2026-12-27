/** Tracks and rolls back settings, provider, and runtime state during SDK session activation. */
import type { ExtensionActions, ExtensionRuntime } from "./extensions/types.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import type { ProviderConfigInput } from "./models/model-registry-contract.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import type { ResourceProfileOptions } from "./settings/resource-profile-blocks.ts";
import type { SettingsManager } from "./settings/settings-manager.ts";
import type { SettingsReloadSnapshot } from "./settings/settings-schema.ts";

export interface ProviderMutationRecord {
	prior: ProviderConfigInput | undefined;
	appliedGen: number;
}

export interface RetiringProviderEntry {
	name: string;
	generation: number;
}

type SavedRuntimeActions = ExtensionActions &
	Pick<ExtensionRuntime, "registerProvider" | "unregisterProvider" | "getExtensionDenial" | "providerTx">;

function snapshotRuntimeActions(runtime: ExtensionRuntime): SavedRuntimeActions {
	return {
		sendMessage: runtime.sendMessage,
		sendUserMessage: runtime.sendUserMessage,
		appendEntry: runtime.appendEntry,
		queueSessionMutation: runtime.queueSessionMutation,
		setSessionName: runtime.setSessionName,
		getSessionName: runtime.getSessionName,
		setLabel: runtime.setLabel,
		getActiveTools: runtime.getActiveTools,
		getAllTools: runtime.getAllTools,
		setActiveTools: runtime.setActiveTools,
		refreshTools: runtime.refreshTools,
		getCommands: runtime.getCommands,
		setModel: runtime.setModel,
		getThinkingLevel: runtime.getThinkingLevel,
		setThinkingLevel: runtime.setThinkingLevel,
		getExternalResourceRoots: runtime.getExternalResourceRoots,
		getEffectiveResourceProfile: runtime.getEffectiveResourceProfile,
		registerMemoryProvider: runtime.registerMemoryProvider,
		unregisterMemoryProvider: runtime.unregisterMemoryProvider,
		replaceMemoryProvider: runtime.replaceMemoryProvider,
		registerContextMemoryProvider: runtime.registerContextMemoryProvider,
		unregisterContextMemoryProvider: runtime.unregisterContextMemoryProvider,
		replaceContextMemoryProvider: runtime.replaceContextMemoryProvider,
		getExtensionDenial: runtime.getExtensionDenial,
		reportSpawnedUsage: runtime.reportSpawnedUsage,
		reportManagedLane: runtime.reportManagedLane,
		getHandoffPersonaGuidance: runtime.getHandoffPersonaGuidance,
		projectKnowledgeForHandoff: runtime.projectKnowledgeForHandoff,
		registerProvider: runtime.registerProvider,
		unregisterProvider: runtime.unregisterProvider,
		providerTx: runtime.providerTx,
	};
}

function restoreRuntimeActions(runtime: ExtensionRuntime, actions: SavedRuntimeActions): void {
	Object.assign(runtime, actions);
}

export function mayMutateResourceProfileSettings(
	options: ResourceProfileOptions,
	orchestratedNames?: readonly string[],
): boolean {
	return (
		orchestratedNames !== undefined ||
		options.resourceProfileDefinitions !== undefined ||
		options.resourceProfileJson !== undefined ||
		options.resourceProfiles !== undefined
	);
}

export class SdkActivationTransaction {
	readonly providerMutations = new Map<string, ProviderMutationRecord>();
	private readonly settingsSnapshot: SettingsReloadSnapshot | undefined;
	private readonly modelRegistry: ModelRegistry;
	private readonly settingsManager: SettingsManager;
	private readonly providerTxToken: symbol | undefined;
	private committed = false;
	private extRuntime: ExtensionRuntime | undefined;
	private savedActions: SavedRuntimeActions | undefined;
	private savedPending: ExtensionRuntime["pendingProviderRegistrations"] | undefined;
	private savedOwned: ExtensionRuntime["providerRegistrations"] | undefined;
	private savedActiveOwners: ExtensionRuntime["activeGenerationOwners"] | undefined;

	constructor(modelRegistry: ModelRegistry, settingsManager: SettingsManager, captureSettings: boolean) {
		this.modelRegistry = modelRegistry;
		this.settingsManager = settingsManager;
		this.settingsSnapshot = captureSettings ? settingsManager.createReloadSnapshot?.() : undefined;
		this.providerTxToken =
			typeof modelRegistry.beginProviderTransaction === "function"
				? modelRegistry.beginProviderTransaction()
				: undefined;
	}

	captureRuntime(runtime: ExtensionRuntime): void {
		this.extRuntime = runtime;
		this.savedActions = snapshotRuntimeActions(runtime);
		this.savedPending = [...runtime.pendingProviderRegistrations];
		this.savedOwned = new Map(runtime.providerRegistrations);
		this.savedActiveOwners = runtime.activeGenerationOwners;
	}

	captureRetiringProviders(
		providerEntries: readonly string[] | ReadonlyMap<string, { generation?: number }>,
	): RetiringProviderEntry[] {
		if (providerEntries instanceof Map) {
			return Array.from(providerEntries.entries(), ([name, registration]) => ({
				name,
				generation: registration.generation ?? this.getGeneration(name),
			}));
		}
		return (providerEntries as readonly string[]).map((name) => ({ name, generation: this.getGeneration(name) }));
	}

	unregisterRetiringProviders(entries: readonly RetiringProviderEntry[]): void {
		if (entries.length === 0) return;
		if (typeof this.modelRegistry.unregisterProvidersIfGenerationMatches === "function") {
			this.modelRegistry.unregisterProvidersIfGenerationMatches(entries, this.providerTxToken);
			return;
		}
		if (typeof this.modelRegistry.unregisterProviders !== "function") return;
		const matching = entries.filter(({ name, generation }) => this.getGeneration(name) === generation);
		if (matching.length === 0) return;
		const beforeConfigs = new Map<string, ProviderConfigInput | undefined>();
		const beforeGens = new Map<string, number>();
		for (const { name } of matching) {
			beforeConfigs.set(name, this.getPriorConfig(name));
			beforeGens.set(name, this.getGeneration(name));
		}
		this.modelRegistry.unregisterProviders(matching.map((entry) => entry.name));
		for (const { name } of matching) {
			const afterGen = this.getGeneration(name);
			const beforeGen = beforeGens.get(name) ?? 0;
			if (afterGen === beforeGen && this.hasGenerationTracking()) continue;
			this.recordMutation(name, beforeConfigs.get(name), afterGen);
		}
	}

	registerProvider(providerName: string, config: ProviderConfigInput): number | undefined {
		if (this.providerTxToken && typeof this.modelRegistry.registerProviderInTransaction === "function") {
			this.modelRegistry.registerProviderInTransaction(providerName, config, this.providerTxToken);
			return this.hasGenerationTracking() ? this.getGeneration(providerName) : undefined;
		}
		const prior = this.getPriorConfig(providerName);
		const beforeGen = this.getGeneration(providerName);
		this.modelRegistry.registerProvider(providerName, config);
		const afterGen = this.getGeneration(providerName);
		if (afterGen === beforeGen && this.hasGenerationTracking()) return afterGen;
		this.recordMutation(providerName, prior, afterGen);
		return this.hasGenerationTracking() ? afterGen : undefined;
	}

	commit(): void {
		if (this.committed) return;
		this.committed = true;
		if (this.providerTxToken && typeof this.modelRegistry.commitProviderTransaction === "function") {
			this.modelRegistry.commitProviderTransaction(this.providerTxToken);
		}
	}

	private hasGenerationTracking(): boolean {
		return typeof this.modelRegistry.getProviderGeneration === "function";
	}

	private getGeneration(name: string): number {
		return this.modelRegistry.getProviderGeneration?.(name) ?? 0;
	}

	private getPriorConfig(name: string): ProviderConfigInput | undefined {
		if (typeof this.modelRegistry.getRegisteredProviderConfig === "function") {
			return this.modelRegistry.getRegisteredProviderConfig(name);
		}
		return this.modelRegistry.createReloadSnapshot?.()?.registeredProviders?.get(name);
	}

	private recordMutation(name: string, prior: ProviderConfigInput | undefined, appliedGen: number): void {
		const existing = this.providerMutations.get(name);
		if (existing) {
			existing.appliedGen = appliedGen;
		} else {
			this.providerMutations.set(name, { prior, appliedGen });
		}
	}

	async rollback(options: {
		ownedResourceLoader: boolean;
		resourceLoader: ResourceLoader | undefined;
		didDeferredReload: boolean;
		failures: unknown[];
	}): Promise<{ rollbackFailed: boolean }> {
		let rollbackFailed = false;
		if (!this.committed) {
			try {
				if (this.providerTxToken && typeof this.modelRegistry.rollbackProviderTransaction === "function") {
					this.modelRegistry.rollbackProviderTransaction(this.providerTxToken);
				} else if (this.providerMutations.size > 0) {
					if (typeof this.modelRegistry.rollbackProviderMutations === "function") {
						this.modelRegistry.rollbackProviderMutations(this.providerMutations);
					} else {
						this.modelRegistry.unregisterProviders?.(this.providerMutations.keys());
						for (const [name, { prior }] of this.providerMutations) {
							if (prior !== undefined) this.modelRegistry.registerProvider(name, prior);
						}
					}
				}
			} catch (rollbackError) {
				rollbackFailed = true;
				options.failures.push(rollbackError);
			}
		}
		if (!options.ownedResourceLoader) {
			try {
				if (options.didDeferredReload) {
					await options.resourceLoader?.rollbackReload?.();
				} else if (this.extRuntime && this.savedPending && this.savedOwned) {
					if (this.savedActions) restoreRuntimeActions(this.extRuntime, this.savedActions);
					this.extRuntime.pendingProviderRegistrations = this.savedPending;
					this.extRuntime.activeGenerationOwners = this.savedActiveOwners;
					this.extRuntime.providerRegistrations.clear();
					for (const [name, registration] of this.savedOwned) {
						this.extRuntime.providerRegistrations.set(name, registration);
					}
				}
			} catch (rollbackError) {
				rollbackFailed = true;
				options.failures.push(rollbackError);
			}
		}
		if (this.settingsSnapshot && typeof this.settingsManager.restoreReloadSnapshot === "function") {
			try {
				this.settingsManager.restoreReloadSnapshot(this.settingsSnapshot);
			} catch (rollbackError) {
				rollbackFailed = true;
				options.failures.push(rollbackError);
			}
		}
		return { rollbackFailed };
	}
}
