/** Creates local failure messages and closes a started turn when no provider reply can close it. */
import type { AssistantMessage, ToolResultMessage } from "@caupulican/pi-ai/types";
import type { AgentEventSink } from "./agent-loop.ts";
import type { AgentLoopConfig } from "./loop-config.ts";
import { type AgentMessage, describeThrownToolError } from "./types.ts";
import { createEmptyUsage } from "./usage.ts";

/**
 * A named abort (`agent.abort("send now")`) keeps its name in the aborted message so a transcript
 * can tell it from Escape. Unnamed aborts and non-abort failures keep their message as is.
 */
export function abortedErrorMessage(
	base: string | undefined,
	aborted: boolean,
	abortReason: unknown,
): string | undefined {
	if (!aborted || typeof abortReason !== "string" || abortReason.length === 0) return base;
	const text = base ?? "Operation aborted";
	return text === abortReason ? `Operation aborted (${abortReason})` : `${text} (${abortReason})`;
}

export function createLoopFailureMessage(
	error: unknown,
	model: AgentLoopConfig["model"],
	aborted: boolean,
	abortReason?: unknown,
): AssistantMessage {
	const errorMessage = abortedErrorMessage(describeThrownToolError(error).message, aborted, abortReason);
	return {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createEmptyUsage(),
		stopReason: aborted ? "aborted" : "error",
		errorMessage,
		timestamp: Date.now(),
	};
}

export async function emitFailedTurn(
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	newMessages: AgentMessage[],
	toolResults: ToolResultMessage[] = [],
	cause?: unknown,
): Promise<void> {
	const failure = createLoopFailureMessage(
		cause ?? signal?.reason,
		config.model,
		signal?.aborted ?? false,
		signal?.reason,
	);
	await emit({ type: "message_start", message: failure, origin: "local" });
	await emit({ type: "message_end", message: failure, origin: "local" });
	newMessages.push(failure);
	await emit({ type: "turn_end", message: failure, toolResults });
}
