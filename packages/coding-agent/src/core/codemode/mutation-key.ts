/**
 * Canonical filesystem mutation-key resolution with POSIX left-to-right symlink traversal and Windows normalization.
 */

import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { normalizePath, resolvePath } from "../../kernel/utils/paths.ts";
import { expandPath } from "../tools/path-utils.ts";

declare const MutationKeyBrand: unique symbol;

export type CanonicalMutationKey = string & { readonly [MutationKeyBrand]: true };

export const WILDCARD_MUTATION_KEY = "*" as CanonicalMutationKey;

function foldNativeCase(filePath: string): string {
	return process.platform === "win32" || process.platform === "darwin" ? filePath.toLowerCase() : filePath;
}

function isEnoent(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function canonicalizeMutationPath(normalized: string, isWin: boolean): string {
	const sepPattern = isWin ? /[\\/]/ : /\//;
	const api = isWin ? win32 : posix;
	let root = api.parse(normalized).root;
	const pending = normalized.slice(root.length).split(sepPattern);
	if (isWin && !pending.includes("..")) {
		try {
			return foldNativeCase(realpathSync(normalized));
		} catch (error) {
			if (!isEnoent(error)) return foldNativeCase(normalized);
		}
	}
	let resolved: string[] = [];
	let missingPrefix = false;
	let hops = 0;

	while (pending.length > 0) {
		const seg = pending.shift();
		if (seg === undefined || seg === "" || seg === ".") continue;
		if (seg === "..") {
			if (resolved.length > 0 && resolved[resolved.length - 1] !== "..") {
				resolved.pop();
			} else if (root.length === 0) {
				resolved.push("..");
			}
			continue;
		}
		if (missingPrefix) {
			resolved.push(seg);
			continue;
		}
		const candidate = api.join(root, ...resolved, seg);
		try {
			const stat = lstatSync(candidate);
			if (stat.isSymbolicLink() && hops < 40) {
				hops++;
				const target = readlinkSync(candidate);
				if (api.isAbsolute(target)) {
					const targetRoot = api.parse(target).root;
					root = targetRoot;
					resolved = [];
					pending.unshift(...target.slice(targetRoot.length).split(sepPattern));
				} else {
					pending.unshift(...target.split(sepPattern));
				}
				continue;
			}
			resolved.push(seg);
		} catch (error) {
			if (!isEnoent(error)) return foldNativeCase(normalized);
			missingPrefix = true;
			resolved.push(seg);
		}
	}
	return foldNativeCase(api.join(root, ...resolved));
}

function isWindowsPathStyle(cwd: string | undefined): boolean {
	return cwd !== undefined && (/^[A-Za-z]:[\\/]/.test(cwd) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(cwd));
}

/**
 * Resolve a raw mutation target path and optional working directory into a canonical concurrency lock key.
 */
export function resolveMutationKey(rawPath: string | undefined, cwd?: string): CanonicalMutationKey {
	if (typeof rawPath !== "string" || rawPath.length === 0) return WILDCARD_MUTATION_KEY;
	const isWin = process.platform === "win32" || isWindowsPathStyle(cwd);
	if (isWin) {
		if (rawPath.trim().length === 0) return WILDCARD_MUTATION_KEY;
		const winInputOptions = {
			flavor: "win32" as const,
			normalizeUnicodeSpaces: true,
			stripAtPrefix: true,
			...(process.platform === "win32" ? { homeDir: homedir() } : { expandTilde: false }),
		};
		let unwrapped = normalizePath(rawPath, winInputOptions).replaceAll("/", "\\");
		if (/^\\\\\?\\UNC\\/i.test(unwrapped)) {
			unwrapped = `\\\\${unwrapped.slice(8)}`;
		} else if (unwrapped.startsWith("\\\\?\\")) {
			unwrapped = unwrapped.slice(4);
		}
		const winBaseCwd = isWindowsPathStyle(cwd) ? cwd : undefined;
		let normalized =
			(!win32.isAbsolute(unwrapped) && winBaseCwd === undefined) || /^[A-Za-z]:(?![\\/])/u.test(unwrapped)
				? win32.normalize(unwrapped)
				: resolvePath(unwrapped, winBaseCwd ?? "C:\\", {
						flavor: "win32",
						normalizeUnicodeSpaces: false,
						stripAtPrefix: false,
						expandTilde: false,
					});
		if (normalized.length > 3 && normalized.endsWith("\\") && !normalized.endsWith(":\\")) {
			normalized = normalized.replace(/\\+$/, "");
		}
		const resolved =
			process.platform === "win32" ? canonicalizeMutationPath(normalized, true) : normalized.toLowerCase();
		return resolved as CanonicalMutationKey;
	}
	const expanded = expandPath(rawPath);
	const effectiveCwd = cwd !== undefined && cwd.length > 0 ? cwd : process.cwd();
	let joined = !posix.isAbsolute(expanded) ? `${effectiveCwd.replace(/\/+$/, "") || "/"}/${expanded}` : expanded;
	if (joined.length > 1) joined = joined.replace(/\/+$/, "") || "/";
	return canonicalizeMutationPath(joined, false) as CanonicalMutationKey;
}
