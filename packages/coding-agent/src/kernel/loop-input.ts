/** Admits a batch of foreground or queued input and transfers each occurrence at its message_start event. */
import type { AgentEventSink } from "./agent-loop.ts";
import type { AgentLoopConfig } from "./loop-config.ts";
import type { AgentMessage } from "./types.ts";

interface LoopInputAdmission {
	config: Pick<AgentLoopConfig, "admitQueuedInput">;
	emit: AgentEventSink;
	signal?: AbortSignal;
	queued: boolean;
	beforeFirst?: () => void | Promise<void>;
}

/**
 * A queue can reclaim unstarted input after an interrupt. A direct submission has no queue to return to.
 * Recheck custody after each await before starting a queued message. Once started, finish its persistence.
 */
export async function admitLoopInputs(
	messages: readonly AgentMessage[],
	{ config, emit, signal, queued, beforeFirst }: LoopInputAdmission,
): Promise<{ admitted: AgentMessage[]; started: boolean }> {
	const admitted: AgentMessage[] = [];
	let started = false;
	for (const message of messages) {
		if (queued && signal?.aborted) break;
		if ((await config.admitQueuedInput?.(message, signal)) === false) continue;
		if (!started && beforeFirst) {
			if (queued && signal?.aborted) break;
			await beforeFirst();
			started = true;
			if (queued && signal?.aborted) break;
			if ((await config.admitQueuedInput?.(message, signal)) === false) continue;
		}
		if (queued && signal?.aborted) break;
		await emit({ type: "message_start", message });
		await emit({ type: "message_end", message });
		if ((await config.admitQueuedInput?.(message, signal)) !== false) admitted.push(message);
	}
	return { admitted, started };
}
