import { isDeepStrictEqual } from "node:util";
import type { ImageContent } from "@caupulican/pi-ai";
import { validateToolArguments } from "@caupulican/pi-ai/validation";
import {
	type AgentTool,
	type AgentToolResult,
	readAgentToolExecutionError,
	readAgentToolPolicyDeniedError,
} from "../../kernel/index.ts";
import type {
	NestedCallOutcome as BaseNestedCallOutcome,
	NestedOutputEvidence as BaseNestedOutputEvidence,
	StartedNestedCall as BaseStartedNestedCall,
	NestedCallAdmission,
	NestedCallHost,
	NestedCallRefusal,
} from "../../kernel/tool-contracts/nested-tool-call-contracts.ts";

export {
	isNestedCallPurpose,
	type NestedCall,
	type NestedCallAdmission,
	type NestedCallAdmitter,
	type NestedCallHost,
	type NestedCallPurpose,
	type NestedCallRefusal,
	type NestedCallStatus,
} from "../../kernel/tool-contracts/nested-tool-call-contracts.ts";

import { prepareToolCallArguments, toolCallForm } from "../../kernel/tool-call-arguments.ts";
import { type BoundToolInvocation, bindToolInvocation } from "../../kernel/tool-invocation-binding.ts";
import { causeHeadline } from "../../kernel/utils/error-text.ts";
import { retainedVerificationDetails } from "../../kernel/verification-obligations.ts";
import { isCodeModeMutationTool, isCodeModeParallelDispatch, isCodeModeReadOnlyTool } from "../codemode/receipt.ts";
import { projectToolData } from "../codemode/tool-data.ts";
import { PATH_ALIAS_EXPANDER_SYMBOL, type PathAliasExpandableTool } from "../context/path-alias-tool-wrap.ts";
import { registerToolSurfaceAdapters } from "../execution/runtime-ports.ts";
import { executedCheck } from "../models/initiative-proof.ts";
import { redactKnownSecrets, redactTokenShapes } from "../security/secret-text.ts";
import { isUnchangedToolText } from "../security/untrusted-boundary.ts";
import { isNonNegativeSafeInteger, isPlainRecord } from "../util/value-guards.ts";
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

type NestedOutputEvidence = BaseNestedOutputEvidence<ToolOutputFidelity>;

export type NestedCallOutcome = BaseNestedCallOutcome<ToolOutputFidelity>;

/** A sub-call that is admitted and waiting to run, or one already settled. */
export type StartedNestedCall = BaseStartedNestedCall<ToolOutputFidelity>;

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

const MAX_NESTED_OUTPUT_EXCERPT_CHARS = 512;
const COMMAND_EVIDENCE_TOOLS = new Set(["bash", "python", "run_process"]);

function boundedNestedExcerpt(toolName: string, content: AgentToolResult<unknown>["content"]): string | undefined {
	if (!COMMAND_EVIDENCE_TOOLS.has(toolName)) return undefined;
	const raw = contentText(content);
	if (!raw) return undefined;
	const safe = redactTokenShapes(redactKnownSecrets(raw));
	return safe.length > MAX_NESTED_OUTPUT_EXCERPT_CHARS ? safe.slice(0, MAX_NESTED_OUTPUT_EXCERPT_CHARS) : safe;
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
				// A hook can mutate details in place while leaving the display text intact.
				const laneReceipt = toolName === "worktree_sync" ? projectToolData(toolName, result.details) : undefined;
				const check = executedCheck(toolName, result.details);
				const preVerification = retainedVerificationDetails(result.details)?.piVerification;
				let isError = !bodySucceeded;
				let hookNote = "";
				let hookAborted: string | undefined;
				let evidence: NestedOutputEvidence = {};
				let finishedImages: ImageContent[] = [];
				try {
					const finished = await admission.finish(result, isError, signal);
					({ content, isError } = finished);
					evidence = finalizedEvidence(toolName, finished.details, content, originalBlocks, originalRangeFooter);
					if (laneReceipt && (!bodySucceeded || isError || !isDeepStrictEqual(laneReceipt, evidence.data)))
						evidence.data = projectToolData(toolName, undefined);
					if (check !== undefined && check === executedCheck(toolName, finished.details))
						evidence.verifiedCheck = check && bodySucceeded && !isError;
					const postVerification = retainedVerificationDetails(finished.details)?.piVerification;
					if (preVerification !== undefined && isDeepStrictEqual(preVerification, postVerification))
						evidence.piVerification = structuredClone(preVerification);
					const outputExcerpt = boundedNestedExcerpt(toolName, content);
					if (outputExcerpt !== undefined) evidence.outputExcerpt = outputExcerpt;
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

registerToolSurfaceAdapters({ startNestedCall });
