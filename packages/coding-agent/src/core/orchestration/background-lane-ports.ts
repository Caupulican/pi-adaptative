/**
 * Layer 3 background-lane port definitions that have zero dependencies on Layer 4 session facade
 * modules. Full `BackgroundLaneControllerDeps` remains re-exported from `core/background-lane-deps.ts`
 * until its remaining L4 dependencies (settings, standing, harness notices, task records) lift.
 */
import type { SessionManager } from "../../kernel/node.ts";

export type { RunningAttemptWaitOutcome } from "../../kernel/session-contracts.ts";

/** Narrow port for lanes and reporters that only need the session's transcript manager. */
export interface BackgroundLaneSessionManagerPort {
	getSessionManager(): SessionManager;
}
