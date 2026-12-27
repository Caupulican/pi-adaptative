/**
 * Context-file discovery and sanitization helpers shared by {@link DefaultResourceLoader}.
 * Binds each discovered file's bytes, canonical target path, and global-origin classification
 * at read time so subsequent symlink retargeting cannot promote project content to global.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import chalk from "chalk";
import { canonicalizePath, resolvePath } from "../utils/paths.ts";
import {
	collectProjectInstructionRoots,
	isProjectInstructionDenied,
	normalizeBoundaryPath,
} from "./project-instruction-boundary.ts";
import { scanContextFileThreats, stripInvisibleUnicode } from "./security/context-threat-scanner.ts";
import { collectResourceProfileBlocks, stripResourceProfileBlocks } from "./settings/resource-profile-blocks.ts";
import type { ResourceProfileSettings } from "./settings/settings-schema.ts";

export interface ResolvedPromptInput {
	content: string | undefined;
	blockedProjectPath: boolean;
}

export interface RawContextFile {
	path: string;
	rawContent: string;
	canonicalPath: string;
	isGlobal: boolean;
}

export function resolvePromptInput(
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
export function sanitizeContextFileContent(filePath: string, content: string): string {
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
	canonicalFilePath?: string,
): boolean {
	const resolvedAgentDir = normalizeBoundaryPath(canonicalizePath(agentDir), platform);
	const resolvedFilePath = resolvePath(filePath);
	const lexicalDir = normalizeBoundaryPath(canonicalizePath(dirname(resolvedFilePath)), platform);
	const targetDir = normalizeBoundaryPath(dirname(canonicalFilePath ?? canonicalizePath(resolvedFilePath)), platform);
	return lexicalDir === resolvedAgentDir && targetDir === resolvedAgentDir;
}

export function loadRawContextFilesFromDir(
	dir: string,
	options?: {
		agentDir?: string;
		platform?: NodeJS.Platform;
		shouldRead?: (filePath: string) => boolean;
		shouldReadCanonical?: (filePath: string, canonicalPath: string) => boolean;
	},
): RawContextFile[] {
	const platform = options?.platform ?? process.platform;
	const resolvedAgentDir = options?.agentDir ? resolvePath(options.agentDir) : undefined;
	const candidates =
		platform === "win32"
			? ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]
			: ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD", "GEMINI.md", "GEMINI.MD"];
	const files: RawContextFile[] = [];
	for (const filename of candidates) {
		const filePath = join(dir, filename);
		if (!existsSync(filePath)) continue;
		if (options?.shouldRead && !options.shouldRead(filePath)) continue;
		const canonicalPath = canonicalizePath(filePath);
		if (options?.shouldReadCanonical && !options.shouldReadCanonical(filePath, canonicalPath)) continue;
		try {
			if (!statSync(canonicalPath).isFile()) continue;
			const rawContent = readFileSync(canonicalPath, "utf-8");
			const isGlobal =
				resolvedAgentDir !== undefined
					? isGlobalAgentsFile(filePath, resolvedAgentDir, platform, canonicalPath)
					: false;
			files.push({ path: filePath, rawContent, canonicalPath, isGlobal });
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
	/** Optional pre-read gate evaluated before canonicalization, deduping, or reading from disk. */
	shouldRead?: (filePath: string) => boolean;
	/** Testable filesystem case semantics; production defaults to the current platform. */
	platform?: NodeJS.Platform;
}): RawContextFile[] {
	const resolvedCwd = resolvePath(options.cwd);
	const resolvedAgentDir = resolvePath(options.agentDir);
	const platform = options.platform ?? process.platform;
	const normalizeKey = (value: string) => normalizeBoundaryPath(value, platform);
	const allowProject = options.includeProject === true && options.projectTrusted !== false;
	const projectRoots = allowProject ? [] : collectProjectInstructionRoots(resolvedCwd);
	const seen = new Set<string>();
	const readNew = (dir: string, blockProjectTargets = false) =>
		loadRawContextFilesFromDir(dir, {
			agentDir: resolvedAgentDir,
			platform,
			shouldRead: options.shouldRead,
			shouldReadCanonical: (filePath, canonicalPath) => {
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
				const key = normalizeKey(canonicalPath);
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			},
		});
	const contextFiles = readNew(resolvedAgentDir, !allowProject);
	if (allowProject) {
		const ancestorContextFiles: RawContextFile[] = [];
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
	return loadRawProjectContextFiles(options).map((file) =>
		file.isGlobal && isGlobalAgentsFile(file.path, options.agentDir, options.platform, file.canonicalPath)
			? { path: file.path, content: sanitizeContextFileContent(file.path, file.rawContent) }
			: { path: file.path },
	);
}

type AgentsPred = (file: RawContextFile) => boolean;
type Adm = { globalNames?: readonly string[] } & Partial<Record<"isGlobal" | "isTrust" | "isProject", AgentsPred>>;
/** Partition embedded `<resource-profile>` blocks from already-read context files by admission tier. */
export function collectAgentsEmbeddedProfiles(
	files: readonly RawContextFile[],
	activeProfileNames?: readonly string[],
	admission?: AgentsPred | Adm,
) {
	const agentEmbeddedProfiles: Record<string, ResourceProfileSettings> = {};
	const projectTrustAgentEmbeddedProfiles: Record<string, ResourceProfileSettings> = {};
	const projectAgentEmbeddedProfiles: Record<string, ResourceProfileSettings> = {};
	const names = activeProfileNames?.length ? [...activeProfileNames] : undefined;
	const opts =
		typeof admission === "function" ? { isGlobal: (f: RawContextFile) => f.isGlobal && admission(f) } : admission;
	const gNames = opts?.globalNames ? (opts.globalNames.length ? [...opts.globalNames] : undefined) : names;
	for (const file of files) {
		const isGlobal = opts?.isGlobal ? opts.isGlobal(file) : file.isGlobal;
		const isTrust = opts?.isTrust ? opts.isTrust(file) : file.isGlobal && !isGlobal;
		const isProject = opts?.isProject ? opts.isProject(file) : !file.isGlobal;
		try {
			if (isGlobal) collectResourceProfileBlocks(file.rawContent, gNames, agentEmbeddedProfiles);
			if (isTrust) collectResourceProfileBlocks(file.rawContent, names, projectTrustAgentEmbeddedProfiles);
			if (isProject) collectResourceProfileBlocks(file.rawContent, names, projectAgentEmbeddedProfiles);
		} catch {}
	}
	return { agentEmbeddedProfiles, projectTrustAgentEmbeddedProfiles, projectAgentEmbeddedProfiles };
}

/** Warning diagnostic emitted when the active profile withholds discovered AGENTS/CLAUDE context files. */
export function withheldAgentsDiagnostics(count: number): Array<{ type: "warning"; message: string }> {
	if (count <= 0) return [];
	return [
		{
			type: "warning",
			message: `${count} context file(s) (AGENTS.md/CLAUDE.md) withheld by the active resource profile — grant the "agents" kind to restore them`,
		},
	];
}
