/**
 * In-process CodeMode tool bridge routing confined script `tools.*` calls through `startNestedCall`.
 */

import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { ImageContent } from "@caupulican/pi-ai";
import { normalizePath, resolvePath } from "../../kernel/utils/paths.ts";
import { formatSize, truncateHead } from "../../kernel/utils/truncate.ts";
import {
	type NestedCallHost,
	type NestedCallOutcome,
	type StartedNestedCall,
	startNestedCall,
} from "../tools/nested-tool-call.ts";
import { expandPath } from "../tools/path-utils.ts";
import {
	acquireConcurrencyPoolSlot,
	type ConcurrencyPoolBucket,
	createConcurrencyLimiter,
	poolAbortError,
} from "../tools/search-tool-runtime.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import {
	type CodeModeSearchInput,
	type CodeModeSearchResult,
	type CodeModeSourceTool,
	resolveCodeModeToolBindings,
	searchCodeModeCatalog,
} from "./catalog.ts";
import {
	MAX_CODEMODE_CONCURRENT_ADMISSIONS,
	MAX_CODEMODE_CONCURRENT_CALLS,
	MAX_CODEMODE_CONCURRENT_PROCESS_CALLS,
	MAX_CODEMODE_CONCURRENT_SEARCH_CALLS,
	MAX_CODEMODE_IMAGE_BYTES,
	MAX_CODEMODE_IMAGES,
	MAX_CODEMODE_TIMEOUT_SECONDS,
	MAX_CODEMODE_TOOL_RESULT_BYTES,
	MAX_CODEMODE_TRACE_LINES,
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
	type CodeModeTraceEntry,
	isCodeModeHeavyTool,
	isCodeModeMutatingTool,
	isCodeModeParallelAdmitTool,
	isCodeModeReadOnlyTool,
	isCodeModeSearchTool,
} from "./receipt.ts";

export interface CodeModeBridgeOptions {
	readonly host: NestedCallHost;
	readonly parentToolCallId: string;
	readonly grantedTools: readonly CodeModeSourceTool[];
	readonly maxCalls: number;
	readonly cwd?: string;
	readonly signal?: AbortSignal;
	readonly onProgress?: (snapshot: () => CodeModeReport) => void;
}

export interface CodeModeBridge {
	readonly toolsObject: Record<string, unknown>;
	snapshot(): CodeModeReport;
	getImages(): readonly ImageContent[];
	abort(): void;
	drain(signal?: AbortSignal, graceMs?: number): Promise<void>;
	close(): CodeModeReport;
}

function emptyOutcomes(): Record<CodeModeOutcome, number> {
	return { ok: 0, refused: 0, error: 0, limit: 0, cancelled: 0 };
}

function createKeyedConcurrencyLimiter(
	limitPerKey = 1,
): <T>(key: string, task: () => Promise<T>, signal?: AbortSignal) => Promise<T> {
	const buckets = new Map<string, ConcurrencyPoolBucket>();
	return (key, task, signal) => {
		if (signal?.aborted) return Promise.reject(poolAbortError(signal));
		let bucket = buckets.get(key);
		if (!bucket) {
			bucket = { active: 0, waiters: new Set() };
			buckets.set(key, bucket);
		}
		return acquireConcurrencyPoolSlot(bucket, limitPerKey, task, signal, () => {
			if (buckets.get(key) === bucket) buckets.delete(key);
		});
	};
}

const sharedMutationByPath = createKeyedConcurrencyLimiter(1);

function foldNativeCase(filePath: string): string {
	return process.platform === "win32" || process.platform === "darwin" ? filePath.toLowerCase() : filePath;
}

function isEnoent(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function canonicalizeMutationPath(normalized: string, isWin: boolean): string {
	const sepPattern = isWin ? /[\\/]/ : /\//;
	const api = isWin ? win32 : posix;
	let root = api.parse(normalized).root;
	const pending = normalized.slice(root.length).split(sepPattern);
	if (isWin && !pending.includes("..")) {
		try {
			return foldNativeCase(realpathSync(normalized));
		} catch (error) {
			if (!isEnoent(error)) return foldNativeCase(normalized);
		}
	}
	let resolved: string[] = [];
	let missingPrefix = false;
	let hops = 0;

	while (pending.length > 0) {
		const seg = pending.shift();
		if (seg === undefined || seg === "" || seg === ".") continue;
		if (seg === "..") {
			if (resolved.length > 0 && resolved[resolved.length - 1] !== "..") {
				resolved.pop();
			} else if (root.length === 0) {
				resolved.push("..");
			}
			continue;
		}
		if (missingPrefix) {
			resolved.push(seg);
			continue;
		}
		const candidate = api.join(root, ...resolved, seg);
		try {
			const stat = lstatSync(candidate);
			if (stat.isSymbolicLink() && hops < 40) {
				hops++;
				const target = readlinkSync(candidate);
				if (api.isAbsolute(target)) {
					const targetRoot = api.parse(target).root;
					root = targetRoot;
					resolved = [];
					pending.unshift(...target.slice(targetRoot.length).split(sepPattern));
				} else {
					pending.unshift(...target.split(sepPattern));
				}
				continue;
			}
			resolved.push(seg);
		} catch (error) {
			if (!isEnoent(error)) return foldNativeCase(normalized);
			missingPrefix = true;
			resolved.push(seg);
		}
	}
	return foldNativeCase(api.join(root, ...resolved));
}

function normalizeMutationPathKey(rawPath: string | undefined, cwd?: string): string {
	if (typeof rawPath !== "string" || rawPath.length === 0) return "*";
	const isWin =
		process.platform === "win32" ||
		(cwd !== undefined && (/^[A-Za-z]:[\\/]/.test(cwd) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(cwd)));
	if (isWin) {
		if (rawPath.trim().length === 0) return "*";
		const winInputOptions = {
			flavor: "win32" as const,
			normalizeUnicodeSpaces: true,
			stripAtPrefix: true,
			...(process.platform === "win32" ? { homeDir: homedir() } : { expandTilde: false }),
		};
		let unwrapped = normalizePath(rawPath, winInputOptions).replaceAll("/", "\\");
		if (/^\\\\\?\\UNC\\/i.test(unwrapped)) {
			unwrapped = `\\\\${unwrapped.slice(8)}`;
		} else if (unwrapped.startsWith("\\\\?\\")) {
			unwrapped = unwrapped.slice(4);
		}
		const winBaseCwd =
			cwd !== undefined && (/^[A-Za-z]:[\\/]/.test(cwd) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(cwd)) ? cwd : undefined;
		let normalized =
			(!win32.isAbsolute(unwrapped) && winBaseCwd === undefined) || /^[A-Za-z]:(?![\\/])/u.test(unwrapped)
				? win32.normalize(unwrapped)
				: resolvePath(unwrapped, winBaseCwd ?? "C:\\", {
						flavor: "win32",
						normalizeUnicodeSpaces: false,
						stripAtPrefix: false,
						expandTilde: false,
					});
		if (normalized.length > 3 && normalized.endsWith("\\") && !normalized.endsWith(":\\")) {
			normalized = normalized.replace(/\\+$/, "");
		}
		return process.platform === "win32" ? canonicalizeMutationPath(normalized, true) : normalized.toLowerCase();
	}
	const expanded = expandPath(rawPath);
	const hasPosixCwd = cwd !== undefined && cwd.length > 0;
	let joined = hasPosixCwd && !posix.isAbsolute(expanded) ? `${cwd.replace(/\/+$/, "") || "/"}/${expanded}` : expanded;
	if (joined.length > 1) joined = joined.replace(/\/+$/, "") || "/";
	return canonicalizeMutationPath(joined, false);
}

function waitForSignalOrPromise(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(poolAbortError(signal));
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => reject(poolAbortError(signal));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
		);
	});
}

function clipOneLine(text: string, maxChars: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1)}…`;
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

function linkParentAbort(parent?: AbortSignal): { controller: AbortController; unlink: () => void } {
	const controller = new AbortController();
	const onAbort = (): void => controller.abort(parent?.reason);
	if (parent?.aborted) {
		onAbort();
		return { controller, unlink: () => {} };
	}
	parent?.addEventListener("abort", onAbort, { once: true });
	return {
		controller,
		unlink: () => parent?.removeEventListener("abort", onAbort),
	};
}

/**
 * Create an in-process bridge exposing `toolsObject` to a confined CodeMode script.
 * All admitted tool calls share the parent call's host admission, mutation serialization, and abort lifecycle.
 */
export function createCodeModeBridge(options: CodeModeBridgeOptions): CodeModeBridge {
	const startedAt = Date.now();
	const bindings = resolveCodeModeToolBindings(options.grantedTools);
	const grantedMap = new Map<string, CodeModeSourceTool>(
		bindings.map((binding) => [binding.entry.name, binding.tool]),
	);
	const { controller: runAbort, unlink: unlinkParentAbort } = linkParentAbort(options.signal);

	let calls = 0;
	let closed = false;
	let reportFrozen = false;
	let unsettledAfterAbort = 0;
	const toolsUsed: string[] = [];
	const byTool: Record<string, number> = Object.create(null);
	const outcomes = emptyOutcomes();
	const trace: CodeModeTraceEntry[] = [];
	const changedPaths: string[] = [];
	const changedPathSet = new Set<string>();
	const attachedImages: ImageContent[] = [];
	let attachedImageBytes = 0;
	let settledMutations = 0;
	let nonReadOnlyInvoked = false;
	const inflight = new Set<Promise<void>>();
	const callTimers = new Set<ReturnType<typeof setTimeout>>();
	let admissionTail: Promise<unknown> = Promise.resolve();
	const runBody = createConcurrencyLimiter(MAX_CODEMODE_CONCURRENT_CALLS);
	const runProcess = createConcurrencyLimiter(MAX_CODEMODE_CONCURRENT_PROCESS_CALLS);
	const runSearchTool = createConcurrencyLimiter(MAX_CODEMODE_CONCURRENT_SEARCH_CALLS);
	const runParallelAdmission = createConcurrencyLimiter(MAX_CODEMODE_CONCURRENT_ADMISSIONS);

	const snapshot = (): CodeModeReport => ({
		tools: [...toolsUsed],
		calls,
		byTool: { ...byTool },
		outcomes: { ...outcomes },
		ms: Date.now() - startedAt,
		trace: [...trace],
		readOnly: !nonReadOnlyInvoked && settledMutations === 0,
		...(settledMutations > 0 ? { settledMutations, changedPaths: [...changedPaths] } : {}),
		...(unsettledAfterAbort > 0 ? { unsettledAfterAbort } : {}),
	});

	const recordToolUse = (toolName: string): void => {
		if (reportFrozen) return;
		if (!(toolName in byTool)) toolsUsed.push(toolName);
		byTool[toolName] = (byTool[toolName] ?? 0) + 1;
	};

	const recordSettlement = (
		n: number,
		toolName: string,
		outcome: CodeModeOutcome,
		startedCallMs: number,
		reason?: string,
	): void => {
		if (reportFrozen) return;
		outcomes[outcome]++;
		if (trace.length < MAX_CODEMODE_TRACE_LINES) {
			trace.push({
				n,
				tool: toolName,
				outcome,
				ms: Date.now() - startedCallMs,
				...(reason ? { reason: clipOneLine(reason, MAX_CODEMODE_TRACE_REASON_CHARS) } : {}),
			});
		}
		options.onProgress?.(snapshot);
	};

	const failWith = (
		n: number,
		toolName: string,
		outcome: Exclude<CodeModeOutcome, "ok">,
		startedCallMs: number,
		message: string,
	): never => {
		const bounded = boundResultText(message);
		recordSettlement(n, toolName, outcome, startedCallMs, bounded);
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

	const retainOutcomeImages = (images: readonly ImageContent[] | undefined): void => {
		if (reportFrozen || !images?.length) return;
		for (const image of images) {
			if (attachedImages.length >= MAX_CODEMODE_IMAGES) break;
			const bytes = Buffer.byteLength(image.data, "utf8");
			if (attachedImageBytes + bytes > MAX_CODEMODE_IMAGE_BYTES) continue;
			attachedImages.push(image);
			attachedImageBytes += bytes;
		}
	};

	const settleOutcome = (
		n: number,
		toolName: string,
		startedCallMs: number,
		outcome: NestedCallOutcome,
		callTimedOut: boolean,
	): string => {
		if (outcome.status === "ok") {
			retainOutcomeImages(outcome.images);
			recordSettlement(n, toolName, "ok", startedCallMs);
			return boundResultText(outcome.text);
		}
		if (runAbort.signal.aborted) {
			return failWith(
				n,
				toolName,
				"cancelled",
				startedCallMs,
				outcome.abortedReason ?? "the codemode run is ending",
			);
		}
		if (callTimedOut) {
			return failWith(n, toolName, "limit", startedCallMs, "nested call timed out");
		}
		if (outcome.abortedReason !== undefined) {
			return failWith(n, toolName, "cancelled", startedCallMs, outcome.abortedReason);
		}
		return failWith(n, toolName, outcome.status, startedCallMs, outcome.reason ?? outcome.text);
	};

	const invokeTool = (requested: string, rawArgs: unknown): Promise<string> => {
		const available = grantedMap.has(requested);
		const toolName = available ? requested : requested.slice(0, MAX_CODEMODE_TRACE_REASON_CHARS);
		const n = ++calls;
		const startedCallMs = Date.now();
		if (n <= options.maxCalls) recordToolUse(toolName);

		const runPromise = (async (): Promise<string> => {
			if (!reportFrozen && (!available || toolName === CODEMODE_EXECUTE_TOOL_NAME || toolName === "tool_search")) {
				nonReadOnlyInvoked = true;
			}
			if (closed || runAbort.signal.aborted) {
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
			if (
				!reportFrozen &&
				(!isCodeModeReadOnlyTool(toolName, toolHint) || isCodeModeMutatingTool(toolName, toolHint))
			) {
				nonReadOnlyInvoked = true;
			}
			const provided = rawArgs === undefined ? {} : rawArgs;
			if (!isPlainRecord(provided)) {
				return failWith(n, toolName, "error", startedCallMs, "tool arguments must be an object");
			}

			let rawRecord: Record<string, unknown>;
			try {
				rawRecord = structuredClone(provided);
			} catch {
				return failWith(n, toolName, "error", startedCallMs, "tool arguments must contain only data");
			}
			const callTimeout = new AbortController();
			const callTimer = setTimeout(() => {
				callTimers.delete(callTimer);
				callTimeout.abort(new Error(`not settled within ${MAX_CODEMODE_TIMEOUT_SECONDS} seconds`));
			}, MAX_CODEMODE_TIMEOUT_SECONDS * 1000);
			callTimer.unref?.();
			callTimers.add(callTimer);
			const callSignal = AbortSignal.any([runAbort.signal, callTimeout.signal]);
			const id = `${options.parentToolCallId}#${n}`;
			const heavy = isCodeModeHeavyTool(toolName);
			const searchTool = isCodeModeSearchTool(toolName);
			const parallelAdmit = isCodeModeParallelAdmitTool(toolName) && isCodeModeReadOnlyTool(toolName, initialTool);
			let abandonStarted: (() => void) | undefined;
			const runBodyWithSearchCap = async (
				started: Extract<StartedNestedCall, { run: () => Promise<NestedCallOutcome> }>,
			): Promise<string> => {
				const { run, abandon } = started;
				abandonStarted = abandon;
				const guardedRun = async (): Promise<NestedCallOutcome> => {
					callSignal.throwIfAborted();
					return run();
				};
				// Acquire the process or search slot before the general body slot so queued work cannot starve I/O.
				const outcome = await (heavy
					? runProcess(() => runBody(guardedRun, callSignal), callSignal)
					: searchTool
						? runSearchTool(() => runBody(guardedRun, callSignal), callSignal)
						: runBody(guardedRun, callSignal));
				if (!reportFrozen && started.isMutation && outcome.bodySucceeded) {
					settledMutations++;
					const path = started.mutationTarget;
					if (typeof path === "string" && path.length > 0 && !changedPathSet.has(path)) {
						changedPathSet.add(path);
						changedPaths.push(path);
					}
				}
				return settleOutcome(n, toolName, startedCallMs, outcome, callTimeout.signal.aborted);
			};
			const startLockedBody = (
				started: Extract<StartedNestedCall, { run: () => Promise<NestedCallOutcome> }>,
			): Promise<string> => {
				abandonStarted = started.abandon;
				if (!reportFrozen && (!started.isReadOnly || started.isMutation)) {
					nonReadOnlyInvoked = true;
				}
				if (!started.isMutation) return runBodyWithSearchCap(started);
				const key = normalizeMutationPathKey(started.mutationTarget, started.cwd ?? options.cwd);
				return sharedMutationByPath(key, () => runBodyWithSearchCap(started), callSignal);
			};
			const executeCall = async (): Promise<string> => {
				// Reserve this call's FIFO slot synchronously at dispatch so a parallelAdmit call
				// that reroutes to serial admission keeps its original order ahead of later calls.
				const prevAdmission = admissionTail;
				const step = Promise.withResolvers<void>();
				admissionTail = Promise.allSettled([prevAdmission, step.promise]).then(() => undefined);
				let stepResolved = false;
				const finishStep = (): void => {
					if (!stepResolved) {
						stepResolved = true;
						step.resolve();
					}
				};
				const runAtReservedPosition = async (): Promise<string> => {
					let runPromise: Promise<string>;
					try {
						await waitForSignalOrPromise(prevAdmission, callSignal);
						const started = await startNestedCall(
							options.host,
							options.parentToolCallId,
							id,
							toolName,
							rawRecord,
							callSignal,
						);
						if (!("run" in started)) {
							return settleOutcome(n, toolName, startedCallMs, started.settled, callTimeout.signal.aborted);
						}
						// Synchronously initiate sharedMutationByPath before finishStep() wakes the next waiter
						// so per-path lock acquisition/queueing stays in strict FIFO admission order.
						runPromise = startLockedBody(started);
					} finally {
						finishStep();
					}
					return await runPromise;
				};

				if (parallelAdmit) {
					let rerouting = false;
					try {
						const started = await runParallelAdmission(async () => {
							const currentTool = options.host.resolveTool(toolName);
							if (
								!isCodeModeReadOnlyTool(toolName, currentTool) ||
								isCodeModeMutatingTool(toolName, currentTool)
							) {
								if (!reportFrozen) nonReadOnlyInvoked = true;
								return undefined;
							}
							return await startNestedCall(
								options.host,
								options.parentToolCallId,
								id,
								toolName,
								rawRecord,
								callSignal,
							);
						}, callSignal);
						if (started === undefined) {
							rerouting = true;
							return await runAtReservedPosition();
						}
						if (!("run" in started)) {
							finishStep();
							return settleOutcome(n, toolName, startedCallMs, started.settled, callTimeout.signal.aborted);
						}
						if (started.isMutation || !started.isReadOnly) {
							if (!reportFrozen) nonReadOnlyInvoked = true;
							started.abandon();
							rerouting = true;
							return await runAtReservedPosition();
						}
						finishStep();
						return await startLockedBody(started);
					} finally {
						if (!rerouting) finishStep();
					}
				}

				return await runAtReservedPosition();
			};
			try {
				return await executeCall();
			} catch (error) {
				try {
					abandonStarted?.();
				} catch {
					// Preserve the primary invocation error over secondary sub-call cleanup failures.
				}
				if (
					error instanceof ToolRefusedError ||
					error instanceof ToolFailedError ||
					error instanceof ToolLimitError ||
					error instanceof ToolCancelledError
				) {
					throw error;
				}
				if (runAbort.signal.aborted)
					return failWith(n, toolName, "cancelled", startedCallMs, "the codemode run is ending");
				if (callTimeout.signal.aborted)
					return failWith(n, toolName, "limit", startedCallMs, "nested call timed out");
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

	const toolsObject: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	toolsObject.search = runSearch;
	toolsObject.execute = (args?: unknown) => invokeTool(CODEMODE_EXECUTE_TOOL_NAME, args);
	toolsObject.call = (name: unknown, args?: unknown) => {
		if (typeof name !== "string" || name.length === 0) {
			return Promise.reject(new ToolFailedError("call", "tool name must be a non-empty string"));
		}
		if (name === CODEMODE_SEARCH_TOOL_NAME) {
			return Promise.resolve(runSearch(args));
		}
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

	for (const binding of bindings) {
		const { entry, namespace, member, safeNamespace, safeMember, safeFlatName } = binding;
		const fn = (args?: unknown) => invokeTool(entry.name, args);
		if (!(entry.name in toolsObject)) {
			toolsObject[entry.name] = fn;
		}
		if (safeFlatName && !(safeFlatName in toolsObject)) {
			toolsObject[safeFlatName] = fn;
		}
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

	for (const nsObj of namespaceObjects.values()) {
		Object.freeze(nsObj);
	}
	Object.freeze(toolsObject);

	const abort = (): void => {
		if (closed) return;
		closed = true;
		for (const timer of callTimers) clearTimeout(timer);
		callTimers.clear();
		runAbort.abort(new Error("the codemode run ended"));
		unlinkParentAbort();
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
			if (!signal) {
				armGrace();
				return;
			}
			if (signal.aborted) {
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

	const close = (): CodeModeReport => {
		abort();
		if (!reportFrozen) {
			unsettledAfterAbort = inflight.size;
			reportFrozen = true;
		}
		return snapshot();
	};

	return {
		toolsObject,
		snapshot,
		getImages: () => [...attachedImages],
		abort,
		drain,
		close,
	};
}
