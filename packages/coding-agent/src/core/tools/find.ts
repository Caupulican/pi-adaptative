import { minimatch } from "minimatch";
import path from "path";
import type { AgentTool } from "../../kernel/index.ts";
import { isPathWithinScope, safeRealpathSync } from "../../kernel/path-scope.ts";
import { isRelativeContained, normalizeSlashes } from "../../kernel/utils/paths.ts";
import { DEFAULT_MAX_BYTES } from "../../kernel/utils/truncate.ts";
import { getPrivateLaneDeniedPaths } from "../autonomy/lane-private-paths.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import { type BroadQueryTracker, packSearchOutput, type SearchPackingOptions } from "../context/tool-output-packer.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { getAgentDir } from "../storage/runtime-config.ts";
import { pathExists, resolveToCwd } from "../util/path-utils.ts";
import { boundedFind } from "./bounded-local-search.ts";
import {
	type FffSearchBackend,
	type FffSearchResult,
	fffDisplayPath,
	fffGlobPattern,
	fffSearchQuery,
	hasGitignoreInTree,
	resolveRoutedFffFinder,
} from "./fff-search-backend.ts";
import { type ManagedSearchToolOptions, runManagedSearchTool } from "./managed-search-tool.ts";
import { traceToolCalls } from "./read.ts";
import { renderSearchCall, renderSearchResult, toolTextResult } from "./render-utils.ts";
import { type FindOperations, type FindToolDetails, findSchema } from "./schemas/find.ts";
import type { SearchRouter } from "./search-router.ts";
import { awaitSearchRead, resolveSearchToolRuntime, type SearchToolRuntimeOptions } from "./search-tool-runtime.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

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
		if (!rawRel || rawRel === "." || !isRelativeContained(rawRel)) continue;
		out.push(normalizeSlashes(rawRel));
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

export type FindToolOptions = ManagedSearchToolOptions & SearchToolRuntimeOptions<FindOperations>;

function hasGlobSyntax(pattern: string): boolean {
	return pattern === "." || /[*?[{]/.test(pattern);
}

function findGlob(pattern: string, root: string): string {
	const glob = pattern === "." || (root && pattern === "**") ? "**/*" : fffGlobPattern(pattern);
	return root ? `${root}/${glob}` : glob;
}

function fffSearchOutput(
	result: FffSearchResult,
	searchPathRelativeToCwd: string,
	effectiveLimit: number,
	packing: SearchPackingOptions,
	excludedRelPaths: readonly string[],
	probeLimit: number,
) {
	let droppedExcluded = false;
	const relativized = result.items
		.map((item) => fffDisplayPath(item.relativePath, searchPathRelativeToCwd))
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
	signal?: AbortSignal;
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
	if (!(await awaitSearchRead(options.signal, () => pathExists(options.searchPath)))) return undefined;
	const glob = hasGlobSyntax(options.pattern);
	const routed = await awaitSearchRead(options.signal, () =>
		resolveRoutedFffFinder({
			backend: options.backend,
			router: options.router,
			tool: "find",
			cwd: options.cwd,
			searchPath: options.searchPath,
			glob,
			ignoreCase: Boolean(options.ignoreCase),
			limit: options.effectiveLimit,
			readGitignoreInTree: () => hasGitignoreInTree(options.searchPath),
		}),
	);
	options.signal?.throwIfAborted();
	if (!routed) return undefined;
	const { finder, searchPathRelativeToCwd } = routed;
	const excludedRelPaths = excludedHarnessRelativePaths(options.cwd, options.searchPath, true);

	const packing: SearchPackingOptions = {
		toolCallId: options.toolCallId,
		artifactStore: options.artifactStore,
		broadQueryTracker: options.broadQueryTracker,
		pattern: options.pattern,
		rawPath: options.rawPath,
	};

	const probeLimit = options.effectiveLimit + 1;
	const page = { pageSize: probeLimit };
	const result = glob
		? finder.glob(findGlob(options.pattern, searchPathRelativeToCwd), page)
		: finder.fileSearch(fffSearchQuery(options.pattern, searchPathRelativeToCwd), page);
	options.signal?.throwIfAborted();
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
	packing: SearchPackingOptions,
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

	return packSearchOutput({
		...packing,
		toolName: "find",
		rawOutput: formattedLines.join("\n"),
		limit: resultLimitReached ? effectiveLimit : false,
		summary: displayedResults.length > 0 ? extSummary : undefined,
	});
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
				signal?.throwIfAborted();
				const formatted = formatFindResults(result.paths, limit ?? DEFAULT_LIMIT, {
					toolCallId,
					rawPath: searchDir,
					pattern,
				});
				const text = result.publish(formatted.text, formatted.details?.truncation?.truncated);
				return toolTextResult({ text, details: formatted.details });
			}
			if (signal?.aborted) throw new Error("Operation aborted");
			try {
				const searchPath = resolveToCwd(searchDir || ".", cwd);
				const effectiveLimit = limit ?? DEFAULT_LIMIT;
				const probeLimit = effectiveLimit + 1;
				const ops = search.operations;
				const excludedRelPaths = excludedHarnessRelativePaths(cwd, searchPath, !ops);

				const effectivePattern = pattern === "." ? "**/*" : pattern;

				const packing = {
					toolCallId,
					artifactStore: search.artifactStore,
					broadQueryTracker: search.broadQueryTracker,
					pattern: effectivePattern,
					rawPath: searchDir,
				};
				if (search.fffBackend) {
					const fffResult = await tryFffFind({
						signal,
						backend: search.fffBackend,
						router: search.searchRouter,
						cwd,
						searchPath,
						...packing,
						ignoreCase,
						effectiveLimit,
					});
					signal?.throwIfAborted();
					if (fffResult) {
						return toolTextResult(fffResult);
					}
				}

				const relativeResult = (file: string) => {
					const relative = normalizeSlashes(path.relative(searchPath, path.resolve(searchPath, file)));
					return relative && /[\\/]$/.test(file) ? `${relative}/` : relative;
				};

				// If custom operations provide glob(), use that instead of fd.
				if (ops?.glob) {
					if (!(await awaitSearchRead(signal, () => ops.exists(searchPath)))) {
						throw new Error(`Path not found: ${searchPath}`);
					}
					signal?.throwIfAborted();
					const results = await awaitSearchRead(signal, () =>
						ops.glob(effectivePattern, searchPath, {
							ignore: [
								"**/node_modules/**",
								"**/.git/**",
								...excludedRelPaths.flatMap((rel) => [rel, `${rel}/**`]),
							],
							limit: probeLimit,
						}),
					);
					signal?.throwIfAborted();

					const relativized = results
						.map(relativeResult)
						.filter((p) => !isExcludedRelativePath(p, excludedRelPaths));

					return toolTextResult(formatFindResults(relativized, effectiveLimit, packing));
				}

				// Default implementation uses fd.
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

				let sawOutput = false;
				let portableLimitReached = false;
				const relativized: string[] = [];
				const { code, stderr } = await runManagedSearchTool(
					"fd",
					args,
					(rawLine, stop) => {
						sawOutput = true;
						const line = rawLine.replace(/\r$/, "").trim();
						if (!line) return;
						const relativePath = relativeResult(line);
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
						relativized.push(relativePath);
						if (portablePathGlob && relativized.length >= probeLimit && !portableLimitReached) {
							portableLimitReached = true;
							stop();
						}
					},
					{ managedToolResolver: options?.managedToolResolver, signal },
				);

				signal?.throwIfAborted();
				if (code !== 0 && !portableLimitReached && !sawOutput) {
					const errorMsg = stderr.trim() || `fd exited with code ${code}`;
					throw new Error(errorMsg);
				}

				return toolTextResult(formatFindResults(relativized, effectiveLimit, packing));
			} catch (error) {
				throw error instanceof Error ? error : new Error(String(error));
			}
		},
		renderCall: renderSearchCall("find"),
		renderResult: renderSearchResult,
	};
}

export function createFindTool(cwd: string, options?: FindToolOptions): AgentTool<typeof findSchema> {
	return wrapToolDefinition(createFindToolDefinition(cwd, options));
}
