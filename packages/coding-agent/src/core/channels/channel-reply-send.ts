/** Owns durable reply drafts and the reply send lifecycle, including late-answer recovery receipts. */
import { harnessLog } from "../../kernel/harness-log.ts";
import { claimThenEffect } from "../../kernel/outbox.ts";
import { causeHeadline } from "../../kernel/utils/error-text.ts";
import type { ChannelProvider } from "../gateways/channel-provider.ts";
import { recordDraftDeliveredParts, sameDraftClaim } from "./channel-draft-send.ts";
import {
	type ChannelBatchRecord,
	type ChannelDraftRecord,
	type ChannelJournal,
	type ChannelJournalState,
	sameOwnerReplyBatch,
} from "./channel-journal.ts";
import {
	applyBatchSettlement,
	buildChannelDraftRecord,
	formatDraftFailureReason,
	resolveReplySendPlan,
} from "./channel-outbox-helpers.ts";
import { channelSendDisposition } from "./channel-transport.ts";
import { sendReplyParts } from "./reply-parts.ts";
/** Options for retaining a reply after policy admission or a transport failure. */
export interface ReplyDraftOptions {
	readonly from?: ChannelBatchRecord["state"];
	readonly accepted?: readonly string[];
	readonly draftState?: "pending" | "sending";
	readonly lateAnswer?: boolean;
	readonly lateAnswerAfter?: string;
	readonly recoveryDraft?: ChannelDraftRecord;
}
/** Ports the session supplies to its reply lifecycle. */
export interface ChannelReplySendOptions {
	readonly name: string;
	readonly batch: ChannelBatchRecord;
	readonly text: string;
	readonly usd: number;
	readonly provider: ChannelProvider | undefined;
	readonly draftReason: string | undefined;
	readonly from: "accepted" | "replied" | "drafted";
	readonly lateAnswerAfter?: string;
	readonly authorize?: () => boolean;
	readonly recoveryDraft?: ChannelDraftRecord;
	readonly journal: ChannelJournal;
	readonly now: () => number;
	readonly warn: (message: string) => void;
	readonly settleBatch: () => boolean;
	readonly keepDraft: (text: string, reason: string, usd: number, options: ReplyDraftOptions) => void;
}
/** Sends an admitted reply under its durable batch or recovery-draft claim. */
export const channelReplySender = {
	async send(options: ChannelReplySendOptions): Promise<"sent" | "drafted" | "unsent"> {
		const { name, batch, text, usd, provider, draftReason, from, lateAnswerAfter, authorize, recoveryDraft } =
			options;
		const recoveryCurrent = () => {
			if (!recoveryDraft) return true;
			const state = options.journal.read().result;
			const retained = state.drafts.find((entry) => entry.id === recoveryDraft.id);
			const current = state.batches.find((entry) => entry.id === batch.id);
			return (
				retained?.state === "sending" &&
				sameDraftClaim(retained.sendingBy, recoveryDraft.sendingBy) &&
				sameOwnerReplyBatch(current, batch)
			);
		};
		const plan = resolveReplySendPlan(text, provider, draftReason);
		const lateAnswer = from !== "accepted";
		if (!plan.ok) {
			options.keepDraft(text, plan.reason, usd, { from, lateAnswer, lateAnswerAfter, recoveryDraft });
			return "drafted";
		}
		const onFail = (draftState: "pending" | "sending") => (claim: { accepted: readonly string[] }, error: unknown) =>
			options.keepDraft(text, formatDraftFailureReason(plan.provider, error), 0, {
				from: from === "accepted" ? "replied" : from,
				accepted: claim.accepted,
				draftState,
				lateAnswer,
				recoveryDraft,
			});
		try {
			const run = await claimThenEffect({
				claim: () =>
					!recoveryCurrent() || (!lateAnswer && !options.settleBatch())
						? undefined
						: { accepted: [] as readonly string[] },
				effect: (claim, token) =>
					sendReplyParts(
						plan.provider,
						batch,
						plan.parts,
						token,
						[],
						(digests) => {
							claim.accepted = digests;
							if (recoveryDraft)
								options.journal.update(options.now(), (state) =>
									recordDraftDeliveredParts(state, recoveryDraft.id, recoveryDraft.sendingBy, digests),
								);
						},
						() => recoveryCurrent() && (authorize?.() ?? true),
					),
				classifyFailure: channelSendDisposition,
				release: onFail("pending"),
				onReleaseFailed: (error) =>
					options.warn(`Channel ${name}: failed reply draft could not be saved (${causeHeadline(error)}).`),
				onUnknownOutcome: onFail("sending"),
				settle: () =>
					harnessLog.info("channels", "a reply was sent", {
						channel: name,
						batch: batch.id,
						parts: plan.parts.length,
					}),
			});
			return run.kind === "skipped" ? "unsent" : "sent";
		} catch {
			return "unsent";
		}
	},
};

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
	recoveryDraft?: ChannelDraftRecord,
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
	const retained = recoveryDraft && journal.drafts.find((entry) => entry.id === recoveryDraft.id);
	if (
		recoveryDraft &&
		(!retained ||
			retained.id !== draft.id ||
			!recoveryDraft.sendingBy?.sendId ||
			retained.state !== "sending" ||
			!sameDraftClaim(retained.sendingBy, recoveryDraft.sendingBy))
	)
		return undefined;
	const settled = applyBatchSettlement({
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
	});
	if (!settled) return undefined;
	if (retained) journal.drafts[journal.drafts.indexOf(retained)] = draft;
	return draft;
}
