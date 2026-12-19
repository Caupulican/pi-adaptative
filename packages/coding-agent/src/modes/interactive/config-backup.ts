/**
 * Config backup/restore commands extracted from interactive-mode.
 *
 * `handleConfigBackupCommand` snapshots the reusable-file profiles and the
 * resource-relevant settings to a JSON bundle; `handleConfigRestoreCommand`
 * reads such a bundle back, confirming with the user before clobbering local
 * state. Both operate through a narrow `host` seam (settings manager + the
 * status/error/selector callbacks) so the file IO and validation live outside
 * the god file while interactive-mode keeps only thin delegating wrappers.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { interfaceText } from "../../core/language/interface-text.ts";
import type {
	GlobalResourceProfileConfiguration,
	ModelRouterSettings,
	ProfileDefinitionInput,
	ResourceProfileSettings,
	Settings,
	SettingsReloadSnapshot,
} from "../../core/settings/settings-schema.ts";
import { configBackupsDir } from "../../core/storage/agent-paths.ts";
import { getAgentDir, getProfilesDir } from "../../core/storage/runtime-config.ts";
import { isRecordObject } from "../../core/util/value-guards.ts";
import { isValidThinkingLevel } from "../../kernel/thinking-level.ts";
import { confirmResourceChange, type InteractiveSelectionHost } from "./interactive-selection-prompts.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface ConfigBackupSettingsSource {
	canonicalizePath(p: string): string | null;
	createReloadSnapshot(): SettingsReloadSnapshot;
	flush(): Promise<void>;
	getGlobalSettings(): Settings;
	replaceGlobalResourceProfileConfiguration(configuration: GlobalResourceProfileConfiguration): void;
	restoreReloadSnapshot(snapshot: SettingsReloadSnapshot): void;
}

export interface ConfigBackupHost {
	readonly settingsManager: ConfigBackupSettingsSource;
	showStatus(message: string): void;
	showError(errorMessage: string): void;
}

export interface ConfigRestoreHost extends ConfigBackupHost, InteractiveSelectionHost {
	handleReloadCommand(): Promise<boolean>;
}

function decodeBackupProfile(name: string, value: unknown): ProfileDefinitionInput | undefined {
	if (!isRecordObject(value)) return undefined;
	const isWrapper = Object.hasOwn(value, "resources");
	const resources = isWrapper ? value.resources : value;
	if (!isRecordObject(resources)) return undefined;
	return {
		name,
		description: typeof value.description === "string" ? value.description : undefined,
		model: typeof value.model === "string" ? value.model : undefined,
		thinking: isValidThinkingLevel(value.thinking) ? value.thinking : undefined,
		modelRouter: isRecordObject(value.modelRouter) ? (value.modelRouter as ModelRouterSettings) : undefined,
		soul: typeof value.soul === "string" ? value.soul : undefined,
		resources: resources as ResourceProfileSettings,
	};
}

export interface ProfileFilesSnapshot {
	directoryExisted: boolean;
	files: Map<string, string>;
}

function canonicalActiveResourceProfiles(settings: Settings): string[] {
	const values = settings.activeResourceProfiles ?? settings.activeResourceProfile ?? [];
	const entries = Array.isArray(values) ? values : [values];
	return [...new Set(entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0))];
}

function decodeStringArray(label: string, value: unknown): string[] {
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
		throw new Error(interfaceText().configScreen.validation.arrayOfStrings(label));
	}
	return [...new Set(value.map((entry) => entry.trim()).filter((entry) => entry.length > 0))];
}

function decodeActiveResourceProfiles(settings: Record<string, unknown>): string[] {
	if (Object.hasOwn(settings, "activeResourceProfiles")) {
		return decodeStringArray("settings.activeResourceProfiles", settings.activeResourceProfiles);
	}
	const legacy = settings.activeResourceProfile;
	if (legacy === undefined) return [];
	if (typeof legacy === "string") return legacy.trim() ? [legacy.trim()] : [];
	return decodeStringArray("settings.activeResourceProfile", legacy);
}

function decodeResourceProfiles(value: unknown): Record<string, ProfileDefinitionInput> {
	if (value === undefined) return {};
	if (!isRecordObject(value)) {
		throw new Error(interfaceText().configScreen.validation.profilesObject);
	}
	const profiles: Record<string, ProfileDefinitionInput> = {};
	for (const [name, definition] of Object.entries(value)) {
		const decoded = decodeBackupProfile(name, definition);
		if (!decoded) throw new Error(interfaceText().configScreen.validation.malformedProfile(name));
		profiles[name] = decoded;
	}
	return profiles;
}

function decodeProfileFiles(value: unknown): Record<string, unknown> {
	if (value === undefined) return {};
	if (!isRecordObject(value)) throw new Error(interfaceText().configScreen.validation.profilesMustBeObject);
	for (const filename of Object.keys(value)) {
		if (path.basename(filename) !== filename || !filename.endsWith(".json")) {
			throw new Error(interfaceText().configScreen.validation.unsafeProfileFile(filename));
		}
	}
	return value;
}

function profileFileNames(profilesDir: string): string[] | undefined {
	return fs.existsSync(profilesDir) ? fs.readdirSync(profilesDir).filter((name) => name.endsWith(".json")) : undefined;
}

export function captureProfileFiles(profilesDir: string): ProfileFilesSnapshot {
	const files = new Map<string, string>();
	const names = profileFileNames(profilesDir);
	for (const filename of names ?? []) {
		const profilePath = path.join(profilesDir, filename);
		if (!fs.lstatSync(profilePath).isFile()) continue;
		files.set(filename, fs.readFileSync(profilePath, "utf-8"));
	}
	return { directoryExisted: names !== undefined, files };
}

function clearProfileFiles(profilesDir: string): void {
	for (const filename of profileFileNames(profilesDir) ?? []) {
		const profilePath = path.join(profilesDir, filename);
		const stat = fs.lstatSync(profilePath);
		if (stat.isFile() || stat.isSymbolicLink()) fs.rmSync(profilePath, { force: true });
	}
}

function replaceProfileFiles(profilesDir: string, profiles: Record<string, unknown>): void {
	fs.mkdirSync(profilesDir, { recursive: true });
	clearProfileFiles(profilesDir);
	for (const [filename, content] of Object.entries(profiles)) {
		const serialized = JSON.stringify(content, null, 2);
		if (serialized === undefined)
			throw new Error(interfaceText().configScreen.validation.profileNotSerializable(filename));
		fs.writeFileSync(path.join(profilesDir, filename), serialized, "utf-8");
	}
}

export function restoreProfileFiles(profilesDir: string, snapshot: ProfileFilesSnapshot): void {
	clearProfileFiles(profilesDir);
	if (snapshot.files.size > 0) fs.mkdirSync(profilesDir, { recursive: true });
	for (const [filename, content] of snapshot.files) {
		fs.writeFileSync(path.join(profilesDir, filename), content, "utf-8");
	}
	if (!snapshot.directoryExisted && fs.existsSync(profilesDir) && fs.readdirSync(profilesDir).length === 0) {
		fs.rmdirSync(profilesDir);
	}
}

function profileConfigurationFromSettings(settings: Settings): GlobalResourceProfileConfiguration {
	return {
		resourceProfiles: settings.resourceProfiles,
		activeResourceProfile: settings.activeResourceProfile,
		activeResourceProfiles: settings.activeResourceProfiles,
		externalResourceRoots: settings.externalResourceRoots,
		trustedResourceRoots: settings.trustedResourceRoots,
	};
}

export async function handleConfigBackupCommand(host: ConfigBackupHost, fileArg?: string): Promise<void> {
	try {
		const profilesDir = getProfilesDir();
		const profiles: Record<string, unknown> = {};
		for (const name of profileFileNames(profilesDir) ?? []) {
			const file = path.join(profilesDir, name);
			try {
				if (fs.lstatSync(file).isFile()) profiles[name] = JSON.parse(fs.readFileSync(file, "utf-8"));
			} catch {
				// Export skips unreadable profiles. Rollback snapshots must preserve every readable byte.
			}
		}

		const globalSettings = host.settingsManager.getGlobalSettings();
		const backupData = {
			version: 2,
			profiles,
			settings: {
				resourceProfiles: globalSettings.resourceProfiles ?? {},
				activeResourceProfiles: canonicalActiveResourceProfiles(globalSettings),
				externalResourceRoots: globalSettings.externalResourceRoots ?? [],
				trustedResourceRoots: globalSettings.trustedResourceRoots ?? [],
			},
		};

		let targetFile = fileArg;
		if (!targetFile) {
			const backupsDir = configBackupsDir(getAgentDir());
			fs.mkdirSync(backupsDir, { recursive: true });
			const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
			targetFile = path.join(backupsDir, `config-${timestamp}.json`);
		} else {
			const resolved = host.settingsManager.canonicalizePath(targetFile);
			if (resolved) {
				targetFile = resolved;
			}
		}

		fs.mkdirSync(path.dirname(targetFile), { recursive: true });
		fs.writeFileSync(targetFile, JSON.stringify(backupData, null, 2), "utf-8");
		host.showStatus(interfaceText().configScreen.backup.saved(targetFile));
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}

export async function handleConfigRestoreCommand(host: ConfigRestoreHost, fileArg: string): Promise<void> {
	try {
		const trimmed = fileArg.trim();
		if (!trimmed) {
			host.showError(interfaceText().configScreen.backup.usage);
			return;
		}

		const resolved = host.settingsManager.canonicalizePath(trimmed);
		if (!resolved || !fs.existsSync(resolved)) {
			host.showError(interfaceText().configScreen.backup.missing(trimmed));
			return;
		}

		let bundle: unknown;
		try {
			const content = fs.readFileSync(resolved, "utf-8");
			bundle = JSON.parse(content);
		} catch (error) {
			host.showError(
				interfaceText().configScreen.backup.parseFailed(error instanceof Error ? error.message : String(error)),
			);
			return;
		}

		if (!isRecordObject(bundle)) {
			host.showError(interfaceText().configScreen.backup.notObject);
			return;
		}

		let profileFiles: Record<string, unknown>;
		let restoredResourceProfiles: Record<string, ProfileDefinitionInput>;
		let restoredActiveProfiles: string[];
		let restoredExternalRoots: string[];
		try {
			profileFiles = decodeProfileFiles(bundle.profiles);
			const backupSettings = isRecordObject(bundle.settings) ? bundle.settings : {};
			restoredResourceProfiles = decodeResourceProfiles(backupSettings.resourceProfiles);
			restoredActiveProfiles = decodeActiveResourceProfiles(backupSettings);
			restoredExternalRoots = decodeStringArray(
				"settings.externalResourceRoots",
				backupSettings.externalResourceRoots ?? [],
			);
		} catch (error) {
			host.showError(error instanceof Error ? error.message : String(error));
			return;
		}

		// Confirm before clobbering
		const text = interfaceText().configScreen.backup;
		const confirm = await confirmResourceChange(host, {
			title: text.confirmTitle,
			description: text.confirmBody,
			acceptDescription: text.proceed,
			rejectDescription: text.abort,
		});

		if (!confirm) {
			host.showStatus(interfaceText().configScreen.backup.aborted);
			return;
		}

		const profilesDir = getProfilesDir();
		const profileFilesSnapshot = captureProfileFiles(profilesDir);
		const settingsSnapshot = host.settingsManager.createReloadSnapshot();
		let restoreStarted = false;
		try {
			restoreStarted = true;
			replaceProfileFiles(profilesDir, profileFiles);
			const currentTrusted = settingsSnapshot.globalSettings.trustedResourceRoots ?? [];
			host.settingsManager.replaceGlobalResourceProfileConfiguration({
				resourceProfiles: Object.keys(restoredResourceProfiles).length > 0 ? restoredResourceProfiles : undefined,
				activeResourceProfiles: restoredActiveProfiles,
				externalResourceRoots: restoredExternalRoots,
				// Security boundary: roots named by a backup never become trusted through restore.
				trustedResourceRoots: currentTrusted.filter((root) => !restoredExternalRoots.includes(root)),
			});
			await host.settingsManager.flush();
			if (!(await host.handleReloadCommand())) {
				throw new Error(interfaceText().configScreen.validation.runtimeValidation);
			}
			host.showStatus(interfaceText().configScreen.backup.restored);
		} catch (error) {
			let rollbackError: unknown;
			if (restoreStarted) {
				try {
					restoreProfileFiles(profilesDir, profileFilesSnapshot);
					host.settingsManager.replaceGlobalResourceProfileConfiguration(
						profileConfigurationFromSettings(settingsSnapshot.globalSettings),
					);
					await host.settingsManager.flush();
					host.settingsManager.restoreReloadSnapshot(settingsSnapshot);
				} catch (restoreError) {
					rollbackError = restoreError;
				}
			}
			const message = error instanceof Error ? error.message : String(error);
			host.showError(
				rollbackError
					? interfaceText().configScreen.backup.failedWithRollback(
							message,
							rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
						)
					: interfaceText().configScreen.backup.failed(message),
			);
		}
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}
