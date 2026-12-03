/** Carries the assistant batch on the invocation signal without changing arguments or requiring a Node runtime. */
import type { AssistantMessage } from "@caupulican/pi-ai/types";

type ToolCallBatch = readonly AssistantMessage["content"][number][];
const batches = new WeakMap<AbortSignal, ToolCallBatch>();

export const currentToolCallBatch = (signal?: AbortSignal): ToolCallBatch | undefined =>
	signal ? batches.get(signal) : undefined;

export function bindToolCallBatch(signal: AbortSignal | undefined, calls: ToolCallBatch): AbortSignal {
	const invocation = signal ? AbortSignal.any([signal]) : new AbortController().signal;
	batches.set(invocation, calls);
	return invocation;
}
