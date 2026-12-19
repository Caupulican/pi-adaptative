import { existsSync } from "node:fs";
import path from "node:path";
import { isPathWithinScope } from "../../kernel/path-scope.ts";

type PathExists = (candidate: string) => boolean;

/** Preserve native Windows absolute paths when the host process is running under another path dialect. */
export function resolveWorkerWorkspacePath(cwd: string, candidate: string): string {
	if (path.isAbsolute(candidate)) return path.resolve(candidate);
	if (path.win32.isAbsolute(candidate)) return path.win32.normalize(candidate);
	return path.resolve(cwd, candidate);
}

export function intersectPathScopes(admittedPaths: readonly string[], currentPaths: readonly string[]): string[] {
	const intersections = admittedPaths.flatMap((admitted) =>
		currentPaths.flatMap((current) => {
			if (isPathWithinScope(current, admitted)) return [current];
			if (isPathWithinScope(admitted, current)) return [admitted];
			return [];
		}),
	);
	return [...new Set(intersections.map((entry) => resolveWorkerWorkspacePath(entry, entry)))];
}

/** Resolve extra write roots and an explicit workspace focus against the same execution root. */
export function workerAuthorityPathBase(cwd: string, authorityPath?: string, executionCwd?: string): string {
	return (authorityPath ? executionCwd : undefined) ?? cwd;
}

/**
 * Resolve every local filesystem root the host can address without hard-coding POSIX `/` or
 * collapsing Windows authority to the foreground drive. WSL exposes mounted drives below its
 * POSIX root, while native Windows requires one root per mounted drive. A UNC working directory
 * contributes its share root even though drive enumeration cannot discover remote shares.
 */
export function workerMachinePathRoots(
	cwd: string,
	platform: NodeJS.Platform = process.platform,
	pathExists: PathExists = existsSync,
): string[] {
	if (platform !== "win32") return [path.posix.parse(path.posix.resolve(cwd)).root];

	const roots = new Map<string, string>();
	const addRoot = (candidate: string): void => {
		const normalized = path.win32.normalize(candidate);
		const canonical = /^[a-z]:\\$/i.test(normalized)
			? `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`
			: normalized;
		roots.set(canonical.toLowerCase(), canonical);
	};
	const currentRoot = path.win32.parse(path.win32.resolve(cwd)).root;
	if (currentRoot) addRoot(currentRoot);
	for (let code = "A".charCodeAt(0); code <= "Z".charCodeAt(0); code += 1) {
		const root = `${String.fromCharCode(code)}:\\`;
		if (pathExists(root)) addRoot(root);
	}
	return [...roots.values()].sort((left, right) => left.localeCompare(right));
}
