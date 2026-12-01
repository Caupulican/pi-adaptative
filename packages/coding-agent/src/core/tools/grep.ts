import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { spawn } from "child_process";
import path from "path";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { AgentTool } from "../../kernel/types.ts";
import {
	DEFAULT_MAX_BYTES,
	formatSize,
	GREP_MAX_LINE_LENGTH,
	truncateHead,
	truncateLine,
} from "../../kernel/utils/truncate.ts";
import type { Theme } from "../../presentation/theme-model.ts";
import { waitForChildProcessWithTermination } from "../../utils/child-process.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import {
	type BroadQueryTracker,
	broadQueryInvalidationNote,
	formatArtifactNotice,
	normalizeBroadQueryKey,
	packToolOutput,
} from "../context/tool-output-packer.ts";
import type { ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import { boundedGrep } from "./bounded-local-search.ts";
import {
	type FffGrepMatch,
	type FffGrepResult,
	type FffSearchBackend,
	hasGitignoreInTree,
	resolveRoutedFffFinder,
} from "./fff-search-backend.ts";
import { type ManagedSearchToolOptions, resolveManagedSearchTool } from "./managed-search-tool.ts";
import { resolveToCwd } from "./path-utils.ts";
import { traceToolCalls } from "./read.ts";
import { boundReadResult, type ReadOperationFactory } from "./read-operation-context.ts";
import {
	formatCollapsibleToolResult,
	invalidArgText,
	renderTextComponent,
	shortenPath,
	str,
	toolTextResult,
} from "./render-utils.ts";
import { type GrepOperations, type GrepToolDetails, grepSchema } from "./schemas/grep.ts";
import type { SearchRouter } from "./search-router.ts";
import { resolveSearchToolRuntime, withSearchSubprocessSlot } from "./search-tool-runtime.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const DEFAULT_LIMIT = 100;
const GREP_PROCESS_TIMEOUT_MS = 5 * 60_000;
const GREP_PROCESS_KILL_GRACE_MS = 1_000;

const defaultGrepOperations: GrepOperations = {
	isDirectory: async (p) => (await fsStat(p)).isDirectory(),
	readFile: (p) => fsReadFile(p, "utf-8"),
};

export interface GrepToolOptions extends ManagedSearchToolOptions {
	readOperation?: ReadOperationFactory;
	/** Custom operations for grep. Default: local filesystem plus routed FFF/rg search */
	operations?: GrepOperations;
	/** FFF backend for resident indexed search. Set false to force ripgrep fallback. */
	fff?: FffSearchBackend | false;
	/** Pure router that selects FFF or rg from request filters and environment facts. */
	searchRouter?: SearchRouter;
	/**
	 * Opt-in artifact store for first-capture-then-bound output packing (Phase 3). When
	 * omitted (the default), behavior is byte-for-byte unchanged from before this option
	 * existed: output is truncated the same way, just never artifact-backed.
	 */
	artifactStore?: ArtifactStore;
	/** Opt-in tracker for repeated-broad-query "do not repeat" signals. Also default-off. */
	broadQueryTracker?: BroadQueryTracker;
	/**
	 * Files a directory search skips (absolute path in, true to skip), applied before the match limit so a skipped
	 * file uses none of it. A file named as the search path is searched regardless; its caller judges that read.
	 */
	excludeFile?: (absolutePath: string) => boolean;
}

function formatGrepCall(
	args: { pattern: string; path?: string; glob?: string; limit?: number } | undefined,
	theme: Theme,
	cwd: string,
): string {
	const pattern = str(args?.pattern);
	const rawPath = str(args?.path);
	const path = rawPath !== null ? shortenPath(rawPath || ".", cwd) : null;
	const glob = str(args?.glob);
	const limit = args?.limit;
	const invalidArg = invalidArgText(theme);
	let text =
		theme.fg("toolTitle", theme.bold("grep")) +
		" " +
		(pattern === null ? invalidArg : theme.fg("accent", `/${pattern || ""}/`)) +
		theme.fg("toolOutput", ` in ${path === null ? invalidArg : path}`);
	if (glob) text += theme.fg("toolOutput", ` (${glob})`);
	if (limit !== undefined) text += theme.fg("toolOutput", ` limit ${limit}`);
	return text;
}

function formatGrepResult(
	result: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: GrepToolDetails;
	},
	options: ToolRenderResultOptions,
	theme: Theme,
	showImages: boolean,
): string {
	return formatCollapsibleToolResult({
		result,
		options,
		theme,
		showImages,
		collapsedLineLimit: 15,
		warnings: (details) => {
			const warnings: string[] = [];
			if (details?.matchLimitReached) warnings.push(`${details.matchLimitReached} matches limit`);
			if (details?.truncation?.truncated) {
				warnings.push(`${formatSize(details.truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit`);
			}
			if (details?.linesTruncated) warnings.push("some lines truncated");
			return warnings;
		},
	});
}

function globConstraintForFff(glob: string | undefined): string {
	if (!glob) return "";
	if (glob.includes("/") || glob.startsWith("**/")) return glob;
	return `**/${glob}`;
}

function fffGrepQuery(options: {
	pattern: string;
	glob?: string;
	isDirectory: boolean;
	searchPathRelativeToCwd: string;
}): string | undefined {
	const parts: string[] = [];
	if (options.searchPathRelativeToCwd) {
		parts.push(options.isDirectory ? `${options.searchPathRelativeToCwd}/` : options.searchPathRelativeToCwd);
	}
	parts.push(globConstraintForFff(options.glob));
	parts.push(options.pattern);
	return parts.filter(Boolean).join(" ");
}

function fffDisplayPath(
	match: FffGrepMatch,
	options: { isDirectory: boolean; searchPathRelativeToCwd: string },
): string | undefined {
	const relativePath = match.relativePath.replaceAll("\\", "/");
	if (!options.searchPathRelativeToCwd) return relativePath;
	if (!options.isDirectory) {
		return relativePath === options.searchPathRelativeToCwd ? path.posix.basename(relativePath) : undefined;
	}
	const prefix = `${options.searchPathRelativeToCwd}/`;
	if (!relativePath.startsWith(prefix)) return undefined;
	return relativePath.slice(prefix.length);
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
function packGrepOutput(options: {
	rawOutput: string;
	toolCallId: string;
	artifactStore?: ArtifactStore;
	broadQueryTracker?: BroadQueryTracker;
	pattern: string;
	rawPath?: string;
	glob?: string;
	matchLimitReached: number | false;
	linesTruncated: boolean;
}): { text: string; details: GrepToolDetails } {
	const packed = packToolOutput(
		{
			toolName: "grep",
			path: options.rawPath,
			rawContent: options.rawOutput,
			// No line limit here because the match limit already caps rows; only the byte
			// cap should apply, matching the pre-Slice-B truncateHead call exactly.
			truncation: { maxLines: Number.MAX_SAFE_INTEGER },
		},
		options.artifactStore,
		options.toolCallId,
	);
	let output = packed.content;
	const details: GrepToolDetails = {};

	const notices: string[] = [];
	if (packed.artifactId) {
		notices.push(formatArtifactNotice(packed.artifactId));
		details.artifactId = packed.artifactId;
	}
	if (options.matchLimitReached) {
		notices.push(
			`${options.matchLimitReached} matches limit reached. Use limit=${options.matchLimitReached * 2} for more, or refine pattern`,
		);
		details.matchLimitReached = options.matchLimitReached;
		harnessLog.warn("tools", "grep matches were limited", { limit: options.matchLimitReached });
	}
	if (packed.truncation.truncated) {
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
		// Drop the duplicated bounded-preview text: it's already in the message's own
		// content, and re-including it here can push `details` past
		// MAX_RETAINED_TOOL_RESULT_DETAILS_BYTES (message-retention.ts), which replaces
		// the *entire* details object with a stub -- silently losing artifactId and every
		// other field alongside it. This is load-bearing beyond just the retention budget:
		// context-pipeline.ts's _releaseGcPackedArtifactReferences() reads artifactId back off
		// this same canonical message at eviction time (potentially many turns later), so
		// keeping `details` small here is what keeps that holder hand-off/release path working at
		// all. If this field ever grows a large addition again, verify that artifactId survives
		// compactToolResultDetailsForRetention, not just the details size.
		details.truncation = { ...packed.truncation, content: "" };
	}
	if (options.linesTruncated) {
		notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
		details.linesTruncated = true;
	}
	if (options.matchLimitReached || packed.truncation.truncated) {
		const note = broadQueryInvalidationNote(
			options.broadQueryTracker,
			normalizeBroadQueryKey({
				toolName: "grep",
				pattern: options.pattern,
				path: options.rawPath,
				glob: options.glob,
			}),
			`grep "${options.pattern}" in ${options.rawPath ?? "."}`,
		);
		if (note) {
			notices.push(note);
			details.invalidationCandidate = true;
		}
	}
	if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
	return { text: output, details };
}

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
		const displayPath = fffDisplayPath(match, options);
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
	return packGrepOutput({
		rawOutput,
		toolCallId: options.toolCallId,
		artifactStore: options.artifactStore,
		broadQueryTracker: options.broadQueryTracker,
		pattern: options.pattern,
		rawPath: options.rawPath,
		glob: options.glob,
		matchLimitReached: resultLimitReached ? options.effectiveLimit : false,
		linesTruncated: linesTruncated.value,
	});
}

export async function tryFffGrep(options: {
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
	const routed = await resolveRoutedFffFinder({
		backend: options.backend,
		router: options.router,
		tool: "grep",
		cwd: options.cwd,
		searchPath: options.searchPath,
		glob: Boolean(options.glob),
		ignoreCase: Boolean(options.ignoreCase),
		limit: options.effectiveLimit,
		readGitignoreInTree: () => (options.isDirectory ? hasGitignoreInTree(options.searchPath) : false),
	});
	if (!routed) return undefined;
	const { finder, searchPathRelativeToCwd } = routed;

	const query = fffGrepQuery({
		pattern: options.pattern,
		glob: options.glob,
		isDirectory: options.isDirectory,
		searchPathRelativeToCwd,
	});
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
	return formatFffGrepResult({
		result: result.value,
		cwd: options.cwd,
		excludeFile: options.excludeFile,
		isDirectory: options.isDirectory,
		searchPathRelativeToCwd,
		effectiveLimit: options.effectiveLimit,
		contextValue: options.contextValue,
		toolCallId: options.toolCallId,
		artifactStore: options.artifactStore,
		broadQueryTracker: options.broadQueryTracker,
		pattern: options.pattern,
		rawPath: options.rawPath,
		glob: options.glob,
	});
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
				const truncation = truncateHead(result.text);
				const bounded = boundReadResult(
					truncation.content +
						(result.partial || truncation.truncated ? "\n[Partial search: work or result limit reached]" : ""),
				);
				const text = bounded.text;
				result.publish(text, bounded.truncated || truncation.truncated);
				return toolTextResult({ text, details: {} });
			}
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}
				let settled = false;
				const settle = (fn: () => void) => {
					if (!settled) {
						settled = true;
						fn();
					}
				};

				(async () => {
					try {
						const searchPath = resolveToCwd(searchDir || ".", cwd);
						const ops = search.operations ?? defaultGrepOperations;
						let isDirectory: boolean;
						try {
							isDirectory = await ops.isDirectory(searchPath);
						} catch {
							settle(() => reject(new Error(`Path not found: ${searchPath}`)));
							return;
						}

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

						if (!search.operations && search.fffBackend) {
							const fffResult = await tryFffGrep({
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
							if (fffResult) {
								settle(() => resolve(toolTextResult(fffResult)));
								return;
							}
						}

						const rgPath = await resolveManagedSearchTool("rg", options?.managedToolResolver);
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}

						const fileCache = new Map<string, string[]>();
						const getFileLines = async (filePath: string): Promise<string[]> => {
							let lines = fileCache.get(filePath);
							if (!lines) {
								try {
									const content = await ops.readFile(filePath);
									lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
								} catch {
									lines = [];
								}
								fileCache.set(filePath, lines);
							}
							return lines;
						};

						const args: string[] = ["--json", "--line-number", "--color=never", "--hidden"];
						if (ignoreCase) args.push("--ignore-case");
						if (literal) args.push("--fixed-strings");
						if (glob) args.push("--glob", glob);
						args.push("--", pattern, searchPath);

						const { terminal, code, stderr, matchCount, matchLimitReached, aborted, killedDueToLimit, matches } =
							await withSearchSubprocessSlot(async () => {
								const child = spawn(rgPath, args, {
									detached: process.platform !== "win32",
									stdio: ["ignore", "pipe", "pipe"],
								});
								const rl = createInterface({ input: child.stdout });
								let stderr = "";
								let matchCount = 0;
								let matchLimitReached = false;
								let aborted = false;
								let killedDueToLimit = false;

								const terminationController = new AbortController();
								const cleanup = () => {
									rl.close();
									signal?.removeEventListener("abort", onAbort);
								};
								const stopChild = (dueToLimit = false) => {
									if (dueToLimit) killedDueToLimit = true;
									terminationController.abort();
								};
								const onAbort = () => {
									aborted = true;
									stopChild();
								};
								if (signal?.aborted) onAbort();
								else signal?.addEventListener("abort", onAbort, { once: true });
								child.stderr?.on("data", (chunk) => {
									stderr += chunk.toString();
								});

								// Collect matches during streaming, then format them after rg exits.
								const matches: Array<{ filePath: string; lineNumber: number; lineText?: string }> = [];
								rl.on("line", (line) => {
									if (!line.trim() || matchLimitReached) return;
									let event: any;
									try {
										event = JSON.parse(line);
									} catch {
										return;
									}
									if (event.type === "match") {
										const filePath = event.data?.path?.text;
										if (isDirectory && typeof filePath === "string" && options?.excludeFile?.(filePath))
											return;
										matchCount++;
										if (matchCount > effectiveLimit) {
											matchLimitReached = true;
											stopChild(true);
											return;
										}
										const lineNumber = event.data?.line_number;
										const lineText = event.data?.lines?.text;
										if (filePath && typeof lineNumber === "number")
											matches.push({ filePath, lineNumber, lineText });
									}
								});

								const terminal = await waitForChildProcessWithTermination(child, {
									signal: terminationController.signal,
									timeoutMs: GREP_PROCESS_TIMEOUT_MS,
									killGraceMs: GREP_PROCESS_KILL_GRACE_MS,
								}).finally(cleanup);
								return {
									terminal,
									code: terminal.code,
									stderr,
									matchCount,
									matchLimitReached,
									aborted,
									killedDueToLimit,
									matches,
								};
							}, signal);

						if (terminal.reason === "timeout") {
							settle(() => reject(new Error(`ripgrep timed out after ${GREP_PROCESS_TIMEOUT_MS}ms`)));
							return;
						}
						if (aborted || signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						if (!killedDueToLimit && code !== 0 && code !== 1) {
							const errorMsg = stderr.trim() || `ripgrep exited with code ${code}`;
							settle(() => reject(new Error(errorMsg)));
							return;
						}
						if (matchCount === 0) {
							settle(() =>
								resolve({ content: [{ type: "text", text: "No matches found" }], details: undefined }),
							);
							return;
						}

						let linesTruncated = false;
						const outputLines: string[] = [];
						const formatBlock = async (filePath: string, lineNumber: number): Promise<string[]> => {
							const relativePath = formatPath(filePath);
							const lines = await getFileLines(filePath);
							if (!lines.length) return [`${relativePath}:${lineNumber}: (unable to read file)`];
							const block: string[] = [];
							const start = contextValue > 0 ? Math.max(1, lineNumber - contextValue) : lineNumber;
							const end = contextValue > 0 ? Math.min(lines.length, lineNumber + contextValue) : lineNumber;
							for (let current = start; current <= end; current++) {
								const lineText = lines[current - 1] ?? "";
								const sanitized = lineText.replace(/\r/g, "");
								const isMatchLine = current === lineNumber;
								// Truncate long lines so grep output stays compact.
								const { text: truncatedText, wasTruncated } = truncateLine(sanitized);
								if (wasTruncated) linesTruncated = true;
								if (isMatchLine) block.push(`${relativePath}:${current}: ${truncatedText}`);
								else block.push(`${relativePath}-${current}- ${truncatedText}`);
							}
							return block;
						};

						// Format matches after streaming finishes so custom readFile() backends can be async.
						const fileGroups = new Map<string, string[]>();
						for (const match of matches) {
							const relativePath = formatPath(match.filePath);
							if (!fileGroups.has(relativePath)) {
								fileGroups.set(relativePath, []);
							}
							const group = fileGroups.get(relativePath)!;

							if (contextValue === 0 && match.lineText !== undefined) {
								const sanitized = match.lineText.replace(/\r\n/g, "\n").replace(/\r/g, "").replace(/\n$/, "");
								const { text: truncatedText, wasTruncated } = truncateLine(sanitized);
								if (wasTruncated) linesTruncated = true;
								group.push(`  ${match.lineNumber}: ${truncatedText}`);
							} else {
								const block = await formatBlock(match.filePath, match.lineNumber);
								for (const line of block) {
									if (line.startsWith(`${relativePath}:`)) {
										group.push(`  ${line.slice(relativePath.length + 1)}`);
									} else if (line.startsWith(`${relativePath}-`)) {
										group.push(`  ${line.slice(relativePath.length + 1)}`);
									} else {
										group.push(`  ${line}`);
									}
								}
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

						const rawOutput = outputLines.join("\n");
						// Measure -> pack (artifact-backed if oversized and a store was provided) -> notices.
						// There is no line limit here because the match limit already capped rows.
						const { text: output, details } = packGrepOutput({
							rawOutput,
							toolCallId,
							artifactStore: search.artifactStore,
							broadQueryTracker: search.broadQueryTracker,
							pattern,
							rawPath: searchDir,
							glob,
							matchLimitReached: matchLimitReached ? effectiveLimit : false,
							linesTruncated,
						});
						settle(() => resolve(toolTextResult({ text: output, details })));
					} catch (err) {
						settle(() => reject(err as Error));
					}
				})();
			});
		},
		renderCall(args, theme, context) {
			return renderTextComponent(context.lastComponent, formatGrepCall(args, theme, context.cwd));
		},
		renderResult(result, options, theme, context) {
			return renderTextComponent(
				context.lastComponent,
				formatGrepResult(result as Parameters<typeof formatGrepResult>[0], options, theme, context.showImages),
			);
		},
	};
}

export function createGrepTool(cwd: string, options?: GrepToolOptions): AgentTool<typeof grepSchema> {
	return wrapToolDefinition(createGrepToolDefinition(cwd, options));
}
