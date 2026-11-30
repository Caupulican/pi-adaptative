/**
 * Node-only AsyncLocalStorage binding for {@link RunInfraDegradationTracker} across bounded runs.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { type RunInfraDegradationTracker, registerActiveInfraTrackerReader } from "./infra-degradation.ts";

const activeTrackerStorage = new AsyncLocalStorage<RunInfraDegradationTracker>();

registerActiveInfraTrackerReader(() => activeTrackerStorage.getStore());

/** Run a callback under an active {@link RunInfraDegradationTracker}. */
export function withRunInfraDegradationTracker<T>(tracker: RunInfraDegradationTracker, fn: () => T): T {
	return activeTrackerStorage.run(tracker, fn);
}
