/**
 * Outbox claim, release, unknown-outcome, and draft-record helpers shared by `SessionChannels` reply and draft sends.
 * Extracted so `session-channels.ts` stays below its line ratchet while enforcing `kernel/outbox.ts` semantics.
 */

import type { SessionManager } from "../../kernel/session/session-manager.ts";
import type { ChannelProvider } from "../gateways/channel-provider.ts";
import { boundedRedactedDiagnosticText, hasMaskableSecretText } from "../security/secret-text.ts";
import { branchHoldsTurnRef } from "../turn-origin.ts";
import { channelServedBy } from "./away-channels.ts";
import {
	type BatchBranchSource,
	type BatchOutcome,
	batchTranscriptMatches,
	type DeferredUsageResetDelivery,
	readBatchOutcome,
	resolveDeferredUsageWait,
} from "./batch-outcome.ts";
import { isShippedChannelProvider } from "./built-in-providers.ts";
import {
	type ChannelBatchRecord,
	type ChannelDraftRecord,
	type ChannelJournal,
	type ChannelJournalState,
	type ChannelPendingMessage,
	type ChannelPendingOwnerControl,
	channelDayUsage,
	clearOffer,
	DAY_MS,
	digest,
	isDraftOpen,
	PENDING_EXPIRY_MS,
	recordGap,
	SEEN_RETENTION_MS,
} from "./channel-journal.ts";
import { type ExpectedChannelHolder, formatChannelReply, MAX_REPLY_CHARS, matchesHolder } from "./channel-message.ts";
import type { ChannelPolicyResolution, ResolvedChannelPolicy } from "./channel-policy.ts";
import type { ChannelDraftView, ChannelHeldSenderView, ChannelJournalSummary } from "./channel-views.ts";
import { completeDeferredOwnerControl, recordControlDecisionReply } from "./control-fence-store.ts";

export { completeDeferredOwnerControl, recordControlDecisionReply };

import { ownerDollarsApply, ownerPoolFits, ownerRoom } from "./owner-channel.ts";
import {
	isOwnerChannelRevocationEntry,
	type OwnerChannelDelivery,
	type OwnerChannelOrigin,
	type OwnerChannelStop,
	type OwnerQuotaAllowance,
} from "./owner-channel-types.ts";
import { ownerHeldPush } from "./owner-notice-text.ts";

/** Maximum bounded window to observe an in-flight control reply after takeover before stopping polling. */
const MAX_REPLY_SENDING_OBSERVE_MS = 12 * 60_000;

/** Computes the earliest future wake deadline for one held channel journal, or undefined when idle. */
export function channelJournalWakeAt(
	name: string,
	state: ChannelJournalState,
	now: number,
	capped: boolean,
	policy: ResolvedChannelPolicy | undefined,
	quota: OwnerQuotaAllowance | undefined,
	turnUsageRetryAt: number | undefined,
	ownsBatch?: (batch: ChannelBatchRecord) => boolean,
): number | undefined {
	let earliest: number | undefined;
	const consider = (at: number | undefined) => {
		if (at !== undefined && at > now && (earliest === undefined || at < earliest)) earliest = at;
	};
	for (const entry of state.pending) consider(pendingEntryExpiryAt(entry));
	for (const command of state.ownerTaskCommands ?? []) {
		if (command.state === "finished") continue;
		consider(command.admittedAt + DAY_MS);
		if (
			((command.state === "pending" && (command.claimedBy !== undefined || command.stopCaptured === true)) ||
				command.resignal === true) &&
			now - command.admittedAt < DAY_MS
		)
			consider(now + 15_000);
	}
	for (const notice of state.ownerNotices ?? []) {
		if (notice.retryAt !== undefined) consider(notice.retryAt);
		if (notice.inFlight !== undefined) consider(now + 15_000);
		else if (notice.retracted === true || notice.at + DAY_MS <= now) consider(now + 1);
		else consider(notice.at + DAY_MS);
	}
	for (const batch of state.batches) {
		if (batch.state === "accepted") {
			consider(batch.acceptedAt + DAY_MS);
			if (ownsBatch && !ownsBatch(batch) && now - batch.acceptedAt < DAY_MS) consider(now + 15_000);
		} else if (
			(batch.state === "replied" || batch.state === "drafted") &&
			batch.owner === true &&
			(batch.lateAnswerAfter !== undefined || batch.lateSpendAfter !== undefined) &&
			ownsBatch &&
			!ownsBatch(batch) &&
			now - batch.acceptedAt < SEEN_RETENTION_MS + DAY_MS
		)
			consider(now + 15_000);
	}
	for (const entry of state.pendingControls ?? []) {
		if (now - entry.admittedAt >= DAY_MS) continue;
		if (entry.replyState === "pending") consider(entry.replyRetryAt);
		else if (
			entry.replyState === "sending" &&
			entry.replySendingAt !== undefined &&
			now < entry.replySendingAt + MAX_REPLY_SENDING_OBSERVE_MS
		)
			consider(Math.min(entry.replySendingAt + MAX_REPLY_SENDING_OBSERVE_MS, now + 15_000));
	}
	if (!capped) return earliest;
	consider(turnUsageRetryAt);
	for (const batch of state.batches) if (batch.owner !== true) consider(batch.acceptedAt + DAY_MS);
	if (policy && quota) consider(ownerRoom(name, state, policy, now, !ownerDollarsApply(quota)).oldestUntil);
	if (quota?.kind === "exhausted") consider(quota.retryAt);
	return earliest;
}

/** Builds a new draft record, keying late answers by `(batch.id, textDigest)` to avoid primary-draft ID collisions. */
export function buildChannelDraftRecord(options: {
	readonly name: string;
	readonly batch: ChannelBatchRecord;
	readonly text: string;
	readonly reason: string;
	readonly createdAt: number;
	readonly state: "pending" | "sending";
	readonly away: boolean;
	readonly deliveredParts: readonly string[];
	readonly lateAnswer: boolean;
}): ChannelDraftRecord {
	const clipped =
		options.text.length > MAX_REPLY_CHARS
			? `${options.text.slice(0, MAX_REPLY_CHARS)} [cut by the harness]`
			: options.text;
	const idSeed = options.lateAnswer
		? `draft:${options.name}:${options.batch.id}:late:${digest(options.text)}`
		: `draft:${options.name}:${options.batch.id}`;
	return {
		id: digest(idSeed).slice(0, 10),
		batchId: options.batch.id,
		conversationKey: options.batch.conversationKey,
		address: options.batch.address,
		text: clipped,
		reason: options.reason,
		createdAt: options.createdAt,
		state: options.state,
		...(options.away ? { away: true as const } : {}),
		...(options.deliveredParts.length > 0 ? { deliveredParts: [...options.deliveredParts] } : {}),
	};
}

/** Checks `branchHoldsTurnRef` only when the supplied session reader exposes the branch-ancestry getters. */
export function sessionHoldsTurnRef(session: unknown, ref: string): boolean {
	if (
		typeof session !== "object" ||
		session === null ||
		!("getLeafEntry" in session) ||
		!("getEntryCount" in session) ||
		!("getEntry" in session)
	)
		return false;
	return branchHoldsTurnRef(session as Pick<SessionManager, "getLeafEntry" | "getEntryCount" | "getEntry">, ref);
}

/** Formats a safe failure reason for kept drafts without leaking non-shipped wrapper errors. */
export function formatDraftFailureReason(provider: ChannelProvider, error: unknown): string {
	const said = isShippedChannelProvider(provider)
		? boundedRedactedDiagnosticText(error instanceof Error ? error.message : String(error))
		: undefined;
	return said ? `sending failed: ${said}` : "sending failed";
}

export {
	applyDraftClaim,
	finishUnrecordedDraftSend,
	markDraftSendUnknown,
	markDraftSent,
	recordDraftDeliveredParts,
	releaseDraftSendClaim,
	resolveDraftSendPlan,
	sameDraftClaim,
} from "./channel-draft-send.ts";

/**
 * Settles offered batches whose turn already landed on the session branch (recovering crashed post-accept updates)
 * and clears offer marks whose hold has expired without touching another live session's active offer.
 */
export function reconcileLandedOfferedBatches(options: {
	readonly state: ChannelJournalState;
	readonly name?: string;
	readonly sessionId: string;
	readonly now: number;
	readonly offerHolds: (entry: ChannelPendingMessage, now: number) => boolean;
	readonly source?: BatchBranchSource;
	readonly mainSession?: unknown;
	readonly ownerSession?: unknown;
	readonly away: boolean;
	readonly awayUnmetered?: boolean;
	readonly resolveOwnerMeta?: (latest: ChannelPendingMessage) => {
		readonly senderDigest?: string;
		readonly quota?: true;
	};
	readonly readOwnerOutcome?: (batch: ChannelBatchRecord) => BatchOutcome;
}): void {
	const {
		state,
		name,
		sessionId,
		now,
		offerHolds,
		source,
		mainSession: explicitMainSession,
		ownerSession: explicitOwnerSession,
		away,
		awayUnmetered,
		resolveOwnerMeta,
		readOwnerOutcome,
	} = options;
	const mainSession = explicitMainSession ?? source?.getSessionManager();
	const ownerSession = explicitOwnerSession ?? source?.getOwnerSessionManager?.() ?? mainSession;
	const grouped = new Map<string, ChannelPendingMessage[]>();
	for (const entry of state.pending) {
		if (!entry.offeredBatch) continue;
		const list = grouped.get(entry.offeredBatch);
		if (list) list.push(entry);
		else grouped.set(entry.offeredBatch, [entry]);
	}
	for (const [batchId, entries] of grouped) {
		const first = entries[0];
		const isOwner = first?.owner === true;
		const ownerTarget = isOwner
			? (first.offeredOwnerSessionId ??
				(first.offeredAway === true ? state.ownerSession?.sessionId : first.offeredTo))
			: undefined;
		const matchesTranscript =
			!isOwner ||
			source === undefined ||
			(ownerTarget !== undefined
				? batchTranscriptMatches(source, {
						owner: true,
						ownerSessionId: ownerTarget,
						sessionId: first.offeredTo ?? sessionId,
					})
				: !(first.offeredAway === true && !away));
		const targetSession = isOwner ? ownerSession : mainSession;
		const offeredToSelf = first?.offeredTo === sessionId;
		const ownsLiveOffer =
			offeredToSelf &&
			(first?.offeredPid === undefined || first?.offeredPid === process.pid || offerHolds(first, now));
		const competingOffer = entries.some((entry) => entry.offeredTo !== sessionId && offerHolds(entry, now));
		if (
			matchesTranscript &&
			sessionHoldsTurnRef(targetSession, batchId) &&
			(offeredToSelf || (isOwner && !competingOffer))
		) {
			const latest = entries[entries.length - 1]!;
			const acceptedAt = latest.offeredAt ?? now;
			const ownerSessionId =
				isOwner && typeof (targetSession as { getSessionId?: () => string })?.getSessionId === "function"
					? (targetSession as { getSessionId: () => string }).getSessionId()
					: undefined;
			const ownerMeta = isOwner ? resolveOwnerMeta?.(latest) : undefined;
			const batch: ChannelBatchRecord = {
				...buildAcceptedBatch({
					batchId,
					sessionId,
					latest,
					eventDigests: entries.map((entry) => entry.eventDigest),
					allowlisted: isOwner ? true : entries.every((entry) => entry.verified),
					now: acceptedAt,
					away,
					holderGen: state.holder?.gen,
					...(isOwner ? { ownerRun: { ...(ownerSessionId ? { ownerSessionId } : {}) } } : {}),
				}),
				...(ownerMeta?.senderDigest !== undefined ? { senderDigest: ownerMeta.senderDigest } : {}),
			};
			const outcome =
				isOwner || !ownsLiveOffer
					? (readOwnerOutcome?.(batch) ??
						(source && name ? readBatchOutcome(source, name, batch, now) : undefined))
					: undefined;
			const ownerQuotaExempt =
				isOwner &&
				ownerMeta?.quota === true &&
				(ownsLiveOffer ? !(outcome && outcome.usd > 0) : outcome !== undefined && outcome.usd === 0);
			if (ownerQuotaExempt || (!isOwner && (latest.offeredUnmetered || awayUnmetered))) batch.quota = true;
			const heldLive = heldInForeground(source, name, batch);
			if (!ownsLiveOffer && outcome?.kind === "waiting" && !heldLive) {
				const { quota: _q, holderGen: _hg, ...restBatch } = batch;
				const interruptedBatch: ChannelBatchRecord = {
					...restBatch,
					state: "unanswered",
					sessionId: entries[0]?.offeredTo ?? sessionId,
					...(latest.offeredPid !== undefined ? { pid: latest.offeredPid } : {}),
					...(outcome.usd > 0 ? { usd: outcome.usd } : {}),
				};
				recordAcceptedChannelBatch(state, interruptedBatch);
				const gapId = digest(`${name ?? "channel"}:unanswered${away ? "-away" : ""}:${batchId}`).slice(0, 16);
				const gap = {
					id: gapId,
					reason: "unanswered" as const,
					count: 1,
					at: now,
					...(away ? { away: true as const } : {}),
				};
				if (away) recordGap(state, gap);
				else state.gaps.push(gap);
				continue;
			}
			if (!ownsLiveOffer && outcome?.kind === "waiting" && heldLive) batch.recovering = true;
			recordAcceptedChannelBatch(state, batch);
			continue;
		}
		if (!entries.some((entry) => offerHolds(entry, now))) {
			if (matchesTranscript || now - (first?.offeredAt ?? 0) >= DAY_MS)
				for (const entry of entries) clearOffer(entry);
		}
	}
}

function heldInForeground(
	source: BatchBranchSource | undefined,
	name: string | undefined,
	batch: Pick<ChannelBatchRecord, "id" | "owner">,
): boolean {
	return batch.owner === true
		? source?.ownerDelivery?.holdsForeground(batch.id) === true ||
				(name !== undefined && source?.ownerDelivery?.hasRecoverableBatch?.(name, batch.id) === true)
		: source?.isForegroundBusy?.() === true;
}

/**
 * Reconciles `accepted` (and dead-child `replied` late-answer) journal batches after holder change or process
 * restart: adopts custody of dead-holder owner (or same-session) batches that already have a saved answer or
 * recoverable ordinary work, defers non-matching terminal transcripts until expiry, preserves unsettled metered
 * spend, and marks interrupted dead-process turns `unanswered`.
 */
export function reconcileDeadAndLandedAcceptedBatches(options: {
	readonly name: string;
	readonly state: ChannelJournalState;
	readonly sessionId: string;
	readonly now: number;
	readonly batchMayAnswer: (batch: ChannelBatchRecord, pid: number | undefined, now: number) => boolean;
	readonly previousHolder?: ChannelJournalState["holder"];
	readonly holderGen?: string;
	readonly ownsBatch?: (batch: ChannelBatchRecord) => boolean;
	readonly source?: BatchBranchSource;
	readonly readOutcome?: (batch: ChannelBatchRecord) => BatchOutcome;
}): void {
	const { name, state, sessionId, now, batchMayAnswer, previousHolder, source, readOutcome } = options;
	const adoptedGen = options.holderGen ?? state.holder?.gen;
	const adoptBatch = (b: ChannelBatchRecord, recovering?: true): ChannelBatchRecord => {
		const { holderGen: _oldGen, recovering: _oldRec, released: _oldRel, ...rest } = b;
		return {
			...rest,
			sessionId,
			pid: process.pid,
			...(adoptedGen ? { holderGen: adoptedGen } : {}),
			...(recovering ? { recovering: true } : {}),
		};
	};
	let orphaned = 0;
	let orphanedAway = 0;
	for (let i = 0; i < state.batches.length; i += 1) {
		const batch = state.batches[i]!;
		const deadPid = batch.pid ?? (batch.sessionId === previousHolder?.sessionId ? previousHolder.pid : undefined);
		const ownedByAdopter =
			batch.sessionId === sessionId &&
			(batch.pid === undefined || batch.pid === process.pid) &&
			(batch.holderGen === undefined ||
				(adoptedGen !== undefined && batch.holderGen === adoptedGen) ||
				options.ownsBatch?.(batch) === true);
		if (
			(batch.state === "replied" || batch.state === "drafted") &&
			(batch.lateAnswerAfter !== undefined || batch.lateSpendAfter !== undefined) &&
			batch.owner === true &&
			!ownedByAdopter &&
			!batchMayAnswer(batch, deadPid, now) &&
			batchTranscriptMatches(source, batch)
		) {
			state.batches[i] = adoptBatch(batch);
			continue;
		}
		if (batch.state !== "accepted") continue;
		const sameSession = batch.sessionId === sessionId;
		if (ownedByAdopter) {
			if (batch.recovering !== true) continue;
		} else {
			const matchesHolderTuple = (holder: ChannelJournalState["holder"] | undefined): boolean =>
				holder !== undefined &&
				holder.sessionId === batch.sessionId &&
				(holder.gen === undefined || batch.holderGen === undefined || holder.gen === batch.holderGen);
			const explicitlyReleasedRecovering =
				batch.released === true &&
				batch.recovering === true &&
				batch.owner === true &&
				!matchesHolderTuple(previousHolder) &&
				!matchesHolderTuple(state.holder) &&
				batchTranscriptMatches(source, batch);
			const effectivePid = sameSession ? batch.pid : deadPid;
			const alive =
				effectivePid === undefined ? now - batch.acceptedAt < DAY_MS : batchMayAnswer(batch, effectivePid, now);
			if (!explicitlyReleasedRecovering && alive) continue;
		}
		if (batch.owner === true && source !== undefined && !batchTranscriptMatches(source, batch)) {
			if (now - batch.acceptedAt < DAY_MS) continue;
			const expired: ChannelBatchRecord = { ...batch, state: "unanswered" };
			delete expired.recovering;
			delete expired.released;
			state.batches[i] = expired;
		} else if (batch.owner === true || sameSession) {
			const outcome = readOutcome?.(batch) ?? (source ? readBatchOutcome(source, name, batch, now) : undefined);
			if (outcome?.kind === "answered") {
				const adopted = adoptBatch(batch);
				if (outcome.usd > 0) delete adopted.quota;
				state.batches[i] = adopted;
				continue;
			}
			if (outcome?.kind === "waiting" && heldInForeground(source, name, batch)) {
				state.batches[i] = adoptBatch(batch, true);
				continue;
			}
			const ownerSession = source?.getOwnerSessionManager?.() ?? source?.getSessionManager();
			const unOpenedApproval =
				batch.owner === true &&
				batch.approval !== undefined &&
				outcome?.kind === "waiting" &&
				outcome.usd === 0 &&
				(!ownerSession || !sessionHoldsTurnRef(ownerSession, batch.id));
			if (unOpenedApproval) {
				const hasPendingReplay = (state.pendingControls ?? []).some(
					(entry) =>
						entry.control.kind === "approve" &&
						entry.control.draftId === batch.approval &&
						batch.eventDigests.includes(entry.eventDigest) &&
						now - entry.admittedAt < DAY_MS &&
						entry.decisionReply === undefined &&
						entry.replyState !== "sending" &&
						entry.replyState !== "failed",
				);
				const durablyRevoked =
					source?.ownerDelivery?.isBatchRevoked?.(name, batch.id) === true ||
					(ownerSession?.getBranch().some((entry) => isOwnerChannelRevocationEntry(entry, name, batch.id)) ??
						false);
				if (hasPendingReplay && !durablyRevoked) {
					state.batches.splice(i, 1);
					i -= 1;
					continue;
				}
			}
			const settled: ChannelBatchRecord = {
				...batch,
				state: "unanswered",
				...(outcome && outcome.usd > 0 ? { usd: (batch.usd ?? 0) + outcome.usd } : {}),
			};
			if (outcome && outcome.usd > 0) delete settled.quota;
			delete settled.recovering;
			delete settled.released;
			state.batches[i] = settled;
		} else {
			const cleared: ChannelBatchRecord = { ...batch, state: "unanswered" };
			delete cleared.recovering;
			delete cleared.released;
			state.batches[i] = cleared;
		}
		if (batch.away) orphanedAway++;
		else orphaned++;
	}
	const pushGap = (count: number, away: boolean) => {
		if (count <= 0) return;
		const gap = {
			id: digest(`${name}:unanswered${away ? "-away" : ""}:${sessionId}:${now}`).slice(0, 16),
			reason: "unanswered" as const,
			count,
			at: now,
			...(away ? { away: true as const } : {}),
		};
		if (away) recordGap(state, gap);
		else state.gaps.push(gap);
	};
	pushGap(orphaned, false);
	pushGap(orphanedAway, true);
}

/** Clears offer marks matching `batchId` and `sessionId` from pending channel messages. */
export function clearOfferedBatchMarks(state: ChannelJournalState, batchId: string, sessionId: string): void {
	for (const entry of state.pending)
		if (entry.offeredBatch === batchId && entry.offeredTo === sessionId) clearOffer(entry);
}

/** Removes delivered messages from `pending`, marks `seen` outcomes delivered, and appends `batch` once. */
export function recordAcceptedChannelBatch(state: ChannelJournalState, batch: ChannelBatchRecord): void {
	const delivered = new Set(batch.eventDigests);
	const meteredOffer = state.pending.some(
		(entry) => entry.offeredBatch === batch.id && entry.offeredUnmetered !== true,
	);
	const recorded =
		!batch.owner && batch.away === true && batch.quota === true && meteredOffer
			? (() => {
					const { quota: _omitted, ...rest } = batch;
					return rest;
				})()
			: batch;
	state.pending = state.pending.filter((entry) => !delivered.has(entry.eventDigest));
	for (const entry of state.seen) if (delivered.has(entry.d)) entry.outcome = "delivered";
	if (!state.batches.some((existing) => existing.id === recorded.id)) state.batches.push(recorded);
}

/** Builds an accepted batch record for an inbound or owner turn. */
export function buildAcceptedBatch(options: {
	readonly batchId: string;
	readonly sessionId: string;
	readonly latest: { readonly conversationKey: string; readonly address: string };
	readonly eventDigests: readonly string[];
	readonly allowlisted: boolean;
	readonly now: number;
	readonly away: boolean;
	readonly holderGen?: string;
	readonly ownerRun?: { readonly ownerSessionId?: string };
}): ChannelBatchRecord {
	const ownerSessionId = options.ownerRun?.ownerSessionId;
	return {
		...(options.ownerRun ? { owner: true as const } : {}),
		...(ownerSessionId && ownerSessionId !== options.sessionId ? { ownerSessionId } : {}),
		id: options.batchId,
		sessionId: options.sessionId,
		pid: process.pid,
		...(options.holderGen ? { holderGen: options.holderGen } : {}),
		conversationKey: options.latest.conversationKey,
		address: options.latest.address,
		eventDigests: [...options.eventDigests],
		allowlisted: options.allowlisted,
		acceptedAt: options.now,
		state: "accepted",
		...(options.away ? { away: true as const } : {}),
	};
}

/** Builds a draft record and settles its batch to `drafted` in one journal update; returns the draft if settled. */
export function buildAndSettleDraft(
	journal: ChannelJournalState,
	name: string,
	batch: ChannelBatchRecord,
	text: string,
	reason: string,
	usd: number,
	from: ChannelBatchRecord["state"],
	now: number,
	away: boolean,
	accepted: readonly string[],
	draftState: "pending" | "sending",
	lateAnswer: boolean,
	lateAnswerAfter?: string,
): ChannelDraftRecord | undefined {
	const draft = buildChannelDraftRecord({
		name,
		batch,
		text,
		reason,
		createdAt: now,
		state: draftState,
		away,
		deliveredParts: accepted,
		lateAnswer,
	});
	return applyBatchSettlement({
		journal,
		name,
		batchId: batch.id,
		state: "drafted",
		usd,
		draft,
		from,
		now,
		away,
		lateAnswerAfter,
		expectedHolderGen: batch.holderGen,
		expectedAcceptanceId: batch.acceptanceId,
	})
		? draft
		: undefined;
}

/** Transitions one batch from `from` to `state`, adding spend, optional draft, away-unanswered gap, and atomic owner notice. */
export function applyBatchSettlement(options: {
	readonly journal: ChannelJournalState;
	readonly name: string;
	readonly batchId: string;
	readonly state: ChannelBatchRecord["state"];
	readonly usd: number;
	readonly draft: ChannelDraftRecord | undefined;
	readonly from: ChannelBatchRecord["state"];
	readonly now: number;
	readonly away: boolean;
	readonly lateAnswerAfter?: string;
	readonly expectedHolderGen?: string;
	readonly expectedAcceptanceId?: string;
	readonly ownerNotice?: { readonly key: string; readonly text: string };
}): boolean {
	const batch = options.journal.batches.find((entry) => entry.id === options.batchId);
	if (
		!batch ||
		batch.state !== options.from ||
		(options.expectedHolderGen !== undefined && batch.holderGen !== options.expectedHolderGen) ||
		(options.expectedAcceptanceId !== undefined && batch.acceptanceId !== options.expectedAcceptanceId)
	)
		return false;
	batch.state = options.state;
	delete batch.recovering;
	if (options.state === "unanswered") delete batch.lateAnswerAfter;
	else if (
		(options.state === "replied" || options.state === "drafted") &&
		batch.owner === true &&
		options.lateAnswerAfter !== undefined
	)
		batch.lateAnswerAfter = options.lateAnswerAfter;
	if (options.usd > 0) {
		batch.usd = (batch.usd ?? 0) + options.usd;
		delete batch.quota;
	}
	if (options.draft && !options.journal.drafts.some((entry) => entry.id === options.draft?.id))
		options.journal.drafts.push(options.draft);
	if (options.state === "unanswered" && options.away)
		recordGap(options.journal, {
			id: digest(`${options.name}:unanswered-away:${options.batchId}`).slice(0, 16),
			reason: "unanswered",
			count: 1,
			at: options.now,
			away: true,
		});
	if (options.state === "unanswered" && options.ownerNotice) {
		const raw = options.ownerNotice.text;
		const clipped = raw.length > 600 ? `${raw.slice(0, 599)}…` : raw;
		if (!hasMaskableSecretText(clipped)) {
			const notices = options.journal.ownerNotices ?? [];
			const pushes = options.journal.ownerPushes ?? [];
			if (
				!notices.some((n) => n.key === options.ownerNotice?.key) &&
				!pushes.some((p) => p.k === `push:${options.ownerNotice?.key}`)
			)
				options.journal.ownerNotices = [
					...notices,
					{ key: options.ownerNotice.key, text: clipped, at: options.now },
				];
		}
	}
	return true;
}

/** Resolves whether a reply can be sent now (with formatted parts) or must wait as a draft with `reason`. */
export function resolveReplySendPlan(
	text: string,
	provider: ChannelProvider | undefined,
	draftReason: string | undefined,
):
	| { readonly ok: true; readonly provider: ChannelProvider; readonly parts: readonly string[] }
	| { readonly ok: false; readonly reason: string } {
	const formatted = formatChannelReply(text, provider?.capabilities);
	const reason = draftReason ?? (formatted.ok ? undefined : `the reply is ${formatted.reason.replaceAll("_", " ")}`);
	if (reason || !formatted.ok || !provider) return { ok: false, reason: reason ?? "the channel is not running" };
	return { ok: true, provider, parts: formatted.parts };
}

/** Returns why an owner answer must wait as a draft instead of being sent now, or undefined when sendable. */
export function ownerAnswerDraftReason(
	policy: ResolvedChannelPolicy | undefined,
	ownerPolicy: ResolvedChannelPolicy | undefined,
	senderDigest: string | undefined,
	listedDigests: ReadonlySet<string> | undefined,
	secret: boolean,
	provider: ChannelProvider | undefined,
	running: boolean,
): string | undefined {
	if (!policy) return "the channel's policy was removed";
	if (!ownerPolicy || senderDigest === undefined || !listedDigests?.has(senderDigest))
		return "the owner authority of the channel is off";
	if (secret) return "the reply contains a secret-shaped value";
	if (!provider || !running) return "the channel is not running";
	return undefined;
}

/** Returns why a third-party channel reply must wait as a draft instead of being sent now, or undefined when sendable. */
export function thirdPartyAnswerDraftReason(
	policy: ResolvedChannelPolicy | undefined,
	allowlisted: boolean,
	secret: boolean,
	provider: ChannelProvider | undefined,
	running: boolean,
): string | undefined {
	if (!policy) return "the channel's policy was removed";
	if (policy.replyMode !== "auto") return "replyMode is draft";
	if (!allowlisted) return "a sender was not verified and allowlisted";
	if (secret) return "the reply contains a secret-shaped value";
	if (!provider || !running) return "the channel is not running";
	return undefined;
}

/** Projects open drafts of one channel journal into operator-facing draft views. */
export function projectChannelDraftViews(
	name: string,
	state: ChannelJournalState,
	isSendInFlight: (draft: ChannelDraftRecord) => boolean,
): ChannelDraftView[] {
	const views: ChannelDraftView[] = [];
	for (const draft of state.drafts) {
		if (!isDraftOpen(draft)) continue;
		views.push({
			id: draft.id,
			channel: name,
			reason: draft.reason,
			createdAt: new Date(draft.createdAt).toISOString(),
			text: draft.text,
			status: draft.state === "pending" ? "waiting" : isSendInFlight(draft) ? "sending" : "unknown",
		});
	}
	return views;
}

/** Projects held onboarding senders within the last 24h that are still outside the channel's allowlists. */
export function projectHeldSenderViews(
	name: string,
	policy: ResolvedChannelPolicy,
	state: ChannelJournalState,
	provider: ChannelProvider | undefined,
	now: number,
): ChannelHeldSenderView[] {
	const normalize = provider?.senderIds?.normalize ?? ((id: string) => id);
	const allowed = new Set([...policy.allowedSenders, ...policy.ownerSenders].map(normalize));
	const views: ChannelHeldSenderView[] = [];
	for (const entry of state.onboarding) {
		if (entry.id !== undefined && now - entry.at < DAY_MS && !allowed.has(normalize(entry.id)))
			views.push({ channel: name, id: entry.id, heldAt: new Date(entry.at).toISOString() });
	}
	return views;
}

/** Returns the expiry wall-clock timestamp for a pending entry (offered entries expire relative to `offeredAt`). */
export function pendingEntryExpiryAt(
	entry: Pick<ChannelPendingMessage, "offeredTo" | "offeredAt" | "admittedAt">,
): number {
	return (
		(entry.offeredTo !== undefined && entry.offeredAt !== undefined ? entry.offeredAt : entry.admittedAt) +
		PENDING_EXPIRY_MS
	);
}

/** Expires unoffered pending channel messages whose admission age reached `PENDING_EXPIRY_MS`, preserving active/deferred offers. */
export function expireUnofferedPending(state: ChannelJournalState, name: string, now: number, away: boolean): void {
	const expired = state.pending.filter(
		(entry) => entry.offeredTo === undefined && now - entry.admittedAt >= PENDING_EXPIRY_MS,
	);
	if (expired.length === 0) return;
	const gone = new Set(expired.map((entry) => entry.eventDigest));
	state.pending = state.pending.filter((entry) => !gone.has(entry.eventDigest));
	for (const entry of state.seen) if (gone.has(entry.d)) entry.outcome = "expired";
	const messages = expired.filter((entry) => entry.kind === "message").length;
	if (messages > 0)
		recordGap(state, {
			id: digest(`${name}:expired:${[...gone].join(",")}`).slice(0, 16),
			reason: "expired",
			count: messages,
			at: now,
			...(away ? { away: true as const } : {}),
		});
}

export interface SupervisedOwnerRunLike {
	readonly name: string;
	readonly ownerSessionId?: string;
	readonly live: () => boolean;
	accepted: boolean;
	stopped: false | OwnerChannelStop;
	unobserve?: () => void;
	metered?: true;
}

/**
 * Supervises adopted `recovering` owner batches under channel custody: validates live authority, emergency-stop,
 * daily/quota room, and prior cumulative per-turn spend; installs `ownerRuns` + `observeRunUsage` before calling
 * `delivery.resumeRecoverableBatch`, or stops (`hold`) any recovering batch whose authority or bound failed.
 */
export function superviseRecoverableOwnerBatches<TRun extends SupervisedOwnerRunLike>(options: {
	readonly name: string;
	readonly policy: ResolvedChannelPolicy;
	readonly expectedHolder?: ExpectedChannelHolder;
	readonly state?: ChannelJournalState;
	readonly journal?: ChannelJournal;
	readonly sessionId: string;
	readonly ownsBatch?: (batch: ChannelBatchRecord) => boolean;
	readonly now: number;
	readonly ownerRuns: Map<string, TRun>;
	readonly source?: Omit<BatchBranchSource, "ownerDelivery"> & {
		readonly ownerDelivery?: OwnerChannelDelivery;
		readonly warn?: (message: string) => void;
	};
	readonly isHolding?: () => boolean;
	readonly delivery?: OwnerChannelDelivery;
	readonly ownerSessionId?: string;
	readonly ownerLive: (senderDigest: string) => () => boolean;
	readonly canAdmit?: (now: number) => boolean;
	readonly readNow?: () => number;
	readonly hasRoom: (state: ChannelJournalState, now: number) => boolean;
	readonly readQuota?: () => OwnerQuotaAllowance;
	readonly perTurnLimitUsd?: number | undefined;
	readonly readBaseUsd?: (batch: ChannelBatchRecord, now: number) => number;
	readonly onUsage: (ref: string, usd: number) => void;
	readonly onStarted: () => void;
	readonly onStop: (
		ref: string,
		run: SupervisedOwnerRunLike,
		why: "bound" | "quota" | "authority" | undefined,
	) => void;
	readonly warn?: (message: string) => void;
}): void {
	const { name, policy, journal, sessionId, expectedHolder, now, ownerRuns, source, isHolding } = options;
	const initialQuota = options.perTurnLimitUsd === undefined ? options.readQuota?.() : undefined;
	const perTurnLimitUsd =
		options.perTurnLimitUsd ??
		(initialQuota && ownerDollarsApply(initialQuota) ? policy.ownerMaxUsdPerTurn : undefined);
	const state = options.state ?? journal?.read().result;
	const delivery = options.delivery ?? source?.ownerDelivery;
	if (!state || !delivery?.resumeRecoverableBatch) return;
	if (!matchesHolder(state.holder, expectedHolder ?? sessionId)) return;
	if (isHolding && !isHolding()) return;
	const ownerSessionId = options.ownerSessionId ?? source?.getOwnerSessionManager?.().getSessionId?.();
	const warn = options.warn ?? source?.warn;
	for (const batch of state.batches) {
		const isAcceptedRecovering = batch.state === "accepted" && batch.recovering === true;
		const isLateOwed =
			(batch.state === "replied" || batch.state === "drafted") && batch.lateAnswerAfter !== undefined;
		if (
			(!isAcceptedRecovering && !isLateOwed) ||
			(options.ownsBatch ? !options.ownsBatch(batch) : batch.sessionId !== sessionId) ||
			batch.owner !== true ||
			ownerRuns.has(batch.id)
		)
			continue;
		const sameBatch = (entry: ChannelBatchRecord): boolean =>
			entry.id === batch.id &&
			entry.sessionId === batch.sessionId &&
			entry.pid === batch.pid &&
			entry.holderGen === batch.holderGen &&
			entry.acceptanceId === batch.acceptanceId;
		if (!delivery.hasRecoverableBatch?.(name, batch.id)) continue;
		const senderDigest = batch.senderDigest;
		const expiresAt = isLateOwed ? batch.acceptedAt + SEEN_RETENTION_MS : batch.acceptedAt + DAY_MS;
		const notExpired = () => (options.readNow ? options.readNow() : now) < expiresAt;
		const drainLive = senderDigest ? () => notExpired() && options.ownerLive(senderDigest)() : () => false;
		const run: SupervisedOwnerRunLike = { name, live: drainLive, ownerSessionId, accepted: true, stopped: false };
		const baseUsd =
			options.readBaseUsd?.(batch, now) ??
			(source ? Math.max(batch.usd ?? 0, readBatchOutcome(source, name, batch, now).usd) : (batch.usd ?? 0));
		if (isHolding && !isHolding()) continue;
		if (!senderDigest || !drainLive()) {
			options.onStop(batch.id, run, "authority");
			continue;
		}
		if (perTurnLimitUsd !== undefined && baseUsd >= perTurnLimitUsd) {
			options.onStop(batch.id, run, "bound");
			continue;
		}
		const candidateStateFor = (current: ChannelJournalState): ChannelJournalState =>
			batch.quota === true
				? {
						...current,
						batches: current.batches.map((entry) => {
							if (entry.id !== batch.id) return entry;
							const { quota: _cleared, ...metered } = entry;
							return metered;
						}),
					}
				: current;
		const filteredState = (current: ChannelJournalState): ChannelJournalState => ({
			...current,
			batches: current.batches.filter((entry) => entry.id !== batch.id),
		});
		const roomOk =
			perTurnLimitUsd !== undefined
				? (options.canAdmit?.(now) ?? true) && ownerPoolFits(name, candidateStateFor(state), policy, now)
				: options.hasRoom(filteredState(state), now);
		const deferred = resolveDeferredUsageWait({
			name,
			batch,
			delivery,
			roomOk,
			perTurnLimitUsd,
			ownerMaxUsdPerTurn: policy.ownerMaxUsdPerTurn,
			ownerMaxUsdPerDay: policy.ownerMaxUsdPerDay,
			readQuota: options.readQuota,
			isLateOwed,
			isLive: (at) =>
				!run.stopped && ownerRuns.get(batch.id) === run && at < expiresAt && options.ownerLive(senderDigest)(),
			isStopped: () => Boolean(run.stopped) || ownerRuns.get(batch.id) !== run,
			onStop: (why) => options.onStop(batch.id, run, why),
			readNow: () => (options.readNow ? options.readNow() : now),
			readBaseUsd: (at) =>
				options.readBaseUsd?.(batch, at) ??
				(source ? Math.max(batch.usd ?? 0, readBatchOutcome(source, name, batch, at).usd) : (batch.usd ?? 0)),
			canAdmit: (at, limit) => {
				const latest = journal?.read().result ?? state;
				return limit !== undefined
					? (options.canAdmit?.(at) ?? true) && ownerPoolFits(name, candidateStateFor(latest), policy, at)
					: options.hasRoom(filteredState(latest), at);
			},
		});
		if (!roomOk && !deferred.deferResume) {
			options.onStop(batch.id, run, "quota");
			continue;
		}
		let clearedQuota = false;
		if (!deferred.deferResume && perTurnLimitUsd !== undefined && batch.quota === true && journal) {
			const reserved = journal.update(now, (current) => {
				const target = current.batches.find(sameBatch);
				const stillEligible =
					target?.quota === true &&
					matchesHolder(current.holder, expectedHolder ?? sessionId) &&
					((target.state === "accepted" && target.recovering === true) ||
						((target.state === "replied" || target.state === "drafted") && target.lateAnswerAfter !== undefined));
				if (!stillEligible || !ownerPoolFits(name, candidateStateFor(current), policy, now)) return false;
				delete target.quota;
				return true;
			});
			if (reserved.reset || !reserved.result) {
				options.onStop(batch.id, run, "quota");
				continue;
			}
			run.metered = true;
			clearedQuota = true;
		}
		const releaseQuotaReservation = () => {
			if (!clearedQuota || !journal) return;
			journal.update(now, (current) => {
				const target = current.batches.find(sameBatch);
				if (!target || target.quota === true) return false;
				target.quota = true;
				return true;
			});
		};
		ownerRuns.set(batch.id, run as TRun);
		const guarded = () => !run.stopped && ownerRuns.get(batch.id) === run && drainLive();
		try {
			run.unobserve = delivery.observeRunUsage(
				batch.id,
				(usd) => options.onUsage(batch.id, baseUsd + usd),
				options.onStarted,
			);
		} catch (error) {
			ownerRuns.delete(batch.id);
			releaseQuotaReservation();
			warn?.(
				`Channel ${name}: a recovered owner turn's spend cannot be observed (${error instanceof Error ? error.message : String(error)}); it is stopped.`,
			);
			options.onStop(batch.id, run, undefined);
			continue;
		}
		const origin: OwnerChannelOrigin = {
			channel: name,
			ref: batch.id,
			senderDigest,
			...(policy.ownerFullAuthority ? { full: true as const } : {}),
		};
		const scheduled =
			!(isHolding && !isHolding()) &&
			(delivery as DeferredUsageResetDelivery).resumeRecoverableBatch?.(origin, guarded, deferred.resumeOptions) ===
				true;
		if (!scheduled) {
			run.unobserve?.();
			ownerRuns.delete(batch.id);
			releaseQuotaReservation();
			continue;
		}
		if (run.stopped || !drainLive()) options.onStop(batch.id, run, "authority");
	}
}

/** Projects one channel's journal state and quota into a read-only summary view. */
export function projectChannelJournalSummary(
	name: string,
	policy: ResolvedChannelPolicy,
	state: ChannelJournalState,
	sessionId: string,
	now: number,
	quota: OwnerQuotaAllowance | undefined,
): ChannelJournalSummary {
	const usage = channelDayUsage(state, now);
	return {
		name,
		wakes: { used: usage.wakes, max: policy.maxWakesPerDay },
		spendUsd: { used: usage.usd, max: policy.maxUsdPerDay },
		pendingMessages: state.pending.length,
		pendingDrafts: state.drafts.filter(isDraftOpen).length,
		heldTotal: state.heldTotal,
		gaps: state.gaps.length,
		servedBy: channelServedBy(state.holder, sessionId),
		awayDrafts: state.drafts.filter((draft) => draft.away === true && isDraftOpen(draft)).length,
		...(quota
			? {
					ownerSpendUsd: {
						used: ownerRoom(name, state, policy, now, !ownerDollarsApply(quota)).usedUsd,
						max: policy.ownerMaxUsdPerDay,
					},
					...(quota.kind === "room" ? { ownerQuotaUsedPercent: quota.usedPercent } : {}),
				}
			: {}),
		...(policy.ownerSenders.length > 0 && policy.ownerFullAuthority ? { ownerFullAuthority: true as const } : {}),
	};
}

/** Computes an owner-pool bound push message when owner messages wait unoffered behind the daily cap. */
export function computeOwnerBoundPush(
	name: string,
	policy: ResolvedChannelPolicy,
	state: ChannelJournalState,
	now: number,
	quota: OwnerQuotaAllowance,
): { readonly key: string; readonly text: string } | undefined {
	const held = state.pending.some(
		(entry) => entry.owner === true && entry.kind === "message" && entry.offeredTo === undefined,
	);
	return held
		? ownerHeldPush(name, policy, ownerRoom(name, state, policy, now, !ownerDollarsApply(quota)), quota)
		: undefined;
}

/** Whether `sessionId` (or `ownsBatch`) still owns a replied or drafted owner batch awaiting a late final answer. */
export function hasPendingLateOwnerBatch(
	state: ChannelJournalState,
	sessionId: string,
	ownsBatch?: (batch: ChannelBatchRecord) => boolean,
): boolean {
	return state.batches.some(
		(batch) =>
			batch.owner === true &&
			(ownsBatch ? ownsBatch(batch) : batch.sessionId === sessionId) &&
			(batch.state === "replied" || batch.state === "drafted") &&
			(batch.lateAnswerAfter !== undefined || batch.lateSpendAfter !== undefined),
	);
}

/** Marks an accepted batch recovering under `now` so another holder adopts interrupted ordinary work instead of dropping it. */
export function markBatchRecovering(
	journal: ChannelJournal,
	batchId: string,
	now: number,
	expectedHolderGen?: string,
	expectedAcceptanceId?: string,
): void {
	journal.update(now, (state) => {
		const target = state.batches.find((entry) => entry.id === batchId);
		if (
			target?.state !== "accepted" ||
			(expectedHolderGen !== undefined && target.holderGen !== expectedHolderGen) ||
			(expectedAcceptanceId !== undefined && target.acceptanceId !== expectedAcceptanceId)
		)
			return false;
		target.recovering = true;
		target.released = true;
		return true;
	});
}

/** Idempotently append an admitted owner control to `state.pendingControls` inside the admission update. */
export function recordPendingOwnerControl(state: ChannelJournalState, record: ChannelPendingOwnerControl): void {
	const existing = state.pendingControls ?? [];
	if (existing.some((entry) => entry.eventDigest === record.eventDigest)) return;
	state.pendingControls = [...existing, record];
}

function isDuePendingControl(
	entry: ChannelPendingOwnerControl,
	ownerSessionId: string | undefined,
	now: number,
	skip?: ReadonlySet<string>,
): boolean {
	return (
		now - entry.admittedAt < DAY_MS &&
		entry.replyState !== "sending" &&
		entry.replyState !== "failed" &&
		(entry.replyRetryAt === undefined || now >= entry.replyRetryAt) &&
		!skip?.has(entry.eventDigest) &&
		(entry.ownerSessionId === undefined || ownerSessionId === undefined || entry.ownerSessionId === ownerSessionId)
	);
}

/** Peek the oldest non-expired deferred owner control matching `ownerSessionId` if `holder` holds `journal`. */
export function peekNextDeferredOwnerControl(
	journal: ChannelJournal,
	holder: string | ExpectedChannelHolder,
	ownerSessionId: string | undefined,
	now: number,
	skip?: ReadonlySet<string>,
): ChannelPendingOwnerControl | undefined {
	const state = journal.read().result;
	if (!matchesHolder(state.holder, holder) || !state.pendingControls?.length) return undefined;
	return state.pendingControls.find((entry) => isDuePendingControl(entry, ownerSessionId, now, skip));
}

/** Read one held, non-expired, non-sending/failed pending owner control matching `eventDigest` and `ownerSessionId`. */
export function readHeldPendingOwnerControl(
	journal: ChannelJournal,
	holder: string | ExpectedChannelHolder,
	ownerSessionId: string | undefined,
	eventDigest: string,
	now: number,
): ChannelPendingOwnerControl | undefined {
	const state = journal.read().result;
	if (!matchesHolder(state.holder, holder) || !state.pendingControls?.length) return undefined;
	return state.pendingControls.find(
		(entry) => entry.eventDigest === eventDigest && isDuePendingControl(entry, ownerSessionId, now),
	);
}

/** Settles accepted batches on host shutdown while preserving interim late-answer markers and recovering waits. */
export function settleClosedChannelBatches(options: {
	readonly journal: ChannelJournal;
	readonly sessionId: string;
	readonly ownsBatch?: (batch: ChannelBatchRecord) => boolean;
	readonly now: number;
	readonly readOutcome: (batch: ChannelBatchRecord) => BatchOutcome;
	readonly hasLateAnswer: (batchId: string, entryId: string) => boolean;
	readonly hasRecoverableBatch: (batchId: string) => boolean;
	readonly keepDraft: (batch: ChannelBatchRecord, text: string, usd: number, lateAnswerAfter?: string) => void;
	readonly settleUnanswered: (batch: ChannelBatchRecord, usd: number) => void;
}): void {
	for (const batch of options.journal.read().result.batches) {
		if (
			batch.state !== "accepted" ||
			(options.ownsBatch ? !options.ownsBatch(batch) : batch.sessionId !== options.sessionId)
		)
			continue;
		const outcome = options.readOutcome(batch);
		if (outcome.kind === "answered") {
			const lateAfter =
				batch.owner === true && outcome.entryId && options.hasLateAnswer(batch.id, outcome.entryId)
					? outcome.entryId
					: undefined;
			options.keepDraft(batch, outcome.text, outcome.usd, lateAfter);
		} else if (outcome.kind === "waiting" && batch.owner === true && options.hasRecoverableBatch(batch.id)) {
			markBatchRecovering(options.journal, batch.id, options.now, batch.holderGen, batch.acceptanceId);
		} else {
			options.settleUnanswered(batch, outcome.usd);
		}
	}
}

/** Settles orphaned late cursors belonging to a lost/replaced owner session under conservative bounded charge. */
export function settleLostOwnerSessionLateBatches(
	journal: ChannelJournal,
	lostSessionId: string,
	maxUsdPerTurn: number,
	now: number | (() => number),
): void {
	journal.update(now, (state, lockedNow) => {
		for (const batch of state.batches) {
			if (
				batch.owner !== true ||
				(batch.state !== "replied" && batch.state !== "drafted") ||
				(batch.lateAnswerAfter === undefined && batch.lateSpendAfter === undefined) ||
				(batch.ownerSessionId ?? batch.sessionId) !== lostSessionId
			)
				continue;
			delete batch.lateAnswerAfter;
			delete batch.lateSpendAfter;
			batch.lateSettledAt = lockedNow;
			if (batch.quota !== true && lockedNow - batch.acceptedAt < SEEN_RETENTION_MS + DAY_MS) {
				const remaining = Math.max(0, maxUsdPerTurn - (batch.usd ?? 0));
				if (remaining > 0) {
					batch.usd = (batch.usd ?? 0) + remaining;
					batch.lateUsd = (batch.lateUsd ?? 0) + remaining;
				}
			}
		}
	});
}

/** Projects journal summaries across every explicitly configured channel. */
export function collectChannelJournalSummaries(
	policies: ReadonlyMap<string, ChannelPolicyResolution>,
	explicit: (
		map: ReadonlyMap<string, ChannelPolicyResolution>,
	) => readonly (readonly [string, ResolvedChannelPolicy])[],
	readJournal: (name: string) => ChannelJournalState,
	readQuota: (policy: ResolvedChannelPolicy) => OwnerQuotaAllowance,
	sessionId: string,
	now: number,
): ChannelJournalSummary[] {
	return explicit(policies).map(([name, policy]) =>
		projectChannelJournalSummary(
			name,
			policy,
			readJournal(name),
			sessionId,
			now,
			policy.ownerSenders.length > 0 ? readQuota(policy) : undefined,
		),
	);
}
