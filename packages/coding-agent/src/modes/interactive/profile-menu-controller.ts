/**
 * Resource-profile & external-source menu controller.
 *
 * Owns the /profiles command
 * and the resource-hub menu tree: active-profile selection, profile create/delete/persist, the
 * library (per-profile resource grants) editor, and external-source root management. It holds NO
 * state of its own — every profile/source fact lives in settingsManager / the profile registry /
 * the session resourceLoader — so it takes narrow deps (a live session accessor plus a UI callback
 * surface, including the editor-overlay-backed showSelector) rather than the whole InteractiveMode
 * instance.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Api, Model } from "@caupulican/pi-ai";
import type { SelectItem } from "@caupulican/pi-tui";
import { getAgentDir } from "../../config.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { resolveCliModel } from "../../core/model-resolver.ts";
import type { NormalizedProfile } from "../../core/profile-registry.ts";
import { resourceProfileSettingsChangedKinds } from "../../core/resource-profile-equality.ts";
import type {
	ResourceProfileKind,
	SettingsReloadSnapshot,
	ProfilePersistenceScope as WritableProfileScope,
} from "../../core/settings/settings-schema.ts";
import { validateSkillName } from "../../core/skills.ts";
import { ProfileResourceEditorComponent, resolveResourceEditPath } from "./components/profile-resource-editor.ts";
import { ProfileSelectorComponent, profileSourceLabel } from "./components/profile-selector.ts";
import { SelectSubmenu } from "./components/settings-selector.ts";
import { captureProfileFiles, restoreProfileFiles } from "./config-backup.ts";
import {
	confirmResourceChange,
	promptForTextInput,
	type TextInputSelectionHost,
} from "./interactive-selection-prompts.ts";
import type { LiveSessionServices } from "./live-session.ts";
import { profileResourceKinds } from "./profile-resource-kinds.ts";

type EditableProfile = NormalizedProfile | (Omit<NormalizedProfile, "source"> & { source?: undefined });

function sameProfileSource(profile: EditableProfile, other: NormalizedProfile | undefined): boolean {
	return (
		other !== undefined &&
		profile.name === other.name &&
		profile.source === other.source &&
		profile.sourcePath === other.sourcePath
	);
}

/** The scopes a profile can be written to; the scope's own id is the value the code saves with. */
const PROFILE_SCOPES = ["session", "directory", "project", "global"] as const;

/** Where a profile can be written, as the owner reads it. */
function profileScopeOptions(): SelectItem[] {
	const scopes = interfaceText().profilesScreen.menu.scopes;
	return PROFILE_SCOPES.map((scope) => ({
		value: scope,
		label: scopes[scope].label,
		description: scopes[scope].description,
	}));
}

interface ProfileDefinitionRollbackTarget {
	profileName: string;
	scope: WritableProfileScope;
	files?: { dir: string; snapshot: ReturnType<typeof captureProfileFiles> };
}

function profileRollbackTarget(profile: EditableProfile, scope: WritableProfileScope): ProfileDefinitionRollbackTarget {
	const dir = scope === "reusable-file" ? path.dirname(profile.sourcePath!) : undefined;
	return {
		profileName: profile.name,
		scope,
		files: dir ? { dir, snapshot: captureProfileFiles(dir) } : undefined,
	};
}

function profileSelectionItems(profiles: NormalizedProfile[]): SelectItem[] {
	return profiles.map((profile) => ({
		value: profile.name,
		label: profile.name,
		description: profile.description || profileSourceLabel(profile),
	}));
}

export interface ProfileMenuControllerUi extends TextInputSelectionHost {
	showStatus(message: string): void;
	showError(message: string): void;
	showWarning(message: string): void;
	requestRender(): void;
	readonly footerDataProvider: { setExtensionStatus(key: string, text: string | undefined): void };
	invalidateFooter(): void;
	updateEditorBorderColor(): void;
	openEditorForPath(filePath: string): Promise<boolean>;
	handleReloadCommand(): Promise<boolean>;
	maybeWarnAboutAnthropicSubscriptionAuth(model?: Model<Api>): void;
	checkDaxnutsEasterEgg(model: { provider: string; id: string }): void;
	showSettingsSelector(): void;
	getAutoLearnModelOptions(): SelectItem[];
}

export interface ProfileMenuControllerDeps extends LiveSessionServices {
	ui: ProfileMenuControllerUi;
}

export class ProfileMenuController {
	private readonly deps: ProfileMenuControllerDeps;

	constructor(deps: ProfileMenuControllerDeps) {
		this.deps = deps;
	}

	private get ui(): ProfileMenuControllerUi {
		return this.deps.ui;
	}

	private profileChoices(writableOnly = false) {
		const registry = this.deps.getSettingsManager().getProfileRegistry();
		const profiles = registry
			.listProfiles()
			.filter((profile) => !writableOnly || this.writableProfileScope(profile) !== undefined);
		const activeNames = registry.active.map(({ ref, profile }) =>
			profile && profiles.includes(profile) ? profile.name : ref,
		);
		return { profiles, activeNames };
	}

	private readonly returnToSettings = (): void => {
		this.ui.showSettingsSelector();
	};

	/** Restore the editor before the chosen action can open its next selector. */
	private showProfileMenu(
		title: string,
		description: string,
		items: SelectItem[],
		current: string,
		select: (value: string) => void,
		cancel = this.returnToSettings,
		onSuperseded?: () => void,
	): void {
		this.ui.showSelector((done) => {
			const selector = new SelectSubmenu(
				title,
				description,
				items,
				current,
				(value) => {
					done();
					select(value);
				},
				() => {
					done();
					cancel();
				},
			);
			return { component: selector, focus: selector.getSelectList(), onSuperseded };
		});
	}

	async handleResourcesHubAction(action: string): Promise<void> {
		switch (action) {
			case "nudge-add-source":
				void this.addExternalResourceRootFlow().then(this.returnToSettings);
				break;
			case "active-profile":
				void this.openActiveProfileSelector();
				break;
			case "manage-library":
				void this.openLibraryManagerFlow();
				break;
			case "manage-profiles":
				void this.openManageProfilesFlow();
				break;
			case "sources":
				void this.openSourcesManagerFlow();
				break;
		}
	}

	private async openActiveProfileSelector(): Promise<void> {
		const { profiles, activeNames } = this.profileChoices();

		const text = interfaceText().profilesScreen.menu;
		const options = [
			{ value: "(none)", label: text.noneLabel, description: text.noActiveProfile },
			...profileSelectionItems(profiles),
		];

		this.showProfileMenu(text.activeTitle, text.activeDescription, options, activeNames[0] || "(none)", (value) => {
			void this.applyProfile(value === "(none)" ? "" : value).then(this.returnToSettings);
		});
	}

	private async openManageProfilesFlow(): Promise<void> {
		const { profiles, activeNames } = this.profileChoices();

		const text = interfaceText().profilesScreen.menu;
		const options = [
			{
				value: "create",
				label: text.createProfile.label,
				description: text.createProfile.description,
			},
		];

		if (profiles.length > 0) {
			options.push({
				value: "edit-model",
				label: text.editModel.label,
				description: text.editModel.description,
			});
		}

		if (activeNames.length > 0) {
			options.push({
				value: "persist",
				label: text.persistTo.label,
				description: text.persistTo.description,
			});
		}

		if (profiles.length > 0) {
			options.push({
				value: "delete",
				label: text.deleteProfile.label,
				description: text.deleteProfile.description,
			});
		}

		this.showProfileMenu(text.manageTitle, text.manageDescription, options, "", (value) => {
			if (value === "create") void this.createProfileFlow().then(this.returnToSettings);
			else if (value === "edit-model") this.openEditProfileModelSelector();
			else if (value === "persist") void this.openPersistProfileSelector();
			else if (value === "delete") void this.openProfileSelector("delete");
		});
	}

	private writableProfileScope(profile: NormalizedProfile): WritableProfileScope | undefined {
		switch (profile.source) {
			case "inline":
				return "session";
			case "directory-overlay":
				return "directory";
			case "project-settings":
				return "project";
			case "global-settings":
				return "global";
			case "profile-file":
				try {
					return profile.sourcePath === this.deps.getSettingsManager().getProfileFilePath(profile.name) &&
						fs.lstatSync(profile.sourcePath).isFile()
						? "reusable-file"
						: undefined;
				} catch {
					return undefined;
				}
			case "embedded":
			case "external-settings":
				return undefined;
		}
	}

	private openEditProfileModelSelector(): void {
		const { profiles, activeNames } = this.profileChoices(true);
		if (profiles.length === 0) {
			this.ui.showStatus(interfaceText().profilesScreen.menu.noWritable);
			return;
		}
		const active = new Set(activeNames);
		const initialValue = profiles.find((profile) => active.has(profile.name))?.name ?? profiles[0].name;
		const text = interfaceText().profilesScreen.menu;
		const items = profiles.map((profile) => ({
			value: profile.name,
			label: profile.name,
			description: text.profileItemDescription(
				profile.model ? text.pinned(profile.model) : text.inherits,
				profile.description || profileSourceLabel(profile),
			),
		}));

		this.showProfileMenu(
			text.editModelTitle,
			text.editModelDescription,
			items,
			initialValue,
			(profileName) => void this.editProfileModel(profileName),
			() => void this.openManageProfilesFlow(),
		);
	}

	private async editProfileModel(profileName: string): Promise<void> {
		const text = interfaceText().profilesScreen.menu;
		const profile = this.deps.getSettingsManager().getProfileRegistry().getProfile(profileName);
		if (!profile) {
			this.ui.showError(text.profileGone(profileName));
			return;
		}
		const scope = this.writableProfileScope(profile);
		if (!scope) {
			this.ui.showError(text.profileReadOnly(profileName, profileSourceLabel(profile)));
			return;
		}
		const selectedModel = await this.selectProfileModel(profile.model);
		if (selectedModel === undefined) {
			void this.openManageProfilesFlow();
			return;
		}
		const model = selectedModel ?? undefined;
		if (model === profile.model) {
			this.ui.showStatus(text.modelUnchanged(profileName));
			return;
		}
		await this.saveProfileResources({ ...profile, model }, profile.resources, scope, true);
	}

	private async openPersistProfileSelector(): Promise<void> {
		const text = interfaceText().profilesScreen.menu;
		this.showProfileMenu(
			text.persistTitle,
			text.persistDescription,
			profileScopeOptions(),
			"directory",
			(value) => {
				this.persistActiveProfile(value as "session" | "directory" | "project" | "global");
				this.returnToSettings();
			},
			() => void this.openManageProfilesFlow(),
		);
	}

	private async openProfileSelector(action: "delete" | "library"): Promise<void> {
		const editableProfiles = profileSelectionItems(this.profileChoices().profiles);
		const text = interfaceText().profilesScreen.menu;
		if (action === "library" && editableProfiles.length === 0) {
			this.ui.showWarning(text.noExisting);
			void this.createProfileFlow(true);
			return;
		}

		this.showProfileMenu(
			action === "delete" ? text.deleteTitle : text.selectTitle,
			action === "delete" ? text.deleteDescription : text.selectDescription,
			editableProfiles,
			"",
			(value) => {
				if (action === "library") void this.applyProfile(value, true);
				else void this.deleteProfileFromSource(value).then(this.returnToSettings);
			},
			() => {
				if (action === "library") void this.openLibraryManagerFlow();
				else void this.openManageProfilesFlow();
			},
		);
	}

	private async openSourcesManagerFlow(): Promise<void> {
		const externalRoots = this.deps.getSettingsManager().getExternalResourceRoots();
		const trustedRoots = this.deps.getSettingsManager().getTrustedResourceRoots();
		const text = interfaceText().profilesScreen.menu;

		const options = [
			{
				value: "add",
				label: text.addRoot.label,
				description: text.addRoot.description,
			},
		];

		for (const r of externalRoots) {
			const isTrusted = trustedRoots.includes(r);
			options.push({
				value: `remove:${r}`,
				label: text.removeRoot(r),
				description: isTrusted ? text.trustedRoot : text.untrustedRoot,
			});
		}

		this.showProfileMenu(text.sourcesTitle, text.sourcesDescription, options, "", (value) => {
			if (value === "add") void this.addExternalResourceRootFlow().then(this.returnToSettings);
			else if (value.startsWith("remove:")) {
				const root = value.slice("remove:".length);
				void this.removeExternalResourceRootFlow(root).then(this.returnToSettings);
			}
		});
	}

	private async openLibraryManagerFlow(): Promise<void> {
		const activeName = this.deps.getSettingsManager().getActiveResourceProfileNames()[0];

		const text = interfaceText().profilesScreen.menu;
		if (!activeName || activeName === "(none)") {
			this.showProfileMenu(
				text.noActiveTitle,
				text.noActiveDescription,
				[
					{ value: "select", label: text.selectExisting.label, description: text.selectExisting.description },
					{ value: "create", label: text.createNew.label, description: text.createNew.description },
				],
				"select",
				(value) => {
					if (value === "create") void this.createProfileFlow(true);
					else void this.openProfileSelector("library");
				},
			);
			return;
		}

		await this.openLibraryEditorForProfile(activeName);
	}

	private async editProfileResource(
		id: string,
		pathValue: string,
		kind: ResourceProfileKind,
		reopen: () => void,
	): Promise<void> {
		const resolvedEditPath = resolveResourceEditPath(id, pathValue, kind);
		if (!resolvedEditPath) {
			this.ui.showWarning(interfaceText().profilesScreen.menu.noEditablePath(id, kind));
			reopen();
			return;
		}
		if (!fs.existsSync(resolvedEditPath)) {
			this.ui.showError(interfaceText().profilesScreen.menu.pathMissing(id, resolvedEditPath));
			reopen();
			return;
		}
		await this.ui.openEditorForPath(resolvedEditPath);
		await this.ui.handleReloadCommand();
		reopen();
	}

	private async openLibraryEditorForProfile(
		source: string | EditableProfile,
		requestedScope?: WritableProfileScope,
	): Promise<void> {
		const creating = typeof source !== "string";
		let profile: EditableProfile;
		let scope: WritableProfileScope;
		if (creating) {
			profile = source;
			scope = "reusable-file";
		} else {
			const saved = this.deps.getSettingsManager().resolveProfileRef(source);
			const text = interfaceText().profilesScreen.menu;
			if (!saved) return this.ui.showError(text.profileNotFound(source));
			const writable = this.writableProfileScope(saved);
			if (!writable && saved.source === "profile-file") {
				return this.ui.showError(text.profileReadOnly(saved.name, profileSourceLabel(saved)));
			}
			profile = saved;
			scope = requestedScope ?? writable ?? (saved.source === "embedded" ? "directory" : "global");
		}
		const kinds = await profileResourceKinds(this.deps.getSession());
		this.ui.showSelector((done) => {
			const editor = new ProfileResourceEditorComponent({
				profileName: profile.name,
				profileScope: scope,
				initialResources: profile.resources,
				kinds,
				cwd: this.deps.getSessionManager().getCwd(),
				agentDir: getAgentDir(),
				externalResourceRoots: this.deps.getSettingsManager().getExternalResourceRoots(),
				onSave: (resources) => {
					done();
					void this.saveProfileResources(profile, resources, scope);
				},
				onCancel: () => {
					done();
					if (creating) this.ui.requestRender();
					else void this.openLibraryManagerFlow();
				},
				onScopeChange: creating
					? undefined
					: () => {
							done();
							void this.promptScopeChangeForProfile(source, scope);
						},
				onEdit: async (id, pathValue, kind) => {
					done();
					await this.editProfileResource(id, pathValue, kind, () => {
						void this.openLibraryEditorForProfile(source, requestedScope);
					});
				},
			});
			return { component: editor, focus: editor };
		});
	}

	private async saveProfileResources(
		profile: EditableProfile,
		resources: EditableProfile["resources"],
		scope: WritableProfileScope,
		runtimeMetadataChanged = false,
	): Promise<void> {
		const definition = {
			name: profile.name,
			description: profile.description,
			model: profile.model,
			thinking: profile.thinking,
			modelRouter: profile.modelRouter,
			soul: profile.soul,
			resources,
		};
		const sourceScope = profile.source && this.writableProfileScope(profile);
		if (scope === "reusable-file" && profile.source && sourceScope !== scope) {
			return this.ui.showError(
				interfaceText().profilesScreen.menu.profileReadOnly(profile.name, profileSourceLabel(profile)),
			);
		}
		const active = profile.source ? this.deps.getSettingsManager().getProfileRegistry().active : [];
		// Explicit paths ignore copies saved to other persistent scopes.
		const matches = (entry: (typeof active)[number]) =>
			(entry.ref === profile.name || scope === "reusable-file" || scope === "session") &&
			sameProfileSource(profile, entry.profile);
		// A file and a different active name winner cannot share the same validation overlay.
		if (active.some((entry) => entry.ref === profile.name && !matches(entry))) {
			return this.ui.showError(interfaceText().profilesScreen.menu.activeConflict(profile.name));
		}
		if (
			!active.some(matches) ||
			(!runtimeMetadataChanged &&
				sourceScope === scope &&
				resourceProfileSettingsChangedKinds(profile.resources, resources).size === 0)
		) {
			try {
				this.deps.getSettingsManager().setProfileDefinition(profile.name, definition, scope);
				this.ui.showStatus(interfaceText().profilesScreen.menu.savedTo(profile.name, scope));
				this.ui.requestRender();
			} catch (error) {
				this.ui.showError(error instanceof Error ? error.message : String(error));
			}
			return;
		}

		const settingsSnapshot = this.deps.getSettingsManager().createReloadSnapshot();
		const rollback = profileRollbackTarget(profile, scope);
		let stagedRuntimeApplied = false;
		try {
			// Validate the edited authority surface as a session overlay first. Persistent scopes are
			// written only after the complete runtime generation passes its reload doctor.
			this.deps.getSettingsManager().setProfileDefinition(profile.name, definition, "session");
			// File refs bypass inline overlays. Use the staged name only for the matching source,
			// then restore the original refs after promotion or on a declined reload.
			if (active.some((entry) => matches(entry) && entry.ref !== profile.name)) {
				this.deps
					.getSettingsManager()
					.setRuntimeResourceProfiles(active.map((entry) => (matches(entry) ? profile.name : entry.ref)));
			}
			if (!(await this.reloadStagedProfile(settingsSnapshot))) return;
			stagedRuntimeApplied = true;

			if (scope !== "session") {
				this.deps.getSettingsManager().setProfileDefinition(profile.name, definition, scope);
				await this.deps.getSettingsManager().flush();
				// Drop the validation-only inline winner, then refresh the registry from the now-validated
				// persistent definition. The live runtime already represents the same profile definition.
				this.deps.getSettingsManager().restoreReloadSnapshot(settingsSnapshot);
				await this.deps.getSettingsManager().reload();
			}

			this.refreshProfileFooter();
			this.ui.showStatus(interfaceText().profilesScreen.menu.savedTo(profile.name, scope));
		} catch (error) {
			await this.reportProfileMutationFailure(error, settingsSnapshot, stagedRuntimeApplied, rollback);
		}
	}

	private async rollbackValidatedProfileMutation(
		settingsSnapshot: SettingsReloadSnapshot,
		definition?: ProfileDefinitionRollbackTarget,
	): Promise<unknown> {
		const errors: string[] = [];
		try {
			if (definition?.scope === "reusable-file") {
				const { dir, snapshot } = definition.files!;
				restoreProfileFiles(dir, snapshot);
			} else if (definition && definition.scope !== "session") {
				this.deps
					.getSettingsManager()
					.restoreProfileDefinitionFromReloadSnapshot(definition.profileName, definition.scope, settingsSnapshot);
			}
			const global = settingsSnapshot.globalSettings;
			this.deps.getSettingsManager().replaceGlobalResourceProfileConfiguration({
				resourceProfiles: global.resourceProfiles,
				activeResourceProfile: global.activeResourceProfile,
				activeResourceProfiles: global.activeResourceProfiles,
				externalResourceRoots: global.externalResourceRoots,
				trustedResourceRoots: global.trustedResourceRoots,
			});
			await this.deps.getSettingsManager().flush();
		} catch (error) {
			errors.push(
				interfaceText().profilesScreen.menu.rollbackPersistence(
					error instanceof Error ? error.message : String(error),
				),
			);
		}
		this.deps.getSettingsManager().restoreReloadSnapshot(settingsSnapshot);
		try {
			if (!(await this.ui.handleReloadCommand())) {
				errors.push(interfaceText().profilesScreen.menu.rollbackRuntimeUnrestored);
			}
		} catch (error) {
			errors.push(
				interfaceText().profilesScreen.menu.rollbackRuntime(error instanceof Error ? error.message : String(error)),
			);
		}
		return errors.length > 0 ? new Error(errors.join("; ")) : undefined;
	}

	private async reportProfileMutationFailure(
		error: unknown,
		settingsSnapshot: SettingsReloadSnapshot,
		runtimeWasApplied: boolean,
		definition?: ProfileDefinitionRollbackTarget,
		restoreAdditional?: () => void,
	): Promise<void> {
		const rollbackError = runtimeWasApplied
			? await this.rollbackValidatedProfileMutation(settingsSnapshot, definition)
			: undefined;
		if (!runtimeWasApplied) this.deps.getSettingsManager().restoreReloadSnapshot(settingsSnapshot);
		restoreAdditional?.();
		const message = error instanceof Error ? error.message : String(error);
		this.ui.showError(
			rollbackError
				? interfaceText().profilesScreen.menu.rollbackFailed(
						message,
						rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
					)
				: message,
		);
	}

	private async promptScopeChangeForProfile(profileName: string, currentScope: WritableProfileScope): Promise<void> {
		const text = interfaceText().profilesScreen.menu;
		this.showProfileMenu(
			text.scopeTitle,
			text.scopeDescription(profileName),
			profileScopeOptions(),
			currentScope,
			(value) => void this.openLibraryEditorForProfile(profileName, value as WritableProfileScope),
			() => void this.openLibraryEditorForProfile(profileName, currentScope),
		);
	}

	async handleProfilesCommand(profileName?: string): Promise<void> {
		if (profileName) {
			await this.applyProfile(profileName);
			return;
		}

		const { profiles, activeNames } = this.profileChoices();
		if (profiles.length === 0) {
			this.ui.showWarning(interfaceText().profilesScreen.menu.noProfiles);
			return;
		}

		this.ui.showSelector((done) => {
			const selector = new ProfileSelectorComponent(
				profiles,
				activeNames,
				(profile) => {
					done();
					void this.applyProfile(profile);
				},
				() => {
					done();
					this.ui.requestRender();
				},
			);
			return { component: selector, focus: selector.getSelectList() };
		});
	}

	private async reloadStagedProfile(snapshot: SettingsReloadSnapshot): Promise<boolean> {
		if (await this.ui.handleReloadCommand()) return true;
		this.deps.getSettingsManager().restoreReloadSnapshot(snapshot);
		return false;
	}

	private refreshProfileFooter(
		name = this.deps.getSettingsManager().getActiveResourceProfileNames()[0] ?? "(none)",
	): string {
		this.ui.footerDataProvider.setExtensionStatus("profile", name);
		this.ui.invalidateFooter();
		this.ui.updateEditorBorderColor();
		return name;
	}

	/** Commit only after the complete runtime generation has passed its reload doctor. */
	private async commitProfileSelection(ref?: string): Promise<void> {
		this.deps.getSettingsManager().setActiveProfile(ref, "global");
		await this.deps.getSettingsManager().flush();
		const manager = this.deps.getSessionManager();
		const profiles = ref === undefined ? [] : [ref];
		await manager.queueMutation(() => manager.appendCustomEntry("pi.activeResourceProfiles", { profiles }));
	}

	private async applyProfile(profileName: string, editAfterActivation = false): Promise<void> {
		const name = profileName.trim();
		let profile: NormalizedProfile | undefined;
		if (name && !["none", "(none)"].includes(name.toLowerCase())) {
			profile = this.deps.getSettingsManager().resolveProfileRef(name);
			if (!profile) {
				this.ui.showError(interfaceText().profilesScreen.menu.profileNotFound(profileName));
				return;
			}
		}

		const settingsSnapshot = this.deps.getSettingsManager().createReloadSnapshot();
		const modelRegistrySnapshot = profile?.model ? this.deps.getModelRegistry().createReloadSnapshot() : undefined;
		let stagedRuntimeApplied = false;
		try {
			let requestedModel: Model<Api> | undefined;
			if (profile?.model) {
				this.deps.getModelRegistry().refresh();
				const resolved = resolveCliModel({ cliModel: profile.model, modelRegistry: this.deps.getModelRegistry() });
				// The profile may grant an extension that contributes this model. The current generation
				// cannot validate that case; the atomic reload binds new providers before authoritative
				// profile resolution and rolls back if the model is still unresolved.
				if (!resolved.error && resolved.warning) {
					this.ui.showWarning(resolved.warning);
				}
				if (!resolved.error) requestedModel = resolved.model;
			}

			// Stage the complete situation in memory. Runtime reload applies model/thinking, resource
			// grants, extensions, skills, prompts, and soul together; explicit launch overrides still win.
			this.deps.getSettingsManager().setRuntimeResourceProfiles(profile ? [name] : []);
			if (!(await this.reloadStagedProfile(settingsSnapshot))) {
				if (modelRegistrySnapshot) this.deps.getModelRegistry().restoreReloadSnapshot(modelRegistrySnapshot);
				return;
			}
			stagedRuntimeApplied = true;
			await this.commitProfileSelection(profile ? name : undefined);
			const active = this.refreshProfileFooter(profile?.name);
			this.ui.showStatus(interfaceText().profilesScreen.menu.profileStatus(active));
			const currentModel = requestedModel && this.deps.getSession().model;
			if (
				requestedModel &&
				currentModel?.provider === requestedModel.provider &&
				currentModel.id === requestedModel.id
			) {
				void this.ui.maybeWarnAboutAnthropicSubscriptionAuth(requestedModel);
				this.ui.checkDaxnutsEasterEgg(requestedModel);
			}
		} catch (error) {
			await this.reportProfileMutationFailure(error, settingsSnapshot, stagedRuntimeApplied, undefined, () => {
				if (modelRegistrySnapshot) this.deps.getModelRegistry().restoreReloadSnapshot(modelRegistrySnapshot);
			});
			return;
		}
		if (editAfterActivation && profile) {
			try {
				await this.openLibraryEditorForProfile(name);
			} catch (error) {
				this.ui.showError(error instanceof Error ? error.message : String(error));
			}
		}
	}

	private async createProfileFlow(activate = false): Promise<void> {
		const text = interfaceText().profilesScreen.menu;
		const settings = this.deps.getSettingsManager();
		for (;;) {
			const input = await promptForTextInput(this.ui, text.createTitle, text.createPlaceholder);
			if (input === undefined) break;
			const name = input.trim();
			if (!name) {
				if (activate) {
					this.ui.showWarning(text.nameEmpty);
					break;
				}
				this.ui.showError(text.nameEmpty);
				continue;
			}
			const errors = validateSkillName(name);
			if (errors.length || settings.getProfileRegistry().getProfile(name)) {
				this.ui.showError(errors.length ? text.invalidName(errors.join(", ")) : text.alreadyExists(name));
				continue;
			}
			const model = await this.selectProfileModel();
			if (model === undefined) break;
			const draft = { name, model: model ?? undefined, resources: {} };
			if (!activate) return this.openLibraryEditorForProfile(draft);
			try {
				settings.setProfileDefinition(name, draft, "reusable-file");
				await this.applyProfile(name, true);
			} catch (error) {
				this.ui.showError(error instanceof Error ? error.message : String(error));
			}
			return;
		}
		if (activate) await this.openLibraryManagerFlow();
		else this.ui.requestRender();
	}

	private async selectProfileModel(profileModel?: string): Promise<string | null | undefined> {
		const text = interfaceText().profilesScreen.menu;
		// The value the code keeps for "no model pinned"; only its label comes from the catalogue.
		const inheritValue = text.inheritValue;
		const availableModelOptions = [...this.ui.getAutoLearnModelOptions()];
		if (profileModel && !availableModelOptions.some((option) => option.value === profileModel)) {
			availableModelOptions.unshift({
				value: profileModel,
				label: profileModel,
				description: text.unavailableModelDescription,
			});
		}
		const modelOptions = [
			{
				value: inheritValue,
				label: text.inherit.label,
				description: text.inherit.description,
			},
			...availableModelOptions,
		];

		return await new Promise<string | null | undefined>((resolve) => {
			const cancel = () => resolve(undefined);
			this.showProfileMenu(
				text.profileModelTitle,
				text.profileModelDescription,
				modelOptions,
				profileModel ?? inheritValue,
				(value) => resolve(value === inheritValue ? null : value),
				cancel,
				cancel,
			);
		});
	}

	private persistActiveProfile(scope: "session" | "directory" | "project" | "global"): void {
		const text = interfaceText().profilesScreen.menu;
		const active = this.deps.getSettingsManager().getActiveResourceProfileNames()[0];
		if (!active) {
			this.ui.showError(text.noActiveToPersist);
			return;
		}
		try {
			this.deps.getSettingsManager().setActiveProfile(active, scope);
			this.ui.showStatus(text.persisted(active, scope));
		} catch (error) {
			this.ui.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async deleteProfileFromSource(profileName: string): Promise<void> {
		const text = interfaceText().profilesScreen.menu;
		const registry = this.deps.getSettingsManager().getProfileRegistry();
		const profile = registry.getProfile(profileName);
		if (!profile) {
			this.ui.showError(text.profileNotFound(profileName));
			return;
		}
		const scope = this.writableProfileScope(profile);
		if (!scope) {
			const location = profile.sourcePath ? ` at ${profile.sourcePath}` : "";
			this.ui.showError(text.readOnlySource(profileName, profileSourceLabel(profile), location));
			return;
		}
		const wasActive = registry.active.some((entry) => entry.profile === profile);
		const settingsSnapshot = this.deps.getSettingsManager().createReloadSnapshot();
		const rollback = profileRollbackTarget(profile, scope);
		let switchedToNone = false;
		try {
			if (wasActive) {
				// Stage an explicit empty runtime selection while the definition is still intact. The
				// full reload can now remove the profile's extensions, tools, providers, model, and
				// memory generation atomically. Persisting the deletion is deliberately deferred until
				// that generation passes its doctor, so a failed reload has no on-disk deletion to undo.
				this.deps.getSettingsManager().setRuntimeResourceProfiles([]);
				if (!(await this.reloadStagedProfile(settingsSnapshot))) return;
				switchedToNone = true;
			}

			this.deps.getSettingsManager().deleteProfile(profileName, scope);
			const remaining = this.deps.getSettingsManager().getProfileRegistry().getProfile(profileName);
			if (sameProfileSource(profile, remaining)) {
				throw new Error(text.notRemoved(profileName, profile.source));
			}
			if (wasActive) {
				await this.commitProfileSelection();
				this.refreshProfileFooter("(none)");
			}
			this.ui.showStatus(text.deleted(profileName, scope));
		} catch (error) {
			await this.reportProfileMutationFailure(error, settingsSnapshot, switchedToNone, rollback);
		}
	}

	private async addExternalResourceRootFlow(): Promise<void> {
		const text = interfaceText().profilesScreen.menu;
		const rootPath = await promptForTextInput(this.ui, text.addRootTitle, text.addRootPlaceholder);

		if (rootPath === undefined) {
			this.ui.requestRender();
			return;
		}

		const trimmed = rootPath.trim();
		if (!trimmed) {
			this.ui.showError(text.pathEmpty);
			return;
		}

		const canonical = this.deps.getSettingsManager().canonicalizePath(trimmed);
		if (!canonical) {
			this.ui.showError(text.invalidPath(trimmed));
			return;
		}

		const trust = await confirmResourceChange(this.ui, {
			title: text.trustTitle,
			description: text.trustDescription,
			acceptDescription: text.trustAccept,
			rejectDescription: text.trustReject,
		});

		if (!trust) {
			this.ui.showStatus(text.trustAborted);
			return;
		}

		try {
			const currentRoots = this.deps.getSettingsManager().getExternalResourceRoots();
			if (!currentRoots.includes(canonical)) {
				this.deps.getSettingsManager().setExternalResourceRoots([...currentRoots, canonical], "global");
			}
			this.deps.getSettingsManager().addTrustedResourceRoot(canonical, "global");
			this.ui.showStatus(text.rootAdded(canonical));
			await this.ui.handleReloadCommand();
		} catch (error) {
			this.ui.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async removeExternalResourceRootFlow(root: string): Promise<void> {
		try {
			const currentRoots = this.deps.getSettingsManager().getExternalResourceRoots();
			const currentTrusted = this.deps.getSettingsManager().getTrustedResourceRoots();

			const newRoots = currentRoots.filter((r) => r !== root);
			const newTrusted = currentTrusted.filter((r) => r !== root);

			this.deps.getSettingsManager().setExternalResourceRoots(newRoots, "global");
			this.deps.getSettingsManager().setTrustedResourceRoots(newTrusted, "global");

			this.ui.showStatus(interfaceText().profilesScreen.menu.rootRemoved(root));
			await this.ui.handleReloadCommand();
		} catch (error) {
			this.ui.showError(error instanceof Error ? error.message : String(error));
		}
	}
}
