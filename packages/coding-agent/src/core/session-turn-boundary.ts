/** Re-exports the Layer 3 session turn boundary for existing Layer 4 callers. */
export {
	observeSessionTurns,
	reportTurnBoundAbortFailure,
	type SessionTurnBoundaryHost,
	type SessionTurnObserver,
	type SessionTurnStop,
	type SessionTurnStopHost,
	stopSessionTurn,
} from "./orchestration/session-turn-boundary.ts";
