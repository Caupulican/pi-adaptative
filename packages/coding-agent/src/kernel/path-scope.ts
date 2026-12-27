/** Shared path scope module relocated into its owning architectural layer. */

import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { PathScope, PathScopeDecision } from "./autonomy-contracts.ts";
import { readBoundedRegularTextSync } from "./storage/bounded-file.ts";
import { safeRealpathSync } from "./storage/realpath.ts";
import { type ExecutionPathFlavor, executionPathApi, pathContains } from "./utils/paths.ts";

export { safeRealpathSync } from "./storage/realpath.ts";

/**
 * The path the kernel reaches when a process in `base` opens `word`: components are walked one at a time from the
 * physical `base`, so a `..` that follows a symbolic link leaves the link's target, not the link's lexical parent
 * (`node_modules/linked/../../x`). Missing components are appended as written. Throws on a symbolic link cycle.
 */
export function physicalPathSync(base: string, word: string): string {
	const absolute = path.isAbsolute(word);
	const root = absolute ? path.parse(path.resolve(word)).root : "";
	let current = safeRealpathSync(absolute ? root : base);
	const rest = absolute ? word.slice(path.parse(word).root.length) : word;
	for (const component of rest.split(path.sep === "\\" ? /[\\/]+/u : /\/+/u)) {
		if (component === "" || component === ".") continue;
		current = component === ".." ? path.dirname(current) : safeRealpathSync(path.join(current, component));
	}
	return current;
}

export function usesWindowsPath(value: string): boolean {
	return /^[a-zA-Z]:([\\/]|$)/.test(value) || value.startsWith("\\\\") || value.startsWith("//");
}

function lexicalPathApi(...paths: readonly string[]): typeof path.posix | typeof path.win32 {
	return paths.some(usesWindowsPath) ? path.win32 : path.posix;
}

function canonicalPathScopeIdentityWithApi(value: string, pathApi: typeof path.posix | typeof path.win32): string {
	const resolved = pathApi.resolve(value);
	return pathApi === path.win32 ? resolved.toLowerCase() : resolved;
}

/**
 * Stable lexical scope identity for durable planners. Windows drive and UNC paths are normalized
 * case-insensitively even when a WSL process is only comparing them and cannot realpath them.
 */
export function canonicalPathScopeIdentity(value: string): string {
	return canonicalPathScopeIdentityWithApi(value, lexicalPathApi(value));
}

/** The identity of what a path reaches: its real path (symlinks followed), compared as {@link canonicalPathScopeIdentity}. */
export function realPathIdentity(value: string): string {
	return canonicalPathScopeIdentity(safeRealpathSync(value));
}

/**
 * Boundary-safe lexical containment for already-resolved paths and portable scope planning.
 * Windows drive and UNC paths compare case-insensitively; native POSIX paths remain case-sensitive.
 * This deliberately does not resolve symlinks — callers that authorize filesystem access must first
 * use {@link safeRealpathSync}.
 */
export function isPathWithinScope(targetPath: string, scopeRoot: string): boolean {
	const pathApi = lexicalPathApi(targetPath, scopeRoot);
	const target = canonicalPathScopeIdentityWithApi(targetPath, pathApi);
	const root = canonicalPathScopeIdentityWithApi(scopeRoot, pathApi);
	return pathContains(root, target, pathApi);
}

/** Explicit dialect and case-policy containment check for backend execution. */
export function isPathWithinScopeWithDialect(
	targetPath: string,
	scopeRoot: string,
	flavor: ExecutionPathFlavor,
	caseSensitive: boolean,
): boolean {
	const pathApi = executionPathApi(flavor);
	const target = caseSensitive ? pathApi.resolve(targetPath) : pathApi.resolve(targetPath).toLowerCase();
	const root = caseSensitive ? pathApi.resolve(scopeRoot) : pathApi.resolve(scopeRoot).toLowerCase();
	if (!pathContains(root, target, pathApi)) return false;
	if (caseSensitive && flavor === "win32") {
		const rootParsed = pathApi.parse(root);
		const targetParsed = pathApi.parse(target);
		if (rootParsed.root.toLowerCase() !== targetParsed.root.toLowerCase()) return false;
		const rootTail = root.slice(rootParsed.root.length);
		const targetTail = target.slice(targetParsed.root.length);
		const rootSegments = rootTail ? rootTail.split(pathApi.sep) : [];
		const targetSegments = targetTail ? targetTail.split(pathApi.sep) : [];
		if (rootSegments.length > targetSegments.length) return false;
		for (let i = 0; i < rootSegments.length; i++) {
			if (rootSegments[i] !== targetSegments[i]) return false;
		}
	}
	return true;
}

/** True when either scope contains the other, including an exact match. */
export function pathScopesOverlap(firstScope: string, secondScope: string): boolean {
	return isPathWithinScope(firstScope, secondScope) || isPathWithinScope(secondScope, firstScope);
}

export function checkPathScope(scope: PathScope, targetPath: string): PathScopeDecision {
	if (!targetPath) {
		return {
			kind: "missing",
			path: targetPath,
			reasonCode: "empty_path",
		};
	}
	let resolvedRoot: string;
	try {
		resolvedRoot = safeRealpathSync(scope.root);
	} catch {
		return {
			kind: "outside",
			path: targetPath,
			reasonCode: "unresolvable_root",
		};
	}
	let resolvedTarget: string;
	try {
		resolvedTarget = safeRealpathSync(targetPath);
	} catch {
		// If we can't resolve the path at all (e.g. permission error), fail safely
		return {
			kind: "outside",
			path: targetPath,
			reasonCode: "unresolvable_target",
		};
	}

	// First, it must be inside the main root
	if (!isPathWithinScope(resolvedTarget, resolvedRoot)) {
		return {
			kind: "outside",
			path: targetPath,
			resolvedPath: resolvedTarget,
			reasonCode: "outside_root",
		};
	}

	// Check deniedPaths (overrides allowedPaths)
	if (scope.deniedPaths && scope.deniedPaths.length > 0) {
		for (const denied of scope.deniedPaths) {
			try {
				const resolvedDenied = safeRealpathSync(denied);
				if (isPathWithinScope(resolvedTarget, resolvedDenied)) {
					return {
						kind: "denied",
						path: targetPath,
						resolvedPath: resolvedTarget,
						matchedRule: denied,
						reasonCode: "matches_denied_path",
					};
				}
			} catch {}
		}
	}

	// Check allowedPaths
	if (scope.allowedPaths && scope.allowedPaths.length > 0) {
		let isAllowed = false;
		let matchedAllowed: string | undefined;

		for (const allowed of scope.allowedPaths) {
			try {
				const resolvedAllowed = safeRealpathSync(allowed);
				if (isPathWithinScope(resolvedTarget, resolvedAllowed)) {
					isAllowed = true;
					matchedAllowed = allowed;
					break;
				}
			} catch {}
		}

		if (!isAllowed) {
			return {
				kind: "outside",
				path: targetPath,
				resolvedPath: resolvedTarget,
				reasonCode: "outside_allowed_paths",
			};
		}

		return {
			kind: "inside",
			path: targetPath,
			resolvedPath: resolvedTarget,
			matchedRule: matchedAllowed,
			reasonCode: "inside_allowed_paths",
		};
	}

	return {
		kind: "inside",
		path: targetPath,
		resolvedPath: resolvedTarget,
		matchedRule: scope.root,
		reasonCode: "inside_root",
	};
}

/**
 * Anchor a relative path to `baseDir` without collapsing `..` before symlink resolution.
 * Preserves the exact sequence of components so `realpathSync.native` walks symlinks honestly.
 */
export function anchorPathWithoutCollapsingDotDot(
	baseDir: string,
	rawPath: string,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (!rawPath || /[\0\r\n]/.test(rawPath)) return undefined;
	if (platform === "win32") {
		if (/^[a-zA-Z]:(?![\\/])/.test(rawPath)) return undefined;
		if (/^[a-zA-Z]:[\\/]/.test(rawPath) || rawPath.startsWith("\\\\") || rawPath.startsWith("//")) return rawPath;
		if (rawPath.startsWith("\\") || rawPath.startsWith("/")) {
			const drive = /^([a-zA-Z]:)/.exec(baseDir)?.[1];
			return drive ? `${drive}${rawPath}` : undefined;
		}
		if (!baseDir || /[\0\r\n]/.test(baseDir)) return undefined;
		const trimmedBase = baseDir.endsWith("\\") || baseDir.endsWith("/") ? baseDir : `${baseDir}\\`;
		return `${trimmedBase}${rawPath}`;
	}
	if (rawPath.startsWith("/")) return rawPath;
	if (!baseDir || /[\0\r\n]/.test(baseDir)) return undefined;
	const trimmedBase = baseDir.endsWith("/") ? baseDir : `${baseDir}/`;
	return `${trimmedBase}${rawPath}`;
}

export function resolveAnchoredRealpathSync(baseDir: string, rawPath: string): string | undefined {
	const anchored = anchorPathWithoutCollapsingDotDot(baseDir, rawPath);
	if (!anchored) return undefined;
	try {
		return fs.realpathSync.native(anchored);
	} catch {
		return undefined;
	}
}

function probeEntryLstat(target: string): { present: false } | { present: true; stat?: fs.Stats } {
	try {
		const stat = fs.lstatSync(target, { throwIfNoEntry: false });
		return stat === undefined ? { present: false } : { present: true, stat };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		return code === "ENOENT" || code === "ENOTDIR" ? { present: false } : { present: true };
	}
}

function isRealDirectorySync(dir: string): boolean {
	try {
		return fs.statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

function resolveGitPointerDirSync(baseDir: string, rawPointer: string, preserveBase: boolean): string | undefined {
	const physical = resolveAnchoredRealpathSync(baseDir, rawPointer);
	if (!physical || !isRealDirectorySync(physical)) return undefined;
	if (!preserveBase) return physical;
	const lexical = path.resolve(baseDir, rawPointer);
	try {
		if (fs.realpathSync.native(lexical) === physical) return lexical;
	} catch {}
	return physical;
}

function readGitMarkerDirSync(root: string, marker: string, preserveBase: boolean): string | undefined {
	try {
		const stat = fs.statSync(marker);
		if (stat.isDirectory()) return preserveBase ? marker : fs.realpathSync.native(marker);
		if (stat.isFile()) {
			const content = readBoundedRegularTextSync(marker, 8192)?.replace(/(?:\r?\n)+$/u, "");
			if (!content || /[\r\n\0]/.test(content)) return undefined;
			const pointer = /^gitdir:\s*(.+?)\s*$/iu.exec(content)?.[1];
			return pointer ? resolveGitPointerDirSync(root, pointer, preserveBase) : undefined;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

type CommonDirEntry =
	| { readonly status: "absent" }
	| { readonly status: "invalid" }
	| { readonly status: "valid"; readonly commonDir: string; readonly pointerFile: string };

function readCommonDirEntrySync(gitDir: string, preserveBase: boolean): CommonDirEntry {
	const pointerFile = path.join(gitDir, "commondir");
	const entry = probeEntryLstat(pointerFile);
	if (!entry.present) return { status: "absent" };
	if (!entry.stat) return { status: "invalid" };
	const rawCommon = readBoundedRegularTextSync(pointerFile, 8192)?.replace(/(?:\r?\n)+$/u, "");
	if (!rawCommon || /[\r\n\0]/.test(rawCommon)) return { status: "invalid" };
	const trimmed = rawCommon.trim();
	if (!trimmed) return { status: "invalid" };
	const commonDir = resolveGitPointerDirSync(gitDir, trimmed, preserveBase);
	return commonDir ? { status: "valid", commonDir, pointerFile } : { status: "invalid" };
}

export function resolvePhysicalGitDirAtRootSync(
	dir: string,
	allowBare = false,
): { readonly gitDir: string; readonly commonDir: string; readonly commonDirPointerFile?: string } | undefined {
	let physicalRoot: string;
	try {
		physicalRoot = fs.realpathSync.native(dir);
	} catch {
		return undefined;
	}
	if (!isRealDirectorySync(physicalRoot)) return undefined;
	const marker = path.join(physicalRoot, ".git");
	const entry = probeEntryLstat(marker);
	let gitDir: string | undefined;
	if (entry.present) {
		if (!entry.stat) return undefined;
		gitDir = readGitMarkerDirSync(physicalRoot, marker, false);
	} else if (allowBare) {
		gitDir = physicalRoot;
	} else {
		return undefined;
	}
	if (!gitDir || !isRealDirectorySync(gitDir)) return undefined;
	const common = readCommonDirEntrySync(gitDir, false);
	if (common.status === "invalid") return undefined;
	const commonDir = common.status === "valid" ? common.commonDir : gitDir;
	return {
		gitDir,
		commonDir,
		...(common.status === "valid" ? { commonDirPointerFile: common.pointerFile } : {}),
	};
}

export type PhysicalGitMetadataResult =
	| { readonly status: "absent" }
	| { readonly status: "invalid"; readonly root: string }
	| {
			readonly status: "valid";
			readonly root: string;
			readonly gitDir: string;
			readonly commonDir: string;
			readonly commonDirPointerFile?: string;
	  };

export function resolvePhysicalGitMetadataSync(cwd: string): PhysicalGitMetadataResult {
	let root: string;
	try {
		root = fs.realpathSync.native(path.resolve(cwd));
	} catch {
		return { status: "invalid", root: path.resolve(cwd) };
	}
	while (true) {
		const marker = path.join(root, ".git");
		const entry = probeEntryLstat(marker);
		if (entry.present) {
			const resolved = entry.stat ? resolvePhysicalGitDirAtRootSync(root, false) : undefined;
			if (!resolved) return { status: "invalid", root };
			return {
				status: "valid",
				root,
				gitDir: resolved.gitDir,
				commonDir: resolved.commonDir,
				...(resolved.commonDirPointerFile ? { commonDirPointerFile: resolved.commonDirPointerFile } : {}),
			};
		}
		const parent = path.dirname(root);
		if (parent === root) return { status: "absent" };
		root = parent;
	}
}

/** Scope checks stop at the nearest marker. Remote policy historically skips unreadable markers. */
export function findRepositoryGitDirectory(cwd: string, policy: "boundary" | "readable") {
	let root = path.resolve(cwd);
	while (true) {
		const marker = path.join(root, ".git");
		const entry = probeEntryLstat(marker);
		if (entry.present) {
			const gitDir = entry.stat ? readGitMarkerDirSync(root, marker, true) : undefined;
			if (gitDir) return { root, gitDir };
			if (policy === "boundary") return { root, gitDir: undefined };
		}
		const parent = path.dirname(root);
		if (parent === root) return undefined;
		root = parent;
	}
}

/** Read a gitdir's `commondir` pointer relative to `gitDir`; returns undefined when absent or invalid. */
export function readCommonGitDir(gitDir: string): string | undefined {
	const common = readCommonDirEntrySync(gitDir, true);
	return common.status === "valid" ? common.commonDir : undefined;
}

export function findRepositoryGitPaths(
	cwd: string,
): { root: string; gitDirs: string[]; commonDir?: string } | undefined {
	const found = findRepositoryGitDirectory(cwd, "boundary");
	if (!found) return undefined;
	const { root, gitDir } = found;
	if (!gitDir) return { root, gitDirs: [] };
	const common = readCommonDirEntrySync(gitDir, true);
	if (common.status === "invalid") return { root, gitDirs: [] };
	const commonDir = common.status === "valid" ? common.commonDir : gitDir;
	return { root, gitDirs: commonDir === gitDir ? [gitDir] : [gitDir, commonDir], commonDir };
}

export function resolveReviewPath(relBase: string, rawPath: string): string {
	if (rawPath === "~") return homedir();
	if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) return path.resolve(homedir(), rawPath.slice(2));
	return path.resolve(relBase, rawPath);
}

/** Review evidence can match either path spelling. Never use this for access authorization. */
export function matchesReviewScope(
	targetPath: string,
	scope: string,
	safeRealpath: (value: string) => string,
): boolean {
	return isPathWithinScope(targetPath, scope) || isPathWithinScope(safeRealpath(targetPath), safeRealpath(scope));
}
