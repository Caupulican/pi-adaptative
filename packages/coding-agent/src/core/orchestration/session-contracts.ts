/**
 * Layer 3 session event, prompt, delegation outcome, and parent-input delivery contracts.
 * Re-exports pure Layer 0 contracts from `kernel/session-contracts.ts` so L3 callers never
 * import `core/agent-session.ts` or `core/agent-session-contracts.ts`.
 */
import type { ImageContent, Usage } from "@caupulican/pi-ai";
import type { TextToolProtocolVariant } from "@caupulican/pi-ai/text-tool-protocol";
import type { OwnerTextRange } from "../../kernel/boundary-ports.ts";
import type {
	AgentEvent,
	AgentMessage,
	AgentRunawayStopInfo,
	CustomMessage,
	ThinkingLevel,
} from "../../kernel/index.ts";
import type { CompactionResult } from "../../kernel/node.ts";
import type { OwnerInputEnd } from "../../kernel/owner-input-ledger.ts";
import type { ParentInputAppendReceipt, ParentInputMode } from "../../kernel/session/parent-input-ledger.ts";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import type {
	BackgroundToolTaskLiveView,
	GoalContinuationLoopOptions,
	GoalContinuationLoopStopReason,
	GoalContinuationOnceOptions,
	GoalContinuationTurnOutcome,
	IsolatedCompletionOptions,
	IsolatedCompletionResult,
	MemoryActivationEvent,
	PendingInputHandle,
	SessionSelfCompactionHandoffPort,
} from "../../kernel/session-contracts.ts";
import type { SessionMutationQueueTarget } from "../../kernel/session-mutation-queue.ts";
import { isPlainRecord } from "../../kernel/utils/value-guards.ts";
import type { LaneRecord, LaneTerminalStatus } from "../autonomy/lane-tracker.ts";
import type { OwnerChannelOrigin } from "../channels/owner-channel-types.ts";
import type { AutoCompactionReason } from "../compaction/compaction-operation.ts";
import type { WorkerRunOutcome } from "../delegation/worker-runner.ts";
import type { InputSource, SendUserMessageOrigin } from "../extensions/types.ts";
import type { GoalContinuationPrompt } from "../goals/goal-continuation-prompt.ts";
import type { PersistedGoalStateHost } from "../goals/goal-lifecycle.ts";
import type { GoalRuntimeSnapshot, GoalRuntimeSnapshotSettings } from "../goals/goal-runtime-snapshot.ts";
import type { GoalState } from "../goals/goal-state.ts";
import type { KnowledgeCollectionHandoff, KnowledgeCollectionOutcome } from "../memory/knowledge-collector.ts";
import type { ModelToolProbeVerdict, NativeToolProbeGrade } from "../models/adaptation-store.ts";
import type { DeliverySideEffects } from "../objective-execution/delivery-bundle.ts";
import type { DecisionLedgerStore } from "../operator-projection/decision-ledger-store.ts";
import type { SessionOperatorProjection } from "../operator-projection/session-operator-projection.ts";
import type { ProviderAdmissionWaitEvent } from "../provider-admission/gate.ts";
import type { ResearchRunResult } from "../research/research-runner.ts";
import type { SystemOneSteeringPlane } from "../steering/system-one-steering-plane.ts";
import { getActiveSessionBranchEntries } from "../storage/session-snapshot.ts";
import type { WorkerControlPort } from "../supervision/worker-supervision-coordinator.ts";
import type { RuntimeWorkLease } from "../util/runtime-generation-admission.ts";
import type { WaitEndReport, WaitStatusEvent } from "../util/wait.ts";
import type { WorkerReceiptOrigin } from "./worker-receipt-origin.ts";

export {
	type BackgroundToolTaskLiveView,
	type GoalContinuationLoopOptions,
	type GoalContinuationLoopStopReason,
	type GoalContinuationOnceOptions,
	type GoalContinuationTurnOutcome,
	type IsolatedCompletionOptions,
	type IsolatedCompletionResult,
	isInterruptedAssistantStopReason,
	type MemoryActivationCause,
	type MemoryActivationEvent,
	type MemorySystem,
	type MeteredMoveGate,
	type MeteredMoveMode,
	type PendingInputHandle,
	type RunningAttemptWaitOutcome,
	type SessionNativeActivityPort,
	type SessionSelfCompactionHandoffPort,
	type SessionTurnObserver,
	type SessionTurnStop,
	type SystemSwitchScope,
} from "../../kernel/session-contracts.ts";

/** Session-specific events that extend the core AgentEvent. */
export type AgentSessionEvent =
	| Exclude<AgentEvent, { type: "agent_end" }>
	| { type: "agent_end"; messages: AgentMessage[]; willRetry: boolean }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
			commands: readonly string[];
	  }
	/**
	 * The echo of a queued owner input painted for its own turn is withdrawn: that turn never reached its run, so the
	 * message is not in the transcript and its input is held in the pending queue instead.
	 */
	| { type: "user_message_withdrawn"; message: AgentMessage }
	| { type: "compaction_start"; reason: "manual" | AutoCompactionReason }
	| { type: "session_info_changed"; name: string | undefined }
	/** The session's usage changed: it recorded spawned usage, or a refresh of its daily usage settled. */
	| { type: "usage_updated" }
	/** One proactive review ended: `raised` delivered notes, `quiet` found nothing to raise, `failed` did not complete. */
	| { type: "proactive_review"; outcome: "raised" | "quiet" | "failed"; noteCount: number }
	/** Original-owner collection ended; retained state distinguishes a durable handoff from a pending one. */
	| ({ type: "knowledge_collection"; handoff?: KnowledgeCollectionHandoff } & KnowledgeCollectionOutcome)
	| { type: "model_select" }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	/** `severity: "info"` marks routine work flow that is announced but is not a problem (a request to the root). */
	| { type: "warning"; message: string; severity?: "info"; scope?: "root" | "all" }
	| { type: "background_tools"; tasks: readonly BackgroundToolTaskLiveView[] }
	/** The goal's persisted state was saved (created, updated, paused, resumed, finished); `undefined` once none exists. */
	| { type: "goal_state_changed"; state: GoalState | undefined }
	| {
			type: "compaction_end";
			reason: "manual" | AutoCompactionReason;
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
			/** Benign no-op explanation when compaction did not produce a result. */
			skipReason?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	/** A provider request is waiting (or stopped waiting) at machine-wide admission: a recorded limit, the in-flight cap, or the emergency stop. */
	| ({ type: "provider_admission_wait" } & ProviderAdmissionWaitEvent)
	/** Historical prefix-wait event shape. Current root turns snapshot pending references without emitting this wait. */
	| {
			type: "continuous_chat_prefix_wait";
			phase: "start" | "progress" | "end";
			built: number;
			needed: number;
			failed: number;
			/** `end` only: how the wait ended (reserved, aborted, unavailable). */
			end?: WaitEndReport;
	  }
	/** One wait's status (see util/wait.ts): every `start` is followed by exactly one `end`, carrying its typed reason. */
	| WaitStatusEvent
	/** One memory activation (see memory-controller.ts): every `start` is followed by exactly one `end`, with its outcome. */
	| ({ type: "memory_activation" } & MemoryActivationEvent)
	/** UI-only bracket around foreground routing/preparation. Always paired with `routing_end`. */
	| { type: "routing_start" }
	| { type: "routing_end" }
	| {
			type: "session_compact_failed";
			reason: "manual" | AutoCompactionReason;
			errorMessage?: string;
			aborted: boolean;
			willRetry: boolean;
			fromExtension: boolean;
	  }
	| {
			type: "delegate_workers";
			active: number;
			queued: number;
			running: number;
			completedSinceFlush: number;
			failedSinceFlush: number;
			/** partial, blocked, and canceled terminals — needs parent review, not a harness failure. */
			attentionSinceFlush: number;
			terminalSinceFlush: Array<{ laneId: string; status: LaneTerminalStatus; reasonCode?: string }>;
	  };

export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

/**
 * An owner-channel submission. Its words (`approval` false) are the owner's, though not typed at the terminal: owner
 * evidence, the request and a goal's start, never owner policy or an owner rule, unless `full` answers true. An approval
 * turn carries the stamp only: it is accepted on the untrusted path and states nothing of the owner's; it answers the
 * request its approved draft was held in (`answers`).
 */
export interface OwnerChannelSubmission {
	readonly origin: OwnerChannelOrigin;
	/** The owner's own words within the submitted text (the channel's header line precedes them). */
	readonly ownerText: string;
	readonly approval: boolean;
	/**
	 * An approval turn only: the entry of the owner's message whose run held the approved call. Once the turn's message
	 * persists, that message's owner source, when it is recorded owner evidence, is one the current run answers.
	 */
	readonly answers?: string;
	/** The input was delivered: its user entry is persisted. */
	readonly onDelivered?: () => void;
	/** The input ended without being delivered (withdrawn, held, cancelled or refused). */
	readonly onUndelivered?: () => void;
	/**
	 * The submission took the session's foreground as its own turn: what its preparation does from here (an opening talker
	 * adopted, a model moved) is this turn's, before it is accepted. Never called for an input queued behind another run.
	 */
	readonly onOwnTurn?: () => void;
	/**
	 * Present on a delivery offered under `ownerAuthority: "full"`: the channel's liveness answer, asked at submission and
	 * again at delivery. While it answers true the words are also owner policy and owner rules, as typed words are.
	 */
	readonly full?: () => boolean;
	/** Channel liveness for the delivery owning this submission (checked across postflight and retry turns). */
	readonly isLive?: () => boolean;
}

export interface PromptOptions {
	/** Expand file prompt templates and skills. Defaults to true. */
	expandPromptTemplates?: boolean;
	/** Process slash commands before model submission. Defaults to `expandPromptTemplates`. */
	processSlashCommands?: boolean;
	images?: ImageContent[];
	/** Required queue behavior when a foreground turn is already streaming. */
	streamingBehavior?: "steer" | "followUp";
	source?: InputSource;
	/** Owner-visible form of an extension's framed third-party message (a peer message); see {@link SendUserMessageOrigin}. */
	origin?: SendUserMessageOrigin;
	/**
	 * The owner's words from a verified owner channel, or the turn carrying an approval recorded there; set only by the
	 * session's `OwnerChannelSession`, never with `origin`, `source`, `internalContextType` or `heldInput`.
	 */
	ownerChannel?: OwnerChannelSubmission;
	/**
	 * Ranges of `text` (offsets into the text passed to `prompt`, `end` exclusive) the owner pasted rather than typed, as
	 * the interactive editor recorded them. Stored on the owner evidence and read as shown, never stated, text wherever the
	 * owner's statement is decided. Omitted by programmatic submitters: their whole text is the owner's.
	 */
	pasted?: readonly OwnerTextRange[];
	/**
	 * Observe, exactly once, whether the submission was accepted: queued for delivery, or its own turn about to run. A
	 * submission not accepted reports how its input ended without delivery (`ended`: withdrawn, held, cancelled or refused,
	 * with the reason); a hidden internal turn carries no input and reports none.
	 */
	preflightResult?: (success: boolean, ended?: OwnerInputEnd) => void;
	/** @internal Last synchronous admission of an own-turn prompt, after asynchronous preparation and before first launch. */
	beforePromptStart?: () => boolean;
	/** Called once the submission is handed off for delivery (agent.prompt(), an admitted live-consumer queue, or a handling extension). */
	onDispatched?: () => void;
	/** Called if this submission ends with an uncertain commit outcome (must not be re-drafted as unsent). */
	onUncertain?: () => void;
	/** Called once if this submission ends without delivery (withdrawn, held, cancelled, or refused). */
	onEnded?: (ended: OwnerInputEnd) => void;
	/** Withdraw an early-painted unpersisted user echo when submission unwinds before dispatch (Send Now). */
	withdrawUndispatchedEcho?: boolean;
	/** Permit idle goal continuation after this prompt settles. Defaults to true. */
	autoContinueGoal?: boolean;
	/** Hidden internal turn persisted as a typed context marker. */
	internalContextType?: string;
	/**
	 * Cancel this submission wherever it currently is.
	 *
	 * `AgentSession.abort()`/`Agent.abort()` can only reach a run that has already started, so a
	 * submission still working through its preflight — extension `input` handlers, cross-session
	 * recall, the route judge, compaction — is unreachable by them and runs to completion regardless.
	 * A signal is level-triggered instead: it is honored both by an edge (aborting a live run) and by a
	 * later read (a submission that has not reached the run yet returns without ever calling the
	 * provider). Any caller owning a submission's lifetime can pass one; the reflection turn does.
	 */
	signal?: AbortSignal;
	/** Active goal whose autonomous foreground execution owns this internal turn's provider usage. */
	goalExecutionId?: string;
	/** @internal Check a recovery after asynchronous preparation, before taking a turn or consuming staged input. */
	assertGoalExecutionCurrent?: () => void;
	/** @internal Only an admitted foreground run takes a goal turn. Handled or queued input does not. */
	onGoalExecutionStart?: () => void;
	/**
	 * The kept input (`AgentSession.keepQueuedInput`) this submission sends: it leaves the pending queue as this submission
	 * takes it, and a submission whose kept input was taken back or cleared meanwhile sends nothing (ended `withdrawn`).
	 */
	heldInput?: PendingInputHandle;
}

export interface ResearchLaneRunOutcome {
	started: boolean;
	skipReason?: string;
	record?: LaneRecord;
	result?: ResearchRunResult;
}

export interface WorkerDelegationRunOutcome {
	/** Local scheduler settlement when a submitted lane outlives its caller. */
	readonly settled?: Promise<unknown>;
	started: boolean;
	skipReason?: string;
	record?: LaneRecord;
	outcome?: WorkerRunOutcome;
}

export interface GoalContinuationOnceResult {
	submitted: boolean;
	snapshot: GoalRuntimeSnapshot;
	/** Completion stayed open and a fresh autonomous continuation was scheduled. */
	continuationRestartScheduled?: boolean;
	prompt?: GoalContinuationPrompt;
	/** The turn outcome, including interruption during preparation before a run was admitted. */
	turnOutcome?: GoalContinuationTurnOutcome["outcome"];
	/** Provider error text when `turnOutcome` is `errored`. */
	turnError?: string;
	/** Whether the submitted run ended on an empty or reasoning-only assistant reply. */
	endedEmpty?: boolean;
	/** Delivery side effects recorded before a non-complete or interrupted cycle exited. */
	deliveryRecoveryReceipt?: DeliverySideEffects;
	deliveryRecoveryGoalId?: string;
}

export interface GoalContinuationLoopResult {
	turnsSubmitted: number;
	stopReason: import("../../kernel/session-contracts.ts").GoalContinuationLoopStopReason;
	finalSnapshot: GoalRuntimeSnapshot;
	deliveryRecoveryReceipt?: DeliverySideEffects;
	deliveryRecoveryGoalId?: string;
}

/**
 * How an input reaches the session. `turn` starts a turn of its own and `next-owner-turn` rides with the owner's next turn
 * (both durable ledger inputs). `steer` is read by a running turn at its next model step, and starts a turn like `turn` when
 * none is running.
 */
export type ParentInputDeliveryMode = ParentInputMode | "steer";

export interface ParentInputDelivery {
	readonly deliveryId: string;
	readonly payloadDigest: string;
	readonly message: Pick<CustomMessage<unknown>, "customType" | "content" | "display" | "details">;
	readonly origin: WorkerReceiptOrigin;
	readonly goalId?: string;
	readonly mode?: ParentInputDeliveryMode;
}

/** Live acceptance authority is never serialized with the durable input. */
export interface ParentInputDeliveryOptions {
	readonly runtimeLease?: RuntimeWorkLease;
	readonly beforeOwnership?: () => void;
	/** Called under the canonical transcript lock for a new append, after replay lookup. */
	readonly withAppend?: (append: () => ParentInputAppendReceipt) => ParentInputAppendReceipt;
	readonly signal?: AbortSignal;
}

export interface ParentInputReceipt {
	readonly entryId: string;
	readonly sessionId: string;
}

/** The key of the delivery mark a steered input carries in its details: its identity for replay and for wake accounting. */
export const STEERED_DELIVERY_KEY = "steeredDelivery";

export interface SteeredDeliveryMark {
	readonly deliveryId: string;
	readonly payloadDigest: string;
}

/** The mark of a steered input's saved entry, or undefined for any other entry. */
export function steeredDeliveryOf(entry: SessionEntry): SteeredDeliveryMark | undefined {
	if (entry.type !== "custom_message" || !isPlainRecord(entry.details)) return undefined;
	const mark = entry.details[STEERED_DELIVERY_KEY];
	return isPlainRecord(mark) && typeof mark.deliveryId === "string" && typeof mark.payloadDigest === "string"
		? { deliveryId: mark.deliveryId, payloadDigest: mark.payloadDigest }
		: undefined;
}

/** The saved entry of an input already steered into this session's branch under `deliveryId`, newest first. */
export function findSteeredDelivery(
	manager: SessionManager,
	deliveryId: string,
): { entryId: string; mark: SteeredDeliveryMark } | undefined {
	const branch = getActiveSessionBranchEntries(manager);
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		const mark = steeredDeliveryOf(entry);
		if (mark?.deliveryId === deliveryId) return { entryId: entry.id, mark };
	}
	return undefined;
}

/** One message queued into the running turn: it settles once the turn took it in and saved it. */
export interface SteeredMessage {
	readonly accepted: Promise<void>;
	/** Takes the message back when no run consumed it yet; false when one did (its acceptance follows). */
	withdraw(): boolean;
	/** Gives up its acceptance: nothing will settle `accepted` once the turn that held it is over and it was never saved. */
	abandon(): void;
}

/* ── Shared L3 contracts replacing direct L3 -> L4 type imports ── */

export type OrdinaryWorkAbortIntent = "cancel" | "preserve" | "hold" | "transfer";

/** Incomplete trials are reported, never persisted as capability evidence. */
export type ToolProbeVerdict = ModelToolProbeVerdict | "inconclusive";

export interface ToolProbeResult {
	model: string;
	verdict: ToolProbeVerdict;
	variant?: TextToolProtocolVariant;
	nativeGrade?: NativeToolProbeGrade;
	diagnostic?: string;
}

export interface ToolProbeReport {
	results: ToolProbeResult[];
	table: string;
}

export interface IsolatedCompletionRunner {
	runIsolatedCompletion(options: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
}

export type IsolatedTextCompletionOptions = Omit<IsolatedCompletionOptions, "messages"> & {
	userPrompt: string;
};

export interface IsolatedTextCompletionResult {
	text: string;
	costUsd: number;
	stopReason: string;
	usage: Usage;
}

export interface GoalLoopControllerDeps {
	getGoalRuntimeSnapshot(settings: GoalRuntimeSnapshotSettings): GoalRuntimeSnapshot;
	prompt(
		text: string,
		goal: GoalState,
		decision: GoalRuntimeSnapshot["continuation"],
	): Promise<GoalContinuationTurnOutcome | undefined>;
	reopenUnsupportedCompletion?(): boolean;
	recordGoalContinuationFailure(error: unknown, goal: GoalState): void;
	markGoalBudgetLimited(reason: string): void;
	notifyContinuationEvaluated?(snapshot: GoalRuntimeSnapshot): Promise<void> | void;
	onEmptyContinuationRunaway?(info: AgentRunawayStopInfo): void;
	hasActiveSelfCompaction?(): boolean;
}

export interface GoalLoopControllerPort {
	continueGoalOnce(options: GoalContinuationOnceOptions): Promise<GoalContinuationOnceResult>;
	continueGoalLoop(
		options: GoalContinuationLoopOptions,
		route?: (
			before: GoalRuntimeSnapshot,
		) => Promise<GoalContinuationOnceResult & { stopReason?: GoalContinuationLoopStopReason }>,
	): Promise<GoalContinuationLoopResult>;
}

export interface SessionTurnTimeBound {
	/** The bound now, in milliseconds; undefined or 0 when none applies. Read when a turn starts. */
	limitMs(): number | undefined;
	/** A turn ran past `limitMs`: the owner-facing reason its turn is aborted with. */
	onExceeded(limitMs: number): string;
	/** The hold of the goal the stopped turn served did not save (`stopSessionTurn`). */
	holdFailed(error: unknown): void;
}

export type SessionTurnTimeBoundHost = {
	subscribe(listener: AgentSessionEventListener): () => void;
	readonly selfCompactionHandoff: SessionSelfCompactionHandoffPort;
	readonly nativeActivity: {
		readonly foreground: { readonly isBusy: boolean };
		subscribeActivity(listener: () => void): () => void;
	};
	abort(reason: string, options: { ordinaryWork: "hold" }): Promise<void>;
	getSessionWorkState(): { readonly busy: boolean };
} & PersistedGoalStateHost &
	({ queueMutation<T>(fn: () => T): Promise<T> } | { readonly sessionManager?: SessionMutationQueueTarget });

/** What live supervision reaches in the session that runs it: System One's steering, its notices and its ledger. */
export interface SupervisionWiringDeps {
	readonly sessionManager: Pick<SessionManager, "getSessionId">;
	readonly cwd: string;
	/** System One availability and steering plane; semantic supervision is skipped when System One is off. */
	readonly systemOne: {
		readonly enabled: boolean;
		readonly steeringPlane: SystemOneSteeringPlane | undefined;
	};
	/** The levers over the observed loop: a worker's lane, or a bot session's own turn. */
	readonly control: WorkerControlPort;
	emit(event: AgentSessionEvent): void;
	getOperatorProjection(): Pick<SessionOperatorProjection, "eventBridge">;
	getDecisionLedger(): Pick<DecisionLedgerStore, "recordSupervisionAction"> | undefined;
	/** Whether an observed attempt is still running; a verdict that settles after it ended is stale. */
	isAttemptLive(attemptId: string): boolean;
}

export interface ActiveSessionContextPort {
	readonly sessionManager: SessionManager;
}

export interface AgentSessionRuntimeResourcePort<TSession = never> {
	start(session: TSession, active: ActiveSessionContextPort): Promise<void>;
	stop(): Promise<void> | void;
}

export interface ResourceLoaderPort {
	getAgentsFiles(): { agentsFiles: Array<{ path: string; content?: string }> };
	getDiscoverableSkillPaths(): string[];
	getDiscoverablePromptPaths(): string[];
}

export interface ReloadableResourceLoaderPort extends ResourceLoaderPort {
	reload(): Promise<void>;
}

export interface DefaultResourceLoaderOptionsPort {
	cwd: string;
	agentDir: string;
	settingsManager: unknown;
	noExtensions?: boolean;
	installMissingPackages?: boolean;
	noSkills?: boolean;
	noPromptTemplates?: boolean;
	noThemes?: boolean;
	agentsFilesOverride?: (base: { agentsFiles: Array<{ path: string; content?: string }> }) => {
		agentsFiles: Array<{ path: string; content?: string }>;
	};
	systemPromptOverride?: () => string | undefined;
	appendSystemPromptOverride?: () => string[];
}

export type AwayResourcesRole = "parent" | "phone" | "vehicle";

export interface AwayResourcesResultPort {
	settingsManager: unknown;
	resourceLoader: ResourceLoaderPort;
}
