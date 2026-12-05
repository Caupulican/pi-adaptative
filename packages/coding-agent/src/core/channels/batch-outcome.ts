/**
 * How a delivered channel batch's turn ended, read from the session branch that ran it: answered, still waiting for its
 * turn, or unanswered and why. It owns the reading of that branch (the turn-origin stamps that name the batch and the
 * assistant answer after them) and nothing else; it writes no journal and no transcript.
 */
import type { Api, AssistantMessage, Model } from "@caupulican/pi-ai";
import { assistantAnswerTextParts, isAssistantCommentary } from "../../kernel/assistant-answer.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { isMeteredSpend, type ModelBilling } from "../orchestration/risk-budget.ts";
import { isUnenrolledOwnerChannelApproval } from "../ordinary-work-late-answer.ts";
import { ORDINARY_WORK_CONTINUATION_TYPE, ordinaryWorkContinuationRef } from "../ordinary-work-policy.ts";
import { isOwnerSpokenInputId } from "../owner-input-ledger.ts";
import { entryTurnOrigin, isDecisiveOrigin, isHostContextEntry, isOutsideInputKind } from "../turn-origin.ts";
import { type ChannelBatchRecord, DAY_MS } from "./channel-journal.ts";
import { isOwnerChannelRevocationEntry, type OwnerChannelDelivery } from "./owner-channel-types.ts";

/** The branches a batch's turn can run on: this session's, and the owner's when an owner batch runs in another session. */
type BatchSession = Pick<SessionManager, "getBranch"> & Partial<Pick<SessionManager, "getSessionId">>;

export interface BatchBranchSource {
	getSessionManager(): BatchSession;
	isForegroundBusy?(): boolean;
	readonly ownerDelivery?: Pick<
		OwnerChannelDelivery,
		| "holdsForeground"
		| "isAnsweringBatch"
		| "isBatchInActiveRun"
		| "isBatchRevoked"
		| "hasRecoverableBatch"
		| "hasPendingReplyReview"
		| "hasPendingUsageResetForEntry"
		| "hasInFlightOpeningAppend"
	>;
	getOwnerSessionManager?(): BatchSession;
	/**
	 * The models and the billing kind of their credentials (the model registry) a turn's spend is counted by: the channel's
	 * dollar bounds count metered (API) spend only. Without it every assistant message's spend counts as metered.
	 */
	getModelRegistry?(): BatchSpendBilling;
}

/** The model registry members the metered reading uses. */
export interface BatchSpendBilling extends ModelBilling {
	find(provider: string, modelId: string): Model<Api> | undefined;
}

/** What later model calls of an owner request cost in metered (API) spend (`meteredUsd` each). */
export function meteredSpendUsd(
	spend: readonly {
		readonly provider: string;
		readonly model: string;
		readonly usd: number;
		readonly metered?: boolean;
	}[],
	billing: BatchSpendBilling | undefined,
): number {
	return spend.reduce((sum, call) => sum + meteredUsd(call.usd, call.provider, call.model, billing, call.metered), 0);
}

/** What an assistant message cost in metered (API) spend: none when its model runs on a subscription (`isMeteredSpend`). */
function meteredUsd(
	usd: number,
	provider: string,
	modelId: string,
	billing: BatchSpendBilling | undefined,
	metered?: boolean,
): number {
	if (usd === 0) return 0;
	if (metered !== undefined) return metered ? usd : 0;
	if (!billing) return usd;
	return isMeteredSpend(billing.find(provider, modelId), billing) ? usd : 0;
}

/** Why a delivered conversation got no reply: never delivered, a decisive turn of someone else came first, or no answer. */
export type UnansweredReason =
	| "not_delivered"
	| "owner_steered"
	| "owner_channel_joined"
	| "mixed"
	| "aborted"
	| "empty_answer"
	| "no_answer";

/** How a delivered batch's turn ended, read from the session branch. */
export type BatchOutcome =
	| { readonly kind: "waiting"; readonly usd: number }
	| {
			readonly kind: "answered";
			readonly text: string;
			readonly truncated?: true;
			readonly usd: number;
			/**
			 * The last session entry this outcome read, the answer or a model call after it whose spend `usd` holds: an owner
			 * request may owe its chat a later answer, and the spend of its later turns, after it.
			 */
			readonly entryId?: string;
	  }
	| { readonly kind: "unanswered"; readonly reason: UnansweredReason; readonly usd: number };

/**
 * Whether the loaded transcript manager in `source` corresponds to `batch`'s own session (`ownerSessionId` for owner
 * batches when present, else `sessionId`), preventing a foreign terminal session from reading the wrong branch.
 */
export function batchTranscriptMatches(
	source: Pick<BatchBranchSource, "getSessionManager" | "getOwnerSessionManager"> | undefined,
	batch: Pick<ChannelBatchRecord, "owner" | "ownerSessionId" | "sessionId">,
): boolean {
	if (!source) return false;
	const owner = batch.owner === true ? source.getOwnerSessionManager?.() : undefined;
	const session = owner ?? source.getSessionManager();
	const actualId = session.getSessionId?.();
	if (actualId === undefined) return true;
	const expectedId = batch.owner === true ? (batch.ownerSessionId ?? batch.sessionId) : batch.sessionId;
	return actualId === expectedId;
}

function isSameDrainSkippedEntry(entry: ReturnType<BatchSession["getBranch"]>[number]): boolean {
	return (
		isHostContextEntry(entry) ||
		(entry.type === "message" && entry.message.role === "user" && entryTurnOrigin(entry)?.k === "owner-channel") ||
		(entry.type === "custom_message" && entryTurnOrigin(entry)?.k === "extension-message")
	);
}

/**
 * Look ahead past adjacent `owner-channel` user rows and `extension-message` notes to the next `request_snapshot`'s
 * authoritative `requestOwnerChannel` scope, stopping before any other message boundary.
 */
function nextRequestOwnerChannel(
	branch: ReturnType<BatchSession["getBranch"]>,
	fromIndex: number,
): { readonly channel: string; readonly ref: string } | "none" | undefined {
	for (let j = fromIndex + 1; j < branch.length; j++) {
		const entry = branch[j];
		if (!entry || isSameDrainSkippedEntry(entry)) continue;
		if (entry.type === "request_snapshot") return entry.requestOwnerChannel;
		if (entry.type === "message" || entry.type === "custom_message") return "none";
	}
	return undefined;
}

function isAuthorityRefusedAssistant(message: AssistantMessage): boolean {
	return (
		message.stopReason === "aborted" &&
		message.diagnostics?.some((entry) => entry.type === "authority_refused") === true
	);
}

/**
 * True iff `fromIndex` is followed only by at most one `request_snapshot` and an aborted assistant reply with no
 * physical dispatch (`!sawSnapshot` or `authority_refused` diagnostic).
 */
function hasNoDispatchAbortAfter(
	branch: ReturnType<BatchSession["getBranch"]>,
	fromIndex: number,
): "pre_snapshot" | "authority_refused" | "none" {
	let sawSnapshot = false;
	for (let j = fromIndex + 1; j < branch.length; j++) {
		const entry = branch[j];
		if (!entry || isHostContextEntry(entry) || isSameDrainSkippedEntry(entry)) continue;
		if (entry.type === "request_snapshot") {
			if (sawSnapshot) return "none";
			sawSnapshot = true;
			continue;
		}
		if (entry.type === "custom_message") return "none";
		if (entry.type === "message") {
			if (entry.message.role !== "assistant" || entry.message.stopReason !== "aborted") return "none";
			if (!sawSnapshot) return "pre_snapshot";
			return isAuthorityRefusedAssistant(entry.message) ? "authority_refused" : "none";
		}
	}
	return "none";
}

/** The metered foreground answers to the stamped input, through any host-reserved revisions of that same opening. */
export function readBatchOutcome(
	source: BatchBranchSource,
	name: string,
	batch: ChannelBatchRecord,
	now: number,
): BatchOutcome {
	const owner = batch.owner === true ? source.getOwnerSessionManager?.() : undefined;
	const session = owner ?? source.getSessionManager();
	if (!batchTranscriptMatches(source, batch)) return { kind: "waiting", usd: 0 };
	const branch = session.getBranch();
	const index = branch.findLastIndex((entry) => {
		const origin = entryTurnOrigin(entry);
		return (
			origin?.k === (batch.owner ? "owner-channel" : "inbound-channel") &&
			origin.channel === name &&
			origin.ref === batch.id
		);
	});
	const expired = now - batch.acceptedAt >= DAY_MS;
	const opening = branch[index];
	if (!opening) {
		if (batch.owner === true && source.ownerDelivery?.hasInFlightOpeningAppend?.(batch.id) === true) {
			return { kind: "waiting", usd: 0 };
		}
		return expired ? { kind: "unanswered", reason: "not_delivered", usd: 0 } : { kind: "waiting", usd: 0 };
	}
	const branchRevoked = branch.slice(index + 1).some((entry) => isOwnerChannelRevocationEntry(entry, name, batch.id));
	const batchRevoked = branchRevoked || source.ownerDelivery?.isBatchRevoked?.(name, batch.id) === true;
	const billing = source.getModelRegistry?.();
	let usd = 0;
	let sawCommentary = false;
	let sawEmptyStop = false;
	let sawAborted = false;
	let sawInterruptedRetry = false;
	let candidate: { text: string; truncated?: true; entryId?: string } | undefined;
	let spentThrough: string | undefined;
	let awaitingReservation = false;
	let pendingContinuation = false;
	let failedEntryId: string | undefined;
	let retryRequestId: string | undefined;
	let continuationOpeningId: string | undefined;
	let generation = 0;
	let revision = 0;
	let inApprovalTurn = false;
	let sawApprovalTerminal = false;
	let approvalRequestId: string | undefined;
	let sawActivityBeforeBoundary = false;
	const openingIsApproval =
		batch.owner === true &&
		opening.type === "message" &&
		opening.message.role === "user" &&
		opening.ownerInputId !== undefined &&
		!isOwnerSpokenInputId(opening.ownerInputId);
	let requestMetered: { readonly provider: string; readonly modelId: string; readonly metered: boolean } | undefined;
	const retrySteerState = (fromIdx: number, targetFailedId: string): "linked" | "pending" | "unlinked" => {
		for (let j = fromIdx + 1; j < branch.length; j++) {
			const next = branch[j];
			if (!next || isHostContextEntry(next)) continue;
			if (next.type === "request_snapshot") {
				return next.retryOfAssistantEntryId === targetFailedId ? "linked" : "unlinked";
			}
			if (next.type === "message") return "unlinked";
			if (next.type === "custom_message") {
				if (entryTurnOrigin(next)?.k === "extension-message") continue;
				return "unlinked";
			}
		}
		return "pending";
	};
	const matchesContinuationOpening = (openingEntryId: string): boolean => {
		if (continuationOpeningId !== undefined) return openingEntryId === continuationOpeningId;
		if (openingEntryId === opening.id) return true;
		if (
			opening.type !== "message" ||
			opening.message.role !== "user" ||
			(opening.ownerInputId !== undefined && !isOwnerSpokenInputId(opening.ownerInputId))
		)
			return false;
		const contIdx = branch.findIndex((item) => item.id === openingEntryId);
		if (contIdx === -1 || contIdx >= index) return false;
		const contOpening = branch[contIdx];
		return (
			contOpening?.type === "message" &&
			contOpening.message.role === "user" &&
			entryTurnOrigin(contOpening)?.thirdParty !== true &&
			(contOpening.ownerInputId === undefined || isOwnerSpokenInputId(contOpening.ownerInputId))
		);
	};
	const finish = (reason: UnansweredReason): BatchOutcome =>
		candidate
			? { kind: "answered", ...candidate, ...(spentThrough ? { entryId: spentThrough } : {}), usd }
			: { kind: "unanswered", reason, usd };
	for (let i = index + 1; i < branch.length; i++) {
		const entry = branch[i];
		if (!entry || isHostContextEntry(entry)) continue;
		if (batch.owner && entry.type === "custom_message" && entry.customType === ORDINARY_WORK_CONTINUATION_TYPE) {
			const details = ordinaryWorkContinuationRef(entry.details);
			if (
				!details ||
				details.sessionId !== session.getSessionId?.() ||
				!matchesContinuationOpening(details.openingEntryId) ||
				details.generation <= generation ||
				details.revision <= revision
			)
				return finish(sawAborted ? "aborted" : "mixed");
			inApprovalTurn = false;
			sawApprovalTerminal = false;
			approvalRequestId = undefined;
			requestMetered = undefined;
			continuationOpeningId = details.openingEntryId;
			generation = details.generation;
			revision = details.revision;
			awaitingReservation = false;
			pendingContinuation = true;
			sawEmptyStop = false;
			sawAborted = false;
			sawInterruptedRetry = false;
			failedEntryId = undefined;
			retryRequestId = undefined;
			continue;
		}
		const origin = entryTurnOrigin(entry);
		if (entry.type === "request_snapshot" || (entry.type === "message" && entry.message.role === "assistant")) {
			sawActivityBeforeBoundary = true;
		}
		if (
			openingIsApproval &&
			!candidate &&
			!awaitingReservation &&
			!sawAborted &&
			!sawEmptyStop &&
			(!sawInterruptedRetry || failedEntryId !== undefined) &&
			!retryRequestId &&
			generation === 0 &&
			entry.type === "custom_message" &&
			origin?.k === "extension-message"
		) {
			if (!failedEntryId) continue;
			const steerState = retrySteerState(i, failedEntryId);
			if (steerState === "linked") continue;
			if (steerState === "pending" && !expired && source.ownerDelivery?.holdsForeground(batch.id) === true) {
				return { kind: "waiting", usd };
			}
		}
		if (inApprovalTurn) {
			if (!origin || !isDecisiveOrigin(origin)) {
				if (entry.type === "request_snapshot") {
					approvalRequestId = entry.requestId;
				} else if (
					entry.type === "provider_request_terminal" &&
					entry.outcome === "interrupted" &&
					approvalRequestId !== undefined &&
					entry.requestId === approvalRequestId
				) {
					sawApprovalTerminal = true;
				} else if (
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.stopReason !== "toolUse"
				) {
					sawApprovalTerminal = true;
				}
				continue;
			}
			if (batch.owner === true && !openingIsApproval && isUnenrolledOwnerChannelApproval(entry, origin)) {
				sawApprovalTerminal = false;
				approvalRequestId = undefined;
				requestMetered = undefined;
				continue;
			}
		}
		if (
			((candidate || generation > 0) && (origin || (entry.type === "message" && entry.message.role === "user"))) ||
			(origin &&
				(isDecisiveOrigin(origin) ||
					((batch.owner || sawCommentary) && (isOutsideInputKind(origin.k) || origin.k === "extension-message"))))
		) {
			const isInterveningSameDrainEntry =
				(entry.type === "message" && entry.message.role === "user" && origin?.k === "owner-channel") ||
				(entry.type === "custom_message" && origin?.k === "extension-message");
			if (batch.owner === true && !candidate && generation === 0 && isInterveningSameDrainEntry) {
				const nextScope = nextRequestOwnerChannel(branch, i);
				if (
					nextScope !== undefined &&
					nextScope !== "none" &&
					nextScope.channel === name &&
					nextScope.ref === batch.id
				) {
					continue;
				}
				const noDispatch = !sawActivityBeforeBoundary ? hasNoDispatchAbortAfter(branch, i) : "none";
				if (
					(noDispatch === "authority_refused" && batchRevoked) ||
					(noDispatch === "pre_snapshot" &&
						(branchRevoked || source.ownerDelivery?.isBatchRevoked?.(name, batch.id) !== false))
				) {
					sawAborted = true;
					break;
				}
				if (
					nextScope === undefined &&
					!expired &&
					(source.ownerDelivery?.isAnsweringBatch?.(name, batch.id) === true ||
						source.ownerDelivery?.isBatchInActiveRun?.(name, batch.id) === true)
				) {
					return { kind: "waiting", usd };
				}
			}
			if (batch.owner === true && !openingIsApproval && isUnenrolledOwnerChannelApproval(entry, origin)) {
				inApprovalTurn = true;
				sawApprovalTerminal = false;
				approvalRequestId = undefined;
				requestMetered = undefined;
				continue;
			}
			return finish(
				origin?.k === "owner-typed"
					? "owner_steered"
					: batch.owner === true && origin?.k === "owner-channel" && origin.channel === name
						? "owner_channel_joined"
						: sawAborted
							? "aborted"
							: "mixed",
			);
		}
		if (
			entry.type === "custom_message" &&
			(failedEntryId ||
				retryRequestId ||
				sawInterruptedRetry ||
				sawAborted ||
				(openingIsApproval && (sawCommentary || sawEmptyStop)))
		) {
			return finish(sawAborted ? "aborted" : "no_answer");
		}
		if (entry.type === "request_snapshot") {
			const scope = entry.requestOwnerChannel;
			if (batch.owner === true && scope !== undefined) {
				const matchesBatch = scope !== "none" && scope.channel === name && scope.ref === batch.id;
				const mismatched =
					scope !== "none" ? !matchesBatch : generation === 0 || continuationOpeningId === opening.id;
				if (mismatched) {
					return finish(
						scope === "none"
							? entry.requestGoverningOrigin === "owner-typed"
								? "owner_steered"
								: sawAborted
									? "aborted"
									: "mixed"
							: scope.channel === name
								? "owner_channel_joined"
								: sawAborted
									? "aborted"
									: "mixed",
					);
				}
			}
			requestMetered =
				typeof entry.metered === "boolean"
					? { provider: entry.provider, modelId: entry.modelId, metered: entry.metered }
					: undefined;
			if (failedEntryId || retryRequestId) {
				if (!failedEntryId || entry.retryOfAssistantEntryId !== failedEntryId) return finish("no_answer");
				retryRequestId = entry.requestId;
				failedEntryId = undefined;
				sawInterruptedRetry = false;
			}
			continue;
		}
		if (
			entry.type === "provider_request_terminal" &&
			(entry.requestId === retryRequestId || (openingIsApproval && entry.outcome === "interrupted"))
		) {
			if (batch.owner === true && entry.outcome === "interrupted") {
				sawInterruptedRetry = true;
				retryRequestId = undefined;
				continue;
			}
			return finish("no_answer");
		}
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		if (awaitingReservation || failedEntryId) return finish("no_answer");
		if (sawAborted) return finish("aborted");
		if (sawInterruptedRetry) return finish("no_answer");
		retryRequestId = undefined;
		const message = entry.message;
		const snapshotMetered =
			requestMetered && requestMetered.provider === message.provider && requestMetered.modelId === message.model
				? requestMetered.metered
				: undefined;
		requestMetered = undefined;
		usd += meteredUsd(message.usage?.cost?.total ?? 0, message.provider, message.model, billing, snapshotMetered);
		if (entry.id) spentThrough = entry.id;
		if (message.stopReason === "aborted") {
			if (!batch.owner) return finish("aborted");
			sawAborted = true;
			continue;
		}
		if ((generation > 0 || openingIsApproval) && message.stopReason === "error") {
			if (!entry.id) return finish("no_answer");
			failedEntryId = entry.id;
			continue;
		}
		if (message.stopReason !== "stop" && message.stopReason !== "length") continue;
		const text = assistantAnswerTextParts(message).filter(Boolean).join("\n").trim();
		if (text) {
			pendingContinuation = false;
			candidate = {
				text,
				...(message.stopReason === "length" ? { truncated: true as const } : {}),
				...(entry.id ? { entryId: entry.id } : {}),
			};
			if (!batch.owner) return finish("no_answer");
			awaitingReservation = true;
			continue;
		}
		if (
			Array.isArray(message.content) &&
			message.content.some((part) => part.type === "text" && isAssistantCommentary(part))
		) {
			sawCommentary = true;
			continue;
		}
		if (!batch.owner) return finish("empty_answer");
		sawEmptyStop = true;
		awaitingReservation = true;
	}
	const recovering =
		!batchRevoked && batch.owner === true && source.ownerDelivery?.hasRecoverableBatch?.(name, batch.id) === true;
	const pendingReview =
		batch.owner === true &&
		(source.ownerDelivery?.hasPendingReplyReview?.(name, batch.id) ??
			((pendingContinuation || batch.recovering === true) && recovering));
	const held = batch.owner
		? source.ownerDelivery?.holdsForeground(batch.id) === true || recovering
		: source.isForegroundBusy?.() === true;
	if (candidate) {
		if (!expired && (source.ownerDelivery?.isAnsweringBatch?.(name, batch.id) || pendingReview))
			return { kind: "waiting", usd };
		return finish("no_answer");
	}
	const awaitingUsageReset =
		failedEntryId !== undefined && source.ownerDelivery?.hasPendingUsageResetForEntry?.(failedEntryId) === true;
	if (sawAborted) return recovering && !expired ? { kind: "waiting", usd } : finish("aborted");
	if (batchRevoked && sawApprovalTerminal && !candidate && !held) return finish("aborted");
	if (sawInterruptedRetry) {
		return !expired && (recovering || awaitingUsageReset || (failedEntryId !== undefined && held))
			? { kind: "waiting", usd }
			: finish("no_answer");
	}
	if (sawCommentary) {
		if (!held || expired) return finish("empty_answer");
	}
	if (sawEmptyStop) {
		if (expired || !(source.ownerDelivery?.isAnsweringBatch?.(name, batch.id) || recovering))
			return finish("empty_answer");
	}
	if (batch.recovering === true && !held) return finish("no_answer");
	return expired ? { kind: "unanswered", reason: "no_answer", usd } : { kind: "waiting", usd };
}
