import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { mergeResourceProfileSettings } from "./settings/resource-profile-blocks.ts";
import {
	isRelativeProfilePath,
	normalizeActiveResourceProfiles,
	normalizeProfileDefinition,
} from "./settings/settings-rules.ts";
import type { ProfileDefinitionInput, ResourceProfileSettings, Settings } from "./settings/settings-schema.ts";
import { RESOURCE_PROFILE_KINDS } from "./settings/settings-schema.ts";
import { validateSkillName } from "./skills.ts";
import { isRecordObject } from "./util/value-guards.ts";

export type ProfileSource =
	| "global-settings"
	| "project-settings"
	| "external-settings"
	| "profile-file"
	| "directory-overlay"
	| "inline"
	| "embedded"
	| "bundle";

export interface NormalizedProfile extends ProfileDefinitionInput {
	name: string;
	source: ProfileSource;
	sourcePath?: string;
	baseDir?: string;
}

export interface ProfileRegistryDiagnostic {
	source: ProfileSource;
	path?: string;
	message: string;
}

export interface ProfileRegistryOptions {
	globalSettings: Settings;
	projectSettings: Settings;
	directoryProfileSettings: Settings;
	inlineResourceProfileDefinitions: Record<string, ProfileDefinitionInput>;
	discoveredResourceProfileDefinitions: Record<string, ResourceProfileSettings>;
	profilesDir?: string;
	external: ReturnType<typeof readExternalProfiles>;
	names: string[];
	cwd: string;
}

/** Name of the built-in, always-available profile that enables every discovered resource. */
export const ALL_ACTIVE_PROFILE_NAME = "all-active";

function buildAllActiveResources(): ResourceProfileSettings {
	const resources: ResourceProfileSettings = {};
	for (const kind of RESOURCE_PROFILE_KINDS) {
		resources[kind] = { allow: ["*"] };
	}
	return resources;
}

/**
 * The built-in "all-active" profile. Registered as the weakest candidate in the registry so any user-defined profile of the same name overrides it.
 */
export const ALL_ACTIVE_BUILTIN_PROFILE: NormalizedProfile = {
	name: ALL_ACTIVE_PROFILE_NAME,
	description: "Everything on: all discovered extensions, skills, prompts, themes, agents, and tools",
	resources: buildAllActiveResources(),
	source: "embedded",
};

function readProfileJson(path: string): unknown {
	return statSync(path).isFile() ? JSON.parse(stripBom(readFileSync(path, "utf8"))) : undefined;
}

/** Read only roots admitted by the settings manager. One file supplies both selection and definitions. */
export function readExternalProfiles(roots: string[]) {
	const active = new Set<string>();
	const sources = roots.map((root) => {
		const sourcePath = join(root, "settings.json");
		try {
			const settings = readProfileJson(sourcePath) as Settings | undefined;
			if (settings) {
				for (const name of normalizeActiveResourceProfiles(settings)) active.add(name);
				return { root, sourcePath, settings };
			}
		} catch {
			/* External settings are optional. Independent profile files remain available. */
		}
		return { root, sourcePath, settings: undefined };
	});
	return { sources, names: [...active] };
}

function normalizeWrapperProfile(
	value: unknown,
	source: ProfileSource,
	fallbackName: string,
	sourcePath?: string,
): NormalizedProfile {
	const baseDir = sourcePath ? dirname(sourcePath) : undefined;
	const definition = normalizeProfileDefinition(value, fallbackName, "resourceProfile", baseDir);
	const errors = validateSkillName(definition.name);
	if (errors.length) throw new Error(`invalid profile name "${definition.name}": ${errors.join(", ")}`);
	return { ...definition, source, sourcePath, baseDir };
}

function settingsProfiles(
	definitions: Settings["resourceProfiles"],
	source: ProfileSource,
	sourcePath?: string,
): NormalizedProfile[] {
	const profiles: NormalizedProfile[] = [];
	for (const [name, definition] of Object.entries(definitions ?? {})) {
		if (validateSkillName(name).length) continue;
		if (source !== "embedded" && isRecordObject(definition) && Object.hasOwn(definition, "resources")) {
			profiles.push(normalizeWrapperProfile({ ...definition, name }, source, name, sourcePath));
		} else {
			profiles.push({
				name,
				resources: mergeResourceProfileSettings(undefined, definition as ResourceProfileSettings),
				source,
				sourcePath,
				baseDir: sourcePath ? dirname(sourcePath) : undefined,
			});
		}
	}
	return profiles;
}

/** One settings refresh owns one registry. Diagnostics, active references and listings see the same files. */
export class ProfileRegistry {
	readonly active: readonly { ref: string; profile: NormalizedProfile | undefined }[];
	private readonly diagnostics: ProfileRegistryDiagnostic[] = [];
	private readonly winners = new Map<string, NormalizedProfile>();
	private readonly files = new Map<string, NormalizedProfile | undefined>();

	constructor(options: ProfileRegistryOptions) {
		// Read strongest to weakest. Within a layer the first root and then the first sorted filename win.
		const add = (profile: NormalizedProfile) => {
			if (!this.winners.has(profile.name)) this.winners.set(profile.name, profile);
		};
		for (const [name, definition] of Object.entries(options.inlineResourceProfileDefinitions)) {
			try {
				add(normalizeWrapperProfile({ ...definition, name }, "inline", name));
			} catch {
				/* Inline definitions are validated by SettingsManager. */
			}
		}
		settingsProfiles(options.directoryProfileSettings.resourceProfiles, "directory-overlay").forEach(add);
		settingsProfiles(options.projectSettings.resourceProfiles, "project-settings").forEach(add);
		const dirs = options.external.sources.map(({ root }) => join(root, "profiles"));
		if (options.profilesDir) dirs.unshift(options.profilesDir);
		for (const dir of dirs) {
			if (!existsSync(dir)) continue;
			try {
				for (const entry of readdirSync(dir)
					.filter((name) => name.endsWith(".json"))
					.sort()) {
					const profile = this.loadProfileFile(join(dir, entry));
					if (profile) add(profile);
				}
			} catch (error) {
				this.diagnostics.push({ source: "profile-file", path: dir, message: String(error) });
			}
		}
		for (const { settings, sourcePath } of options.external.sources) {
			if (!settings) continue;
			try {
				settingsProfiles(settings.resourceProfiles, "external-settings", resolve(sourcePath)).forEach(add);
			} catch {
				/* Ignore malformed external definitions as a set, preserving unresolved selections. */
			}
		}
		settingsProfiles(options.globalSettings.resourceProfiles, "global-settings").forEach(add);
		settingsProfiles(options.discoveredResourceProfileDefinitions, "embedded").forEach(add);
		add(ALL_ACTIVE_BUILTIN_PROFILE);
		// Unresolved entries still withhold the authority of an active profile.
		this.active = options.names.map((ref) => ({ ref, profile: this.resolveProfileRef(ref, options.cwd) }));
	}

	listDiagnostics(): ProfileRegistryDiagnostic[] {
		return [...this.diagnostics];
	}
	listProfiles(): NormalizedProfile[] {
		return [...this.winners.values()].sort((a, b) => a.name.localeCompare(b.name));
	}
	getProfile(name: string): NormalizedProfile | undefined {
		return this.winners.get(name.trim());
	}
	resolveProfileRef(ref: string, fromDir: string): NormalizedProfile | undefined {
		const trimmed = ref.trim();
		return isRelativeProfilePath(trimmed)
			? this.loadProfileFile(resolvePath(trimmed, fromDir, { trim: true }))
			: this.getProfile(trimmed);
	}

	private loadProfileFile(path: string): NormalizedProfile | undefined {
		const sourcePath = resolve(path);
		if (this.files.has(sourcePath)) return this.files.get(sourcePath);
		let profile: NormalizedProfile | undefined;
		try {
			const value = readProfileJson(sourcePath);
			if (value !== undefined)
				profile = normalizeWrapperProfile(value, "profile-file", basename(path, ".json"), sourcePath);
		} catch (error) {
			this.diagnostics.push({
				source: "profile-file",
				path,
				message: error instanceof Error ? error.message : String(error),
			});
		}
		this.files.set(sourcePath, profile);
		return profile;
	}
}
