/**
 * The answer an owner request owes its chat after the chat was answered early (`ordinary-work-late-answer.ts`). A batch
 * answered while its request still worked (a worker it launched kept it waiting) records the entry of that answer; once
 * the hosting session reports the request settled, its final answer goes to the same chat through the owner reply path.
 * Clearing the mark also retains a draft before sending. An interrupted send remains visible with an unknown outcome
 * for the owner to resolve. The request's later turns are charged once, even when all draft slots are occupied.
 */
import { randomUUID } from "node:crypto";
import type { OrdinaryLateAnswer, OrdinaryLateSpend } from "../orchestration/ordinary-work-late-answer.ts";
import { markDraftSent } from "./channel-draft-send.ts";
import {
	type ChannelBatchRecord,
	type ChannelDraftRecord,
	type ChannelJournal,
	DAY_MS,
	isDraftOpen,
	lateSpendPending,
	MAX_DRAFTS,
	SEEN_RETENTION_MS,
	sameOwnerReplyBatch,
} from "./channel-journal.ts";
import { activeDraftSends } from "./channel-message.ts";
import { buildChannelDraftRecord } from "./channel-outbox-helpers.ts";
import type { OwnerChannelControl } from "./owner-channel-types.ts";

/** Where the owed answers of one channel are read, marked and sent. */
export interface LateAnswerPass {
	readonly name: string;
	readonly journal: ChannelJournal;
	readonly now: number;
	/** The session serving the channel: it routes only the batches it accepted, as replies are routed. */
	readonly sessionId: string;
	/** Live wall clock for re-checking expiry after earlier sends in the pass. */
	readNow?(): number;
	/** Whether the hosting session still holds the foreground for `batchId`. */
	holdsForeground?(batchId: string): boolean;
	/** Optional holder-generation ownership predicate replacing a bare `sessionId` equality check. */
	ownsBatch?(batch: ChannelBatchRecord): boolean;
	/** The hosting session's control handle; absent or unreadable while its session is replaced. */
	control(): OwnerChannelControl | undefined;
	/** The metered dollars of later model calls, as a turn's own spend is counted (`batch-outcome.ts`). */
	meteredUsd(spend: readonly OrdinaryLateSpend[]): number;
}

/**
 * What the hosting session says the request of `batchId` owes after `afterEntryId`. A control handle that cannot be read
 * tells nothing yet, so a mark stays for a later pass.
 */
function readLateAnswer(
	pass: LateAnswerPass,
	batchId: string,
	afterEntryId: string,
	settlePending = false,
): OrdinaryLateAnswer | undefined {
	let control: OwnerChannelControl | undefined;
	try {
		control = pass.control();
	} catch {
		return undefined;
	}
	return control?.lateAnswer?.(pass.name, batchId, afterEntryId, settlePending);
}

/** Whether the hosting session says `batchId` still owes a later answer after `afterEntryId`. */
export function hasOwedLateAnswer(pass: LateAnswerPass, batchId: string, afterEntryId: string): boolean {
	const late = readLateAnswer(pass, batchId, afterEntryId);
	return late !== undefined && late.state !== "none";
}

/**
 * Settle each owed answer and retain its recovery draft before handing it to `send` through the owner reply path.
 * A request still working keeps its mark until the seven-day expiry. Only spend is settled after expiry.
 */
export async function routeLateAnswers(
	pass: LateAnswerPass,
	batches: readonly ChannelBatchRecord[],
	send: (
		batch: ChannelBatchRecord,
		text: string,
		recoveryDraft: ChannelDraftRecord,
	) => Promise<"sent" | "drafted" | "unsent"> | Promise<void>,
	onSettled?: (batchId: string) => void,
): Promise<void> {
	for (const batch of batches) {
		const now = pass.readNow ? pass.readNow() : pass.now;
		const currentBatch = pass.journal.read().result.batches.find((entry) => entry.id === batch.id) ?? batch;
		const after = currentBatch.lateAnswerAfter ?? currentBatch.lateSpendAfter;
		if (
			after === undefined ||
			currentBatch.owner !== true ||
			(currentBatch.state !== "replied" && currentBatch.state !== "drafted") ||
			(pass.ownsBatch ? !pass.ownsBatch(currentBatch) : currentBatch.sessionId !== pass.sessionId)
		)
			continue;
		const expired = currentBatch.lateAnswerAfter === undefined || now - currentBatch.acceptedAt >= SEEN_RETENTION_MS;
		if (expired && pass.holdsForeground?.(currentBatch.id)) continue;
		const late = readLateAnswer(pass, currentBatch.id, after, expired);
		if (!late || late.state === "pending") continue;
		const usd = pass.meteredUsd(late.spend);
		const readClock = () => (pass.readNow ? pass.readNow() : pass.now);
		const claim = pass.journal.update(readClock, (state, lockedNow) => {
			const current = state.batches.find((entry) => entry.id === currentBatch.id);
			if (
				!sameOwnerReplyBatch(current, currentBatch) ||
				(current.state !== "replied" && current.state !== "drafted") ||
				(current.lateAnswerAfter !== after && current.lateSpendAfter !== after)
			)
				return false;
			const withinFinancialWindow = lockedNow - current.acceptedAt < SEEN_RETENTION_MS + DAY_MS;
			const canReply =
				!expired && current.lateAnswerAfter === after && lockedNow - current.acceptedAt < SEEN_RETENTION_MS;
			let draft =
				canReply && late.state === "ready"
					? buildChannelDraftRecord({
							name: pass.name,
							batch: current,
							text: late.text,
							reason: "the final answer to an earlier request",
							createdAt: lockedNow,
							state: "sending",
							away: current.away === true,
							deliveredParts: [],
							lateAnswer: true,
						})
					: undefined;
			if (draft && state.drafts.some((entry) => entry.id === draft?.id)) draft = undefined;
			const release = lateSpendPending(current);
			if (withinFinancialWindow && release) {
				current.lateSettledAt = lockedNow;
				if (usd > 0) {
					current.usd = (current.usd ?? 0) + usd;
					current.lateUsd = (current.lateUsd ?? 0) + usd;
					delete current.quota;
				}
			}
			// Keep the delivery cursor, but release the completed run and charge it only once.
			if (draft && state.drafts.filter(isDraftOpen).length >= MAX_DRAFTS) return { release, draft: undefined };
			if (draft) {
				draft.sendingBy = {
					sessionId: pass.sessionId,
					pid: process.pid,
					at: lockedNow,
					gen: current.holderGen,
					sendId: randomUUID(),
				};
				state.drafts.push(draft);
			}
			delete current.lateAnswerAfter;
			delete current.lateSpendAfter;
			return { release, draft };
		}).result;
		if (!claim) continue;
		const { draft, release } = claim;
		if (!draft || late.state !== "ready") {
			if (release) onSettled?.(currentBatch.id);
			continue;
		}
		const activeKey = `${pass.sessionId}\0${draft.id}`;
		const token = Symbol();
		activeDraftSends.set(activeKey, token);
		try {
			if (release) onSettled?.(currentBatch.id);
			const delivery = await send(currentBatch, late.text, draft);
			if (delivery === "sent")
				pass.journal.update(readClock, (state, now) => markDraftSent(state, draft.id, now, draft.sendingBy));
		} finally {
			if (activeDraftSends.get(activeKey) === token) activeDraftSends.delete(activeKey);
		}
	}
}
