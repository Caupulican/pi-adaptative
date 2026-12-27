import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { isRelativeContained, resolvePath, toPosixPath } from "../kernel/utils/paths.ts";
import { spawnProcessSync } from "./child-process.ts";

// normalizePath/resolvePath (and PathInputOptions) are promoted into the kernel's pure paths module.
// Re-export them so existing coding-agent consumers keep importing from this module unchanged.
export { normalizePath, type PathInputOptions, resolvePath } from "../kernel/utils/paths.ts";

/**
 * Resolve a path to its canonical (real) form, following symlinks.
 * Falls back to the raw path if resolution fails (e.g. the target does
 * not exist yet), so that callers never crash on missing filesystem
 * entries.
 */
export function canonicalizePath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

/**
 * Walk the longest existing parent prefix strictly before the leaf via `realpathSync.native`,
 * preserving leaf symlinks and any nonexistent trailing segments.
 */
export function canonicalizeParentPath(filePath: string): string {
	const parent = dirname(filePath);
	if (parent === filePath) return filePath;
	const tail: string[] = [basename(filePath)];
	let cur = parent;
	while (true) {
		try {
			return join(realpathSync.native(cur), ...tail);
		} catch {
			const next = dirname(cur);
			if (next === cur) return filePath;
			tail.unshift(basename(cur));
			cur = next;
		}
	}
}

/**
 * Canonicalize a path without dereferencing a leaf symlink: existing non-symlinks are
 * canonicalized directly; symlinks and missing entries canonicalize only their parent prefix.
 */
export function canonicalizePathWithoutLeafSymlink(filePath: string): string {
	try {
		if (!lstatSync(filePath).isSymbolicLink()) return canonicalizePath(filePath);
	} catch {}
	return canonicalizeParentPath(filePath);
}

/**
 * Returns true if the value is NOT a package source (npm:, git:, etc.)
 * or a remote URL protocol. Bare names, relative paths, and file: URLs
 * are considered local.
 */
export function isLocalPath(value: string): boolean {
	const trimmed = value.trim();
	// Known non-local prefixes. file: URLs are local paths and are intentionally resolved by resolvePath().
	if (
		trimmed.startsWith("npm:") ||
		trimmed.startsWith("git:") ||
		trimmed.startsWith("github:") ||
		trimmed.startsWith("http:") ||
		trimmed.startsWith("https:") ||
		trimmed.startsWith("ssh:")
	) {
		return false;
	}
	return true;
}

/**
 * Resolve the local paths of a command line option against the working directory, leaving anything that is not a local
 * path, such as a package source or a URL, exactly as the owner typed it.
 */
export function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolvePath(value, cwd) : value));
}

export function getCwdRelativePath(filePath: string, cwd: string): string | undefined {
	const resolvedCwd = resolvePath(cwd);
	const resolvedPath = resolvePath(filePath, resolvedCwd);
	const relativePath = relative(resolvedCwd, resolvedPath);
	return isRelativeContained(relativePath) ? relativePath || "." : undefined;
}

export function formatPathRelativeToCwdOrAbsolute(filePath: string, cwd: string): string {
	const absolutePath = resolvePath(filePath, cwd);
	const resolvedCwd = resolvePath(cwd);
	const absoluteDisplay = toPosixPath(absolutePath);
	const relativeDisplay = toPosixPath(relative(resolvedCwd, absolutePath) || ".");
	return relativeDisplay.length < absoluteDisplay.length ? relativeDisplay : absoluteDisplay;
}

export function markPathIgnoredByCloudSync(path: string): void {
	const attrs =
		process.platform === "darwin"
			? ["com.dropbox.ignored", "com.apple.fileprovider.ignore#P"]
			: process.platform === "linux"
				? ["user.com.dropbox.ignored"]
				: [];

	for (const attr of attrs) {
		if (process.platform === "darwin") {
			spawnProcessSync("xattr", ["-w", attr, "1", path], {
				encoding: "utf-8",
				stdio: "ignore",
				timeout: 2_000,
			});
		} else {
			spawnProcessSync("setfattr", ["-n", attr, "-v", "1", path], {
				encoding: "utf-8",
				stdio: "ignore",
				timeout: 2_000,
			});
		}
	}
}
