import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import chalk from "chalk";
import { admitNamedResource, type ResourceDiagnostic } from "../kernel/diagnostics.ts";
import { loadThemeFromPath, type Theme } from "../kernel/presentation-contracts.ts";
import { pathContains } from "../kernel/utils/paths.ts";
import {
	CONFIG_DIR_NAME,
	getBundledExtensionsDir,
	getBundledPromptsDir,
	getBundledSkillsDir,
} from "./storage/runtime-config.ts";

export type { ResourceCollision, ResourceDiagnostic } from "../kernel/diagnostics.ts";

import { isWorkerSession } from "../kernel/boundary-ports.ts";
import { createEventBus, type EventBus } from "../kernel/event-bus.ts";
import {
	createSyntheticSourceInfo,
	type PathMetadata,
	type SourceInfo,
	syntheticSourceName,
} from "../kernel/source-info.ts";
import { canonicalizePath, isLocalPath, resolvePath } from "../utils/paths.ts";
import {
	discoverBundledSkillPaths,
	replaceBundledSkillPaths,
	resolveSkillEntryPath,
} from "./context/skill-discovery.ts";
import {
	type LoadSkillsResult,
	loadSkills,
	type ReportBlockedSkillAlias,
	type Skill,
	SkillFrontmatterCache,
} from "./context/skills.ts";
import { readWorkerExtensionToolGrants } from "./execution/worker-extension-grants.ts";
import {
	type ExtensionImportAuthority,
	hasProfileExtensionImportAuthority,
	isDefaultOnBundledExtension,
	isExtensionPathAllowedForImport,
	isWorkerAdmittedExtensionPath,
	isWorkerSafeExtensionPath,
	resolveResourceProfileBaseDirs,
} from "./extension-import-authority.ts";
import { assertNoExtensionReloadErrors, disposeExtensionEventSubscriptions } from "./extensions/lifecycle.ts";
import {
	createExtensionRuntime,
	type ExtensionLoadSpec,
	loadExtension,
	loadExtensionFromFactory,
	loadExtensions,
	WORKER_EMPTY_TOOL_GRANT_MESSAGE,
} from "./extensions/loader.ts";
import type { Extension, ExtensionFactory, ExtensionRuntime, LoadExtensionsResult } from "./extensions/types.ts";
import { DefaultPackageManager } from "./package-manager.ts";
import {
	collectProjectInstructionRoots,
	isProjectInstructionDenied,
	normalizeBoundaryPath,
} from "./project-instruction-boundary.ts";
import type { PromptTemplate } from "./prompt-templates.ts";
import { loadPromptTemplates } from "./prompt-templates.ts";
import { scanContextFileThreats, stripInvisibleUnicode } from "./security/context-threat-scanner.ts";
import { collectResourceProfileBlocks, stripResourceProfileBlocks } from "./settings/resource-profile-blocks.ts";
import { resourceProfileAllowsPath } from "./settings/settings-rules.ts";
import type {
	PackageSource,
	ResourceProfileFilterSettings,
	ResourceProfileKind,
	ResourceProfileLookupOptions,
	ResourceProfileSettings,
	Settings,
} from "./settings/settings-schema.ts";
import { configFile, resourceDir } from "./storage/agent-paths.ts";
import { collectResourceFilesRecursively, readResourceDirectory } from "./util/resource-traversal.ts";

type ProfileOpts = ResourceProfileLookupOptions;
type BaseDirs = string | readonly string[];
type AdmissionOpt = Pick<ResourceReloadOptions, "getExtensionAdmissionDenial">;
/** Settings read by this module; the composition root passes SettingsManager. */
export interface ResourceLoaderSettingsSource {
	addDiscoveredResourceProfileDefinitions(profiles: Record<string, ResourceProfileSettings>): void;
	areProjectInstructionsEnabled(): boolean;
	getActiveResourceProfileNames(): string[];
	getEffectiveExternalResourceRoots(): string[];
	getGlobalSettings(): Settings;
	getNpmCommand(): string[] | undefined;
	getProjectContextFiles(): "on-demand" | "off";
	getProjectSettings(): Settings;
	getResourceProfileFilter(kind: ResourceProfileKind): Required<ResourceProfileFilterSettings>;
	isProjectTrusted(): boolean;
	isResourceAllowedByProfile(kind: ResourceProfileKind, path: string, baseDir?: BaseDirs, opts?: ProfileOpts): boolean;
	isResourceExplicitlyDisabled(
		kind: ResourceProfileKind,
		path: string,
		baseDir?: BaseDirs,
		opts?: ProfileOpts,
	): boolean;
	reload(): Promise<void>;
	replaceDiscoveredResourceProfileDefinitions(profiles: Record<string, ResourceProfileSettings>): void;
	setPackages(packages: PackageSource[]): void;
	setProjectPackages(packages: PackageSource[]): void;
}
export {
	hasInvisibleUnicode,
	scanContextFileThreats,
	stripInvisibleUnicode,
	type ThreatScope,
} from "./security/context-threat-scanner.ts";

export interface ResourceExtensionPaths {
	skillPaths?: Array<{ path: string; metadata: PathMetadata }>;
	promptPaths?: Array<{ path: string; metadata: PathMetadata }>;
	themePaths?: Array<{ path: string; metadata: PathMetadata }>;
}
export interface ResourceReloadOptions {
	/** Throw instead of accepting a hot reload with extension load/conflict errors. */
	failOnExtensionErrors?: boolean;
	/** Keep the previous extension generation alive until commitReload()/rollbackReload(). */
	deferExtensionDispose?: boolean;
	/** Skip settings reload when the caller already loaded the target generation. */
	skipSettingsReload?: boolean;
	getExtensionAdmissionDenial?: (path: string, scope?: PathMetadata["scope"]) => string | undefined;
}

export interface ReconcilableExtensionCandidate {
	path: string;
	authority: ExtensionImportAuthority;
	baseDir: string;
	metadata?: PathMetadata;
}

export interface ResourceLoader {
	getExtensions(): LoadExtensionsResult;
	getSkills(): LoadSkillsResult;
	/** Skills allowed by the active resource profile (for selection/invocation/visibility). */
	getActiveSkills(): Skill[];
	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] };
	/** Prompt templates allowed by the active resource profile. */
	getActivePrompts(): PromptTemplate[];
	getThemes(): { themes: Theme[]; diagnostics: ResourceDiagnostic[] };
	/** Themes allowed by the active resource profile. */
	getActiveThemes(): Theme[];
	getAgentsFiles(): { agentsFiles: Array<{ path: string; content?: string }> };
	getAdmittedAgentsRuleSources?(): Array<{ path: string; content: string }>;
	getProjectRuleAdmission?(): {
		projectContextEnabled: boolean;
		projectTrusted: boolean;
		isPathAllowed?: (filePath: string) => boolean;
	};
	/** Warnings about context files withheld by the active profile (empty when none). */
	getAgentsDiagnostics(): ResourceDiagnostic[];
	/** Profile-INDEPENDENT discovery (editor universe; metadata only, never loads content). */
	getDiscoverableSkillPaths(): string[];
	getDiscoverablePromptPaths(): string[];
	getDiscoverableAgentsFilePaths(): string[];
	getSystemPrompt(): string | undefined;
	getAppendSystemPrompt(): string[];
	getLoadedExtension(path: string): Extension | undefined;
	removeLoadedExtension(path: string): Extension | undefined;
	loadSingleExtension(
		path: string,
		options?: { exact?: boolean; metadata?: PathMetadata },
	): Promise<{ extension: Extension | null; error: string | null; displaced?: Extension[] }>;
	restoreDisplacedExtensions?(
		candidate: Extension,
		displaced: readonly Extension[],
		prev?: readonly Extension[],
	): void;
	getReconcilableExtensionCandidates?(options?: AdmissionOpt): Promise<ReconcilableExtensionCandidate[]>;
	/** Pure admission denial reason for an extension path, or undefined when admitted. */
	getExtensionAdmissionDenial?(path: string, scope?: PathMetadata["scope"]): string | undefined;
	/** Revalidate whether an extension path is currently admitted by instruction and worker boundaries. */
	isExtensionPathAdmitted?(path: string, scope?: PathMetadata["scope"]): boolean;
	/** Load one draft against a fresh runtime without mutating the live extension generation. */
	loadIsolatedExtension?(path: string, cwd: string): Promise<{ extension: Extension | null; error: string | null }>;
	extendResources(paths: ResourceExtensionPaths): void;
	reload(options?: ResourceReloadOptions): Promise<void>;
	/** Re-scan skill files so a just-written or archived skill is selectable without full `/reload`. */
	refreshSkills?(onBlocked?: ReportBlockedSkillAlias): void;
	commitReload?(): void | Promise<void>;
	rollbackReload?(): void | Promise<void>;
	/** Release the current (and any deferred) extension generation. Session dispose must call this. */
	dispose?(): void | Promise<void>;
	/** Get all discoverable extension paths (enabled and disabled) */
	getDiscoverableExtensionPaths(options?: AdmissionOpt): Promise<string[]>;
}

interface ResourceLoaderSnapshot {
	extensionsResult: LoadExtensionsResult;
	skills: Skill[];
	skillDiagnostics: ResourceDiagnostic[];
	prompts: PromptTemplate[];
	promptDiagnostics: ResourceDiagnostic[];
	themes: Theme[];
	themeDiagnostics: ResourceDiagnostic[];
	agentsFiles: Array<{ path: string; content?: string }>;
	agentsDiagnostics: ResourceDiagnostic[];
	lastAgentsFilePaths: string[];
	discoverableSkillPaths: string[];
	discoverablePromptPaths: string[];
	systemPrompt?: string;
	appendSystemPrompt: string[];
	lastSkillPaths: string[];
	extensionSkillSourceInfos: Map<string, SourceInfo>;
	extensionPromptSourceInfos: Map<string, SourceInfo>;
	extensionThemeSourceInfos: Map<string, SourceInfo>;
	lastPromptPaths: string[];
	lastThemePaths: string[];
}

/** Pure extension admission denial helper shared across loaders with or without `getExtensionAdmissionDenial`. */
export function extensionDenial(
	loader: Pick<ResourceLoader, "getExtensionAdmissionDenial" | "isExtensionPathAdmitted">,
	extensionPath: string,
	scope?: PathMetadata["scope"],
): string | undefined {
	const denial = loader.getExtensionAdmissionDenial?.(extensionPath, scope);
	if (denial !== undefined) return denial;
	if (loader.isExtensionPathAdmitted && !loader.isExtensionPathAdmitted(extensionPath, scope)) {
		return `Extension path is not admitted: ${extensionPath}`;
	}
	return undefined;
}

const WORKER_EXTENSION_CEILING_MESSAGE =
	"Worker sessions load only passive bundled extensions and extensions their launch profile granted a tool from; this extension was not loaded.";
interface ResolvedPromptInput {
	content: string | undefined;
	blockedProjectPath: boolean;
}

function refusedProjectInstructionMessage(path: string): string {
	return `Project context files are disabled; refused project instruction path: ${path}`;
}
function resolvePromptInput(
	input: string | undefined,
	description: string,
	isPathAdmitted: (path: string) => boolean,
): ResolvedPromptInput {
	if (!input) return { content: undefined, blockedProjectPath: false };
	const resolvedInput = resolvePath(input);
	if (!existsSync(resolvedInput)) return { content: input, blockedProjectPath: false };
	if (!isPathAdmitted(resolvedInput)) return { content: undefined, blockedProjectPath: true };
	try {
		return { content: readFileSync(resolvedInput, "utf-8"), blockedProjectPath: false };
	} catch (error) {
		console.error(chalk.yellow(`Warning: Could not read ${description} file ${input}: ${error}`));
		return { content: input, blockedProjectPath: false };
	}
}

/** Strip Trojan-Source invisible/bidi controls (keep ZWNJ/ZWJ/LRM/RLM) and block threat findings. */
function sanitizeContextFileContent(filePath: string, content: string): string {
	const profileFreeContent = stripResourceProfileBlocks(content);
	// Strip-and-continue avoids rejecting benign zero-width chars while neutralizing hidden payloads (agy #31).
	const { cleaned, removed } = stripInvisibleUnicode(profileFreeContent);
	if (removed > 0) console.error(chalk.yellow(`Warning: stripped ${removed} invisible/bidi char(s) from ${filePath}`));
	const findings = scanContextFileThreats(cleaned);
	if (findings.length === 0) return cleaned;
	console.error(chalk.yellow(`Warning: Blocked context file ${filePath}: ${findings.join(", ")}`));
	return `[BLOCKED: ${filePath} contained potential prompt injection (${findings.join(", ")}). Content not loaded.]`;
}
/** Returns whether `filePath` resides directly inside `agentDir` (lexical and canonical target). */
export function isGlobalAgentsFile(
	filePath: string,
	agentDir: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const resolvedAgentDir = normalizeBoundaryPath(canonicalizePath(agentDir), platform);
	const resolvedFilePath = resolvePath(filePath);
	const lexicalDir = normalizeBoundaryPath(canonicalizePath(dirname(resolvedFilePath)), platform);
	const targetDir = normalizeBoundaryPath(dirname(canonicalizePath(resolvedFilePath)), platform);
	return lexicalDir === resolvedAgentDir && targetDir === resolvedAgentDir;
}
function loadRawContextFilesFromDir(
	dir: string,
	shouldRead?: (filePath: string) => boolean,
): Array<{ path: string; rawContent: string }> {
	const candidates = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD", "GEMINI.md", "GEMINI.MD"];
	const files: Array<{ path: string; rawContent: string }> = [];
	for (const filename of candidates) {
		const filePath = join(dir, filename);
		if (!existsSync(filePath)) continue;
		if (shouldRead && !shouldRead(filePath)) continue;
		try {
			if (!statSync(filePath).isFile()) continue;
			files.push({ path: filePath, rawContent: readFileSync(filePath, "utf-8") });
		} catch (error) {
			console.error(chalk.yellow(`Warning: Could not read ${filePath}: ${error}`));
		}
	}
	return files;
}
/** Discover project/agent context files with raw content (profile blocks intact, unsanitized). */
export function loadRawProjectContextFiles(options: {
	cwd: string;
	agentDir: string;
	projectTrusted?: boolean;
	/** When true, walk cwd/ancestor context files. Default is global `agentDir` files only. */
	includeProject?: boolean;
	/** Testable filesystem case semantics; production defaults to the current platform. */
	platform?: NodeJS.Platform;
}): Array<{ path: string; rawContent: string }> {
	const resolvedCwd = resolvePath(options.cwd);
	const resolvedAgentDir = resolvePath(options.agentDir);
	const platform = options.platform ?? process.platform;
	const normalizeKey = (value: string) => normalizeBoundaryPath(value, platform);
	const allowProject = options.includeProject === true && options.projectTrusted !== false;
	const projectRoots = allowProject ? [] : collectProjectInstructionRoots(resolvedCwd);
	const seen = new Set<string>();
	const readNew = (dir: string, blockProjectTargets = false) =>
		loadRawContextFilesFromDir(dir, (filePath) => {
			if (
				blockProjectTargets &&
				isProjectInstructionDenied(filePath, {
					cwd: resolvedCwd,
					projectRoots,
					alwaysTrustedRoots: [resolvedAgentDir],
					agentDirs: [resolvedAgentDir],
					platform,
				})
			) {
				return false;
			}
			const key = normalizeKey(canonicalizePath(filePath));
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	const contextFiles = readNew(resolvedAgentDir, !allowProject);
	if (allowProject) {
		const ancestorContextFiles: Array<{ path: string; rawContent: string }> = [];
		let currentDir = resolvedCwd;
		const root = resolve("/");
		while (true) {
			ancestorContextFiles.unshift(...readNew(currentDir));
			if (currentDir === root) break;
			const parentDir = resolve(currentDir, "..");
			if (parentDir === currentDir) break;
			currentDir = parentDir;
		}
		contextFiles.push(...ancestorContextFiles);
	}
	return contextFiles;
}
/** Discover project/agent context files with sanitized content (profile blocks stripped, threat-scanned). */
export function loadProjectContextFiles(options: {
	cwd: string;
	agentDir: string;
	projectTrusted?: boolean;
	/** When true, list cwd/ancestor files as paths. Default is global `agentDir` files only. */
	includeProject?: boolean;
	platform?: NodeJS.Platform;
}): Array<{ path: string; content?: string }> {
	return loadRawProjectContextFiles({
		cwd: options.cwd,
		agentDir: options.agentDir,
		projectTrusted: options.projectTrusted,
		includeProject: options.includeProject === true,
		platform: options.platform,
	}).map((file) =>
		isGlobalAgentsFile(file.path, options.agentDir, options.platform)
			? { path: file.path, content: sanitizeContextFileContent(file.path, file.rawContent) }
			: { path: file.path },
	);
}

export interface DefaultResourceLoaderOptions {
	cwd: string;
	agentDir: string;
	settingsManager: ResourceLoaderSettingsSource;
	eventBus?: EventBus;
	additionalExtensionPaths?: string[];
	additionalSkillPaths?: string[];
	additionalPromptTemplatePaths?: string[];
	additionalThemePaths?: string[];
	extensionFactories?: ExtensionFactory[];
	/** When false, skip uninstalled configured packages (used by unattended hosts like the away daemon). */
	installMissingPackages?: boolean;
	noExtensions?: boolean;
	noSkills?: boolean;
	noPromptTemplates?: boolean;
	noThemes?: boolean;
	noContextFiles?: boolean;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	skillsOverride?: (base: LoadSkillsResult) => LoadSkillsResult;
	promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
		prompts: PromptTemplate[];
		diagnostics: ResourceDiagnostic[];
	};
	themesOverride?: (base: { themes: Theme[]; diagnostics: ResourceDiagnostic[] }) => {
		themes: Theme[];
		diagnostics: ResourceDiagnostic[];
	};
	agentsFilesOverride?: (base: { agentsFiles: Array<{ path: string; content?: string }> }) => {
		agentsFiles: Array<{ path: string; content?: string }>;
	};
	systemPromptOverride?: (base: string | undefined) => string | undefined;
	appendSystemPromptOverride?: (base: string[]) => string[];
}

export class DefaultResourceLoader implements ResourceLoader {
	private cwd: string;
	private agentDir: string;
	private settingsManager: ResourceLoaderSettingsSource;
	private eventBus: EventBus;
	private packageManager: DefaultPackageManager;
	private additionalExtensionPaths: string[];
	private readonly resolvedAdditionalExtensionPaths = new Map<string, string>();
	private additionalSkillPaths: string[];
	private additionalPromptTemplatePaths: string[];
	private additionalThemePaths: string[];
	private extensionFactories: ExtensionFactory[];
	private installMissingPackages: boolean;
	private noExtensions: boolean;
	private noSkills: boolean;
	private noPromptTemplates: boolean;
	private noThemes: boolean;
	private noContextFiles: boolean;
	private systemPromptSource?: string;
	private appendSystemPromptSource?: string[];
	private extensionsOverride?: DefaultResourceLoaderOptions["extensionsOverride"];
	private skillsOverride?: DefaultResourceLoaderOptions["skillsOverride"];
	private promptsOverride?: DefaultResourceLoaderOptions["promptsOverride"];
	private themesOverride?: DefaultResourceLoaderOptions["themesOverride"];
	private agentsFilesOverride?: DefaultResourceLoaderOptions["agentsFilesOverride"];
	private systemPromptOverride?: DefaultResourceLoaderOptions["systemPromptOverride"];
	private appendSystemPromptOverride?: DefaultResourceLoaderOptions["appendSystemPromptOverride"];
	private extensionsResult: LoadExtensionsResult = { extensions: [], errors: [], runtime: createExtensionRuntime() };
	private skills: Skill[] = [];
	private readonly skillFrontmatter = new SkillFrontmatterCache();
	private skillDiagnostics: ResourceDiagnostic[] = [];
	private prompts: PromptTemplate[] = [];
	private promptDiagnostics: ResourceDiagnostic[] = [];
	private themes: Theme[] = [];
	private themeDiagnostics: ResourceDiagnostic[] = [];
	private agentsFiles: Array<{ path: string; content?: string }> = [];
	private systemPrompt?: string;
	private appendSystemPrompt: string[] = [];
	private lastSkillPaths: string[] = [];
	private lastAgentsFilePaths: string[] = [];
	private discoverableSkillPaths: string[] = [];
	private discoverablePromptPaths: string[] = [];
	private agentsDiagnostics: ResourceDiagnostic[] = [];
	private extensionSkillSourceInfos: Map<string, SourceInfo> = new Map();
	private extensionPromptSourceInfos: Map<string, SourceInfo> = new Map();
	private extensionThemeSourceInfos: Map<string, SourceInfo> = new Map();
	private lastPromptPaths: string[] = [];
	private lastThemePaths: string[] = [];
	private projectInstructionRoots: string[];
	private readonly alwaysTrustedInstructionRoots: string[];
	private pendingReloadSnapshot: ResourceLoaderSnapshot | undefined;
	private reloadCanonicalPaths: Map<string, string> | undefined;

	constructor(options: DefaultResourceLoaderOptions) {
		this.cwd = resolvePath(options.cwd);
		this.agentDir = resolvePath(options.agentDir);
		this.settingsManager = options.settingsManager;
		this.eventBus = options.eventBus ?? createEventBus();
		this.projectInstructionRoots = collectProjectInstructionRoots(this.cwd);
		this.alwaysTrustedInstructionRoots = Array.from(
			new Set(
				[this.agentDir, getBundledExtensionsDir(), getBundledSkillsDir(), getBundledPromptsDir()].map((path) =>
					resolvePath(path),
				),
			),
		);
		this.packageManager = new DefaultPackageManager({
			cwd: this.cwd,
			agentDir: this.agentDir,
			settingsManager: this.settingsManager,
		});
		this.additionalExtensionPaths = options.additionalExtensionPaths ?? [];
		this.additionalSkillPaths = options.additionalSkillPaths ?? [];
		this.additionalPromptTemplatePaths = options.additionalPromptTemplatePaths ?? [];
		this.additionalThemePaths = options.additionalThemePaths ?? [];
		this.noExtensions = options.noExtensions ?? false;
		this.installMissingPackages = options.installMissingPackages ?? true;
		this.extensionFactories = options.extensionFactories ?? [];
		this.noSkills = options.noSkills ?? false;
		this.noPromptTemplates = options.noPromptTemplates ?? false;
		this.noThemes = options.noThemes ?? false;
		this.noContextFiles = options.noContextFiles ?? false;
		this.systemPromptSource = options.systemPrompt;
		this.appendSystemPromptSource = options.appendSystemPrompt;
		this.extensionsOverride = options.extensionsOverride;
		this.skillsOverride = options.skillsOverride;
		this.promptsOverride = options.promptsOverride;
		this.themesOverride = options.themesOverride;
		this.agentsFilesOverride = options.agentsFilesOverride;
		this.systemPromptOverride = options.systemPromptOverride;
		this.appendSystemPromptOverride = options.appendSystemPromptOverride;
	}
	getExtensions(): LoadExtensionsResult {
		return this.extensionsResult;
	}
	getSkills(): LoadSkillsResult {
		return { skills: this.skills, diagnostics: this.skillDiagnostics };
	}
	/** Live profile-filtered skills; `getSkills()` returns the full set for editor/listings. */
	getActiveSkills(): Skill[] {
		return this.filterByProfile(this.skills, "skills", (s) => s.filePath);
	}
	/** Re-scan bundled and user skills without a full extension reload. */
	refreshSkills(onBlocked?: ReportBlockedSkillAlias): void {
		if (this.noSkills) return;
		const userSkillsDir = resourceDir("skills", this.agentDir);
		const root = getBundledSkillsDir();
		const bundled = discoverBundledSkillPaths(root);
		const additional = this.additionalSkillPaths.map((path) => this.resolveResourcePath(path));
		const bundledPaths = this.filterInstructionPaths(
			replaceBundledSkillPaths(this.lastSkillPaths, root, bundled, additional),
		);
		const nextPaths = this.mergePaths(bundledPaths, existsSync(userSkillsDir) ? [userSkillsDir] : []);
		this.discoverableSkillPaths = this.filterInstructionPaths(
			replaceBundledSkillPaths(this.discoverableSkillPaths, root, bundled, additional),
		);
		this.lastSkillPaths = nextPaths;
		this.updateSkillsFromPaths(nextPaths, undefined, onBlocked);
	}
	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] } {
		return { prompts: this.prompts, diagnostics: this.promptDiagnostics };
	}
	/** Prompt templates permitted by the currently active resource profile. */
	getActivePrompts(): PromptTemplate[] {
		return this.filterByProfile(this.prompts, "prompts", (p) => p.filePath);
	}
	getThemes(): { themes: Theme[]; diagnostics: ResourceDiagnostic[] } {
		return { themes: this.themes, diagnostics: this.themeDiagnostics };
	}
	/** Themes permitted by the CURRENTLY active resource profile. */
	getActiveThemes(): Theme[] {
		return this.filterByProfile(this.themes, "themes", (t) => t.sourcePath || undefined);
	}
	getAgentsFiles(): { agentsFiles: Array<{ path: string; content?: string }> } {
		return { agentsFiles: this.agentsFiles };
	}
	/** Rule text from already-admitted instruction files (`agentsFiles`); does not discover new paths. */
	getAdmittedAgentsRuleSources(): Array<{ path: string; content: string }> {
		const sources: Array<{ path: string; content: string }> = [];
		for (const file of this.agentsFiles) {
			const content = file.content ?? this.readAdmittedAgentsContent(file.path);
			if (!content || content.startsWith("[BLOCKED:")) continue;
			sources.push({ path: file.path, content });
		}
		return sources;
	}
	getProjectRuleAdmission() {
		return {
			projectContextEnabled: !this.noContextFiles && this.settingsManager.getProjectContextFiles() === "on-demand",
			projectTrusted: this.settingsManager.isProjectTrusted(),
			isPathAllowed: (path: string) => this.settingsManager.isResourceAllowedByProfile("agents", path, this.cwd),
		};
	}
	private readAdmittedAgentsContent(filePath: string): string | undefined {
		try {
			return sanitizeContextFileContent(filePath, readFileSync(filePath, "utf-8"));
		} catch {
			return undefined;
		}
	}
	/** Warnings about context files withheld by the active profile (empty when none). */
	getAgentsDiagnostics(): ResourceDiagnostic[] {
		return this.agentsDiagnostics;
	}
	/** Profile-independent pre-filter path sets for the profile editor (metadata only). */
	getDiscoverableSkillPaths(): string[] {
		return [...this.discoverableSkillPaths];
	}
	getDiscoverablePromptPaths(): string[] {
		return [...this.discoverablePromptPaths];
	}
	getDiscoverableAgentsFilePaths(): string[] {
		return [...this.lastAgentsFilePaths];
	}
	getSystemPrompt(): string | undefined {
		return this.systemPrompt;
	}
	getAppendSystemPrompt(): string[] {
		return this.appendSystemPrompt;
	}
	/** Per-reload realpath memo to avoid redundant native calls during instruction admission (~1.8s on Windows). */
	private canonicalInstructionPath(path: string): string {
		const memo = this.reloadCanonicalPaths;
		if (memo === undefined) return canonicalizePath(path);
		let canonical = memo.get(path);
		if (canonical === undefined) {
			canonical = canonicalizePath(path);
			memo.set(path, canonical);
		}
		return canonical;
	}
	private isProjectInstructionPath(resourcePath: string, projectRoots?: readonly string[]): boolean {
		return isProjectInstructionDenied(resourcePath, {
			cwd: this.cwd,
			projectRoots: projectRoots ?? this.projectInstructionRoots,
			alwaysTrustedRoots: this.alwaysTrustedInstructionRoots,
			agentDirs: [this.agentDir],
			canonicalize: (path) => this.canonicalInstructionPath(path),
		});
	}
	private isInstructionPathAdmitted(
		resourcePath: string,
		scope?: PathMetadata["scope"],
		projectRoots?: readonly string[],
	): boolean {
		if (this.settingsManager.isProjectTrusted() && this.settingsManager.areProjectInstructionsEnabled()) return true;
		return scope !== "project" && !this.isProjectInstructionPath(resourcePath, projectRoots);
	}
	private normalizeExtensionPath(rawPath: string, metadataByPath?: Map<string, PathMetadata>): string {
		const normalized = resolvePath(rawPath, this.cwd);
		const meta = metadataByPath?.get(rawPath);
		if (meta && !metadataByPath!.has(normalized)) metadataByPath!.set(normalized, meta);
		return normalized;
	}
	private filterInstructionPaths(paths: string[], metadataByPath?: Map<string, PathMetadata>): string[] {
		return paths.filter((path) => this.isInstructionPathAdmitted(path, metadataByPath?.get(path)?.scope));
	}
	/** Extension files this worker process's launch profile explicitly granted a tool from (none outside a worker). */
	private workerGrantedExtensionPaths(): string[] {
		return isWorkerSession() ? readWorkerExtensionToolGrants().map((grant) => grant.extensionPath) : [];
	}
	/** Tool names a worker may take from this file, or undefined to load whole; [] denies a non-granted file. */
	private workerToolOnlyGrant(extensionPath: string): readonly string[] | undefined {
		if (!isWorkerSession() || isWorkerSafeExtensionPath(extensionPath)) return undefined;
		const canonical = canonicalizePath(extensionPath);
		return readWorkerExtensionToolGrants()
			.filter((grant) => canonicalizePath(grant.extensionPath) === canonical)
			.map((grant) => grant.tool);
	}
	private resolveExactOrTrimmedPath(entry: string): string {
		const exact = resolvePath(entry, this.cwd);
		return existsSync(exact) ? exact : this.resolveResourcePath(entry);
	}
	private resolveInitialLocalCliPath(entry: string): string {
		const exact = resolvePath(entry, this.cwd);
		if (lstatSync(exact, { throwIfNoEntry: false }) !== undefined) return exact;
		const trimmed = this.resolveResourcePath(entry);
		return lstatSync(trimmed, { throwIfNoEntry: false }) !== undefined ? trimmed : exact;
	}
	private resolveAdditionalExtensionSources(): string[] {
		return this.additionalExtensionPaths.map((entry) => {
			if (!isLocalPath(entry)) return entry;
			let resolved = this.resolvedAdditionalExtensionPaths.get(entry);
			if (resolved === undefined) {
				resolved = this.resolveInitialLocalCliPath(entry);
				this.resolvedAdditionalExtensionPaths.set(entry, resolved);
			}
			return resolved;
		});
	}
	/** Explicitly supplied paths the project-instruction boundary refuses, so each refusal is reported, never silent. */
	private refusedInstructionPaths(paths: string[], exact = false): string[] {
		return paths
			.filter((path) => !this.isInstructionPathAdmitted(path))
			.map((path) => (exact ? resolvePath(path, this.cwd) : this.resolveExactOrTrimmedPath(path)));
	}
	private collectAdmittedAgentsProfiles(projectRoots?: readonly string[]): {
		rawAgentsFiles: Array<{ path: string; rawContent: string }>;
		agentEmbeddedProfiles: Record<string, ResourceProfileSettings>;
	} {
		// Global files always load; project/ancestor files require `projectContextFiles: "on-demand"` and no `-nc`.
		const rawAgentsFiles = loadRawProjectContextFiles({
			cwd: this.cwd,
			agentDir: this.agentDir,
			projectTrusted: this.settingsManager.isProjectTrusted(),
			includeProject: !this.noContextFiles && this.settingsManager.getProjectContextFiles() === "on-demand",
		}).filter((file) => this.isInstructionPathAdmitted(file.path, undefined, projectRoots));
		const agentEmbeddedProfiles: Record<string, ResourceProfileSettings> = {};
		const activeProfileNames = this.settingsManager.getActiveResourceProfileNames();
		// Metadata-only discovery of `<resource-profile>` blocks; denied/disabled files never contribute definitions.
		const opts = { includeDiscovered: false };
		for (const file of rawAgentsFiles) {
			if (this.settingsManager.isResourceExplicitlyDisabled("agents", file.path, this.cwd, opts)) continue;
			try {
				collectResourceProfileBlocks(file.rawContent, activeProfileNames, agentEmbeddedProfiles);
			} catch {}
		}
		return { rawAgentsFiles, agentEmbeddedProfiles };
	}
	private profileBases(p: string, m?: Pick<PathMetadata, "scope" | "baseDir">, fallback?: string): string[] {
		return resolveResourceProfileBaseDirs(p, {
			scope: m?.scope,
			baseDir: m?.baseDir ?? fallback,
			cwd: this.cwd,
			agentDir: this.agentDir,
		});
	}
	private composeDenial(outer?: ResourceReloadOptions["getExtensionAdmissionDenial"]) {
		return (p: string, s?: PathMetadata["scope"]) => outer?.(p, s) ?? extensionDenial(this, p, s);
	}
	/** The configured packages' resources; a loader that installs nothing skips each package that is not installed. */
	private async resolveConfiguredPackages(
		skipSettings = false,
		roots?: readonly string[],
		outerDenial?: ResourceReloadOptions["getExtensionAdmissionDenial"],
	) {
		if (!skipSettings) await this.settingsManager.reload();
		const { rawAgentsFiles, agentEmbeddedProfiles } = this.collectAdmittedAgentsProfiles(roots);
		const onMissing = this.installMissingPackages ? undefined : async () => "skip" as const;
		const resolvedPaths = await this.packageManager.resolve(onMissing, {
			additionalDiscoveredProfiles: agentEmbeddedProfiles,
			getExtensionAdmissionDenial: this.composeDenial(outerDenial),
		});
		const resolvedAdditionalExtensionPaths = this.resolveAdditionalExtensionSources();
		const additionalExtensionPaths = this.filterInstructionPaths(resolvedAdditionalExtensionPaths);
		const cliExtensionPaths = await this.packageManager.resolveExtensionSources(additionalExtensionPaths, {
			temporary: true,
			exact: true,
		});
		return {
			resolvedPaths,
			additionalExtensionPaths,
			resolvedAdditionalExtensionPaths,
			cliExtensionPaths,
			rawAgentsFiles,
		};
	}
	/** The profile editor also needs paths disabled in the active profile. */
	async getDiscoverableExtensionPaths(options?: AdmissionOpt): Promise<string[]> {
		const { resolvedPaths, cliExtensionPaths } = await this.resolveConfiguredPackages(
			false,
			collectProjectInstructionRoots(this.cwd),
			options?.getExtensionAdmissionDenial,
		);
		const allPaths = new Set<string>();
		for (const { extensions } of [resolvedPaths, cliExtensionPaths])
			for (const { path, metadata } of extensions)
				if (this.isInstructionPathAdmitted(path, metadata.scope)) allPaths.add(path);
		for (const path of [...this.discoverExternalExtensionPaths(), ...this.discoverBundledExtensionPaths()])
			if (this.isInstructionPathAdmitted(path)) allPaths.add(path);
		return Array.from(allPaths);
	}
	/** Discover `<root>/extensions/<name>` directories across external roots (shared with profile editor). */
	private discoverExternalExtensionPaths(): string[] {
		return this.settingsManager
			.getEffectiveExternalResourceRoots()
			.flatMap((root) => this.discoverExtensionPathsInDirectory(join(root, "extensions")));
	}
	private discoverBundledExtensionPaths(): string[] {
		return this.discoverExtensionPathsInDirectory(getBundledExtensionsDir());
	}
	private discoverExtensionPathsInDirectory(extensionsDir: string): string[] {
		return readResourceDirectory(extensionsDir, { followSymbolicLinks: true })
			.filter((entry) => entry.isDirectory)
			.map((entry) => entry.path)
			.filter(
				(entryPath) =>
					existsSync(join(entryPath, "index.ts")) ||
					existsSync(join(entryPath, "index.js")) ||
					existsSync(join(entryPath, "package.json")),
			);
	}
	private loadedExtensionIndex(extensionPath: string): number {
		return this.extensionsResult.extensions.findIndex(
			(ext) => ext.path === extensionPath || ext.resolvedPath === extensionPath,
		);
	}
	getLoadedExtension(extensionPath: string): Extension | undefined {
		return this.extensionsResult.extensions[this.loadedExtensionIndex(extensionPath)];
	}
	removeLoadedExtension(extensionPath: string): Extension | undefined {
		const index = this.loadedExtensionIndex(extensionPath);
		return index < 0 ? undefined : this.extensionsResult.extensions.splice(index, 1)[0];
	}
	/** Single extension admission plan shared by reload() and reconcileLoadedExtensions(). */
	private collectAdmittedExtensionPlan(
		resolvedPaths: Awaited<ReturnType<DefaultPackageManager["resolve"]>>,
		cliExtensionPaths: Awaited<ReturnType<DefaultPackageManager["resolveExtensionSources"]>>,
		metadataByPath: Map<string, PathMetadata>,
		projectRoots?: readonly string[],
	): {
		candidates: ReconcilableExtensionCandidate[];
		cliEnabledExtensions: string[];
		workerGrantedExtensionPaths: string[];
	} {
		const recordEnabled = (resources: Array<{ path: string; enabled: boolean; metadata: PathMetadata }>) => {
			for (const r of resources) if (!metadataByPath.has(r.path)) metadataByPath.set(r.path, r.metadata);
			return resources.filter((r) => r.enabled);
		};
		const enabledExtensions = recordEnabled(resolvedPaths.extensions)
			.map((resource) => ({
				...resource,
				path: this.normalizeExtensionPath(resource.path, metadataByPath),
			}))
			.filter((resource) => this.isInstructionPathAdmitted(resource.path, resource.metadata.scope, projectRoots))
			.map((resource) => resource.path);
		const cliEnabledExtensions = recordEnabled(cliExtensionPaths.extensions)
			.map((resource) => this.normalizeExtensionPath(resource.path, metadataByPath))
			.filter((path) => this.isInstructionPathAdmitted(path, metadataByPath.get(path)?.scope, projectRoots));
		// Authority-bearing bundled extensions stay profile-gated; passive default-on ones still honor blocks.
		const bundledExtensions = this.discoverBundledExtensionPaths().map((entry) => this.normalizeExtensionPath(entry));
		for (const entryPath of bundledExtensions)
			metadataByPath.set(entryPath, {
				source: "bundled",
				scope: "user",
				origin: "top-level",
				baseDir: getBundledExtensionsDir(),
			});
		const externalExtensions = this.discoverExternalExtensionPaths().map((entry) =>
			this.normalizeExtensionPath(entry),
		);
		for (const entryPath of externalExtensions)
			metadataByPath.set(entryPath, { source: "external", scope: "user", origin: "top-level" });
		for (const resource of cliExtensionPaths.extensions)
			metadataByPath.set(this.normalizeExtensionPath(resource.path), {
				...resource.metadata,
				source: "cli",
				origin: "top-level",
			});
		const workerGrantedExtensionPaths = this.workerGrantedExtensionPaths().map((entry) =>
			this.normalizeExtensionPath(entry),
		);
		for (const grantedPath of workerGrantedExtensionPaths)
			if (!metadataByPath.has(grantedPath))
				metadataByPath.set(grantedPath, { source: "cli", scope: "temporary", origin: "top-level" });
		const hasProfile = hasProfileExtensionImportAuthority(this.settingsManager);
		const extFilter = this.settingsManager.getResourceProfileFilter("extensions");
		const bases = (p: string, b: string, m = metadataByPath.get(p)) => this.profileBases(p, m, b);
		const allowCwd = (p: string) => resourceProfileAllowsPath(extFilter, p, bases(p, this.cwd));
		const allow = (p: string, a: ExtensionImportAuthority, b: string, m = metadataByPath.get(p)) =>
			isExtensionPathAllowedForImport(this.settingsManager, p, a, bases(p, b, m));
		const rawCandidates: ReconcilableExtensionCandidate[] = [];
		const push = (path: string, authority: ExtensionImportAuthority, baseDir: string) =>
			rawCandidates.push({ path, authority, baseDir, metadata: metadataByPath.get(path) });
		for (const p of [...cliEnabledExtensions, ...workerGrantedExtensionPaths])
			if (allowCwd(p)) push(p, "explicit", this.cwd);
		if (!this.noExtensions) {
			const bundledDir = getBundledExtensionsDir();
			for (const p of bundledExtensions) {
				if (isDefaultOnBundledExtension(p, "bundled") && allow(p, "default-on", bundledDir))
					push(p, "default-on", bundledDir);
			}
			if (hasProfile && extFilter.allow.length > 0)
				for (const p of bundledExtensions) if (allowCwd(p)) push(p, "profile", this.cwd);
			if (hasProfile) {
				for (const p of enabledExtensions) {
					const m = metadataByPath.get(p);
					const b = resolve(
						m?.baseDir ?? (m?.scope === "project" ? join(this.cwd, CONFIG_DIR_NAME) : this.agentDir),
					);
					if (allow(p, "profile", b, m)) push(p, "profile", b);
				}
				for (const p of externalExtensions) if (allow(p, "profile", this.cwd)) push(p, "profile", this.cwd);
			}
		}
		const seen = new Set<string>();
		const candidates: ReconcilableExtensionCandidate[] = [];
		for (const candidate of rawCandidates) {
			if (!this.isInstructionPathAdmitted(candidate.path, candidate.metadata?.scope, projectRoots)) continue;
			const resolved = resolvePath(candidate.path, this.cwd);
			const canonical = canonicalizePath(resolved);
			if (seen.has(canonical)) continue;
			seen.add(canonical);
			const metadata = candidate.metadata ? { ...candidate.metadata, baseDir: candidate.baseDir } : undefined;
			if (metadata) metadataByPath.set(resolved, metadata);
			candidates.push({ ...candidate, path: resolved, metadata });
		}
		return { candidates, cliEnabledExtensions, workerGrantedExtensionPaths };
	}
	async getReconcilableExtensionCandidates(options?: AdmissionOpt): Promise<ReconcilableExtensionCandidate[]> {
		const roots = collectProjectInstructionRoots(this.cwd);
		const deny = this.composeDenial(options?.getExtensionAdmissionDenial);
		const pkg = await this.resolveConfiguredPackages(false, roots, options?.getExtensionAdmissionDenial);
		const plan = this.collectAdmittedExtensionPlan(pkg.resolvedPaths, pkg.cliExtensionPaths, new Map(), roots);
		return plan.candidates.filter(
			(c) =>
				!this.checkExtensionAdmission(c.path, this.cwd, c.metadata?.scope, { exact: true, allowSynthetic: true })
					.error && !deny(c.path, c.metadata?.scope),
		);
	}
	private checkExtensionAdmission(
		extensionPath: string,
		cwd: string,
		scope?: PathMetadata["scope"],
		options?: { exact?: boolean; allowSynthetic?: boolean },
	): { finalPath: string; error: string | null; toolOnly?: readonly string[] } {
		if (options?.allowSynthetic && syntheticSourceName(extensionPath) !== undefined) {
			return { finalPath: extensionPath, error: null };
		}
		const exactPath = resolvePath(extensionPath, cwd);
		const finalPath =
			options?.exact === true
				? exactPath
				: existsSync(exactPath)
					? exactPath
					: resolvePath(extensionPath, cwd, { normalizeUnicodeSpaces: true });
		const projectRoots =
			cwd === this.cwd
				? collectProjectInstructionRoots(this.cwd)
				: Array.from(
						new Set([...collectProjectInstructionRoots(this.cwd), ...collectProjectInstructionRoots(cwd)]),
					);
		if (
			!this.isInstructionPathAdmitted(exactPath, scope, projectRoots) ||
			!this.isInstructionPathAdmitted(finalPath, scope, projectRoots)
		) {
			return { finalPath, error: refusedProjectInstructionMessage(finalPath) };
		}
		if (isWorkerSession() && !isWorkerAdmittedExtensionPath(finalPath, this.workerGrantedExtensionPaths())) {
			return { finalPath, error: WORKER_EXTENSION_CEILING_MESSAGE };
		}
		const toolOnly = this.workerToolOnlyGrant(finalPath);
		if (toolOnly !== undefined && toolOnly.length === 0) {
			return { finalPath, error: WORKER_EMPTY_TOOL_GRANT_MESSAGE };
		}
		return { finalPath, error: null, ...(toolOnly ? { toolOnly } : {}) };
	}
	getExtensionAdmissionDenial(extensionPath: string, scope?: PathMetadata["scope"]): string | undefined {
		return (
			this.checkExtensionAdmission(extensionPath, this.cwd, scope, { exact: true, allowSynthetic: true }).error ??
			undefined
		);
	}
	isExtensionPathAdmitted(extensionPath: string, scope?: PathMetadata["scope"]): boolean {
		return this.getExtensionAdmissionDenial(extensionPath, scope) === undefined;
	}
	/** Load one extension with a fresh import on the shared runtime; returns null plus error on failure. */
	async loadSingleExtension(
		extensionPath: string,
		options?: { exact?: boolean; metadata?: PathMetadata },
	): Promise<{ extension: Extension | null; error: string | null; displaced?: Extension[] }> {
		const result = await this.loadAdmittedExtension(
			extensionPath,
			this.cwd,
			this.eventBus,
			this.extensionsResult.runtime,
			{ exact: options?.exact, scope: options?.metadata?.scope },
		);
		let displaced: Extension[] | undefined;
		if (result.extension && !result.error) {
			const loaded = result.extension;
			if (options?.metadata) {
				this.applyExtensionSourceInfo([loaded], new Map([[loaded.path, options.metadata]]));
			}
			// Drop any stale generation at the same path before registering the fresh one for _buildRuntime().
			const previousOrder = [...this.extensionsResult.extensions];
			const same = (e: Extension) => e.path === loaded.path || e.resolvedPath === loaded.resolvedPath;
			displaced = previousOrder.filter(same);
			const firstIndex = previousOrder.findIndex(same);
			const remaining = previousOrder.filter((e) => !same(e));
			if (firstIndex >= 0) remaining.splice(firstIndex, 0, loaded);
			else remaining.push(loaded);
			this.extensionsResult.extensions = remaining;
		}
		return displaced?.length ? { ...result, displaced } : result;
	}
	restoreDisplacedExtensions(
		candidate: Extension,
		displaced: readonly Extension[],
		prev?: readonly Extension[],
	): void {
		const cur = this.extensionsResult.extensions;
		const without = cur.filter((e) => e !== candidate && e.disposers !== candidate.disposers);
		if (prev) {
			const available = new Map([...without, ...displaced].map((e) => [e.disposers, e]));
			const seen = new Set<object>();
			this.extensionsResult.extensions = [...prev, ...without].flatMap((ext) => {
				const resolved = available.get(ext.disposers);
				if (!resolved || seen.has(resolved.disposers)) return [];
				seen.add(resolved.disposers);
				return [resolved];
			});
			return;
		}
		const idx = cur.findIndex((e) => e === candidate || e.disposers === candidate.disposers);
		const missing = displaced.filter((ext) => !without.some((e) => e.disposers === ext.disposers));
		if (idx >= 0) without.splice(idx, 0, ...missing);
		else without.push(...missing);
		this.extensionsResult.extensions = without;
	}
	async loadIsolatedExtension(path: string, cwd: string) {
		return this.loadAdmittedExtension(path, cwd, createEventBus(), createExtensionRuntime(), { scope: "temporary" });
	}
	/** One fresh load behind the project-instruction boundary and the worker ceiling (a granted file loads tool-only). */
	private async loadAdmittedExtension(
		extensionPath: string,
		cwd: string,
		eventBus: EventBus,
		runtime: ExtensionRuntime,
		options?: { exact?: boolean; scope?: PathMetadata["scope"] },
	): Promise<{ extension: Extension | null; error: string | null }> {
		const admission = this.checkExtensionAdmission(extensionPath, cwd, options?.scope, options);
		if (admission.error !== null) return { extension: null, error: admission.error };
		const denial = extensionDenial(this, admission.finalPath, options?.scope);
		if (denial !== undefined) return { extension: null, error: denial };
		return loadExtension(admission.finalPath, cwd, eventBus, runtime, {
			fresh: true,
			alreadyResolved: true,
			agentDir: this.agentDir,
			...(admission.toolOnly ? { toolOnly: admission.toolOnly } : {}),
		});
	}
	/** Read the live filter once per list. Built-in themes have no path and always remain available. */
	private filterByProfile<T>(resources: T[], kind: ResourceProfileKind, pathOf: (item: T) => string | undefined): T[] {
		const filter = this.settingsManager.getResourceProfileFilter(kind);
		if (filter.allow.length === 0 && filter.block.length === 0) return resources;
		return resources.filter((resource) => {
			const path = pathOf(resource);
			return path === undefined
				? kind === "themes"
				: resourceProfileAllowsPath(filter, path, this.profileBases(path, undefined, this.cwd));
		});
	}
	extendResources(paths: ResourceExtensionPaths): void {
		// Extension resources remain subject to the active profile and instruction boundary.
		const allowPath = (entry: { path: string; metadata: PathMetadata }, kind: ResourceProfileKind): boolean =>
			(kind === "themes" || this.isInstructionPathAdmitted(entry.path, entry.metadata.scope)) &&
			this.settingsManager.isResourceAllowedByProfile(kind, entry.path, this.cwd);
		const record = (
			list: Array<{ path: string; metadata: PathMetadata }> | undefined,
			kind: ResourceProfileKind,
			store: Map<string, SourceInfo>,
		) => {
			const kept = this.normalizeExtensionPaths(list ?? []).filter((e) => allowPath(e, kind));
			for (const e of kept) store.set(e.path, createSyntheticSourceInfo(e.path, e.metadata));
			return kept.map((e) => e.path);
		};
		const skillPaths = this.noSkills ? [] : record(paths.skillPaths, "skills", this.extensionSkillSourceInfos);
		const promptPaths = record(paths.promptPaths, "prompts", this.extensionPromptSourceInfos);
		const themePaths = record(paths.themePaths, "themes", this.extensionThemeSourceInfos);
		if (skillPaths.length) {
			this.lastSkillPaths = this.mergePaths(this.lastSkillPaths, skillPaths);
			this.updateSkillsFromPaths(this.lastSkillPaths);
		}
		if (promptPaths.length) {
			this.lastPromptPaths = this.mergePaths(this.lastPromptPaths, promptPaths);
			this.updatePromptsFromPaths(this.lastPromptPaths);
		}
		if (themePaths.length) {
			this.lastThemePaths = this.mergePaths(this.lastThemePaths, themePaths);
			this.updateThemesFromPaths(this.lastThemePaths);
		}
	}
	private createSnapshot(): ResourceLoaderSnapshot {
		return {
			extensionsResult: this.extensionsResult,
			skills: this.skills,
			skillDiagnostics: this.skillDiagnostics,
			prompts: this.prompts,
			promptDiagnostics: this.promptDiagnostics,
			themes: this.themes,
			themeDiagnostics: this.themeDiagnostics,
			agentsFiles: this.agentsFiles,
			agentsDiagnostics: this.agentsDiagnostics,
			lastAgentsFilePaths: this.lastAgentsFilePaths,
			discoverableSkillPaths: this.discoverableSkillPaths,
			discoverablePromptPaths: this.discoverablePromptPaths,
			systemPrompt: this.systemPrompt,
			appendSystemPrompt: this.appendSystemPrompt,
			lastSkillPaths: this.lastSkillPaths,
			extensionSkillSourceInfos: this.extensionSkillSourceInfos,
			extensionPromptSourceInfos: this.extensionPromptSourceInfos,
			extensionThemeSourceInfos: this.extensionThemeSourceInfos,
			lastPromptPaths: this.lastPromptPaths,
			lastThemePaths: this.lastThemePaths,
		};
	}
	private restoreSnapshot(snapshot: ResourceLoaderSnapshot): void {
		Object.assign(this, snapshot);
	}
	async commitReload(): Promise<void> {
		if (!this.pendingReloadSnapshot) return;
		await disposeExtensionEventSubscriptions(this.pendingReloadSnapshot.extensionsResult.extensions);
		this.pendingReloadSnapshot = undefined;
	}
	async rollbackReload(): Promise<void> {
		if (!this.pendingReloadSnapshot) return;
		await disposeExtensionEventSubscriptions(this.extensionsResult.extensions);
		this.restoreSnapshot(this.pendingReloadSnapshot);
		this.pendingReloadSnapshot = undefined;
	}
	async dispose(): Promise<void> {
		if (this.pendingReloadSnapshot) {
			await disposeExtensionEventSubscriptions(this.pendingReloadSnapshot.extensionsResult.extensions);
			this.pendingReloadSnapshot = undefined;
		}
		await disposeExtensionEventSubscriptions(this.extensionsResult.extensions);
		this.extensionsResult = { extensions: [], errors: [], runtime: createExtensionRuntime() };
	}
	async reload(options: ResourceReloadOptions = {}): Promise<void> {
		const snapshot = this.createSnapshot();
		this.pendingReloadSnapshot = undefined;
		this.projectInstructionRoots = collectProjectInstructionRoots(this.cwd);
		const reloadCanonicalPaths = new Map<string, string>();
		this.reloadCanonicalPaths = reloadCanonicalPaths;
		let loaded: readonly Extension[] = [];
		let candidate: LoadExtensionsResult | undefined;
		try {
			const {
				resolvedPaths,
				additionalExtensionPaths,
				resolvedAdditionalExtensionPaths,
				cliExtensionPaths,
				rawAgentsFiles,
			} = await this.resolveConfiguredPackages(
				options.skipSettingsReload,
				undefined,
				options.getExtensionAdmissionDenial,
			);
			const metadataByPath = new Map<string, PathMetadata>();
			this.extensionSkillSourceInfos = new Map();
			this.extensionPromptSourceInfos = new Map();
			this.extensionThemeSourceInfos = new Map();
			const getEnabledResources = (
				resources: Array<{ path: string; enabled: boolean; metadata: PathMetadata }>,
			): Array<{ path: string; enabled: boolean; metadata: PathMetadata }> => {
				for (const r of resources) if (!metadataByPath.has(r.path)) metadataByPath.set(r.path, r.metadata);
				return resources.filter((r) => r.enabled);
			};
			const getEnabledPaths = (
				resources: Array<{ path: string; enabled: boolean; metadata: PathMetadata }>,
			): string[] => getEnabledResources(resources).map((r) => r.path);
			const enabledSkillResources = getEnabledResources(resolvedPaths.skills).filter((resource) =>
				this.isInstructionPathAdmitted(resource.path, resource.metadata.scope),
			);
			const enabledPrompts = getEnabledResources(resolvedPaths.prompts)
				.filter((resource) => this.isInstructionPathAdmitted(resource.path, resource.metadata.scope))
				.map((resource) => resource.path);
			const enabledThemes = getEnabledPaths(resolvedPaths.themes);
			const mapSkillPath = (resource: { path: string; metadata: PathMetadata }): string => {
				if (resource.metadata.source !== "auto" && resource.metadata.origin !== "package") return resource.path;
				const path = resolveSkillEntryPath(resource.path);
				if (path !== resource.path && !metadataByPath.has(path)) metadataByPath.set(path, resource.metadata);
				return path;
			};
			for (const r of cliExtensionPaths.skills)
				if (!metadataByPath.has(r.path))
					metadataByPath.set(r.path, { source: "cli", scope: "temporary", origin: "top-level" });
			const cliEnabledSkills = this.filterInstructionPaths(getEnabledPaths(cliExtensionPaths.skills));
			const cliEnabledPrompts = this.filterInstructionPaths(getEnabledPaths(cliExtensionPaths.prompts));
			const cliEnabledThemes = getEnabledPaths(cliExtensionPaths.themes);
			const effectiveRoots = this.settingsManager.getEffectiveExternalResourceRoots();
			const { candidates, cliEnabledExtensions, workerGrantedExtensionPaths } = this.collectAdmittedExtensionPlan(
				resolvedPaths,
				cliExtensionPaths,
				metadataByPath,
			);
			// Workers load only passive bundled extensions (whole) and launch-granted files (tool-only); report refusals.
			const workerCeiling = isWorkerSession();
			const cliEnabledSet = new Set(cliEnabledExtensions.map((entry) => canonicalizePath(entry)));
			const admissionErrors: Array<{ path: string; error: string }> = [];
			const admittedExtensionPaths: ExtensionLoadSpec[] = [];
			const deny = this.composeDenial(options.getExtensionAdmissionDenial);
			for (const { path: entry, metadata } of candidates) {
				if (workerCeiling && !isWorkerAdmittedExtensionPath(entry, workerGrantedExtensionPaths)) continue;
				const toolOnly = workerCeiling ? this.workerToolOnlyGrant(entry) : undefined;
				if (toolOnly !== undefined && toolOnly.length === 0) {
					admissionErrors.push({ path: entry, error: WORKER_EMPTY_TOOL_GRANT_MESSAGE });
					continue;
				}
				const denial = deny(entry, metadata?.scope);
				if (denial !== undefined) {
					if (cliEnabledSet.has(canonicalizePath(entry))) admissionErrors.push({ path: entry, error: denial });
					continue;
				}
				const assertAdmitted = () => {
					const reason = deny(entry, metadata?.scope);
					if (reason !== undefined) throw new Error(reason);
				};
				admittedExtensionPaths.push({ path: entry, ...(toolOnly ? { toolOnly } : {}), assertAdmitted });
			}
			const extensionsResult = await loadExtensions(admittedExtensionPaths, this.cwd, this.eventBus, {
				agentDir: this.agentDir,
				alreadyResolved: true,
			});
			extensionsResult.errors.push(...admissionErrors);
			loaded = extensionsResult.extensions;
			if (workerCeiling) {
				for (const path of cliEnabledExtensions.filter(
					(entry) => !isWorkerAdmittedExtensionPath(entry, workerGrantedExtensionPaths),
				)) {
					extensionsResult.errors.push({ path, error: WORKER_EXTENSION_CEILING_MESSAGE });
				}
				const reported = new Set(
					[
						...extensionsResult.extensions.flatMap((ext) => [ext.path, ext.resolvedPath]),
						...extensionsResult.errors.map((entry) => entry.path),
					].map((entry) => canonicalizePath(entry)),
				);
				for (const grant of readWorkerExtensionToolGrants()) {
					if (reported.has(canonicalizePath(grant.extensionPath))) continue;
					extensionsResult.errors.push({
						path: grant.extensionPath,
						error: `Granted worker extension tool '${grant.tool}' is unavailable: its extension file was refused by the active resource profile or the project-instruction boundary, or does not exist.`,
					});
				}
			}
			const inlineExtensions = await this.loadExtensionFactories(extensionsResult.runtime);
			extensionsResult.extensions.push(...inlineExtensions.extensions);
			extensionsResult.errors.push(...inlineExtensions.errors);
			this.reportExtensionConflicts(extensionsResult);
			this.reportAdditionalPaths(
				"Extension",
				extensionsResult,
				additionalExtensionPaths,
				resolvedAdditionalExtensionPaths,
				true,
			);
			if (this.extensionsOverride) loaded = [...loaded];
			candidate = this.extensionsOverride ? this.extensionsOverride(extensionsResult) : extensionsResult;
			if (options.failOnExtensionErrors) assertNoExtensionReloadErrors(candidate.errors, "preflight");
			this.extensionsResult = candidate;
			this.applyExtensionSourceInfo(this.extensionsResult.extensions, metadataByPath);
			const additionalSkillPaths = this.filterInstructionPaths(this.additionalSkillPaths);
			const collectSkills = (primary: string[]) =>
				this.filterInstructionPaths(this.mergePaths(primary, additionalSkillPaths), metadataByPath);
			if (this.noSkills) {
				// Only explicit skill paths survive. A CLI extension package can also contain unrelated skills.
				this.lastSkillPaths = collectSkills([]);
				this.discoverableSkillPaths = this.lastSkillPaths;
			} else {
				const externalSkills: string[] = [];
				for (const root of effectiveRoots) {
					const skillsDir = join(root, "skills");
					for (const entry of readResourceDirectory(skillsDir, { followSymbolicLinks: true })) {
						if (!entry.isDirectory) continue;
						const targetPath = resolveSkillEntryPath(entry);
						externalSkills.push(targetPath);
						metadataByPath.set(targetPath, { source: "external", scope: "user", origin: "top-level" });
					}
				}
				// Profiles can expose withheld paths to their editor. The session-wide switch above takes precedence.
				const enabled = new Map(enabledSkillResources.map((resource) => [resource, mapSkillPath(resource)]));
				const configured = resolvedPaths.skills
					.filter((resource) => this.isInstructionPathAdmitted(resource.path, resource.metadata.scope))
					.map((resource) => enabled.get(resource) ?? mapSkillPath(resource));
				const primary = [...cliEnabledSkills, ...enabled.values()];
				const defaults = [...externalSkills, ...discoverBundledSkillPaths(getBundledSkillsDir())];
				this.lastSkillPaths = collectSkills([...primary, ...defaults]);
				this.discoverableSkillPaths = collectSkills([...primary, ...configured, ...defaults]);
			}
			this.updateSkillsFromPaths(this.lastSkillPaths, metadataByPath);
			this.reportAdditionalPaths("Skill", this.skillDiagnostics, additionalSkillPaths, this.additionalSkillPaths);
			const collectFiles = (dir: string, suffix: string) =>
				collectResourceFilesRecursively(dir, (entry) => entry.name.endsWith(suffix), {
					followSymbolicLinks: true,
					skipHidden: true,
					skipNodeModules: true,
				});
			const externalFiles = (kind: "prompts" | "themes") => {
				const paths: string[] = [];
				for (const root of effectiveRoots) {
					for (const path of collectFiles(join(root, kind), kind === "prompts" ? ".md" : ".json")) {
						paths.push(path);
						metadataByPath.set(path, { source: "external", scope: "user", origin: "top-level" });
					}
				}
				return paths;
			};
			const externalPrompts = externalFiles("prompts");
			const bundledPromptPaths = collectFiles(getBundledPromptsDir(), ".md");
			const additionalPromptTemplatePaths = this.filterInstructionPaths(this.additionalPromptTemplatePaths);
			const promptPaths = this.filterInstructionPaths(
				this.noPromptTemplates
					? this.mergePaths(cliEnabledPrompts, additionalPromptTemplatePaths)
					: this.mergePaths(
							[...cliEnabledPrompts, ...enabledPrompts, ...externalPrompts, ...bundledPromptPaths],
							additionalPromptTemplatePaths,
						),
				metadataByPath,
			);
			this.lastPromptPaths = promptPaths;
			const discoverableResolvedPromptPaths = resolvedPaths.prompts
				.filter((resource) => this.isInstructionPathAdmitted(resource.path, resource.metadata.scope))
				.map((resource) => resource.path);
			this.discoverablePromptPaths = this.filterInstructionPaths(
				this.mergePaths(
					[
						...cliEnabledPrompts,
						...enabledPrompts,
						...discoverableResolvedPromptPaths,
						...externalPrompts,
						...bundledPromptPaths,
					],
					additionalPromptTemplatePaths,
				),
				metadataByPath,
			);
			this.updatePromptsFromPaths(promptPaths, metadataByPath);
			this.reportAdditionalPaths(
				"Prompt template",
				this.promptDiagnostics,
				additionalPromptTemplatePaths,
				this.additionalPromptTemplatePaths,
			);
			const externalThemes = externalFiles("themes");
			const themePaths = this.noThemes
				? this.mergePaths(cliEnabledThemes, this.additionalThemePaths)
				: this.mergePaths([...cliEnabledThemes, ...enabledThemes, ...externalThemes], this.additionalThemePaths);
			this.lastThemePaths = themePaths;
			this.updateThemesFromPaths(themePaths, metadataByPath);
			this.reportAdditionalPaths("Theme", this.themeDiagnostics, this.additionalThemePaths);
			// Full pre-filter path set for profile editor (discovery is metadata, not loading).
			this.lastAgentsFilePaths = rawAgentsFiles.map((file) => file.path);
			const agentsFiles = {
				agentsFiles: this.filterByProfile(rawAgentsFiles, "agents", (file) => file.path).map((file) =>
					// Global files are sanitized and injected; project files stay path-only for on-demand reads.
					isGlobalAgentsFile(file.path, this.agentDir)
						? { path: file.path, content: sanitizeContextFileContent(file.path, file.rawContent) }
						: { path: file.path },
				),
			};
			// Surface strict-profile suppression loudly rather than silently dropping AGENTS.md/CLAUDE.md.
			const withheldAgentsCount = rawAgentsFiles.length - agentsFiles.agentsFiles.length;
			this.agentsDiagnostics =
				withheldAgentsCount > 0
					? [
							{
								type: "warning",
								message: `${withheldAgentsCount} context file(s) (AGENTS.md/CLAUDE.md) withheld by the active resource profile — grant the "agents" kind to restore them`,
							},
						]
					: [];
			const resolvedAgentsFiles = this.agentsFilesOverride ? this.agentsFilesOverride(agentsFiles) : agentsFiles;
			this.agentsFiles = resolvedAgentsFiles.agentsFiles.filter(
				(file) => file.content !== undefined || this.isInstructionPathAdmitted(file.path),
			);
			const [baseSystemPrompt] = this.resolvePromptSources(
				"SYSTEM.md",
				this.systemPromptSource === undefined ? undefined : [this.systemPromptSource],
			);
			this.systemPrompt = this.systemPromptOverride ? this.systemPromptOverride(baseSystemPrompt) : baseSystemPrompt;
			const baseAppend = this.resolvePromptSources("APPEND_SYSTEM.md", this.appendSystemPromptSource);
			this.appendSystemPrompt = this.appendSystemPromptOverride
				? this.appendSystemPromptOverride(baseAppend)
				: baseAppend;
			if (options.deferExtensionDispose) {
				this.pendingReloadSnapshot = snapshot;
			} else {
				await disposeExtensionEventSubscriptions(snapshot.extensionsResult.extensions);
			}
		} catch (error) {
			const discarded = new Set([...loaded, ...(candidate?.extensions ?? [])]);
			for (const extension of snapshot.extensionsResult.extensions) discarded.delete(extension);
			if (discarded.size) await disposeExtensionEventSubscriptions([...discarded]);
			this.restoreSnapshot(snapshot);
			throw error;
		} finally {
			if (this.reloadCanonicalPaths === reloadCanonicalPaths) this.reloadCanonicalPaths = undefined;
		}
	}
	private normalizeExtensionPaths(
		entries: Array<{ path: string; metadata: PathMetadata }>,
	): Array<{ path: string; metadata: PathMetadata }> {
		return entries.map((entry) => {
			const metadata = entry.metadata.baseDir
				? { ...entry.metadata, baseDir: this.resolveResourcePath(entry.metadata.baseDir) }
				: entry.metadata;
			return {
				path: this.resolveResourcePath(entry.path),
				metadata,
			};
		});
	}
	private updateSkillsFromPaths(
		skillPaths: string[],
		metadataByPath?: Map<string, PathMetadata>,
		onBlocked?: ReportBlockedSkillAlias,
	): void {
		const userSkillsDir = resourceDir("skills", this.agentDir);
		const skillsResult = loadSkills({
			cwd: this.cwd,
			agentDir: this.agentDir,
			skillPaths: this.filterInstructionPaths(skillPaths, metadataByPath),
			includeDefaults: false,
			frontmatterCache: this.skillFrontmatter,
			isPathAllowed: (path) => {
				const meta = metadataByPath?.get(path);
				if (
					!this.settingsManager.isResourceAllowedByProfile("skills", path, this.profileBases(path, meta, this.cwd))
				)
					return false;
				// A directory scan can encounter a link into the project beneath an admitted user root.
				if (this.isInstructionPathAdmitted(path, meta?.scope)) return true;
				if (basename(path) === "SKILL.md" && dirname(dirname(path)) === userSkillsDir && !isWorkerSession())
					onBlocked?.(basename(dirname(path)));
				return false;
			},
		});
		const resolvedSkills = this.skillsOverride ? this.skillsOverride(skillsResult) : skillsResult;
		this.skills = resolvedSkills.skills
			.filter((skill) => this.isInstructionPathAdmitted(skill.filePath, skill.sourceInfo?.scope))
			.map((skill) => ({
				...skill,
				sourceInfo:
					this.findSourceInfoForPath(skill.filePath, this.extensionSkillSourceInfos, metadataByPath) ??
					skill.sourceInfo ??
					this.getDefaultSourceInfoForPath(skill.filePath),
			}));
		this.skillDiagnostics = resolvedSkills.diagnostics;
	}
	private updatePromptsFromPaths(promptPaths: string[], metadataByPath?: Map<string, PathMetadata>): void {
		const admittedPromptPaths = promptPaths.filter((path) =>
			this.isInstructionPathAdmitted(path, metadataByPath?.get(path)?.scope),
		);
		let promptsResult: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] };
		if (this.noPromptTemplates && admittedPromptPaths.length === 0) {
			promptsResult = { prompts: [], diagnostics: [] };
		} else {
			const allPrompts = loadPromptTemplates({
				cwd: this.cwd,
				agentDir: this.agentDir,
				promptPaths: admittedPromptPaths,
				includeDefaults: false,
				// Profile UAC and instruction boundary: denied prompt templates are never read from disk.
				isPathAllowed: (path) => {
					const meta = metadataByPath?.get(path);
					return (
						this.settingsManager.isResourceAllowedByProfile(
							"prompts",
							path,
							this.profileBases(path, meta, this.cwd),
						) && this.isInstructionPathAdmitted(path, meta?.scope)
					);
				},
			});
			const winners = new Map<string, PromptTemplate>();
			const diagnostics: ResourceDiagnostic[] = [];
			for (const prompt of allPrompts) admitNamedResource("prompt", winners, prompt, diagnostics);
			promptsResult = { prompts: [...winners.values()], diagnostics };
		}
		const resolvedPrompts = this.promptsOverride ? this.promptsOverride(promptsResult) : promptsResult;
		this.prompts = resolvedPrompts.prompts.map((prompt) => ({
			...prompt,
			sourceInfo:
				this.findSourceInfoForPath(prompt.filePath, this.extensionPromptSourceInfos, metadataByPath) ??
				prompt.sourceInfo ??
				this.getDefaultSourceInfoForPath(prompt.filePath),
		}));
		this.promptDiagnostics = resolvedPrompts.diagnostics;
	}
	private updateThemesFromPaths(themePaths: string[], metadataByPath?: Map<string, PathMetadata>): void {
		const themesResult = this.loadThemes(themePaths);
		const resolvedThemes = this.themesOverride ? this.themesOverride(themesResult) : themesResult;
		this.themes = resolvedThemes.themes.map((theme) => {
			const sourcePath = theme.sourcePath;
			theme.sourceInfo = sourcePath
				? (this.findSourceInfoForPath(sourcePath, this.extensionThemeSourceInfos, metadataByPath) ??
					theme.sourceInfo ??
					this.getDefaultSourceInfoForPath(sourcePath))
				: theme.sourceInfo;
			return theme;
		});
		this.themeDiagnostics = resolvedThemes.diagnostics;
	}
	private applyExtensionSourceInfo(extensions: Extension[], metadataByPath: Map<string, PathMetadata>): void {
		for (const extension of extensions) {
			extension.sourceInfo =
				this.findSourceInfoForPath(extension.path, undefined, metadataByPath) ??
				this.getDefaultSourceInfoForPath(extension.path);
			for (const command of extension.commands.values()) command.sourceInfo = extension.sourceInfo;
			for (const tool of extension.tools.values()) tool.sourceInfo = extension.sourceInfo;
		}
	}
	private findSourceInfoForPath(
		resourcePath: string,
		extraSourceInfos?: Map<string, SourceInfo>,
		metadataByPath?: Map<string, PathMetadata>,
	): SourceInfo | undefined {
		if (!resourcePath) return undefined;
		if (resourcePath.startsWith("<")) return this.getDefaultSourceInfoForPath(resourcePath);
		const normalizedResourcePath = resolve(resourcePath);
		function enclosing<T>(sources?: Map<string, T>): T | undefined {
			if (!sources) return;
			for (const [sourcePath, value] of sources) {
				const root = resolve(sourcePath);
				if (normalizedResourcePath === root || normalizedResourcePath.startsWith(root + sep)) return value;
			}
		}
		const extra = enclosing(extraSourceInfos);
		if (extra) return { ...extra, path: resourcePath };
		const metadata =
			metadataByPath?.get(normalizedResourcePath) ?? metadataByPath?.get(resourcePath) ?? enclosing(metadataByPath);
		return metadata && createSyntheticSourceInfo(resourcePath, metadata);
	}
	private getDefaultSourceInfoForPath(filePath: string): SourceInfo {
		const source = syntheticSourceName(filePath);
		if (source) return { path: filePath, source, scope: "temporary", origin: "top-level" };
		const normalizedPath = resolve(filePath);
		for (const scope of ["user", "project"] as const) {
			for (const kind of ["skills", "prompts", "themes", "extensions"] as const) {
				const baseDir = scope === "user" ? resourceDir(kind, this.agentDir) : join(this.cwd, CONFIG_DIR_NAME, kind);
				if (pathContains(baseDir, normalizedPath))
					return { path: filePath, source: "local", scope, origin: "top-level", baseDir };
			}
		}
		return {
			path: filePath,
			source: "local",
			scope: "temporary",
			origin: "top-level",
			baseDir: statSync(normalizedPath).isDirectory() ? normalizedPath : resolve(normalizedPath, ".."),
		};
	}
	private mergePaths(primary: string[], additional: string[], preserveSpelling = false): string[] {
		const merged: string[] = [];
		const seen = new Set<string>();
		for (const p of [...primary, ...additional]) {
			const resolved = preserveSpelling ? resolvePath(p, this.cwd) : this.resolveResourcePath(p);
			const canonicalPath = canonicalizePath(resolved);
			if (seen.has(canonicalPath)) continue;
			seen.add(canonicalPath);
			merged.push(resolved);
		}
		return merged;
	}
	private resolveResourcePath(p: string): string {
		return resolvePath(p, this.cwd, { trim: true });
	}
	private loadThemes(paths: string[]): { themes: Theme[]; diagnostics: ResourceDiagnostic[] } {
		const themes: Theme[] = [];
		const diagnostics: ResourceDiagnostic[] = [];
		for (const p of paths) {
			const resolved = this.resolveResourcePath(p);
			if (!existsSync(resolved)) {
				diagnostics.push({ type: "warning", message: "theme path does not exist", path: resolved });
				continue;
			}
			try {
				const stats = statSync(resolved);
				if (stats.isDirectory()) this.loadThemesFromDir(resolved, themes, diagnostics);
				else if (stats.isFile() && resolved.endsWith(".json"))
					this.loadThemeFromFile(resolved, themes, diagnostics);
				else diagnostics.push({ type: "warning", message: "theme path is not a json file", path: resolved });
			} catch (error) {
				const message = error instanceof Error ? error.message : "failed to read theme path";
				diagnostics.push({ type: "warning", message, path: resolved });
			}
		}
		const winners = new Map<string, Theme>();
		for (const theme of themes) admitNamedResource("theme", winners, theme, diagnostics);
		return { themes: [...winners.values()], diagnostics };
	}
	private loadThemesFromDir(dir: string, themes: Theme[], diagnostics: ResourceDiagnostic[]): void {
		const entries = readResourceDirectory(dir, {
			followSymbolicLinks: true,
			onDirectoryReadError: (path, error) => {
				const message = error instanceof Error ? error.message : "failed to read theme directory";
				diagnostics.push({ type: "warning", message, path });
			},
		});
		for (const entry of entries)
			if (entry.isFile && entry.name.endsWith(".json")) this.loadThemeFromFile(entry.path, themes, diagnostics);
	}
	private loadThemeFromFile(filePath: string, themes: Theme[], diagnostics: ResourceDiagnostic[]): void {
		try {
			themes.push(loadThemeFromPath(filePath));
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to load theme";
			diagnostics.push({ type: "warning", message, path: filePath });
		}
	}
	private async loadExtensionFactories(runtime: ExtensionRuntime): Promise<{
		extensions: Extension[];
		errors: Array<{ path: string; error: string }>;
	}> {
		const extensions: Extension[] = [];
		const errors: Array<{ path: string; error: string }> = [];
		for (const [index, factory] of this.extensionFactories.entries()) {
			const extensionPath = `<inline:${index + 1}>`;
			try {
				extensions.push(
					await loadExtensionFromFactory(factory, this.cwd, this.eventBus, runtime, extensionPath, {
						agentDir: this.agentDir,
					}),
				);
			} catch (error) {
				errors.push({
					path: extensionPath,
					error: error instanceof Error ? error.message : "failed to load extension",
				});
			}
		}
		return { extensions, errors };
	}
	private resolvePromptSources(file: "SYSTEM.md" | "APPEND_SYSTEM.md", sources: string[] | undefined): string[] {
		const append = file === "APPEND_SYSTEM.md";
		const resolve = (input: string) =>
			resolvePromptInput(input, append ? "append system prompt" : "system prompt", (path) =>
				this.isInstructionPathAdmitted(path),
			);
		if (sources !== undefined) {
			const explicit = sources.map(resolve);
			const content = explicit.map((entry) => entry.content).filter((value) => value !== undefined);
			// An explicit empty list suppresses discovery. Only blocked paths allow a fallback.
			if (content.length || !explicit.some((entry) => entry.blockedProjectPath)) return content;
		}
		const project = join(this.cwd, CONFIG_DIR_NAME, file);
		const path =
			this.settingsManager.areProjectInstructionsEnabled() &&
			this.settingsManager.isProjectTrusted() &&
			existsSync(project)
				? project
				: configFile(this.agentDir, file);
		if (!existsSync(path)) return [];
		const { content } = resolve(path);
		return content === undefined || (append && !content) ? [] : [content];
	}
	private reportAdditionalPaths(
		label: string,
		target: ResourceDiagnostic[] | LoadExtensionsResult,
		paths: string[],
		instructions?: string[],
		exact = false,
	): void {
		const report = (path: string, refusal?: string) => {
			const missing = `${label} path does not exist`;
			if (!Array.isArray(target)) {
				target.errors.push({ path, error: refusal ?? `${missing}: ${path}` });
			} else if (refusal || !target.some((d) => d.path === path)) {
				target.push({ type: "error", message: refusal ?? missing, path });
			}
		};
		if (instructions) {
			for (const path of this.refusedInstructionPaths(instructions, exact))
				report(path, refusedProjectInstructionMessage(path));
		}
		for (const entry of paths) {
			if (instructions && !isLocalPath(entry)) continue;
			const path = exact ? resolvePath(entry, this.cwd) : this.resolveExactOrTrimmedPath(entry);
			if (!existsSync(path)) report(path);
		}
	}
	private reportExtensionConflicts({ extensions, errors }: LoadExtensionsResult): void {
		const owners = new Map<string, string>();
		for (const ext of extensions) {
			const check = (label: string) => {
				const owner = owners.get(label);
				if (owner && owner !== ext.path) errors.push({ path: ext.path, error: `${label} conflicts with ${owner}` });
				else owners.set(label, ext.path);
			};
			for (const name of ext.tools.keys()) check(`Tool "${name}"`);
			for (const name of ext.flags.keys()) check(`Flag "--${name}"`);
		}
	}
}
