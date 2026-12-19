import { AsyncLocalStorage } from "node:async_hooks";
import type { ProviderAdmissionRefusal, ProviderRequestLane } from "../../kernel/isolated-completion.ts";

export type { ProviderRequestLane };

/**
 * The lane one piece of work runs in, and the admission refusal its requests met. A completion loop turns a refused
 * request into an error reply with only the message text, so the gate also notes the refusal here, where the owner of the
 * work reads it after the loop ends.
 */
export interface ProviderLaneScope {
	readonly lane: ProviderRequestLane;
	/** The latest admission refusal a request of this scope met. */
	refusal?: ProviderAdmissionRefusal;
}

const laneStorage = new AsyncLocalStorage<ProviderLaneScope>();

export function createProviderLaneScope(lane: ProviderRequestLane): ProviderLaneScope {
	return { lane };
}

/** Run `fn` with every provider request it (transitively) starts attributed to `scope`'s lane, refusals noted on `scope`. */
export function runInProviderLaneScope<T>(scope: ProviderLaneScope, fn: () => T): T {
	return laneStorage.run(scope, fn);
}

/** The lane of the current async context; a request started outside any lane is the foreground. */
export function currentProviderLane(): ProviderRequestLane {
	return laneStorage.getStore()?.lane ?? "foreground";
}

/** Note an admission refusal on the current scope, if the request runs inside one. */
export function noteProviderRefusal(refusal: ProviderAdmissionRefusal): void {
	const scope = laneStorage.getStore();
	if (scope) scope.refusal = refusal;
}

/** Map an isolated completion's `laneKind` namespace onto an admission lane. */
export function providerLaneForIsolatedLaneKind(laneKind: string | undefined): ProviderRequestLane {
	return laneKind?.startsWith("worker") ? "worker" : "background";
}

/** Suffix that marks an adaptation-store key as the worker lane's measurements of a model. */
const WORKER_LANE_KEY_SUFFIX = "#lane:worker";

/**
 * The adaptation-store key a request's perf samples are recorded under. A delegated worker's
 * requests run through the owner session's chain but are a different workload (parallel,
 * contended, differently sized prompts), so they are attributed to their own `#lane:worker` key
 * instead of skewing the model profile the owner's own stall budgets read. Still recorded, never
 * dropped: the host-measured telemetry stays available per lane.
 */
export function perfAttributionKey(modelKey: string, lane: ProviderRequestLane): string {
	return lane === "worker" ? `${modelKey}${WORKER_LANE_KEY_SUFFIX}` : modelKey;
}

/** The model and lane an adaptation-store key stands for; the inverse of {@link perfAttributionKey}. */
export function splitPerfAttributionKey(key: string): { model: string; lane: "worker" | undefined } {
	return key.endsWith(WORKER_LANE_KEY_SUFFIX)
		? { model: key.slice(0, -WORKER_LANE_KEY_SUFFIX.length), lane: "worker" }
		: { model: key, lane: undefined };
}
