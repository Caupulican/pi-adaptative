/** Correlates sibling assign calls within one host-owned assistant batch. */
import { bindToolCallBatch, currentToolCallBatch } from "../../kernel/tool-call-batch.ts";
import { createAssignBatchBinder } from "../../kernel/tool-contracts/tool-helper-contracts.ts";

export { createAssignBatchBinder };

import { raceAbort } from "../../kernel/tool-contracts/abortable-queue-wait.ts";
import { ASSIGN_TOOL_NAME } from "../../kernel/tool-contracts/assign-tool-name.ts";
import type { AgentToolCall } from "../../kernel/types.ts";
import type { WorkerDelegationRequest } from "../delegation/worker-delegation-request.ts";
import { observeWorkerAdmission } from "../delegation/worker-start-phases.ts";

type Batch = NonNullable<ReturnType<typeof currentToolCallBatch>>;
type Slot = {
	settled: PromiseWithResolvers<void>;
	agentId?: string;
};
const slotsByBatch = new WeakMap<Batch, Slot[]>();

export function assignBatchContext(callId: string, signal?: AbortSignal) {
	const batch = currentToolCallBatch(signal);
	const siblings = batch?.filter(
		(call): call is AgentToolCall => call.type === "toolCall" && call.name === ASSIGN_TOOL_NAME,
	);
	if (!batch || !siblings || siblings.length < 2 || !siblings.some(({ id }) => id === callId)) return undefined;
	let slots = slotsByBatch.get(batch);
	if (!slots) {
		slots = [];
		slotsByBatch.set(batch, slots);
	}
	// Register before any await. Wait only for earlier arrivals to admit a specialist or refuse.
	const preceding = [...slots];
	const own: Slot = { settled: Promise.withResolvers() };
	slots.push(own);
	const invocation = bindToolCallBatch(signal, batch);
	let finished = false;
	let stopObserving: (() => void) | undefined;
	function settle(agentId?: string) {
		if (finished) return;
		finished = true;
		stopObserving?.();
		stopObserving = undefined;
		own.agentId = agentId;
		own.settled.resolve();
	}
	return {
		signal: invocation,
		settle,
		async intent(): Promise<WorkerDelegationRequest["parallelWork"]> {
			for (const slot of preceding) {
				await raceAbort(slot.settled.promise, signal);
				if (slot.agentId) {
					return {
						independentOf: [...new Set(slots.flatMap((entry) => (entry.agentId ? [entry.agentId] : [])))],
						justification: "same-turn parallel assign batch",
					};
				}
			}
			signal?.throwIfAborted();
			// Only the first viable start can hold up the rest. Never bind to a shared caller signal.
			if (!finished) stopObserving = observeWorkerAdmission(invocation, settle);
			return undefined;
		},
	};
}
