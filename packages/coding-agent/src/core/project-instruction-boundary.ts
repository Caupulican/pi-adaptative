/** Shared pre-read boundary deciding whether a path belongs to a denied project checkout. */
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { canonicalizePath, getCwdRelativePath, isLocalPath, resolvePath } from "../utils/paths.ts";
import { CONFIG_DIR_NAME } from "./storage/runtime-config.ts";

export const PROJECT_CONTEXT_FILENAMES = new Set(["agents.md", "claude.md", "gemini.md"]);

export const PROJECT_ROOT_MARKERS = [
	".git",
	".hg",
	".svn",
	"package.json",
	"pyproject.toml",
	"Cargo.toml",
	"go.mod",
	join(CONFIG_DIR_NAME, "settings.json"),
] as const;

export function normalizeBoundaryPath(value: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? value.toLowerCase() : value;
}
export function isPathWithin(
	candidatePath: string,
	rootPath: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return (
		getCwdRelativePath(normalizeBoundaryPath(candidatePath, platform), normalizeBoundaryPath(rootPath, platform)) !==
		undefined
	);
}
export function collectProjectInstructionRoots(cwd: string): string[] {
	const roots = new Set<string>();
	for (const start of [cwd, canonicalizePath(cwd)]) {
		if (roots.has(start)) continue;
		roots.add(start);
		let current = dirname(start);
		while (!roots.has(current)) {
			if (PROJECT_ROOT_MARKERS.some((marker) => existsSync(join(current, marker)))) roots.add(current);
			const parent = dirname(current);
			if (parent === current) break;
			current = parent;
		}
	}
	return [...roots];
}
export interface ProjectInstructionBoundaryOptions {
	cwd: string;
	projectRoots: readonly string[];
	alwaysTrustedRoots: readonly string[];
	agentDirs?: readonly string[];
	canonicalize?: (path: string) => string;
	platform?: NodeJS.Platform;
}
export function isAlwaysTrustedInstructionRootPath(
	candidatePath: string,
	options: {
		resolvedCwd: string;
		projectRoots: readonly string[];
		canonicalCwd: string;
		canonicalProjectRoots: readonly string[];
		alwaysTrustedRoots: readonly string[];
		canonicalize?: (path: string) => string;
		platform?: NodeJS.Platform;
	},
): boolean {
	const platform = options.platform ?? process.platform;
	const canon = options.canonicalize ?? canonicalizePath;
	const canonicalCandidate = canon(candidatePath);
	const normCwd = normalizeBoundaryPath(options.canonicalCwd, platform);
	const targetsProject =
		isPathWithin(canonicalCandidate, options.canonicalCwd, platform) ||
		options.canonicalProjectRoots.some((root) => isPathWithin(canonicalCandidate, root, platform)) ||
		isPathWithin(candidatePath, options.resolvedCwd, platform) ||
		options.projectRoots.some((root) => isPathWithin(candidatePath, root, platform));
	return options.alwaysTrustedRoots.some((root) => {
		const resolvedRoot = resolvePath(root);
		const canonicalRoot = canon(resolvedRoot);
		const normResolvedRoot = normalizeBoundaryPath(resolvedRoot, platform);
		const normRoot = normalizeBoundaryPath(canonicalRoot, platform);
		if (
			!isPathWithin(candidatePath, resolvedRoot, platform) &&
			normalizeBoundaryPath(candidatePath, platform) !== normalizeBoundaryPath(canonicalCandidate, platform)
		)
			return false;
		if (!isPathWithin(canonicalCandidate, canonicalRoot, platform)) return false;
		// A nested checkout inside a trusted root must never inherit that root's exemption (lexically or canonically).
		const nestedLexicalProjectRoots = [options.resolvedCwd, ...options.projectRoots].filter(
			(projectRoot) =>
				isPathWithin(projectRoot, resolvedRoot, platform) &&
				normalizeBoundaryPath(projectRoot, platform) !== normResolvedRoot,
		);
		if (nestedLexicalProjectRoots.some((projectRoot) => isPathWithin(candidatePath, projectRoot, platform))) {
			return false;
		}
		const nestedCanonicalProjectRoots = [options.canonicalCwd, ...options.canonicalProjectRoots].filter(
			(projectRoot) =>
				isPathWithin(projectRoot, canonicalRoot, platform) &&
				normalizeBoundaryPath(projectRoot, platform) !== normRoot,
		);
		if (nestedCanonicalProjectRoots.some((projectRoot) => isPathWithin(canonicalCandidate, projectRoot, platform))) {
			return false;
		}
		if (!targetsProject) return true;
		const isNestedCheckoutInsideTrustedRoot =
			isPathWithin(options.canonicalCwd, canonicalRoot, platform) && normCwd !== normRoot;
		return (
			(isPathWithin(canonicalRoot, options.canonicalCwd, platform) && !isNestedCheckoutInsideTrustedRoot) ||
			options.canonicalProjectRoots.some((projectRoot) => isPathWithin(canonicalRoot, projectRoot, platform))
		);
	});
}

export function isProjectInstructionLocation(
	candidatePath: string,
	cwd: string,
	projectRoots: readonly string[],
	agentDirs: readonly string[] = [],
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (isPathWithin(candidatePath, cwd, platform)) return true;
	if (projectRoots.some((root) => isPathWithin(candidatePath, root, platform))) return true;
	if (isPathWithin(candidatePath, join(resolvePath(cwd), CONFIG_DIR_NAME), platform)) return true;
	if (agentDirs.some((dir) => isPathWithin(candidatePath, dir, platform))) return false;
	const lowerName = basename(candidatePath).toLowerCase();
	if (PROJECT_CONTEXT_FILENAMES.has(lowerName) && isPathWithin(cwd, dirname(candidatePath), platform)) return true;
	for (let current = resolvePath(cwd), prev = ""; current !== prev; prev = current, current = dirname(current)) {
		if (isPathWithin(candidatePath, join(current, CONFIG_DIR_NAME), platform)) return true;
	}
	return false;
}

export function isProjectInstructionDenied(resourcePath: string, options: ProjectInstructionBoundaryOptions): boolean {
	if (!isLocalPath(resourcePath)) return false;
	const platform = options.platform ?? process.platform;
	const canon = options.canonicalize ?? canonicalizePath;
	const resolvedCwd = resolvePath(options.cwd);
	const canonicalCwd = canon(resolvedCwd);
	const canonicalProjectRoots = options.projectRoots.map((root) => canon(root));
	const agentDirs = (options.agentDirs ?? []).flatMap((dir) => {
		const resolved = resolvePath(dir);
		return [resolved, canon(resolved)];
	});
	const candidates = new Set([resolvePath(resourcePath), resolvePath(resourcePath, resolvedCwd)]);
	for (const candidate of candidates) {
		if (
			isAlwaysTrustedInstructionRootPath(candidate, {
				resolvedCwd,
				projectRoots: options.projectRoots,
				canonicalCwd,
				canonicalProjectRoots,
				alwaysTrustedRoots: options.alwaysTrustedRoots,
				canonicalize: canon,
				platform,
			})
		) {
			continue;
		}
		const canonicalCandidate = canon(candidate);
		if (
			isProjectInstructionLocation(candidate, resolvedCwd, options.projectRoots, agentDirs, platform) ||
			isProjectInstructionLocation(canonicalCandidate, canonicalCwd, canonicalProjectRoots, agentDirs, platform)
		) {
			return true;
		}
	}
	return false;
}
