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
	aliases?: Array<{ path: string; isGlobal: boolean }>;
}

/** Return the primary path spelling followed by any deduplicated alias spellings for the same canonical file. */
export function contextFileSpellings(file: RawContextFile): Array<{ path: string; isGlobal: boolean }> {
	const primary = { path: file.path, isGlobal: file.isGlobal };
	return file.aliases?.length ? [primary, ...file.aliases] : [primary];
}

/**
 * Partition context files into surviving and drifted spellings against each file's read-time canonical path.
 * If only some spellings of a canonical file drifted, surviving spellings remain in `stable` with their own flags.
 */
export function dropDriftedContextFiles(
	files: readonly RawContextFile[],
	resolveCanonical: (filePath: string) => string,
): { stable: RawContextFile[]; dropped: RawContextFile[] } {
	const stable: RawContextFile[] = [];
	const dropped: RawContextFile[] = [];
	for (const file of files) {
		const kept: Array<{ path: string; isGlobal: boolean }> = [];
		const drifted: Array<{ path: string; isGlobal: boolean }> = [];
		for (const spelling of contextFileSpellings(file)) {
			(resolveCanonical(spelling.path) === file.canonicalPath ? kept : drifted).push(spelling);
		}
		if (drifted.length === 0) {
			stable.push(file);
			continue;
		}
		if (kept.length > 0) {
			const [head, ...rest] = kept;
			stable.push({ ...file, path: head.path, isGlobal: head.isGlobal, aliases: rest.length ? rest : undefined });
		}
		const [head, ...rest] = drifted;
		dropped.push({ ...file, path: head.path, isGlobal: head.isGlobal, aliases: rest.length ? rest : undefined });
	}
	return { stable, dropped };
}

/** Return the first admitted path spelling for a context file, preserving that spelling's `isGlobal` flag. */
export function selectAdmittedAgentsFile(
	file: RawContextFile,
	isAllowed: (filePath: string) => boolean,
): { path: string; isGlobal: boolean } | undefined {
	for (const spelling of contextFileSpellings(file)) {
		if (isAllowed(spelling.path)) return spelling;
	}
	return undefined;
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
	const primaryPathByKey = new Map<string, string>();
	const aliasesByKey = new Map<string, Array<{ path: string; isGlobal: boolean }>>();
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
				const normPath = normalizeKey(filePath);
				const primary = primaryPathByKey.get(key);
				if (primary !== undefined) {
					if (primary !== normPath) {
						let aliases = aliasesByKey.get(key);
						if (!aliases) {
							aliases = [];
							aliasesByKey.set(key, aliases);
						}
						if (!aliases.some((a) => normalizeKey(a.path) === normPath)) {
							aliases.push({
								path: filePath,
								isGlobal: isGlobalAgentsFile(filePath, resolvedAgentDir, platform, canonicalPath),
							});
						}
					}
					return false;
				}
				primaryPathByKey.set(key, normPath);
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
	for (const file of contextFiles) {
		const aliases = aliasesByKey.get(normalizeKey(file.canonicalPath));
		if (aliases?.length) file.aliases = aliases;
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
		const spellings = contextFileSpellings(file);
		const evalPred = (pred: AgentsPred | undefined, s: { path: string; isGlobal: boolean }, fallback: boolean) =>
			pred ? pred({ ...file, path: s.path, isGlobal: s.isGlobal, aliases: undefined }) : fallback;
		const isGlobal = spellings.some((s) => evalPred(opts?.isGlobal, s, s.isGlobal));
		const isTrust = spellings.some((s) =>
			evalPred(opts?.isTrust, s, s.isGlobal && !evalPred(opts?.isGlobal, s, s.isGlobal)),
		);
		const isProject = spellings.some((s) => evalPred(opts?.isProject, s, !s.isGlobal));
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
