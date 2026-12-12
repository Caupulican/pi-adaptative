import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { createResourceIgnoreMatcher, type ResourceIgnoreMatcher } from "./resource-ignore.ts";
import {
	type ResourceDirectoryEntry,
	type ResourceTraversalOptions,
	readResourceDirectory,
} from "./resource-traversal.ts";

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
