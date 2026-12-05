/**
 * The shapes a channel event takes on its way in and its reply on its way out: strict validation of what a provider
 * hands the core, the one fenced message a batch becomes, and a reply cut to the transport's capabilities.
 */

import { harnessLog } from "../../kernel/harness-log.ts";
import type {
	ChannelCapabilities,
	ChannelMessageKind,
	ChannelProvider,
	ChannelProviderStatus,
	LifecycleOutcome,
} from "../gateways/channel-provider.ts";
import { type HarnessNoticeKind, type HarnessNoticeObservation, wordedNotice } from "../harness-notice.ts";
import { englishText, type InterfaceText, interfaceText } from "../language/interface-text.ts";
import { isProcessAlive } from "../process-liveness.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import type { TimerPort } from "../util/timer-port.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import {
	type BatchBranchSource,
	type BatchOutcome,
	readBatchOutcome,
	type UnansweredReason,
	withBatchOutcomeText,
} from "./batch-outcome.ts";
import { createBuiltInChannelProvider, isBuiltInChannel, isShippedChannelProvider } from "./built-in-providers.ts";
import {
	type ChannelAwayUntold,
	type ChannelBatchRecord,
	type ChannelDraftRecord,
	type ChannelGapRecord,
	type ChannelJournal,
	type ChannelJournalState,
	type ChannelPendingMessage,
	type ChannelUntold,
	DAY_MS,
	digest,
	isUntoldEmpty,
	MAX_PENDING_MESSAGES,
	markTold,
	untoldRecords,
} from "./channel-journal.ts";
import type { ChannelPolicyResolution } from "./channel-policy.ts";
import type { ChannelRuntimeState, ChannelStateView } from "./channel-views.ts";
import { type ExpectedChannelHolder, matchesHolder } from "./control-fence-store.ts";
import {
	adoptChannelControlRecovery,
	hasPersistedControlRecovery,
	type PendingControlRecovery,
} from "./control-recovery-store.ts";
import { channelAwayNotice, channelStateNotice, senderNotice, type Worded } from "./owner-notice-text.ts";

export { clearReplyPendingFence, type ExpectedChannelHolder, matchesHolder } from "./control-fence-store.ts";

export {
	adoptChannelControlRecovery,
	applyPendingControlRollback,
	consumePersistedControlRecovery,
	controlRecoveryDir,
	controlRecoverySignature,
	controlRollbackKey,
	flushControlRecovery,
	flushPendingControlRollbacks,
	flushPendingDecisionReplies,
	handoffControlRecovery,
	hasControlRecoveryFor,
	hasPersistedControlRecovery,
	loadPersistedControlRecovery,
	mergeControlRecovery,
	type PendingControlRecovery,
	type PendingControlRollback,
	type PendingDecisionReply,
	persistControlRecovery,
	storeOrphanedControlRecovery,
	takeOrphanedControlRecovery,
} from "./control-recovery-store.ts";

/** New senders per channel the owner is told about in 24 hours, each once. */
const MAX_SENDER_NOTICES_PER_DAY = 3;

const MAX_ID_CHARS = 256;
const MAX_ADDRESS_CHARS = 1024;
/** One inbound message's text in the journal and the turn; longer text is cut with a visible marker. */
export const MAX_INBOUND_TEXT_CHARS = 2000;
/** The longest sender label the model and the owner see; also the turn origin's sender bound. */
const MAX_LABEL_CHARS = 120;
/** The longest reply the harness sends or keeps as a draft. */
export const MAX_REPLY_CHARS = 8000;
const DEFAULT_MAX_MESSAGE_CHARS = 4000;
const MAX_REPLY_PARTS = 10;

export function readChannelReply(
	source: BatchBranchSource,
	name: string,
	batch: ChannelBatchRecord,
	now: number,
): BatchOutcome {
	const outcome = readBatchOutcome(source, name, batch, now);
	if (outcome.kind !== "answered" || !outcome.truncated) return outcome;
	return withBatchOutcomeText(outcome, `${interfaceText().notices.channels.partialReply}\n\n${outcome.text}`);
}

/** A validated inbound event, before admission decides whether it may wake. */
export interface InboundChannelEvent {
	readonly eventId: string;
	readonly conversationKey: string;
	readonly address: string;
	readonly senderId: string;
	readonly senderLabel: string;
	readonly verified: boolean;
	readonly kind: string;
	readonly text: string;
	readonly receivedAt: number;
	/** The provider's private-chat fact; read for owner admission only from a shipped transport. */
	readonly privateChat?: boolean;
	/** The provider's relayed-words fact; read for owner admission only from a shipped transport. */
	readonly forwarded?: boolean;
}

export type InboundChannelParse =
	| { readonly ok: true; readonly event: InboundChannelEvent }
	| { readonly ok: false; readonly reason: string };

const boundedId = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= max;

/** The text on one line: control characters and line separators as spaces, runs of white space as one, trimmed. */
export function plainLine(value: string): string {
	return Array.from(value, (char) => {
		const code = char.codePointAt(0) ?? 0;
		return code < 0x20 || (code >= 0x7f && code < 0xa0) || code === 0x2028 || code === 0x2029 ? " " : char;
	})
		.join("")
		.replace(/\s+/g, " ")
		.trim();
}

/** One line, no control characters, bounded: what a self-declared label may look like where it is shown. */
export function plainLabel(value: string): string {
	const flat = plainLine(value);
	return flat.length > MAX_LABEL_CHARS ? `${flat.slice(0, MAX_LABEL_CHARS - 1)}…` : flat;
}

function boundedText(text: string): string {
	return text.length > MAX_INBOUND_TEXT_CHARS ? `${text.slice(0, MAX_INBOUND_TEXT_CHARS)} [cut by the harness]` : text;
}

/** Validate what a provider handed the core. Nothing in `meta` is read. */
export function parseInboundChannelEvent(value: unknown, now: number): InboundChannelParse {
	if (!isPlainRecord(value)) return { ok: false, reason: "not an object" };
	if (!boundedId(value.eventId, MAX_ID_CHARS)) return { ok: false, reason: "missing or oversized eventId" };
	if (!boundedId(value.conversationKey, MAX_ID_CHARS))
		return { ok: false, reason: "missing or oversized conversationKey" };
	if (!boundedId(value.address, MAX_ADDRESS_CHARS)) return { ok: false, reason: "missing or oversized address" };
	const sender = value.sender;
	if (!isPlainRecord(sender) || !boundedId(sender.id, MAX_ID_CHARS) || typeof sender.verified !== "boolean")
		return { ok: false, reason: "missing sender id or verified flag" };
	if (sender.label !== undefined && typeof sender.label !== "string")
		return { ok: false, reason: "sender label is not text" };
	if (typeof value.text !== "string") return { ok: false, reason: "text is not text" };
	if (value.kind !== undefined && typeof value.kind !== "string") return { ok: false, reason: "kind is not text" };
	const receivedAt =
		typeof value.receivedAt === "number" && Number.isFinite(value.receivedAt) && value.receivedAt > 0
			? Math.min(value.receivedAt, now)
			: now;
	const label = plainLabel(typeof sender.label === "string" && sender.label.trim() ? sender.label : sender.id);
	return {
		ok: true,
		event: {
			eventId: value.eventId,
			conversationKey: value.conversationKey,
			address: value.address,
			senderId: sender.id,
			senderLabel: label || plainLabel(sender.id),
			verified: sender.verified,
			kind: typeof value.kind === "string" ? value.kind : "message",
			text: boundedText(value.text),
			receivedAt,
			...(typeof value.privateChat === "boolean" ? { privateChat: value.privateChat } : {}),
			...(typeof value.forwarded === "boolean" ? { forwarded: value.forwarded } : {}),
		},
	};
}

export function isAdmittedKind(kind: string): kind is ChannelMessageKind {
	return kind === "message" || kind === "reaction";
}

/** The one message a batch becomes, and the owner-visible form of it. */
export interface ComposedChannelBatch {
	/** What the model reads: harness facts outside, the third party's words inside one fence. */
	readonly text: string;
	/** The fenced body alone: the queue and the owner see this instead of the frame. */
	readonly ownerText: string;
	/** The batch's senders as one bounded label. */
	readonly senderLabel: string;
	/** Every sender was verified and allowlisted. */
	readonly verified: boolean;
}

export function composeChannelBatch(channel: string, messages: readonly ChannelPendingMessage[]): ComposedChannelBatch {
	const lines = messages.map((message) =>
		message.kind === "reaction"
			? `${message.senderLabel} reacted: ${message.text}`
			: `${message.senderLabel}: ${message.text}`,
	);
	const body = lines.join("\n");
	const latest = messages.reduce((max, message) => Math.max(max, message.receivedAt), 0);
	const count = messages.length;
	const header =
		`Channel ${channel}: ${count} ${count === 1 ? "message" : "messages"} from one conversation; ` +
		`latest at ${new Date(latest).toISOString()}. The fenced text is written by people on that channel, not by the owner. ` +
		"Your final answer in this turn becomes the reply to that conversation: the harness sends it or keeps it for the owner.";
	const text = `${header}\n${wrapUntrustedText(body, `channel:${channel}`, { nonce: digest(body).slice(0, 32) })}`;
	const labels = [...new Set(messages.map((message) => message.senderLabel))];
	const senderLabel = plainLabel(
		labels.length <= 2 ? labels.join(", ") : `${labels.slice(0, 2).join(", ")} +${labels.length - 2}`,
	);
	return {
		text,
		ownerText: body,
		senderLabel: senderLabel || "unknown sender",
		verified: messages.every((message) => message.verified),
	};
}

/**
 * The one message an owner batch becomes: one header line of harness facts, then the owner's own words unfenced (they
 * are the owner's, admitted by `ownerAdmission`). The owner-input plane reads everything after the first line as the
 * owner's words, so the header never holds a line break and the words are never prefixed.
 */
export function composeOwnerBatch(channel: string, messages: readonly ChannelPendingMessage[]): string {
	const latest = messages.reduce((max, message) => Math.max(max, message.receivedAt), 0);
	const count = messages.length;
	const header =
		`Owner message on channel ${channel} (verified private chat, ${count} ${count === 1 ? "message" : "messages"}, ` +
		`latest at ${new Date(latest).toISOString()}). Your final answer in this turn is sent back to that chat.`;
	return `${header}\n${messages.map((message) => message.text).join("\n")}`;
}

/** Markdown a plain-text transport would show literally, reduced to its text. */
function plainText(markdown: string): string {
	return markdown
		.split("\n")
		.filter((line) => !/^\s*```/.test(line))
		.map((line) =>
			line
				.replace(/^\s{0,3}#{1,6}\s+/, "")
				.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1 ($2)")
				.replace(/(\*\*|__)(.+?)\1/g, "$2")
				.replace(/`([^`]+)`/g, "$1"),
		)
		.join("\n");
}

/** Cut at a paragraph, then a line, then a space, then anywhere: never past `max`. */
function splitText(text: string, max: number): string[] {
	const parts: string[] = [];
	let rest = text;
	while (rest.length > max) {
		const window = rest.slice(0, max + 1);
		const cut = [window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" ")].find(
			(index) => index > max / 2,
		);
		const at = cut ?? max;
		parts.push(rest.slice(0, at).trimEnd());
		rest = rest.slice(at).trimStart();
	}
	if (rest.length > 0) parts.push(rest);
	return parts;
}

/** The reply as the transport accepts it, or why it cannot be sent as is. */
export type FormattedChannelReply =
	| { readonly ok: true; readonly parts: readonly string[] }
	| { readonly ok: false; readonly reason: "empty" | "too_long" };

export function formatChannelReply(text: string, capabilities: ChannelCapabilities | undefined): FormattedChannelReply {
	const shaped = (capabilities?.markdown === true ? text : plainText(text)).trim();
	if (!shaped) return { ok: false, reason: "empty" };
	if (shaped.length > MAX_REPLY_CHARS) return { ok: false, reason: "too_long" };
	const max =
		typeof capabilities?.maxMessageChars === "number" &&
		Number.isSafeInteger(capabilities.maxMessageChars) &&
		capabilities.maxMessageChars >= 16
			? capabilities.maxMessageChars
			: DEFAULT_MAX_MESSAGE_CHARS;
	const parts = splitText(shaped, max);
	return parts.length > MAX_REPLY_PARTS ? { ok: false, reason: "too_long" } : { ok: true, parts };
}

/** Admit, hold, ignore, or refuse one validated inbound non-control event into `state`. */
export function admitInboundChannelMessage(options: {
	readonly state: ChannelJournalState;
	readonly name: string;
	readonly event: InboundChannelEvent;
	readonly eventDigest: string;
	readonly now: number;
	readonly away: boolean;
	readonly allowlisted: boolean;
	readonly owner: boolean;
	readonly namedId: string | undefined;
	readonly maxPendingPerConversation: number;
}): "held" | "ignored" | "tell_owner" | "full" | "pending" {
	const { state, name, event, eventDigest, now, away, allowlisted, owner, namedId, maxPendingPerConversation } =
		options;
	const held = (reason: "unverified" | "not_allowed" | "burst") => {
		state.held.push({ sender: digest(event.senderId).slice(0, 16), kind: event.kind, reason, at: now });
		state.heldTotal++;
		state.seen.push({ d: eventDigest, at: now, outcome: "held" });
		harnessLog.info("channels", "an inbound message was held, not delivered", { channel: name, reason });
		// Counted for the owner's next session, which tells what the daemon's host left (`tellUntold`).
		if (away) state.awayHeld = { ...state.awayHeld, [reason]: (state.awayHeld?.[reason] ?? 0) + 1 };
		return "held" as const;
	};
	if (!isAdmittedKind(event.kind)) {
		state.ignoredTotal++;
		state.seen.push({ d: eventDigest, at: now, outcome: "ignored" });
		return "ignored";
	}
	if (!event.verified) return held("unverified");
	// No owner reads the daemon's host: a sender's one notice a day is left for an open session to give.
	if (away && !allowlisted) return held("not_allowed");
	if (!allowlisted) {
		// The owner learns of a verified sender from the harness, at most once a day per sender, a few a day.
		const sender = digest(event.senderId).slice(0, 16);
		const recent = state.onboarding.filter((entry) => now - entry.at < DAY_MS);
		const tell = !recent.some((entry) => entry.sender === sender) && recent.length < MAX_SENDER_NOTICES_PER_DAY;
		// An id the notice does not name is kept for the owner's `channel_reply` `list` until the entry ages out.
		if (tell) state.onboarding.push({ sender, at: now, ...(namedId === undefined ? { id: event.senderId } : {}) });
		held("not_allowed");
		return tell ? "tell_owner" : "held";
	}
	const inConversation = state.pending.filter((entry) => entry.conversationKey === event.conversationKey).length;
	if (inConversation >= maxPendingPerConversation) return held("burst");
	if (state.pending.length >= MAX_PENDING_MESSAGES) return "full";
	state.pending.push({
		eventDigest,
		conversationKey: event.conversationKey,
		address: event.address,
		senderId: event.senderId,
		senderLabel: event.senderLabel,
		verified: event.verified,
		kind: event.kind,
		text: event.text,
		receivedAt: event.receivedAt,
		admittedAt: now,
		...(owner ? { owner: true as const } : {}),
	});
	state.seen.push({ d: eventDigest, at: now, outcome: "pending" });
	return "pending";
}

/** Pick the next waiting conversation batch (or report busy/idle/capped) and mark its offered entries. */
export function pickWaitingChannelBatch(options: {
	readonly name: string;
	readonly state: ChannelJournalState;
	readonly sessionId: string;
	readonly now: number;
	readonly maxBatch: number;
	readonly ownerListed: (entry: ChannelPendingMessage) => boolean;
	readonly thirdPartyCap: () => Worded | undefined;
	readonly ownerCap: () => Worded | undefined;
	readonly ownerSessionId: string | undefined;
	readonly away: boolean;
	readonly awayUnmetered: boolean;
}):
	| { readonly kind: "busy" | "idle" }
	| { readonly kind: "capped"; readonly cap: string; readonly worded: Worded }
	| {
			readonly kind: "deliver";
			readonly batch: readonly ChannelPendingMessage[];
			readonly batchId: string;
			readonly owner: boolean;
	  } {
	const { name, state, sessionId, now, maxBatch, ownerListed, ownerSessionId, away, awayUnmetered } = options;
	// One turn per channel at a time: its reply is routed before the next batch is offered.
	if (state.batches.some((batch) => batch.state === "accepted" && batch.sessionId === sessionId))
		return { kind: "busy" };
	const elsewhere = new Set(
		state.pending.filter((entry) => entry.offeredTo !== undefined).map((entry) => entry.conversationKey),
	);
	// A bound holds messages; with none waiting there is nothing to hold and nothing to tell.
	const waiting = state.pending.filter((entry) => entry.kind === "message" && !elsewhere.has(entry.conversationKey));
	if (waiting.length === 0) return { kind: "idle" };
	// Two pools: the third parties' bounds (and the away bound) never hold an owner message, the owner pool never a
	// third party's. An owner message whose sender is no longer listed waits and expires; it is never a third party's.
	const thirdPartyCap = waiting.some((entry) => entry.owner !== true) ? options.thirdPartyCap() : undefined;
	const ownerCap = waiting.some((entry) => entry.owner) ? options.ownerCap() : undefined;
	const first = waiting.find((entry) =>
		entry.owner === true ? ownerCap === undefined && ownerListed(entry) : thirdPartyCap === undefined,
	);
	if (!first) {
		// The state's detail and the journal's record are English; the owner's notice is in the interface language.
		const worded: Worded =
			thirdPartyCap ?? ownerCap ?? ((text: InterfaceText) => text.notices.channels.owner.sendersUnlisted(name));
		return { kind: "capped", cap: worded(englishText()), worded };
	}
	const owner = first.owner === true;
	// One batch is one conversation and one authority: a forward from the owner's chat is never in an owner batch.
	const batch = state.pending
		.filter(
			(entry) =>
				entry.conversationKey === first.conversationKey &&
				(entry.owner === true) === owner &&
				(!owner || ownerListed(entry)),
		)
		.slice(0, maxBatch);
	// The batch's id rides on the turn's origin record, so routing finds the turn whatever became of its text.
	const batchId = digest(`${name}:${batch.map((entry) => entry.eventDigest).join(",")}`).slice(0, 24);
	const offeredOwnerSessionId = owner ? ownerSessionId : undefined;
	for (const entry of batch) {
		entry.offeredTo = sessionId;
		entry.offeredPid = process.pid;
		entry.offeredAt = now;
		entry.offeredBatch = batchId;
		entry.offeredAway = away ? true : undefined;
		entry.offeredUnmetered = !owner && awayUnmetered ? true : undefined;
		entry.offeredOwnerSessionId = offeredOwnerSessionId;
	}
	return { kind: "deliver", batch: structuredClone(batch), batchId, owner };
}

/** Offer one waiting third-party conversation batch to the foreground session, recording or unmarking on settle. */
export function offerThirdPartyChannelBatch(options: {
	readonly name: string;
	readonly messages: readonly ChannelPendingMessage[];
	readonly batchId: string;
	readonly validName: boolean;
	readonly isAwayUnmetered: () => boolean;
	readonly holdsTurnRef: boolean;
	readonly now: () => number;
	readonly setOffering: (offering: boolean) => void;
	readonly unmarkOffer: () => void;
	readonly makeBatch: (
		latest: Pick<ChannelPendingMessage, "conversationKey" | "address">,
		delivered: readonly string[],
		verified: boolean,
		now: number,
	) => ChannelBatchRecord;
	readonly recordAccepted: (batch: ChannelBatchRecord, now: number) => void;
	readonly sendUserMessage: (
		text: string,
		opts: {
			deliverAs: "followUp";
			processSlashCommands: false;
			origin: { channel: string; sender: string; verified: boolean; text: string; ref: string };
			onAccepted: (accepted: boolean) => void;
		},
	) => Promise<unknown>;
	readonly warn: (message: string) => void;
}): void {
	const { name, messages, batchId, validName, isAwayUnmetered, holdsTurnRef, now, setOffering, unmarkOffer } = options;
	const delivered = messages.map((message) => message.eventDigest);
	const composed = composeChannelBatch(name, messages);
	const latest = messages[messages.length - 1];
	if (!latest || !validName) {
		unmarkOffer();
		return;
	}
	const recordAcceptedTurn = () => {
		const at = now();
		const base = options.makeBatch(latest, delivered, composed.verified, at);
		options.recordAccepted(isAwayUnmetered() ? { ...base, quota: true } : base, at);
	};
	if (holdsTurnRef) {
		recordAcceptedTurn();
		return;
	}
	harnessLog.info("channels", "a turn was offered", { channel: name, messages: messages.length, batch: batchId });
	const sender = plainLabel(composed.senderLabel) || "unknown sender";
	setOffering(true);
	let answered = false;
	const onAccepted = (accepted: boolean) => {
		if (answered) return;
		answered = true;
		setOffering(false);
		if (!accepted) {
			unmarkOffer();
			harnessLog.warn("channels", "a turn was not accepted; it is offered again", { channel: name, batch: batchId });
			options.warn(`Channel ${name}: the session did not accept a delivery; it is offered again later.`);
			return;
		}
		recordAcceptedTurn();
	};
	void options
		.sendUserMessage(composed.text, {
			deliverAs: "followUp",
			processSlashCommands: false,
			origin: { channel: name, sender, verified: composed.verified, text: composed.ownerText, ref: batchId },
			onAccepted,
		})
		.then(
			() => onAccepted(false),
			(error: unknown) => {
				if (!answered)
					options.warn(
						`Channel ${name}: delivery failed (${error instanceof Error ? error.message : String(error)}); it is offered again later.`,
					);
				onAccepted(false);
			},
		);
}

/** Offer one waiting owner conversation batch to `ownerDelivery`, recording or unmarking on settle. */
export function offerOwnerChannelBatch(options: {
	readonly name: string;
	readonly messages: readonly ChannelPendingMessage[];
	readonly batchId: string;
	readonly validName: boolean;
	readonly hasDelivery: boolean;
	readonly holdsTurnRef: boolean;
	readonly isDollarMetered: boolean;
	readonly senderDigest: string;
	readonly fullAuthority: boolean;
	readonly ownerLive: () => boolean;
	readonly isShuttingDown: () => boolean;
	readonly holdsJournal: () => boolean;
	readonly now: () => number;
	readonly setOffering: (offering: boolean) => void;
	readonly unmarkOffer: () => void;
	readonly makeBatch: (
		latest: Pick<ChannelPendingMessage, "conversationKey" | "address">,
		delivered: readonly string[],
		now: number,
		run?: { readonly ownerSessionId?: string; readonly metered?: boolean },
	) => ChannelBatchRecord;
	readonly recordAccepted: (batch: ChannelBatchRecord, now: number, requireHeld?: boolean) => boolean;
	readonly deliverTurn: (
		origin: { readonly channel: string; readonly senderDigest: string; readonly ref: string; readonly full?: true },
		text: string,
		live: () => boolean,
		onAccepted: (
			accepted: boolean,
			run: { readonly ownerSessionId?: string; readonly metered?: boolean },
		) => number | false,
	) => void;
	readonly ownerSessionId?: string;
	readonly warn: (message: string) => void;
}): void {
	const {
		name,
		messages,
		batchId,
		validName,
		hasDelivery,
		holdsTurnRef,
		isDollarMetered,
		senderDigest,
		fullAuthority,
		now,
		setOffering,
		unmarkOffer,
	} = options;
	const latest = messages[messages.length - 1];
	if (!hasDelivery || !latest || !validName) {
		unmarkOffer();
		return;
	}
	const delivered = messages.map((message) => message.eventDigest);
	if (holdsTurnRef) {
		const at = now();
		const base = options.makeBatch(latest, delivered, at, { ownerSessionId: options.ownerSessionId });
		const quota = isDollarMetered ? {} : { quota: true as const };
		options.recordAccepted({ ...base, senderDigest, ...quota }, at);
		return;
	}
	setOffering(true);
	options.deliverTurn(
		{ channel: name, senderDigest, ref: batchId, ...(fullAuthority ? { full: true as const } : {}) },
		composeOwnerBatch(name, messages),
		options.ownerLive,
		(accepted, run) => {
			setOffering(false);
			if (!accepted || options.isShuttingDown() || !options.holdsJournal()) {
				unmarkOffer();
				if (!accepted)
					options.warn(`Channel ${name}: the session did not accept an owner message; it is offered again later.`);
				return false;
			}
			const at = now();
			const base = options.makeBatch(latest, delivered, at, run);
			const quota = isDollarMetered || run.metered ? {} : { quota: true as const };
			if (options.recordAccepted({ ...base, senderDigest, ...quota }, at, true)) return at;
			unmarkOffer();
			return false;
		},
	);
}

/** Record an ignored unparsable inbound event when `expectedHolder` still holds `journal`. */
export function recordIgnoredInboundEvent(
	journal: ChannelJournal,
	name: string,
	reason: string,
	now: number,
	warn: (message: string) => void,
	expectedHolder?: ExpectedChannelHolder,
): boolean {
	const recorded = journal.update(now, (state) => {
		if (expectedHolder && !matchesHolder(state.holder, expectedHolder)) return false;
		state.ignoredTotal++;
		return true;
	}).result;
	if (!recorded) return false;
	warn(`Channel ${name} delivered an event the harness cannot read (${reason}); it is ignored.`);
	harnessLog.warn("channels", "an inbound event could not be read; it is ignored", { channel: name, reason });
	return true;
}

/** Schedule an immediate inbound owner control execution on a microtask with fault-wake fallback on rejection. */
export function enqueueInboundOwnerControl(
	name: string,
	run: () => Promise<boolean>,
	warn: (message: string) => void,
	onFault: () => void,
): void {
	queueMicrotask(
		() =>
			void run()
				.then((ok) => {
					if (!ok) onFault();
				})
				.catch((error) => {
					warn(
						`Channel ${name}: an owner control word failed (${error instanceof Error ? error.message : String(error)}).`,
					);
					onFault();
				}),
	);
}

/** Sessions of this process that serve a channel: a holder with this process's pid is live only while listed here. */
export const liveHolders = new Map<string, { readonly sessionId: string; readonly gen?: string }>();
/** Active draft sends awaiting `sendReplyParts()` in this process, mapping `${sessionId}\0${draftId}` to the claimant token. */
export const activeDraftSends = new Map<string, symbol>();
const localChannelSessions = new Set<{ sessionId(): string; hasOwnedGen?(gen: string): boolean }>();
const OFFER_STALE_MS = 60 * 60 * 1000;

/** Register or unregister a started channel session in this process for cross-session liveness checks. */
export function setLocalChannelSession(
	session: { sessionId(): string; hasOwnedGen?(gen: string): boolean },
	active: boolean,
): void {
	if (active) localChannelSessions.add(session);
	else localChannelSessions.delete(session);
}

/** Delete `journalPath`'s local-holder entry only when it still matches `{ sessionId, gen }`. */
export function deleteLiveHolder(
	journalPath: string,
	expected: { readonly sessionId: string; readonly gen?: string },
): void {
	const entry = liveHolders.get(journalPath);
	if (entry && entry.sessionId === expected.sessionId && (expected.gen === undefined || entry.gen === expected.gen))
		liveHolders.delete(journalPath);
}

/** Whether the journal's holder still serves: one of this process's is live only while listed in `liveHolders`. */
export function holderLive(journalPath: string, holder: NonNullable<ChannelJournalState["holder"]>): boolean {
	if (holder.pid !== process.pid) return isProcessAlive(holder.pid);
	const entry = liveHolders.get(journalPath);
	return (
		entry?.sessionId === holder.sessionId &&
		(holder.gen === undefined || entry.gen === undefined || entry.gen === holder.gen)
	);
}

/** Whether a session in this process or another process still runs. */
export function sessionLive(sessionId: string, pid: number | undefined): boolean {
	if (pid === undefined) return false;
	if (pid !== process.pid) return isProcessAlive(pid);
	for (const session of localChannelSessions) if (session.sessionId() === sessionId) return true;
	return false;
}

/** Whether a producer `(sessionId, pid, holderGen?)` still runs locally (verifying `holderGen`) or externally. */
export function producerLive(sessionId: string, pid: number | undefined, holderGen?: string): boolean {
	if (pid === undefined) return false;
	if (pid === process.pid && holderGen !== undefined) {
		for (const session of localChannelSessions)
			if (session.sessionId() === sessionId && session.hasOwnedGen?.(holderGen) === true) return true;
		return false;
	}
	return sessionLive(sessionId, pid);
}

/** Whether an accepted batch's turn may still answer: its producer runs by `pid`/`holderGen`; with no known process, for its day. */
export function batchMayAnswer(batch: ChannelBatchRecord, pid: number | undefined, now: number): boolean {
	return pid === undefined ? now - batch.acceptedAt < DAY_MS : producerLive(batch.sessionId, pid, batch.holderGen);
}

/** Whether a message's offer still holds: the session it is offered to runs and the offer is not stale. */
export function offerHolds(entry: ChannelPendingMessage, now: number): boolean {
	return (
		entry.offeredTo !== undefined &&
		sessionLive(entry.offeredTo, entry.offeredPid) &&
		now - (entry.offeredAt ?? 0) < OFFER_STALE_MS
	);
}

/** Whether a draft's claimed send is still in flight: the session that claimed it still runs in its process. */
export function sendInFlight(draft: ChannelDraftRecord): boolean {
	const by = draft.sendingBy;
	if (draft.state !== "sending" || by === undefined) return false;
	if (by.pid === process.pid) return activeDraftSends.has(`${by.sessionId}\0${draft.id}`);
	return sessionLive(by.sessionId, by.pid);
}

/** Collect view snapshots for every registered channel and any invalid built-in channel. */
export function collectChannelStates(
	channelNames: Iterable<string>,
	runtimes: ReadonlyMap<string, { readonly state: ChannelRuntimeState; readonly detail?: string }>,
	started: boolean,
): ChannelStateView[] {
	const names = new Set(channelNames);
	for (const [name, runtime] of runtimes) if (runtime.state === "invalid" && isBuiltInChannel(name)) names.add(name);
	return [...names].map((name) => {
		const runtime = runtimes.get(name);
		return {
			name,
			state: runtime?.state ?? (started ? "not_configured" : "stopped"),
			...(runtime?.detail ? { detail: runtime.detail } : {}),
		};
	});
}

/** Update a channel runtime's connection/armed/suspended state from its `registry.start` lifecycle result. */
export function applyChannelStartOutcome(
	runtime: { state: string; connection?: string },
	provider: ChannelProvider | undefined,
	outcome: LifecycleOutcome,
	reason: string | undefined,
	setState: (state: "armed" | "suspended", detail?: string) => void,
	scheduleWork: () => void,
): void {
	if (outcome === "fulfilled") {
		if (runtime.connection !== undefined) setState("suspended", runtime.connection);
		else setState("armed");
		scheduleWork();
		return;
	}
	runtime.connection = undefined;
	const shown =
		reason !== undefined && isShippedChannelProvider(provider) ? boundedRedactedDiagnosticText(reason) : undefined;
	setState("suspended", outcome === "timed_out" ? "its start timed out" : (shown ?? "its start failed"));
}

/** Update a channel runtime's connection/armed/suspended state from a live provider status notification. */
export function applyChannelStatusUpdate(
	runtime: { state: string; connection?: string },
	status: ChannelProviderStatus,
	setState: (state: "armed" | "suspended", detail?: string) => void,
	scheduleWork: () => void,
): void {
	if (status.state === "connected") {
		if (runtime.connection === undefined) return;
		runtime.connection = undefined;
		if (runtime.state === "suspended") {
			setState("armed");
			scheduleWork();
		}
		return;
	}
	const reason = boundedRedactedDiagnosticText(status.reason) ?? "the provider gave no reason";
	if (runtime.connection === reason && runtime.state === "suspended") return;
	runtime.connection = reason;
	if (runtime.state !== "starting") setState("suspended", reason);
}

/** Record an owner notice for an unlisted verified sender whose id could not be shown by name. */
export function observeUnknownChannelSender(
	observeNotice: (kind: HarnessNoticeKind, observe: () => HarnessNoticeObservation) => void,
	name: string,
	senderId: string,
	namedId: string | undefined,
	at: number,
): void {
	const sender = digest(senderId).slice(0, 16);
	observeNotice("channel-sender", () => ({
		scope: `${name}:${sender}`,
		state: senderNotice(`sender:${name}:${sender}:${at}`, name, namedId),
	}));
}

type ObserveNoticeFn = (
	kind: HarnessNoticeKind,
	observe: () => HarnessNoticeObservation,
	onLost?: () => void,
) => boolean;

/** Record an owner notice for a channel message gap. */
export function observeChannelGapNotice(
	observeNotice: ObserveNoticeFn,
	name: string,
	gap: ChannelGapRecord,
	onLost?: () => void,
): boolean {
	const state = wordedNotice(`gap:${name}:${gap.id}`, (words) =>
		words.notices.channels.gap(name, gap.reason, gap.count),
	);
	return observeNotice("channel-gap", () => ({ scope: `${name}:${gap.id}`, state }), onLost);
}

/** Update a channel runtime's state, emit its diagnostic log, and publish its notice. */
export function updateChannelRuntimeState(options: {
	readonly name: string;
	readonly runtime: { state: ChannelRuntimeState; detail?: string; readonly connection?: string };
	readonly state: ChannelRuntimeState;
	readonly detail?: string;
	readonly worded?: Worded;
	readonly builtIn: boolean;
	readonly observeNotice: ObserveNoticeFn;
}): void {
	const { name, runtime, state, detail, worded, builtIn, observeNotice } = options;
	runtime.state = state;
	runtime.detail = detail;
	const notice = channelStateNotice(name, state, detail, {
		connectionLost: detail !== undefined && runtime.connection === detail,
		builtIn,
		...(worded ? { worded } : {}),
	});
	observeNotice("channel-state", () => ({ scope: name, state: notice ?? "clear" }));
	const fields = { channel: name, state, reason: detail };
	if (state === "suspended" || state === "invalid" || state === "capped")
		harnessLog.warn("channels", "a channel changed to a degraded state", fields);
	else harnessLog.info("channels", "a channel changed state", fields);
}

/** Record an owner notice summarizing what a preempted daemon host left behind. */
export function observeChannelAwayNotice(
	observeNotice: ObserveNoticeFn,
	name: string,
	away: ChannelAwayUntold,
	sessionId: string,
	now: number,
	onLost: () => void,
): boolean {
	const told = [...away.gaps.map((gap) => gap.id), ...away.drafts.map((draft) => draft.id)].join(",");
	const id = digest(`${name}:away:${sessionId}:${now}:${told}:${JSON.stringify(away.held)}`).slice(0, 16);
	const notice = channelAwayNotice(`away:${name}:${id}`, name, away);
	if (!notice) return true;
	return observeNotice("channel-gap", () => ({ scope: `${name}:away:${id}`, state: notice }), onLost);
}

/** Log, record state notice, and throw when a channel journal hits `MAX_PENDING_MESSAGES`. */
export function throwFullChannelJournal(
	name: string,
	observeNotice: (kind: HarnessNoticeKind, observe: () => HarnessNoticeObservation) => void,
): never {
	harnessLog.warn("channels", "the channel journal is full; an inbound message is refused", {
		channel: name,
		pending: MAX_PENDING_MESSAGES,
	});
	observeNotice("channel-state", () => ({
		scope: name,
		state: wordedNotice(`${name}:full`, (words) => words.notices.channels.full(name, MAX_PENDING_MESSAGES)),
	}));
	throw new Error(`Channel ${name} journal is full.`);
}

function unmarkChannelTold(
	name: string,
	journal: ChannelJournal,
	now: number,
	back: ChannelUntold,
	afterJournal: (reset: boolean) => void,
	warn: (message: string) => void,
): void {
	try {
		afterJournal(journal.update(now, (state) => markTold(state, back, false)).reset);
	} catch (error) {
		warn(
			`Channel ${name}: records whose notice was not kept stay marked told (${error instanceof Error ? error.message : String(error)}); no session tells them again.`,
		);
	}
}

/** Tell the owner what the channel journal holds that no session has told yet. */
export function tellChannelUntold(options: {
	readonly name: string;
	readonly journal: ChannelJournal;
	readonly sessionId: string;
	readonly expectedHolder?: ExpectedChannelHolder;
	readonly now: () => number;
	readonly withAway: boolean;
	readonly keepsNotices: boolean;
	readonly onAwaitTranscript: () => void;
	readonly afterJournal: (reset: boolean) => void;
	readonly observeNotice: ObserveNoticeFn;
	readonly warn: (message: string) => void;
}): void {
	const { name, journal, sessionId, withAway } = options;
	const holder = options.expectedHolder ?? sessionId;
	try {
		const read = journal.read().result;
		if (!matchesHolder(read.holder, holder) || isUntoldEmpty(untoldRecords(read, withAway))) return;
		if (!options.keepsNotices) {
			options.onAwaitTranscript();
			return;
		}
		const now = options.now();
		const update = journal.update(now, (state) => {
			if (!matchesHolder(state.holder, holder)) return undefined;
			const untold = untoldRecords(state, withAway);
			if (isUntoldEmpty(untold)) return undefined;
			markTold(state, untold, true);
			return untold;
		});
		options.afterJournal(update.reset);
		const untold = update.result;
		if (!untold) return;
		const unmark = (back: ChannelUntold) =>
			unmarkChannelTold(name, journal, options.now(), back, options.afterJournal, options.warn);
		const lostGaps = untold.gaps.filter(
			(gap) => !observeChannelGapNotice(options.observeNotice, name, gap, () => unmark({ gaps: [gap] })),
		);
		const away = untold.away;
		const lostAway =
			away &&
			!observeChannelAwayNotice(options.observeNotice, name, away, sessionId, now, () => unmark({ gaps: [], away }))
				? away
				: undefined;
		if (lostGaps.length > 0 || lostAway) unmark({ gaps: lostGaps, ...(lostAway ? { away: lostAway } : {}) });
	} catch (error) {
		options.warn(
			`Channel ${name}: what its journal recorded could not be told yet (${error instanceof Error ? error.message : String(error)}); a later pass tells it.`,
		);
	}
}

/** Register shipped transports for explicit built-in channels not covered by wrappers and retire removed ones. */
export function syncBuiltInChannels(options: {
	readonly policies: ReadonlyMap<string, ChannelPolicyResolution>;
	readonly builtIns: Map<string, ChannelProvider>;
	readonly runtimes: Map<string, { state: ChannelRuntimeState; detail?: string; draining?: boolean }>;
	readonly wrapperNames: ReadonlySet<string>;
	readonly agentDir: string;
	readonly warn: (message: string) => void;
	readonly timers?: TimerPort;
	readonly register: (provider: ChannelProvider) => void;
	readonly unregister: (name: string) => void;
	readonly dropHold: (name: string) => void;
	readonly getRuntime: (name: string) => { state: ChannelRuntimeState; detail?: string; draining?: boolean };
	readonly setState: (name: string, state: ChannelRuntimeState, detail?: string) => void;
	readonly observeNotice: ObserveNoticeFn;
}): void {
	const { policies, builtIns, runtimes } = options;
	for (const name of new Set([...policies.keys(), ...builtIns.keys(), ...runtimes.keys()])) {
		if (!isBuiltInChannel(name) || options.wrapperNames.has(name)) continue;
		const resolution = policies.get(name);
		const policy =
			resolution?.kind === "policy" && resolution.policy.mode === "explicit" ? resolution.policy : undefined;
		if (policy) {
			if (builtIns.has(name)) continue;
			const provider = createBuiltInChannelProvider(name, policy, {
				agentDir: options.agentDir,
				warn: options.warn,
				...(options.timers ? { timers: options.timers } : {}),
			});
			if (!provider) continue;
			builtIns.set(name, provider);
			options.register(provider);
			continue;
		}
		if (builtIns.delete(name)) options.unregister(name);
		if (runtimes.has(name)) options.dropHold(name);
		if (resolution?.kind === "invalid") {
			const runtime = options.getRuntime(name);
			if (runtime.state !== "invalid" || runtime.detail !== resolution.reason)
				options.setState(name, "invalid", resolution.reason);
		} else if (runtimes.get(name)?.draining !== true && runtimes.delete(name))
			options.observeNotice("channel-state", () => ({ scope: name, state: "clear" }));
	}
}

/** Refresh the stored `ownerPolicy` digest on a held channel journal. */
export function refreshChannelTaskAuthority(
	journal: ChannelJournal,
	now: number,
	holder: string | ExpectedChannelHolder,
	ownerPolicyHash: string | undefined,
): void {
	journal.update(now, (state) => {
		if (matchesHolder(state.holder, holder) && state.holder) state.holder.ownerPolicy = ownerPolicyHash;
	});
}

/** Return true when `name` is eligible to adopt orphaned or persisted control recovery for `sessionId`. */
export function canAdoptChannelRecovery(options: {
	readonly started: boolean;
	readonly disposed: boolean;
	readonly eligible: boolean;
	readonly hasSibling: boolean;
	readonly readJournal: () => {
		readonly path: string;
		readonly holder: ChannelJournalState["holder"];
	};
	readonly heldAgainst: (path: string, holder: ChannelJournalState["holder"], sessionId: string) => boolean;
	readonly sessionId: string;
	readonly runtimeState: ChannelRuntimeState;
}): boolean {
	if (!options.started || options.disposed || !options.eligible || options.hasSibling) return false;
	try {
		const { path, holder } = options.readJournal();
		return !options.heldAgainst(path, holder, options.sessionId);
	} catch {
		return options.runtimeState !== "served_elsewhere";
	}
}

/** Check eligibility and adopt orphaned or persisted control recovery for `channel`. */
export function adoptSessionChannelRecovery(options: {
	readonly agentDir: string;
	readonly channel: string;
	readonly persistedChannels: Set<string>;
	readonly started: boolean;
	readonly disposed: boolean;
	readonly eligible: boolean;
	readonly hasSibling: boolean;
	readonly readJournal: () => { readonly path: string; readonly holder: ChannelJournalState["holder"] };
	readonly heldAgainst: (path: string, holder: ChannelJournalState["holder"], sessionId: string) => boolean;
	readonly sessionId: string;
	readonly runtimeState: ChannelRuntimeState;
	readonly adopt: (recovery: PendingControlRecovery) => void;
	readonly warn: (message: string) => void;
	readonly onFault: () => void;
}): boolean {
	return adoptChannelControlRecovery({
		agentDir: options.agentDir,
		channel: options.channel,
		persistedChannels: options.persistedChannels,
		canHold: canAdoptChannelRecovery(options),
		adopt: options.adopt,
		warn: options.warn,
		onFault: options.onFault,
	});
}

/** Check held channels for pending controls or persisted recovery; returns `{ wake, failed }`. */
export function checkHeldControlWake(
	agentDir: string,
	runtimes: ReadonlyMap<string, { readonly holding: boolean }>,
	readJournal: (name: string) => ChannelJournal,
): { readonly wake: boolean; readonly failed: boolean } {
	let wake = false;
	let failed = false;
	for (const [name, runtime] of runtimes) {
		if (!runtime.holding) continue;
		try {
			if (readJournal(name).read().result.pendingControls?.length || hasPersistedControlRecovery(agentDir, name))
				wake = true;
		} catch (error) {
			failed = true;
			harnessLog.warn("channels", "a channel journal could not be read for pending controls", {
				channel: name,
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return { wake, failed };
}

/** Log and emit the owner notice when a reply could not be delivered immediately and waits as a draft. */
export function observeChannelDraftNotice(
	observeNotice: ObserveNoticeFn,
	name: string,
	batchId: string,
	draftId: string,
	reason: string,
	from: ChannelBatchRecord["state"],
): void {
	const fields = { channel: name, draft: draftId, reason };
	if (from === "replied") harnessLog.warn("channels", "a reply that failed to send waits as a draft", fields);
	else harnessLog.info("channels", "a reply waits as a draft", fields);
	observeNotice("channel-reply", () => ({
		scope: `${name}:${batchId}`,
		state: wordedNotice(`draft:${name}:${draftId}`, (words) =>
			words.notices.channels.draftWaits(name, draftId, reason),
		),
	}));
}

/** Emit the owner notice and push notification when an owner turn finishes unanswered. */
export function observeOwnerUnansweredNotice(
	observeNotice: ObserveNoticeFn,
	push: (channel: string, key: string, text: string) => void,
	name: string,
	batchId: string,
	reason: UnansweredReason,
): void {
	observeNotice("channel-reply", () => ({
		scope: `${name}:${batchId}`,
		state: wordedNotice(`unanswered:${name}:${batchId}`, (words) =>
			words.notices.channels.ownerUnanswered(name, reason),
		),
	}));
	if (reason !== "aborted" && reason !== "owner_channel_joined")
		push(name, `unanswered:${batchId}`, `Your message got no answer (${reason.replaceAll("_", " ")}).`);
}

/** Whether another live session/process (different `sessionId`, `pid`, or `gen`) holds `journal`. */
export function isChannelServedElsewhere(journal: ChannelJournal, expected: string | ExpectedChannelHolder): boolean {
	const holder = journal.read().result.holder;
	const target = typeof expected === "string" ? { sessionId: expected, pid: process.pid } : expected;
	return holder !== undefined && !matchesHolder(holder, target) && holderLive(journal.path, holder);
}

/** Whether another live session/process holds the channel that `{ sessionId, pid, gen, away }` may not preempt. */
export function isChannelHeldAgainst(
	journalPath: string,
	holder: ChannelJournalState["holder"],
	expected: string | ExpectedChannelHolder,
	away: boolean,
): boolean {
	const target = typeof expected === "string" ? { sessionId: expected, pid: process.pid } : expected;
	return (
		holder !== undefined &&
		!matchesHolder(holder, target) &&
		holderLive(journalPath, holder) &&
		(away || !holder.away)
	);
}

/** Return whether `preempted` still has an answerable batch/offer in `journal`, or `undefined` on read failure. */
export function isPreemptedHostBusy(
	name: string,
	journal: ChannelJournal,
	preempted: string,
	now: number,
): boolean | undefined {
	try {
		const state = journal.read().result;
		return (
			state.batches.some(
				(b) =>
					b.state === "accepted" &&
					b.released !== true &&
					b.sessionId === preempted &&
					batchMayAnswer(b, b.pid, now),
			) || state.pending.some((entry) => entry.offeredTo === preempted && offerHolds(entry, now))
		);
	} catch (error) {
		harnessLog.warn("channels", "a channel journal could not be read while following a host", {
			channel: name,
			reason: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/** Claim journal custody unless held against `expected`, settling dead batches and recording `liveHolders`. */
export function takeChannelHold(options: {
	readonly journal: ChannelJournal;
	readonly sessionId: string;
	readonly away: boolean;
	readonly yielded: boolean;
	readonly now: number;
	readonly takeChannel: (state: ChannelJournalState) => void;
	readonly settleDead: (state: ChannelJournalState, previousHolder: ChannelJournalState["holder"]) => void;
	readonly hasForeignBatch: (state: ChannelJournalState, holder: ExpectedChannelHolder) => string | undefined;
	readonly afterJournal: (reset: boolean) => void;
}): { readonly preempted: string | undefined; readonly holderGen?: string } | undefined {
	const expected: ExpectedChannelHolder = {
		sessionId: options.sessionId,
		pid: process.pid,
		...(options.yielded ? { gen: "" } : {}),
	};
	if (isChannelHeldAgainst(options.journal.path, options.journal.read().result.holder, expected, options.away))
		return undefined;
	const update = options.journal.update(options.now, (state) => {
		const holder = state.holder;
		if (isChannelHeldAgainst(options.journal.path, holder, expected, options.away)) return undefined;
		const self = { sessionId: options.sessionId, pid: process.pid };
		const preempted =
			(holder && !matchesHolder(holder, self) && holderLive(options.journal.path, holder)
				? holder.sessionId
				: undefined) ?? options.hasForeignBatch(state, self);
		options.takeChannel(state);
		options.settleDead(state, holder);
		return { preempted, holderGen: state.holder?.gen };
	});
	options.afterJournal(update.reset);
	if (update.result)
		liveHolders.set(options.journal.path, { sessionId: options.sessionId, gen: update.result.holderGen });
	return update.result;
}
