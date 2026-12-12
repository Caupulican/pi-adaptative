import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Message } from "@caupulican/pi-ai";
import { harnessLog } from "../../kernel/harness-log.ts";
import { parseWorkerHostEventRecord } from "../../kernel/host-event-stamp.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import { domainSha256, sha256Hex } from "../../kernel/utils/sha256.ts";
import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import {
	type HostEventDeliveryBinding,
	type HostEventSubscriptionInput,
	parseHostEventSubscriptions,
} from "../events/host-event-contract.ts";
import type { HostEventControlPort } from "../events/host-event-control.ts";
import type { HostEventRuntime } from "../events/host-event-runtime.ts";
import type { HostEventDelivery } from "../events/host-event-state.ts";
import type { GoalState } from "../goals/goal-state.ts";
import { type KnowledgeGrantReference, parseKnowledgeGrantReferences } from "../memory/knowledge-grant.ts";
import { parseBoundedStringArray } from "../orchestration/bounded-string-array.ts";
import {
	type AgentBindingStatus,
	type AttemptStatus,
	MAX_ORCHESTRATION_COLLECTION_LENGTH,
	MAX_ORCHESTRATION_IDENTIFIER_LENGTH,
	type WorkerRole,
} from "../orchestration/contracts.ts";
import { isLeaderDelegationObjectiveId } from "../orchestration/delegation-ledger.ts";
import { type ObjectiveRouteOrigin, objectiveRouteOriginFields } from "../orchestration/dispatch-request-fields.ts";
import type { ModelTransferRecord } from "../orchestration/model-transfer.ts";
import {
	type SessionBundleDeletionReservation,
	withSessionBundleAdmission,
	withSessionBundleFileInspection,
	withSessionBundleRetention,
} from "../orchestration/session-bundle-lifecycle.ts";
import type { SpecialistContextClaim } from "../orchestration/specialist-context-ownership.ts";
import { decodeWorkerBrief, MAX_WORKER_BRIEF_ATTACHMENT_BYTES } from "../orchestration/worker-brief-attachment.ts";
import {
	assertWorkerReceiptAdmission,
	type WorkerReceiptOrigin,
	workerReceiptOriginFromValue,
} from "../orchestration/worker-receipt-origin.ts";
import { currentSynchronousFileLockScope, withFileLockSync } from "../util/atomic-file.ts";
import { hasOnlyKeys, isPlainRecord, isRecordObject, isSha256Hex } from "../util/value-guards.ts";
import type { SteerDecision } from "../util/wait.ts";
import {
	attachedReplyDigest,
	createReplaySafeMailboxBounder,
	mailboxTransitionTime,
	readMailboxTimestamp,
	readMailboxTransition,
} from "./replay-safe-mailbox-bounds.ts";
import type {
	SessionRootReply,
	SessionRootReplyQuery,
	SessionRootReplyWaitOptions,
	SessionRootReplyWaitResult,
} from "./session-root-mailbox.ts";
import type {
	SessionRootWorkerAgentMessageOptions,
	WorkerAgentBroadcastOptions,
	WorkerAgentMessageOptions,
} from "./worker-agent-message-options.ts";
import {
	INLINE_WORKER_MESSAGE_CHARS,
	MAX_WORKER_MESSAGE_CHARS,
	normalizeReplyContent,
	normalizeWorkerMessageContent,
	parseThirdPartyTurnAndOwnerDirect,
} from "./worker-agent-message-options.ts";
import { type WorkerConversationRoots, WorkerConversationStore } from "./worker-conversation-store.ts";
import type { WorkerDispositionAdvice, WorkerHostVerdictView } from "./worker-disposition.ts";
import type { FanoutGroupReport } from "./worker-fanout.ts";
import type {
	WorkerAgentRetireOptions,
	WorkerAgentRetireResult,
	WorkerModelHandoffPort,
} from "./worker-lifecycle-controls.ts";
import {
	encodeWorkerMailbox,
	MAX_MAILBOX_BYTES,
	MAX_MAILBOX_IDENTITY_CHARS,
	MAX_MAILBOX_MESSAGE_ID_CHARS,
	MAX_MAILBOX_TRANSITION_TIMESTAMP,
	MAX_ORDINARY_MAILBOX_BYTES,
	workerMailboxInlineLimit,
	workerMailboxStorageCharge,
} from "./worker-mailbox-byte-bounds.ts";
import {
	awaitsReplyReceipt,
	hasOpenMessageObligation,
	isPendingMessage,
	isPendingTaskBearingMessage,
	workerMailboxHasOpenObligation,
} from "./worker-mailbox-obligations.ts";
import {
	readWorkerMailboxRecord,
	type WorkerMailboxContextReference,
	workerMailboxPath,
	writeWorkerMailboxRecord,
} from "./worker-mailbox-record.ts";
import type { WorkerTaskSessionView } from "./worker-task-view.ts";

export type {
	SessionRootWorkerAgentMessageOptions,
	WorkerAgentBroadcastOptions,
	WorkerAgentMessageOptions,
} from "./worker-agent-message-options.ts";

const MAX_MAILBOX_MESSAGES = 64;
/**
 * Requirement/criterion ids one new-task correlation may carry. The durable dispatch collection bound
 * owns this number: a correlation the dispatch contract accepts must survive the mailbox unchanged.
 */
const MAX_MAILBOX_CORRELATION_IDS = MAX_ORCHESTRATION_COLLECTION_LENGTH;
const MAX_MAILBOX_IDEMPOTENCY_KEY_CHARS = 2_048;
const MAX_ORDINARY_RETAINED_MESSAGES = MAX_MAILBOX_MESSAGES * 2;
const MAX_MAILBOX_RETAINED_MESSAGES = MAX_ORDINARY_RETAINED_MESSAGES + MAX_MAILBOX_MESSAGES;
const MAX_REPLAY_EVIDENCE_SLOTS = MAX_ORDINARY_RETAINED_MESSAGES * 4;
const MAX_MAILBOX_REPLAY_RECEIPTS = MAX_REPLAY_EVIDENCE_SLOTS + MAX_ORDINARY_RETAINED_MESSAGES;
const REPLY_RECEIPT_FIELDS = ["replyMessageId", "requestSenderId", "contentDigest"];
const REPLY_REPLAY_FIELDS = ["kind", "messageId", ...REPLY_RECEIPT_FIELDS];
const CONTROL_REPLAY_FIELDS = ["kind", "messageId", "intentDigest", "digestVersion", "deliveredAt", "failed"];
const assertWorkerAgentMailboxBounds = createReplaySafeMailboxBounder(
	"Worker agent mailbox",
	MAX_MAILBOX_RETAINED_MESSAGES,
	MAX_MAILBOX_REPLAY_RECEIPTS,
	MAX_MAILBOX_BYTES,
);

export type WorkerAgentMessageKind = "steer" | "follow_up";

/**
 * The version header of a mailbox message written by a build that knows envelopes: `v` selects the intent digest
 * its replay receipt carries (version 2, over the message id and the canonical fields), and `k` is the delivery
 * mode at first acceptance. Addressing (`senderAgentId`, `threadId`, `replyToMessageId`, `expectReply`) stays in the
 * message's own typed fields, so nothing is stored twice. A message without `env` was written earlier and is
 * legacy: its receipt carries the version 1 digest, and every reader handles both.
 */
export interface WorkerAgentMessageEnvelope {
	readonly v: 1;
	readonly k: WorkerAgentMessageKind;
}

/**
 * Correlation of a genuinely NEW task queued onto an existing specialist. Present means the caller
 * owns this turn's work correlation: whatever it omits is empty, never inherited from the task the
 * specialist happened to run before. Ids only -- the goal's own durable objective is admitted
 * before the message is enqueued, so recovery after a restart needs no copy of the goal state.
 */
export interface WorkerAgentNewTaskCorrelation {
	objectiveRouteOrigin?: ObjectiveRouteOrigin;
	knowledgeReferences?: readonly KnowledgeGrantReference[];
	subscriptions?: readonly HostEventSubscriptionInput[];
	/** Host-admitted command declaration; never re-derived from a later parent snapshot. */
	controlForkMode?: string;
	goalId?: string;
	requirementIds?: readonly string[];
	acceptanceCriterionIds?: readonly string[];
	/** Runtime narrowing of the specialist's admitted resources for this turn. */
	resourcePointerIds?: readonly string[];
}

/** A delegation objective id read back from a mailbox message: absent, or a bounded leader-delegation id. */
function parseDelegationObjectiveId(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > MAX_MAILBOX_IDENTITY_CHARS ||
		!isLeaderDelegationObjectiveId(value)
	)
		throw new Error("Worker agent mailbox message carries an invalid delegation.");
	return value;
}

export type WorkerAgentTaskMetadata =
	| { kind: "agent_turn"; dependsOnTaskIds?: readonly string[]; newTask?: WorkerAgentNewTaskCorrelation }
	| { kind: "terminal_handoff"; sourceAttemptId: string }
	| { kind: "host_event"; binding: HostEventDeliveryBinding };

export interface WorkerAgentMessage extends ControlIntent {
	/** Host-owned lineage captured at acceptance; excluded from replay intent and never recaptured. */
	receiptOrigin?: WorkerReceiptOrigin;
	/**
	 * The third-party origin of the words the sender carried when it wrote this message, captured at acceptance like
	 * `receiptOrigin` and excluded from replay intent. The attempt that admits the message carries it from then on.
	 */
	turnOrigin?: TurnOriginRecord;
	/** Canonical host provenance: direct owner chat with a persistent bot. */
	ownerDirect?: true;
	/**
	 * The delegation objective (`delegation-…`) the words belong to: the orchestrator's brief, update or answer to a leader,
	 * or a turn a leader's own work started. Captured at acceptance like `turnOrigin`; the turn it starts is filed under it.
	 */
	delegationObjectiveId?: string;
	messageId: string;
	kind: WorkerAgentMessageKind;
	/** Present on a message written by a build that knows envelopes; absent on a legacy message. */
	env?: WorkerAgentMessageEnvelope;
	createdAt: string;
	deliveredAt?: string;
	repliedAt?: string;
	replyReceipt?: WorkerReplyReceipt;
	failedAt?: string;
	failureReason?: string;
}

/** Which open obligation an expiry settled; see {@link WorkerAgentMailbox.expireOpenObligations}. */
export type ExpiredWorkerObligationState = "undelivered" | "awaiting_reply" | "unconfirmed_reply";

/** Bounded, attributed evidence of one obligation settled as expired. */
export interface ExpiredWorkerObligation {
	messageId: string;
	kind: WorkerAgentMessageKind;
	state: ExpiredWorkerObligationState;
	createdAt: string;
	senderAgentId?: string;
	contentHead: string;
	/** The reply text of an unconfirmed reply: the rollback removes its only other copy. */
	replyHead?: string;
}

const EXPIRED_OBLIGATION_CONTENT_HEAD_CHARS = 160;

/** Bounded, attributed evidence of one message about to be settled as failed; never its full content. */
export function obligationEvidence(
	message: WorkerAgentMessage,
	state: ExpiredWorkerObligationState,
	replyContent?: string,
): ExpiredWorkerObligation {
	return {
		messageId: message.messageId,
		kind: message.kind,
		state,
		createdAt: message.createdAt,
		...(message.senderAgentId ? { senderAgentId: message.senderAgentId } : {}),
		contentHead: message.content.slice(0, EXPIRED_OBLIGATION_CONTENT_HEAD_CHARS),
		...(state === "unconfirmed_reply"
			? { replyHead: replyContent?.slice(0, EXPIRED_OBLIGATION_CONTENT_HEAD_CHARS) }
			: {}),
	};
}

export interface WorkerReplyReceipt {
	replyMessageId: string;
	requestSenderId: string;
	contentDigest: string;
}

export interface WorkerAgentMailboxState {
	version: 1;
	parentSessionId: string;
	agentId: string;
	messages: WorkerAgentMessage[];
	replyAcknowledgements: WorkerReplyAcknowledgement[];
	replayReceipts: WorkerMailboxReplayReceipt[];
}

export interface WorkerReplyAcknowledgement {
	messageId: string;
	acknowledgementId: string;
	replyContent: string;
}

type WorkerReplyAcknowledgementIdentity = Pick<WorkerReplyAcknowledgement, "messageId" | "acknowledgementId">;

/** Which digest an intent receipt carries: 1 over the legacy fields, 2 over the message id and the canonical fields. */
type ControlDigestVersion = 1 | 2;

interface WorkerControlReplayReceipt {
	kind: "control";
	messageId: string;
	intentDigest: string;
	/** Absent means version 1: the receipt was written before envelopes existed. */
	digestVersion?: 2;
	deliveredAt?: string;
	/** The message was dead-lettered before delivery: a replay of its key reports the failure, never an acceptance. */
	failed?: true;
}

/** A replayed control identity whose fields differ from what that identity first carried: refused, never adopted. */
export class WorkerControlIdentityConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorkerControlIdentityConflictError";
	}
}

/** A replayed control message that was dead-lettered or expired before it was ever delivered. */
export class WorkerControlDeadLetteredError extends Error {
	readonly failureReason: string | undefined;
	constructor(messageId: string, failureReason?: string) {
		super(
			`Worker control message ${messageId} was dead-lettered before delivery${failureReason ? ` (${failureReason})` : ""}; send it again under a new idempotency key if it is still needed.`,
		);
		this.name = "WorkerControlDeadLetteredError";
		this.failureReason = failureReason;
	}
}

interface WorkerReplyReplayReceipt extends WorkerReplyReceipt {
	kind: "reply";
	messageId: string;
}

type WorkerMailboxReplayReceipt = WorkerControlReplayReceipt | WorkerReplyReplayReceipt;

export type WorkerAgentEnqueueReceipt =
	| { status: "retained"; messageId: string; message: WorkerAgentMessage; created: boolean }
	| { status: "completed_replay"; messageId: string; created: false };

export interface WorkerAgentMailboxOptions extends WorkerConversationRoots {
	parentSessionId: string;
	agentId: string;
	projectClaim?: SpecialistContextClaim;
	assertNewIntake?: () => void;
}

export interface WorkerAgentMailboxResourceSnapshot {
	readonly parentSessionId: string;
	readonly agentId: string;
	readonly listenerCount: number;
	readonly hasOpenObligation: boolean;
	readonly pendingMessageIds: readonly string[];
	readonly replyAcknowledgementIds: readonly string[];
}

export interface WorkerAgentTranscriptPage {
	agentId: string;
	cursor: number;
	messages: Message[];
	nextCursor?: number;
	omittedMessages: number;
	serializedBytes: number;
}

export type WorkerAgentReplyResult =
	| { destination: "session_root"; messageId: string }
	| {
			destination: "worker";
			messageId: string;
			started: boolean;
			steering: boolean;
			record?: LaneRecord;
			skipReason?: string;
	  };

export interface WorkerAgentControlScope {
	callerAgentId?: string;
	/**
	 * Set by the model-facing `delegate` tool, whose caller is the foreground turn itself: a wait on a worker held
	 * for that turn can never finish inside it, so the wait returns at once instead. Other callers (goal loops,
	 * hosts) wait through the hold: the turn that holds it ends on its own.
	 */
	returnWhenForegroundHeld?: boolean;
}

export interface WorkerAgentTaskStartOptions extends WorkerAgentControlScope {
	/** Host-captured origin of a start admitted through asynchronous specialization. */
	receiptOrigin?: WorkerReceiptOrigin;
	/** Host-derived replay identity scoped to the caller, session, tool invocation, and action. */
	idempotencyKey?: string;
	/** Existing same-objective durable tasks that must complete before this turn may run. */
	dependsOnTaskIds?: readonly string[];
	/**
	 * Declares this start as NEW work with its own correlation rather than a continuation of the
	 * specialist's prior task. An empty object is still a declaration: work that belongs to no goal
	 * is bound to session scope, never to the goal this specialist happened to run first.
	 */
	newTask?: Omit<WorkerAgentNewTaskCorrelation, "goalId"> & { goal?: GoalState };
}

export interface WorkerAgentTranscriptOptions extends WorkerAgentControlScope {
	cursor?: number;
	maxMessages?: number;
	/** Host-owned aggregate-envelope headroom; never accepted directly from a model argument. */
	maxBytes?: number;
}

export type WorkerAgentActivity = "active" | "suspended" | "idle" | "unknown";

export type WorkerAgentWaitMode = "any" | "all";

export interface WorkerAgentWaitStatus {
	agentId: string;
	/** Task lane for the selected generation, even if its record lacks an agent binding. */
	laneId?: string;
	status: WorkerAgentActivity;
}

export interface WorkerAgentWaitResult {
	statuses: WorkerAgentWaitStatus[];
	updatedAgentIds: string[];
	timedOut: boolean;
	/** Task lanes included in this result, for display; these do not identify terminal generations. */
	terminalLaneIds?: string[];
	/** Exact terminal generations captured with this result; absent means no observation receipt. */
	terminalAttemptIds?: string[];
	/**
	 * Targets admitted but held until the foreground turn ends (they share its local model). The wait
	 * returned at once because nothing can satisfy it inside this turn; they start on the turn's release.
	 */
	foregroundHeldAgentIds?: string[];
	/** Set when the owner's input ended the wait (the root caller only): how that input's admission settled. */
	steered?: SteerDecision;
}

export interface WorkerAgentSingleWaitResult {
	status: WorkerAgentActivity;
	timedOut: boolean;
	/** True when the wait returned at once because this worker is held until the foreground turn ends. */
	foregroundHeld?: boolean;
	/** Task lanes included in this result, for display; these do not identify terminal generations. */
	terminalLaneIds?: string[];
	/** Exact terminal generations captured with this result; absent means no observation receipt. */
	terminalAttemptIds?: string[];
	/** Set when the owner's input ended the wait (the root caller only): how that input's admission settled. */
	steered?: SteerDecision;
}

export type WorkerAgentBroadcastTargetResult =
	| { agentId: string; accepted: true; queued: true; replayed: boolean; messageId: string }
	| { agentId: string; accepted: false; error: string };

export interface WorkerAgentBroadcastResult {
	results: WorkerAgentBroadcastTargetResult[];
}

/** Explicit model-facing projection. Durable resume, session, path, and resource data stay host-only. */
/** Effective grant admitted for a worker attempt, in the terms the parent chose it with. */
export interface WorkerGrantSummary {
	toolNames: readonly string[];
	capabilities: readonly string[];
	/** Budget caps the host will enforce; absent or 0 means unbounded. */
	budget?: { maxWallClockMs?: number; maxCostUsd?: number };
}

export interface WorkerAgentView {
	agentId: string;
	/** Exact generation whose status this view exposes; omitted before the agent has an attempt. */
	attemptId?: string;
	parentAgentId?: string;
	rootAgentId: string;
	depth: number;
	role: WorkerRole;
	/** Provider/model admitted for this persistent identity; it is retained across follow-up tasks. */
	modelRef?: string;
	status: AgentBindingStatus;
	activity: WorkerAgentActivity;
	/**
	 * Durable status of the latest attempt. `activity` stays coarse (`active` covers queued, leased,
	 * and running) because control flow keys on it; this field says whether the worker has actually
	 * been dispatched, so a never-started `queued` attempt is not mistaken for running work.
	 */
	dispatch?: AttemptStatus;
	/** Why a `queued` attempt has not been dispatched by this controller generation. */
	waitReason?: string;
	/** How the latest finished task ended, so an idle worker is not mistaken for one that completed cleanly. */
	lastResult?: { status: string; reasonCode: string };
	/**
	 * The latest report asked the parent to review it and no newer task has started: the worker is idle
	 * because it is waiting on the parent, who answers with `follow_up` on the same agentId.
	 */
	awaitingParent?: true;
	/** The host's judgment of the latest claim against its receipts; absent on a legacy claim or while a task runs. */
	hostVerdict?: WorkerHostVerdictView;
	/** Host advice on this worker's lifecycle once its task ended; the root decides, nothing acts on it. */
	recommendedDisposition?: WorkerDispositionAdvice;
	/** True when this caller may start/transcript/cancel the agent. Session-root lists are all true. */
	controllable: boolean;
	createdAt: string;
	updatedAt: string;
}

export type { WorkerAgentRetireOptions, WorkerAgentRetireResult } from "./worker-lifecycle-controls.ts";

/** The task lane an agent identity currently stands for: its latest attempt. */
export interface WorkerAgentLaneResolution {
	modelTransfer?: ModelTransferRecord;
	laneId: string;
	status: AttemptStatus;
}

/** One canonical host port for model-facing logical-agent controls. */
export interface WorkerAgentControlPort extends Partial<HostEventControlPort>, Partial<WorkerModelHandoffPort> {
	/** Host-only evidence transport; model tools never construct a delivery binding. */
	deliverHostEvent?(delivery: HostEventDelivery, signal: AbortSignal): Promise<"queued" | "dormant" | "unavailable">;
	reconcileHostEventDelivery?(delivery: HostEventDelivery): void;
	/** Lifecycle and physical-release notifications; the subscriber owns detaching its listener. */
	subscribeStateChanges(listener: () => void): () => void;
	/**
	 * Whether a message filed under this delegation objective still waits in some bot's mailbox. A delegation's work is
	 * not done while one does; a message filed under any other objective is not counted.
	 */
	hasPendingDelegatedMessage(delegationObjectiveId: string): boolean;
	/** Whether any message waits in this agent's mailbox (retiring the agent would discard it). */
	hasPendingControlMessages(agentId: string): boolean;
	/** Starts the messages a delegation filed while it was paused, once it runs again. */
	reconcileDelegatedMessages(delegationObjectiveId: string): void;
	/** Session-root read receipt for exact terminal generations; distinct from mutation review. */
	observeWorkerTerminalRecords?(records: readonly LaneRecord[]): void;
	/** Observe only the exact attempts retained in a bounded model-facing control result. */
	observeWorkerAttemptTerminals?(attemptIds: readonly string[]): void;
	listWorkerAgents(scope?: WorkerAgentControlScope): WorkerAgentView[];
	getWorkerTaskSessionView(): WorkerTaskSessionView;
	getWorkerAgentActivity(agentId: string, scope?: WorkerAgentControlScope): WorkerAgentActivity;
	readWorkerAgentTranscript(agentId: string, options?: WorkerAgentTranscriptOptions): WorkerAgentTranscriptPage;
	/** Queue-only session-peer delivery. This does not wake or steer an idle or active agent. */
	sendWorkerAgentMessage(
		agentId: string,
		message: string,
		options?: WorkerAgentMessageOptions,
	): { messageId: string; queued: true };
	/** Queue-only fan-out. Peer content is untrusted coordination evidence, never delegated authority. */
	broadcastWorkerAgentMessage(
		agentIds: readonly string[],
		message: string,
		options: WorkerAgentBroadcastOptions,
	): WorkerAgentBroadcastResult;
	/** Worker callers may wake or steer only themselves and descendants; the session root may target any agent. */
	followUpWorkerAgent(
		agentId: string,
		message: string,
		options?: WorkerAgentMessageOptions,
	): { started: boolean; steering: boolean; messageId: string; record?: LaneRecord; skipReason?: string };
	sendSessionRootWorkerAgentMessage(
		agentId: string,
		message: string,
		options?: SessionRootWorkerAgentMessageOptions,
	): { messageId: string; queued: true };
	followUpSessionRootWorkerAgent(
		agentId: string,
		message: string,
		options?: SessionRootWorkerAgentMessageOptions,
	): { started: boolean; steering: boolean; messageId: string; record?: LaneRecord; skipReason?: string };
	replyToWorkerAgentMessage(sourceAgentId: string, message: string, replyToMessageId: string): WorkerAgentReplyResult;
	listSessionRootReplies(query?: SessionRootReplyQuery): SessionRootReply[];
	waitForSessionRootReplies(options?: SessionRootReplyWaitOptions): Promise<SessionRootReplyWaitResult>;
	acknowledgeSessionRootReply(messageId: string, ackToken: string): boolean;
	reconcileSessionRootReplies(): void;
	/** Worker callers may start only themselves and descendants; the session root may target any agent. */
	startWorkerAgentTask(
		agentId: string,
		message: string,
		options?: WorkerAgentTaskStartOptions,
	): { started: boolean; steering: false; messageId: string; record?: LaneRecord; skipReason?: string };
	/**
	 * Stop a running worker and make it report (a halt), or with `force` suspend it at once without a
	 * report. A halt that reaches no request boundary before the deadline cancels the worker instead.
	 */
	interruptWorkerAgent(
		agentId: string,
		scope?: WorkerAgentControlScope,
		options?: { message?: string; force?: boolean },
	): { interrupted: boolean; mode?: "halt" | "suspend"; reason?: string };
	/** `waitReason` is set when the resume is admitted but waits (for example for the foreground turn to end). */
	resumeWorkerAgent(
		agentId: string,
		scope?: WorkerAgentControlScope,
	): { started: boolean; record?: LaneRecord; skipReason?: string; waitReason?: string };
	cancelWorkerAgent(agentId: string, reasonCode?: string, scope?: WorkerAgentControlScope): LaneRecord | undefined;
	/** Retire one idle leaf without deleting its durable binding, lineage, transcript, or attempt history. */
	retireWorkerAgent(
		agentId: string,
		scope?: WorkerAgentControlScope,
		options?: WorkerAgentRetireOptions,
	): WorkerAgentRetireResult;
	/** The lane of the agent's latest attempt, so a status question about an agent has one exact answer. */
	resolveWorkerAgentLane?(agentId: string, scope?: WorkerAgentControlScope): WorkerAgentLaneResolution | undefined;
	/**
	 * The agent's last assistant text when `laneId` is still its latest task: what a worker had said
	 * before a cancellation or failure that left no completion claim. Undefined when there is none.
	 */
	readWorkerAgentLastText?(agentId: string, laneId: string, scope?: WorkerAgentControlScope): string | undefined;
	/** Root view of every fan-out group (partition coverage, race winner), read from the durable ledger. */
	getWorkerFanoutGroups?(): readonly FanoutGroupReport[];
	waitForWorkerAgent(
		agentId: string,
		timeoutMs?: number,
		scope?: WorkerAgentControlScope,
		signal?: AbortSignal,
	): Promise<WorkerAgentSingleWaitResult>;
	waitForWorkerAgents(
		agentIds: readonly string[],
		mode: WorkerAgentWaitMode,
		timeoutMs?: number,
		scope?: WorkerAgentControlScope,
		signal?: AbortSignal,
	): Promise<WorkerAgentWaitResult>;
}

function assertIdentity(value: string, label: string): string {
	const normalized = value.trim();
	if (!normalized) throw new TypeError(`A worker ${label} is required.`);
	if (normalized.length > 512) throw new TypeError(`Worker ${label} exceeds 512 characters.`);
	return normalized;
}

function mailboxReplayIdentity(key: string, kind: "broadcast" | "control"): string {
	const identity = key.trim();
	if (!identity || identity.length > MAX_MAILBOX_IDEMPOTENCY_KEY_CHARS)
		throw new TypeError(`Worker ${kind} idempotency key is invalid.`);
	return identity;
}

/** Derive one target-fenced mailbox replay identity from a host-owned broadcast call identity. */
export function workerAgentBroadcastTargetIdempotencyKey(baseIdempotencyKey: string, agentId: string): string {
	const replayIdentity = mailboxReplayIdentity(baseIdempotencyKey, "broadcast");
	const targetAgentId = assertIdentity(agentId, "agent id");
	return `worker-broadcast-${domainSha256("pi-worker-broadcast-target-v1", replayIdentity, targetAgentId)}`;
}

/** Session-scoped replay identity. The coordinator fences one accepted id to exactly one target mailbox. */
export function workerAgentMessageId(parentSessionId: string, idempotencyKey: string): string {
	const sessionId = assertIdentity(parentSessionId, "parent session id");
	const replayIdentity = mailboxReplayIdentity(idempotencyKey, "control");
	return `worker-message-${domainSha256("pi-worker-agent-message-v2", sessionId, replayIdentity)}`;
}

interface ControlIntent {
	content: string;
	senderAgentId?: string;
	threadId?: string;
	replyToMessageId?: string;
	expectReply?: boolean;
	/** Durable intent requiring one mailbox-correlated agent turn if no live turn consumes it. */
	task?: WorkerAgentTaskMetadata;
}

function controlMessageId(messageId: string): string {
	const normalized = messageId.trim();
	if (!normalized) throw new TypeError("A worker control message id is required.");
	return normalized;
}

/** Legacy receipts use the intent alone. Version 2 prefixes the envelope identity, excluding the retryable delivery mode. */
function controlDigestFor(version: ControlDigestVersion, messageId: string, input: ControlIntent): string {
	const fields: unknown[] = [
		input.content,
		input.senderAgentId ?? null,
		input.threadId ?? null,
		input.replyToMessageId ?? null,
		input.expectReply === true,
		input.task ?? null,
	];
	if (version === 2) fields.unshift({ v: 1, id: messageId });
	return domainSha256(`pi-worker-agent-control-intent-v${version}`, JSON.stringify(fields));
}

/** Does this receipt record exactly this intent, under the digest version the receipt itself carries? */
function receiptRecordsIntent(receipt: WorkerControlReplayReceipt, messageId: string, intent: ControlIntent): boolean {
	return receipt.intentDigest === controlDigestFor(receipt.digestVersion ?? 1, messageId, intent);
}

function replyIntentDigest(content: string): string {
	return attachedReplyDigest(content) ?? domainSha256("pi-worker-reply-content-v1", content);
}

function controlReplayReceipt(
	messageId: string,
	intentDigest: string,
	deliveredAt?: string,
	failed?: true,
	digestVersion?: 2,
): WorkerControlReplayReceipt {
	return {
		kind: "control",
		messageId,
		intentDigest,
		...(digestVersion === 2 ? { digestVersion } : {}),
		...(deliveredAt ? { deliveredAt } : {}),
		...(failed ? { failed } : {}),
	};
}

/**
 * Mark the receipts of messages that were just dead-lettered while undelivered, so the failure outlives
 * the message when delivered history is pruned. A message that was already delivered keeps its receipt:
 * its replay is an idempotent "already delivered", and only its awaited reply was abandoned.
 */
function failUndeliveredControlReceipts(
	receipts: readonly WorkerMailboxReplayReceipt[],
	failedUndeliveredIds: ReadonlySet<string>,
): WorkerMailboxReplayReceipt[] {
	if (failedUndeliveredIds.size === 0) return [...receipts];
	return receipts.map((receipt) =>
		receipt.kind === "control" && failedUndeliveredIds.has(receipt.messageId) && receipt.deliveredAt === undefined
			? controlReplayReceipt(receipt.messageId, receipt.intentDigest, undefined, true, receipt.digestVersion)
			: receipt,
	);
}

function controlReplayReceiptFor(
	receipts: readonly WorkerMailboxReplayReceipt[],
	messageId: string,
): WorkerControlReplayReceipt | undefined {
	return receipts.find(
		(receipt): receipt is WorkerControlReplayReceipt => receipt.kind === "control" && receipt.messageId === messageId,
	);
}

function replyReplayReceiptFor(
	receipts: readonly WorkerMailboxReplayReceipt[],
	messageId: string,
): WorkerReplyReplayReceipt | undefined {
	return receipts.find(
		(receipt): receipt is WorkerReplyReplayReceipt => receipt.kind === "reply" && receipt.messageId === messageId,
	);
}

function parseReplyReceiptFields(receipt: Record<string, unknown>, label: string): WorkerReplyReceipt {
	if (
		typeof receipt.replyMessageId !== "string" ||
		!receipt.replyMessageId ||
		receipt.replyMessageId.length > MAX_MAILBOX_MESSAGE_ID_CHARS ||
		typeof receipt.requestSenderId !== "string" ||
		!receipt.requestSenderId ||
		receipt.requestSenderId.length > MAX_MAILBOX_IDENTITY_CHARS ||
		!isSha256Hex(receipt.contentDigest)
	) {
		throw new Error(`Worker agent mailbox contains invalid ${label}.`);
	}
	return {
		replyMessageId: receipt.replyMessageId,
		requestSenderId: receipt.requestSenderId,
		contentDigest: receipt.contentDigest,
	};
}

function parseState(candidate: unknown, parentSessionId: string, agentId: string): WorkerAgentMailboxState {
	if (!isRecordObject(candidate)) {
		throw new Error("Worker agent mailbox is invalid.");
	}
	const state = candidate as Partial<WorkerAgentMailboxState>;
	if (
		state.version !== 1 ||
		state.parentSessionId !== parentSessionId ||
		state.agentId !== agentId ||
		!Array.isArray(state.messages)
	) {
		throw new Error("Worker agent mailbox identity conflicts with the requested logical worker.");
	}
	const messages = state.messages.map((stored): WorkerAgentMessage => {
		const message = {
			...stored,
			content: decodeWorkerBrief(stored?.content, workerMailboxInlineLimit(stored?.task)),
		};
		let task: WorkerAgentTaskMetadata | undefined;
		let replyReceipt: WorkerReplyReceipt | undefined;
		if (message?.task !== undefined) {
			if (!message.task || typeof message.task !== "object" || Array.isArray(message.task)) {
				throw new Error("Worker agent mailbox contains invalid task-bearing message metadata.");
			}
			const taskRecord = message.task as Record<string, unknown>;
			if (
				taskRecord.kind === "agent_turn" &&
				Object.keys(taskRecord).every(
					(field) => field === "kind" || field === "dependsOnTaskIds" || field === "newTask",
				)
			) {
				const dependsOnTaskIds = normalizeWorkerAgentDependencyTaskIds(taskRecord.dependsOnTaskIds);
				const newTask = normalizeWorkerAgentNewTaskCorrelation(taskRecord.newTask);
				task = {
					kind: "agent_turn",
					...(dependsOnTaskIds.length > 0 ? { dependsOnTaskIds } : {}),
					...(newTask ? { newTask } : {}),
				};
			} else if (
				taskRecord.kind === "host_event" &&
				Object.keys(taskRecord).every((field) => field === "kind" || field === "binding")
			) {
				const binding = parseWorkerHostEventRecord(taskRecord.binding);
				if (
					!binding ||
					typeof message.content !== "string" ||
					binding.execution.agentId !== agentId ||
					binding.messageId !== message.messageId ||
					binding.contentDigest !== sha256Hex(message.content) ||
					message.expectReply ||
					message.senderAgentId ||
					message.threadId ||
					message.replyToMessageId
				)
					throw new Error("Worker mailbox host-event binding differs from its message.");
				task = { kind: "host_event", binding };
			} else if (
				taskRecord.kind === "terminal_handoff" &&
				typeof taskRecord.sourceAttemptId === "string" &&
				taskRecord.sourceAttemptId.length > 0 &&
				taskRecord.sourceAttemptId.length <= MAX_MAILBOX_IDENTITY_CHARS &&
				Object.keys(taskRecord).every((field) => field === "kind" || field === "sourceAttemptId")
			) {
				task = { kind: "terminal_handoff", sourceAttemptId: taskRecord.sourceAttemptId };
			} else {
				throw new Error("Worker agent mailbox contains invalid task-bearing message metadata.");
			}
		}
		if (message?.replyReceipt !== undefined) {
			const receipt = message.replyReceipt;
			if (!isRecordObject(receipt) || !hasOnlyKeys(receipt, REPLY_RECEIPT_FIELDS)) {
				throw new Error("Worker agent mailbox contains invalid reply receipt metadata.");
			}
			replyReceipt = parseReplyReceiptFields(receipt, "reply receipt metadata");
		}
		if (
			!isRecordObject(message) ||
			typeof message.messageId !== "string" ||
			message.messageId.length === 0 ||
			message.messageId.length > MAX_MAILBOX_MESSAGE_ID_CHARS ||
			(message.kind !== "steer" && message.kind !== "follow_up") ||
			typeof message.content !== "string" ||
			message.content.length === 0 ||
			message.content.length > MAX_WORKER_MESSAGE_CHARS ||
			(message.senderAgentId !== undefined &&
				(typeof message.senderAgentId !== "string" ||
					message.senderAgentId.length === 0 ||
					message.senderAgentId.length > MAX_MAILBOX_IDENTITY_CHARS)) ||
			(message.threadId !== undefined &&
				(typeof message.threadId !== "string" ||
					message.threadId.length === 0 ||
					message.threadId.length > MAX_MAILBOX_IDENTITY_CHARS)) ||
			(message.replyToMessageId !== undefined &&
				(typeof message.replyToMessageId !== "string" ||
					message.replyToMessageId.length === 0 ||
					message.replyToMessageId.length > MAX_MAILBOX_MESSAGE_ID_CHARS)) ||
			(message.expectReply !== undefined && typeof message.expectReply !== "boolean") ||
			(message.failureReason !== undefined &&
				(typeof message.failureReason !== "string" ||
					message.failureReason.length === 0 ||
					message.failureReason.length > MAX_MAILBOX_IDENTITY_CHARS))
		) {
			throw new Error("Worker agent mailbox contains an invalid message.");
		}
		let env: WorkerAgentMessageEnvelope | undefined;
		if (message.env !== undefined) {
			const candidate = message.env as unknown as Record<string, unknown> | null;
			if (
				!isRecordObject(candidate) ||
				!Object.keys(candidate).every((field) => field === "v" || field === "k") ||
				candidate.v !== 1 ||
				candidate.k !== message.kind
			) {
				throw new Error("Worker agent mailbox contains an invalid message envelope.");
			}
			env = { v: 1, k: message.kind };
		}
		const receiptOrigin =
			message.receiptOrigin === undefined ? undefined : workerReceiptOriginFromValue(message.receiptOrigin);
		const { turnOrigin, ownerDirect } = parseThirdPartyTurnAndOwnerDirect(
			message.turnOrigin,
			message.ownerDirect,
			"mailbox",
		);
		const delegationObjectiveId = parseDelegationObjectiveId(message.delegationObjectiveId);
		const createdAt = readMailboxTimestamp(message.createdAt, "Worker agent mailbox message creation");
		const deliveredAt = readMailboxTransition(
			message.deliveredAt,
			"Worker agent mailbox message delivery",
			createdAt,
		);
		const repliedAt = readMailboxTransition(message.repliedAt, "Worker agent mailbox message reply");
		const failedAt = readMailboxTransition(message.failedAt, "Worker agent mailbox message failure", createdAt);

		if (repliedAt !== undefined && deliveredAt === undefined) {
			throw new Error("Worker agent mailbox message reply timestamp has no delivery timestamp.");
		}
		if (repliedAt !== undefined && deliveredAt !== undefined && Date.parse(repliedAt) < Date.parse(deliveredAt)) {
			throw new Error("Worker agent mailbox message reply timestamp predates delivery.");
		}
		if (repliedAt !== undefined && message.expectReply !== true) {
			throw new Error("Worker agent mailbox replied message did not expect a reply.");
		}

		// A message fails while undelivered, or after delivery only when its awaited reply was abandoned.
		if (
			(failedAt === undefined) !== (message.failureReason === undefined) ||
			(failedAt !== undefined && deliveredAt !== undefined && message.expectReply !== true)
		) {
			throw new Error("Worker agent mailbox contains invalid task failure state.");
		}
		if (failedAt !== undefined && (repliedAt !== undefined || replyReceipt !== undefined)) {
			throw new Error("Worker agent mailbox contains invalid task failure state.");
		}
		if ((repliedAt === undefined) !== (replyReceipt === undefined)) {
			throw new Error("Worker agent mailbox replied message is missing its durable reply receipt.");
		}
		return {
			...message,
			...(env ? { env } : {}),
			...(receiptOrigin ? { receiptOrigin } : {}),
			...(turnOrigin ? { turnOrigin } : {}),
			...(ownerDirect ? { ownerDirect: true as const } : {}),
			...(delegationObjectiveId ? { delegationObjectiveId } : {}),
			createdAt,
			...(deliveredAt ? { deliveredAt } : {}),
			...(repliedAt ? { repliedAt } : {}),
			...(replyReceipt ? { replyReceipt } : {}),
			...(failedAt ? { failedAt, failureReason: message.failureReason } : {}),
			...(task ? { task } : {}),
		};
	});
	if (new Set(messages.map((message) => message.messageId)).size !== messages.length) {
		throw new Error("Worker agent mailbox contains duplicate message identities.");
	}
	remainingOrdinarySlots(messages);
	if (state.replyAcknowledgements !== undefined && !Array.isArray(state.replyAcknowledgements)) {
		throw new Error("Worker agent mailbox contains invalid reply acknowledgement state.");
	}
	const messagesById = new Map(messages.map((message) => [message.messageId, message]));
	const acknowledgedMessageIds = new Set<string>();
	const acknowledgementIds = new Set<string>();
	const replyAcknowledgements = (state.replyAcknowledgements ?? []).map((stored): WorkerReplyAcknowledgement => {
		const acknowledgement = {
			...stored,
			replyContent: decodeWorkerBrief(stored?.replyContent, INLINE_WORKER_MESSAGE_CHARS),
		};
		if (
			!isRecordObject(acknowledgement) ||
			typeof acknowledgement.messageId !== "string" ||
			acknowledgement.messageId.length === 0 ||
			acknowledgement.messageId.length > MAX_MAILBOX_MESSAGE_ID_CHARS ||
			typeof acknowledgement.acknowledgementId !== "string" ||
			acknowledgement.acknowledgementId.length === 0 ||
			acknowledgement.acknowledgementId.length > MAX_MAILBOX_MESSAGE_ID_CHARS ||
			typeof acknowledgement.replyContent !== "string" ||
			acknowledgement.replyContent.length === 0 ||
			acknowledgement.replyContent.length > MAX_WORKER_MESSAGE_CHARS ||
			!acknowledgement.replyContent.trim() ||
			normalizeWorkerMessageContent(acknowledgement.replyContent) !== acknowledgement.replyContent ||
			acknowledgedMessageIds.has(acknowledgement.messageId) ||
			acknowledgementIds.has(acknowledgement.acknowledgementId)
		) {
			throw new Error("Worker agent mailbox contains invalid reply acknowledgement state.");
		}
		const message = messagesById.get(acknowledgement.messageId);
		if (
			!message ||
			message.deliveredAt === undefined ||
			message.expectReply !== true ||
			message.repliedAt === undefined ||
			message.replyReceipt?.replyMessageId !== acknowledgement.acknowledgementId ||
			message.replyReceipt.contentDigest !== replyIntentDigest(acknowledgement.replyContent)
		) {
			throw new Error("Worker agent mailbox reply acknowledgement does not reference a retained request.");
		}
		acknowledgedMessageIds.add(acknowledgement.messageId);
		acknowledgementIds.add(acknowledgement.acknowledgementId);
		return {
			messageId: acknowledgement.messageId,
			acknowledgementId: acknowledgement.acknowledgementId,
			replyContent: acknowledgement.replyContent,
		};
	});
	if (state.replayReceipts !== undefined && !Array.isArray(state.replayReceipts)) {
		throw new Error("Worker agent mailbox contains invalid replay receipt state.");
	}
	const replayIdentities = new Set<string>();
	const replyMessageIds = new Set<string>();
	const replayReceipts = (state.replayReceipts ?? []).map((receipt): WorkerMailboxReplayReceipt => {
		if (
			!isRecordObject(receipt) ||
			typeof receipt.messageId !== "string" ||
			!receipt.messageId ||
			receipt.messageId.length > MAX_MAILBOX_MESSAGE_ID_CHARS
		) {
			throw new Error("Worker agent mailbox contains invalid replay receipt state.");
		}
		const replayIdentity = `${String(receipt.kind)}:${receipt.messageId}`;
		if (replayIdentities.has(replayIdentity)) {
			throw new Error("Worker agent mailbox contains duplicate replay receipt identities.");
		}
		replayIdentities.add(replayIdentity);
		if (receipt.kind === "control") {
			if (
				!isSha256Hex(receipt.intentDigest) ||
				!hasOnlyKeys(receipt, CONTROL_REPLAY_FIELDS) ||
				(receipt.digestVersion !== undefined && receipt.digestVersion !== 2) ||
				(receipt.failed !== undefined && (receipt.failed !== true || receipt.deliveredAt !== undefined))
			) {
				throw new Error("Worker agent mailbox contains invalid control replay receipt state.");
			}
			const deliveredAt = readMailboxTransition(receipt.deliveredAt, "Worker agent mailbox message replay delivery");
			return controlReplayReceipt(
				receipt.messageId,
				receipt.intentDigest,
				deliveredAt,
				receipt.failed === true ? true : undefined,
				receipt.digestVersion === 2 ? 2 : undefined,
			);
		}
		if (receipt.kind !== "reply" || !hasOnlyKeys(receipt, REPLY_REPLAY_FIELDS)) {
			throw new Error("Worker agent mailbox contains invalid reply replay receipt state.");
		}
		const replyReceipt = parseReplyReceiptFields(receipt, "reply replay receipt state");
		if (replyMessageIds.has(replyReceipt.replyMessageId)) {
			throw new Error("Worker agent mailbox contains duplicate reply replay identities.");
		}
		replyMessageIds.add(replyReceipt.replyMessageId);
		return { kind: "reply", messageId: receipt.messageId, ...replyReceipt };
	});
	if (replayReceipts.length > MAX_MAILBOX_REPLAY_RECEIPTS) {
		throw new Error("Worker agent mailbox exceeds its replay receipt bound.");
	}
	if (replayReceipts.filter((receipt) => receipt.kind === "control").length > MAX_REPLAY_EVIDENCE_SLOTS) {
		throw new Error("Worker agent mailbox exceeds its control replay receipt bound.");
	}
	if (projectedReplayEvidenceSlots({ messages, replayReceipts }) > MAX_MAILBOX_REPLAY_RECEIPTS) {
		throw new Error("Worker agent mailbox exceeds its projected replay evidence bound.");
	}
	for (const message of messages) {
		const controlReceipt = controlReplayReceiptFor(replayReceipts, message.messageId);
		if (
			controlReceipt &&
			(controlReceipt.deliveredAt !== message.deliveredAt ||
				!receiptRecordsIntent(controlReceipt, message.messageId, message))
		) {
			throw new Error("Worker agent mailbox control message conflicts with its durable replay receipt.");
		}
		if (message.replyReceipt) {
			const replyReceipt = replyReplayReceiptFor(replayReceipts, message.messageId);
			if (
				!replyReceipt ||
				replyReceipt.replyMessageId !== message.replyReceipt.replyMessageId ||
				replyReceipt.requestSenderId !== message.replyReceipt.requestSenderId ||
				replyReceipt.contentDigest !== message.replyReceipt.contentDigest
			) {
				throw new Error("Worker agent mailbox reply conflicts with its durable replay receipt.");
			}
		}
	}
	return { version: 1, parentSessionId, agentId, messages, replyAcknowledgements, replayReceipts };
}

/** Persisted correlation record: an unknown field or a malformed id is a corrupt mailbox, not a default. */
function normalizeOptionalIdentity(value: unknown, label: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new TypeError(`Worker control ${label} is invalid.`);
	const normalized = value.trim();
	if (!normalized || normalized.length > MAX_MAILBOX_IDENTITY_CHARS) {
		throw new TypeError(`Worker control ${label} is invalid.`);
	}
	return normalized;
}

function normalizeWorkerAgentCorrelationIds(value: unknown, label: string): readonly string[] {
	return parseBoundedStringArray(value === undefined ? [] : value, {
		maxEntries: MAX_MAILBOX_CORRELATION_IDS,
		maxLength: MAX_ORCHESTRATION_IDENTIFIER_LENGTH,
		trim: true,
		invalidMessage: `Worker ${label} must contain bounded, non-empty strings.`,
		duplicateMessage: `Worker ${label} must contain unique strings.`,
		createError: (message) => new TypeError(message),
	});
}

/** Normalize one new-task correlation, or `undefined` when the turn is an intentional continuation. */
export function normalizeWorkerAgentNewTaskCorrelation(value: unknown): WorkerAgentNewTaskCorrelation | undefined {
	if (value === undefined) return undefined;
	if (
		!isPlainRecord(value) ||
		!hasOnlyKeys(value, [
			"objectiveRouteOrigin",
			"goalId",
			"controlForkMode",
			"requirementIds",
			"acceptanceCriterionIds",
			"resourcePointerIds",
			"subscriptions",
			"knowledgeReferences",
		]) ||
		(value.goalId !== undefined && typeof value.goalId !== "string")
	) {
		throw new Error("Worker agent mailbox contains invalid new-task correlation metadata.");
	}
	const goalId = normalizeOptionalIdentity(value.goalId, "new task goal id");
	const controlForkMode = normalizeOptionalIdentity(value.controlForkMode, "new task fork mode");
	const requirementIds = normalizeWorkerAgentCorrelationIds(value.requirementIds, "new task requirement ids");
	const acceptanceCriterionIds = normalizeWorkerAgentCorrelationIds(
		value.acceptanceCriterionIds,
		"new task acceptance criterion ids",
	);
	const resourcePointerIds = normalizeWorkerAgentCorrelationIds(
		value.resourcePointerIds,
		"new task resource pointer ids",
	);
	const knowledgeReferences = parseKnowledgeGrantReferences(
		value.knowledgeReferences === undefined ? [] : value.knowledgeReferences,
	);
	const subscriptions =
		value.subscriptions === undefined
			? undefined
			: parseHostEventSubscriptions(value.subscriptions, "new task subscriptions");
	return {
		...objectiveRouteOriginFields(value.objectiveRouteOrigin),
		...(subscriptions === undefined ? {} : { subscriptions }),
		...(knowledgeReferences.length > 0 ? { knowledgeReferences } : {}),
		...(goalId ? { goalId } : {}),
		...(controlForkMode ? { controlForkMode } : {}),
		...(requirementIds.length > 0 ? { requirementIds } : {}),
		...(acceptanceCriterionIds.length > 0 ? { acceptanceCriterionIds } : {}),
		...(resourcePointerIds.length > 0 ? { resourcePointerIds } : {}),
	};
}

export function normalizeWorkerAgentDependencyTaskIds(value: unknown): readonly string[] {
	return parseBoundedStringArray(value === undefined ? [] : value, {
		maxEntries: MAX_ORCHESTRATION_COLLECTION_LENGTH,
		maxLength: MAX_ORCHESTRATION_IDENTIFIER_LENGTH,
		trim: true,
		invalidMessage: "Worker dependency task ids must contain bounded, non-empty strings.",
		duplicateMessage: "Worker dependency task ids must contain unique strings.",
		createError: (message) => new TypeError(message),
	});
}

function normalizeTaskMetadata(task: WorkerAgentTaskMetadata | undefined): WorkerAgentTaskMetadata | undefined {
	if (task === undefined) return undefined;
	if (task.kind === "host_event") {
		const binding = parseWorkerHostEventRecord(task.binding);
		if (!binding) throw new TypeError("Worker host-event binding is invalid.");
		return { kind: "host_event", binding };
	}
	if (task.kind === "agent_turn") {
		const dependsOnTaskIds = normalizeWorkerAgentDependencyTaskIds(task.dependsOnTaskIds);
		const newTask = normalizeWorkerAgentNewTaskCorrelation(task.newTask);
		return {
			kind: "agent_turn",
			...(dependsOnTaskIds.length > 0 ? { dependsOnTaskIds } : {}),
			...(newTask ? { newTask } : {}),
		};
	}
	const sourceAttemptId = normalizeOptionalIdentity(task.sourceAttemptId, "terminal source attempt id");
	if (!sourceAttemptId) throw new TypeError("Worker terminal source attempt id is invalid.");
	return { kind: "terminal_handoff", sourceAttemptId };
}

function normalizeControlIntent(input: ControlIntent): ControlIntent {
	const task = normalizeTaskMetadata(input.task);
	// A task-bearing message carries the worker's brief and is retained verbatim; ordinary peer
	// coordination keeps its normalizing trim.
	const content = task === undefined ? normalizeWorkerMessageContent(input.content) : input.content;
	if (!content.trim()) throw new TypeError("A worker control message is required.");
	const contentLimit = MAX_WORKER_MESSAGE_CHARS;
	if (content.length > contentLimit) {
		throw new TypeError(`Worker control messages may not exceed ${contentLimit.toLocaleString("en-US")} characters.`);
	}
	const senderAgentId = normalizeOptionalIdentity(input.senderAgentId, "sender agent id");
	const threadId = normalizeOptionalIdentity(input.threadId, "thread id");
	const replyToMessageId = normalizeOptionalIdentity(input.replyToMessageId, "reply message id");
	return {
		content,
		...(senderAgentId ? { senderAgentId } : {}),
		...(threadId ? { threadId } : {}),
		...(replyToMessageId ? { replyToMessageId } : {}),
		...(input.expectReply === true ? { expectReply: true } : {}),
		...(task ? { task } : {}),
	};
}

function sameTaskMetadata(
	left: WorkerAgentTaskMetadata | undefined,
	right: WorkerAgentTaskMetadata | undefined,
): boolean {
	if (left?.kind !== right?.kind) return false;
	if (left?.kind === "agent_turn" && right?.kind === "agent_turn") {
		const leftDependencies = left.dependsOnTaskIds ?? [];
		const rightDependencies = right.dependsOnTaskIds ?? [];
		return (
			leftDependencies.length === rightDependencies.length &&
			leftDependencies.every((dependencyId, index) => dependencyId === rightDependencies[index]) &&
			isDeepStrictEqual(left.newTask, right.newTask)
		);
	}
	if (left?.kind === "terminal_handoff" && right?.kind === "terminal_handoff") {
		return left.sourceAttemptId === right.sourceAttemptId;
	}
	if (left?.kind === "host_event" && right?.kind === "host_event")
		return isDeepStrictEqual(left.binding, right.binding);
	return true;
}

function hasExternalReplayAuthority(message: Pick<WorkerAgentMessage, "replyToMessageId" | "task">): boolean {
	return (
		message.replyToMessageId !== undefined ||
		message.task?.kind === "terminal_handoff" ||
		message.task?.kind === "host_event"
	);
}

/** Both durable reads and admission reserve the mandatory slots only while those messages are pending. */
function remainingOrdinarySlots(messages: readonly WorkerAgentMessage[]): number {
	let mandatory = 0;
	let ordinaryPending = 0;
	for (const message of messages) {
		if (!isPendingMessage(message)) continue;
		if (hasExternalReplayAuthority(message)) mandatory++;
		else ordinaryPending++;
	}
	if (ordinaryPending > MAX_MAILBOX_MESSAGES)
		throw new Error(`Worker agent mailbox reached its ${MAX_MAILBOX_MESSAGES} message limit.`);
	if (mandatory > MAX_MAILBOX_MESSAGES)
		throw new Error(`Worker agent mailbox reached its ${MAX_MAILBOX_MESSAGES} mandatory message limit.`);
	const remaining = MAX_ORDINARY_RETAINED_MESSAGES - (messages.length - mandatory);
	if (remaining < 0) throw new Error("Worker agent mailbox ordinary retained-message capacity is exhausted.");
	return remaining;
}

function projectedReplayEvidenceSlots(state: Pick<WorkerAgentMailboxState, "messages" | "replayReceipts">): number {
	return state.replayReceipts.length + state.messages.filter(awaitsReplyReceipt).length;
}

function normalizeReplyAcknowledgement(
	messageId: string,
	acknowledgementId: string,
): WorkerReplyAcknowledgementIdentity {
	const normalizedMessageId = messageId.trim();
	if (!normalizedMessageId || normalizedMessageId.length > MAX_MAILBOX_MESSAGE_ID_CHARS) {
		throw new TypeError("A worker control message id is invalid.");
	}
	const normalizedAcknowledgementId = acknowledgementId.trim();
	if (!normalizedAcknowledgementId || normalizedAcknowledgementId.length > MAX_MAILBOX_MESSAGE_ID_CHARS) {
		throw new TypeError("A worker reply acknowledgement id is invalid.");
	}
	return { messageId: normalizedMessageId, acknowledgementId: normalizedAcknowledgementId };
}

function pruneDeliveredHistory(state: WorkerAgentMailboxState, ordinaryAdmission: boolean): WorkerAgentMailboxState {
	const protectedReplyIds = new Set(state.replyAcknowledgements.map((ack) => ack.messageId));
	const protectedMessages = state.messages.filter(
		(message) => hasOpenMessageObligation(message) || protectedReplyIds.has(message.messageId),
	);
	const slots = remainingOrdinarySlots(protectedMessages);
	const retainedIds = new Set(protectedMessages.map((message) => message.messageId));
	const recentDelivered =
		slots > 0 ? state.messages.filter((message) => !retainedIds.has(message.messageId)).slice(-slots) : [];
	const next = {
		...state,
		messages: [...protectedMessages, ...recentDelivered].sort((left, right) =>
			left.createdAt.localeCompare(right.createdAt),
		),
	};
	const limit = ordinaryAdmission ? MAX_ORDINARY_MAILBOX_BYTES : MAX_MAILBOX_BYTES;
	while ((ordinaryAdmission ? ordinaryAdmissionEncodedBytes(next) : workerMailboxStorageCharge(next)) > limit) {
		const oldest = next.messages.findIndex((message) => !retainedIds.has(message.messageId));
		if (oldest < 0) break;
		next.messages.splice(oldest, 1);
	}
	return next;
}

/** Pure transition shared by retention inspection and the locked expiry transaction. */
function expireObligationsInState(
	state: WorkerAgentMailboxState,
	cutoffMs: number,
	failureReason: string,
): { state: WorkerAgentMailboxState; expired: ExpiredWorkerObligation[] } {
	const expired: ExpiredWorkerObligation[] = [];
	const acknowledgements = new Map(
		state.replyAcknowledgements.map((acknowledgement) => [acknowledgement.messageId, acknowledgement]),
	);
	const rolledBackIds = new Set<string>();
	const undeliveredIds = new Set<string>();
	const messages = state.messages.map((message): WorkerAgentMessage => {
		if (message.failedAt !== undefined) return message;
		let obligation: ExpiredWorkerObligationState | undefined;
		if (message.deliveredAt === undefined) {
			if (Date.parse(message.createdAt) < cutoffMs) obligation = "undelivered";
		} else if (message.expectReply === true) {
			if (message.repliedAt === undefined) {
				if (Date.parse(message.deliveredAt) < cutoffMs) obligation = "awaiting_reply";
			} else if (acknowledgements.has(message.messageId) && Date.parse(message.repliedAt) < cutoffMs) {
				obligation = "unconfirmed_reply";
			}
		}
		if (!obligation) return message;
		expired.push(
			obligationEvidence(
				message,
				obligation,
				obligation === "unconfirmed_reply" ? acknowledgements.get(message.messageId)?.replyContent : undefined,
			),
		);
		if (obligation === "undelivered") undeliveredIds.add(message.messageId);
		const settled = { ...message, failedAt: mailboxTransitionTime(message.createdAt), failureReason };
		if (obligation === "unconfirmed_reply") {
			rolledBackIds.add(message.messageId);
			delete settled.repliedAt;
			delete settled.replyReceipt;
		}
		return settled;
	});
	if (expired.length === 0) return { state, expired };
	return {
		state: {
			...state,
			messages,
			replyAcknowledgements: state.replyAcknowledgements.filter(
				(acknowledgement) => !rolledBackIds.has(acknowledgement.messageId),
			),
			replayReceipts: failUndeliveredControlReceipts(
				state.replayReceipts.filter((receipt) => receipt.kind !== "reply" || !rolledBackIds.has(receipt.messageId)),
				undeliveredIds,
			),
		},
		expired,
	};
}

function ordinaryAdmissionEncodedBytes(state: WorkerAgentMailboxState): number {
	const projectedDeliveryIds = new Set(
		state.messages
			.filter((message) => isPendingMessage(message) && !hasExternalReplayAuthority(message))
			.map((message) => message.messageId),
	);
	return workerMailboxStorageCharge(
		{
			...state,
			messages: state.messages.map((message) =>
				projectedDeliveryIds.has(message.messageId)
					? { ...message, deliveredAt: MAX_MAILBOX_TRANSITION_TIMESTAMP }
					: message,
			),
			replayReceipts: state.replayReceipts.map((receipt) =>
				receipt.kind === "control" &&
				receipt.deliveredAt === undefined &&
				projectedDeliveryIds.has(receipt.messageId)
					? { ...receipt, deliveredAt: MAX_MAILBOX_TRANSITION_TIMESTAMP }
					: receipt,
			),
		},
		true,
	);
}

function taskFailureReason(reason: string): string {
	const failureReason = reason.trim();
	if (!failureReason || failureReason.length > MAX_MAILBOX_IDENTITY_CHARS)
		throw new TypeError("A worker task failure reason is invalid.");
	return failureReason;
}

function isPendingOrdinaryTask(message: WorkerAgentMessage): boolean {
	return (
		message.task?.kind === "agent_turn" &&
		message.replyToMessageId === undefined &&
		message.expectReply !== true &&
		isPendingMessage(message)
	);
}

/**
 * Bounded durable inbox for a single logical worker agent.
 *
 * A message is never considered delivered merely because a controller read it. Its caller must
 * acknowledge it only after the exact corresponding user message has been appended to the child
 * WorkerConversation. The in-process subscription is a notification edge, not a polling loop.
 */
export class WorkerAgentMailbox {
	/** Where this mailbox's file and its project conversation live. */
	private readonly roots: WorkerConversationRoots;
	private readonly projectClaim?: SpecialistContextClaim;
	private readonly parentSessionId: string;
	private readonly agentId: string;
	private readonly file: string;
	private readonly assertNewIntake?: () => void;
	private readonly listeners = new Set<() => void>();
	private observedProjectReference?: WorkerMailboxContextReference;

	constructor(options: WorkerAgentMailboxOptions) {
		this.roots = { agentDir: options.agentDir, orchestrationHome: options.orchestrationHome };
		this.projectClaim = options.projectClaim ? structuredClone(options.projectClaim) : undefined;
		this.parentSessionId = assertIdentity(options.parentSessionId, "parent session id");
		this.agentId = assertIdentity(options.agentId, "agent id");
		this.file = workerMailboxPath(options.orchestrationHome, this.parentSessionId, this.agentId);
		this.assertNewIntake = options.assertNewIntake;
	}

	getProjectClaim(): SpecialistContextClaim | undefined {
		return this.projectClaim ? structuredClone(this.projectClaim) : undefined;
	}

	/** Inspect the existing durable state through its canonical open-obligation rule; never write it. */
	getResourceSnapshot(): WorkerAgentMailboxResourceSnapshot {
		const state = this.read();
		return {
			parentSessionId: this.parentSessionId,
			agentId: this.agentId,
			listenerCount: this.listeners.size,
			hasOpenObligation: workerMailboxHasOpenObligation(state),
			pendingMessageIds: state.messages.filter(isPendingMessage).map((message) => message.messageId),
			replyAcknowledgementIds: state.replyAcknowledgements.map(
				(acknowledgement) => acknowledgement.acknowledgementId,
			),
		};
	}

	/** Exclude admission until the owner finishes publishing availability under its transcript lock. */
	withQuiescentMailbox(release: () => void): boolean {
		return withSessionBundleFileInspection(this.roots.orchestrationHome, this.parentSessionId, this.file, () => {
			if (workerMailboxHasOpenObligation(this.read())) return false;
			// The callback validates the exact claim under the transcript lock, after the mailbox.
			release();
			return true;
		});
	}

	enqueue(
		input: ControlIntent & {
			kind: WorkerAgentMessageKind;
			receiptOrigin?: WorkerReceiptOrigin;
			turnOrigin?: TurnOriginRecord;
		},
	): WorkerAgentMessage {
		const accepted = this.enqueueWithReceipt(input);
		if (accepted.status !== "retained") throw new Error("Unkeyed worker control unexpectedly resolved as a replay.");
		return accepted.message;
	}

	/**
	 * Return exact creation or replay evidence. The synchronous onAdmitted hook runs under the
	 * mailbox lock, after deterministic admission checks and before the new message is written.
	 */
	enqueueWithReceipt(
		input: ControlIntent & {
			kind: WorkerAgentMessageKind;
			receiptOrigin?: WorkerReceiptOrigin;
			turnOrigin?: TurnOriginRecord;
			ownerDirect?: true;
			delegationObjectiveId?: string;
			idempotencyKey?: string;
			onAdmitted?: () => void;
		},
	): WorkerAgentEnqueueReceipt {
		return this.enqueueMessage(input);
	}

	enqueueHostEvent(
		binding: HostEventDeliveryBinding,
		content: string,
		hostEvents: HostEventRuntime,
	): WorkerAgentEnqueueReceipt {
		if (binding.execution.agentId !== this.agentId || binding.contentDigest !== sha256Hex(content))
			throw new TypeError("Host event content or agent differs from its binding.");
		return this.enqueueMessage(
			{
				kind: "follow_up",
				content,
				task: { kind: "host_event", binding },
				receiptOrigin: hostEvents.getEvent(binding.eventId)?.origin,
			},
			{ binding, hostEvents },
		);
	}

	private enqueueMessage(
		input: Parameters<WorkerAgentMailbox["enqueueWithReceipt"]>[0],
		hostEvent?: { binding: HostEventDeliveryBinding; hostEvents: HostEventRuntime },
	): WorkerAgentEnqueueReceipt {
		const intent = normalizeControlIntent(input);
		if (!hostEvent && intent.task?.kind === "host_event")
			throw new TypeError("Host events require their dedicated guarded mailbox admission.");
		const key = input.idempotencyKey;
		const idempotencyKey = key?.trim();
		if (key !== undefined && (!idempotencyKey || idempotencyKey.length > MAX_MAILBOX_IDEMPOTENCY_KEY_CHARS)) {
			throw new TypeError("Worker control idempotency key is invalid.");
		}
		const { turnOrigin, ownerDirect } = parseThirdPartyTurnAndOwnerDirect(
			input.turnOrigin,
			input.ownerDirect,
			"enqueue",
		);
		const delegationObjectiveId = parseDelegationObjectiveId(input.delegationObjectiveId);
		const message: WorkerAgentMessage = {
			messageId:
				hostEvent?.binding.messageId ??
				(idempotencyKey
					? workerAgentMessageId(this.parentSessionId, idempotencyKey)
					: `worker-message-${randomUUID()}`),
			kind: input.kind,
			env: { v: 1, k: input.kind },
			...intent,
			...(input.receiptOrigin ? { receiptOrigin: workerReceiptOriginFromValue(input.receiptOrigin) } : {}),
			...(turnOrigin ? { turnOrigin } : {}),
			...(ownerDirect ? { ownerDirect: true as const } : {}),
			...(delegationObjectiveId ? { delegationObjectiveId } : {}),
			createdAt: new Date().toISOString(),
		};
		// A keyed message written now carries version 2; a replay of an older identity is judged under the version its
		// stored message or receipt carries, so an old key replayed from this build still replays.
		const replayKeyed = idempotencyKey !== undefined;
		const externallyReplayOwned = hasExternalReplayAuthority(message);
		let queued = message;
		let created = false;
		let completedReplay = false;
		this.update(
			(state) => {
				const existing = state.messages.find((candidate) => candidate.messageId === message.messageId);
				const replayReceipt = controlReplayReceiptFor(state.replayReceipts, message.messageId);
				const addsControlReceipt = replayKeyed && !externallyReplayOwned && replayReceipt === undefined;
				if (
					addsControlReceipt &&
					state.replayReceipts.filter((receipt) => receipt.kind === "control").length >= MAX_REPLAY_EVIDENCE_SLOTS
				) {
					throw new Error(
						`Worker agent mailbox control replay receipt capacity reached its ${MAX_REPLAY_EVIDENCE_SLOTS} entry limit.`,
					);
				}
				if (existing) {
					// `kind` is the delivery-mode projection at first acceptance. It is deliberately not
					// part of task intent and is never rewritten when a retry observes a different live
					// activity state. The durable `task` identity owns whether an idle turn is required.
					const sameIntent =
						existing.content === message.content &&
						existing.senderAgentId === message.senderAgentId &&
						existing.threadId === message.threadId &&
						existing.replyToMessageId === message.replyToMessageId &&
						existing.expectReply === message.expectReply &&
						sameTaskMetadata(existing.task, message.task);
					if (!sameIntent) {
						throw new WorkerControlIdentityConflictError(
							"Worker control idempotency identity conflicts with an existing message.",
						);
					}
					if (replayKeyed && replayReceipt && !receiptRecordsIntent(replayReceipt, message.messageId, message)) {
						throw new WorkerControlIdentityConflictError(
							"Worker control idempotency identity conflicts with its durable replay receipt.",
						);
					}
					// A receipt-owned message that failed before delivery is reported as failed, never as accepted.
					if (
						(!externallyReplayOwned || hostEvent) &&
						existing.failedAt !== undefined &&
						existing.deliveredAt === undefined
					) {
						throw new WorkerControlDeadLetteredError(existing.messageId, existing.failureReason);
					}
					queued = existing;
					// The receipt a stored message lacks is written under the version the stored message selects.
					const existingDigestVersion: ControlDigestVersion = existing.env ? 2 : 1;
					return replayKeyed && !externallyReplayOwned && !replayReceipt
						? {
								...state,
								replayReceipts: [
									...state.replayReceipts,
									controlReplayReceipt(
										message.messageId,
										controlDigestFor(existingDigestVersion, message.messageId, message),
										existing.deliveredAt,
										undefined,
										existingDigestVersion === 2 ? 2 : undefined,
									),
								],
							}
						: state;
				}
				if (replayReceipt) {
					if (!replayKeyed || !receiptRecordsIntent(replayReceipt, message.messageId, message)) {
						throw new WorkerControlIdentityConflictError(
							"Worker control idempotency identity conflicts with its durable replay receipt.",
						);
					}
					if (replayReceipt.failed) throw new WorkerControlDeadLetteredError(message.messageId);
					completedReplay = true;
					return state;
				}
				// Exact retained messages and receipts settle above. Only a fresh obligation needs admission.
				this.assertNewIntake?.();
				created = true;
				return {
					...state,
					messages: [...state.messages, message],
					...(replayKeyed && !externallyReplayOwned
						? {
								replayReceipts: [
									...state.replayReceipts,
									controlReplayReceipt(
										message.messageId,
										controlDigestFor(2, message.messageId, message),
										undefined,
										undefined,
										2,
									),
								],
							}
						: {}),
				};
			},
			!externallyReplayOwned,
			true,
			() => {
				if (created) {
					input.onAdmitted?.();
					assertWorkerReceiptAdmission(input.receiptOrigin);
				}
			},
			undefined,
			hostEvent
				? (write) =>
						hostEvent.hostEvents.guardedDelivery(hostEvent.binding, "enqueue", (transaction) => {
							write();
							transaction.acknowledgeMailbox();
						})
				: undefined,
		);
		if (created) this.notify();
		if (completedReplay) return { status: "completed_replay", messageId: message.messageId, created: false };
		return { status: "retained", messageId: queued.messageId, message: structuredClone(queued), created };
	}

	pending(kind?: WorkerAgentMessageKind): WorkerAgentMessage[] {
		return this.read().messages.filter(
			(message) => isPendingMessage(message) && (kind === undefined || message.kind === kind),
		);
	}

	/** Oldest-first executable intents that have not reached the durable transcript boundary. */
	pendingTaskBearing(): WorkerAgentMessage[] {
		return this.read().messages.filter(isPendingTaskBearingMessage);
	}

	/** Cancellation eligibility shared with the durable ordinary-task transition. */
	pendingOrdinarySteers(): WorkerAgentMessage[] {
		return this.read().messages.filter((message) => message.kind === "steer" && isPendingOrdinaryTask(message));
	}

	acknowledgeDelivered(messageId: string): void {
		this.markTimestamp(messageId, "deliveredAt");
	}

	/**
	 * Settle this exact transport copy in one mailbox -> transcript -> canonical scope. The caller's
	 * transcript step consumes or proves absence in the original transcript; no other process can
	 * consume, retire or rebind this copy before its physical settlement and canonical receipt land.
	 * `pending` reports whether the locked physical copy is still open.
	 */
	settleHostEvent(
		binding: HostEventDeliveryBinding,
		hostEvents: HostEventRuntime,
		reconcileTranscript: (pending: boolean) => void,
	): void {
		let changed = false;
		// Admission excludes deletion; the no-create file inspection never revives an absent mailbox directory.
		withSessionBundleAdmission(this.roots.orchestrationHome, this.parentSessionId, () =>
			withSessionBundleFileInspection(this.roots.orchestrationHome, this.parentSessionId, this.file, () => {
				const message = this.read().messages.find((candidate) => candidate.messageId === binding.messageId);
				if (message && (message.task?.kind !== "host_event" || !isDeepStrictEqual(message.task.binding, binding)))
					throw new WorkerControlIdentityConflictError("Host event transport binding changed.");
				const pending = message !== undefined && isPendingMessage(message);
				reconcileTranscript(pending);
				if (!pending) {
					// A settled or absent physical copy needs no project-transcript authority to acknowledge.
					hostEvents.guardedDelivery(binding, "reconcile", (transaction) => {
						if (!transaction.delivery.transcriptReceipt && !transaction.delivery.bindingRetired)
							throw new Error("Host event transport still owns an unconsumed binding.");
						transaction.acknowledgeMailboxSettlement();
					});
					return;
				}
				const consumed = hostEvents.getDelivery(binding.deliveryId)?.transcriptReceipt !== undefined;
				this.update(
					(state) => ({
						...state,
						messages: state.messages.map((candidate) => {
							if (candidate.messageId !== binding.messageId || candidate.task?.kind !== "host_event")
								return candidate;
							if (!isDeepStrictEqual(candidate.task.binding, binding))
								throw new WorkerControlIdentityConflictError("Host event transport binding changed.");
							if (candidate.deliveredAt || candidate.failedAt) return candidate;
							changed = true;
							return consumed
								? { ...candidate, deliveredAt: mailboxTransitionTime(candidate.createdAt) }
								: {
										...candidate,
										failedAt: mailboxTransitionTime(candidate.createdAt),
										failureReason: "host_event_binding_retired",
									};
						}),
					}),
					false,
					false,
					undefined,
					undefined,
					(write) =>
						hostEvents.guardedDelivery(binding, "reconcile", (transaction) => {
							// The mailbox lock excludes every consumer and retirer of this copy since the transcript step.
							if ((transaction.delivery.transcriptReceipt !== undefined) !== consumed)
								throw new Error("Host event consumption changed inside its mailbox settlement scope.");
							if (!transaction.delivery.transcriptReceipt && !transaction.delivery.bindingRetired)
								throw new Error("Host event transport still owns an unconsumed binding.");
							write();
							transaction.acknowledgeMailboxSettlement();
						}),
				);
			}),
		);
		if (changed) this.notify();
	}

	awaitingReplies(): WorkerAgentMessage[] {
		return this.read().messages.filter((message) => message.deliveredAt !== undefined && awaitsReplyReceipt(message));
	}

	/** One revision. parseState rejects a retained receipt that disagrees with the message or its delivery. */
	private controlEvidence(messageId: string): WorkerAgentMessage | WorkerControlReplayReceipt | undefined {
		const id = controlMessageId(messageId);
		const state = this.read();
		return (
			state.messages.find((message) => message.messageId === id) ?? controlReplayReceiptFor(state.replayReceipts, id)
		);
	}

	getMessage(messageId: string): WorkerAgentMessage | undefined {
		const evidence = this.controlEvidence(messageId);
		return evidence && evidence.kind !== "control" ? evidence : undefined;
	}

	/**
	 * Does this exact control intent match the durable evidence retained for that message id?
	 * `undefined` means this mailbox holds no evidence either way -- neither the message nor its
	 * replay receipt survived bounded retention -- which is not proof of a match.
	 *
	 * One canonical normalization: the same `controlDigestFor` the enqueue path itself records.
	 */
	matchesControlIntent(messageId: string, intent: ControlIntent): boolean | undefined {
		const evidence = this.controlEvidence(messageId);
		const candidate = normalizeControlIntent(intent);
		if (!evidence) return undefined;
		const id = evidence.messageId;
		if (evidence.kind === "control") return receiptRecordsIntent(evidence, id, candidate);
		const version: ControlDigestVersion = evidence.env ? 2 : 1;
		return controlDigestFor(version, id, evidence) === controlDigestFor(version, id, candidate);
	}

	controlAcceptance(messageId: string): "message" | "receipt" | undefined {
		const evidence = this.controlEvidence(messageId);
		return evidence && (evidence.kind === "control" ? "receipt" : "message");
	}

	hasDeliveredControlReceipt(messageId: string): boolean {
		return this.controlEvidence(messageId)?.deliveredAt !== undefined;
	}

	resolveCompletedReply(messageId: string, content: string): WorkerReplyReceipt | undefined {
		const normalized = controlMessageId(messageId);
		const normalizedContent = normalizeReplyContent(content);
		const state = this.read();
		const request = state.messages.find((candidate) => candidate.messageId === normalized);
		const receipt = request?.replyReceipt ?? replyReplayReceiptFor(state.replayReceipts, normalized);
		if (!receipt) return undefined;
		if (receipt.contentDigest !== replyIntentDigest(normalizedContent)) {
			throw new Error("Worker reply identity conflicts with its durable source receipt.");
		}
		return {
			replyMessageId: receipt.replyMessageId,
			requestSenderId: receipt.requestSenderId,
			contentDigest: receipt.contentDigest,
		};
	}

	getReplyAcknowledgementId(messageId: string): string | undefined {
		const normalized = controlMessageId(messageId);
		return this.read().replyAcknowledgements.find((acknowledgement) => acknowledgement.messageId === normalized)
			?.acknowledgementId;
	}

	listReplyAcknowledgements(): WorkerReplyAcknowledgement[] {
		return this.read().replyAcknowledgements;
	}

	/**
	 * Mark one request replied while retaining the exact target receipt until transcript consumption.
	 * The acknowledgement id is the durable target reply id, so a retry adopts a crash-left marker.
	 */
	beginReplyAcknowledgement(messageId: string, acknowledgementId: string, replyContent: string): boolean {
		const normalized = normalizeReplyAcknowledgement(messageId, acknowledgementId);
		const normalizedContent = normalizeReplyContent(replyContent);
		const contentDigest = replyIntentDigest(normalizedContent);
		let acquired = false;
		let changed = false;
		this.update((state) => {
			const request = state.messages.find((message) => message.messageId === normalized.messageId);
			if (
				!request ||
				request.deliveredAt === undefined ||
				request.expectReply !== true ||
				request.failedAt !== undefined
			)
				return state;
			if (!request.senderAgentId) {
				throw new Error("Worker reply request has no routable requester.");
			}
			const receipt: WorkerReplyReceipt = {
				replyMessageId: normalized.acknowledgementId,
				requestSenderId: request.senderAgentId,
				contentDigest,
			};
			const durableReceipt = replyReplayReceiptFor(state.replayReceipts, normalized.messageId);
			if (
				durableReceipt &&
				(durableReceipt.replyMessageId !== receipt.replyMessageId ||
					durableReceipt.requestSenderId !== receipt.requestSenderId ||
					durableReceipt.contentDigest !== receipt.contentDigest)
			) {
				throw new Error("Worker reply identity conflicts with its durable replay receipt.");
			}
			const existing = state.replyAcknowledgements.find(
				(acknowledgement) =>
					acknowledgement.messageId === normalized.messageId ||
					acknowledgement.acknowledgementId === normalized.acknowledgementId,
			);
			if (existing) {
				if (
					existing.messageId !== normalized.messageId ||
					existing.acknowledgementId !== normalized.acknowledgementId
				) {
					throw new Error("Worker reply acknowledgement identity conflicts with an active transaction.");
				}
				if (
					request?.replyReceipt?.replyMessageId !== receipt.replyMessageId ||
					request.replyReceipt.requestSenderId !== receipt.requestSenderId ||
					request.replyReceipt.contentDigest !== receipt.contentDigest ||
					existing.replyContent !== normalizedContent
				) {
					throw new Error("Worker reply content conflicts with its active acknowledgement transaction.");
				}
				acquired = true;
				return state;
			}
			if (request.repliedAt !== undefined) return state;
			acquired = true;
			changed = true;
			return {
				...state,
				messages: state.messages.map((message) =>
					message.messageId === normalized.messageId
						? {
								...message,
								repliedAt: mailboxTransitionTime(message.deliveredAt ?? message.createdAt),
								replyReceipt: receipt,
							}
						: message,
				),
				replyAcknowledgements: [...state.replyAcknowledgements, { ...normalized, replyContent: normalizedContent }],
				replayReceipts: durableReceipt
					? state.replayReceipts
					: [...state.replayReceipts, { kind: "reply", messageId: normalized.messageId, ...receipt }],
			};
		});
		if (changed) this.notify();
		return acquired;
	}

	/** Dead-letter only an ordinary executable turn with no reply or terminal-delivery obligation. */
	deadLetterOrdinaryTask(messageId: string, reason: string): boolean {
		return this.failPending(reason, controlMessageId(messageId)).length > 0;
	}

	/**
	 * Fail every undelivered control message (a forced retire). Delivered history and replies are untouched.
	 * `recordBeforeSettling` runs inside the transaction, before the write, with bounded attributed
	 * evidence of exactly what is about to be discarded; if it throws, nothing is settled. Failing is a
	 * terminal transition, so it is never refused for the ordinary-admission byte reserve.
	 */
	deadLetterPending(
		reason: string,
		recordBeforeSettling?: (discarded: readonly ExpiredWorkerObligation[]) => void,
	): ExpiredWorkerObligation[] {
		return this.failPending(reason, undefined, recordBeforeSettling);
	}

	private failPending(
		reason: string,
		ordinaryTaskId?: string,
		recordBeforeSettling?: (discarded: readonly ExpiredWorkerObligation[]) => void,
	): ExpiredWorkerObligation[] {
		const failureReason = taskFailureReason(reason);
		let discarded: ExpiredWorkerObligation[] = [];
		this.update(
			(state) => {
				discarded = [];
				const failedIds = new Set<string>();
				const messages = state.messages.map((message) => {
					if (
						ordinaryTaskId === undefined
							? !isPendingMessage(message)
							: message.messageId !== ordinaryTaskId || !isPendingOrdinaryTask(message)
					)
						return message;
					discarded.push(obligationEvidence(message, "undelivered"));
					failedIds.add(message.messageId);
					return { ...message, failedAt: mailboxTransitionTime(message.createdAt), failureReason };
				});
				if (discarded.length === 0) return state;
				return {
					...state,
					messages,
					replayReceipts: failUndeliveredControlReceipts(state.replayReceipts, failedIds),
				};
			},
			false,
			false,
			() => {
				if (discarded.length > 0) recordBeforeSettling?.(discarded);
			},
		);
		if (discarded.length > 0) {
			if (ordinaryTaskId !== undefined)
				harnessLog.warn("workers", "an ordinary worker task was dead-lettered", { messageId: ordinaryTaskId });
			this.notify();
		}
		return discarded;
	}

	/** Read-only. Only the specialist context's claim may settle a project mailbox. */
	openObligationExpiry(
		record: ReturnType<typeof readWorkerMailboxRecord>,
		cutoffMs: number,
		reason: string,
	): "clear" | "held" | "expires" {
		const state = this.read(record);
		if (!workerMailboxHasOpenObligation(state)) return "clear";
		if (record.reference) return "held";
		const next = expireObligationsInState(state, cutoffMs, taskFailureReason(reason));
		return workerMailboxHasOpenObligation(next.state) ? "held" : "expires";
	}

	/**
	 * Fail old undelivered messages and unanswered requests. Roll back uncommitted acknowledgements
	 * first so nothing is claimed delivered or replied. A failed ledger write aborts the transaction.
	 */
	expireOpenObligations(
		cutoffMs: number,
		reason: string,
		recordBeforeSettling: (settled: readonly ExpiredWorkerObligation[]) => void,
		retention?: SessionBundleDeletionReservation,
	): ExpiredWorkerObligation[] {
		const failureReason = taskFailureReason(reason);
		let expired: ExpiredWorkerObligation[] = [];
		this.update(
			(state) => {
				const settled = expireObligationsInState(state, cutoffMs, failureReason);
				expired = settled.expired;
				return settled.state;
			},
			false,
			false,
			() => recordBeforeSettling(expired),
			retention,
		);
		if (expired.length > 0) {
			harnessLog.warn("workers", "open worker obligations expired", { count: expired.length });
			this.notify();
		}
		return expired;
	}

	/** Commit one exact reply acknowledgement and release its protected history slot. */
	commitReplyAcknowledgement(messageId: string, acknowledgementId: string): boolean {
		return this.finishReplyAcknowledgement(messageId, acknowledgementId, false);
	}

	/**
	 * Settle a request whose reply can never be delivered as failed, in one transaction: the open reply
	 * acknowledgement and the reply receipt are removed and the request becomes terminal with `reason`. It
	 * is never marked replied or delivered-as-answered, and it stops being an awaited reply that nothing can
	 * answer. `recordBeforeSettling` runs before the write with bounded evidence; if it throws, nothing is
	 * settled. Returns the evidence, or undefined when no such acknowledgement is open.
	 */
	abandonReplyAcknowledgement(
		messageId: string,
		acknowledgementId: string,
		reason: string,
		recordBeforeSettling?: (settled: ExpiredWorkerObligation) => void,
	): ExpiredWorkerObligation | undefined {
		const normalized = normalizeReplyAcknowledgement(messageId, acknowledgementId);
		const failureReason = taskFailureReason(reason);
		let evidence: ExpiredWorkerObligation | undefined;
		this.update(
			(state) => {
				evidence = undefined;
				const acknowledgement = state.replyAcknowledgements.find(
					(candidate) =>
						candidate.messageId === normalized.messageId &&
						candidate.acknowledgementId === normalized.acknowledgementId,
				);
				const request = acknowledgement
					? state.messages.find((message) => message.messageId === normalized.messageId)
					: undefined;
				if (!acknowledgement || !request || request.failedAt !== undefined) return state;
				evidence = obligationEvidence(request, "unconfirmed_reply", acknowledgement.replyContent);
				const settled = { ...request, failedAt: mailboxTransitionTime(request.createdAt), failureReason };
				delete settled.repliedAt;
				delete settled.replyReceipt;
				return {
					...state,
					messages: state.messages.map((message) => (message === request ? settled : message)),
					replyAcknowledgements: state.replyAcknowledgements.filter((candidate) => candidate !== acknowledgement),
					replayReceipts: state.replayReceipts.filter(
						(receipt) => receipt.kind !== "reply" || receipt.messageId !== normalized.messageId,
					),
				};
			},
			false,
			false,
			() => {
				if (evidence) recordBeforeSettling?.(evidence);
			},
		);
		if (evidence) this.notify();
		return evidence;
	}

	/** Roll back one exact reply acknowledgement without clearing a later or unrelated reply. */
	rollbackReplyAcknowledgement(messageId: string, acknowledgementId: string): boolean {
		return this.finishReplyAcknowledgement(messageId, acknowledgementId, true);
	}

	private markTimestamp(messageId: string, field: "deliveredAt"): boolean {
		const normalized = controlMessageId(messageId);
		let changed = false;
		this.update((state) => {
			let deliveredAt: string | undefined;
			const messages: WorkerAgentMessage[] = state.messages.map((message) => {
				if (message.messageId === normalized && message.task?.kind === "host_event")
					throw new Error("Host event acknowledgement requires canonical consumption proof.");
				if (message.messageId !== normalized || message[field] !== undefined || message.failedAt !== undefined) {
					return message;
				}
				changed = true;
				deliveredAt = mailboxTransitionTime(message.createdAt);
				return { ...message, [field]: deliveredAt };
			});
			if (!changed || !deliveredAt) return state;
			return {
				...state,
				messages,
				replayReceipts: state.replayReceipts.map((receipt) =>
					receipt.kind === "control" && receipt.messageId === normalized ? { ...receipt, deliveredAt } : receipt,
				),
			};
		});
		if (changed) this.notify();
		return changed;
	}

	private finishReplyAcknowledgement(messageId: string, acknowledgementId: string, rollback: boolean): boolean {
		const normalized = normalizeReplyAcknowledgement(messageId, acknowledgementId);
		let changed = false;
		this.update((state) => {
			const acknowledgement = state.replyAcknowledgements.find(
				(candidate) =>
					candidate.messageId === normalized.messageId &&
					candidate.acknowledgementId === normalized.acknowledgementId,
			);
			if (!acknowledgement) return state;
			changed = true;
			const messages = rollback
				? state.messages.map((message) => {
						if (message.messageId !== normalized.messageId || message.repliedAt === undefined) return message;
						const restored = { ...message };
						delete restored.repliedAt;
						delete restored.replyReceipt;
						return restored;
					})
				: state.messages;
			return {
				...state,
				messages,
				replyAcknowledgements: state.replyAcknowledgements.filter((candidate) => candidate !== acknowledgement),
				...(rollback
					? {
							replayReceipts: state.replayReceipts.filter(
								(receipt) => receipt.kind !== "reply" || receipt.messageId !== normalized.messageId,
							),
						}
					: {}),
			};
		});
		if (changed) this.notify();
		return changed;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
				// Mailbox subscribers are advisory; durable mutation results remain authoritative.
			}
		}
	}

	private readRecord(): ReturnType<typeof readWorkerMailboxRecord> {
		const record = readWorkerMailboxRecord(this.file);
		if ((this.projectClaim || this.observedProjectReference) && !record.reference)
			throw new Error("Worker project mailbox binding is missing.");
		if (this.observedProjectReference && !isDeepStrictEqual(this.observedProjectReference, record.reference))
			throw new Error("Worker project mailbox binding changed.");
		if (record.reference && !this.observedProjectReference)
			this.observedProjectReference = structuredClone(record.reference);
		return record;
	}

	/** Each default read parses a fresh snapshot. Its messages can be handed directly to callers. */
	private read(record = this.readRecord()): WorkerAgentMailboxState {
		if (record.mailbox === undefined) {
			return {
				version: 1,
				parentSessionId: this.parentSessionId,
				agentId: this.agentId,
				messages: [],
				replyAcknowledgements: [],
				replayReceipts: [],
			};
		}
		const wireBytes = Buffer.byteLength(JSON.stringify(record.mailbox)) + 1;
		if (wireBytes > MAX_MAILBOX_BYTES + 2 * MAX_WORKER_BRIEF_ATTACHMENT_BYTES)
			throw new Error("Worker agent mailbox durable size bound exceeded.");
		const state = parseState(record.mailbox, this.parentSessionId, this.agentId);
		if (workerMailboxStorageCharge(state, false, wireBytes) > MAX_MAILBOX_BYTES)
			throw new Error("Worker agent mailbox durable size bound exceeded.");
		return state;
	}

	private update(
		mutator: (state: WorkerAgentMailboxState) => WorkerAgentMailboxState,
		ordinaryAdmission = false,
		replayEvidenceAdmission = false,
		beforeWrite?: () => void,
		retention?: SessionBundleDeletionReservation,
		guardWrite?: (write: () => void) => void,
	): void {
		const mutate = () =>
			withFileLockSync(
				this.file,
				() => {
					const record = this.readRecord();
					const update = () => {
						const state = this.read(record);
						const previousOrdinaryBytes = ordinaryAdmissionEncodedBytes(state);
						const previousReplayEvidenceSlots = projectedReplayEvidenceSlots(state);
						const next = pruneDeliveredHistory(mutator(state), ordinaryAdmission);
						const addedReplayReceipt = next.replayReceipts.length > state.replayReceipts.length;
						const bytesWithoutAddedReceipt = addedReplayReceipt
							? workerMailboxStorageCharge({ ...next, replayReceipts: next.replayReceipts.slice(0, -1) })
							: undefined;
						const changed = !isDeepStrictEqual(next, state);
						const nextOrdinaryBytes = ordinaryAdmissionEncodedBytes(next);
						if (
							ordinaryAdmission &&
							changed &&
							nextOrdinaryBytes > MAX_ORDINARY_MAILBOX_BYTES &&
							nextOrdinaryBytes > previousOrdinaryBytes
						) {
							throw new Error(
								addedReplayReceipt
									? "Worker agent mailbox replay receipt storage exhausted its mandatory control byte reserve."
									: "Worker agent mailbox passive control storage exhausted its mandatory control byte reserve.",
							);
						}
						const nextReplayEvidenceSlots = projectedReplayEvidenceSlots(next);
						if (nextReplayEvidenceSlots > MAX_MAILBOX_REPLAY_RECEIPTS) {
							throw new Error("Worker agent mailbox exceeds its projected replay evidence bound.");
						}
						if (
							replayEvidenceAdmission &&
							nextReplayEvidenceSlots > MAX_REPLAY_EVIDENCE_SLOTS &&
							nextReplayEvidenceSlots > previousReplayEvidenceSlots
						) {
							throw new Error(
								`Worker agent mailbox replay evidence capacity reached its ${MAX_REPLAY_EVIDENCE_SLOTS} slot limit.`,
							);
						}
						assertWorkerAgentMailboxBounds(
							next.messages.length,
							next.replayReceipts.length,
							state.replayReceipts.length,
							workerMailboxStorageCharge(next),
							bytesWithoutAddedReceipt,
						);
						const write = () => {
							if (changed) {
								beforeWrite?.();
								writeWorkerMailboxRecord(this.file, encodeWorkerMailbox(next), record.reference);
							}
						};
						if (guardWrite) guardWrite(write);
						else write();
					};
					if (record.reference)
						WorkerConversationStore.withProjectMailboxMutation(
							this.roots,
							record.reference,
							this.parentSessionId,
							this.projectClaim,
							update,
						);
					else update();
				},
				// Host-event settlement holds this exact mailbox lock across its transcript proof.
				{ borrowedScope: currentSynchronousFileLockScope(this.file) },
			);
		if (retention) withSessionBundleRetention(this.roots.orchestrationHome, this.parentSessionId, retention, mutate);
		else withSessionBundleAdmission(this.roots.orchestrationHome, this.parentSessionId, mutate);
	}
}
