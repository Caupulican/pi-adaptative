import type { ChildProcess, ChildProcessByStdio } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { sha256Hex } from "../kernel/utils/sha256.ts";

function getEnv(): NodeJS.ProcessEnv {
	if (process.platform !== "linux" || Object.keys(process.env).length > 0) {
		return process.env;
	}
	try {
		const data = readFileSync("/proc/self/environ", "utf-8");
		const env: NodeJS.ProcessEnv = {};
		for (const entry of data.split("\0")) {
			const idx = entry.indexOf("=");
			if (idx > 0) {
				env[entry.slice(0, idx)] = entry.slice(idx + 1);
			}
		}
		return env;
	} catch {
		return process.env;
	}
}

import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { globSync } from "glob";
import { settleIndependentLifecycle } from "../kernel/lifecycle-settlement.ts";
import type { PathMetadata } from "../kernel/source-info.ts";
import { spawnProcess, spawnProcessSync, waitForChildProcessWithTermination } from "../utils/child-process.ts";
import { type GitSource, parseGitUrl } from "../utils/git.ts";
import { isOfflineModeEnabled } from "../utils/managed-tool-policy.ts";
import { canonicalizePath, isLocalPath, markPathIgnoredByCloudSync, resolvePath } from "../utils/paths.ts";
import { getProcessWorkRun } from "../utils/work-directory.ts";
import { discoverSkillFiles } from "./context/skill-discovery.ts";
import { hasProfileExtensionImportAuthority, resolveResourceProfileBaseDirs } from "./extension-import-authority.ts";
import { resolveExtensionIndexEntry } from "./extensions/entry-resolution.ts";
import { isStdoutTakenOver } from "./output-guard.ts";
import { collectProjectInstructionRoots, isProjectInstructionDenied } from "./project-instruction-boundary.ts";
import { collectResourceProfileBlocks, mergeResourceProfileMap } from "./settings/resource-profile-blocks.ts";
import {
	isResourceOverridePattern,
	matchesResourceProfilePattern,
	resourceProfileAllowsPath,
	selectResourcePaths,
} from "./settings/settings-rules.ts";
import type {
	PackageSource,
	ResourceProfileFilterSettings,
	ResourceProfileKind,
	ResourceProfileLookupOptions,
	ResourceProfileSettings,
	Settings,
} from "./settings/settings-schema.ts";
import { gitDir, npmDir } from "./storage/agent-paths.ts";
import { CONFIG_DIR_NAME } from "./storage/runtime-config.ts";
import { createRollingOutputBuffer } from "./util/exec.ts";
import { createResourceIgnoreMatcher } from "./util/resource-ignore.ts";
import { collectResourceFilesRecursively, readResourceDirectory } from "./util/resource-traversal.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface PackageManagerSettingsSource {
	areProjectInstructionsEnabled(): boolean;
	getActiveResourceProfileNames(options?: { ignoreProject?: boolean }): string[];
	getGlobalSettings(): Settings;
	getNpmCommand(): string[] | undefined;
	getProjectSettings(): Settings;
	getResourceProfileFilter(
		kind: ResourceProfileKind,
		options?: ResourceProfileLookupOptions,
	): Required<ResourceProfileFilterSettings>;
	isProjectTrusted(): boolean;
	isResourceAllowedByProfile(
		kind: ResourceProfileKind,
		resourcePath: string,
		baseDir?: string | readonly string[],
		options?: ResourceProfileLookupOptions,
	): boolean;
	isResourceExplicitlyDisabled(
		kind: ResourceProfileKind,
		resourcePath: string,
		baseDir?: string | readonly string[],
		options?: ResourceProfileLookupOptions,
	): boolean;
	replaceDiscoveredResourceProfileDefinitions(
		profiles: Record<string, ResourceProfileSettings>,
		projectProfiles?: Record<string, ResourceProfileSettings>,
		projectTrustProfiles?: Record<string, ResourceProfileSettings>,
	): void;
	setPackages(packages: PackageSource[]): void;
	setProjectPackages(packages: PackageSource[]): void;
}
const NETWORK_TIMEOUT_MS = 10000;
const PACKAGE_CAPTURE_TIMEOUT_MS = 30_000;
const PACKAGE_OPERATION_TIMEOUT_MS = 10 * 60_000;
const PACKAGE_COMMAND_KILL_GRACE_MS = 2_000;
const UPDATE_CHECK_CONCURRENCY = 4;
const GIT_UPDATE_CONCURRENCY = 4;
const MAX_RESOURCE_PROFILE_SCAN_BYTES = 2 * 1024 * 1024;
export interface ResolvedResource {
	path: string;
	enabled: boolean;
	metadata: PathMetadata;
}
export interface ResolvedPaths {
	extensions: ResolvedResource[];
	skills: ResolvedResource[];
	prompts: ResolvedResource[];
	themes: ResolvedResource[];
}
export type MissingSourceAction = "install" | "skip" | "error";
export interface ProgressEvent {
	type: "start" | "progress" | "complete" | "error";
	action: "install" | "remove" | "update" | "clone" | "pull";
	source: string;
	message?: string;
}
export type ProgressCallback = (event: ProgressEvent) => void;
export interface PackageUpdate {
	source: string;
	displayName: string;
	type: "npm" | "git";
	scope: Exclude<SourceScope, "temporary">;
}
export interface ConfiguredPackage {
	source: string;
	scope: "user" | "project";
	filtered: boolean;
	installedPath?: string;
}
export interface PackageManager {
	resolve(
		onMissing?: (source: string) => Promise<MissingSourceAction>,
		options?: {
			additionalDiscoveredProfiles?: Record<string, ResourceProfileSettings>;
			additionalProjectTrustDiscoveredProfiles?: Record<string, ResourceProfileSettings>;
			additionalProjectDiscoveredProfiles?: Record<string, ResourceProfileSettings>;
			getExtensionAdmissionDenial?: (path: string, scope?: PathMetadata["scope"]) => string | undefined;
			skipEmbeddedProfileSync?: boolean;
			enabledResourceTypes?: readonly ResourceType[];
		},
	): Promise<ResolvedPaths>;
	install(source: string, options?: { local?: boolean }): Promise<void>;
	installAndPersist(source: string, options?: { local?: boolean }): Promise<void>;
	remove(source: string, options?: { local?: boolean }): Promise<void>;
	removeAndPersist(source: string, options?: { local?: boolean }): Promise<boolean>;
	update(source?: string): Promise<void>;
	listConfiguredPackages(): ConfiguredPackage[];
	resolveExtensionSources(
		sources: string[],
		options?: { local?: boolean; temporary?: boolean; exact?: boolean },
	): Promise<ResolvedPaths>;
	addSourceToSettings(source: string, options?: { local?: boolean }): boolean;
	removeSourceFromSettings(source: string, options?: { local?: boolean }): boolean;
	setProgressCallback(callback: ProgressCallback | undefined): void;
	getInstalledPath(source: string, scope: "user" | "project"): string | undefined;
}
interface PackageManagerOptions {
	cwd: string;
	agentDir: string;
	settingsManager: PackageManagerSettingsSource;
}
type SourceScope = "user" | "project" | "temporary";
type NpmSource = {
	type: "npm";
	spec: string;
	name: string;
	pinned: boolean;
};
type LocalSource = {
	type: "local";
	path: string;
};
type ParsedSource = NpmSource | GitSource | LocalSource;
type InstalledSourceScope = Exclude<SourceScope, "temporary">;
type UpdateTarget<T extends NpmSource | GitSource> = { source: string; scope: InstalledSourceScope; parsed: T };
type PiManifest = Partial<Record<ResourceType, string[]>>;
type ConfiguredSource = { pkg: PackageSource; scope: InstalledSourceScope };
type SelectedSource = ConfiguredSource & { parsed: ParsedSource };
type ResourceAccumulator = Record<ResourceType, Map<string, { metadata: PathMetadata; enabled: boolean }>>;
/** Compute a numeric precedence rank for a resource based on its metadata. Lower rank = higher precedence. Used to sort resolved resources so that name-collision resolution ("first wins") produces the correct outcome.  Precedence (highest to lowest): 0  project + settings entry (source: "local", scope: "project") 1  project + auto-discovered (source: "auto", scope: "project") 2  user + settings entry (source: "local", scope: "user") 3  user + auto-discovered (source: "auto", scope: "user") 4  package resource (origin: "package") */
function resourcePrecedenceRank(m: PathMetadata): number {
	if (m.origin === "package") return 4;
	const scopeBase = m.scope === "project" ? 0 : 2;
	return scopeBase + (m.source === "local" ? 0 : 1);
}
type ResourceType = "extensions" | "skills" | "prompts" | "themes";
const RESOURCE_TYPES: ResourceType[] = ["extensions", "skills", "prompts", "themes"];
const FILE_PATTERNS: Record<ResourceType, RegExp> = {
	extensions: /\.(ts|js)$/,
	skills: /\.md$/,
	prompts: /\.md$/,
	themes: /\.json$/,
};
function getHomeDir(): string {
	return process.env.HOME || homedir();
}
export function getExtensionTempFolder(agentDir: string): string {
	const tempFolder = getProcessWorkRun(agentDir, "extensions", "packages").path;
	chmodSync(tempFolder, 0o700);
	return tempFolder;
}
function hasGlobPattern(s: string): boolean {
	return s.includes("*") || s.includes("?");
}
function splitPatterns(entries: string[]): { plain: string[]; patterns: string[] } {
	const plain: string[] = [];
	const patterns: string[] = [];
	for (const entry of entries) {
		if (isResourceOverridePattern(entry) || hasGlobPattern(entry)) {
			patterns.push(entry);
		} else {
			plain.push(entry);
		}
	}
	return { plain, patterns };
}
function collectFiles(dir: string, filePattern: RegExp, skipNodeModules = true): string[] {
	return collectResourceFilesRecursively(dir, (entry) => filePattern.test(entry.name), {
		followSymbolicLinks: true,
		ignoreMatcher: createResourceIgnoreMatcher(),
		rootDir: dir,
		skipHidden: true,
		skipNodeModules,
	});
}
function collectAncestorAgentsSkillDirs(startDir: string): string[] {
	const skillDirs: string[] = [];
	let dir = resolve(startDir);
	while (true) {
		skillDirs.push(join(dir, ".agents", "skills"));
		if (existsSync(join(dir, ".git"))) {
			break;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			break;
		}
		dir = parent;
	}
	return skillDirs;
}
function collectAutoFileEntries(dir: string, extension: ".md" | ".json"): string[] {
	return readResourceDirectory(dir, {
		followSymbolicLinks: true,
		ignoreMatcher: createResourceIgnoreMatcher(),
		rootDir: dir,
		skipHidden: true,
		skipNodeModules: true,
	})
		.filter((entry) => entry.isFile && entry.name.endsWith(extension))
		.map((entry) => entry.path);
}
function readPiManifest(packageRoot: string): PiManifest | null {
	const packageJsonPath = join(packageRoot, "package.json");
	if (!existsSync(packageJsonPath)) return null;
	try {
		const content = readFileSync(packageJsonPath, "utf-8");
		const pkg = JSON.parse(content) as { pi?: PiManifest };
		return pkg.pi ?? null;
	} catch {
		return null;
	}
}
function resolveExtensionEntries(dir: string): string[] | null {
	const manifest = readPiManifest(dir);
	if (manifest?.extensions?.length) {
		const entries: string[] = [];
		for (const extPath of manifest.extensions) {
			const resolvedExtPath = resolve(dir, extPath);
			if (existsSync(resolvedExtPath)) {
				entries.push(resolvedExtPath);
			}
		}
		if (entries.length > 0) {
			return entries;
		}
	}
	const index = resolveExtensionIndexEntry(dir);
	return index ? [index] : null;
}
function collectAutoExtensionEntries(dir: string): string[] {
	const entries: string[] = [];
	// First check if this directory itself has explicit extension entries (package.json or index)
	const rootEntries = resolveExtensionEntries(dir);
	if (rootEntries) {
		return rootEntries;
	}
	// Otherwise, discover extensions from directory contents
	for (const entry of readResourceDirectory(dir, {
		followSymbolicLinks: true,
		ignoreMatcher: createResourceIgnoreMatcher(),
		rootDir: dir,
		skipHidden: true,
		skipNodeModules: true,
	})) {
		if (entry.isFile && (entry.name.endsWith(".ts") || entry.name.endsWith(".js"))) {
			entries.push(entry.path);
		} else if (entry.isDirectory) {
			const resolvedEntries = resolveExtensionEntries(entry.path);
			if (resolvedEntries) entries.push(...resolvedEntries);
		}
	}
	return entries;
}
/** Collect resource files from a directory based on resource type. Extensions use smart discovery (index.ts in subdirs), others use recursive collection. */
function collectResourceFiles(dir: string, resourceType: ResourceType): string[] {
	if (resourceType === "skills") {
		return discoverSkillFiles(dir, "pi");
	}
	if (resourceType === "extensions") {
		return collectAutoExtensionEntries(dir);
	}
	return collectFiles(dir, FILE_PATTERNS[resourceType]);
}
function toDisabledOverride(pattern: string): string | null {
	const trimmed = pattern.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("!") || trimmed.startsWith("-")) return trimmed;
	if (trimmed.startsWith("+")) return `-${trimmed.slice(1)}`;
	return `!${trimmed}`;
}
function mergeResourceOverrides(settings: Settings, resourceType: ResourceType): string[] {
	const base = Array.isArray(settings[resourceType]) ? (settings[resourceType] as string[]) : [];
	const disabledResources = settings.disabledResources;
	const disabled = Array.isArray(disabledResources?.[resourceType])
		? disabledResources[resourceType]!.map(toDisabledOverride).filter((value): value is string => Boolean(value))
		: [];
	return [...base, ...disabled];
}
export class DefaultPackageManager implements PackageManager {
	private cwd: string;
	private agentDir: string;
	private settingsManager: PackageManagerSettingsSource;
	private globalNpmRoot: string | undefined;
	private globalNpmRootCommandKey: string | undefined;
	private progressCallback: ProgressCallback | undefined;
	constructor(options: PackageManagerOptions) {
		this.cwd = resolvePath(options.cwd);
		this.agentDir = resolvePath(options.agentDir);
		this.settingsManager = options.settingsManager;
	}
	setProgressCallback(callback: ProgressCallback | undefined): void {
		this.progressCallback = callback;
	}
	private getConfiguredPackages(options?: { local?: boolean }): {
		scope: InstalledSourceScope;
		packages: PackageSource[];
	} {
		const scope: InstalledSourceScope = options?.local ? "project" : "user";
		const settings =
			scope === "project" ? this.settingsManager.getProjectSettings() : this.settingsManager.getGlobalSettings();
		return { scope, packages: settings.packages ?? [] };
	}
	addSourceToSettings(source: string, options?: { local?: boolean }): boolean {
		const { scope, packages: currentPackages } = this.getConfiguredPackages(options);
		const parsed = this.parseSource(source);
		const base = parsed.type === "local" ? this.getBaseDirForScope(scope) : undefined;
		const identity = this.getPackageIdentity(parsed);
		const normalizedSource = base === undefined ? source : relative(base, identity) || ".";
		const matchIndex = currentPackages.findIndex(
			(pkg) => this.getPackageIdentity(this.parseSource(pkg), scope) === identity,
		);
		const nextPackages = [...currentPackages];
		if (matchIndex === -1) nextPackages.push(normalizedSource);
		else {
			const existing = currentPackages[matchIndex];
			if (this.getPackageSourceString(existing) === normalizedSource) return false;
			nextPackages[matchIndex] =
				typeof existing === "string" ? normalizedSource : { ...existing, source: normalizedSource };
		}
		this.setConfiguredPackages(scope, nextPackages);
		return true;
	}
	removeSourceFromSettings(source: string, options?: { local?: boolean }): boolean {
		const { scope, packages: currentPackages } = this.getConfiguredPackages(options);
		if (!currentPackages.length) return false;
		const identity = this.getPackageIdentity(this.parseSource(source));
		const nextPackages = currentPackages.filter(
			(pkg) => this.getPackageIdentity(this.parseSource(pkg), scope) !== identity,
		);
		if (nextPackages.length === currentPackages.length) return false;
		this.setConfiguredPackages(scope, nextPackages);
		return true;
	}
	private setConfiguredPackages(scope: InstalledSourceScope, packages: PackageSource[]): void {
		if (scope === "project") this.settingsManager.setProjectPackages(packages);
		else this.settingsManager.setPackages(packages);
	}
	getInstalledPath(source: string, scope: InstalledSourceScope): string | undefined {
		const { path, installed } = this.locatePackage(this.parseSource(source), scope);
		return installed ? path : undefined;
	}
	private locatePackage(parsed: ParsedSource, scope: SourceScope) {
		const path =
			parsed.type === "local"
				? this.localPackagePath(parsed, scope)
				: parsed.type === "npm"
					? this.getNpmInstallPath(parsed, scope)
					: this.getGitInstallPath(parsed, scope);
		return { path, installed: existsSync(path) };
	}
	private localPackagePath(parsed: LocalSource, scope?: SourceScope, exact = false): string {
		return this.resolvePathFromBase(parsed.path, scope ? this.getBaseDirForScope(scope) : this.cwd, exact);
	}
	private emitProgress(event: ProgressEvent): void {
		this.progressCallback?.(event);
	}
	private async withProgress(
		action: ProgressEvent["action"],
		source: string,
		message: string,
		operation: () => Promise<void>,
	): Promise<void> {
		this.emitProgress({ type: "start", action, source, message });
		try {
			await operation();
			this.emitProgress({ type: "complete", action, source });
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			this.emitProgress({ type: "error", action, source, message: errorMessage });
			throw error;
		}
	}
	async resolve(
		onMissing?: (source: string) => Promise<MissingSourceAction>,
		options?: {
			additionalDiscoveredProfiles?: Record<string, ResourceProfileSettings>;
			additionalProjectTrustDiscoveredProfiles?: Record<string, ResourceProfileSettings>;
			additionalProjectDiscoveredProfiles?: Record<string, ResourceProfileSettings>;
			getExtensionAdmissionDenial?: (path: string, scope?: PathMetadata["scope"]) => string | undefined;
			skipEmbeddedProfileSync?: boolean;
			enabledResourceTypes?: readonly ResourceType[];
		},
	): Promise<ResolvedPaths> {
		const accumulator = this.createAccumulator();
		const globalSettings = this.settingsManager.getGlobalSettings();
		const projectSettings = this.settingsManager.getProjectSettings();
		const projectInstructionsEnabled = this.settingsManager.areProjectInstructionsEnabled();
		const activeTypes = options?.enabledResourceTypes
			? RESOURCE_TYPES.filter((t) => options.enabledResourceTypes!.includes(t))
			: RESOURCE_TYPES;
		const { selected, shadowed } = this.selectPackages(globalSettings, projectSettings);
		await this.resolvePackageSources(selected, accumulator, onMissing, {
			includeProjectInstructionResources: projectInstructionsEnabled,
			resourceTypes: activeTypes,
		});
		if (!projectInstructionsEnabled) {
			// A project package still wins for themes. Only the global entry can supply instructions.
			await this.resolvePackageSources(shadowed, accumulator, onMissing, {
				resourceTypes: activeTypes.filter((t) => t !== "themes"),
			});
		}
		const globalBaseDir = this.agentDir;
		const projectBaseDir = join(this.cwd, CONFIG_DIR_NAME);
		for (const resourceType of activeTypes) {
			const target = accumulator[resourceType];
			const globalEntries = (globalSettings[resourceType] ?? []) as string[];
			const projectEntries =
				resourceType !== "themes" && !projectInstructionsEnabled
					? []
					: ((projectSettings[resourceType] ?? []) as string[]);
			this.resolveLocalEntries(
				projectEntries,
				resourceType,
				target,
				{
					source: "local",
					scope: "project",
					origin: "top-level",
				},
				projectBaseDir,
			);
			this.resolveLocalEntries(
				globalEntries,
				resourceType,
				target,
				{
					source: "local",
					scope: "user",
					origin: "top-level",
				},
				globalBaseDir,
			);
		}
		this.addAutoDiscoveredResources(
			accumulator,
			globalSettings,
			projectSettings,
			globalBaseDir,
			projectBaseDir,
			activeTypes,
		);
		if (!options?.skipEmbeddedProfileSync) {
			this.collectEmbeddedResourceProfiles(
				accumulator,
				options?.additionalDiscoveredProfiles,
				options?.additionalProjectDiscoveredProfiles,
				options?.additionalProjectTrustDiscoveredProfiles,
				options?.getExtensionAdmissionDenial,
				activeTypes,
			);
		}
		this.applyResourceProfileFilters(accumulator);
		return this.toResolvedPaths(accumulator);
	}
	async resolveExtensionSources(
		sources: string[],
		options?: { local?: boolean; temporary?: boolean; exact?: boolean },
	): Promise<ResolvedPaths> {
		const accumulator = this.createAccumulator();
		const scope: SourceScope = options?.temporary ? "temporary" : options?.local ? "project" : "user";
		const packageSources = sources.map((source) => ({ pkg: source as PackageSource, scope }));
		await this.resolvePackageSources(packageSources, accumulator, undefined, { exactLocalPaths: options?.exact });
		return this.toResolvedPaths(accumulator);
	}
	private configuredSources(
		first: InstalledSourceScope,
		globalSettings = this.settingsManager.getGlobalSettings(),
		projectSettings = this.settingsManager.getProjectSettings(),
	): ConfiguredSource[] {
		const project = (projectSettings.packages ?? []).map((pkg) => ({ pkg, scope: "project" as const }));
		const user = (globalSettings.packages ?? []).map((pkg) => ({ pkg, scope: "user" as const }));
		return first === "project" ? [...project, ...user] : [...user, ...project];
	}
	listConfiguredPackages(): ConfiguredPackage[] {
		return this.configuredSources("user").map(({ pkg, scope }) => {
			const source = this.getPackageSourceString(pkg);
			return {
				source,
				scope,
				filtered: typeof pkg === "object",
				installedPath: this.getInstalledPath(source, scope),
			};
		});
	}
	install(source: string, options?: { local?: boolean }): Promise<void> {
		return this.changePackage("install", source, options);
	}
	async installAndPersist(source: string, options?: { local?: boolean }): Promise<void> {
		await this.install(source, options);
		this.addSourceToSettings(source, options);
	}
	remove(source: string, options?: { local?: boolean }): Promise<void> {
		return this.changePackage("remove", source, options);
	}
	private async changePackage(
		action: "install" | "remove",
		source: string,
		options?: { local?: boolean },
	): Promise<void> {
		const parsed = this.parseSource(source);
		const scope = options?.local ? "project" : "user";
		this.assertProjectTrustedForScope(scope);
		const message = `${action === "install" ? "Installing" : "Removing"} ${source}...`;
		await this.withProgress(action, source, message, async () => {
			if (action === "remove") {
				if (parsed.type === "npm") await this.uninstallNpm(parsed, scope);
				else if (parsed.type === "git") await this.removeGit(parsed, scope);
				return;
			}
			if (parsed.type !== "local") return this.installParsedSource(parsed, scope);
			const resolved = this.localPackagePath(parsed);
			if (!existsSync(resolved)) throw new Error(`Path does not exist: ${resolved}`);
		});
	}
	async removeAndPersist(source: string, options?: { local?: boolean }): Promise<boolean> {
		await this.remove(source, options);
		return this.removeSourceFromSettings(source, options);
	}
	async update(source?: string): Promise<void> {
		const configured = this.configuredSources("user");
		const identity = source ? this.getPackageIdentity(this.parseSource(source)) : undefined;
		const offline = isOfflineModeEnabled();
		if (offline && !source) return;
		const npmCandidates: UpdateTarget<NpmSource>[] = [];
		const gitCandidates: UpdateTarget<GitSource>[] = [];
		let matched = false;
		for (const { pkg, scope } of configured) {
			const name = this.getPackageSourceString(pkg);
			const parsed = this.parseSource(name);
			if (identity && this.getPackageIdentity(parsed, scope) !== identity) continue;
			matched = true;
			// Pinned npm versions are fixed. Git refs still reconcile the checked-out target.
			if (parsed.type === "git") gitCandidates.push({ source: name, scope, parsed });
			else if (parsed.type === "npm" && !parsed.pinned) npmCandidates.push({ source: name, scope, parsed });
		}
		if (source && !matched)
			throw new Error(
				this.buildNoMatchingPackageMessage(
					source,
					configured.map(({ pkg }) => pkg),
				),
			);
		if (offline || (!npmCandidates.length && !gitCandidates.length)) return;
		const npmCheckTasks = npmCandidates.map((entry) => async () => ({
			entry,
			shouldUpdate: await this.shouldUpdateNpmSource(entry.parsed, entry.scope),
		}));
		const npmCheckResults = await this.runWithConcurrency(npmCheckTasks, UPDATE_CHECK_CONCURRENCY);
		const userNpmUpdates: UpdateTarget<NpmSource>[] = [];
		const projectNpmUpdates: UpdateTarget<NpmSource>[] = [];
		for (const result of npmCheckResults) {
			if (!result.shouldUpdate) {
				continue;
			}
			if (result.entry.scope === "user") {
				userNpmUpdates.push(result.entry);
			} else {
				projectNpmUpdates.push(result.entry);
			}
		}
		const tasks: Array<() => Promise<void>> = [];
		if (userNpmUpdates.length > 0) {
			tasks.push(() => this.updateNpmBatch(userNpmUpdates, "user"));
		}
		if (projectNpmUpdates.length > 0) {
			tasks.push(() => this.updateNpmBatch(projectNpmUpdates, "project"));
		}
		if (gitCandidates.length > 0) {
			const gitTasks = gitCandidates.map(
				(entry) => async () =>
					this.withProgress("update", entry.source, `Updating ${entry.source}...`, async () => {
						await this.updateGit(entry.parsed, entry.scope);
					}),
			);
			tasks.push(() => this.runWithConcurrency(gitTasks, GIT_UPDATE_CONCURRENCY).then(() => {}));
		}
		await settleIndependentLifecycle(tasks, "Package updates failed");
	}
	private async shouldUpdateNpmSource(source: NpmSource, scope: InstalledSourceScope): Promise<boolean> {
		const installedPath = this.getManagedNpmInstallPath(source, scope);
		const installedVersion = existsSync(installedPath) ? this.getInstalledNpmVersion(installedPath) : undefined;
		if (!installedVersion) {
			return true;
		}
		try {
			const latestVersion = await this.getLatestNpmVersion(source.name);
			return latestVersion !== installedVersion;
		} catch {
			// Preserve existing update behavior when version lookup fails.
			return true;
		}
	}
	private async updateNpmBatch(sources: UpdateTarget<NpmSource>[], scope: InstalledSourceScope): Promise<void> {
		const sourceLabel = sources.length === 1 ? sources[0].source : `${scope} npm packages`;
		const message = `Updating ${sourceLabel}...`;
		const specs = sources.map((entry) => `${entry.parsed.name}@latest`);
		await this.withProgress("update", sourceLabel, message, () => this.installNpm(specs, scope));
	}
	async checkForAvailableUpdates(): Promise<PackageUpdate[]> {
		if (isOfflineModeEnabled()) {
			return [];
		}
		const { selected } = this.selectPackages();
		const checks = selected.map(({ pkg, scope, parsed }) => async (): Promise<PackageUpdate | undefined> => {
			const source = this.getPackageSourceString(pkg);
			if (parsed.type === "local" || parsed.pinned) return undefined;
			const { path, installed } = this.locatePackage(parsed, scope);
			if (!installed) return undefined;
			const hasUpdate =
				parsed.type === "npm"
					? await this.npmHasAvailableUpdate(parsed, path)
					: await this.gitHasAvailableUpdate(path);
			if (!hasUpdate) return undefined;
			return {
				source,
				displayName: parsed.type === "npm" ? parsed.name : `${parsed.host}/${parsed.path}`,
				type: parsed.type,
				scope,
			};
		});
		const results = await this.runWithConcurrency(checks, UPDATE_CHECK_CONCURRENCY);
		return results.filter((result): result is PackageUpdate => result !== undefined);
	}
	private async resolvePackageSources(
		sources: Array<{ pkg: PackageSource; scope: SourceScope; parsed?: ParsedSource }>,
		accumulator: ResourceAccumulator,
		onMissing?: (source: string) => Promise<MissingSourceAction>,
		options?: {
			includeProjectInstructionResources?: boolean;
			resourceTypes?: readonly ResourceType[];
			exactLocalPaths?: boolean;
		},
	): Promise<void> {
		for (const { pkg, scope, parsed = this.parseSource(pkg) } of sources) {
			const requestedTypes = options?.resourceTypes ?? RESOURCE_TYPES;
			const resourceTypes =
				scope === "project" && options?.includeProjectInstructionResources === false
					? requestedTypes.filter((t) => t === "themes")
					: requestedTypes;
			const sourceStr = this.getPackageSourceString(pkg);
			const filter = typeof pkg === "object" ? pkg : undefined;
			const metadata: PathMetadata = { source: sourceStr, scope, origin: "package" };
			if (parsed.type === "local") {
				const path = this.localPackagePath(parsed, scope, options?.exactLocalPaths);
				this.resolveLocalExtensionSource(path, accumulator, filter, metadata, resourceTypes);
				continue;
			}
			const { path, installed } = this.locatePackage(parsed, scope);
			let installedPath = path;
			if (
				!installed ||
				(parsed.type === "npm" && parsed.pinned && !(await this.installedNpmMatchesPinnedVersion(parsed, path)))
			) {
				if (isOfflineModeEnabled()) continue;
				const action = onMissing ? await onMissing(sourceStr) : undefined;
				if (action === "skip") continue;
				if (action === "error") throw new Error(`Missing source: ${sourceStr}`);
				await this.installParsedSource(parsed, scope);
				if (parsed.type === "npm") installedPath = this.getNpmInstallPath(parsed, scope);
			} else if (parsed.type === "git" && scope === "temporary" && !parsed.pinned && !isOfflineModeEnabled()) {
				await this.refreshTemporaryGitSource(parsed, sourceStr);
			}
			metadata.baseDir = installedPath;
			this.collectPackageResources(installedPath, accumulator, filter, metadata, resourceTypes);
		}
	}
	private resolveLocalExtensionSource(
		resolved: string,
		accumulator: ResourceAccumulator,
		filter: Exclude<PackageSource, string> | undefined,
		metadata: PathMetadata,
		resourceTypes: readonly ResourceType[],
	): void {
		const extensionsAllowed = resourceTypes.includes("extensions");
		try {
			const stats = statSync(resolved, { throwIfNoEntry: false });
			if (!stats) return;
			if (stats.isFile()) {
				if (!extensionsAllowed) return;
				metadata.baseDir = dirname(resolved);
				this.addResource(accumulator.extensions, resolved, metadata, true);
				return;
			}
			if (stats.isDirectory()) {
				metadata.baseDir = resolved;
				const resources = this.collectPackageResources(resolved, accumulator, filter, metadata, resourceTypes);
				if (!resources && extensionsAllowed) {
					this.addResource(accumulator.extensions, resolved, metadata, true);
				}
			}
		} catch {
			return;
		}
	}
	private installParsedSource(parsed: NpmSource | GitSource, scope: SourceScope): Promise<void> {
		return parsed.type === "npm" ? this.installNpm([parsed.spec], scope) : this.installGit(parsed, scope);
	}
	private getPackageSourceString(pkg: PackageSource): string {
		return typeof pkg === "string" ? pkg : pkg.source;
	}
	private buildNoMatchingPackageMessage(source: string, configuredPackages: PackageSource[]): string {
		const suggestion = this.findSuggestedConfiguredSource(source, configuredPackages);
		if (!suggestion) {
			return `No matching package found for ${source}`;
		}
		return `No matching package found for ${source}. Did you mean ${suggestion}?`;
	}
	private findSuggestedConfiguredSource(source: string, configuredPackages: PackageSource[]): string | undefined {
		const trimmedSource = source.trim();
		const suggestions = new Set<string>();
		for (const pkg of configuredPackages) {
			const sourceStr = this.getPackageSourceString(pkg);
			const parsed = this.parseSource(sourceStr);
			if (parsed.type === "npm") {
				if (trimmedSource === parsed.name || trimmedSource === parsed.spec) {
					suggestions.add(sourceStr);
				}
				continue;
			}
			if (parsed.type === "git") {
				const shorthand = `${parsed.host}/${parsed.path}`;
				const shorthandWithRef = parsed.ref ? `${shorthand}@${parsed.ref}` : undefined;
				if (trimmedSource === shorthand || (shorthandWithRef && trimmedSource === shorthandWithRef)) {
					suggestions.add(sourceStr);
				}
			}
		}
		return suggestions.values().next().value;
	}
	private parseSource(pkg: PackageSource): ParsedSource {
		const source = this.getPackageSourceString(pkg);
		if (source.startsWith("npm:")) {
			const spec = source.slice("npm:".length).trim();
			const { name, version } = this.parseNpmSpec(spec);
			return {
				type: "npm",
				spec,
				name,
				pinned: Boolean(version),
			};
		}
		if (isLocalPath(source)) {
			return { type: "local", path: source };
		}
		// Try parsing as git URL
		const gitParsed = parseGitUrl(source);
		if (gitParsed) {
			return gitParsed;
		}
		return { type: "local", path: source };
	}
	private async installedNpmMatchesPinnedVersion(source: NpmSource, installedPath: string): Promise<boolean> {
		const installedVersion = this.getInstalledNpmVersion(installedPath);
		if (!installedVersion) {
			return false;
		}
		const { version: pinnedVersion } = this.parseNpmSpec(source.spec);
		if (!pinnedVersion) {
			return true;
		}
		return installedVersion === pinnedVersion;
	}
	private async npmHasAvailableUpdate(source: NpmSource, installedPath: string): Promise<boolean> {
		if (isOfflineModeEnabled()) {
			return false;
		}
		const installedVersion = this.getInstalledNpmVersion(installedPath);
		if (!installedVersion) {
			return false;
		}
		try {
			const latestVersion = await this.getLatestNpmVersion(source.name);
			return latestVersion !== installedVersion;
		} catch {
			return false;
		}
	}
	private getInstalledNpmVersion(installedPath: string): string | undefined {
		const packageJsonPath = join(installedPath, "package.json");
		if (!existsSync(packageJsonPath)) return undefined;
		try {
			const content = readFileSync(packageJsonPath, "utf-8");
			const pkg = JSON.parse(content) as { version?: string };
			return pkg.version;
		} catch {
			return undefined;
		}
	}
	private async getLatestNpmVersion(packageName: string): Promise<string> {
		const npmCommand = this.getNpmCommand();
		const stdout = await this.runCommandCapture(
			npmCommand.command,
			[...npmCommand.args, "view", packageName, "version", "--json"],
			{ cwd: this.cwd, timeoutMs: NETWORK_TIMEOUT_MS },
		);
		const raw = stdout.trim();
		if (!raw) throw new Error("Empty response from npm view");
		return JSON.parse(raw);
	}
	private async gitHasAvailableUpdate(installedPath: string): Promise<boolean> {
		if (isOfflineModeEnabled()) {
			return false;
		}
		try {
			const localHead = await this.runCommandCapture("git", ["rev-parse", "HEAD"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			const remoteHead = await this.getRemoteGitHead(installedPath);
			return localHead.trim() !== remoteHead.trim();
		} catch {
			return false;
		}
	}
	private async getRemoteGitHead(installedPath: string): Promise<string> {
		const upstreamRef = await this.getGitUpstreamRef(installedPath);
		if (upstreamRef) {
			const remoteHead = await this.runGitRemoteCommand(installedPath, ["ls-remote", "origin", upstreamRef]);
			const match = remoteHead.match(/^([0-9a-f]{40})\s+/m);
			if (match?.[1]) {
				return match[1];
			}
		}
		const remoteHead = await this.runGitRemoteCommand(installedPath, ["ls-remote", "origin", "HEAD"]);
		const match = remoteHead.match(/^([0-9a-f]{40})\s+HEAD$/m);
		if (!match?.[1]) {
			throw new Error("Failed to determine remote HEAD");
		}
		return match[1];
	}
	private async getLocalGitUpdateTarget(
		installedPath: string,
	): Promise<{ ref: string; head: string; fetchArgs: string[] }> {
		try {
			const upstream = await this.runCommandCapture("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			const trimmedUpstream = upstream.trim();
			if (!trimmedUpstream.startsWith("origin/")) {
				throw new Error(`Unsupported upstream remote: ${trimmedUpstream}`);
			}
			const branch = trimmedUpstream.slice("origin/".length);
			if (!branch) {
				throw new Error("Missing upstream branch name");
			}
			const head = await this.runCommandCapture("git", ["rev-parse", "@{upstream}"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			return {
				ref: "@{upstream}",
				head,
				fetchArgs: [
					"fetch",
					"--prune",
					"--no-tags",
					"origin",
					`+refs/heads/${branch}:refs/remotes/origin/${branch}`,
				],
			};
		} catch {
			await this.runCommand("git", ["remote", "set-head", "origin", "-a"], { cwd: installedPath }).catch(() => {});
			const head = await this.runCommandCapture("git", ["rev-parse", "origin/HEAD"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			const originHeadRef = await this.runCommandCapture("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			}).catch(() => "");
			const branch = originHeadRef.trim().replace(/^refs\/remotes\/origin\//, "");
			if (branch) {
				return {
					ref: "origin/HEAD",
					head,
					fetchArgs: [
						"fetch",
						"--prune",
						"--no-tags",
						"origin",
						`+refs/heads/${branch}:refs/remotes/origin/${branch}`,
					],
				};
			}
			return {
				ref: "origin/HEAD",
				head,
				fetchArgs: ["fetch", "--prune", "--no-tags", "origin", "+HEAD:refs/remotes/origin/HEAD"],
			};
		}
	}
	private async getGitUpstreamRef(installedPath: string): Promise<string | undefined> {
		try {
			const upstream = await this.runCommandCapture("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], {
				cwd: installedPath,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			const trimmed = upstream.trim();
			if (!trimmed.startsWith("origin/")) {
				return undefined;
			}
			const branch = trimmed.slice("origin/".length);
			return branch ? `refs/heads/${branch}` : undefined;
		} catch {
			return undefined;
		}
	}
	private runGitRemoteCommand(installedPath: string, args: string[]): Promise<string> {
		return this.runCommandCapture("git", args, {
			cwd: installedPath,
			timeoutMs: NETWORK_TIMEOUT_MS,
			env: {
				GIT_TERMINAL_PROMPT: "0",
			},
		});
	}
	private async runWithConcurrency<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
		if (tasks.length === 0) {
			return [];
		}
		const results: T[] = new Array(tasks.length);
		let nextIndex = 0;
		const workerCount = Math.max(1, Math.min(limit, tasks.length));
		const worker = async () => {
			while (true) {
				const index = nextIndex;
				nextIndex += 1;
				if (index >= tasks.length) {
					return;
				}
				results[index] = await tasks[index]();
			}
		};
		await settleIndependentLifecycle(
			Array.from({ length: workerCount }, () => worker),
			"Concurrent package operations failed",
		);
		return results;
	}
	/** Get a unique identity for a package, ignoring version/ref. Used to detect when the same package is in both global and project settings. For git packages, uses normalized host/path to ensure SSH and HTTPS URLs for the same repository are treated as identical. */
	private getPackageIdentity(parsed: ParsedSource, scope?: SourceScope): string {
		if (parsed.type === "npm") return `npm:${parsed.name}`;
		if (parsed.type === "git") return `git:${parsed.host}/${parsed.path}`;
		// An absolute path cannot collide with either prefix and doubles as the settings-relative target.
		return this.localPackagePath(parsed, scope);
	}
	/** First entry per scope wins. Save overridden global entries for instruction-only resolution. */
	private selectPackages(globalSettings?: Settings, projectSettings?: Settings) {
		const selected: SelectedSource[] = [];
		const shadowed: SelectedSource[] = [];
		const seen = { project: new Set<string>(), user: new Set<string>() };
		for (const { pkg, scope } of this.configuredSources("project", globalSettings, projectSettings)) {
			const parsed = this.parseSource(pkg);
			const identity = this.getPackageIdentity(parsed, scope);
			if (seen[scope].has(identity)) continue;
			const target = seen.project.has(identity) ? shadowed : selected;
			seen[scope].add(identity);
			target.push({ pkg, scope, parsed });
		}
		return { selected, shadowed };
	}
	private parseNpmSpec(spec: string): { name: string; version?: string } {
		const match = spec.match(/^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/);
		if (!match) {
			return { name: spec };
		}
		const name = match[1] ?? spec;
		const version = match[2];
		return { name, version };
	}
	private getNpmCommand(): { command: string; args: string[] } {
		const configuredCommand = this.settingsManager.getNpmCommand();
		if (!configuredCommand || configuredCommand.length === 0) {
			return { command: "npm", args: [] };
		}
		const [command, ...args] = configuredCommand;
		if (!command) {
			throw new Error("Invalid npmCommand: first array entry must be a non-empty command");
		}
		return { command, args };
	}
	private assertProjectTrustedForScope(scope: SourceScope): void {
		if (scope === "project" && !this.settingsManager.isProjectTrusted()) {
			throw new Error("Project is not trusted; refusing to access project package storage");
		}
	}
	private getPackageManagerName(): string {
		const npmCommand = this.getNpmCommand();
		const commandParts = [npmCommand.command, ...npmCommand.args];
		const separatorIndex = commandParts.lastIndexOf("--");
		const packageManagerCommand = separatorIndex >= 0 ? commandParts[separatorIndex + 1] : npmCommand.command;
		return packageManagerCommand ? basename(packageManagerCommand).replace(/\.(cmd|exe)$/i, "") : "";
	}
	private async runNpmCommand(args: string[], options?: { cwd?: string }): Promise<void> {
		const npmCommand = this.getNpmCommand();
		await this.runCommand(npmCommand.command, [...npmCommand.args, ...args], options);
	}
	private async installGitDependencies(targetDir: string): Promise<void> {
		if (!existsSync(join(targetDir, "package.json"))) return;
		const args = this.settingsManager.getNpmCommand()?.length ? ["install"] : ["install", "--omit=dev"];
		await this.runNpmCommand(args, { cwd: targetDir });
	}
	private runNpmCommandSync(args: string[]): string {
		const npmCommand = this.getNpmCommand();
		return this.runCommandSync(npmCommand.command, [...npmCommand.args, ...args]);
	}
	private getNpmInstallArgs(specs: string[], installRoot: string): string[] {
		const packageManagerName = this.getPackageManagerName();
		// Extension packages run inside pi and resolve pi APIs through loader aliases/virtual modules.
		// Disable peer dependency resolution for managed installs (npm's --legacy-peer-deps, and
		// equivalent bun/pnpm settings) so package managers do not install or solve host-provided
		// @caupulican/pi-* peers. Stale auto-installed pi peers can otherwise block updates.
		if (packageManagerName === "bun") {
			return ["install", ...specs, "--cwd", installRoot, "--omit=peer"];
		}
		if (packageManagerName === "pnpm") {
			return [
				"install",
				...specs,
				"--prefix",
				installRoot,
				"--config.auto-install-peers=false",
				"--config.strict-peer-dependencies=false",
				"--config.strict-dep-builds=false",
			];
		}
		return ["install", ...specs, "--prefix", installRoot, "--legacy-peer-deps"];
	}
	private async installNpm(specs: string[], scope: SourceScope): Promise<void> {
		const installRoot = this.getNpmInstallRoot(scope);
		this.ensureNpmProject(installRoot);
		await this.runNpmCommand(this.getNpmInstallArgs(specs, installRoot));
	}
	private async uninstallNpm(source: NpmSource, scope: SourceScope): Promise<void> {
		const installRoot = this.getNpmInstallRoot(scope);
		if (!existsSync(installRoot)) {
			return;
		}
		const packageManagerName = this.getPackageManagerName();
		if (packageManagerName === "bun") {
			await this.runNpmCommand(["uninstall", source.name, "--cwd", installRoot]);
			return;
		}
		const args = ["uninstall", source.name, "--prefix", installRoot];
		if (packageManagerName !== "pnpm") {
			args.push("--legacy-peer-deps");
		}
		await this.runNpmCommand(args);
	}
	private async installGit(source: GitSource, scope: SourceScope): Promise<void> {
		const targetDir = this.getGitInstallPath(source, scope);
		if (existsSync(targetDir)) {
			await this.updateInstalledGitSource(source, targetDir);
			return;
		}
		const gitRoot = this.getGitInstallRoot(scope);
		if (gitRoot) {
			this.ensureGitIgnore(gitRoot);
		}
		mkdirSync(dirname(targetDir), { recursive: true });
		await this.runCommand("git", ["clone", source.repo, targetDir]);
		if (source.ref) {
			await this.runCommand("git", ["checkout", source.ref], { cwd: targetDir });
		}
		await this.installGitDependencies(targetDir);
	}
	private async updateGit(source: GitSource, scope: SourceScope): Promise<void> {
		const targetDir = this.getGitInstallPath(source, scope);
		if (!existsSync(targetDir)) {
			await this.installGit(source, scope);
			return;
		}
		await this.updateInstalledGitSource(source, targetDir);
	}
	private async updateInstalledGitSource(source: GitSource, targetDir: string): Promise<void> {
		if (source.ref) {
			await this.ensureGitRef(targetDir, ["fetch", "origin", source.ref], "FETCH_HEAD");
			return;
		}
		const target = await this.getLocalGitUpdateTarget(targetDir);
		await this.ensureGitRef(targetDir, target.fetchArgs, target.ref);
	}
	private async ensureGitRef(targetDir: string, fetchArgs: string[], ref: string): Promise<void> {
		// Fetch only the ref we will reset to, avoiding unrelated branch/tag noise.
		await this.runCommand("git", fetchArgs, { cwd: targetDir });
		const localHead = await this.runCommandCapture("git", ["rev-parse", "HEAD"], {
			cwd: targetDir,
			timeoutMs: NETWORK_TIMEOUT_MS,
		});
		const commitRef = `${ref}^{commit}`;
		const targetHead = await this.runCommandCapture("git", ["rev-parse", commitRef], {
			cwd: targetDir,
			timeoutMs: NETWORK_TIMEOUT_MS,
		});
		if (localHead.trim() === targetHead.trim()) {
			return;
		}
		await this.runCommand("git", ["reset", "--hard", commitRef], { cwd: targetDir });
		// Clean untracked files (extensions should be pristine)
		await this.runCommand("git", ["clean", "-fdx"], { cwd: targetDir });
		await this.installGitDependencies(targetDir);
	}
	private async refreshTemporaryGitSource(source: GitSource, sourceStr: string): Promise<void> {
		if (isOfflineModeEnabled()) {
			return;
		}
		try {
			await this.withProgress("pull", sourceStr, `Refreshing ${sourceStr}...`, async () => {
				await this.updateGit(source, "temporary");
			});
		} catch {
			// Keep cached temporary checkout if refresh fails.
		}
	}
	private async removeGit(source: GitSource, scope: SourceScope): Promise<void> {
		const targetDir = this.getGitInstallPath(source, scope);
		if (!existsSync(targetDir)) return;
		rmSync(targetDir, { recursive: true, force: true });
		this.pruneEmptyGitParents(targetDir, this.getGitInstallRoot(scope));
	}
	private pruneEmptyGitParents(targetDir: string, installRoot: string | undefined): void {
		if (!installRoot) return;
		const resolvedRoot = resolve(installRoot);
		let current = dirname(targetDir);
		while (current.startsWith(resolvedRoot) && current !== resolvedRoot) {
			if (!existsSync(current)) {
				current = dirname(current);
				continue;
			}
			const entries = readdirSync(current);
			if (entries.length > 0) {
				break;
			}
			try {
				rmSync(current, { recursive: true, force: true });
			} catch {
				break;
			}
			current = dirname(current);
		}
	}
	private ensureNpmProject(installRoot: string): void {
		if (!existsSync(installRoot)) {
			mkdirSync(installRoot, { recursive: true });
		}
		markPathIgnoredByCloudSync(installRoot);
		this.ensureGitIgnore(installRoot);
		const packageJsonPath = join(installRoot, "package.json");
		if (!existsSync(packageJsonPath)) {
			const pkgJson = { name: "pi-extensions", private: true };
			writeFileSync(packageJsonPath, JSON.stringify(pkgJson, null, 2), "utf-8");
		}
	}
	private ensureGitIgnore(dir: string): void {
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		const ignorePath = join(dir, ".gitignore");
		if (!existsSync(ignorePath)) {
			writeFileSync(ignorePath, "*\n!.gitignore\n", "utf-8");
		}
	}
	private getNpmInstallRoot(scope: SourceScope): string {
		if (scope === "temporary") {
			return this.getTemporaryDir("npm");
		}
		if (scope === "project") {
			this.assertProjectTrustedForScope(scope);
			return join(this.cwd, CONFIG_DIR_NAME, "npm");
		}
		return npmDir(this.agentDir);
	}
	private getGlobalNpmRoot(): string {
		const npmCommand = this.getNpmCommand();
		const commandKey = [npmCommand.command, ...npmCommand.args].join("\0");
		if (this.globalNpmRoot && this.globalNpmRootCommandKey === commandKey) {
			return this.globalNpmRoot;
		}
		if (this.getPackageManagerName() === "bun") {
			const binDir = this.runNpmCommandSync(["pm", "bin", "-g"]).trim();
			this.globalNpmRoot = join(dirname(binDir), "install", "global", "node_modules");
		} else {
			this.globalNpmRoot = this.runNpmCommandSync(["root", "-g"]).trim();
		}
		this.globalNpmRootCommandKey = commandKey;
		return this.globalNpmRoot;
	}
	private getPnpmGlobalPackagePath(packageName: string): string | undefined {
		if (this.getPackageManagerName() !== "pnpm") {
			return undefined;
		}
		const output = this.runNpmCommandSync(["list", "-g", "--depth", "0", "--json"]);
		const entries = JSON.parse(output) as Array<{ dependencies?: Record<string, { path?: string }> }>;
		for (const entry of entries) {
			const path = entry.dependencies?.[packageName]?.path;
			if (path) return path;
		}
		return undefined;
	}
	private getManagedNpmInstallPath(source: NpmSource, scope: SourceScope): string {
		return join(this.getNpmInstallRoot(scope), "node_modules", source.name);
	}
	private getLegacyGlobalNpmInstallPath(source: NpmSource): string | undefined {
		try {
			return this.getPnpmGlobalPackagePath(source.name) ?? join(this.getGlobalNpmRoot(), source.name);
		} catch {
			return undefined;
		}
	}
	private getNpmInstallPath(source: NpmSource, scope: SourceScope): string {
		const managedPath = this.getManagedNpmInstallPath(source, scope);
		if (scope !== "user" || existsSync(managedPath)) {
			return managedPath;
		}
		const legacyPath = this.getLegacyGlobalNpmInstallPath(source);
		return legacyPath && existsSync(legacyPath) ? legacyPath : managedPath;
	}
	private getGitInstallPath(source: GitSource, scope: SourceScope): string {
		if (scope === "temporary") {
			return this.getTemporaryDir(`git-${source.host}`, source.path);
		}
		const installRoot = this.getGitInstallRoot(scope);
		if (!installRoot) {
			throw new Error("Missing git install root");
		}
		return this.resolveManagedPath(installRoot, source.host, source.path);
	}
	private getGitInstallRoot(scope: SourceScope): string | undefined {
		if (scope === "temporary") {
			return undefined;
		}
		if (scope === "project") {
			this.assertProjectTrustedForScope(scope);
			return join(this.cwd, CONFIG_DIR_NAME, "git");
		}
		return gitDir(this.agentDir);
	}
	private getTemporaryDir(prefix: string, suffix?: string): string {
		const root = this.resolveManagedPath(getExtensionTempFolder(this.agentDir), prefix);
		const hash = sha256Hex(`${prefix}-${suffix ?? ""}`).slice(0, 8);
		return this.resolveManagedPath(root, hash, suffix ?? "");
	}
	private resolveManagedPath(root: string, ...parts: string[]): string {
		const resolvedRoot = resolve(root);
		const resolvedPath = resolve(resolvedRoot, ...parts);
		if (resolvedPath !== resolvedRoot && !resolvedPath.startsWith(`${resolvedRoot}${sep}`)) {
			throw new Error(`Refusing to use path outside package install root: ${resolvedPath}`);
		}
		return resolvedPath;
	}
	private getBaseDirForScope(scope: SourceScope): string {
		if (scope === "project") {
			this.assertProjectTrustedForScope(scope);
			return join(this.cwd, CONFIG_DIR_NAME);
		}
		if (scope === "user") {
			return this.agentDir;
		}
		return this.cwd;
	}
	private resolvePathFromBase(input: string, baseDir: string, exact = false): string {
		const resolved = resolvePath(input, baseDir, { homeDir: getHomeDir() });
		return exact || existsSync(resolved)
			? resolved
			: resolvePath(input, baseDir, { homeDir: getHomeDir(), trim: true });
	}
	private collectPackageResources(
		packageRoot: string,
		accumulator: ResourceAccumulator,
		filter: Exclude<PackageSource, string> | undefined,
		metadata: PathMetadata,
		resourceTypes: readonly ResourceType[] = RESOURCE_TYPES,
	): boolean {
		// A plain manifest is exhaustive. A filter can leave individual types to convention discovery.
		const manifest = readPiManifest(packageRoot);
		let hasResources = Boolean(filter || manifest);
		for (const resourceType of resourceTypes) {
			const patterns = filter?.[resourceType];
			const target = accumulator[resourceType];
			const entries = manifest?.[resourceType];
			let files: string[];
			if (entries && (patterns === undefined || entries.length > 0)) {
				const all = this.collectFilesFromManifestEntries(entries, packageRoot, resourceType);
				const selected = selectResourcePaths(all, entries.filter(isResourceOverridePattern), resolve(packageRoot));
				// Explicit filters see the manifest's restored paths last. Plain entries keep declaration order.
				files = patterns === undefined ? all.filter((file) => selected.has(file)) : [...selected];
			} else {
				if (!filter && manifest) continue;
				const dir = join(packageRoot, resourceType);
				if (!existsSync(dir)) continue;
				files = collectResourceFiles(dir, resourceType);
				hasResources = true;
			}
			// An explicit empty filter disables all files. An absent filter enables them all.
			const enabled =
				patterns !== undefined && patterns.length !== 0
					? selectResourcePaths(files, patterns, resolve(packageRoot))
					: undefined;
			for (const file of files)
				this.addResource(target, file, metadata, patterns === undefined || enabled?.has(file) === true);
		}
		return hasResources;
	}
	private collectFilesFromManifestEntries(entries: string[], root: string, resourceType: ResourceType): string[] {
		const sourceEntries = entries.filter((entry) => !isResourceOverridePattern(entry));
		const resolved = sourceEntries.flatMap((entry) => {
			if (!hasGlobPattern(entry)) {
				return [resolve(root, entry)];
			}
			return globSync(entry, {
				cwd: root,
				absolute: true,
				dot: false,
				nodir: false,
			}).map((match) => resolve(match));
		});
		return this.collectFilesFromPaths(resolved, resourceType);
	}
	private resolveLocalEntries(
		entries: string[],
		resourceType: ResourceType,
		target: Map<string, { metadata: PathMetadata; enabled: boolean }>,
		metadata: PathMetadata,
		baseDir: string,
	): void {
		if (entries.length === 0) return;
		// Collect all files from plain entries (non-pattern entries)
		const { plain, patterns } = splitPatterns(entries);
		const resolvedPlain = plain.map((p) => this.resolvePathFromBase(p, baseDir));
		const allFiles = this.collectFilesFromPaths(resolvedPlain, resourceType);
		const resolvedBaseDir = resolve(baseDir);
		const entryMetadata = metadata.baseDir ? metadata : { ...metadata, baseDir: resolvedBaseDir };
		// Determine which files are enabled based on patterns
		const enabledPaths = selectResourcePaths(allFiles, patterns, resolvedBaseDir);
		// Add all files with their enabled state
		for (const f of allFiles) {
			this.addResource(target, f, entryMetadata, enabledPaths.has(f));
		}
	}
	private addAutoDiscoveredResources(
		accumulator: ResourceAccumulator,
		globalSettings: ReturnType<PackageManagerSettingsSource["getGlobalSettings"]>,
		projectSettings: ReturnType<PackageManagerSettingsSource["getProjectSettings"]>,
		globalBaseDir: string,
		projectBaseDir: string,
		activeTypes: readonly ResourceType[] = RESOURCE_TYPES,
	): void {
		const userAgentsSkillsDir = join(getHomeDir(), ".agents", "skills");
		const projectTrusted = this.settingsManager.isProjectTrusted();
		const projectInstructionsEnabled = this.settingsManager.areProjectInstructionsEnabled();
		const projectAgentsSkillDirs =
			projectTrusted && projectInstructionsEnabled
				? collectAncestorAgentsSkillDirs(this.cwd).filter((dir) => resolve(dir) !== resolve(userAgentsSkillsDir))
				: [];
		// Project entries precede user entries. In each scope, .agents skills follow the native skills.
		for (const scope of ["project", "user"] as const) {
			const project = scope === "project";
			if (project && !projectTrusted) continue;
			const settings = project ? projectSettings : globalSettings;
			const baseDir = project ? projectBaseDir : globalBaseDir;
			const resourceTypes =
				project && !projectInstructionsEnabled ? activeTypes.filter((t) => t === "themes") : activeTypes;
			const metadata: PathMetadata = { source: "auto", scope, origin: "top-level", baseDir };
			for (const resourceType of resourceTypes) {
				const patterns = mergeResourceOverrides(settings, resourceType).filter(isResourceOverridePattern);
				const add = (paths: string[], origin: PathMetadata, root: string) => {
					const enabled = selectResourcePaths(paths, patterns, root);
					for (const path of paths) this.addResource(accumulator[resourceType], path, origin, enabled.has(path));
				};
				const dir = join(baseDir, resourceType);
				const paths =
					resourceType === "prompts" || resourceType === "themes"
						? collectAutoFileEntries(dir, resourceType === "prompts" ? ".md" : ".json")
						: collectResourceFiles(dir, resourceType);
				add(paths, metadata, baseDir);
				if (resourceType !== "skills") continue;
				for (const agentsDir of project ? projectAgentsSkillDirs : [userAgentsSkillsDir]) {
					const root = dirname(agentsDir);
					add(discoverSkillFiles(agentsDir, "agents"), { ...metadata, baseDir: root }, root);
				}
			}
		}
	}
	private collectFilesFromPaths(paths: string[], resourceType: ResourceType): string[] {
		const files: string[] = [];
		for (const p of paths) {
			try {
				const stats = statSync(p, { throwIfNoEntry: false });
				if (!stats) continue;
				if (stats.isFile()) {
					files.push(p);
				} else if (stats.isDirectory()) {
					files.push(...collectResourceFiles(p, resourceType));
				}
			} catch {
				// Ignore errors
			}
		}
		return files;
	}
	private addResource(
		map: Map<string, { metadata: PathMetadata; enabled: boolean }>,
		path: string,
		metadata: PathMetadata,
		enabled: boolean,
	): void {
		if (!path) return;
		const existing = map.get(path);
		if (!existing) {
			map.set(path, { metadata, enabled });
			return;
		}
		if (resourcePrecedenceRank(metadata) < resourcePrecedenceRank(existing.metadata)) {
			map.set(path, { metadata, enabled: existing.enabled && enabled });
		} else if (!enabled && existing.enabled) {
			map.set(path, { metadata: existing.metadata, enabled: false });
		}
	}
	private createAccumulator(): ResourceAccumulator {
		return {
			extensions: new Map(),
			skills: new Map(),
			prompts: new Map(),
			themes: new Map(),
		};
	}
	private getResourceProfileScanPath(resourceType: ResourceType, path: string): string | undefined {
		try {
			const stats = statSync(path);
			if (stats.isFile()) return path;
			if (resourceType === "skills" && stats.isDirectory()) {
				const skillFile = join(path, "SKILL.md");
				return existsSync(skillFile) ? skillFile : undefined;
			}
		} catch {}
		return undefined;
	}
	private getResourceBaseDirs(resourcePath: string, entry: { metadata: PathMetadata }): string[] {
		return resolveResourceProfileBaseDirs(resourcePath, {
			scope: entry.metadata.scope,
			baseDir:
				entry.metadata.baseDir ??
				(entry.metadata.scope === "project" ? join(this.cwd, CONFIG_DIR_NAME) : this.agentDir),
			cwd: this.cwd,
			agentDir: this.agentDir,
		});
	}
	private isResourceAllowedByProfile(
		resourceType: ResourceProfileKind,
		resourcePath: string,
		entry: { metadata: PathMetadata },
		options?: ResourceProfileLookupOptions,
		filter: Required<ResourceProfileFilterSettings> = this.settingsManager.getResourceProfileFilter(
			resourceType,
			options,
		),
	): boolean {
		const baseDirs = this.getResourceBaseDirs(resourcePath, entry);
		if (!resourceProfileAllowsPath(filter, resourcePath, baseDirs)) return false;
		if (this.settingsManager.isResourceExplicitlyDisabled(resourceType, resourcePath, baseDirs, options))
			return false;
		const resolvedPath = resolve(resourcePath);
		const canonicalPath = canonicalizePath(resolvedPath);
		if (resolvedPath !== resourcePath) {
			const resolvedBases = this.getResourceBaseDirs(resolvedPath, entry);
			if (this.settingsManager.isResourceExplicitlyDisabled(resourceType, resolvedPath, resolvedBases, options)) {
				return false;
			}
		}
		if (canonicalPath !== resolvedPath) {
			const canonicalBases = this.getResourceBaseDirs(canonicalPath, entry);
			if (filter.block.length > 0 && matchesResourceProfilePattern(canonicalPath, filter.block, canonicalBases)) {
				return false;
			}
			if (this.settingsManager.isResourceExplicitlyDisabled(resourceType, canonicalPath, canonicalBases, options)) {
				return false;
			}
		}
		return true;
	}
	private collectEmbeddedResourceProfiles(
		accumulator: ResourceAccumulator,
		additionalDiscoveredProfiles?: Record<string, ResourceProfileSettings>,
		additionalProjectDiscoveredProfiles?: Record<string, ResourceProfileSettings>,
		additionalProjectTrustDiscoveredProfiles?: Record<string, ResourceProfileSettings>,
		getExtensionAdmissionDenial?: (path: string, scope?: PathMetadata["scope"]) => string | undefined,
		activeTypes: readonly ResourceType[] = RESOURCE_TYPES,
	): void {
		const activeProfileNames = this.settingsManager.getActiveResourceProfileNames();
		const profileNames = activeProfileNames.length > 0 ? activeProfileNames : undefined;
		const globalActiveProfileNames = this.settingsManager.getActiveResourceProfileNames({ ignoreProject: true });
		const globalProfileNames = globalActiveProfileNames.length > 0 ? globalActiveProfileNames : undefined;
		const projectTrusted = this.settingsManager.isProjectTrusted();
		const allowProjectContent = projectTrusted && this.settingsManager.areProjectInstructionsEnabled();
		const projectBoundary = {
			cwd: this.cwd,
			projectRoots: collectProjectInstructionRoots(this.cwd),
			alwaysTrustedRoots: [this.agentDir],
			agentDirs: [this.agentDir],
		};
		const globalProfiles: Record<string, ResourceProfileSettings> = {};
		const projectTrustProfiles: Record<string, ResourceProfileSettings> = {};
		const projectProfiles: Record<string, ResourceProfileSettings> = {};
		const merge = (a: Record<string, ResourceProfileSettings>, b?: Record<string, ResourceProfileSettings>) =>
			b ? mergeResourceProfileMap(a, b) : a;
		const globalAdd = additionalDiscoveredProfiles ?? {};
		const trustAdd = projectTrusted ? (additionalProjectTrustDiscoveredProfiles ?? {}) : {};
		const mergedAdd = allowProjectContent ? (additionalProjectDiscoveredProfiles ?? {}) : trustAdd;
		const scanOptions: ResourceProfileLookupOptions = { discoveredDefinitions: mergedAdd };
		const trustOnlyScanOptions: ResourceProfileLookupOptions = { discoveredDefinitions: trustAdd };
		const globalScanOptions: ResourceProfileLookupOptions = { discoveredDefinitions: globalAdd, ignoreProject: true };
		const extAuthority = hasProfileExtensionImportAuthority(this.settingsManager);
		const globalExtAuthority = globalActiveProfileNames.length > 0;
		for (const resourceType of activeTypes) {
			if (resourceType === "themes") continue;
			const target = accumulator[resourceType];
			const entries = Array.from(target.entries()).sort(
				(a, b) => resourcePrecedenceRank(a[1].metadata) - resourcePrecedenceRank(b[1].metadata),
			);
			const seenGlobal = new Set<string>(),
				seenTrust = new Set<string>(),
				seenProject = new Set<string>();
			const rawByScanCanonical = new Map<string, string | null>();
			for (const [path, entry] of entries) {
				if (!entry.enabled) continue;
				const canonical = canonicalizePath(resolve(path));
				const extDenied = (p: string) =>
					resourceType === "extensions" && getExtensionAdmissionDenial?.(p, entry.metadata.scope) !== undefined;
				if (extDenied(path) || (canonical !== path && extDenied(canonical))) continue;
				const scanPath = this.getResourceProfileScanPath(resourceType, path);
				if (!scanPath || (scanPath !== path && scanPath !== canonical && extDenied(scanPath))) continue;
				const isAllowed = (opts: ResourceProfileLookupOptions, auth: boolean, p = path) =>
					(resourceType !== "extensions" || auth) && this.isResourceAllowedByProfile(resourceType, p, entry, opts);
				const ok = (opts: ResourceProfileLookupOptions, auth: boolean) =>
					isAllowed(opts, auth) && (scanPath === path || isAllowed(opts, auth, scanPath));
				const isProjectFile =
					entry.metadata.scope === "project" ||
					isProjectInstructionDenied(path, projectBoundary) ||
					isProjectInstructionDenied(scanPath, projectBoundary);
				const scanCanonical = canonicalizePath(resolve(scanPath));
				const needGlobal =
					!isProjectFile && !seenGlobal.has(scanCanonical) && ok(globalScanOptions, globalExtAuthority);
				const needTrust =
					!isProjectFile &&
					projectTrusted &&
					!seenTrust.has(scanCanonical) &&
					ok(trustOnlyScanOptions, extAuthority);
				const needProject = allowProjectContent && !seenProject.has(scanCanonical) && ok(scanOptions, extAuthority);
				if (!needGlobal && !needTrust && !needProject) continue;
				if (!rawByScanCanonical.has(scanCanonical)) {
					let raw: string | null = null;
					try {
						if (statSync(scanCanonical).size <= MAX_RESOURCE_PROFILE_SCAN_BYTES)
							raw = readFileSync(scanCanonical, "utf-8");
					} catch {}
					rawByScanCanonical.set(scanCanonical, raw);
				}
				const raw = rawByScanCanonical.get(scanCanonical);
				if (raw === null || raw === undefined) continue;
				const collect = (seen: Set<string>, profiles: typeof globalProfiles, names: typeof profileNames) => {
					seen.add(scanCanonical);
					collectResourceProfileBlocks(raw, names, profiles);
				};
				if (needGlobal) collect(seenGlobal, globalProfiles, globalProfileNames);
				if (needTrust) collect(seenTrust, projectTrustProfiles, profileNames);
				if (needProject) collect(seenProject, projectProfiles, profileNames);
			}
		}
		this.settingsManager.replaceDiscoveredResourceProfileDefinitions(
			merge(globalProfiles, globalAdd),
			allowProjectContent ? merge(projectProfiles, mergedAdd) : undefined,
			projectTrusted ? merge(projectTrustProfiles, trustAdd) : undefined,
		);
	}
	private applyResourceProfileFilters(accumulator: ResourceAccumulator): void {
		for (const resourceType of RESOURCE_TYPES) {
			const filter = this.settingsManager.getResourceProfileFilter(resourceType);
			const target = accumulator[resourceType];
			for (const [path, entry] of target.entries()) {
				if (!entry.enabled) continue;
				if (!this.isResourceAllowedByProfile(resourceType, path, entry, undefined, filter)) entry.enabled = false;
			}
		}
	}
	private toResolvedPaths(accumulator: ResourceAccumulator): ResolvedPaths {
		const mapToResolved = (
			entries: Map<string, { metadata: PathMetadata; enabled: boolean }>,
		): ResolvedResource[] => {
			const resolved = Array.from(entries.entries()).map(([path, { metadata, enabled }]) => ({
				path,
				enabled,
				metadata,
			}));
			resolved.sort((a, b) => resourcePrecedenceRank(a.metadata) - resourcePrecedenceRank(b.metadata));
			const seen = new Set<string>();
			return resolved.filter((entry) => {
				const canonicalPath = canonicalizePath(entry.path);
				if (seen.has(canonicalPath)) return false;
				seen.add(canonicalPath);
				return true;
			});
		};
		return {
			extensions: mapToResolved(accumulator.extensions),
			skills: mapToResolved(accumulator.skills),
			prompts: mapToResolved(accumulator.prompts),
			themes: mapToResolved(accumulator.themes),
		};
	}
	private spawnCommand(command: string, args: string[], options?: { cwd?: string }): ChildProcess {
		const env = getEnv();
		return spawnProcess(command, args, {
			cwd: options?.cwd,
			detached: process.platform !== "win32",
			stdio: isStdoutTakenOver() ? ["ignore", 2, 2] : "inherit",
			env,
		});
	}
	private spawnCaptureCommand(
		command: string,
		args: string[],
		options?: { cwd?: string; env?: Record<string, string> },
	): ChildProcessByStdio<null, Readable, Readable> {
		const baseEnv = getEnv();
		const env = options?.env ? { ...baseEnv, ...options.env } : baseEnv;
		return spawnProcess(command, args, {
			cwd: options?.cwd,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
			env,
		});
	}
	private async runCommandCapture(
		command: string,
		args: string[],
		options?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> },
	): Promise<string> {
		const child = this.spawnCaptureCommand(command, args, options);
		// Callers parse stdout, so a silently truncated tail would corrupt results.
		// Bound retention and fail loudly in the (pathological) overflow case.
		const maxCapturedOutput = 16 * 1024 * 1024;
		const stdout = createRollingOutputBuffer(maxCapturedOutput);
		const stderr = createRollingOutputBuffer(maxCapturedOutput);
		child.stdout?.on("data", (data) => stdout.push(data.toString()));
		child.stderr?.on("data", (data) => stderr.push(data.toString()));
		const timeoutMs = options?.timeoutMs ?? PACKAGE_CAPTURE_TIMEOUT_MS;
		const terminal = await waitForChildProcessWithTermination(child, {
			timeoutMs,
			killGraceMs: PACKAGE_COMMAND_KILL_GRACE_MS,
		});
		if (terminal.reason === "timeout") {
			throw new Error(`${command} ${args.join(" ")} timed out after ${timeoutMs}ms`);
		}
		if (terminal.code === 0) {
			if (stdout.truncated()) {
				throw new Error(`${command} ${args.join(" ")} produced more than ${maxCapturedOutput} bytes of output`);
			}
			return stdout.text().trim();
		}
		const exitStatus = terminal.code === null ? `signal ${child.signalCode ?? "unknown"}` : `code ${terminal.code}`;
		throw new Error(`${command} ${args.join(" ")} failed with ${exitStatus}: ${stderr.text() || stdout.text()}`);
	}
	private async runCommand(command: string, args: string[], options?: { cwd?: string }): Promise<void> {
		const child = this.spawnCommand(command, args, options);
		const terminal = await waitForChildProcessWithTermination(child, {
			timeoutMs: PACKAGE_OPERATION_TIMEOUT_MS,
			killGraceMs: PACKAGE_COMMAND_KILL_GRACE_MS,
		});
		if (terminal.reason === "timeout") {
			throw new Error(`${command} ${args.join(" ")} timed out after ${PACKAGE_OPERATION_TIMEOUT_MS}ms`);
		}
		if (terminal.code !== 0) {
			throw new Error(`${command} ${args.join(" ")} failed with code ${terminal.code}`);
		}
	}
	private runCommandSync(command: string, args: string[]): string {
		const env = getEnv();
		const result = spawnProcessSync(command, args, {
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf-8",
			env,
			timeout: 30_000,
		});
		if (result.error || result.status !== 0) {
			throw new Error(
				`Failed to run ${command} ${args.join(" ")}: ${result.error?.message || result.stderr || result.stdout}`,
			);
		}
		return (result.stdout || result.stderr || "").trim();
	}
}
