import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import path from "path";
import type { AgentTool } from "../../kernel/types.ts";
import { DEFAULT_MAX_BYTES, GREP_MAX_LINE_LENGTH, truncateHead, truncateLine } from "../../kernel/utils/truncate.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import { type BroadQueryTracker, packSearchOutput } from "../context/tool-output-packer.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { resolveToCwd } from "../util/path-utils.ts";
import { boundedGrep } from "./bounded-local-search.ts";
import {
	type FffGrepMatch,
	type FffGrepResult,
	type FffSearchBackend,
	fffDisplayPath,
	fffSearchQuery,
	hasGitignoreInTree,
	resolveRoutedFffFinder,
} from "./fff-search-backend.ts";
import { type ManagedSearchToolOptions, runManagedSearchTool } from "./managed-search-tool.ts";
import { traceToolCalls } from "./read.ts";
import { renderSearchCall, renderSearchResult, toolTextResult } from "./render-utils.ts";
import { type GrepOperations, type GrepToolDetails, grepSchema } from "./schemas/grep.ts";
import type { SearchRouter } from "./search-router.ts";
import { awaitSearchRead, resolveSearchToolRuntime, type SearchToolRuntimeOptions } from "./search-tool-runtime.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const DEFAULT_LIMIT = 100;

const defaultGrepOperations: GrepOperations = {
	isDirectory: async (p) => (await fsStat(p)).isDirectory(),
	readFile: (p) => fsReadFile(p, "utf-8"),
};

export interface GrepToolOptions extends ManagedSearchToolOptions, SearchToolRuntimeOptions<GrepOperations> {
	/**
	 * Files a directory search skips (absolute path in, true to skip), applied before the match limit so a skipped
	 * file uses none of it. A file named as the search path is searched regardless; its caller judges that read.
	 */
	excludeFile?: (absolutePath: string) => boolean;
}

function appendFffMatchLines(options: {
	match: FffGrepMatch;
	outputLines: string[];
	linesTruncated: { value: boolean };
	contextValue: number;
}): void {
	const before = options.match.contextBefore ?? [];
	for (let i = 0; i < before.length; i++) {
		const lineNumber = options.match.lineNumber - before.length + i;
		const { text, wasTruncated } = truncateLine(before[i] ?? "");
		if (wasTruncated) options.linesTruncated.value = true;
		options.outputLines.push(`  ${lineNumber}- ${text}`);
	}

	const { text, wasTruncated } = truncateLine(options.match.lineContent.replace(/\r/g, ""));
	if (wasTruncated) options.linesTruncated.value = true;
	options.outputLines.push(`  ${options.match.lineNumber}: ${text}`);

	if (options.contextValue === 0) return;
	const after = options.match.contextAfter ?? [];
	for (let i = 0; i < after.length; i++) {
		const lineNumber = options.match.lineNumber + 1 + i;
		const { text: contextText, wasTruncated: contextWasTruncated } = truncateLine(after[i] ?? "");
		if (contextWasTruncated) options.linesTruncated.value = true;
		options.outputLines.push(`  ${lineNumber}- ${contextText}`);
	}
}

/**
 * Shared "measure -> pack -> notices" tail for both the FFF and ripgrep result paths:
 * first-capture the raw output to an artifact if it's oversized and a store was provided
 * (Phase 3 tool-output-artifacts.md boundary rule), then append the same match-limit/
 * byte-limit/line-truncation/broad-query notices either path already produced.
 */
function formatFffGrepResult(options: {
	result: FffGrepResult;
	cwd: string;
	excludeFile?: (absolutePath: string) => boolean;
	isDirectory: boolean;
	searchPathRelativeToCwd: string;
	effectiveLimit: number;
	contextValue: number;
	toolCallId: string;
	artifactStore?: ArtifactStore;
	broadQueryTracker?: BroadQueryTracker;
	pattern: string;
	rawPath?: string;
	glob?: string;
}): { text: string; details: GrepToolDetails } {
	const { excludeFile } = options;
	const items =
		excludeFile && options.isDirectory
			? options.result.items.filter((match) => !excludeFile(path.resolve(options.cwd, match.relativePath)))
			: options.result.items;
	if (items.length === 0) return { text: "No matches found", details: {} };

	const outputLines: string[] = [];
	const linesTruncated = { value: false };
	const resultLimitReached = items.length > options.effectiveLimit || Boolean(options.result.nextCursor);
	const displayedMatches = resultLimitReached ? items.slice(0, options.effectiveLimit) : items;
	let currentPath = "";
	for (const match of displayedMatches) {
		const displayPath = fffDisplayPath(match.relativePath, options.searchPathRelativeToCwd, options.isDirectory);
		if (!displayPath) continue;
		if (displayPath !== currentPath) {
			currentPath = displayPath;
			outputLines.push(`${displayPath}:`);
		}
		appendFffMatchLines({
			match,
			outputLines,
			linesTruncated,
			contextValue: options.contextValue,
		});
	}

	if (outputLines.length === 0) return { text: "No matches found", details: {} };
	const rawOutput = outputLines.join("\n");
	return packSearchOutput({
		toolName: "grep",
		rawOutput,
		toolCallId: options.toolCallId,
		artifactStore: options.artifactStore,
		broadQueryTracker: options.broadQueryTracker,
		pattern: options.pattern,
		rawPath: options.rawPath,
		glob: options.glob,
		limit: resultLimitReached ? options.effectiveLimit : false,
		linesTruncated: linesTruncated.value,
	});
}

export async function tryFffGrep(options: {
	signal?: AbortSignal;
	backend: FffSearchBackend;
	router: SearchRouter;
	cwd: string;
	searchPath: string;
	pattern: string;
	glob?: string;
	ignoreCase?: boolean;
	literal?: boolean;
	excludeFile?: (absolutePath: string) => boolean;
	contextValue: number;
	effectiveLimit: number;
	isDirectory: boolean;
	toolCallId: string;
	artifactStore?: ArtifactStore;
	broadQueryTracker?: BroadQueryTracker;
	rawPath?: string;
}): Promise<{ text: string; details: GrepToolDetails } | undefined> {
	const routed = await awaitSearchRead(options.signal, () =>
		resolveRoutedFffFinder({
			backend: options.backend,
			router: options.router,
			tool: "grep",
			cwd: options.cwd,
			searchPath: options.searchPath,
			glob: Boolean(options.glob),
			ignoreCase: Boolean(options.ignoreCase),
			limit: options.effectiveLimit,
			readGitignoreInTree: () => (options.isDirectory ? hasGitignoreInTree(options.searchPath) : false),
		}),
	);
	options.signal?.throwIfAborted();
	if (!routed) return undefined;
	const { finder, searchPathRelativeToCwd } = routed;

	const query = fffSearchQuery(options.pattern, searchPathRelativeToCwd, options.isDirectory, options.glob);
	if (!query) return undefined;

	const probeLimit = options.effectiveLimit + 1;
	const result = finder.grep(query, {
		mode: options.literal ? "plain" : "regex",
		smartCase: false,
		maxMatchesPerFile: probeLimit,
		beforeContext: options.contextValue,
		afterContext: options.contextValue,
		pageSize: probeLimit,
	});
	if (!result.ok || result.value.regexFallbackError) return undefined;
	options.signal?.throwIfAborted();
	return formatFffGrepResult({ ...options, result: result.value, searchPathRelativeToCwd });
}

export function createGrepToolDefinition(
	cwd: string,
	options?: GrepToolOptions,
): ToolDefinition<typeof grepSchema, GrepToolDetails | undefined> {
	return traceToolCalls(buildGrepToolDefinition(cwd, options));
}

function buildGrepToolDefinition(
	cwd: string,
	options?: GrepToolOptions,
): ToolDefinition<typeof grepSchema, GrepToolDetails | undefined> {
	const search = resolveSearchToolRuntime(options);
	return {
		name: "grep",
		label: "grep",
		readOnly: true,
		description: `Search file contents for a regex or literal pattern; returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} matches (limit) or ${DEFAULT_MAX_BYTES / 1024}KB, and long lines to ${GREP_MAX_LINE_LENGTH} chars.${options?.readOperation ? " This bounded review reads only project .gitignore and .ignore rules; global ignore files are excluded. Partial results do not prove absence." : ""}`,
		promptSnippet: "Search file contents",
		neverDefer: true,
		parameters: grepSchema,
		async execute(
			toolCallId,
			{
				pattern,
				path: searchDir,
				glob,
				ignoreCase,
				literal,
				context,
				limit,
			}: {
				pattern: string;
				path?: string;
				glob?: string;
				ignoreCase?: boolean;
				literal?: boolean;
				context?: number;
				limit?: number;
			},
			signal?: AbortSignal,
			_onUpdate?,
			_ctx?,
		) {
			if (options?.readOperation) {
				if (options.operations) throw new Error("Bounded search requires the local filesystem adapter");
				const result = await boundedGrep(
					options.readOperation("grep", toolCallId, signal),
					resolveToCwd(searchDir || ".", cwd),
					{ pattern, glob, ignoreCase, literal, context, limit },
					cwd,
					options.excludeFile,
				);
				signal?.throwIfAborted();
				const truncation = truncateHead(result.text);
				const text = result.publish(truncation.content, truncation.truncated);
				return toolTextResult({ text, details: {} });
			}
			const searchPath = resolveToCwd(searchDir || ".", cwd);
			const ops = search.operations ?? defaultGrepOperations;
			let isDirectory: boolean;
			try {
				isDirectory = await awaitSearchRead(signal, () => ops.isDirectory(searchPath));
			} catch (error) {
				if (signal?.aborted) throw error;
				throw new Error(`Path not found: ${searchPath}`);
			}

			signal?.throwIfAborted();
			const contextValue = context && context > 0 ? context : 0;
			const effectiveLimit = Math.max(1, limit ?? DEFAULT_LIMIT);
			const formatPath = (filePath: string): string => {
				if (isDirectory) {
					const relative = path.relative(searchPath, filePath);
					if (relative && !relative.startsWith("..")) {
						return relative.replace(/\\/g, "/");
					}
				}
				return path.basename(filePath);
			};

			if (search.fffBackend) {
				const fffResult = await tryFffGrep({
					signal,
					backend: search.fffBackend,
					router: search.searchRouter,
					cwd,
					searchPath,
					pattern,
					glob,
					ignoreCase,
					literal,
					excludeFile: options?.excludeFile,
					contextValue,
					effectiveLimit,
					isDirectory,
					toolCallId,
					artifactStore: search.artifactStore,
					broadQueryTracker: search.broadQueryTracker,
					rawPath: searchDir,
				});
				signal?.throwIfAborted();
				if (fffResult) {
					return toolTextResult(fffResult);
				}
			}

			const fileCache = new Map<string, string[]>();
			const getFileLines = async (filePath: string): Promise<string[]> => {
				signal?.throwIfAborted();
				let lines = fileCache.get(filePath);
				if (!lines) {
					try {
						const content = await awaitSearchRead(signal, () => ops.readFile(filePath));
						lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
					} catch (error) {
						if (signal?.aborted) throw error;
						lines = [];
					}
					fileCache.set(filePath, lines);
				}
				signal?.throwIfAborted();
				return lines;
			};

			const args: string[] = ["--json", "--line-number", "--color=never", "--hidden"];
			if (ignoreCase) args.push("--ignore-case");
			if (literal) args.push("--fixed-strings");
			if (glob) args.push("--glob", glob);
			args.push("--", pattern, searchPath);

			let matchLimitReached = false;
			// Collect matches during streaming, then format them after rg exits.
			const matches: Array<{ filePath: string; lineNumber: number; lineText?: string }> = [];
			const { code, stderr } = await runManagedSearchTool(
				"rg",
				args,
				(line, stop) => {
					if (!line.trim() || matchLimitReached) return;
					let event: any;
					try {
						event = JSON.parse(line);
					} catch {
						return;
					}
					if (event?.type !== "match") return;
					const filePath = event.data?.path?.text;
					const lineNumber = event.data?.line_number;
					if (typeof filePath !== "string" || !filePath || !Number.isSafeInteger(lineNumber) || lineNumber < 1)
						return;
					if (isDirectory && options?.excludeFile?.(filePath)) return;
					if (matches.length + 1 > effectiveLimit) {
						matchLimitReached = true;
						stop();
						return;
					}
					const lineText = event.data?.lines?.text;
					matches.push({ filePath, lineNumber, lineText: typeof lineText === "string" ? lineText : undefined });
				},
				{ managedToolResolver: options?.managedToolResolver, signal },
			);

			signal?.throwIfAborted();
			if (!matchLimitReached && code !== 0 && code !== 1) {
				const errorMsg = stderr.trim() || `ripgrep exited with code ${code}`;
				throw new Error(errorMsg);
			}
			if (matches.length === 0) return toolTextResult({ text: "No matches found", details: {} });
			let linesTruncated = false;
			const outputLines: string[] = [];
			const fileGroups = new Map<string, string[]>();
			for (const { filePath, lineNumber, lineText } of matches) {
				const relativePath = formatPath(filePath);
				let group = fileGroups.get(relativePath);
				if (!group) {
					group = [];
					fileGroups.set(relativePath, group);
				}
				if (contextValue === 0 && lineText !== undefined) {
					const sanitized = lineText.replace(/\r\n/g, "\n").replace(/\r/g, "").replace(/\n$/, "");
					const { text, wasTruncated } = truncateLine(sanitized);
					if (wasTruncated) linesTruncated = true;
					group.push(`  ${lineNumber}: ${text}`);
					continue;
				}
				const lines = await getFileLines(filePath);
				if (!lines.length) {
					group.push(`  ${lineNumber}: (unable to read file)`);
					continue;
				}
				const start = contextValue > 0 ? Math.max(1, lineNumber - contextValue) : lineNumber;
				const end = contextValue > 0 ? Math.min(lines.length, lineNumber + contextValue) : lineNumber;
				for (let current = start; current <= end; current++) {
					const { text, wasTruncated } = truncateLine(lines[current - 1] ?? "");
					if (wasTruncated) linesTruncated = true;
					group.push(`  ${current}${current === lineNumber ? ":" : "-"} ${text}`);
				}
			}
			for (const [relativePath, lines] of fileGroups) {
				outputLines.push(`${relativePath}:`);
				let lastLine = "";
				for (const line of lines) {
					if (line === lastLine) continue;
					outputLines.push(line);
					lastLine = line;
				}
			}

			signal?.throwIfAborted();
			const rawOutput = outputLines.join("\n");
			const { text: output, details } = packSearchOutput({
				toolName: "grep",
				rawOutput,
				toolCallId,
				artifactStore: search.artifactStore,
				broadQueryTracker: search.broadQueryTracker,
				pattern,
				rawPath: searchDir,
				glob,
				limit: matchLimitReached ? effectiveLimit : false,
				linesTruncated,
			});
			return toolTextResult({ text: output, details });
		},
		renderCall: renderSearchCall("grep"),
		renderResult: renderSearchResult,
	};
}

export function createGrepTool(cwd: string, options?: GrepToolOptions): AgentTool<typeof grepSchema> {
	return wrapToolDefinition(createGrepToolDefinition(cwd, options));
}
