/**
 * The answer an owner request owes its chat after the chat was answered early (`ordinary-work-late-answer.ts`). A batch
 * answered while its request still worked (a worker it launched kept it waiting) records the entry of that answer; once
 * the hosting session reports the request settled, its final answer goes to the same chat through the owner reply path.
 * The mark is cleared before the send, as a reply is marked replied before it is sent: a crash loses the late answer
 * rather than sending it twice. The same update adds what the request's later turns spent to the batch, so the owner pool
 * holds the whole request. It owns that mark and that spend and nothing else of the journal.
 */
import type { OrdinaryLateAnswer, OrdinaryLateSpend } from "../ordinary-work-late-answer.ts";
import { type ChannelBatchRecord, type ChannelJournal, DAY_MS, SEEN_RETENTION_MS } from "./channel-journal.ts";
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
 * Settle each owed answer of the channel whose request settled: the mark is cleared, and a final answer after the sent
 * one is handed to `send` (the owner reply path, with its draft rules). A request still working keeps its mark until
 * the seven-day expiry, after which already-incurred spend is settled without sending a reply.
 */
export async function routeLateAnswers(
	pass: LateAnswerPass,
	batches: readonly ChannelBatchRecord[],
	send: (batch: ChannelBatchRecord, text: string) => Promise<unknown>,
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
		const claim = pass.journal.update(readClock, (state, lockedNow): "reply" | "settled" | false => {
			const current = state.batches.find((entry) => entry.id === currentBatch.id);
			if (
				!current ||
				current.sessionId !== currentBatch.sessionId ||
				current.pid !== currentBatch.pid ||
				current.holderGen !== currentBatch.holderGen ||
				current.acceptanceId !== currentBatch.acceptanceId ||
				(current.state !== "replied" && current.state !== "drafted") ||
				(current.lateAnswerAfter !== after && current.lateSpendAfter !== after)
			)
				return false;
			const withinFinancialWindow = lockedNow - current.acceptedAt < SEEN_RETENTION_MS + DAY_MS;
			const canReply =
				!expired &&
				late.state === "ready" &&
				current.lateAnswerAfter === after &&
				lockedNow - current.acceptedAt < SEEN_RETENTION_MS;
			delete current.lateAnswerAfter;
			delete current.lateSpendAfter;
			if (withinFinancialWindow) {
				current.lateSettledAt = lockedNow;
				if (usd > 0) {
					current.usd = (current.usd ?? 0) + usd;
					current.lateUsd = (current.lateUsd ?? 0) + usd;
					delete current.quota;
				}
			}
			return canReply ? "reply" : "settled";
		}).result;
		if (claim) {
			onSettled?.(currentBatch.id);
			if (claim === "reply" && late.state === "ready") await send(currentBatch, late.text);
		}
	}
}
