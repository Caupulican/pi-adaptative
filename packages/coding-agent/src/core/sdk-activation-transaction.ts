import type { ExtensionRuntime } from "./extensions/types.ts";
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
	private extRuntime: ExtensionRuntime | undefined;
	private savedPending: ExtensionRuntime["pendingProviderRegistrations"] | undefined;
	private savedOwned: ExtensionRuntime["providerRegistrations"] | undefined;

	constructor(modelRegistry: ModelRegistry, settingsManager: SettingsManager, captureSettings: boolean) {
		this.modelRegistry = modelRegistry;
		this.settingsManager = settingsManager;
		this.settingsSnapshot = captureSettings ? settingsManager.createReloadSnapshot?.() : undefined;
	}

	captureRuntime(runtime: ExtensionRuntime): void {
		this.extRuntime = runtime;
		this.savedPending = [...runtime.pendingProviderRegistrations];
		this.savedOwned = new Map(runtime.providerRegistrations);
	}

	unregisterProviders(providerNames: readonly string[]): void {
		if (providerNames.length === 0 || typeof this.modelRegistry.unregisterProviders !== "function") return;
		const beforeConfigs = new Map<string, ProviderConfigInput | undefined>();
		const beforeGens = new Map<string, number>();
		for (const name of providerNames) {
			beforeConfigs.set(name, this.getPriorConfig(name));
			beforeGens.set(name, this.getGeneration(name));
		}
		this.modelRegistry.unregisterProviders(providerNames);
		for (const name of providerNames) {
			const afterGen = this.getGeneration(name);
			const beforeGen = beforeGens.get(name) ?? 0;
			if (afterGen === beforeGen && this.hasGenerationTracking()) continue;
			this.recordMutation(name, beforeConfigs.get(name), afterGen);
		}
	}

	registerProvider(providerName: string, config: ProviderConfigInput): void {
		const prior = this.getPriorConfig(providerName);
		const beforeGen = this.getGeneration(providerName);
		this.modelRegistry.registerProvider(providerName, config);
		const afterGen = this.getGeneration(providerName);
		if (afterGen === beforeGen && this.hasGenerationTracking()) return;
		this.recordMutation(providerName, prior, afterGen);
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
		if (this.providerMutations.size > 0) {
			try {
				if (typeof this.modelRegistry.rollbackProviderMutations === "function") {
					this.modelRegistry.rollbackProviderMutations(this.providerMutations);
				} else {
					this.modelRegistry.unregisterProviders?.(this.providerMutations.keys());
					for (const [name, { prior }] of this.providerMutations) {
						if (prior !== undefined) this.modelRegistry.registerProvider(name, prior);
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
					this.extRuntime.pendingProviderRegistrations = this.savedPending;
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
