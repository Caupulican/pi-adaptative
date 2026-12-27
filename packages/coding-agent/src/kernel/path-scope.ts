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

/** Scope checks stop at the nearest marker. Remote policy historically skips unreadable markers. */
export function findRepositoryGitDirectory(cwd: string, policy: "boundary" | "readable") {
	let root = path.resolve(cwd);
	while (true) {
		const marker = path.join(root, ".git");
		if (fs.existsSync(marker)) {
			try {
				const stat = fs.statSync(marker);
				if (stat.isDirectory()) return { root, gitDir: marker };
				if (stat.isFile()) {
					const content = readBoundedRegularTextSync(marker, 8192);
					const pointer = content?.match(/^gitdir:\s*(.+?)\s*$/im)?.[1]?.trim();
					if (pointer) return { root, gitDir: path.resolve(root, pointer) };
				}
			} catch {
				// The caller's discovery policy decides whether to continue above this marker.
			}
			if (policy === "boundary") return { root, gitDir: undefined };
		}
		const parent = path.dirname(root);
		if (parent === root) return undefined;
		root = parent;
	}
}

/** Only linked worktrees have a separate common directory. Resolve its pointer relative to the worktree admin dir. */
export function readCommonGitDir(gitDir: string): string | undefined {
	const file = path.join(gitDir, "commondir");
	if (!fs.existsSync(file)) return undefined;
	const pointer = readBoundedRegularTextSync(file, 8192)?.trim();
	return pointer ? path.resolve(gitDir, pointer) : undefined;
}

export function findRepositoryGitPaths(
	cwd: string,
): { root: string; gitDirs: string[]; commonDir?: string } | undefined {
	const found = findRepositoryGitDirectory(cwd, "boundary");
	if (!found) return undefined;
	const { root, gitDir } = found;
	if (!gitDir) return { root, gitDirs: [] };
	try {
		const commonDir = gitDir === path.join(root, ".git") ? gitDir : (readCommonGitDir(gitDir) ?? gitDir);
		return { root, gitDirs: commonDir === gitDir ? [gitDir] : [gitDir, commonDir], commonDir };
	} catch {
		return { root, gitDirs: [] };
	}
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
