import { basename, dirname, extname, join, resolve } from "node:path";
import type { PathMetadata } from "../kernel/source-info.ts";
import { pathContains } from "../kernel/utils/paths.ts";
import { canonicalizeParentPath, canonicalizePath } from "../utils/paths.ts";
import type { ResourceProfileKind, ResourceProfileLookupOptions } from "./settings/settings-schema.ts";
import { CONFIG_DIR_NAME, getBundledExtensionsDir } from "./storage/runtime-config.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface ExtensionImportAuthoritySettingsSource {
	getActiveResourceProfileNames(): string[];
	hasExplicitActiveResourceProfileSelection?(): boolean;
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
}

/** Resolve all applicable profile match base directories for a resource path (including project root and `.pi`). */
export function resolveResourceProfileBaseDirs(
	resourcePath: string,
	context: {
		readonly scope?: string;
		readonly baseDir?: string;
		readonly cwd?: string;
		readonly agentDir?: string;
	} = {},
): string[] {
	const bases = new Set<string>();
	const add = (dir: string | undefined) => {
		if (dir) bases.add(resolve(dir));
	};
	add(context.baseDir);
	const projectDir = context.cwd ? resolve(context.cwd) : undefined;
	const resolvedPath = resourcePath.startsWith("<") ? undefined : resolve(resourcePath);
	const canonicalPath = resolvedPath ? canonicalizePath(resolvedPath) : undefined;
	const inProject =
		projectDir !== undefined &&
		(context.scope === "project" ||
			(resolvedPath !== undefined &&
				(pathContains(projectDir, resolvedPath) ||
					(canonicalPath !== undefined && pathContains(projectDir, canonicalPath)))));
	if (inProject) {
		add(join(projectDir, CONFIG_DIR_NAME));
		add(projectDir);
	}
	const agentDir = context.agentDir ? resolve(context.agentDir) : undefined;
	if (
		agentDir !== undefined &&
		(context.scope === "user" ||
			(resolvedPath !== undefined &&
				(pathContains(agentDir, resolvedPath) ||
					(canonicalPath !== undefined && pathContains(agentDir, canonicalPath)))))
	) {
		add(agentDir);
	}
	if (bases.size === 0) add(context.cwd ?? context.agentDir);
	return [...bases];
}

export type ExtensionImportAuthority = "explicit" | "profile" | "default-on";

const DEFAULT_ON_BUNDLED_EXTENSION_NAMES = new Set(["tps"]);

/**
 * The only extensions a worker-role process may import: bundled and passive (no tools, commands, providers,
 * sockets or state of their own). A worker's ceiling is enforced here, at the import boundary, by role, so a
 * new authority-bearing extension is refused for workers by default instead of needing its own guard.
 */
const WORKER_SAFE_BUNDLED_EXTENSION_NAMES = new Set(["tps"]);

function extensionName(extensionPath: string): string {
	const file = basename(extensionPath);
	if (/^index\.[cm]?[jt]sx?$/.test(file)) return basename(dirname(extensionPath));
	return basename(file, extname(file));
}

/** Passive bundled extensions that carry no tools/providers and are safe as UI defaults. */
export function isDefaultOnBundledExtension(extensionPath: string, source: string): boolean {
	return source === "bundled" && DEFAULT_ON_BUNDLED_EXTENSION_NAMES.has(extensionName(extensionPath));
}

/** True for a bundled, passive extension a worker-role process may import; every other path is refused for workers. */
export function isWorkerSafeExtensionPath(extensionPath: string): boolean {
	return (
		pathContains(getBundledExtensionsDir(), extensionPath) &&
		WORKER_SAFE_BUNDLED_EXTENSION_NAMES.has(extensionName(extensionPath))
	);
}

/**
 * A worker-role process imports a passive bundled extension, or exactly the extension files its launch
 * profile explicitly granted a tool from (`worker-extension-grants.ts`). The grant names a file, never a
 * directory or a pattern, and a granted file loads tool-only (`extensions/tool-only-api.ts`).
 */
export function isWorkerAdmittedExtensionPath(
	extensionPath: string,
	grantedExtensionPaths: readonly string[],
): boolean {
	if (isWorkerSafeExtensionPath(extensionPath)) return true;
	if (grantedExtensionPaths.length === 0) return false;
	const canonical = canonicalizePath(extensionPath);
	return grantedExtensionPaths.some((granted) => canonicalizePath(granted) === canonical);
}

export function hasProfileExtensionImportAuthority(settingsManager: ExtensionImportAuthoritySettingsSource): boolean {
	return settingsManager.getActiveResourceProfileNames().length > 0;
}

function uniquePathCandidates(resourcePath: string): string[] {
	if (resourcePath.startsWith("<")) return [resourcePath];
	const resolvedPath = resolve(resourcePath);
	return [
		...new Set([resourcePath, resolvedPath, canonicalizeParentPath(resolvedPath), canonicalizePath(resolvedPath)]),
	];
}

function mergeResourceBaseDirs(
	candidatePath: string,
	baseDir: string | readonly string[],
	baseContext?: { readonly scope?: string; readonly cwd?: string; readonly agentDir?: string },
): string | readonly string[] {
	const merged = new Set<string>(
		typeof baseDir === "string" ? (baseDir ? [resolve(baseDir)] : []) : baseDir.map((entry) => resolve(entry)),
	);
	for (const base of resolveResourceProfileBaseDirs(candidatePath, {
		baseDir: typeof baseDir === "string" ? baseDir || undefined : undefined,
		scope: baseContext?.scope,
		cwd: baseContext?.cwd,
		agentDir: baseContext?.agentDir,
	})) {
		merged.add(base);
	}
	return merged.size > 0 ? [...merged] : baseDir;
}

export function isResourceExplicitlyDisabledWithCanonical(
	settings: ExtensionImportAuthoritySettingsSource,
	kind: ResourceProfileKind,
	resourcePath: string,
	baseDir: string | readonly string[] = "",
	baseContext?: { readonly scope?: string; readonly cwd?: string; readonly agentDir?: string },
	options?: ResourceProfileLookupOptions,
): boolean {
	for (const candidate of uniquePathCandidates(resourcePath)) {
		if (
			settings.isResourceExplicitlyDisabled(
				kind,
				candidate,
				mergeResourceBaseDirs(candidate, baseDir, baseContext),
				options,
			)
		) {
			return true;
		}
	}
	return false;
}

/** Single import-boundary policy shared by startup discovery, reconciliation, and live loading. */
export function isExtensionPathAllowedForImport(
	settingsManager: ExtensionImportAuthoritySettingsSource,
	extensionPath: string,
	authority: ExtensionImportAuthority,
	baseDir: string | readonly string[] = "",
	options?: ResourceProfileLookupOptions,
	baseContext?: { readonly scope?: string; readonly cwd?: string; readonly agentDir?: string },
): boolean {
	if (
		isResourceExplicitlyDisabledWithCanonical(
			settingsManager,
			"extensions",
			extensionPath,
			baseDir,
			baseContext,
			options,
		)
	) {
		return false;
	}
	if (authority === "default-on") return true;
	if (authority === "profile" && !hasProfileExtensionImportAuthority(settingsManager)) return false;
	return settingsManager.isResourceAllowedByProfile(
		"extensions",
		extensionPath,
		mergeResourceBaseDirs(extensionPath, baseDir, baseContext),
		options,
	);
}

export function getExtensionImportPolicyDenial(
	settings: ExtensionImportAuthoritySettingsSource,
	extensionPath: string,
	authority: ExtensionImportAuthority,
	baseDir: string | readonly string[] = "",
	baseContext?: { readonly scope?: string; readonly cwd?: string; readonly agentDir?: string },
): string | undefined {
	return isExtensionPathAllowedForImport(settings, extensionPath, authority, baseDir, undefined, baseContext)
		? undefined
		: `Cannot load extension outside the active resource profile: ${extensionPath}`;
}

export function isResourcePathAllowedWithCanonical(
	settings: ExtensionImportAuthoritySettingsSource,
	kind: ResourceProfileKind,
	resourcePath: string,
	baseDir: string | readonly string[] = "",
	baseContext?: { readonly scope?: string; readonly cwd?: string; readonly agentDir?: string },
	options?: ResourceProfileLookupOptions,
): boolean {
	if (isResourceExplicitlyDisabledWithCanonical(settings, kind, resourcePath, baseDir, baseContext, options)) {
		return false;
	}
	return settings.isResourceAllowedByProfile(
		kind,
		resourcePath,
		mergeResourceBaseDirs(resourcePath, baseDir, baseContext),
		options,
	);
}

export function denialForPathAndCanonical(
	extensionPath: string,
	check: (candidatePath: string) => string | undefined,
): string | undefined {
	for (const candidatePath of uniquePathCandidates(extensionPath)) {
		const denial = check(candidatePath);
		if (denial !== undefined) return denial;
	}
	return undefined;
}

/** Pure extension admission denial helper shared across loaders with or without `getExtensionAdmissionDenial`. */
export function extensionDenial(
	loader: {
		getExtensionAdmissionDenial?(path: string, scope?: PathMetadata["scope"]): string | undefined;
		isExtensionPathAdmitted?(path: string, scope?: PathMetadata["scope"]): boolean;
	},
	extensionPath: string,
	scope?: PathMetadata["scope"],
): string | undefined {
	return denialForPathAndCanonical(extensionPath, (candidatePath) => {
		const denial = loader.getExtensionAdmissionDenial?.(candidatePath, scope);
		if (denial !== undefined) return denial;
		if (loader.isExtensionPathAdmitted && !loader.isExtensionPathAdmitted(candidatePath, scope)) {
			return `Extension path is not admitted: ${candidatePath}`;
		}
		return undefined;
	});
}

export function assertExtensionAdmitted(
	loader: {
		getExtensionAdmissionDenial?(path: string, scope?: PathMetadata["scope"]): string | undefined;
		isExtensionPathAdmitted?(path: string, scope?: PathMetadata["scope"]): boolean;
	},
	extensionPath: string,
	scope?: PathMetadata["scope"],
): void {
	const denial = extensionDenial(loader, extensionPath, scope);
	if (denial !== undefined) throw new Error(denial);
}

export function isExtensionAllowedAtRuntime(
	settings: ExtensionImportAuthoritySettingsSource,
	extension: {
		readonly path: string;
		readonly resolvedPath: string;
		readonly sourceInfo: { readonly source: string; readonly baseDir?: string; readonly scope?: string };
	},
	explicitLivePaths?: ReadonlySet<string>,
	cwd?: string,
	agentDir?: string,
): boolean {
	const { path, resolvedPath, sourceInfo } = extension;
	const profileActive = hasProfileExtensionImportAuthority(settings);
	if (!profileActive && settings.hasExplicitActiveResourceProfileSelection?.()) return false;
	if (!profileActive && sourceInfo.source === "inline") return true;
	const authority: ExtensionImportAuthority = isDefaultOnBundledExtension(path, sourceInfo.source)
		? "default-on"
		: !profileActive &&
				(sourceInfo.source === "cli" || explicitLivePaths?.has(path) || explicitLivePaths?.has(resolvedPath))
			? "explicit"
			: "profile";
	const baseDirs = resolveResourceProfileBaseDirs(path, {
		scope: sourceInfo.scope,
		baseDir: sourceInfo.baseDir,
		cwd,
		agentDir,
	});
	return isExtensionPathAllowedForImport(settings, path, authority, baseDirs, undefined, {
		scope: sourceInfo.scope,
		cwd,
		agentDir,
	});
}
