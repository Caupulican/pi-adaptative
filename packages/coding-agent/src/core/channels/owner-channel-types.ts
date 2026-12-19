/**
 * The interfaces the owner channel is built against. An owner channel is a platform chat the owner lists
 * (`channels.<name>.ownerSenders`): a message from a listed, verified identity in a private chat is the owner's words
 * reaching a persistent session from a phone. The session core delivers and gates those words; the channels core admits,
 * routes and answers them; neither imports the other's internals, so both build against these shapes.
 */

import type { MeteredMoveGate } from "../../kernel/session-contracts.ts";
import type { NestedCallPurpose } from "../../kernel/tool-contracts/nested-tool-call-contracts.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { EdgeClass } from "../autonomy/edge-policy.ts";
import type { OrdinaryWorkStatusSnapshot } from "../operator-projection/ordinary-work-status.ts";
import type { OrdinaryLateAnswer } from "../orchestration/ordinary-work-late-answer.ts";
import type { OrdinaryWorkAbortIntent } from "../orchestration/session-contracts.ts";
import type { OwnerDecisionSource } from "../owner-decisions/owner-decision-queue.ts";
import type { SubscriptionAllowance } from "../provider-admission/subscription-allowance.ts";

/** Custom session entry recording terminal revocation of an owner-channel batch delivery. */
export const OWNER_CHANNEL_REVOCATION_TYPE = "owner_channel_revocation";

/** Custom session entry recording an accepted owner-channel batch's transition to metered billing when journal persistence fails. */
export const OWNER_CHANNEL_METERED_TYPE = "owner_channel_metered_move";

export interface OwnerChannelMeteredData {
	readonly channel: string;
	readonly ref: string;
}

/** Whether `entry` records a metered billing transition matching `channel` and `ref`. */
export function isOwnerChannelMeteredEntry(
	entry: { readonly type: string; readonly customType?: string; readonly data?: unknown },
	channel: string,
	ref: string,
): boolean {
	if (entry.type !== "custom" || entry.customType !== OWNER_CHANNEL_METERED_TYPE) return false;
	if (entry.data === null || typeof entry.data !== "object") return false;
	const data = entry.data as { readonly channel?: unknown; readonly ref?: unknown };
	return data.channel === channel && data.ref === ref;
}

export interface OwnerChannelRevocationData {
	readonly source: "host";
	readonly channel: string;
	readonly ref: string;
	readonly reason: string;
}

/** Whether `entry` records a host-provenanced terminal revocation matching `channel` and `ref`. */
export function isOwnerChannelRevocationEntry(
	entry: { readonly type: string; readonly customType?: string; readonly data?: unknown },
	channel: string,
	ref: string,
): boolean {
	if (entry.type !== "custom" || entry.customType !== OWNER_CHANNEL_REVOCATION_TYPE) return false;
	if (entry.data === null || typeof entry.data !== "object") return false;
	const data = entry.data as {
		readonly source?: unknown;
		readonly channel?: unknown;
		readonly ref?: unknown;
		readonly reason?: unknown;
	};
	return (
		data.source === "host" &&
		typeof data.channel === "string" &&
		data.channel.length > 0 &&
		data.channel === channel &&
		data.ref === ref &&
		typeof data.reason === "string"
	);
}

/** The longest rendering of a held call a phone message carries; a call that does not fit is released at the terminal. */
export const OWNER_DRAFT_RENDERING_MAX_CHARS = 2000;

/** Who sent an owner-channel turn: the channel, a digest of the verified sender (never the raw id), the batch it rode in. */
export interface OwnerChannelOrigin {
	readonly channel: string;
	readonly senderDigest: string;
	/** The channel's batch id for this delivery, so the run it opens finds its turn again. */
	readonly ref: string;
	readonly routineRef?: string;
	/**
	 * Set (true) when the channel's policy read `ownerAuthority: "full"` at the offer: the run holds the owner's own
	 * authority for as long as its `live` answers true. Any policy change ends `live`, so this never outlives the setting.
	 */
	readonly full?: true;
}

/**
 * How the channels core hands an owner's words, or an approval it recorded, to the session that hosts the phone
 * conversation. Only the channels core holds one; an extension cannot mint an owner-channel turn.
 */
export interface OwnerChannelStop {
	readonly reason: string;
	readonly ordinaryWork: Exclude<OrdinaryWorkAbortIntent, "transfer">;
}

export interface OwnerChannelDelivery {
	/**
	 * Follow-up delivery: no slash processing, stamped as an owner-channel turn, recorded under the `channel` input
	 * source. `live` is the channels core's answer, asked at every guarded call of the run this message opens, to whether
	 * the channel still holds the owner's authority (sender still listed, shipped provider, emergency stop not engaged);
	 * a run whose `live` is gone or answers false has no authority, so the session never decides that from its own state.
	 */
	deliver(
		text: string,
		origin: OwnerChannelOrigin,
		live: () => boolean,
		onAccepted: (accepted: boolean) => void,
	): void;
	/**
	 * The turn that carries a recorded approval: the same owner-channel stamp, a non-owner input source. The run answers
	 * `requestEntryId`, the approved draft's request (`OwnerDraftView.requestEntryId`), once its message persists.
	 */
	deliverApproval(
		text: string,
		origin: OwnerChannelOrigin,
		live: () => boolean,
		onAccepted: (accepted: boolean) => void,
		requestEntryId: string | undefined,
		onCommitted?: (committed: boolean) => void,
	): void;
	/**
	 * Reports the metered (API) cost of the run that `ref` opened at each of its responses, and `onStarted` once that run
	 * is the session's run in progress (before its first response is requested); returns the unsubscribe.
	 */
	observeRunUsage(ref: string, onUsd: (usd: number) => void, onStarted: () => void): () => void;
	/**
	 * Whether the turn `ref` opened holds the session's foreground: its run is in progress, or its submission took the
	 * foreground as its own turn and is preparing it, before or after it is accepted (one queued behind another run has not).
	 */
	holdsForeground(ref: string): boolean;
	isAnsweringBatch?(channel: string, ref: string): boolean;
	/** Whether `origin` is registered for recoverable ordinary-work resume (even if reply authority ended). */
	isOwnerChannelRecoverable?(origin: TurnOriginRecord): boolean;
	/** Whether `channel:ref` has been explicitly revoked or its live callback now returns false. */
	isBatchRevoked?(channel: string, ref: string): boolean;
	/** Whether `channel:ref` has an active note on the current foreground run and remains live. */
	isBatchInActiveRun?(channel: string, ref: string): boolean;
	/** Whether durable ordinary work on this session can still resume the opening of `ref` after a restart. */
	hasRecoverableBatch?(channel: string, ref: string): boolean;
	/** Whether durable ordinary work on `ref` still needs stop/reporting review before its candidate answer is final. */
	hasPendingReplyReview?(channel: string, ref: string): boolean;
	/** Whether an armed/settling usage-reset continuation is pending for `entryId` with live authorization. */
	hasPendingUsageResetForEntry?(entryId: string): boolean;
	/**
	 * Resume a recoverable ordinary-work turn for `origin` under live owner-channel supervision
	 * (registering `origin` for remote-owner tool gates unless `authorityEnded` is true, and invoking
	 * `restoreOrdinaryWorkAfterResume`).
	 */
	resumeRecoverableBatch?(
		origin: OwnerChannelOrigin,
		live: () => boolean,
		options?: { readonly authorityEnded?: boolean },
	): boolean;
	/**
	 * Whether the subscription the session's model runs on has allowance: room while every usage window the account reports
	 * is below `maxUsedPercent`. Unknown with `subscription: false` (also when this member is absent or throws) is a metered
	 * model or one whose billing is unknown, which the dollar bounds hold (`ownerDollarsApply`, `readOwnerQuota`).
	 */
	quotaAllowance?(maxUsedPercent: number): OwnerQuotaAllowance;
	/**
	 * Holds the session's moves to metered (API) models to the owner pool's gate until the returned release: an owner turn
	 * accepted on a subscription charges the pool nothing until it moves or starts on one (`owner-metered-moves.ts`).
	 */
	holdMeteredMoves(gate: MeteredMoveGate): () => void;
	/** Aborts the run that `ref` opened. */
	abortRun(ref: string, stop: OwnerChannelStop, channel?: string): void;
	/** Waits for any queued durable revocation entries to settle on the session branch, returning whether all persisted. */
	flushRevocations?(refs?: readonly string[]): Promise<boolean>;
	/** Releases a non-running run entry kept for `ref` when channel custody hands off or settles. */
	releaseRun?(ref: string): void;
	/** True from an accepted approval delivery until its entry lands on the branch or it ends undelivered. */
	isApprovalDeliveryPending?(ref: string): boolean;
	/** Whether an owner-channel opening user message for `ref` has passed append admission and is committing to disk. */
	hasInFlightOpeningAppend?(ref: string): boolean;
	/** Whether `ref` was submitted in-process by this host (`submit`), distinct from crash/restart adoption. */
	isInProcessSubmittedBatch?(ref: string): boolean;
}

/**
 * What the subscription's own usage limits allow now (`SubscriptionAllowance`): decided in code from the account's reported
 * windows. An unknown reading's `subscription`: the model is a subscription login (so the status says why no reading
 * decides); false when the dollar bounds hold.
 */
export type OwnerQuotaAllowance = SubscriptionAllowance;

/** The model-free control words an owner message can be, recognized before any model turn. */
export type OwnerControl =
	| { readonly kind: "approve" | "deny"; readonly draftId: string }
	| { readonly kind: "status" | "stop" };

/**
 * A held outward action as the owner's phone sees it. The `rendering` is built from the complete tool call (secret-shaped
 * values replaced by an explicit marker, control characters made visible, nothing model-written); it is `undefined` when
 * the complete call does not fit `OWNER_DRAFT_RENDERING_MAX_CHARS`, and such a draft is released at the terminal only.
 */
export interface OwnerDraftView {
	/** `H(requestEntryId, callDigest)`; the digest covers the complete tool name and arguments. */
	readonly id: string;
	readonly classes: readonly EdgeClass[];
	readonly toolName: string;
	readonly rendering: string | undefined;
	/** What the held call was made for (a watch's check): the head line names the watch and the call that arms it. */
	readonly purpose?: NestedCallPurpose;
	/**
	 * The entry of the message (the owner channel's or a third party's) whose run held the call; an approval answers it
	 * as the owner's request only when it is recorded owner evidence.
	 */
	readonly requestEntryId?: string;
	readonly origin: TurnOriginRecord;
	readonly state: "pending" | "approved" | "released" | "denied" | "dismissed" | "expired";
	readonly preparedAt: string;
}

/** Who decided a draft: the verified owner origin and the digest of the event that carried the decision. */
export type OwnerDecisionBy = OwnerChannelOrigin & { readonly eventDigest: string };

/** What an approval is checked against besides the draft itself. */
export interface OwnerApprovalPolicy {
	/** Classes the owner keeps terminal-only (`channels.<name>.ownerTerminalOnlyClasses`). */
	readonly terminalOnlyClasses: readonly EdgeClass[];
}

/** Result codes returned by draft approval/denial decisions. */
export type OwnerDraftDecisionResult = OwnerDraftView["state"] | "absent" | "terminal-only";

/** The owner's decisions over the drafts of the hosting session. Each decision names exactly one draft. */
export interface OwnerDraftDecisions {
	drafts(): readonly OwnerDraftView[];
	/** Records the approval of one draft; the held call is admitted once, when it is re-issued with an identical digest. */
	approve(draftId: string, by: OwnerDecisionBy, policy: OwnerApprovalPolicy): OwnerDraftDecisionResult;
	deny(draftId: string, by: OwnerDecisionBy): OwnerDraftView["state"] | "absent";
}

/** A call waiting on the owner in the hosting session, as that session's status shows it. */
export interface OwnerWaitingCall {
	/** Unique in the session and the same for as long as the call waits. */
	readonly key: string;
	readonly source?: OwnerDecisionSource;
	/** One line of plain words. */
	readonly what: string;
	/** Epoch milliseconds the call started waiting; absent when no store records a time for it. */
	readonly since?: number;
}

/** What the hosting session is doing now, from its canonical work state (`session-work-state.ts`). */
export interface OwnerSessionWork {
	/** A run, a worker, a tool, a compaction or an armed continuation is in progress. */
	readonly busy: boolean;
	/** The canonical phase. At rest it says why: `done` (the goal is complete), `blocked`, `waiting_user` or `idle`. */
	readonly phase: string;
}

/** The calls waiting on the owner in the hosting session, the directory that session works in, and what it does now. */
export interface OwnerWaitingView {
	readonly sessionId: string;
	readonly cwd: string;
	readonly work: OwnerSessionWork;
	readonly calls: readonly OwnerWaitingCall[];
}

/**
 * The decisions plus the stream of newly held drafts and the calls waiting on the owner: what the channels core holds of
 * the session that hosts the owner's work.
 */
export interface OwnerChannelControl extends OwnerDraftDecisions {
	ordinaryWork?(channel: string, ownsBatch: (sessionId: string, ref: string) => boolean): OrdinaryWorkStatusSnapshot;
	flushDecision?(draftId: string, state: "approved" | "denied"): Promise<boolean>;
	commitDecision?(
		kind: "approve" | "deny",
		draftId: string,
		by: OwnerDecisionBy,
		policy?: OwnerApprovalPolicy,
		canCommit?: () => boolean,
	): Promise<{
		readonly result: OwnerDraftDecisionResult;
		readonly decided: boolean;
		readonly persisted: boolean;
		readonly aborted?: boolean;
	}>;
	releaseApprovalCommit?(ref: string): void;
	/**
	 * The final answer the request opened by owner batch `ref` of `channel` owes that chat after the answer at
	 * `afterEntryId` was sent; undefined when the hosting session cannot tell. Set `settlePending` after reply expiry to
	 * collect incurred spend without sending a reply.
	 */
	lateAnswer?(
		channel: string,
		ref: string,
		afterEntryId: string,
		settlePending?: boolean,
	): OrdinaryLateAnswer | undefined;
	/** Hears each draft the hosting session holds on a remote-owner run (to show it to the phone); returns the unsubscribe. */
	onDraftHeld(listener: (view: OwnerDraftView) => void): () => void;
	/**
	 * The calls waiting on the owner in the hosting session, but a draft held on a remote-owner run: its own chat is
	 * shown that one when it is held.
	 */
	waiting(): OwnerWaitingView;
}

/**
 * The part of the channels core's dependencies the session wiring fills; declared here so both sides build against it.
 * Every member is optional and an absent one fails closed: with no delivery handle, no control handle or no emergency
 * stop probe, the channels core never admits an owner message and every identity follows the third-party path.
 */
export interface SessionChannelsOwnerDeps {
	readonly ownerDelivery?: OwnerChannelDelivery;
	ownerControl?(): OwnerChannelControl | undefined;
	/** Whether the emergency stop file is engaged; no owner offer is made while it is, and without this probe none is made. */
	isEmergencyStopEngaged?(): boolean;
	/**
	 * Hears each change of that stop made in this process (`subscribeEmergencyStop`); returns the unsubscribe. Without it a
	 * change is seen at the channels core's next pass.
	 */
	subscribeEmergencyStop?(listener: () => void): () => void;
	/**
	 * The subscription allowance, at a line, of the session a third party's turn runs in (its own model); third-party
	 * messages wait while it is exhausted at the line workers wait at (`turnUsageHold`). Absent: only the provider's refusal holds them.
	 */
	turnAllowance?(maxUsedPercent: number): OwnerQuotaAllowance;
}
