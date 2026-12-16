import type { ImageContent } from "@caupulican/pi-ai";
import { validateToolArguments } from "@caupulican/pi-ai/validation";
import {
	type AgentTool,
	type AgentToolResult,
	type ExecutionContext,
	type ExecutionPathAuthority,
	readAgentToolExecutionError,
	readAgentToolPolicyDeniedError,
} from "../../kernel/index.ts";
import { prepareToolCallArguments, toolCallForm } from "../../kernel/tool-call-arguments.ts";
import { type BoundToolInvocation, bindToolInvocation } from "../../kernel/tool-invocation-binding.ts";
import { causeHeadline } from "../../kernel/utils/error-text.ts";
import { isCodeModeMutationTool, isCodeModeParallelDispatch, isCodeModeReadOnlyTool } from "../codemode/receipt.ts";
import { projectToolData } from "../codemode/tool-data.ts";
import { PATH_ALIAS_EXPANDER_SYMBOL, type PathAliasExpandableTool } from "../context/path-alias-tool-wrap.ts";
import { executedCheck } from "../models/initiative-proof.ts";
import { isUnchangedToolText } from "../security/untrusted-boundary.ts";
import { isNonNegativeSafeInteger, isPlainRecord } from "../util/value-guards.ts";
import type { ReadToolDetails } from "./schemas/read.ts";
import {
	readOutputContinuation,
	type ToolOutputFidelity,
	toolOutputFidelityFromResult,
} from "./tool-output-fidelity.ts";

/**
 * A tool call made from inside another admitted tool call (a `lookup` request, an `execute` tool call).
 * The carrying tool owns no authority of its own: each sub-call is resolved to the session's registered executor
 * for its tool, validated against that tool's schema, bound by that tool's own `bindInvocation`, admitted by the
 * surface (see {@link NestedCallAdmitter}) and executed by that tool's own `execute`. A sub-call the surface refuses
 * settles as a refusal; it is never run unadmitted.
 */

/**
 * What a sub-call is made for, named to the operator when the call is held: the check a watch would make, by the watch
 * (its routine id) and the call that arms it.
 */
export interface NestedCallPurpose {
	readonly kind: "watch_check";
	readonly watchId: string;
	readonly parentToolName: string;
}

/** An identifier a purpose names (a routine id, a tool name): letters, digits, `_`, `.` and `-`, as both are made. */
const PURPOSE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** A stored purpose a reader may name to the owner: a malformed one is not read. */
export function isNestedCallPurpose(value: unknown): value is NestedCallPurpose {
	if (typeof value !== "object" || value === null) return false;
	const watchId: unknown = Reflect.get(value, "watchId");
	const parentToolName: unknown = Reflect.get(value, "parentToolName");
	return (
		Reflect.get(value, "kind") === "watch_check" &&
		typeof watchId === "string" &&
		PURPOSE_IDENTIFIER.test(watchId) &&
		typeof parentToolName === "string" &&
		PURPOSE_IDENTIFIER.test(parentToolName)
	);
}

/** One sub-call a carrying tool asks its surface to admit. */
export interface NestedCall {
	/** Unique within the parent call (`<parent id>#<n>`). */
	readonly id: string;
	readonly toolName: string;
	/** Arguments already validated against the tool's own schema. */
	readonly args: Record<string, unknown>;
	/** The sub-call's own binding, as its tool acquired it. */
	readonly executionContext?: ExecutionContext;
	readonly pathAuthority?: ExecutionPathAuthority;
	/** What the parent makes this call for, when the operator would not tell it from the call alone. */
	readonly purpose?: NestedCallPurpose;
}

/** An admitted sub-call: start it right before its body, finish it with the body's result. */
export interface NestedCallAdmission {
	readonly kind: "admitted";
	/** Runs the hooks the surface registered for the start of the body. A policy refusal throws. */
	start(): void;
	/**
	 * Closes the call after its body returned or threw: the surface's result hooks and terminal records run, then its
	 * cleanups. Returns the policy-finalized content, details and error flag.
	 */
	finish(
		result: AgentToolResult<unknown>,
		isError: boolean,
		signal?: AbortSignal,
	): Promise<{ content: AgentToolResult<unknown>["content"]; details?: unknown; isError: boolean }>;
	/** Drops an admitted call whose body never started. */
	abandon(): void;
	/**
	 * Closes an admitted call its parent uses in place of running it (a watch arms the check it admitted): what the
	 * admission spent stays spent, as at a start (an owner approval it claimed is recorded as used), then its cleanups run.
	 * A policy refusal throws.
	 */
	consume(): void;
}

export interface NestedCallRefusal {
	readonly kind: "refused";
	/** What stopped the call, as a standalone call's refusal reads it (bounded where its gate bounds it). */
	readonly reason: string;
	/** The gate's next action, apart from the reason (a held call's draft and how it is released). */
	readonly correction?: string;
}

/**
 * The surface's admission of one sub-call of an admitted parent call, through the same checks a standalone call of
 * `call.toolName` faces. A surface with no admission to give refuses; it never admits by default.
 */
export type NestedCallAdmitter = (
	parentToolCallId: string,
	call: NestedCall,
	signal?: AbortSignal,
) => Promise<NestedCallAdmission | NestedCallRefusal>;

export interface NestedCallHost {
	/**
	 * The executor this surface registers under `name` (credential guard, scope envelopes, verification and
	 * directory binding included), or undefined when the surface withholds that tool.
	 */
	resolveTool(name: string): AgentTool | undefined;
	admit: NestedCallAdmitter;
}

export type NestedCallStatus = "ok" | "error" | "refused";

interface NestedOutputEvidence {
	/** Host result before the reporting hook; not projected to the script. */
	verifiedCheck?: boolean;
	producer?: ToolOutputFidelity;
	data?: Record<string, unknown>;
	readContinuation?: string;
	readSourceLines?: ReadToolDetails["sourceLines"];
	completeReadRangeFooter?: ReadToolDetails["completeRangeFooter"];
}

export interface NestedCallOutcome extends NestedOutputEvidence {
	status: NestedCallStatus;
	/** Physical body outcome before result hooks adjust the model-visible status. */
	bodySucceeded?: boolean;
	/** Set when cancellation hit the call or its admission/hooks via the supplied AbortSignal. */
	abortedReason?: string;
	/** Bounded, policy-finalized image blocks returned by the nested tool call. */
	images?: readonly ImageContent[];
	/** The tool's text; a refusal or a thrown failure reads `refused: <reason>` / `error: <message>`. */
	text: string;
	/** The bare reason of a refusal or a thrown failure. */
	reason?: string;
	/** True when an inner tool requested immediate turn termination (e.g. `self_compact` handoff). */
	readonly terminate?: boolean;
	/** Handoff disposition requested by an inner tool alongside `terminate`. */
	readonly handoff?: "resume_after_idle";
}

/** A sub-call that is admitted and waiting to run, or one already settled. */
export type StartedNestedCall =
	| {
			readonly args: Readonly<Record<string, unknown>>;
			readonly cwd?: string;
			readonly isMutation: boolean;
			readonly isReadOnly: boolean;
			readonly parallelDispatch?: boolean;
			readonly mutationTarget?: string;
			run: () => Promise<NestedCallOutcome>;
			/** Release the pre-acquired admission and binding if `run()` will never execute. */
			abandon: () => void;
	  }
	| { settled: NestedCallOutcome };

export function refusedNestedOutcome(diagnostic: string, correction?: string): NestedCallOutcome {
	const reason = correction ? `${diagnostic} ${correction}` : diagnostic;
	return { status: "refused", text: `refused: ${reason}`, reason };
}
const errorOutcome = (message: string): NestedCallOutcome => ({
	status: "error",
	text: `error: ${message}`,
	reason: message,
});

/** A thrown refusal is a guard answering before the operation; cancellation preserves abort reason; any other throw is failed. */
function outcomeFromThrown(error: unknown, signal?: AbortSignal): NestedCallOutcome {
	const denial = readAgentToolPolicyDeniedError(error);
	if (denial) return refusedNestedOutcome(denial.message, denial.correction);
	if (signal?.aborted) {
		const abortMessage = signal.reason !== undefined ? causeHeadline(signal.reason) : causeHeadline(error);
		const reason = abortMessage || "aborted";
		return { status: "error", text: `error: ${reason}`, reason, abortedReason: reason };
	}
	return errorOutcome(causeHeadline(error));
}

/** Retain only bounded evidence from the policy-finalized result. A rewritten body loses its line mapping. */
function finalizedEvidence(
	tool: string,
	details: unknown,
	content: AgentToolResult<unknown>["content"],
	originalBlocks: readonly (string | Pick<ImageContent, "data" | "mimeType">)[],
	originalRangeFooter: unknown,
): NestedOutputEvidence {
	const producer = toolOutputFidelityFromResult(tool, details);
	const evidence: NestedOutputEvidence = { ...(producer ? { producer } : {}) };
	const text = content[0]?.type === "text" ? content[0].text : undefined;
	const unchanged =
		originalBlocks.length === content.length &&
		originalBlocks.every((original, index) => {
			const block = content[index];
			return typeof original === "string"
				? block?.type === "text" && isUnchangedToolText(block, original)
				: block?.type === "image" && block.data === original.data && block.mimeType === original.mimeType;
		});
	evidence.data = projectToolData(tool, unchanged ? details : undefined, text);
	if (tool !== "read") return evidence;
	const original = originalBlocks[0];
	const originalText = typeof original === "string" ? original : undefined;
	if (content.some((block) => block.type === "image")) {
		return {
			...evidence,
			producer: { ...producer, clipped: true },
			readContinuation: "attached in the execute tool result",
		};
	}
	if (
		!unchanged ||
		content[0]?.type !== "text" ||
		originalText !== content[0].text ||
		!isPlainRecord(details) ||
		details.truncated === true
	)
		return evidence;
	const continuation = readOutputContinuation(details);
	if (continuation) evidence.readContinuation = continuation;
	const footer = details.completeRangeFooter;
	if (
		content.length === 1 &&
		footer === originalRangeFooter &&
		isPlainRecord(footer) &&
		isNonNegativeSafeInteger(footer.start) &&
		isNonNegativeSafeInteger(footer.end) &&
		footer.start < footer.end &&
		footer.end <= originalText.length
	) {
		evidence.completeReadRangeFooter = { start: footer.start, end: footer.end };
	}
	const source = details.sourceLines;
	if (
		isPlainRecord(source) &&
		isNonNegativeSafeInteger(source.first) &&
		source.first > 0 &&
		isNonNegativeSafeInteger(source.count) &&
		Number.isSafeInteger(source.first + source.count)
	) {
		evidence.readSourceLines = { first: source.first, count: source.count };
	}
	return evidence;
}

function contentText(content: AgentToolResult<unknown>["content"]): string {
	const images = content.filter((block) => block.type === "image").length;
	const text = content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	if (images === 0) return text;
	return `${text}${text ? "\n" : ""}[${images} attached image${images === 1 ? "" : "s"} included in the execute tool result]`;
}

function classifyNestedMutation(
	toolName: string,
	executor: AgentTool,
	expandedArgs: Readonly<Record<string, unknown>>,
): { isMutation: boolean; mutationTarget: string | undefined } {
	const pathFallback =
		typeof expandedArgs.path === "string" && expandedArgs.path.length > 0 ? expandedArgs.path : undefined;
	if (executor.readOnly === true) {
		return { isMutation: false, mutationTarget: undefined };
	}
	if (typeof executor.mutationTarget === "function") {
		try {
			const target = executor.mutationTarget(expandedArgs);
			if (typeof target === "string" && target.length > 0) {
				return { isMutation: true, mutationTarget: target };
			}
			return { isMutation: false, mutationTarget: undefined };
		} catch {
			return { isMutation: true, mutationTarget: pathFallback };
		}
	}
	if (isCodeModeMutationTool(toolName)) {
		return { isMutation: true, mutationTarget: pathFallback };
	}
	return { isMutation: false, mutationTarget: undefined };
}

/** A sub-call is never handed off: it runs in its foreground form, the one a call that asked for a background task gets. */
function validatedArguments(tool: AgentTool, id: string, args: Record<string, unknown>): Record<string, unknown> {
	const toolCall = prepareToolCallArguments(tool, { type: "toolCall", id, name: tool.name, arguments: args });
	return toolCallForm(tool, validateToolArguments(tool, toolCall, { repairEnabled: false })).arguments;
}

/**
 * Prepares one sub-call up to admission: resolve the tool, validate the arguments against its schema, acquire its
 * binding, ask the surface to admit it. The returned `run` starts the admitted body and settles it as one outcome;
 * whatever goes wrong around it settles that sub-call only and never rejects.
 */
export async function startNestedCall(
	host: NestedCallHost,
	parentToolCallId: string,
	id: string,
	toolName: string,
	rawArgs: Record<string, unknown>,
	signal: AbortSignal | undefined,
): Promise<StartedNestedCall> {
	const tool = host.resolveTool(toolName);
	if (!tool) return { settled: refusedNestedOutcome(`the ${toolName} tool is not available in this session`) };
	let args: Record<string, unknown>;
	try {
		args = validatedArguments(tool, id, rawArgs);
	} catch (error) {
		return { settled: errorOutcome(`invalid request: ${causeHeadline(error)}`) };
	}
	let binding: BoundToolInvocation | undefined;
	let admission: NestedCallAdmission | NestedCallRefusal;
	try {
		binding = tool.bindInvocation ? await bindToolInvocation(tool, id, args, signal) : undefined;
		admission = await host.admit(
			parentToolCallId,
			{
				id,
				toolName,
				args,
				...(binding ? { executionContext: binding.executionContext } : {}),
				...(binding?.pathAuthority ? { pathAuthority: binding.pathAuthority } : {}),
			},
			signal,
		);
	} catch (error) {
		binding?.release();
		if (signal?.aborted) return { settled: outcomeFromThrown(error, signal) };
		return { settled: refusedNestedOutcome(`not admitted (${causeHeadline(error)})`) };
	}
	if (admission.kind === "refused") {
		binding?.release();
		return { settled: refusedNestedOutcome(admission.reason, admission.correction) };
	}
	const executor = binding?.tool ?? tool;
	let claimed = false;
	const abandon = (): void => {
		if (claimed) return;
		claimed = true;
		try {
			admission.abandon();
		} finally {
			binding?.release();
		}
	};
	let isMutation: boolean;
	let isReadOnly: boolean;
	let mutationTarget: string | undefined;
	try {
		const aliasExpander =
			(executor as PathAliasExpandableTool)[PATH_ALIAS_EXPANDER_SYMBOL] ??
			(tool as PathAliasExpandableTool)[PATH_ALIAS_EXPANDER_SYMBOL];
		const expandedRaw = aliasExpander ? aliasExpander(args) : args;
		const expandedArgs = isPlainRecord(expandedRaw) ? expandedRaw : args;
		({ isMutation, mutationTarget } = classifyNestedMutation(toolName, executor, expandedArgs));
		isReadOnly = !isMutation && isCodeModeReadOnlyTool(toolName, executor);
	} catch (error) {
		abandon();
		if (signal?.aborted) return { settled: outcomeFromThrown(error, signal) };
		return { settled: errorOutcome(`failed to prepare nested call: ${causeHeadline(error)}`) };
	}
	return {
		args,
		...(binding?.executionContext.cwd ? { cwd: binding.executionContext.cwd } : {}),
		isMutation,
		isReadOnly,
		parallelDispatch: isCodeModeParallelDispatch(toolName, args, binding?.invocation ?? executor),
		...(mutationTarget ? { mutationTarget } : {}),
		abandon,
		run: async () => {
			if (claimed) return outcomeFromThrown(signal?.reason, signal);
			claimed = true;
			try {
				if (signal?.aborted) {
					admission.abandon();
					return outcomeFromThrown(signal.reason, signal);
				}
				try {
					admission.start();
				} catch (error) {
					admission.abandon();
					return outcomeFromThrown(error, signal);
				}
				if (signal?.aborted) {
					admission.abandon();
					return outcomeFromThrown(signal.reason, signal);
				}
				let result: AgentToolResult<unknown>;
				let thrown: NestedCallOutcome | undefined;
				try {
					result = await executor.execute(id, args as never, signal);
				} catch (error) {
					const denial = readAgentToolPolicyDeniedError(error);
					if (denial) {
						admission.abandon();
						return refusedNestedOutcome(denial.message, denial.correction);
					}
					thrown = outcomeFromThrown(error, signal);
					result = {
						content: [{ type: "text", text: thrown.text }],
						details: readAgentToolExecutionError(error)?.details,
						isError: true,
					};
				}
				const originalBlocks = result.content.map((block) =>
					block.type === "text" ? block.text : { data: block.data, mimeType: block.mimeType },
				);
				const originalRangeFooter = isPlainRecord(result.details) ? result.details.completeRangeFooter : undefined;
				let content = result.content;
				const bodySucceeded = thrown === undefined && result.isError !== true;
				const check = executedCheck(toolName, result.details);
				let isError = !bodySucceeded;
				let hookNote = "";
				let hookAborted: string | undefined;
				let evidence: NestedOutputEvidence = {};
				let finishedImages: ImageContent[] = [];
				try {
					const finished = await admission.finish(result, isError, signal);
					({ content, isError } = finished);
					evidence = finalizedEvidence(toolName, finished.details, content, originalBlocks, originalRangeFooter);
					if (check !== undefined && check === executedCheck(toolName, finished.details))
						evidence.verifiedCheck = check && bodySucceeded && !isError;
					finishedImages = content.filter((block): block is ImageContent => block.type === "image");
				} catch (error) {
					if (signal?.aborted) {
						hookAborted = signal.reason !== undefined ? causeHeadline(signal.reason) : causeHeadline(error);
					}
					// The operation ran; a failed result hook is told, not turned into a different result.
					hookNote = `\n[result hooks failed: ${causeHeadline(error)}]`;
				}
				if (thrown) return thrown;
				if (hookAborted !== undefined) {
					return {
						status: "error",
						bodySucceeded,
						abortedReason: hookAborted || "aborted",
						reason: hookAborted || "aborted",
						text: `${contentText(content)}${hookNote}`,
						...evidence,
					};
				}
				return {
					status: isError ? "error" : "ok",
					bodySucceeded,
					text: `${contentText(content)}${hookNote}`,
					...(finishedImages.length > 0 ? { images: finishedImages } : {}),
					...(!isError && result.terminate === true && result.handoff === "resume_after_idle"
						? { terminate: true as const, handoff: "resume_after_idle" as const }
						: {}),
					...evidence,
				};
			} catch (error) {
				// A sub-call settles as its own outcome; whatever went wrong around it never rejects its siblings.
				return outcomeFromThrown(error, signal);
			} finally {
				binding?.release();
			}
		},
	};
}
