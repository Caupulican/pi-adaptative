/**
 * CodeMode `search` and `execute` tool definitions exposing the confined JS VM and in-process tool bridge.
 */

import { singleLinePreview } from "@caupulican/pi-ai";
import { Text } from "@caupulican/pi-tui";
import { type Static, Type } from "typebox";
import {
	type AgentTool,
	type AgentToolErrorKind,
	AgentToolExecutionError,
	readAgentToolExecutionError,
	readAgentToolPolicyDeniedError,
} from "../../kernel/index.ts";
import { CODEMODE_PURE_WIRE_SYMBOL } from "../../kernel/provider-tool-projection.ts";
import { type AgentToolFailureReceipt, readAgentToolFailureReceipt } from "../../kernel/tool-failure-receipt.ts";
import { formatSize, truncateHead } from "../../kernel/utils/truncate.ts";
import { boundedJson } from "../codemode/bounded-json.ts";
import { createCodeModeBridge } from "../codemode/bridge.ts";
import { type CodeModeSourceTool, searchCodeModeCatalog } from "../codemode/catalog.ts";
import { runConfinedScript } from "../codemode/evaluator.ts";
import {
	CodeModeLimitError,
	CodeModeRuntimeError,
	CodeModeSecurityError,
	CodeModeSyntaxError,
	DEFAULT_CODEMODE_MAX_CALLS,
	DEFAULT_CODEMODE_TIMEOUT_SECONDS,
	MAX_CODEMODE_CALLS,
	MAX_CODEMODE_TIMEOUT_SECONDS,
	MAX_OUTPUT_BYTES,
	MAX_SCRIPT_BYTES,
	ToolError,
} from "../codemode/limits.ts";
import {
	CODEMODE_EXECUTE_TOOL_NAME,
	CODEMODE_SEARCH_TOOL_NAME,
	type CodeModeReport,
	codeModeFailureReceipt,
	formatCodeModeReport,
	isReadOnlyCodeModeReport,
	summarizeCodeModeReport,
} from "../codemode/receipt.ts";
import { isCodeModeSelfCompactionHandoffCall } from "../compaction/self-compaction.ts";
import { registerToolSurfaceAdapters } from "../execution/runtime-ports.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { clampPositiveInteger } from "../util/bounded-value.ts";
import type { NestedCallHost } from "./nested-tool-call.ts";
import { renderTextComponent } from "./render-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const codeModeSearchSchema = Type.Object(
	{
		query: Type.Optional(
			Type.String({
				description: 'Capability keywords, or "select:name1,name2" for exact tool names.',
				maxLength: 500,
			}),
		),
		category: Type.Optional(
			Type.String({
				description: "Filter by tool category (e.g. files, git, shell, web, mcp, orchestration).",
				maxLength: 100,
			}),
		),
		namespace: Type.Optional(
			Type.String({
				description: "Filter by tool namespace (e.g. core, mcp_github).",
				maxLength: 100,
			}),
		),
		limit: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 50,
				description: "Maximum matching tools to return (default 20, max 50).",
			}),
		),
		detail: Type.Optional(
			Type.Union([Type.Literal("compact"), Type.Literal("full")], {
				description: "Output detail level: compact (signatures + summaries) or full (includes JSON schemas).",
			}),
		),
	},
	{ additionalProperties: false },
);

type CodeModeSearchInput = Static<typeof codeModeSearchSchema>;

const codeModeExecuteSchema = Type.Object(
	{
		code: Type.String({
			minLength: 1,
			maxLength: MAX_SCRIPT_BYTES,
			description:
				// biome-ignore lint/suspicious/noTemplateCurlyInString: documents JavaScript template syntax inside String.raw
				"JavaScript script run in a confined VM with `tools` and `search`. Submit executable JavaScript directly. Supports async/await, top-level await, and top-level `return <value>`. Prefer Promise.allSettled(...) for independent batches (uncaught Promise.all rejection cancels siblings), shQuote(value) for POSIX shell arguments, and String.raw`...` inside bash/regex arguments with backslashes (JavaScript still evaluates ${...} and ends at unescaped backticks there; do not write \\${ inside String.raw). Every `tools.<name>(args)` returns `Promise<string>` (or rejects with ToolRefused / ToolFailed / ToolLimit / ToolCancelled).",
		}),
		timeout: Type.Optional(
			Type.Number({
				description: `Idle watchdog timeout in seconds, reset on tool activity (default ${DEFAULT_CODEMODE_TIMEOUT_SECONDS}, max ${MAX_CODEMODE_TIMEOUT_SECONDS}, hard ceiling ${MAX_CODEMODE_TIMEOUT_SECONDS * 2}s).`,
			}),
		),
		maxCalls: Type.Optional(
			Type.Number({
				description: `Maximum nested tool calls allowed in this run (default ${DEFAULT_CODEMODE_MAX_CALLS}, max ${MAX_CODEMODE_CALLS}).`,
			}),
		),
	},
	{ additionalProperties: false },
);

type CodeModeExecuteInput = Static<typeof codeModeExecuteSchema>;

export interface CodeModeToolDetails {
	readonly kind: "codemode_execute" | "codemode_search";
	readonly codeMode?: CodeModeReport;
	readonly steps?: number;
	readonly durationMs?: number;
	readonly logs?: readonly string[];
	readonly valuePreview?: string;
}

/** Marker attached to `execute` when Pure Code Mode is active so provider projection identifies it directly. */
export { CODEMODE_PURE_WIRE_SYMBOL } from "../../kernel/provider-tool-projection.ts";

const PROGRESS_THROTTLE_MS = 150;
const MAX_VALUE_PREVIEW_CHARS = 240;
const MAX_EXPANDED_RESULT_LINES = 20;
const NESTED_EXECUTION_GUIDANCE =
	"Nested calls run in the foreground. Use an authorized service manager for persistent servers.";

const REFUSING_NESTED_HOST: NestedCallHost = {
	resolveTool: () => undefined,
	admit: async () => ({
		kind: "refused",
		reason: "this session admits no nested tool calls from execute",
	}),
};

export interface CodeModeExecuteToolOptions {
	readonly getTools: () => readonly CodeModeSourceTool[];
	readonly getHost?: () => NestedCallHost | undefined;
	readonly pureSurface?: boolean;
	readonly getCwd?: () => string;
}

function resolveCodeModeTimeoutMs(timeoutSeconds: number | undefined): number {
	return (
		clampPositiveInteger(timeoutSeconds, DEFAULT_CODEMODE_TIMEOUT_SECONDS, 1, MAX_CODEMODE_TIMEOUT_SECONDS) * 1000
	);
}

function serializeValue(value: unknown): string | undefined {
	if (value === undefined || typeof value === "string") return value;
	try {
		return boundedJson(value, { maxBytes: MAX_OUTPUT_BYTES, maxNodes: MAX_OUTPUT_BYTES, space: 2, preview: true });
	} catch {
		return "[result exceeds the JSON output budget or is not serializable]";
	}
}

function formatBoundedCodeModeOutput(body: string, summaryLine?: string): string {
	const suffix = summaryLine?.trim() ?? "";
	const combined = body && suffix ? `${body}\n\n${suffix}` : body || suffix;
	if (!combined || Buffer.byteLength(combined, "utf8") <= MAX_OUTPUT_BYTES) return combined;
	const suffixReserve = suffix ? Buffer.byteLength(suffix, "utf8") + 2 : 0;
	const bodyBudget = MAX_OUTPUT_BYTES - suffixReserve - 80;
	if (bodyBudget > 0 && body) {
		const head = truncateHead(body, { maxBytes: bodyBudget, maxLines: Number.MAX_SAFE_INTEGER });
		const notice = head.truncated
			? `[output truncated: ${formatSize(head.outputBytes)} of ${formatSize(head.totalBytes)} shown]`
			: "";
		const boundedBody = head.content && notice ? `${head.content}\n${notice}` : head.content || notice;
		const assembled = boundedBody && suffix ? `${boundedBody}\n\n${suffix}` : boundedBody || suffix;
		if (Buffer.byteLength(assembled, "utf8") <= MAX_OUTPUT_BYTES) return assembled;
	}
	return truncateHead(combined, { maxBytes: MAX_OUTPUT_BYTES, maxLines: Number.MAX_SAFE_INTEGER }).content;
}

const ABSENT_HOST_GLOBALS: ReadonlySet<string> = new Set([
	"globalThis",
	"Buffer",
	"process",
	"require",
	"fetch",
	"TextEncoder",
	"TextDecoder",
	"setTimeout",
	"setInterval",
	"fs",
	"path",
	"window",
	"self",
	"global",
]);

const REFERENCE_ERROR_RE = /^ReferenceError:\s*([A-Za-z_$][A-Za-z0-9_$]*)\s+is not defined\b/;
const IDENT_CHAR_RE = /[A-Za-z0-9_$]/;

function isIdentifierReference(expr: string, name: string): boolean {
	for (let from = 0; from <= expr.length - name.length; ) {
		const idx = expr.indexOf(name, from);
		if (idx < 0) return false;
		const before = expr[idx - 1] ?? "";
		const after = expr[idx + name.length] ?? "";
		if (!IDENT_CHAR_RE.test(before) && before !== "." && !IDENT_CHAR_RE.test(after)) return true;
		from = idx + 1;
	}
	return false;
}

function hasTemplateInterpolationFor(code: string | undefined, name: string): boolean {
	if (!code) return false;
	for (let pos = 0; pos < code.length; ) {
		const start = code.indexOf("${", pos);
		if (start < 0) return false;
		let depth = 1;
		let cursor = start + 2;
		while (cursor < code.length && depth > 0 && cursor - start <= 512) {
			if (code[cursor] === "{") depth++;
			else if (code[cursor] === "}") depth--;
			cursor++;
		}
		if (depth === 0 && isIdentifierReference(code.slice(start + 2, cursor - 1), name)) return true;
		pos = start + 2;
	}
	return false;
}

function referenceErrorHints(message: string, code: string | undefined): string {
	const name = REFERENCE_ERROR_RE.exec(message)?.[1];
	if (!name) return "";
	const hints: string[] = [];
	if (hasTemplateInterpolationFor(code, name)) {
		hints.push(
			code?.includes("String.raw`")
				? `Hint: '${name}' was evaluated inside \${...}. In String.raw\`...\`, JavaScript still evaluates \${...} and stops at unescaped backticks—do NOT write \\\${ inside String.raw; use $NAME for shell variables, shQuote(value), or string concatenation.`
				: `Hint: '${name}' was evaluated inside a template literal \${...}. Write shell variables as $NAME, quote values with shQuote(value), or concatenate plain strings.`,
		);
	}
	if (ABSENT_HOST_GLOBALS.has(name)) {
		hints.push(
			`Hint: '${name}' is not available in the confined Code Mode VM. Available pure helpers: tools.*, search, JSON, YAML, diff, sha256, shQuote, btoa, atob, URL, URLSearchParams, encodeURIComponent.`,
		);
	}
	return hints.length ? `\n${hints.join("\n")}` : "";
}

function classifyExecutionFailure(
	error: unknown,
	code?: string,
): {
	failureCode: string;
	errorKind: AgentToolErrorKind;
	message: string;
} {
	if (error instanceof CodeModeSyntaxError) {
		const rawWarning =
			code && (code.includes("String.raw`") || code.includes("${"))
				? // biome-ignore lint/suspicious/noTemplateCurlyInString: user-facing warning quotes JS template syntax
					" Note: JavaScript still evaluates ${...} and ends at unescaped backticks inside String.raw`...` (do NOT write \\${ inside String.raw)."
				: "";
		return {
			failureCode: "codemode_syntax",
			errorKind: "tool_failure",
			message: `${error.message}. Submit JavaScript directly; use String.raw\`...\` only inside bash/regex arguments with backslashes (or write deeply nested scripts to a file), then fix the JavaScript before retrying.${rawWarning}`,
		};
	}
	if (error instanceof CodeModeSecurityError)
		return { failureCode: "codemode_security", errorKind: "tool_failure", message: error.message };
	if (error instanceof CodeModeLimitError)
		return { failureCode: "codemode_limit", errorKind: "tool_failure", message: error.message };
	if (error instanceof ToolError)
		return { failureCode: `codemode_tool_${error.kind}`, errorKind: "operation_outcome", message: error.message };
	if (error instanceof CodeModeRuntimeError)
		return { failureCode: "codemode_runtime", errorKind: "operation_outcome", message: error.message };
	const baseMessage =
		error instanceof Error
			? error.name && !error.message.startsWith(`${error.name}:`)
				? error.message
					? `${error.name}: ${error.message}`
					: error.name
				: error.message
			: String(error);
	return {
		failureCode: "codemode_error",
		errorKind: "tool_failure",
		message: `${baseMessage}${referenceErrorHints(baseMessage, code)}`,
	};
}

const readOnlyEmptyReport = (): CodeModeReport => ({
	tools: [],
	calls: 0,
	byTool: {},
	outcomes: { ok: 0, refused: 0, error: 0, limit: 0, cancelled: 0 },
	ms: 0,
	trace: [],
	readOnly: true,
});

type RunInterruption = "cancelled" | "deadline";

function toCodeModeErrorReceipt(report: CodeModeReport | undefined): AgentToolFailureReceipt | undefined {
	const base = codeModeFailureReceipt(report);
	if (!report || report.calls <= 0) return base;
	const raw = base?.codeMode;
	const baseCodeMode =
		raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
	const trace = report.trace
		.filter((e) => e.command !== undefined)
		.slice(-16)
		.map((e) => ({
			n: e.n,
			tool: e.tool,
			outcome: e.outcome,
			command: e.command!.slice(0, 512),
			...(e.pythonLang !== undefined ? { pythonLang: e.pythonLang } : {}),
		}));
	const codeMode = {
		...baseCodeMode,
		tools: Array.isArray(baseCodeMode?.tools) ? baseCodeMode.tools : report.tools.slice(0, 32),
		calls: report.calls,
		outcomes: { ...report.outcomes },
		...(report.settledMutations !== undefined ? { settledMutations: report.settledMutations } : {}),
		...(report.verifiedChecks !== undefined ? { verifiedChecks: report.verifiedChecks } : {}),
		...(report.unsettledAfterAbort !== undefined ? { unsettledAfterAbort: report.unsettledAfterAbort } : {}),
		...(report.readOnly !== undefined ? { readOnly: report.readOnly } : {}),
	};
	return (
		(trace.length > 0 ? readAgentToolFailureReceipt({ ...base, codeMode: { ...codeMode, trace } }) : undefined) ??
		readAgentToolFailureReceipt({ ...base, codeMode }) ??
		base
	);
}

function toExecutionError(
	error: unknown,
	report: CodeModeReport | undefined,
	interruption?: RunInterruption,
	code?: string,
): unknown {
	if (readAgentToolPolicyDeniedError(error) !== undefined) return error;
	const siblingCancelNote =
		report && report.outcomes.cancelled > 0 && !interruption
			? "\nNote: An uncaught rejection aborted the script and cancelled in-flight sibling calls; use Promise.allSettled(...) for independent batches so one failure does not cancel siblings."
			: "";
	const receipt = toCodeModeErrorReceipt(report);
	const errorDetails = report
		? {
				kind: "codemode_execute",
				readOnlyExecute: report.readOnly ?? isReadOnlyCodeModeReport(report.tools, report.settledMutations),
				settledMutations: report.settledMutations ?? 0,
			}
		: undefined;
	const existing = readAgentToolExecutionError(error);
	if (existing) {
		const boundedMessage = formatBoundedCodeModeOutput(`${existing.message}${siblingCancelNote}`);
		if (
			boundedMessage === existing.message &&
			(existing.receipt !== undefined || receipt === undefined) &&
			(existing.details !== undefined || errorDetails === undefined)
		)
			return existing;
		return new AgentToolExecutionError(
			boundedMessage,
			existing.failureCode,
			existing.outputSignature,
			existing.errorKind,
			existing.details ?? errorDetails,
			existing.receipt ?? receipt,
		);
	}
	const classified = classifyExecutionFailure(error, code);
	const reportText = report && report.calls > 0 ? formatCodeModeReport(report) : undefined;
	// Failure memory retains the diagnostic line but strips the trace; count successes only after abort drain.
	const deadlineNote =
		interruption === "deadline" && report?.calls
			? ` ${report.outcomes.ok}/${report.calls} calls succeeded. Other effects are unknown. Verify state before a bounded retry.`
			: "";
	return new AgentToolExecutionError(
		formatBoundedCodeModeOutput(`${classified.message}${deadlineNote}${siblingCancelNote}`, reportText),
		classified.failureCode,
		"",
		classified.errorKind,
		errorDetails,
		receipt,
	);
}

function markPureWireSurface<T extends object>(target: T, pureSurface: boolean | undefined): T {
	if (pureSurface !== false) {
		Object.defineProperty(target, CODEMODE_PURE_WIRE_SYMBOL, {
			value: true,
			enumerable: true,
			configurable: true,
		});
	}
	return target;
}

export function createCodeModeSearchToolDefinition(
	getTools: () => readonly CodeModeSourceTool[],
): ToolDefinition<typeof codeModeSearchSchema, CodeModeToolDetails> {
	return {
		name: CODEMODE_SEARCH_TOOL_NAME,
		label: "search",
		readOnly: true,
		neverDefer: true,
		description:
			"Search available tools and inspect compact TypeScript signatures for use inside execute(). Read-only: lists tools already granted in this session.",
		promptSnippet: "Search available tools and TypeScript signatures",
		promptGuidelines: ["Use search before calling unfamiliar or namespaced tools inside execute()."],
		parameters: codeModeSearchSchema,
		async execute(_toolCallId, input: CodeModeSearchInput) {
			const result = searchCodeModeCatalog(getTools(), input);
			return {
				content: [{ type: "text", text: result.text }],
				details: { kind: "codemode_search" },
			};
		},
		renderCall(args, theme) {
			const parts: string[] = [];
			if (args.query) parts.push(args.query);
			if (args.namespace) parts.push(`ns:${args.namespace}`);
			if (args.category) parts.push(`cat:${args.category}`);
			const detail = parts.length > 0 ? parts.join(" ") : "all tools";
			return new Text(`${theme.fg("toolTitle", theme.bold("search"))} ${theme.fg("muted", detail)}`, 0, 0);
		},
		renderResult(result, { expanded }, theme, context) {
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			const lines = text ? text.split("\n") : [];
			const summary = lines[0] ?? "done";
			if (!expanded || lines.length <= 1)
				return renderTextComponent(context.lastComponent, theme.fg("success", summary));
			const shown = lines.slice(1, MAX_EXPANDED_RESULT_LINES + 1);
			let rendered = theme.fg("success", summary);
			for (const line of shown) rendered += `\n${theme.fg("dim", line)}`;
			if (lines.length - 1 > shown.length) {
				rendered += `\n${theme.fg("muted", `... (${lines.length - 1 - shown.length} more lines)`)}`;
			}
			return renderTextComponent(context.lastComponent, rendered);
		},
	};
}

export function createCodeModeExecuteToolDefinition(
	options: CodeModeExecuteToolOptions,
): ToolDefinition<typeof codeModeExecuteSchema, CodeModeToolDetails> {
	const definition: ToolDefinition<typeof codeModeExecuteSchema, CodeModeToolDetails> = {
		name: CODEMODE_EXECUTE_TOOL_NAME,
		label: "execute",
		neverDefer: true,
		executionMode: "sequential",
		description:
			"Run JavaScript in a confined VM with `tools` and `search`. Batch file reads, searches, parallel async calls, and multi-step edits in one call instead of round-tripping.",
		promptSnippet: `Execute JavaScript in a confined VM with tools.* (idle watchdog ${DEFAULT_CODEMODE_TIMEOUT_SECONDS}s by default, ${MAX_CODEMODE_TIMEOUT_SECONDS}s max, hard ceiling ${MAX_CODEMODE_TIMEOUT_SECONDS * 2}s). ${NESTED_EXECUTION_GUIDANCE} Shell descendants can keep a call open even with nohup or disown. Check server readiness separately.`,
		promptGuidelines: [
			"Batch multi-file reads, searches, and disjoint-file edits in parallel inside execute() with Promise.allSettled(...) (uncaught Promise.all rejections cancel siblings), use shQuote(value) for POSIX shell arguments and String.raw`...` inside regex/bash literals with backslashes (JavaScript still evaluates dollar-brace placeholders there: write shell variables as $NAME), and return only the distilled result. Submit executable JavaScript directly.",
			"Every tools.<name>(args) call returns Promise<string> (or rejects with ToolRefused, ToolFailed, ToolLimit, or ToolCancelled); search(queryOrOpts) / tools.search(queryOrOpts) returns { total, matches, text }.",
		],
		parameters: codeModeExecuteSchema,
		failureRecovery: {
			getTimeoutMs: ({ timeout }) => resolveCodeModeTimeoutMs(timeout),
		},
		async execute(toolCallId, input: CodeModeExecuteInput, signal, onUpdate) {
			let deadline: ReturnType<typeof setTimeout> | undefined;
			let closedReport: CodeModeReport | undefined;
			let interruption: RunInterruption | undefined = signal?.aborted ? "cancelled" : undefined;
			try {
				if (signal?.aborted) {
					closedReport = readOnlyEmptyReport();
					signal.throwIfAborted();
				}
				if (typeof input.code !== "string" || input.code.trim().length === 0) {
					closedReport = readOnlyEmptyReport();
					throw new Error("Provide non-empty JavaScript code to execute.");
				}
				const timeoutMs = resolveCodeModeTimeoutMs(input.timeout);
				const hardCeilingMs = Math.max(timeoutMs, MAX_CODEMODE_TIMEOUT_SECONDS * 2 * 1000);
				const hardCeilingAt = Date.now() + hardCeilingMs;
				const maxCalls = clampPositiveInteger(input.maxCalls, DEFAULT_CODEMODE_MAX_CALLS, 1, MAX_CODEMODE_CALLS);
				const timeout = new AbortController();
				const grantedTools = options.getTools();
				const host = options.getHost?.() ?? REFUSING_NESTED_HOST;
				let lastProgressAt = -Infinity;
				const armWatchdog = (): void => {
					if (deadline !== undefined) clearTimeout(deadline);
					if (timeout.signal.aborted || signal?.aborted) return;
					const remaining = hardCeilingAt - Date.now();
					if (remaining <= 0) {
						timeout.abort(
							new CodeModeLimitError(
								`Code Mode exceeded its ${hardCeilingMs / 1000}s hard ceiling. ${NESTED_EXECUTION_GUIDANCE}`,
							),
						);
						return;
					}
					deadline = setTimeout(
						() => {
							const hitCeiling = Date.now() >= hardCeilingAt - 50;
							timeout.abort(
								new CodeModeLimitError(
									hitCeiling
										? `Code Mode exceeded its ${hardCeilingMs / 1000}s hard ceiling. ${NESTED_EXECUTION_GUIDANCE}`
										: `Code Mode exceeded its ${timeoutMs / 1000}s deadline without progress. ${NESTED_EXECUTION_GUIDANCE}`,
								),
							);
						},
						Math.min(timeoutMs, remaining),
					);
				};
				const emitProgress = (snapshot: () => CodeModeReport): void => {
					armWatchdog();
					if (!onUpdate) return;
					const now = Date.now();
					if (now - lastProgressAt < PROGRESS_THROTTLE_MS) return;
					lastProgressAt = now;
					const report = snapshot();
					onUpdate({
						content: [{ type: "text", text: `Running execute (${summarizeCodeModeReport(report)})...` }],
						details: { kind: "codemode_execute", codeMode: report },
					});
				};

				armWatchdog();
				const runSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
				const bridge = createCodeModeBridge({
					host,
					parentToolCallId: toolCallId,
					grantedTools,
					maxCalls,
					cwd: options.getCwd?.(),
					signal: runSignal,
					allowSelfCompactionHandoff: isCodeModeSelfCompactionHandoffCall(CODEMODE_EXECUTE_TOOL_NAME, input),
					onActivity: armWatchdog,
					onProgress: emitProgress,
				});
				try {
					const runResult = await runConfinedScript(input.code, {
						globals: {
							tools: bridge.toolsObject,
							search: bridge.toolsObject.search,
						},
						signal: runSignal,
						timeoutMs,
						hardTimeoutMs: hardCeilingMs,
					});
					await bridge.drain(runSignal, 250);
					runSignal.throwIfAborted();
					closedReport = bridge.close();

					const finalReport: CodeModeReport = {
						...closedReport,
						steps: runResult.steps,
						...(runResult.logsTruncated ? { logsTruncated: true } : {}),
					};
					closedReport = finalReport;

					const serialized = serializeValue(runResult.value);
					const log = runResult.logs.join("\n");
					const logs = runResult.logsTruncated ? `${log}\n[logs truncated]` : log;
					// Keep both receipts in details, but render a single log echoed as the return value only once.
					const echo = !runResult.logsTruncated && runResult.logs.length === 1 && serialized === log;
					const body = echo ? log : [logs, serialized].filter(Boolean).join("\n\n");
					const text = formatBoundedCodeModeOutput(body, formatCodeModeReport(finalReport, true));
					const images = bridge.getImages();
					const valuePreview =
						serialized !== undefined && serialized.length > 0
							? singleLinePreview(serialized, MAX_VALUE_PREVIEW_CHARS)
							: undefined;
					const receipt = codeModeFailureReceipt(finalReport);
					const resumeAfterIdle = bridge.getResumeAfterIdle();

					return {
						content: [{ type: "text", text }, ...images],
						...(receipt ? { failureReceipt: receipt } : {}),
						...(resumeAfterIdle !== undefined ? { terminate: true, handoff: "resume_after_idle" as const } : {}),
						details: {
							kind: "codemode_execute",
							codeMode: finalReport,
							steps: runResult.steps,
							durationMs: runResult.durationMs,
							...(runResult.logs.length > 0 ? { logs: runResult.logs.slice(0, 100) } : {}),
							...(valuePreview !== undefined ? { valuePreview } : {}),
						},
					};
				} catch (error) {
					if (runSignal.aborted) interruption = signal?.aborted ? "cancelled" : "deadline";
					const resumeAfterIdle = bridge.getResumeAfterIdle();
					if (!interruption && resumeAfterIdle !== undefined) {
						bridge.abort();
						await bridge.drain(undefined, 250);
						closedReport = bridge.close();
						const summaryLine = formatCodeModeReport(closedReport);
						const text = formatBoundedCodeModeOutput(
							resumeAfterIdle || "Self-compaction handoff note saved; turn ends at handoff.",
							summaryLine,
						);
						return {
							content: [{ type: "text", text }, ...bridge.getImages()],
							terminate: true,
							handoff: "resume_after_idle" as const,
							details: {
								kind: "codemode_execute",
								codeMode: closedReport,
							},
						};
					}
					if (interruption === "deadline") throw timeout.signal.reason;
					throw error;
				} finally {
					if (!closedReport) {
						bridge.abort();
						await bridge.drain(undefined, 250);
						closedReport = bridge.close();
					}
				}
			} catch (error) {
				throw toExecutionError(error, closedReport, interruption, input.code);
			} finally {
				if (deadline !== undefined) clearTimeout(deadline);
			}
		},
		renderCall(args, theme) {
			const preview = typeof args.code === "string" ? singleLinePreview(args.code, 72) : "";
			return new Text(`${theme.fg("toolTitle", theme.bold("execute"))} ${theme.fg("muted", preview)}`, 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			const details = result.details as CodeModeToolDetails | undefined;
			if (isPartial) {
				const live = details?.codeMode ? `running (${summarizeCodeModeReport(details.codeMode)})` : "running…";
				return renderTextComponent(context.lastComponent, theme.fg("warning", live));
			}
			const report = details?.codeMode;
			if (!report) {
				return renderTextComponent(context.lastComponent, theme.fg("dim", "done"));
			}
			const hasFailures =
				report.outcomes.refused > 0 ||
				report.outcomes.error > 0 ||
				report.outcomes.limit > 0 ||
				report.outcomes.cancelled > 0;
			const statusTone = hasFailures ? "warning" : "success";
			const duration = details?.durationMs ?? report.ms;
			const header = `${summarizeCodeModeReport(report)} · ${duration} ms`;
			let text = theme.fg(statusTone, header);
			if (expanded) {
				const content = result.content[0];
				if (content?.type === "text") {
					const lines = content.text.split("\n").slice(-MAX_EXPANDED_RESULT_LINES);
					for (const line of lines) text += `\n${theme.fg("dim", line)}`;
				}
			}
			return renderTextComponent(context.lastComponent, text);
		},
	};
	return markPureWireSurface(definition, options.pureSurface);
}

export function createCodeModeSearchTool(
	getTools: () => readonly CodeModeSourceTool[],
): AgentTool<typeof codeModeSearchSchema, CodeModeToolDetails> {
	return wrapToolDefinition(createCodeModeSearchToolDefinition(getTools));
}

export function createCodeModeExecuteTool(
	options: CodeModeExecuteToolOptions,
): AgentTool<typeof codeModeExecuteSchema, CodeModeToolDetails> {
	return markPureWireSurface(wrapToolDefinition(createCodeModeExecuteToolDefinition(options)), options.pureSurface);
}

registerToolSurfaceAdapters({
	createCodeModeExecuteToolDefinition,
	createCodeModeSearchToolDefinition,
});
