/**
 * Settings storage adapters: the seam the settings manager reads and writes its three layers through (the global
 * settings file, the project file and the directory profile), with the file-backed and the in-memory implementations.
 * The manager owns the in-memory generation; the storage owns locking, atomic writes and the host-transition journal.
 */

import { existsSync, rmdirSync, rmSync } from "fs";
import { dirname, join } from "path";
import { withHostFileWrite } from "../../utils/host-write-transition.ts";
import { resolvePath } from "../../utils/paths.ts";
import { stripBom } from "../../utils/text.ts";
import { configFile, hostTransitionsFile } from "../storage/agent-paths.ts";
import { CONFIG_DIR_NAME, getProfilesDir } from "../storage/runtime-config.ts";
import {
	LOW_LATENCY_FILE_LOCK_OPTIONS,
	readTextIfPresent,
	withFileLockSync,
	writeFileAtomicSync,
} from "../util/atomic-file.ts";
import { getDirectoryResourceProfileInfo } from "./settings-rules.ts";
import type { DirectoryResourceProfileInfo, SettingsScope } from "./settings-schema.ts";

export interface SettingsSnapshot {
	global?: string;
	project?: string;
	directoryProfile?: string;
}

export interface SettingsStorage {
	/** Read one scope without taking a write lock; atomic writes guarantee read consistency. */
	read?(scope: SettingsScope): string | undefined;
	/** Hold all settings scopes while validating and replacing the global generation. */
	updateGlobalSnapshot?(fn: (snapshot: SettingsSnapshot) => string): void;
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
	getProfilesDir?(): string;
	/** Base directory used to resolve explicit ./ or ../ profile references. */
	getProfileResolutionBaseDir?(): string;
}

function readSettings(path: string): string | undefined {
	return readTextIfPresent(path);
}

/** Read one scope lock-free when the adapter exposes `read`, falling back to `withLock` for custom mocks. */
export function readSettingsScope(storage: SettingsStorage, scope: SettingsScope): string | undefined {
	if (storage.read) return storage.read(scope);
	let content: string | undefined;
	storage.withLock(scope, (current) => {
		content = current;
		return undefined;
	});
	return content;
}

/** Read only the global `projectTrust` default without loading a full SettingsManager. */
export function readGlobalProjectTrustDefault(agentDir: string): "trusted" | "untrusted" {
	try {
		const raw = readSettings(configFile(resolvePath(agentDir), "settings.json"));
		if (!raw) return "trusted";
		const parsed: unknown = JSON.parse(stripBom(raw));
		return parsed && typeof parsed === "object" && "projectTrust" in parsed && parsed.projectTrust === "untrusted"
			? "untrusted"
			: "trusted";
	} catch {
		return "trusted";
	}
}

export class FileSettingsStorage implements SettingsStorage {
	private profileResolutionBaseDir: string;
	private globalSettingsPath: string;
	private projectSettingsPath: string;
	/** The journal every session on this agent directory explains its settings writes from (`host-transitions.jsonl`). */
	private readonly hostTransitions: string;
	private directoryProfileInfo: DirectoryResourceProfileInfo;
	private legacyDirectoryProfilePath: string;
	private profilesDir: string;

	constructor(cwd: string, agentDir: string) {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		this.profileResolutionBaseDir = resolvedCwd;
		this.globalSettingsPath = configFile(resolvedAgentDir, "settings.json");
		this.projectSettingsPath = join(resolvedCwd, CONFIG_DIR_NAME, "settings.json");
		this.hostTransitions = hostTransitionsFile(resolvedAgentDir);
		this.directoryProfileInfo = getDirectoryResourceProfileInfo(resolvedCwd, resolvedAgentDir);
		this.legacyDirectoryProfilePath = join(
			resolvedAgentDir,
			"resource-profiles",
			this.directoryProfileInfo.hash,
			"settings.json",
		);
		this.profilesDir = getProfilesDir(resolvedAgentDir);
	}

	getDirectoryResourceProfileInfo(): DirectoryResourceProfileInfo {
		return { ...this.directoryProfileInfo };
	}

	getProfilesDir(): string {
		return this.profilesDir;
	}

	getProfileResolutionBaseDir(): string {
		return this.profileResolutionBaseDir;
	}

	readDirectoryResourceProfile(): string | undefined {
		return readSettings(this.directoryProfileInfo.path) ?? readSettings(this.legacyDirectoryProfilePath);
	}

	read(scope: SettingsScope): string | undefined {
		if (scope === "directoryProfile") return this.readDirectoryResourceProfile();
		return readSettings(scope === "global" ? this.globalSettingsPath : this.projectSettingsPath);
	}

	private removeMigratedDirectoryProfile(): void {
		if (!existsSync(this.legacyDirectoryProfilePath)) return;
		try {
			rmSync(this.legacyDirectoryProfilePath, { force: true });
		} catch {
			return;
		}
		for (const directory of [
			dirname(this.legacyDirectoryProfilePath),
			dirname(dirname(this.legacyDirectoryProfilePath)),
		]) {
			try {
				rmdirSync(directory);
			} catch {}
		}
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const path =
			scope === "global"
				? this.globalSettingsPath
				: scope === "project"
					? this.projectSettingsPath
					: this.directoryProfileInfo.path;
		const directory = scope === "directoryProfile";
		const legacy = directory && existsSync(this.legacyDirectoryProfilePath);
		// Keep absent reads side-effect free. A competing first writer must not be overwritten.
		if (!legacy && !existsSync(path)) {
			const next = fn(undefined);
			if (next === undefined) return;
			this.writeLocked(path, [path], () => {
				if (existsSync(path) || (directory && existsSync(this.legacyDirectoryProfilePath)))
					throw new Error("Settings appeared during initialization. Reload before writing.");
				return next;
			});
			return;
		}

		// Legacy before canonical, including a partial migration where both files exist.
		const written = this.writeLocked(path, legacy ? [this.legacyDirectoryProfilePath, path] : [path], () =>
			fn(directory ? this.readDirectoryResourceProfile() : readSettings(path)),
		);
		if (written && legacy) this.removeMigratedDirectoryProfile();
	}

	updateGlobalSnapshot(fn: (snapshot: SettingsSnapshot) => string): void {
		this.writeLocked(
			this.globalSettingsPath,
			[
				this.globalSettingsPath,
				this.projectSettingsPath,
				this.legacyDirectoryProfilePath,
				this.directoryProfileInfo.path,
			],
			() =>
				fn({
					global: readSettings(this.globalSettingsPath),
					project: readSettings(this.projectSettingsPath),
					directoryProfile: this.readDirectoryResourceProfile(),
				}),
		);
	}

	private writeLocked(path: string, locks: readonly string[], update: () => string | undefined): boolean {
		const acquire = (index: number): boolean => {
			if (index < locks.length)
				return withFileLockSync(locks[index], () => acquire(index + 1), LOW_LATENCY_FILE_LOCK_OPTIONS);
			const next = update();
			if (next === undefined) return false;
			withHostFileWrite(path, next, () => writeFileAtomicSync(path, next), this.hostTransitions);
			return true;
		};
		return acquire(0);
	}
}

export class InMemorySettingsStorage implements SettingsStorage {
	private global: string | undefined;
	private project: string | undefined;
	private directoryProfile: string | undefined;

	read(scope: SettingsScope): string | undefined {
		return scope === "global" ? this.global : scope === "project" ? this.project : this.directoryProfile;
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const current = scope === "global" ? this.global : scope === "project" ? this.project : this.directoryProfile;
		const next = fn(current);
		if (next === undefined) {
			return;
		}
		if (scope === "global") {
			this.global = next;
			return;
		}
		if (scope === "project") {
			this.project = next;
			return;
		}
		this.directoryProfile = next;
	}
	updateGlobalSnapshot(fn: (snapshot: SettingsSnapshot) => string): void {
		this.global = fn({ global: this.global, project: this.project, directoryProfile: this.directoryProfile });
	}
}
