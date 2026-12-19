import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathContains } from "../../kernel/utils/paths.ts";
import { createResourceIgnoreMatcher, type ResourceIgnoreMatcher } from "../util/resource-ignore.ts";
import {
	type ResourceDirectoryEntry,
	type ResourceTraversalOptions,
	readResourceDirectory,
} from "../util/resource-traversal.ts";

export type SkillDiscoveryMode = "pi" | "agents";

export function resolveSkillEntryPath(entry: string | ResourceDirectoryEntry): string {
	const path = typeof entry === "string" ? entry : entry.path;
	try {
		if (typeof entry === "string" ? !statSync(path).isDirectory() : !entry.isDirectory) return path;
	} catch {
		return path;
	}
	const file = join(path, "SKILL.md");
	return existsSync(file) ? file : path;
}

export function discoverBundledSkillPaths(root: string): string[] {
	return readResourceDirectory(root, { followSymbolicLinks: false })
		.filter((entry) => entry.isDirectory)
		.map(resolveSkillEntryPath);
}

export function replaceBundledSkillPaths(
	paths: readonly string[],
	root: string,
	bundled: readonly string[],
	additional: readonly string[],
): string[] {
	let insertion = paths.findIndex((path) => pathContains(root, path));
	if (insertion < 0) {
		const extra = new Set(additional);
		insertion = paths.findIndex((path) => extra.has(path));
		if (insertion < 0) insertion = paths.length;
	}
	const result: string[] = [];
	for (let index = 0; index <= paths.length; index++) {
		if (index === insertion) result.push(...bundled);
		if (index < paths.length && !pathContains(root, paths[index]!)) result.push(paths[index]!);
	}
	return result;
}

export function discoverSkillFiles(
	dir: string,
	mode: SkillDiscoveryMode,
	ignoreMatcher?: ResourceIgnoreMatcher,
	rootDir?: string,
): string[] {
	const files: string[] = [];
	const root = rootDir ?? dir;
	const matcher = ignoreMatcher ?? createResourceIgnoreMatcher();
	const traversalOptions: ResourceTraversalOptions = {
		followSymbolicLinks: true,
		ignoreMatcher: matcher,
		rootDir: root,
		skipHidden: true,
		skipNodeModules: true,
	};

	const visit = (currentDir: string): void => {
		const entries = readResourceDirectory(currentDir, traversalOptions);
		const skillRoot = entries.find((entry) => entry.name === "SKILL.md" && entry.isFile);
		if (skillRoot) {
			files.push(skillRoot.path);
			return;
		}

		for (const entry of entries) {
			if (
				((mode === "pi" && currentDir === root) || (mode === "agents" && currentDir !== root)) &&
				entry.isFile &&
				entry.name.endsWith(".md")
			) {
				files.push(entry.path);
			} else if (entry.isDirectory) {
				visit(entry.path);
			}
		}
	};

	visit(dir);
	return files;
}
