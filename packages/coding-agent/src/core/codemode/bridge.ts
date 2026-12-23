/**
 * In-process CodeMode tool bridge routing confined script `tools.*` calls through `startNestedCall`.
 */

import type { ImageContent } from "@caupulican/pi-ai";
import type {
	NestedCallOutcome as BaseNestedCallOutcome,
	NestedCallHost,
	StartedNestedCall,
} from "../../kernel/tool-contracts/nested-tool-call-contracts.ts";
import type { ToolOutputFidelity } from "../../kernel/tool-contracts/output-fidelity-contracts.ts";
import { shellWord } from "../../kernel/tool-contracts/shell-command-parser.ts";
import { createAssignBatchBinder } from "../../kernel/tool-contracts/tool-helper-contracts.ts";
import { formatSize, truncateHead } from "../../kernel/utils/truncate.ts";
import { SELF_COMPACT_TOOL_NAME } from "../compaction/self-compaction.ts";
import { startNestedCallViaPort } from "../execution/runtime-ports.ts";

type NestedCallOutcome = BaseNestedCallOutcome<ToolOutputFidelity>;

import { isPlainRecord } from "../util/value-guards.ts";
import {
	type CodeModeSearchInput,
	type CodeModeSearchResult,
	type CodeModeSourceTool,
	resolveCodeModeToolBindings,
	searchCodeModeCatalog,
} from "./catalog.ts";
import { projectToolArgumentScalars } from "./clone-data.ts";
import { CodeModeLedger, type CodeModeTraceEvidence } from "./ledger.ts";
import {
	MAX_CODEMODE_TIMEOUT_SECONDS,
	MAX_CODEMODE_TOOL_RESULT_BYTES,
	MAX_CODEMODE_TRACE_REASON_CHARS,
	ToolCancelledError,
	ToolFailedError,
	ToolLimitError,
	ToolRefusedError,
} from "./limits.ts";
import {
	CODEMODE_EXECUTE_TOOL_NAME,
	CODEMODE_SEARCH_TOOL_NAME,
	type CodeModeOutcome,
	type CodeModeReport,
	isCodeModeMutatingTool,
	isCodeModeReadOnlyTool,
} from "./receipt.ts";
import { CodeModeScheduler, classifyCallPolicy } from "./scheduler.ts";
import { toolResultValue } from "./tool-result-value.ts";

export interface CodeModeBridgeOptions {
	readonly host: NestedCallHost;
	readonly parentToolCallId: string;
	readonly grantedTools: readonly CodeModeSourceTool[];
	readonly maxCalls: number;
	readonly cwd?: string;
	readonly signal?: AbortSignal;
	readonly allowSelfCompactionHandoff?: boolean;
	readonly onActivity?: () => void;
	readonly onProgress?: (snapshot: () => CodeModeReport) => void;
}

export function hasDefinedSelfCompactionNote(args: unknown): boolean {
	if (!isPlainRecord(args)) return false;
	for (const key of Object.keys(args)) {
		if (key.toLowerCase() === "note_to_self" && args[key] !== undefined) return true;
	}
	return false;
}

export interface CodeModeBridge {
	readonly toolsObject: Record<string, unknown>;
	snapshot(): CodeModeReport;
	getImages(): readonly ImageContent[];
	getResumeAfterIdle(): string | undefined;
	abort(): void;
	drain(signal?: AbortSignal, graceMs?: number): Promise<void>;
	close(): CodeModeReport;
}

function boundResultText(text: string): string {
	const cut = truncateHead(text, { maxBytes: MAX_CODEMODE_TOOL_RESULT_BYTES, maxLines: Number.MAX_SAFE_INTEGER });
	if (!cut.truncated) return text;
	return `${cut.content}\n[cut: ${formatSize(cut.outputBytes)} of ${formatSize(cut.totalBytes)} shown; ask for a narrower range]`;
}

function normalizeSearchOptions(raw: unknown): CodeModeSearchInput {
	if (typeof raw === "string") return { query: raw };
	if (!isPlainRecord(raw)) return {};
	return {
		...(typeof raw.query === "string" ? { query: raw.query } : {}),
		...(typeof raw.category === "string" ? { category: raw.category } : {}),
		...(typeof raw.namespace === "string" ? { namespace: raw.namespace } : {}),
		...(typeof raw.limit === "number" ? { limit: raw.limit } : {}),
		...(raw.detail === "compact" || raw.detail === "full" ? { detail: raw.detail } : {}),
	};
}

function traceEvidenceOf(
	toolName: string,
	args: Readonly<Record<string, unknown>> | undefined,
	outcome: NestedCallOutcome | undefined,
): CodeModeTraceEvidence | undefined {
	if (toolName !== "bash" && toolName !== "python" && toolName !== "run_process") return undefined;
	let command: string | undefined;
	let pythonLang: "python" | "python-file" | undefined;
	if (args) {
		if (toolName === "bash" && typeof args.command === "string") {
			command = args.command.slice(0, 1024);
		} else if (toolName === "python") {
			if (typeof args.code === "string") {
				command = args.code.slice(0, 1024);
				pythonLang = "python";
			} else if (typeof args.scriptPath === "string") {
				command = args.scriptPath.slice(0, 1024);
				pythonLang = "python-file";
			}
		} else if (toolName === "run_process" && typeof args.executable === "string" && args.executable.length > 0) {
			const rawArgs = args.args;
			if (
				rawArgs === undefined ||
				(Array.isArray(rawArgs) && rawArgs.every((item): item is string => typeof item === "string"))
			) {
				command = [shellWord(args.executable), ...((rawArgs ?? []) as string[]).map(shellWord)]
					.join(" ")
					.slice(0, 1024);
			}
		}
	}
	const evidence: CodeModeTraceEvidence = {
		...(command !== undefined && command.length > 0 ? { command } : {}),
		...(pythonLang !== undefined ? { pythonLang } : {}),
		...(outcome?.piVerification !== undefined ? { piVerification: outcome.piVerification } : {}),
		...(outcome?.outputExcerpt !== undefined ? { outputExcerpt: outcome.outputExcerpt } : {}),
	};
	return Object.keys(evidence).length > 0 ? evidence : undefined;
}

function createToolsObject(
	bindings: ReturnType<typeof resolveCodeModeToolBindings>,
	grantedMap: ReadonlyMap<string, CodeModeSourceTool>,
	runSearch: (queryOrOpts?: unknown) => CodeModeSearchResult,
	invokeTool: (requested: string, rawArgs: unknown) => Promise<unknown>,
): Record<string, unknown> {
	const toolsObject: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	toolsObject.search = runSearch;
	toolsObject.execute = (args?: unknown) => invokeTool(CODEMODE_EXECUTE_TOOL_NAME, args);
	toolsObject.call = (name: unknown, args?: unknown) => {
		if (typeof name !== "string" || name.length === 0) {
			return Promise.reject(new ToolFailedError("call", "tool name must be a non-empty string"));
		}
		if (name === CODEMODE_SEARCH_TOOL_NAME) return Promise.resolve(runSearch(args));
		return invokeTool(name, args);
	};

	const namespaceObjects = new Map<string, Record<string, unknown>>();
	const ensureNamespaceObject = (nsKey: string): Record<string, unknown> | undefined => {
		const existing = namespaceObjects.get(nsKey);
		if (existing) return existing;
		if (nsKey in toolsObject || grantedMap.has(nsKey)) return undefined;
		const nsObj = Object.create(null) as Record<string, unknown>;
		namespaceObjects.set(nsKey, nsObj);
		toolsObject[nsKey] = nsObj;
		return nsObj;
	};

	for (const { entry, namespace, member, safeNamespace, safeMember, safeFlatName } of bindings) {
		const fn = (args?: unknown) => invokeTool(entry.name, args);
		if (!(entry.name in toolsObject)) toolsObject[entry.name] = fn;
		if (safeFlatName && !(safeFlatName in toolsObject)) toolsObject[safeFlatName] = fn;
		if (namespace !== "core") {
			const nsObj = ensureNamespaceObject(namespace);
			if (nsObj) {
				if (!(member in nsObj)) nsObj[member] = fn;
				if (safeMember && !(safeMember in nsObj)) nsObj[safeMember] = fn;
				if (safeNamespace && safeNamespace !== namespace && !(safeNamespace in toolsObject)) {
					toolsObject[safeNamespace] = nsObj;
				}
			}
		}
	}

	for (const nsObj of namespaceObjects.values()) Object.freeze(nsObj);
	return Object.freeze(toolsObject);
}

/**
 * Create an in-process bridge exposing `toolsObject` to a confined CodeMode script.
 * All admitted tool calls share the parent call's host admission, mutation serialization, and abort lifecycle.
 */
export function createCodeModeBridge(options: CodeModeBridgeOptions): CodeModeBridge {
	const bindings = resolveCodeModeToolBindings(options.grantedTools);
	const grantedMap = new Map<string, CodeModeSourceTool>(
		bindings.map((binding) => [binding.entry.name, binding.tool]),
	);
	const runAbort = new AbortController();
	const runSignal = options.signal ? AbortSignal.any([options.signal, runAbort.signal]) : runAbort.signal;
	const ledger = new CodeModeLedger(options.onProgress);
	const scheduler = new CodeModeScheduler();
	const bindAssignBatch = createAssignBatchBinder();
	const inflight = new Set<Promise<void>>();
	const callTimers = new Set<ReturnType<typeof setTimeout>>();
	let resumeAfterIdleText: string | undefined;

	const failWith = (
		n: number,
		toolName: string,
		outcome: Exclude<CodeModeOutcome, "ok">,
		startedCallMs: number,
		message: string,
		evidence?: CodeModeTraceEvidence,
	): never => {
		const bounded = boundResultText(message);
		ledger.recordSettlement(n, toolName, outcome, startedCallMs, bounded, undefined, evidence);
		switch (outcome) {
			case "refused":
				throw new ToolRefusedError(toolName, bounded);
			case "limit":
				throw new ToolLimitError(toolName, bounded);
			case "cancelled":
				throw new ToolCancelledError(toolName, bounded);
			case "error":
				throw new ToolFailedError(toolName, bounded);
		}
	};

	const settleOutcome = (
		n: number,
		toolName: string,
		startedCallMs: number,
		outcome: NestedCallOutcome,
		callTimedOut: boolean,
		args?: Readonly<Record<string, unknown>>,
	): unknown => {
		const evidence = traceEvidenceOf(toolName, args, outcome);
		if (outcome.status === "ok") {
			if (outcome.terminate === true && outcome.handoff === "resume_after_idle") {
				resumeAfterIdleText = outcome.text;
			}
			ledger.retainImages(outcome.images);
			ledger.recordSettlement(n, toolName, "ok", startedCallMs, undefined, outcome.producer, evidence);
			return toolResultValue(boundResultText(outcome.text), outcome.data);
		}
		if (runSignal.aborted) {
			return failWith(
				n,
				toolName,
				"cancelled",
				startedCallMs,
				outcome.abortedReason ?? "the codemode run is ending",
				evidence,
			);
		}
		if (callTimedOut) {
			return failWith(n, toolName, "limit", startedCallMs, "nested call timed out", evidence);
		}
		if (outcome.abortedReason !== undefined) {
			return failWith(n, toolName, "cancelled", startedCallMs, outcome.abortedReason, evidence);
		}
		return failWith(n, toolName, outcome.status, startedCallMs, outcome.reason ?? outcome.text, evidence);
	};

	const invokeTool = (requested: string, rawArgs: unknown): Promise<unknown> => {
		const available = grantedMap.has(requested);
		const toolName = available ? requested : requested.slice(0, MAX_CODEMODE_TRACE_REASON_CHARS);
		const n = ledger.nextCallNumber();
		const startedCallMs = Date.now();
		if (n <= options.maxCalls) ledger.recordToolUse(toolName);

		const runPromise = (async (): Promise<unknown> => {
			if (!available || toolName === CODEMODE_EXECUTE_TOOL_NAME || toolName === "tool_search") {
				ledger.markNonReadOnly();
			}
			if (ledger.isClosed() || runSignal.aborted) {
				return failWith(n, toolName, "cancelled", startedCallMs, "the codemode run is ending");
			}
			if (toolName === CODEMODE_EXECUTE_TOOL_NAME || toolName === "tool_search") {
				return failWith(n, toolName, "refused", startedCallMs, `${toolName} cannot be called from inside execute`);
			}
			if (n > options.maxCalls) {
				return failWith(
					n,
					toolName,
					"limit",
					startedCallMs,
					`this run allows ${options.maxCalls} tool calls (maxCalls)`,
				);
			}
			if (!available) {
				return failWith(n, toolName, "refused", startedCallMs, `${toolName} is not available in this session`);
			}
			const initialTool = options.host.resolveTool(toolName);
			const toolHint = initialTool ?? grantedMap.get(toolName);
			if (!isCodeModeReadOnlyTool(toolName, toolHint) || isCodeModeMutatingTool(toolName, toolHint)) {
				ledger.markNonReadOnly();
			}
			const provided = rawArgs === undefined ? {} : rawArgs;
			if (!isPlainRecord(provided)) {
				return failWith(n, toolName, "error", startedCallMs, "tool arguments must be an object");
			}
			let rawRecord: Record<string, unknown>;
			try {
				rawRecord = projectToolArgumentScalars(provided);
			} catch {
				return failWith(n, toolName, "error", startedCallMs, "tool arguments must contain only data");
			}
			if (
				toolName === SELF_COMPACT_TOOL_NAME &&
				hasDefinedSelfCompactionNote(rawRecord) &&
				(options.allowSelfCompactionHandoff === false || n !== 1)
			) {
				return failWith(
					n,
					toolName,
					"refused",
					startedCallMs,
					"self_compact with note_to_self inside execute must be the sole statement with a literal note_to_self and no sibling tool calls.",
				);
			}
			const callTimeout = new AbortController();
			const callTimer = setTimeout(() => {
				callTimers.delete(callTimer);
				callTimeout.abort(new Error(`not settled within ${MAX_CODEMODE_TIMEOUT_SECONDS} seconds`));
			}, MAX_CODEMODE_TIMEOUT_SECONDS * 1000);
			callTimer.unref?.();
			callTimers.add(callTimer);
			const callSignal = AbortSignal.any([runSignal, callTimeout.signal]);
			options.onActivity?.();
			const id = `${options.parentToolCallId}#${n}`;
			const policy = classifyCallPolicy(toolName, initialTool, rawRecord);
			const executionSignal =
				policy.kind === "parallel_dispatch" && toolName === "assign"
					? bindAssignBatch(callSignal, { type: "toolCall", id, name: toolName, arguments: rawRecord })
					: callSignal;
			try {
				return await scheduler.schedule({
					policy,
					signal: callSignal,
					defaultCwd: options.cwd,
					isParallelPolicyStillValid: () => {
						const currentTool = options.host.resolveTool(toolName);
						if (policy.kind === "parallel_dispatch")
							return currentTool !== undefined && currentTool === initialTool;
						return (
							isCodeModeReadOnlyTool(toolName, currentTool) && !isCodeModeMutatingTool(toolName, currentTool)
						);
					},
					admitCall: () =>
						startNestedCallViaPort<StartedNestedCall<ToolOutputFidelity>>(
							options.host,
							options.parentToolCallId,
							id,
							toolName,
							rawRecord,
							executionSignal,
						) as Promise<StartedNestedCall>,
					onNonReadOnly: () => ledger.markNonReadOnly(),
					onBodySettled: (started, outcome) => {
						if (started.isMutation && outcome.bodySucceeded) ledger.recordSettledMutation(started.mutationTarget);
						if (outcome.verifiedCheck !== undefined) ledger.recordCheck(outcome.verifiedCheck);
						return settleOutcome(
							n,
							toolName,
							startedCallMs,
							outcome as NestedCallOutcome,
							callTimeout.signal.aborted,
							started.args,
						);
					},
					onImmediateSettled: (settled) =>
						settleOutcome(
							n,
							toolName,
							startedCallMs,
							settled as NestedCallOutcome,
							callTimeout.signal.aborted,
							rawRecord,
						),
				});
			} catch (error) {
				if (
					error instanceof ToolRefusedError ||
					error instanceof ToolFailedError ||
					error instanceof ToolLimitError ||
					error instanceof ToolCancelledError
				) {
					throw error;
				}
				if (runSignal.aborted) {
					return failWith(n, toolName, "cancelled", startedCallMs, "the codemode run is ending");
				}
				if (callTimeout.signal.aborted) {
					return failWith(n, toolName, "limit", startedCallMs, "nested call timed out");
				}
				return failWith(
					n,
					toolName,
					"error",
					startedCallMs,
					error instanceof Error ? error.message : String(error),
				);
			} finally {
				callTimers.delete(callTimer);
				clearTimeout(callTimer);
			}
		})();

		const tracked = runPromise.then(
			() => undefined,
			() => undefined,
		);
		inflight.add(tracked);
		void tracked.finally(() => inflight.delete(tracked));
		return runPromise;
	};

	const runSearch = (queryOrOpts?: unknown): CodeModeSearchResult =>
		searchCodeModeCatalog(options.grantedTools, normalizeSearchOptions(queryOrOpts));

	const abort = (): void => {
		if (!ledger.markClosed()) return;
		for (const timer of callTimers) clearTimeout(timer);
		callTimers.clear();
		runAbort.abort(new Error("the codemode run ended"));
	};

	const drain = async (signal?: AbortSignal, graceMs = 250): Promise<void> => {
		if (inflight.size === 0) return;
		const settled = Promise.allSettled([...inflight]).then(() => undefined);
		if (!signal && graceMs <= 0) {
			await settled;
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		let unlinkSignal: (() => void) | undefined;
		const grace = new Promise<void>((resolve) => {
			const armGrace = () => {
				if (graceMs <= 0) {
					resolve();
					return;
				}
				timer = setTimeout(resolve, graceMs);
				timer.unref?.();
			};
			if (!signal || signal.aborted) {
				armGrace();
				return;
			}
			signal.addEventListener("abort", armGrace, { once: true });
			unlinkSignal = () => signal.removeEventListener("abort", armGrace);
		});
		try {
			await Promise.race([settled, grace]);
		} finally {
			unlinkSignal?.();
			if (timer !== undefined) clearTimeout(timer);
		}
	};

	return {
		toolsObject: createToolsObject(bindings, grantedMap, runSearch, invokeTool),
		snapshot: () => ledger.snapshot(),
		getImages: () => ledger.getImages(),
		getResumeAfterIdle: () => resumeAfterIdleText,
		abort,
		drain,
		close: () => {
			abort();
			ledger.freeze(inflight.size);
			return ledger.snapshot();
		},
	};
}
