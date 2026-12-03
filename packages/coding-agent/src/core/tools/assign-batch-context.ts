/** Correlates sibling assign calls within one host-owned assistant batch. */
import { bindToolCallBatch, currentToolCallBatch } from "../../kernel/tool-call-batch.ts";
import type { AgentToolCall } from "../../kernel/types.ts";
import type { WorkerDelegationRequest } from "../delegation/worker-delegation-request.ts";
import { ASSIGN_TOOL_NAME } from "./assign-tool-name.ts";

type Batch = NonNullable<ReturnType<typeof currentToolCallBatch>>;
type Slot = {
	settled: PromiseWithResolvers<void>;
	agentId?: string;
};
const slotsByBatch = new WeakMap<Batch, Map<string, Slot>>();

/** A bridge creates one binder per execution. Calls that reach it in one microtask share a cohort. */
export function createAssignBatchBinder() {
	let cohort: AgentToolCall[] | undefined;
	return (signal: AbortSignal, call: AgentToolCall): AbortSignal => {
		if (!cohort) {
			cohort = [];
			queueMicrotask(() => {
				cohort = undefined;
			});
		}
		cohort.push(call);
		return bindToolCallBatch(signal, cohort);
	};
}

export function assignBatchContext(callId: string, signal?: AbortSignal) {
	const batch = currentToolCallBatch(signal);
	const siblings = batch?.filter(
		(call): call is AgentToolCall => call.type === "toolCall" && call.name === ASSIGN_TOOL_NAME,
	);
	if (!batch || !siblings || siblings.length < 2 || !siblings.some(({ id }) => id === callId)) return undefined;
	let slots = slotsByBatch.get(batch);
	if (!slots) {
		slots = new Map();
		slotsByBatch.set(batch, slots);
	}
	// Register before any await. Wait only for earlier arrivals to admit a specialist or refuse.
	const preceding = [...slots.values()];
	const own: Slot = { settled: Promise.withResolvers() };
	slots.set(callId, own);
	return {
		async intent(): Promise<WorkerDelegationRequest["parallelWork"]> {
			for (const slot of preceding) {
				if (signal) await waitForAssignAdmission(slot.settled.promise, signal);
				else await slot.settled.promise;
				if (slot.agentId) {
					return {
						independentOf: siblings.flatMap(({ id }) => slots.get(id)?.agentId ?? []),
						justification: "same-turn parallel assign batch",
					};
				}
			}
			return undefined;
		},
		settle(agentId?: string) {
			own.agentId ??= agentId;
			own.settled.resolve();
		},
	};
}

async function waitForAssignAdmission(settled: Promise<void>, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	const aborted = Promise.withResolvers<never>();
	const abort = () => aborted.reject(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	try {
		await Promise.race([settled, aborted.promise]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}
