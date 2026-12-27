/** Resource-profile tool/extension gating + reload-time profile model re-application. Extracted verbatim from agent-session.ts (god-file decomposition). Resolves the active resource profile's tool allow/block filter, filters the runtime extension set (tracking the withheld/inert tallies it owns), reports the /context "withheld by profile" observations, and — on reload — re-applies a profile-bound model/thinking level unless an explicit launch flag set them. Owns the inert-extension warnings and profile-denied-extension count; everything else is read through deps. */

import { type Api, type Model, resolveModelThinkingLevel } from "@caupulican/pi-ai";
import type { Agent, ThinkingLevel } from "../kernel/index.ts";
import { type PathMetadata, syntheticSourceName } from "../kernel/source-info.ts";
import {
	type ExtensionImportAuthority,
	isExtensionAllowedAtRuntime,
	isExtensionPathAllowedForImport,
	resolveResourceProfileBaseDirs,
} from "./extension-import-authority.ts";
import type { Extension } from "./extensions/index.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import { findInitialModel, resolveProfileModelSettings } from "./models/model-resolver.ts";
import type { ReconcilableExtensionCandidate, ResourceLoader } from "./resource-loader.ts";
import type { SettingsManager } from "./settings/settings-manager.ts";
import { matchesResourceProfilePattern } from "./settings/settings-rules.ts";
import type { ResourceProfileFilterSettings, ResourceProfileKind } from "./settings/settings-schema.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface ProfileFilterControllerSettingsSource {
	getActiveResourceProfileNames(): string[];
	getDefaultModel(): string | undefined;
	getDefaultProvider(): string | undefined;
	getDefaultThinkingLevel(): ThinkingLevel | undefined;
	resolveActiveResourceProfiles: SettingsManager["resolveActiveResourceProfiles"];
	getResourceProfileFilter(kind: ResourceProfileKind): Required<ResourceProfileFilterSettings>;
	hasExplicitActiveResourceProfileSelection(): boolean;
	isResourceAllowedByProfile(
		kind: ResourceProfileKind,
		resourcePath: string,
		baseDir?: string | readonly string[],
	): boolean;
	isResourceDeniedByActiveProfile(
		kind: ResourceProfileKind,
		resourcePath: string,
		baseDir?: string | readonly string[],
	): boolean;
	isResourceExplicitlyDisabled(
		kind: ResourceProfileKind,
		resourcePath: string,
		baseDir?: string | readonly string[],
	): boolean;
}

export interface ProfileFilterControllerDeps {
	getSettingsManager(): ProfileFilterControllerSettingsSource;
	getResourceLoader(): ResourceLoader;
	getModelRegistry(): ModelRegistry;
	getCwd(): string;
	getAgentDir?(): string;
	getAgent(): Agent;
	/** The session moves to a model through the one model-apply path (`ModelSelectionController.applyModel`). */
	applyModel(model: Model<Api>): void;
	/** Construction-time tool allow-set (undefined = no allow-list gate). */
	getAllowedToolNames(): Set<string> | undefined;
	/** Construction-time tool exclude-set. */
	getExcludedToolNames(): Set<string> | undefined;
	/** Live resource-profile tool filter (re-derived on reload; may be undefined). */
	getToolProfileFilter(): Required<ResourceProfileFilterSettings> | undefined;
	/** Immutable explicit SDK tool filter layered alongside the live settings filter. */
	getExplicitToolProfileFilter?(): Required<ResourceProfileFilterSettings> | undefined;
	/** Whether the model was set by an explicit launch flag (profile must not clobber it). */
	isExplicitModel(): boolean;
	/** Whether the thinking level was set by an explicit launch flag. */
	isExplicitThinking(): boolean;
	/** Apply a thinking level (delegates to model-selection). */
	setThinkingLevel(level: ThinkingLevel, assertCurrent?: () => void): void;
}

export interface ProfileFilterReloadSnapshot {
	inertExtensionWarnings: string[];
	profileDeniedExtensionCount: number;
	profileControlledModel: boolean;
	profileControlledThinking: boolean;
}

function createFilteredMapView<V>(source: Map<string, V>, allow: (key: string) => boolean): Map<string, V> {
	const readOnly = (): never => {
		throw new TypeError("Filtered extension registry view is read-only.");
	};
	const allowedEntries = (): Array<[string, V]> => {
		const out: Array<[string, V]> = [];
		for (const [k, v] of source.entries()) {
			if (allow(k)) out.push([k, v]);
		}
		return out;
	};
	const view = {
		get size() {
			return allowedEntries().length;
		},
		has(key: string) {
			return allow(key) && source.has(key);
		},
		get(key: string) {
			return allow(key) ? source.get(key) : undefined;
		},
		keys() {
			return allowedEntries()
				.map(([k]) => k)
				.values();
		},
		values() {
			return allowedEntries()
				.map(([, v]) => v)
				.values();
		},
		entries() {
			return allowedEntries().values();
		},
		forEach(cb: (value: V, key: string, map: Map<string, V>) => void, thisArg?: unknown) {
			for (const [k, v] of allowedEntries()) cb.call(thisArg, v, k, view);
		},
		set: readOnly,
		delete: readOnly,
		clear: readOnly,
		valueOf() {
			return view;
		},
		[Symbol.iterator]() {
			return allowedEntries().values();
		},
		[Symbol.toStringTag]: "Map",
	} as unknown as Map<string, V>;
	return Object.freeze(view);
}

export class ProfileFilterController {
	/** G12: extensions loaded but rendered fully inert by the profile's tools filter. */
	private _inertExtensionWarnings: string[] = [];
	/** Count of extensions withheld by the active resource profile (for the /context observation). */
	private _profileDeniedExtensionCount = 0;
	/** Whether the last applied profile generation, rather than the base session selection, owns the field. */
	private _profileControlledModel = false;
	private _profileControlledThinking = false;

	private readonly deps: ProfileFilterControllerDeps;

	constructor(deps: ProfileFilterControllerDeps) {
		this.deps = deps;
	}

	/** Inert-extension warnings tracked by the last {@link filterExtensionsForRuntime} pass. */
	getInertExtensionWarnings(): string[] {
		return this._inertExtensionWarnings;
	}

	createReloadSnapshot(): ProfileFilterReloadSnapshot {
		return {
			inertExtensionWarnings: [...this._inertExtensionWarnings],
			profileDeniedExtensionCount: this._profileDeniedExtensionCount,
			profileControlledModel: this._profileControlledModel,
			profileControlledThinking: this._profileControlledThinking,
		};
	}

	restoreReloadSnapshot(snapshot: ProfileFilterReloadSnapshot): void {
		this._inertExtensionWarnings = [...snapshot.inertExtensionWarnings];
		this._profileDeniedExtensionCount = snapshot.profileDeniedExtensionCount;
		this._profileControlledModel = snapshot.profileControlledModel;
		this._profileControlledThinking = snapshot.profileControlledThinking;
	}

	/** Resolve the active resource-profile tool allow/block filter from current settings. Mirrors the construction-time derivation (settingsManager.getResourceProfileFilter("tools")) so reload() can re-apply it after a live settings/profile edit. */
	deriveToolProfileFilter(): Required<ResourceProfileFilterSettings> {
		const filter = this.deps.getSettingsManager().getResourceProfileFilter("tools");
		return { allow: filter.allow ?? [], block: filter.block ?? [] };
	}

	areToolProfileFiltersEqual(
		previous: Required<ResourceProfileFilterSettings> | undefined,
		next: Required<ResourceProfileFilterSettings> | undefined,
	): boolean {
		const a = previous ?? { allow: [], block: [] };
		const b = next ?? { allow: [], block: [] };
		return (
			a.allow.length === b.allow.length &&
			a.block.length === b.block.length &&
			a.allow.every((value, index) => value === b.allow[index]) &&
			a.block.every((value, index) => value === b.block[index])
		);
	}

	planReconciledExtensions(options: {
		candidates: readonly ReconcilableExtensionCandidate[];
		extensions: readonly Extension[];
		explicitLivePaths: ReadonlySet<string>;
		hasPlan: boolean;
		isAdmitted: (path: string, scope?: PathMetadata["scope"]) => boolean;
	}): Map<string, { authority: "loaded" | ExtensionImportAuthority; baseDir: string; metadata?: PathMetadata }> {
		const { candidates, extensions, explicitLivePaths, hasPlan, isAdmitted } = options;
		const cwd = this.deps.getCwd();
		const targetPlans = new Map<
			string,
			{ authority: "loaded" | ExtensionImportAuthority; baseDir: string; metadata?: PathMetadata }
		>();
		for (const ext of extensions) {
			const retain = !hasPlan || ext.sourceInfo.source === "inline" || syntheticSourceName(ext.path) !== undefined;
			if (retain && isAdmitted(ext.path, ext.sourceInfo.scope)) {
				targetPlans.set(ext.path, { authority: "loaded", baseDir: ext.sourceInfo.baseDir ?? "" });
			}
		}
		for (const path of explicitLivePaths) {
			const scope = this.deps.getResourceLoader().getLoadedExtension(path)?.sourceInfo.scope ?? "temporary";
			if (isAdmitted(path, scope) && this.isExtensionPathAllowed(path, "explicit", cwd, scope)) {
				targetPlans.set(path, { authority: "explicit", baseDir: cwd });
			}
		}
		for (const { path, authority, baseDir, metadata } of candidates) {
			if (
				!targetPlans.has(path) &&
				isAdmitted(path, metadata?.scope) &&
				this.isExtensionPathAllowed(path, authority, baseDir, metadata?.scope)
			) {
				targetPlans.set(path, { authority, baseDir, metadata });
			}
		}
		return targetPlans;
	}

	/** Ordered active non-empty tool filter layers (`[settings, explicitSdk]`). */
	getToolProfileFilters(live = false): Required<ResourceProfileFilterSettings>[] {
		const base = live ? this.deriveToolProfileFilter() : this.deps.getToolProfileFilter();
		return [base, this.deps.getExplicitToolProfileFilter?.()].filter(
			(filter): filter is Required<ResourceProfileFilterSettings> =>
				Boolean(filter && (filter.allow.length > 0 || filter.block.length > 0)),
		);
	}

	isToolOrCommandAllowedByProfile(name: string, live = false): boolean {
		const allowedToolNames = this.deps.getAllowedToolNames();
		const excludedToolNames = this.deps.getExcludedToolNames();
		if (allowedToolNames && !allowedToolNames.has(name)) return false;
		if (excludedToolNames?.has(name)) return false;
		for (const filter of this.getToolProfileFilters(live)) {
			if (filter.allow.length > 0 && !matchesResourceProfilePattern(name, filter.allow)) return false;
			if (matchesResourceProfilePattern(name, filter.block)) return false;
		}
		return true;
	}

	private _hasToolOrCommandProfileGate(): boolean {
		return Boolean(
			this.deps.getAllowedToolNames() || this.deps.getExcludedToolNames() || this.getToolProfileFilters().length > 0,
		);
	}

	/** Decide whether a path has authority to cross the import boundary. Explicit owner loads may proceed without a profile, while discovery-driven loads require an active profile grant. User disables remain a hard stop for both paths. */
	isExtensionPathAllowed(
		extensionPath: string,
		authority: ExtensionImportAuthority,
		baseDir: string | readonly string[] = "",
		scope?: PathMetadata["scope"],
	): boolean {
		const agentDir = this.deps.getAgentDir?.();
		const effectiveBases =
			typeof baseDir === "string"
				? resolveResourceProfileBaseDirs(extensionPath, {
						scope,
						baseDir: baseDir || undefined,
						cwd: this.deps.getCwd(),
						agentDir,
					})
				: baseDir;
		return isExtensionPathAllowedForImport(
			this.deps.getSettingsManager(),
			extensionPath,
			authority,
			effectiveBases,
			undefined,
			{ scope, cwd: this.deps.getCwd(), agentDir },
		);
	}

	getRuntimeExtensionDenial(ext: Extension, explicitLivePaths?: ReadonlySet<string>): string | undefined {
		if (
			!isExtensionAllowedAtRuntime(
				this.deps.getSettingsManager(),
				ext,
				explicitLivePaths,
				this.deps.getCwd(),
				this.deps.getAgentDir?.(),
			)
		) {
			return `Extension is not allowed by the active resource profile: ${ext.path}`;
		}
		return undefined;
	}

	filterExtensionsForRuntime(extensions: Extension[], explicitLiveExtensionPaths?: ReadonlySet<string>): Extension[] {
		const settingsManager = this.deps.getSettingsManager();
		const cwd = this.deps.getCwd();
		const agentDir = this.deps.getAgentDir?.();
		const allowName = (name: string) => this.isToolOrCommandAllowedByProfile(name);
		this._inertExtensionWarnings = [];
		this._profileDeniedExtensionCount = 0;
		if (settingsManager.getActiveResourceProfileNames().length === 0) {
			if (settingsManager.hasExplicitActiveResourceProfileSelection()) {
				// An explicit profile selection that resolves to no active profile is a deliberate
				// deny-all — every extension is withheld by that choice.
				this._profileDeniedExtensionCount = extensions.length;
				return [];
			}
			// No profile in play: inline/SDK extensions and exact owner-approved CLI/live loads are the
			// only runtime authorities. Discovery alone must never promote an extension into executable code.
			// This baseline is not a profile denial, so it is not counted as withheld.
			const allowedExtensions = extensions.filter((extension) =>
				isExtensionAllowedAtRuntime(settingsManager, extension, explicitLiveExtensionPaths, cwd, agentDir),
			);
			if (this.getToolProfileFilters().length === 0) return allowedExtensions;
			return allowedExtensions.map((extension) => ({
				...extension,
				tools: createFilteredMapView(extension.tools, allowName),
				commands: createFilteredMapView(extension.commands, allowName),
			}));
		}
		const hasToolOrCommandGate = this._hasToolOrCommandProfileGate();
		const allowedExtensions = extensions.filter((extension) =>
			isExtensionAllowedAtRuntime(settingsManager, extension, explicitLiveExtensionPaths, cwd, agentDir),
		);
		this._profileDeniedExtensionCount = extensions.length - allowedExtensions.length;
		return allowedExtensions.map((extension) => {
			if (!hasToolOrCommandGate) return extension;
			const tools = createFilteredMapView(extension.tools, allowName);
			const commands = createFilteredMapView(extension.commands, allowName);
			// G12: an extension the profile ALLOWS whose every tool and command the tools filter
			// then denies loads and runs lifecycle hooks but is completely uninvocable — surface
			// it instead of presenting a "loaded" extension that silently does nothing.
			if (extension.tools.size + extension.commands.size > 0 && tools.size + commands.size === 0) {
				const name = extension.path.split(/[\\/]/).pop() ?? extension.path;
				this._inertExtensionWarnings.push(
					`extension "${name}" is loaded but fully inert: the active profile's tools filter denies all ${extension.tools.size} tool(s) and ${extension.commands.size} command(s) it contributes`,
				);
			}
			return { ...extension, tools, commands };
		});
	}

	/** /context observations for skills/prompts/extensions the active resource profile removed from listings — the analog of the withheld-AGENTS.md warning. Strict UAC makes these silently absent, so a lean profile's effect on the resource surface stays visible. Counts are profile-scoped (skills/prompts via the profile-independent discovery universe filtered by the live profile filter; extensions via the runtime filter's denied tally). Empty when nothing is withheld. Uses `isResourceDeniedByActiveProfile` (profile-only), not `isResourceAllowedByProfile` (which also folds in the user's own legacy `disabledResources` list): a plain user-disabled resource must never be misattributed to "the active resource profile" — that case is already surfaced by the G14 disable-wins warning. With no active profile at all, the helper always reports nothing denied, so this naturally stays silent (extensions keep their own runtime-filter-derived count, which is already correctly zero absent a profile). */
	profileDeniedResourceObservations(): string[] {
		const settingsManager = this.deps.getSettingsManager();
		const resourceLoader = this.deps.getResourceLoader();
		const cwd = this.deps.getCwd();
		const observations: string[] = [];
		const withheld = (kind: "skills" | "prompts", paths: string[]): number =>
			paths.filter((path) => settingsManager.isResourceDeniedByActiveProfile(kind, path, cwd)).length;

		const skillsWithheld = withheld("skills", resourceLoader.getDiscoverableSkillPaths());
		if (skillsWithheld > 0) {
			observations.push(
				`${skillsWithheld} skill(s) withheld by the active resource profile — grant the "skills" kind to restore them`,
			);
		}
		const promptsWithheld = withheld("prompts", resourceLoader.getDiscoverablePromptPaths());
		if (promptsWithheld > 0) {
			observations.push(
				`${promptsWithheld} prompt(s) withheld by the active resource profile — grant the "prompts" kind to restore them`,
			);
		}
		if (this._profileDeniedExtensionCount > 0) {
			observations.push(
				`${this._profileDeniedExtensionCount} extension(s) withheld by the active resource profile — grant the "extensions" kind to restore them`,
			);
		}
		return observations;
	}

	/** Re-resolve the active resource profile's model/thinking from current settings and apply it. Only acts when the profile actually binds model/thinking AND that field was not set by an explicit launch flag — so live profile edits apply on reload without clobbering an explicit --model/--thinking. A no-op for profiles that don't bind a model. */
	async reapplyActiveProfileModelSettings(assertCurrent?: () => void): Promise<void> {
		if (this.deps.isExplicitModel() && this.deps.isExplicitThinking()) return;
		const settingsManager = this.deps.getSettingsManager();
		const profileSettings = resolveProfileModelSettings(
			settingsManager,
			this.deps.getModelRegistry(),
			this.deps.getCwd(),
		);
		if (profileSettings.error) {
			throw new Error(`Profile model resolution error: ${profileSettings.error}`);
		}
		const mustRestoreBaseModel =
			!this.deps.isExplicitModel() && this._profileControlledModel && !profileSettings.model;
		const mustRestoreBaseThinking =
			!this.deps.isExplicitThinking() && this._profileControlledThinking && !profileSettings.thinkingLevel;
		const nextSettings = mustRestoreBaseModel
			? findInitialModel(settingsManager, this.deps.getModelRegistry())
			: profileSettings;
		if (nextSettings.error) throw new Error(nextSettings.error);
		const nextModel = nextSettings.model;
		assertCurrent?.();
		let modelChanged = false;
		if (!this.deps.isExplicitModel() && nextModel) {
			const current = this.deps.getAgent().state.model;
			const next = nextModel;
			if (!current || current.provider !== next.provider || current.id !== next.id) {
				// Mirror the startup/cycle path: apply the model directly (no auth gate, no settings
				// persist; recorded, and a metered one charged on the hosts' gates) so re-applying the
				// profile model behaves like initial resolution rather than a runtime model switch. No
				// model_select emit here — reload rebuilds the extension runtime and emits
				// session_start("reload") right after, and the UI re-renders from session.model.
				this.deps.applyModel(next);
				modelChanged = true;
			}
		}
		this._profileControlledModel = !this.deps.isExplicitModel() && Boolean(profileSettings.model);
		if (!this.deps.isExplicitThinking() && profileSettings.thinkingLevel) {
			this.deps.setThinkingLevel(profileSettings.thinkingLevel, assertCurrent);
		} else if (mustRestoreBaseThinking) {
			const active = this.deps.getAgent().state.model;
			this.deps.setThinkingLevel(
				active ? resolveModelThinkingLevel(active, settingsManager.getDefaultThinkingLevel()) : "off",
				assertCurrent,
			);
		} else if (modelChanged) {
			// A model-only situation switch still has to clamp the inherited/explicit level. This
			// prevents Sol/Terra Ultra from leaking into Luna or another model that stops at Max.
			this.deps.setThinkingLevel(this.deps.getAgent().state.thinkingLevel, assertCurrent);
		}
		this._profileControlledThinking = !this.deps.isExplicitThinking() && Boolean(profileSettings.thinkingLevel);
	}
}
