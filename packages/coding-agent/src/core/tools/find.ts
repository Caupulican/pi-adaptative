import { createInterface } from "node:readline";
import { spawn } from "child_process";
import { minimatch } from "minimatch";
import path from "path";
import { getAgentDir } from "../../config.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { AgentTool } from "../../kernel/index.ts";
import { DEFAULT_MAX_BYTES, formatSize } from "../../kernel/utils/truncate.ts";
import type { Theme } from "../../presentation/theme-model.ts";
import { waitForChildProcessWithTermination } from "../../utils/child-process.ts";
import { getPrivateLaneDeniedPaths } from "../autonomy/lane-private-paths.ts";
import { isPathWithinScope, safeRealpathSync } from "../autonomy/path-scope.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import {
	type BroadQueryTracker,
	broadQueryInvalidationNote,
	formatArtifactNotice,
	normalizeBroadQueryKey,
	packToolOutput,
} from "../context/tool-output-packer.ts";
import type { ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import { boundedFind } from "./bounded-local-search.ts";
import {
	type FffSearchBackend,
	type FffSearchResult,
	hasGitignoreInTree,
	resolveRoutedFffFinder,
} from "./fff-search-backend.ts";
import { type ManagedSearchToolOptions, resolveManagedSearchTool } from "./managed-search-tool.ts";
import { pathExists, resolveToCwd } from "./path-utils.ts";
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
import { type FindOperations, type FindToolDetails, findSchema } from "./schemas/find.ts";
import type { SearchRouter } from "./search-router.ts";
import { resolveSearchToolRuntime, withSearchSubprocessSlot } from "./search-tool-runtime.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

function toPosixPath(value: string): string {
	return value.replaceAll("\\", "/");
}

function strictlyBelowRelativePaths(root: string, target: string, resolveLinks: boolean): string[] {
	const pairs: Array<[string, string]> = [[path.resolve(root), path.resolve(target)]];
	if (resolveLinks) {
		try {
			pairs.push([safeRealpathSync(root), safeRealpathSync(target)]);
		} catch {
			// Broken symlink cycles fall back to lexical resolution.
		}
	}
	const out: string[] = [];
	for (const [base, child] of pairs) {
		const rawRel = path.relative(base, child);
		if (
			!rawRel ||
			rawRel === "." ||
			rawRel === ".." ||
			rawRel.startsWith(`..${path.sep}`) ||
			path.isAbsolute(rawRel)
		) {
			continue;
		}
		out.push(toPosixPath(rawRel));
	}
	return out;
}

function excludedHarnessRelativePaths(cwd: string, searchPath: string, resolveLinks: boolean): string[] {
	const agentDir = path.resolve(getAgentDir());
	const privateWithinAgentDir = getPrivateLaneDeniedPaths(cwd, agentDir).filter((entry) =>
		isPathWithinScope(entry, agentDir),
	);
	const candidates = new Set<string>();
	for (const target of [agentDir, ...privateWithinAgentDir]) {
		for (const rel of strictlyBelowRelativePaths(searchPath, target, resolveLinks)) {
			candidates.add(rel);
		}
	}
	const sorted = [...candidates].sort((a, b) => a.length - b.length || a.localeCompare(b));
	const collapsed: string[] = [];
	for (const rel of sorted) {
		if (collapsed.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) continue;
		collapsed.push(rel);
	}
	return collapsed;
}

function isExcludedRelativePath(relativePath: string, excludedRelPaths: readonly string[]): boolean {
	if (excludedRelPaths.length === 0) return false;
	const clean = relativePath.replace(/\/+$/, "");
	return excludedRelPaths.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`));
}

const DEFAULT_LIMIT = 1000;
const FIND_PROCESS_TIMEOUT_MS = 5 * 60_000;
const FIND_PROCESS_KILL_GRACE_MS = 1_000;

const defaultFindOperations: FindOperations = {
	exists: pathExists,
	// This is a placeholder. Actual fd execution happens in execute() when no custom glob is provided.
	glob: () => [],
};

export interface FindToolOptions extends ManagedSearchToolOptions {
	readOperation?: ReadOperationFactory;
	/** Custom operations for find. Default: local filesystem plus routed FFF/fd search */
	operations?: FindOperations;
	/** FFF backend for resident indexed search. Set false to force fd fallback. */
	fff?: FffSearchBackend | false;
	/** Pure router that selects FFF or fd from request filters and environment facts. */
	searchRouter?: SearchRouter;
	/**
	 * Opt-in artifact store for first-capture-then-bound output packing (Phase 3). When
	 * omitted (the default), behavior is byte-for-byte unchanged from before this option
	 * existed: output is truncated the same way, just never artifact-backed.
	 */
	artifactStore?: ArtifactStore;
	/** Opt-in tracker for repeated-broad-query "do not repeat" signals. Also default-off. */
	broadQueryTracker?: BroadQueryTracker;
}

function formatFindCall(
	args: { pattern: string; path?: string; limit?: number } | undefined,
	theme: Theme,
	cwd: string,
): string {
	const pattern = str(args?.pattern);
	const rawPath = str(args?.path);
	const path = rawPath !== null ? shortenPath(rawPath || ".", cwd) : null;
	const limit = args?.limit;
	const invalidArg = invalidArgText(theme);
	let text =
		theme.fg("toolTitle", theme.bold("find")) +
		" " +
		(pattern === null ? invalidArg : theme.fg("accent", pattern || "")) +
		theme.fg("toolOutput", ` in ${path === null ? invalidArg : path}`);
	if (limit !== undefined) {
		text += theme.fg("toolOutput", ` (limit ${limit})`);
	}
	return text;
}

function formatFindResult(
	result: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: FindToolDetails;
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
		collapsedLineLimit: 20,
		warnings: (details) => {
			const warnings: string[] = [];
			if (details?.resultLimitReached) warnings.push(`${details.resultLimitReached} results limit`);
			if (details?.truncation?.truncated) {
				warnings.push(`${formatSize(details.truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit`);
			}
			return warnings;
		},
	});
}

function hasGlobSyntax(pattern: string): boolean {
	return pattern === "." || /[*?[{]/.test(pattern);
}

function fffQueryParts(parts: string[]): string {
	return parts.filter(Boolean).join(" ");
}

function toSearchRelative(repoRelativePath: string, searchPathRelativeToCwd: string): string | undefined {
	if (!searchPathRelativeToCwd) return repoRelativePath;
	const prefix = `${searchPathRelativeToCwd}/`;
	if (!repoRelativePath.startsWith(prefix)) return undefined;
	return repoRelativePath.slice(prefix.length);
}

function fffGlobPattern(pattern: string, searchPathRelativeToCwd: string): string {
	const effectivePattern = pattern === "." ? "**/*" : pattern;
	if (!searchPathRelativeToCwd) {
		if (effectivePattern.includes("/") || effectivePattern.startsWith("**/")) return effectivePattern;
		return `**/${effectivePattern}`;
	}
	if (effectivePattern === "**" || effectivePattern === "**/*") return `${searchPathRelativeToCwd}/**/*`;
	if (effectivePattern.includes("/")) return `${searchPathRelativeToCwd}/${effectivePattern}`;
	return `${searchPathRelativeToCwd}/**/${effectivePattern}`;
}

interface FindPackingOptions {
	toolCallId: string;
	artifactStore?: ArtifactStore;
	broadQueryTracker?: BroadQueryTracker;
	pattern: string;
	rawPath?: string;
}

function fffSearchOutput(
	result: FffSearchResult,
	searchPathRelativeToCwd: string,
	effectiveLimit: number,
	packing: FindPackingOptions,
	excludedRelPaths: readonly string[],
	probeLimit: number,
) {
	let droppedExcluded = false;
	const relativized = result.items
		.map((item) => toSearchRelative(toPosixPath(item.relativePath), searchPathRelativeToCwd))
		.filter((item): item is string => {
			if (!item) return false;
			if (isExcludedRelativePath(item, excludedRelPaths)) {
				droppedExcluded = true;
				return false;
			}
			return true;
		});
	if (droppedExcluded && result.items.length >= probeLimit) return undefined;
	return formatFindResults(relativized, effectiveLimit, packing);
}

export async function tryFffFind(options: {
	backend: FffSearchBackend;
	router: SearchRouter;
	cwd: string;
	searchPath: string;
	pattern: string;
	ignoreCase?: boolean;
	effectiveLimit: number;
	toolCallId: string;
	artifactStore?: ArtifactStore;
	broadQueryTracker?: BroadQueryTracker;
	rawPath?: string;
}): Promise<{ text: string; details: FindToolDetails } | undefined> {
	if (!(await pathExists(options.searchPath))) return undefined;
	const glob = hasGlobSyntax(options.pattern);
	const routed = await resolveRoutedFffFinder({
		backend: options.backend,
		router: options.router,
		tool: "find",
		cwd: options.cwd,
		searchPath: options.searchPath,
		glob,
		ignoreCase: Boolean(options.ignoreCase),
		limit: options.effectiveLimit,
		readGitignoreInTree: () => hasGitignoreInTree(options.searchPath),
	});
	if (!routed) return undefined;
	const { finder, searchPathRelativeToCwd } = routed;
	const excludedRelPaths = excludedHarnessRelativePaths(options.cwd, options.searchPath, true);

	const packing: FindPackingOptions = {
		toolCallId: options.toolCallId,
		artifactStore: options.artifactStore,
		broadQueryTracker: options.broadQueryTracker,
		pattern: options.pattern,
		rawPath: options.rawPath,
	};

	const probeLimit = options.effectiveLimit + 1;
	if (glob) {
		const result = finder.glob(fffGlobPattern(options.pattern, searchPathRelativeToCwd), {
			pageSize: probeLimit,
		});
		return result.ok
			? fffSearchOutput(
					result.value,
					searchPathRelativeToCwd,
					options.effectiveLimit,
					packing,
					excludedRelPaths,
					probeLimit,
				)
			: undefined;
	}

	const pathConstraint = searchPathRelativeToCwd ? `${searchPathRelativeToCwd}/` : "";
	const result = finder.fileSearch(fffQueryParts([pathConstraint, options.pattern]), {
		pageSize: probeLimit,
	});
	return result.ok
		? fffSearchOutput(
				result.value,
				searchPathRelativeToCwd,
				options.effectiveLimit,
				packing,
				excludedRelPaths,
				probeLimit,
			)
		: undefined;
}

function formatFindResults(
	relativized: string[],
	effectiveLimit: number,
	packing: FindPackingOptions,
): { text: string; details: FindToolDetails } {
	if (relativized.length === 0) {
		return { text: "No files found matching pattern", details: {} };
	}

	const resultLimitReached = relativized.length > effectiveLimit;
	const displayedResults = resultLimitReached ? relativized.slice(0, effectiveLimit) : relativized;
	const dirGroups = new Map<string, string[]>();
	const extCounts = new Map<string, number>();

	for (const p of displayedResults) {
		const dir = path.posix.dirname(p);
		const base = path.posix.basename(p);
		const dirKey = dir === "." ? "./" : `${dir}/`;
		if (!dirGroups.has(dirKey)) {
			dirGroups.set(dirKey, []);
		}
		dirGroups.get(dirKey)!.push(base);

		const ext = path.posix.extname(p).toLowerCase() || "(no extension)";
		extCounts.set(ext, (extCounts.get(ext) || 0) + 1);
	}

	const sortedDirs = Array.from(dirGroups.keys()).sort((a, b) => a.localeCompare(b));
	const formattedLines: string[] = [];
	for (const dir of sortedDirs) {
		formattedLines.push(dir);
		const files = dirGroups.get(dir)!;
		files.sort((a, b) => a.localeCompare(b));
		for (const file of files) {
			formattedLines.push(`  ${file}`);
		}
	}

	const extSummaryParts = Array.from(extCounts.entries())
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(([ext, count]) => `${ext}: ${count}`);
	const extSummary = `Extensions: ${extSummaryParts.join(", ")}`;

	const rawOutput = formattedLines.join("\n");
	// Measure -> pack (artifact-backed if oversized and a store was provided) -> notices.
	const packed = packToolOutput(
		{
			toolName: "find",
			path: packing.rawPath,
			rawContent: rawOutput,
			// No line limit here because the result limit already caps rows; only the byte
			// cap should apply, matching the pre-Slice-B truncateHead call exactly.
			truncation: { maxLines: Number.MAX_SAFE_INTEGER },
		},
		packing.artifactStore,
		packing.toolCallId,
	);
	let resultOutput = packed.content;
	const details: FindToolDetails = {};
	const notices: string[] = [];
	if (packed.artifactId) {
		notices.push(formatArtifactNotice(packed.artifactId));
		details.artifactId = packed.artifactId;
	}
	if (resultLimitReached) {
		notices.push(
			`${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or narrow path/pattern`,
		);
		details.resultLimitReached = effectiveLimit;
		harnessLog.warn("tools", "find results were limited", { limit: effectiveLimit });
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
	if (resultLimitReached || packed.truncation.truncated) {
		const note = broadQueryInvalidationNote(
			packing.broadQueryTracker,
			normalizeBroadQueryKey({ toolName: "find", pattern: packing.pattern, path: packing.rawPath }),
			`find "${packing.pattern}" in ${packing.rawPath ?? "."}`,
		);
		if (note) {
			notices.push(note);
			details.invalidationCandidate = true;
		}
	}
	if (displayedResults.length > 0) {
		resultOutput += `\n\n[Summary - ${extSummary}]`;
	}
	if (notices.length > 0) {
		resultOutput += `\n\n[${notices.join(". ")}]`;
	}
	return { text: resultOutput, details };
}

export function createFindToolDefinition(
	cwd: string,
	options?: FindToolOptions,
): ToolDefinition<typeof findSchema, FindToolDetails | undefined> {
	return traceToolCalls(buildFindToolDefinition(cwd, options));
}

function buildFindToolDefinition(
	cwd: string,
	options?: FindToolOptions,
): ToolDefinition<typeof findSchema, FindToolDetails | undefined> {
	const search = resolveSearchToolRuntime(options);
	return {
		name: "find",
		label: "find",
		readOnly: true,
		description: `Search for files by glob pattern; returns paths relative to the search directory. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} results (limit) or ${DEFAULT_MAX_BYTES / 1024}KB.${options?.readOperation ? " This bounded review reads only project .gitignore, .ignore and .fdignore rules; global ignore files are excluded. Partial results do not prove absence." : ""}`,
		promptSnippet: "Find files by glob",
		neverDefer: true,
		parameters: findSchema,
		async execute(
			toolCallId,
			{
				pattern,
				path: searchDir,
				limit,
				ignoreCase,
			}: { pattern: string; path?: string; limit?: number; ignoreCase?: boolean },
			signal?: AbortSignal,
			_onUpdate?,
			_ctx?,
		) {
			if (options?.readOperation) {
				if (options.operations) throw new Error("Bounded search requires the local filesystem adapter");
				const result = await boundedFind(
					options.readOperation("find", toolCallId, signal),
					resolveToCwd(searchDir || ".", cwd),
					{ pattern, limit, ignoreCase },
					cwd,
				);
				const formatted = formatFindResults(result.paths, limit ?? DEFAULT_LIMIT, {
					toolCallId,
					rawPath: searchDir,
					pattern,
				});
				const bounded = boundReadResult(
					formatted.text + (result.partial ? "\n[Partial search: work or result limit reached]" : ""),
				);
				const text = bounded.text;
				result.publish(text, bounded.truncated || formatted.details?.truncation?.truncated);
				return toolTextResult({ text, details: formatted.details });
			}
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}

				let settled = false;
				let stopChild: (() => void) | undefined;
				const settle = (fn: () => void) => {
					if (settled) return;
					settled = true;
					signal?.removeEventListener("abort", onAbort);
					stopChild = undefined;
					fn();
				};
				const onAbort = () => {
					stopChild?.();
					settle(() => reject(new Error("Operation aborted")));
				};
				signal?.addEventListener("abort", onAbort, { once: true });

				(async () => {
					try {
						const searchPath = resolveToCwd(searchDir || ".", cwd);
						const effectiveLimit = limit ?? DEFAULT_LIMIT;
						const probeLimit = effectiveLimit + 1;
						const ops = search.operations ?? defaultFindOperations;
						const excludedRelPaths = excludedHarnessRelativePaths(cwd, searchPath, !search.operations);

						let effectivePattern = pattern;
						if (pattern === ".") {
							effectivePattern = "**/*";
						}

						if (!search.operations && search.fffBackend) {
							const fffResult = await tryFffFind({
								backend: search.fffBackend,
								router: search.searchRouter,
								cwd,
								searchPath,
								pattern: effectivePattern,
								ignoreCase,
								effectiveLimit,
								toolCallId,
								artifactStore: search.artifactStore,
								broadQueryTracker: search.broadQueryTracker,
								rawPath: searchDir,
							});
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							if (fffResult) {
								settle(() => resolve(toolTextResult(fffResult)));
								return;
							}
						}

						// If custom operations provide glob(), use that instead of fd.
						if (search.operations?.glob) {
							if (!(await ops.exists(searchPath))) {
								settle(() => reject(new Error(`Path not found: ${searchPath}`)));
								return;
							}
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}
							const results = await ops.glob(effectivePattern, searchPath, {
								ignore: [
									"**/node_modules/**",
									"**/.git/**",
									...excludedRelPaths.flatMap((rel) => [rel, `${rel}/**`]),
								],
								limit: probeLimit,
							});
							if (signal?.aborted) {
								settle(() => reject(new Error("Operation aborted")));
								return;
							}

							// Relativize paths against the search root for stable output.
							const relativized = results
								.map((p) => {
									if (p.startsWith(searchPath)) return toPosixPath(p.slice(searchPath.length + 1));
									return toPosixPath(path.relative(searchPath, p));
								})
								.filter((p) => !isExcludedRelativePath(p, excludedRelPaths));

							const formatted = formatFindResults(relativized, effectiveLimit, {
								toolCallId,
								artifactStore: search.artifactStore,
								broadQueryTracker: search.broadQueryTracker,
								pattern: effectivePattern,
								rawPath: searchDir,
							});
							settle(() => resolve(toolTextResult(formatted)));
							return;
						}

						// Default implementation uses fd.
						const fdPath = await resolveManagedSearchTool("fd", options?.managedToolResolver);
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						// Build fd arguments. --no-require-git makes fd apply hierarchical .gitignore
						// semantics whether or not the search path is inside a git repository, without
						// leaking sibling-directory rules the way --ignore-file (a global source) would.
						const portablePathGlob = process.platform === "win32" && effectivePattern.includes("/");
						const args: string[] = ["--color=never", "--hidden", "--no-require-git"];
						for (const rel of excludedRelPaths) {
							args.push("--exclude", rel.includes("/") ? rel : `/${rel}`);
						}
						if (!portablePathGlob) {
							args.push("--glob", "--max-results", String(probeLimit));
						}
						if (ignoreCase) {
							args.push("--ignore-case");
						}

						// fd's Windows full-path glob matcher compares slash-based glob regexes with
						// native backslash paths, so path globs can return no matches. On Windows,
						// retain fd's traversal and .gitignore semantics, then apply the portable glob
						// to normalized relative paths while streaming. Other platforms keep fd's
						// native bounded full-path matching.
						let finalPattern = effectivePattern;
						if (!portablePathGlob && effectivePattern.includes("/")) {
							args.push("--full-path");
							if (
								!effectivePattern.startsWith("/") &&
								!effectivePattern.startsWith("**/") &&
								effectivePattern !== "**"
							) {
								finalPattern = `**/${effectivePattern}`;
							}
						}
						args.push("--", portablePathGlob ? "" : finalPattern, searchPath);

						const { terminal, stderr, sawOutput, portableLimitReached, relativized } =
							await withSearchSubprocessSlot(async () => {
								const child = spawn(fdPath, args, {
									detached: process.platform !== "win32",
									stdio: ["ignore", "pipe", "pipe"],
								});
								const rl = createInterface({ input: child.stdout });
								let stderr = "";
								let sawOutput = false;
								let portableLimitReached = false;
								const relativized: string[] = [];
								const terminationController = new AbortController();

								stopChild = () => terminationController.abort();

								const cleanup = () => {
									stopChild = undefined;
									rl.close();
								};

								child.stderr?.on("data", (chunk) => {
									stderr += chunk.toString();
								});

								rl.on("line", (rawLine) => {
									sawOutput = true;
									const line = rawLine.replace(/\r$/, "").trim();
									if (!line) return;
									const hadTrailingSlash = line.endsWith("/") || line.endsWith("\\");
									let relativePath = line;
									if (line.startsWith(searchPath)) {
										relativePath = line.slice(searchPath.length + 1);
									} else {
										relativePath = path.relative(searchPath, line);
									}
									relativePath = toPosixPath(relativePath);
									if (isExcludedRelativePath(relativePath, excludedRelPaths)) return;
									if (
										portablePathGlob &&
										!minimatch(relativePath.replace(/\/$/, ""), effectivePattern, {
											dot: true,
											nocase: ignoreCase,
										})
									) {
										return;
									}
									if (hadTrailingSlash && !relativePath.endsWith("/")) relativePath += "/";
									relativized.push(relativePath);
									if (portablePathGlob && relativized.length >= probeLimit && !portableLimitReached) {
										portableLimitReached = true;
										stopChild?.();
									}
								});

								const terminal = await waitForChildProcessWithTermination(child, {
									signal: terminationController.signal,
									timeoutMs: FIND_PROCESS_TIMEOUT_MS,
									killGraceMs: FIND_PROCESS_KILL_GRACE_MS,
								}).finally(cleanup);
								return { terminal, stderr, sawOutput, portableLimitReached, relativized };
							}, signal);
						const code = terminal.code;
						if (terminal.reason === "timeout") {
							settle(() => reject(new Error(`fd timed out after ${FIND_PROCESS_TIMEOUT_MS}ms`)));
							return;
						}
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						if (code !== 0 && !portableLimitReached && !sawOutput) {
							const errorMsg = stderr.trim() || `fd exited with code ${code}`;
							settle(() => reject(new Error(errorMsg)));
							return;
						}

						const formatted = formatFindResults(relativized, effectiveLimit, {
							toolCallId,
							artifactStore: search.artifactStore,
							broadQueryTracker: search.broadQueryTracker,
							pattern: effectivePattern,
							rawPath: searchDir,
						});
						settle(() => resolve(toolTextResult(formatted)));
					} catch (e) {
						if (signal?.aborted) {
							settle(() => reject(new Error("Operation aborted")));
							return;
						}
						const error = e instanceof Error ? e : new Error(String(e));
						settle(() => reject(error));
					}
				})();
			});
		},
		renderCall(args, theme, context) {
			return renderTextComponent(context.lastComponent, formatFindCall(args, theme, context.cwd));
		},
		renderResult(result, options, theme, context) {
			return renderTextComponent(
				context.lastComponent,
				formatFindResult(result as Parameters<typeof formatFindResult>[0], options, theme, context.showImages),
			);
		},
	};
}

export function createFindTool(cwd: string, options?: FindToolOptions): AgentTool<typeof findSchema> {
	return wrapToolDefinition(createFindToolDefinition(cwd, options));
}
