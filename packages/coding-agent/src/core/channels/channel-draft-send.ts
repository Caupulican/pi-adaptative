/**
 * Outbox-backed draft settlement (`send` and `dismiss`) with exact `(sessionId, pid, gen, sendId)` custody claims.
 * Keeps draft-send claims, mid-flight part authorization, and post-effect journal transitions aligned to one send attempt.
 */

import { randomUUID } from "node:crypto";
import { harnessLog } from "../../kernel/harness-log.ts";
import { claimThenEffect } from "../../kernel/outbox.ts";
import type { ChannelProvider } from "../gateways/channel-provider.ts";
import {
	type ChannelDraftRecord,
	type ChannelJournal,
	type ChannelJournalState,
	isDraftOpen,
} from "./channel-journal.ts";
import {
	activeDraftSends,
	type ExpectedChannelHolder,
	formatChannelReply,
	matchesHolder,
	sendInFlight,
} from "./channel-message.ts";
import { channelSendDisposition } from "./channel-transport.ts";
import type { ChannelDraftView, ChannelRuntimeState } from "./channel-views.ts";
import { sendReplyParts } from "./reply-parts.ts";

/** Return true when `current` matches `claim` (a raw timestamp or exact `{ sessionId, pid, at, gen, sendId }`). */
export function sameDraftClaim(
	current: ChannelDraftRecord["sendingBy"],
	claim: number | ChannelDraftRecord["sendingBy"],
): boolean {
	if (current === undefined) return false;
	if (typeof claim === "number") return current.at === claim;
	if (claim === undefined) return false;
	return (
		current.sessionId === claim.sessionId &&
		current.pid === claim.pid &&
		current.at === claim.at &&
		(claim.gen === undefined || current.gen === claim.gen) &&
		(claim.sendId === undefined || current.sendId === claim.sendId)
	);
}

/** Records a draft's claim under the journal lock; returns `"gone"`, `"busy"`, or `"not_holder"` when unavailable. */
export function applyDraftClaim(
	state: ChannelJournalState,
	id: string,
	action: "send" | "dismiss",
	holder: string | ExpectedChannelHolder,
	now: number,
	isSendInFlight: (draft: ChannelDraftRecord) => boolean,
	sendId?: string,
):
	| "gone"
	| "busy"
	| "not_holder"
	| { draft: ChannelDraftRecord; interrupted: boolean; previous: ChannelDraftRecord["sendingBy"] } {
	const entry = state.drafts.find((candidate) => candidate.id === id && isDraftOpen(candidate));
	if (!entry) return "gone";
	if (isSendInFlight(entry)) return "busy";
	const previous = entry.sendingBy;
	const interrupted = entry.state === "sending";
	if (action === "dismiss") {
		entry.state = "dismissed";
		entry.settledAt = now;
		delete entry.sendingBy;
	} else {
		if (!matchesHolder(state.holder, holder)) return "not_holder";
		const sessionId = typeof holder === "string" ? holder : holder.sessionId;
		const gen = typeof holder === "string" ? undefined : holder.gen;
		entry.state = "sending";
		entry.sendingBy = {
			sessionId,
			pid: process.pid,
			at: now,
			...(gen ? { gen } : {}),
			...(sendId ? { sendId } : {}),
		};
	}
	return { draft: { ...entry }, interrupted, previous };
}

/** Releases a claimed draft back to `pending` (only when not previously interrupted) or restores its interrupted state. */
export function releaseDraftSendClaim(
	state: ChannelJournalState,
	id: string,
	claim: { draft: ChannelDraftRecord; interrupted: boolean; previous: ChannelDraftRecord["sendingBy"] },
): void {
	const entry = state.drafts.find((candidate) => candidate.id === id);
	if (entry?.state !== "sending" || !sameDraftClaim(entry.sendingBy, claim.draft.sendingBy)) return;
	if (claim.interrupted) {
		if (claim.previous) entry.sendingBy = claim.previous;
		else delete entry.sendingBy;
		return;
	}
	entry.state = "pending";
	delete entry.sendingBy;
}

/** Marks a claimed draft whose effect had an ambiguous outcome so `listDrafts()` reports `status: "unknown"`. */
export function markDraftSendUnknown(
	state: ChannelJournalState,
	id: string,
	claim: number | ChannelDraftRecord["sendingBy"],
): void {
	const entry = state.drafts.find((candidate) => candidate.id === id);
	if (entry?.state !== "sending" || !sameDraftClaim(entry.sendingBy, claim)) return;
	entry.state = "sending";
	delete entry.sendingBy;
}

/** Persists incremental delivered reply-part digests on an in-flight draft claim. */
export function recordDraftDeliveredParts(
	state: ChannelJournalState,
	id: string,
	claim: number | ChannelDraftRecord["sendingBy"],
	digests: readonly string[],
): void {
	const entry = state.drafts.find((candidate) => candidate.id === id);
	if (entry?.state === "sending" && sameDraftClaim(entry.sendingBy, claim)) entry.deliveredParts = [...digests];
}

/** Marks an in-flight draft claim as sent under the channel journal lock. */
export function markDraftSent(
	state: ChannelJournalState,
	id: string,
	now: number,
	claim?: number | ChannelDraftRecord["sendingBy"],
): void {
	const entry = state.drafts.find((candidate) => candidate.id === id);
	if (entry?.state !== "sending" || (claim !== undefined && !sameDraftClaim(entry.sendingBy, claim))) return;
	entry.state = "sent";
	entry.settledAt = now;
	delete entry.sendingBy;
}

/** Best-effort marks a sent draft unknown after journal settle failed and returns its operator notice. */
export function finishUnrecordedDraftSend(
	name: string,
	id: string,
	claim: number | ChannelDraftRecord["sendingBy"],
	error: unknown,
	update: (updater: (state: ChannelJournalState) => void) => unknown,
): string {
	try {
		update((state) => markDraftSendUnknown(state, id, claim));
	} catch {
		// Active-set cleanup already ensures `sendInFlight()` returns false.
	}
	return `Sent draft ${id} to its conversation on ${name}, but the journal could not record it (${error instanceof Error ? error.message : String(error)}); the draft will show as an unknown outcome. Dismiss it after checking the conversation.`;
}

/** Resolves and validates a pending draft send against channel state and provider formatting rules. */
export function resolveDraftSendPlan(
	name: string,
	text: string,
	provider: ChannelProvider | undefined,
	running: boolean,
): { readonly provider: ChannelProvider; readonly parts: readonly string[] } {
	if (!provider || !running) throw new Error(`Channel ${name} is not running in this session; the draft is kept.`);
	const formatted = formatChannelReply(text, provider.capabilities);
	if (!formatted.ok) throw new Error(`The draft cannot be sent: it is ${formatted.reason.replaceAll("_", " ")}.`);
	return { provider, parts: formatted.parts };
}

function claimDraftEntry(options: {
	readonly journal: ChannelJournal;
	readonly channel: string;
	readonly id: string;
	readonly action: "send" | "dismiss";
	readonly holder: string | ExpectedChannelHolder;
	readonly now: number;
	readonly sendId?: string;
}): { draft: ChannelDraftRecord; interrupted: boolean; previous: ChannelDraftRecord["sendingBy"] } {
	const claimed = options.journal.update(options.now, (state) =>
		applyDraftClaim(state, options.id, options.action, options.holder, options.now, sendInFlight, options.sendId),
	).result;
	if (claimed === "gone") throw new Error(`No pending reply draft ${options.id}.`);
	if (claimed === "busy")
		throw new Error(`Draft ${options.id} is being sent right now; its outcome is recorded when that send ends.`);
	if (claimed === "not_holder") throw new Error(`Channel ${options.channel} is no longer held by this session.`);
	return claimed;
}

function dismissChannelDraft(
	journal: ChannelJournal,
	channel: string,
	id: string,
	holder: string,
	now: number,
	scheduleWork: () => void,
): string {
	const claim = claimDraftEntry({ journal, channel, id, action: "dismiss", holder, now });
	harnessLog.info("channels", "a draft was dismissed", { channel, draft: id, interrupted: claim.interrupted });
	scheduleWork();
	return `Dismissed draft ${id}.`;
}

export interface SettleChannelDraftOptions {
	readonly id: string;
	readonly action: "send" | "dismiss";
	readonly listDrafts: () => ChannelDraftView[];
	readonly getRuntime: (name: string) => { readonly state: ChannelRuntimeState; readonly holding: boolean };
	readonly getProvider: (name: string) => ChannelProvider | undefined;
	readonly journal: (name: string) => ChannelJournal;
	readonly sessionId: () => string;
	readonly expectedHolder: (name: string) => ExpectedChannelHolder;
	readonly holdsJournal: (name: string, expected: ExpectedChannelHolder) => boolean;
	readonly isDisposed: () => boolean;
	readonly isShuttingDown: () => boolean;
	readonly now: () => number;
	readonly warn: (message: string) => void;
	readonly scheduleWork: () => void;
}

/** Claim an open draft (`send` or `dismiss`) and send via `claimThenEffect` under captured holder custody. */
export async function settleChannelDraft(options: SettleChannelDraftOptions): Promise<string> {
	const { id, action } = options;
	const found = options.listDrafts().find((draft) => draft.id === id);
	if (!found) throw new Error(`No pending reply draft ${id}.`);
	const name = found.channel;
	const draftFields = { channel: name, draft: id };
	const journal = options.journal(name);
	if (action === "dismiss")
		return dismissChannelDraft(journal, name, id, options.sessionId(), options.now(), options.scheduleWork);
	const expectedHolder = options.expectedHolder(name);
	const rt = options.getRuntime(name);
	const running =
		rt.state !== "stopped" &&
		!options.isDisposed() &&
		!options.isShuttingDown() &&
		options.holdsJournal(name, expectedHolder);
	const { provider, parts } = resolveDraftSendPlan(name, found.text, options.getProvider(name), running);
	const sendId = randomUUID();
	const activeKey = `${options.sessionId()}\0${id}`;
	const sendToken = Symbol();
	try {
		const run = await claimThenEffect({
			claim: () => {
				if (
					options.isDisposed() ||
					options.isShuttingDown() ||
					options.getRuntime(name).state === "stopped" ||
					!options.holdsJournal(name, expectedHolder)
				)
					throw new Error(`Channel ${name} is not running in this session; the draft is kept.`);
				const claim = claimDraftEntry({
					journal,
					channel: name,
					id,
					action,
					holder: expectedHolder,
					now: options.now(),
					sendId,
				});
				activeDraftSends.set(activeKey, sendToken);
				harnessLog.info("channels", "a draft send was claimed", {
					...draftFields,
					repeatsInterrupted: claim.interrupted,
				});
				return claim;
			},
			effect: (claim, token) =>
				sendReplyParts(
					provider,
					{
						conversationKey: claim.draft.conversationKey,
						address: claim.draft.address,
						id: claim.draft.batchId,
					},
					parts,
					token,
					claim.draft.deliveredParts,
					(digests) =>
						journal.update(options.now(), (state) =>
							recordDraftDeliveredParts(state, id, claim.draft.sendingBy, digests),
						),
					() =>
						!options.isDisposed() &&
						!options.isShuttingDown() &&
						options.getProvider(name) === provider &&
						options.holdsJournal(name, expectedHolder),
				),
			classifyFailure: channelSendDisposition,
			release: (claim) => {
				harnessLog.warn("channels", "a draft send failed before leaving host; the draft is kept", draftFields);
				journal.update(options.now(), (state) => releaseDraftSendClaim(state, id, claim));
			},
			onUnknownOutcome: (claim) => {
				harnessLog.warn("channels", "a draft send ended with an unknown outcome; keeping claim held", draftFields);
				journal.update(options.now(), (state) => markDraftSendUnknown(state, id, claim.draft.sendingBy));
			},
			onReleaseFailed: (error) =>
				options.warn(
					`Channel ${name}: draft ${id} could not be released after a failed send (${error instanceof Error ? error.message : String(error)}); it shows as an unknown outcome.`,
				),
			settle: (claim) =>
				journal.update(options.now(), (state) => markDraftSent(state, id, options.now(), claim.draft.sendingBy)),
		});
		if (run.kind === "skipped") throw new Error(`Draft ${id} was not claimed for sending.`);
		if (run.kind === "settle_unrecorded") {
			harnessLog.warn("channels", "a draft was sent but its outcome was not recorded", draftFields);
			return finishUnrecordedDraftSend(name, id, run.claim.draft.sendingBy, run.error, (fn) =>
				journal.update(options.now(), fn),
			);
		}
		harnessLog.info("channels", "a draft was sent", { ...draftFields, parts: parts.length });
		options.scheduleWork();
		return `Sent draft ${id} to its conversation on ${name}.`;
	} finally {
		if (activeDraftSends.get(activeKey) === sendToken) activeDraftSends.delete(activeKey);
	}
}
