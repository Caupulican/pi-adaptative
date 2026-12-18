/**
 * Execution reports, mutation-path receipts, and failure-evidence formatting for confined CodeMode tool calls.
 */

import { type AgentToolFailureReceipt, readAgentToolFailureReceipt } from "../../kernel/tool-failure-receipt.ts";
import type { ToolOutputFidelity } from "../tools/tool-output-fidelity.ts";
import { isNonNegativeSafeInteger, isPlainRecord, isPositiveSafeInteger } from "../util/value-guards.ts";
import { MAX_CODEMODE_CALLS, MAX_CODEMODE_TRACE_LINES, type ToolErrorKind } from "./limits.ts";

export const CODEMODE_SEARCH_TOOL_NAME = "search";
export const CODEMODE_EXECUTE_TOOL_NAME = "execute";
export const CODEMODE_PROMPT_TOOL_NAMES = [CODEMODE_SEARCH_TOOL_NAME, CODEMODE_EXECUTE_TOOL_NAME] as const;

export function isCodeModeTool(name: string) {
	return CODEMODE_PROMPT_TOOL_NAMES.some((candidate) => candidate === name);
}

export const FOREGROUND_FILE_AND_REPO_TOOL_NAMES = [
	"read",
	"grep",
	"find",
	"ls",
	"repo_read",
	"edit",
	"write",
] as const;

const FOREGROUND_FILE_AND_REPO_TOOL_SET: ReadonlySet<string> = new Set(FOREGROUND_FILE_AND_REPO_TOOL_NAMES);

export function isForegroundFileOrRepoToolName(name: string): boolean {
	return FOREGROUND_FILE_AND_REPO_TOOL_SET.has(name);
}

export const CODEMODE_MUTATION_TOOL_NAMES: ReadonlySet<string> = new Set(["edit", "write"]);
export const CODEMODE_PARALLEL_DISPATCH_TOOL_NAMES: ReadonlySet<string> = new Set([
	"assign",
	"delegate",
	"web_search",
	"webfetch",
]);
const NATIVE_PARALLEL_DISPATCH = Symbol("nativeParallelDispatch");

export function markNativeParallelDispatch<T extends object>(tool: T): T {
	return Object.assign(tool, { [NATIVE_PARALLEL_DISPATCH]: true });
}

export function nativeParallelDispatchMetadata(tool: object): { [NATIVE_PARALLEL_DISPATCH]?: true } {
	return NATIVE_PARALLEL_DISPATCH in tool ? { [NATIVE_PARALLEL_DISPATCH]: true } : {};
}

export function isCodeModeParallelDispatch(
	toolName: string,
	args: Readonly<Record<string, unknown>>,
	tool?: object,
): boolean {
	return (
		tool !== undefined &&
		NATIVE_PARALLEL_DISPATCH in tool &&
		CODEMODE_PARALLEL_DISPATCH_TOOL_NAMES.has(toolName) &&
		(toolName !== "delegate" || ((args.action ?? "start") === "start" && args.agentId === undefined))
	);
}

export function isCodeModeMutationTool(name: string): boolean {
	return CODEMODE_MUTATION_TOOL_NAMES.has(name);
}

export function isCodeModeMutatingTool(
	name: string,
	tool?: { readonly readOnly?: boolean; readonly mutationTarget?: unknown },
): boolean {
	return isCodeModeMutationTool(name) || (tool?.readOnly !== true && typeof tool?.mutationTarget === "function");
}

export function isCodeModeReadOnlyTool(
	name: string,
	tool?: { readonly readOnly?: boolean; readonly mutationTarget?: unknown },
): boolean {
	if (isCodeModeMutatingTool(name, tool) || tool?.readOnly === false) return false;
	return tool?.readOnly === true || CODEMODE_READ_ONLY_TOOL_NAMES.has(name);
}

export const CODEMODE_READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"repo_read",
	"webfetch",
	"web_search",
	"search",
	"artifact_retrieve",
	"decision_ledger_read",
	"memory_read",
	"skill_audit",
	"submit_report",
]);

/** Whether a Code Mode run recorded zero mutations and touched only known read-only tools. */
export function isReadOnlyCodeModeReport(tools: readonly unknown[], settledMutations: unknown): boolean {
	if (typeof settledMutations === "number" && settledMutations > 0) return false;
	return tools.every((tool) => typeof tool === "string" && CODEMODE_READ_ONLY_TOOL_NAMES.has(tool));
}

export const CODEMODE_SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set(["grep", "find"]);

export function isCodeModeSearchTool(name: string): boolean {
	return CODEMODE_SEARCH_TOOL_NAMES.has(name);
}

export const CODEMODE_HEAVY_TOOL_NAMES: ReadonlySet<string> = new Set([
	"bash",
	"powershell",
	"python",
	"run_process",
	"repo_read",
	"delegate",
	"assign",
	"bot",
	"peer",
	"skill_audit",
	"skillify",
	"extensionify",
]);

export function isCodeModeHeavyTool(name: string): boolean {
	return CODEMODE_HEAVY_TOOL_NAMES.has(name);
}

export const CODEMODE_PARALLEL_ADMIT_TOOL_NAMES: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"repo_read",
	"artifact_retrieve",
	"decision_ledger_read",
	"memory_read",
]);

export function isCodeModeParallelAdmitTool(name: string): boolean {
	return CODEMODE_PARALLEL_ADMIT_TOOL_NAMES.has(name);
}

export type CodeModeOutcome = "ok" | ToolErrorKind;

export interface CodeModeTraceEntry {
	readonly n: number;
	readonly tool: string;
	readonly outcome: CodeModeOutcome;
	readonly ms: number;
	readonly reason?: string;
	readonly producer?: ToolOutputFidelity;
}

export interface CodeModeReport {
	readonly tools: readonly string[];
	readonly calls: number;
	readonly byTool: Readonly<Record<string, number>>;
	readonly outcomes: Readonly<Record<CodeModeOutcome, number>>;
	readonly ms: number;
	readonly steps?: number;
	readonly logsTruncated?: boolean;
	readonly trace: readonly CodeModeTraceEntry[];
	readonly changedPaths?: readonly string[];
	readonly settledMutations?: number;
	/** Present only when all children were executed foreground checks, or one failed. */
	readonly verifiedChecks?: boolean;
	readonly unsettledAfterAbort?: number;
	readonly readOnly?: boolean;
}

/** Mutation or unfinished work at either receipt layer rules out an observation, even without usable paths. */
export function codeModeMayHaveChanged(details: unknown): boolean {
	if (!isPlainRecord(details)) return true;
	const marked = (row: Record<string, unknown>) =>
		(Array.isArray(row.tools) &&
			row.tools.some((name) => typeof name === "string" && isCodeModeMutationTool(name))) ||
		(row.settledMutations !== undefined && row.settledMutations !== 0) ||
		(row.unsettledAfterAbort !== undefined && row.unsettledAfterAbort !== 0) ||
		(row.omittedChangedPaths !== undefined && row.omittedChangedPaths !== 0) ||
		(row.changedPaths !== undefined && (!Array.isArray(row.changedPaths) || row.changedPaths.length > 0));
	return marked(details) || (isPlainRecord(details.codeMode) && marked(details.codeMode));
}

/** Only complete host receipts identify a successful run of one child tool, including after replay. */
export function hasSuccessfulCodeModeChildren(details: unknown, child: string): boolean {
	if (!isPlainRecord(details) || details.kind !== "codemode_execute" || details.tools !== undefined) return false;
	const report = details.codeMode;
	if (!isPlainRecord(report) || report.verifiedChecks !== undefined) return false;
	const { tools, calls, byTool, outcomes, trace } = report;
	if (!Array.isArray(tools) || tools.length !== 1 || tools[0] !== child || codeModeMayHaveChanged(details))
		return false;
	if (
		!isPositiveSafeInteger(calls) ||
		calls > MAX_CODEMODE_TRACE_LINES ||
		!isPlainRecord(byTool) ||
		byTool[child] !== calls
	)
		return false;
	if (
		!isPlainRecord(outcomes) ||
		outcomes.ok !== calls ||
		outcomes.error !== 0 ||
		outcomes.refused !== 0 ||
		outcomes.limit !== 0 ||
		outcomes.cancelled !== 0 ||
		!Array.isArray(trace) ||
		trace.length !== calls
	)
		return false;
	// Parallel child calls may settle out of order. Every ordinal must still occur exactly once.
	const seen = new Set<number>();
	for (const entry of trace) {
		if (
			!isPlainRecord(entry) ||
			!isPositiveSafeInteger(entry.n) ||
			entry.n > calls ||
			seen.has(entry.n) ||
			entry.tool !== child ||
			entry.outcome !== "ok" ||
			entry.producer !== undefined
		)
			return false;
		seen.add(entry.n);
	}
	return true;
}

/**
 * Host-observed paths modified by admitted, succeeded `edit`/`write` calls inside a CodeMode run.
 * Accepts either `CodeModeToolDetails` (`{ codeMode: ... }`), a failure receipt (`{ codeMode: ... }`),
 * or a bare `CodeModeReport`-shaped object.
 */
export function readCodeModeChangedPaths(details: unknown): readonly string[] {
	if (!isPlainRecord(details)) return [];
	if (details.kind === "codemode_execute" && details.settledMutations === 0) {
		return [];
	}
	const candidate = isPlainRecord(details.codeMode) ? details.codeMode : details;
	if (candidate.readOnly === true) return [];
	const { tools, outcomes, changedPaths } = candidate;
	if (!isPlainRecord(outcomes)) return [];
	if (!isNonNegativeSafeInteger(outcomes.ok)) return [];
	const hasExplicitSettled = Object.hasOwn(candidate, "settledMutations") && candidate.settledMutations !== undefined;
	let okCount: number;
	if (hasExplicitSettled) {
		if (
			typeof candidate.settledMutations !== "number" ||
			!Number.isSafeInteger(candidate.settledMutations) ||
			candidate.settledMutations <= 0 ||
			candidate.settledMutations > MAX_CODEMODE_CALLS
		) {
			return [];
		}
		if (
			Object.hasOwn(candidate, "calls") &&
			candidate.calls !== undefined &&
			(typeof candidate.calls !== "number" ||
				!Number.isSafeInteger(candidate.calls) ||
				candidate.settledMutations > candidate.calls)
		) {
			return [];
		}
		if (!Array.isArray(tools) || !tools.some((name) => typeof name === "string" && name.length > 0)) {
			return [];
		}
		okCount = candidate.settledMutations;
	} else {
		if (!Array.isArray(tools) || !tools.some((name) => typeof name === "string" && isCodeModeMutationTool(name))) {
			return [];
		}
		if (outcomes.ok <= 0 || outcomes.ok > MAX_CODEMODE_CALLS) return [];
		okCount = outcomes.ok;
	}
	if (
		!Array.isArray(changedPaths) ||
		changedPaths.length === 0 ||
		changedPaths.length > MAX_CODEMODE_CALLS ||
		changedPaths.length > okCount
	) {
		return [];
	}
	const unique: string[] = [];
	for (const entry of changedPaths) {
		if (typeof entry !== "string" || entry.length === 0) return [];
		if (!unique.includes(entry)) unique.push(entry);
	}
	return unique;
}

/**
 * Preserve settled file-mutation evidence in a bounded failure receipt without carrying stdout or trace diagnostics.
 */
export function codeModeFailureReceipt(
	report: CodeModeReport | undefined,
	base?: AgentToolFailureReceipt,
): AgentToolFailureReceipt | undefined {
	if (!report?.changedPaths?.length) return base;
	const observed = report.changedPaths;
	const baseReceipt = readAgentToolFailureReceipt(base);
	// Keep mutation tools first so a run touching >32 distinct tools still preserves mutation provenance within receipt bounds.
	const boundedTools = [...report.tools]
		.sort((left, right) => Number(isCodeModeMutationTool(right)) - Number(isCodeModeMutationTool(left)))
		.slice(0, 32);
	const build = (paths: readonly string[]) =>
		readAgentToolFailureReceipt({
			...baseReceipt,
			codeMode: {
				tools: boundedTools,
				outcomes: { ok: report.outcomes.ok },
				...(report.settledMutations !== undefined ? { settledMutations: report.settledMutations } : {}),
				changedPaths: paths,
				omittedChangedPaths: observed.length - paths.length,
			},
		});
	let accepted = build([]);
	const fitted: string[] = [];
	for (const path of observed) {
		const next = build([...fitted, path]);
		if (!next) continue;
		fitted.push(path);
		accepted = next;
	}
	return accepted ?? base;
}

function renderCountList(counts: Readonly<Record<string, number>>): string {
	const items: string[] = [];
	for (const key of Object.keys(counts)) {
		const amount = counts[key];
		if (amount > 0) items.push(`${amount} ${key}`);
	}
	return items.join(", ");
}

/** One-line summary suitable for TUI status rows: `12 tool calls, 1 refused`. */
export function summarizeCodeModeReport(report: CodeModeReport): string {
	const failures: Record<string, number> = {
		refused: report.outcomes.refused,
		error: report.outcomes.error,
		limit: report.outcomes.limit,
		cancelled: report.outcomes.cancelled,
	};
	const failedSummary = renderCountList(failures);
	const noun = report.calls === 1 ? "tool call" : "tool calls";
	const unsettledPart =
		report.unsettledAfterAbort && report.unsettledAfterAbort > 0 ? `, ${report.unsettledAfterAbort} unsettled` : "";
	return failedSummary
		? `${report.calls} ${noun}, ${failedSummary}${unsettledPart}`
		: `${report.calls} ${noun}${unsettledPart}`;
}

function formatTraceEntry(entry: CodeModeTraceEntry): string {
	const base = `#${entry.n} ${entry.tool} ${entry.outcome} ${entry.ms} ms`;
	return entry.reason ? `${base}: ${entry.reason}` : base;
}

/** Bounded multi-line trace of the nested tool calls made during an `execute` run. */
export function formatCodeModeReport(report: CodeModeReport): string {
	const stepsPart = report.steps !== undefined ? `, ${report.steps} steps` : "";
	const unsettledPart =
		report.unsettledAfterAbort && report.unsettledAfterAbort > 0
			? `; ${report.unsettledAfterAbort} unsettled after abort`
			: "";
	if (report.calls === 0) {
		return `[execute: no tool calls; ${report.ms} ms${stepsPart}${unsettledPart}]`;
	}
	const rows = [
		`[execute: ${report.calls} call${report.calls === 1 ? "" : "s"} (${renderCountList(report.byTool)}): ${renderCountList(report.outcomes)}; ${report.ms} ms${stepsPart}${unsettledPart}]`,
	];
	for (const entry of report.trace) {
		rows.push(formatTraceEntry(entry));
	}
	const omitted = report.calls - report.trace.length;
	if (omitted > 0) {
		rows.push(`[${omitted} more calls not listed]`);
	}
	return rows.join("\n");
}
