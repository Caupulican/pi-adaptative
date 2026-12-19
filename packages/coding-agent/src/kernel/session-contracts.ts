/** Pure Layer 0 session contracts, event/outcome shapes, and narrow structural ports shared across execution runtime and domain modules without importing the `AgentSession` facade. */
import type { OwnerInputId } from "./owner-input-ledger.ts";

export {
	type IsolatedCompletionOptions,
	type IsolatedCompletionResult,
	isInterruptedAssistantStopReason,
} from "./isolated-completion.ts";

/** How a submitted continuation turn ended. `interrupted` is an owner abort and leaves the goal untouched; `errored` is the provider failing after the loop's own retries, which the goal must record instead of staying silently `active` until someone reopens the session. */
export interface GoalContinuationTurnOutcome {
	outcome: "completed" | "interrupted" | "errored";
	errorMessage?: string;
	endedEmpty?: boolean;
}

export type GoalContinuationLoopStopReason =
	| "continuation_not_allowed"
	| "max_turns_reached"
	| "wall_clock_budget_reached"
	| "goal_budget_exhausted"
	| "already_continuing"
	| "session_disposed"
	| "goal_tool_unavailable"
	| "worker_in_flight"
	| "turn_interrupted"
	| "turn_errored";

export interface GoalContinuationOnceOptions {
	/** Consecutive non-progress passes allowed before deterministic escalation; 0 disables the gate. */
	maxStallTurns: number;
}

export interface GoalContinuationLoopOptions extends GoalContinuationOnceOptions {
	/** Explicit per-invocation turn limit; 0 means unbounded. */
	maxTurns: number;
	/** Explicit per-invocation active-time limit; 0/undefined means unbounded. */
	maxWallClockMinutes?: number;
	/** Injectable monotonic-enough clock for deterministic tests. */
	now?: () => number;
}

/** How a move to a metered model is reserved: `admit` only while the host's bound has room (false: nothing is reserved and the work does not move); `charge` for a move made whatever the gate says (an explicit model choice), reserved whether or not the bound has room (false: the reservation was not written). */
export type MeteredMoveMode = "admit" | "charge";

/** What a host holds a session's moves to metered (API) models to (the daemon's channel host: a subscription turn away reserves nothing on the away day bound until it moves to a metered model). Consulted only for a metered target. */
export interface MeteredMoveGate {
	/** Whether the work may move to a metered model now: its move is reserved already, or the host's bound has room. */
	fits(): boolean;
	/** Reserves the move before the metered model's first request (`MeteredMoveMode`; `admit` when absent). */
	reserve(mode?: MeteredMoveMode): boolean;
}

/** How one bounded wait on exact running attempts ended. */
export type RunningAttemptWaitOutcome =
	/** These captured attempts left "running"; the terminal ones were observed. */
	| { readonly kind: "changed"; readonly attemptIds: readonly string[] }
	/** The bound elapsed with every captured attempt still running; nothing was observed. */
	| { readonly kind: "timed_out" }
	/** The session was disposed first; nothing about the attempts is implied or observed. */
	| { readonly kind: "disposed" };

export interface BackgroundToolTaskLiveView {
	taskId: string;
	toolCallId: string;
	toolName: string;
	description: string;
	startedAt?: string;
	deadlineAt?: string;
	elapsedBeforeHandoffMs?: number;
}

/** One accepted queued input, from the moment it was submitted. It is pending (visible, takeable) while it awaits admission and after it is admitted into the agent's queue. Taking or clearing it cancels whatever is still deciding its admission, so a late decision can never enqueue it. */
export interface PendingInputHandle {
	readonly id: number;
	/** The input's identity in the owner-input ledger. */
	readonly inputId: OwnerInputId;
	/** Aborted when the input is taken, cleared or cancelled before admission. */
	readonly signal: AbortSignal;
}

export type MemorySystem = "okf" | "icm";

/** Which lease check a memory system change asks for: an operator's switch, or the recovery of a missing chat. */
export type SystemSwitchScope = "switch" | "recovery";

/** What started a memory activation: the session's own (re)initialization, an operator's switch, or a chat recovery. */
export type MemoryActivationCause = "load" | SystemSwitchScope;

/** One memory activation (`initialize()`): every `start` is followed by exactly one `end` with the same `generation`. `end` says how it settled: `activated` (the selected system serves this session), `failed` (the selected system does not), or `superseded` (a later activation replaced it before it settled). `error` is present whenever the activation threw: the cause its `Memory subsystem init failed` or `Memory registry refresh failed` warning names. */
export type MemoryActivationEvent =
	| { phase: "start"; generation: number; system: MemorySystem; cause: MemoryActivationCause }
	| {
			phase: "end";
			generation: number;
			system: MemorySystem;
			cause: MemoryActivationCause;
			outcome: "activated" | "failed" | "superseded";
			error?: string;
	  };

export interface SessionTurnObserver {
	/** A turn began. */
	started(): void;
	/** The turn that began last ended; called once per turn. */
	ended(): void;
}

/** A stop of a turn from outside its model: at a bound of the session's, or by its supervision. */
export interface SessionTurnStop {
	/** The owner-facing reason the run is aborted with. */
	readonly reason: string;
	/** The reason the goal the turn served is held with: a `HELD_GOAL_STOP_PREFIXES` prefix, then English for the model. */
	readonly goalHold: string;
}

/** Structural port for observing and cancelling a session's self-compaction handoff. */
export interface SessionSelfCompactionHandoffPort {
	state(): { readonly continues: boolean; readonly hosting: boolean; readonly scheduled: boolean };
	stop(reason: string, onFailed?: (error: unknown) => void): Promise<void>;
}

/** Structural port for a session's foreground activity surface used by turn boundaries and spend bounds. */
export interface SessionNativeActivityPort {
	readonly foreground: {
		readonly isBusy: boolean;
		getCurrentSubmissionEpoch(): number | undefined;
	};
	subscribeActivity(listener: () => void): () => void;
}
