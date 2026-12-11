/**
 * The model-free control words of the owner channel: `approve <draft-id>`, `deny <draft-id>`, `status`, `stop`. An
 * owner-admitted message that is one of them, as a whole, is answered by the harness and never becomes a turn or reaches
 * a model (`SessionChannels.receive`). Each decision names exactly one held draft; what it may decide is checked here
 * against the draft view and the facts the channels core hands in, and recorded only through `OwnerDraftDecisions`.
 */

import { randomUUID } from "node:crypto";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import type { EdgeClass } from "../autonomy/edge-policy.ts";
import type { OrdinaryWorkStatusSnapshot } from "../autonomy-status/ordinary-work.ts";
import type { ChannelChoice, ChannelProvider } from "../gateways/channel-provider.ts";
import { type HarnessNoticeKind, type HarnessNoticeObservation, wordedNotice } from "../harness-notice.ts";
import { englishText, type InterfaceText } from "../language/interface-text.ts";
import { boundedRedactedDiagnosticText, hasMaskableSecretText } from "../security/secret-text.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import { isShippedChannelProvider } from "./built-in-providers.ts";
import {
	type ChannelBatchRecord,
	type ChannelDraftRecord,
	type ChannelJournal,
	type ChannelJournalState,
	type ChannelPendingOwnerControl,
	DAY_MS,
	digest,
	isDraftOpen,
} from "./channel-journal.ts";
import {
	applyPendingControlRollback,
	flushPendingControlRollbacks,
	flushPendingDecisionReplies,
	type InboundChannelEvent,
	type PendingControlRollback,
	type PendingDecisionReply,
} from "./channel-message.ts";
import {
	applyBatchSettlement,
	completeDeferredOwnerControl,
	peekNextDeferredOwnerControl,
	recordControlDecisionReply,
	sessionHoldsTurnRef,
} from "./channel-outbox-helpers.ts";
import {
	clearReplyPendingFence,
	dropStaleAcceptedApprovalBatch,
	type ExpectedChannelHolder,
	matchesHolder,
	settleDroppedApprovalWithRetry,
	upsertAcceptedApprovalBatch,
} from "./control-fence-store.ts";

export {
	applyPendingControlRollback,
	dropStaleAcceptedApprovalBatch,
	flushPendingControlRollbacks,
	flushPendingDecisionReplies,
	type PendingControlRollback,
	type PendingDecisionReply,
	upsertAcceptedApprovalBatch,
};

import type { ResolvedChannelPolicy } from "./channel-policy.ts";
import {
	attachChannelSendAuthorize,
	ChannelAuthorizationError,
	channelSendDisposition,
	isChannelSendPermanentUnsent,
} from "./channel-transport.ts";
import { listedOwnerDigests, ownerAuthority, ownerChannelWired } from "./owner-channel.ts";
import {
	isOwnerChannelRevocationEntry,
	type OwnerChannelControl,
	type OwnerChannelDelivery,
	type OwnerChannelOrigin,
	type OwnerControl,
	type OwnerDecisionBy,
	type OwnerDraftView,
	type OwnerQuotaAllowance,
	type OwnerWaitingView,
	type SessionChannelsOwnerDeps,
} from "./owner-channel-types.ts";
import { composeOwnerStatus, type Worded } from "./owner-notice-text.ts";

const DRAFT_ID = /^draft-[0-9a-f]{16}$/;
/** Drafts one `status` reply lists; the rest are counted. */
export const MAX_STATUS_DRAFTS = 10;

/** The control word the whole message is, trimmed and lower-cased; undefined for anything else. */
export function parseOwnerControl(text: string): OwnerControl | undefined {
	const words = text.trim().toLowerCase().split(/\s+/);
	if (words.length === 1 && (words[0] === "status" || words[0] === "stop")) return { kind: words[0] };
	if (words.length !== 2) return undefined;
	const [verb, draftId] = words;
	if ((verb === "approve" || verb === "deny") && draftId !== undefined && DRAFT_ID.test(draftId))
		return { kind: verb, draftId };
	return undefined;
}

/**
 * Whether the held draft came from an owner turn on this channel opened by `senderDigest`'s message: the only drafts
 * that identity may decide or see. `openerOf` names the sender digest of the owner batch a turn's ref recorded.
 */
export function draftInScope(
	view: OwnerDraftView,
	channel: string,
	senderDigest: string,
	openerOf: (ref: string) => string | undefined,
): boolean {
	const ref = view.origin.ref;
	return (
		view.origin.k === "owner-channel" &&
		view.origin.channel === channel &&
		ref !== undefined &&
		openerOf(ref) === senderDigest
	);
}

export function ownerBatchesByRef(batches: readonly ChannelBatchRecord[], onlyRef?: string) {
	const index = new Map<string, ChannelBatchRecord | undefined>();
	for (const batch of batches) {
		const ref = batch.id;
		if (onlyRef !== undefined && onlyRef !== ref) continue;
		index.set(ref, batch.owner === true && !index.has(ref) ? batch : undefined);
	}
	return index;
}

type OwnerStatusControl = Pick<OwnerChannelControl, "drafts" | "waiting" | "ordinaryWork">;

export function readOwnerControlStatus(
	session: { ownerControl?(): OwnerStatusControl | undefined },
	channel: string,
	journal: { readonly batches: readonly ChannelBatchRecord[]; readonly drafts: readonly ChannelDraftRecord[] },
	event: Pick<InboundChannelEvent, "address" | "conversationKey">,
	senderDigest: string,
) {
	let drafts: readonly OwnerDraftView[] = [];
	let calls: OwnerWaitingView | undefined;
	let ordinaryWork: OrdinaryWorkStatusSnapshot | undefined;
	let control: OwnerStatusControl | undefined;
	const batches = ownerBatchesByRef(journal.batches);
	const scopedBatch = (sessionId: string, ref: string): ChannelBatchRecord | undefined => {
		const batch = batches.get(ref);
		return batch?.allowlisted === true &&
			(batch.ownerSessionId ?? batch.sessionId) === sessionId &&
			batch.conversationKey === event.conversationKey &&
			batch.address === event.address &&
			batch.senderDigest === senderDigest
			? batch
			: undefined;
	};
	try {
		control = session.ownerControl?.();
		const openerOf = (ref: string) => batches.get(ref)?.senderDigest;
		drafts = (control?.drafts() ?? []).filter(
			(view) => view.state === "pending" && draftInScope(view, channel, senderDigest, openerOf),
		);
		calls = control?.waiting();
	} catch {
		// A failed session read may still leave individual status facts available.
	}
	try {
		ordinaryWork = control?.ordinaryWork?.(channel, (sessionId, ref) => scopedBatch(sessionId, ref) !== undefined);
	} catch {
		// The recovery ledger can be unavailable independently of draft and waiting-call status.
	}
	const sessionId = calls?.sessionId;
	const hasUnconfirmedReply =
		sessionId !== undefined &&
		journal.drafts.some(
			(draft) =>
				isDraftOpen(draft) &&
				draft.conversationKey === event.conversationKey &&
				draft.address === event.address &&
				scopedBatch(sessionId, draft.batchId)?.state === "drafted",
		);
	return { drafts, calls, ordinaryWork, hasUnconfirmedReply };
}

function headLine(view: OwnerDraftView, prefix = "Held for your decision"): string {
	const held = englishText().interactive.edgeOperation({ operation: view.toolName, purpose: view.purpose });
	return `${prefix}: ${held} (${classLabels(view, englishText())}), draft ${view.id}.`;
}

/** The phone presentation with the complete call fenced; undefined when the call has no complete rendering. */
function fencedPresentation(view: OwnerDraftView, prefix?: string): string | undefined {
	if (view.rendering === undefined) return undefined;
	return `${headLine(view, prefix)}\n${wrapUntrustedText(view.rendering, `held-call:${view.id}`, { nonce: digest(`${view.id}:${view.rendering}`).slice(0, 32) })}`;
}

/**
 * Whether the draft is released only at the terminal: a class the owner keeps there, no complete rendering, or a
 * rendering a push would refuse because it looks like it holds a secret (the phone never sees that call).
 */
export function terminalOnly(view: OwnerDraftView, terminalOnlyClasses: readonly EdgeClass[]): boolean {
	const fenced = fencedPresentation(view);
	return (
		fenced === undefined ||
		hasMaskableSecretText(fenced) ||
		view.classes.some((edgeClass) => terminalOnlyClasses.includes(edgeClass))
	);
}

/** The class labels a message names: the closed class names themselves, or `text`'s word for a call with none. */
export function classLabels(view: Pick<OwnerDraftView, "classes">, text: InterfaceText): string {
	return view.classes.length > 0 ? view.classes.join(", ") : text.notices.channels.owner.unclassified;
}

/**
 * The phone presentation of a held draft: its classes, id and complete rendering fenced as data, and the two words that
 * decide it; or, when the rendering is missing or a class is terminal-only, that it is released at the terminal.
 */
function draftPresentation(view: OwnerDraftView, terminalOnlyClasses: readonly EdgeClass[]): string {
	const fenced = fencedPresentation(view);
	if (fenced !== undefined && !terminalOnly(view, terminalOnlyClasses))
		return `${fenced}\nReply approve ${view.id} or deny ${view.id}.`;
	const why =
		fenced === undefined
			? "the complete call does not fit a phone message"
			: hasMaskableSecretText(fenced)
				? "the call looks like it holds a secret"
				: "its class is kept for the terminal";
	return `${headLine(view)} Release it at the terminal: ${why}.`;
}

/** A held draft as a phone is shown it: the presentation's words, and the one-tap answers under them. */
export interface DraftPresentation {
	readonly text: string;
	readonly choices: readonly ChannelChoice[];
}

/**
 * A held draft's presentation with its one-tap answers: the same two control words the text names, so a press is the
 * owner sending that word and is decided by the same rules. A draft released only at the terminal offers none.
 */
export function presentDraft(view: OwnerDraftView, terminalOnlyClasses: readonly EdgeClass[]): DraftPresentation {
	const decidable = !terminalOnly(view, terminalOnlyClasses);
	return {
		text: draftPresentation(view, terminalOnlyClasses),
		choices: decidable
			? [
					{ label: "Approve", reply: `approve ${view.id}` },
					{ label: "Deny", reply: `deny ${view.id}` },
				]
			: [],
	};
}

/**
 * The approval turn's text: deterministic, built only from the draft's harness rendering (fenced: the arguments are
 * model-written). It asks the model to repeat its own earlier held call unchanged; the fence shows what the owner
 * approved, never a call to build from it.
 */
export function approvalTurnText(channel: string, view: OwnerDraftView): string {
	const rendering = view.rendering ?? "";
	// A watch's check was held inside the call that arms the watch: that call is repeated, and its check is what is approved.
	const repeat = view.purpose
		? `Repeat your earlier ${view.purpose.parentToolName} call that arms watch "${view.purpose.watchId}", once, verbatim: the same tool and the same arguments, unchanged, and nothing else; the watch's check, the ${view.toolName} call below, is what was held, and the approval is spent arming it. Then answer in one line whether the watch was armed. `
		: `Repeat your earlier ${view.toolName} call that was held as this draft, once, verbatim: the same tool and the same arguments, unchanged, and nothing else; then answer in one line whether it ran. `;
	return (
		`Owner approval on channel ${channel}: the owner approved held draft ${view.id} (${view.toolName}; ${classLabels(view, englishText())}). ` +
		repeat +
		"The fence below shows what the owner approved, for reference only.\n" +
		wrapUntrustedText(rendering, `held-call:${view.id}`, { nonce: digest(`${view.id}:${rendering}`).slice(0, 32) })
	);
}

/** What `approve` and `deny` read besides the draft: facts the channels core decided. */
export interface OwnerDecisionFacts {
	readonly channel: string;
	readonly control: OwnerChannelControl | undefined;
	readonly by: OwnerDecisionBy;
	readonly terminalOnlyClasses: readonly EdgeClass[];
	/** The sender digest of the owner batch a turn's ref recorded (`draftInScope`). */
	openerOf(ref: string): string | undefined;
	/** When the draft's presentation was sent to the conversation this decision came from; undefined if never. */
	presentedAt(draftId: string): number | undefined;
	/** When the deciding message was received (the platform's time, never later than admission). */
	readonly receivedAt: number;
	/** Why no turn may start now (the owner pool at its bound, the emergency stop); undefined when one may. */
	turnRefusal(): string | undefined;
	/** An approval turn of this draft is still accepted (running); an ended one does not block a new approval. */
	approvalRunning(draftId: string): boolean;
}

/** The reply to a decision, and on `approved` the draft whose approval turn the channels core delivers. */
export interface OwnerDecisionResult {
	readonly reply: string;
	readonly approved?: OwnerDraftView;
	readonly decided?: "approved" | "denied";
}

function stateReply(id: string, state: OwnerDraftView["state"] | "absent" | "terminal-only"): string {
	switch (state) {
		case "absent":
			return `No held action ${id}.`;
		case "released":
			return `Draft ${id} was already released.`;
		case "terminal-only":
			return `Draft ${id} must be released at the terminal.`;
		case "denied":
			return `Draft ${id} is denied; it will not run.`;
		case "approved":
			return `Draft ${id} is already approved.`;
		case "pending":
			return `Draft ${id} is still held; nothing was decided.`;
		default:
			return `Draft ${id} is no longer held (${state}).`;
	}
}

/** Decide one draft by the owner's `approve` or `deny`; writes only through the decisions handle. */
export function decideOwnerDraft(control: OwnerControl, facts: OwnerDecisionFacts): OwnerDecisionResult {
	if (control.kind !== "approve" && control.kind !== "deny") return { reply: "" };
	const id = control.draftId;
	const handle = facts.control;
	if (!handle) return { reply: "This session cannot take decisions now; decide it at the terminal." };
	const view = handle.drafts().find((draft) => draft.id === id);
	if (!view || !draftInScope(view, facts.channel, facts.by.senderDigest, facts.openerOf))
		return { reply: stateReply(id, "absent") };
	if (control.kind === "deny") {
		// An approved draft may still be denied: the decisions side ends its approval.
		if (view.state !== "pending" && view.state !== "approved") return { reply: stateReply(id, view.state) };
		const result = handle.deny(id, facts.by);
		return result === "denied"
			? { reply: `Denied draft ${id}; it will not run.`, decided: "denied" }
			: { reply: stateReply(id, result) };
	}
	if (view.state !== "pending") return { reply: stateReply(id, view.state) };
	if (terminalOnly(view, facts.terminalOnlyClasses)) return { reply: stateReply(id, "terminal-only") };
	const presentedAt = facts.presentedAt(id);
	// Platform times are whole seconds: an approval sent in the second the presentation went out is after it.
	if (presentedAt === undefined || facts.receivedAt < Math.floor(presentedAt / 1000) * 1000)
		return { reply: `Draft ${id} was not shown to this chat before your approval; send status to see it.` };
	if (facts.approvalRunning(id)) return { reply: stateReply(id, "approved") };
	const refusal = facts.turnRefusal();
	if (refusal) return { reply: `Approve refused: ${refusal}. deny, status and stop still work.` };
	const result = handle.approve(id, facts.by, { terminalOnlyClasses: facts.terminalOnlyClasses });
	if (result !== "approved") return { reply: stateReply(id, result) };
	return { reply: `Approved draft ${id}; a turn performs it now.`, approved: view, decided: "approved" };
}

const MAX_CONTROL_REPLY_CHARS = 1500;
/** Whether `senderDigest` remains an authorized owner sender on `expectedProvider` while the channel is active. */
export function isOwnerSenderAuthorized(
	channel: string,
	senderDigest: string | undefined,
	expectedProvider: ChannelProvider | undefined,
	livePolicy: ResolvedChannelPolicy | undefined,
	liveProvider: ChannelProvider | undefined,
	active: boolean,
): boolean {
	return (
		active &&
		senderDigest !== undefined &&
		expectedProvider !== undefined &&
		livePolicy !== undefined &&
		liveProvider !== undefined &&
		liveProvider === expectedProvider &&
		listedOwnerDigests(channel, livePolicy, liveProvider).has(senderDigest)
	);
}

/** Update the one owner-authority diagnostic notice for `channel` when its reason changes. */
export function syncOwnerAuthorityNotice(options: {
	readonly name: string;
	readonly policy: ResolvedChannelPolicy | undefined;
	readonly provider: ChannelProvider | undefined;
	readonly deps: SessionChannelsOwnerDeps & {
		observeNotice(
			kind: HarnessNoticeKind,
			read: () => HarnessNoticeObservation | undefined,
			onLost?: () => void,
		): boolean;
	};
	readonly ownerNotices: Map<string, string>;
}): void {
	const { name, policy, provider, deps, ownerNotices } = options;
	const off =
		policy === undefined || policy.ownerSenders.length === 0
			? undefined
			: !ownerAuthority(provider, policy)
				? "ownerUnverifiable"
				: !ownerChannelWired(deps)
					? "ownerUnhostable"
					: undefined;
	// The episode is named by the model's English line, so a change of the interface language tells nothing again.
	const notice = off === undefined ? undefined : wordedNotice("", (words) => words.notices.channels[off](name));
	const text = notice?.text;
	if ((ownerNotices.get(name) ?? "") === (text ?? "")) return;
	if (text) ownerNotices.set(name, text);
	else ownerNotices.delete(name);
	deps.observeNotice("channel-state", () => ({
		scope: `${name}:owner`,
		state: notice ? { ...notice, reason: `${name}:owner:${notice.text}` } : "clear",
	}));
}

/** Report a blocked call to the chat whose owner turn opened its run, without approval controls. */
export async function presentHeldChannelDraft(options: {
	readonly view: OwnerDraftView;
	readonly runtimes: ReadonlyMap<string, { readonly holding: boolean }>;
	readonly ownerPolicy: (channel: string) => ResolvedChannelPolicy | undefined;
	readonly readBatches: (channel: string) => readonly ChannelBatchRecord[];
	readonly present: (
		channel: string,
		draftId: string,
		presentation: { readonly text: string; readonly choices: readonly ChannelChoice[] },
		conversationKey: string,
		senderDigest: string,
		rated: boolean,
	) => Promise<boolean>;
	readonly onError?: (channel: string, error: unknown) => void;
}): Promise<void> {
	const { view, runtimes, ownerPolicy, readBatches, present, onError } = options;
	const ref = view.origin.ref;
	if (ref === undefined) return;
	for (const [name, runtime] of runtimes) {
		if (!runtime.holding || view.origin.k !== "owner-channel" || view.origin.channel !== name) continue;
		try {
			const policy = ownerPolicy(name);
			const batch = policy ? ownerBatchesByRef(readBatches(name), ref).get(ref) : undefined;
			// Shown only to the identity whose message opened the run, in the chat that message came from.
			if (!policy || batch?.senderDigest === undefined) continue;
			await present(
				name,
				view.id,
				{
					text: terminalOnly(view, policy.ownerTerminalOnlyClasses)
						? headLine(view, "Action blocked")
						: (fencedPresentation(view, "Action blocked") ?? headLine(view, "Action blocked")),
					choices: [],
				},
				batch.conversationKey,
				batch.senderDigest,
				true,
			);
		} catch (error) {
			onError?.(name, error);
		}
	}
}

/** True when a held channel journal has a due deferred owner control not yet attempted in this pass. */
export function hasUnattemptedDueControl(
	journal: ChannelJournal,
	holder: string | ExpectedChannelHolder,
	ownerSessionId: string | undefined,
	now: number,
	attempted?: ReadonlySet<string>,
): boolean {
	return peekNextDeferredOwnerControl(journal, holder, ownerSessionId, now, attempted) !== undefined;
}

/** True when any held channel has a due deferred owner control not yet attempted; reports read faults via `onError`. */
export function hasAnyUnattemptedDueControl(
	channels: Iterable<{
		readonly name: string;
		readonly journal: () => ChannelJournal;
		readonly attempted?: ReadonlySet<string>;
		readonly expectedHolder?: ExpectedChannelHolder;
	}>,
	sessionId: string,
	ownerSessionId: string | undefined,
	now: number,
	onError?: (channel: string, error: unknown) => void,
): boolean {
	for (const ch of channels) {
		try {
			if (hasUnattemptedDueControl(ch.journal(), ch.expectedHolder ?? sessionId, ownerSessionId, now, ch.attempted))
				return true;
		} catch (error) {
			onError?.(ch.name, error);
		}
	}
	return false;
}

/** Execute the `stop` owner control: interrupt running channel turns, flush revocations, and record the reply. */
export async function runStopOwnerControl<
	TRun extends { readonly name: string; readonly accepted: boolean; readonly stopped: unknown },
>(options: {
	readonly name: string;
	readonly ownerRuns: ReadonlyMap<string, TRun>;
	readonly targetRefs?: readonly string[];
	readonly stopRun: (ref: string, run: TRun) => void;
	readonly abortUnregistered: (ref: string) => void;
	readonly flushRevocations?: (refs: readonly string[]) => Promise<boolean> | boolean;
	readonly recordAndDeliver: (replyText: string) => Promise<unknown>;
}): Promise<void> {
	const { name, ownerRuns, targetRefs, stopRun, abortUnregistered, flushRevocations, recordAndDeliver } = options;
	const stoppedRefs: string[] = [];
	if (targetRefs !== undefined) {
		for (const ref of new Set(targetRefs)) {
			const run = ownerRuns.get(ref);
			if (run) {
				if (run.name !== name) continue;
				if (!run.stopped) stopRun(ref, run);
			} else abortUnregistered(ref);
			stoppedRefs.push(ref);
		}
	} else {
		for (const [ref, run] of ownerRuns) {
			if (run.name === name && run.accepted && !run.stopped) {
				stopRun(ref, run);
				stoppedRefs.push(ref);
			}
		}
	}
	if (stoppedRefs.length === 0) {
		await recordAndDeliver("No turn is running.");
		return;
	}
	const persisted = (await flushRevocations?.(stoppedRefs)) !== false;
	await recordAndDeliver(
		persisted
			? "Stopped the running turn."
			: "The running turn was interrupted, but its durable stop record could not be saved.",
	);
}

/** Execute the `status` owner control: present unshown drafts and stage/deliver the owner status reply. */
export async function runStatusOwnerControl(options: {
	readonly name: string;
	readonly policy: ResolvedChannelPolicy;
	readonly state: ChannelJournalState;
	readonly event: InboundChannelEvent;
	readonly senderDigest: string;
	readonly quota: OwnerQuotaAllowance;
	readonly refusal: Worded | undefined;
	readonly running: boolean;
	readonly deps: SessionChannelsOwnerDeps;
	readonly expectedHolder?: ExpectedChannelHolder;
	readonly holdsJournal?: () => boolean;
	readonly ownerPush: {
		present(
			channel: string,
			draftId: string,
			presentation: { readonly text: string; readonly choices: readonly ChannelChoice[] },
			conversationKey: string,
			senderDigest: string,
			rated: boolean,
			expectedHolder?: ExpectedChannelHolder,
		): Promise<boolean>;
		takeSuppressed(channel: string, expectedHolder?: ExpectedChannelHolder): number;
		presentedAt(channel: string, draftId: string, conversationKey: string): number | undefined;
	};
	readonly now: number;
	readonly recordAndDeliver: (replyText: string) => Promise<unknown>;
}): Promise<void> {
	const { name, policy, state, event, senderDigest, quota, refusal, running, deps, ownerPush, now, recordAndDeliver } =
		options;
	if (options.holdsJournal && !options.holdsJournal()) return;
	const status = composeOwnerStatus(
		name,
		policy,
		state,
		event.conversationKey,
		quota,
		refusal,
		running,
		readOwnerControlStatus(deps, name, state, event, senderDigest),
		ownerPush.takeSuppressed(name, options.expectedHolder),
		(id) => ownerPush.presentedAt(name, id, event.conversationKey) !== undefined,
		undefined,
		undefined,
		now,
	);
	for (const view of status.present) {
		if (options.holdsJournal && !options.holdsJournal()) return;
		await ownerPush.present(
			name,
			view.id,
			presentDraft(view, policy.ownerTerminalOnlyClasses),
			event.conversationKey,
			senderDigest,
			false,
			options.expectedHolder,
		);
	}
	if (options.holdsJournal && !options.holdsJournal()) return;
	await recordAndDeliver(status.reply);
}

function checkOwnerAuthorized(check?: () => boolean): "allowed" | "denied" | "fault" {
	if (!check) return "allowed";
	try {
		return check() ? "allowed" : "denied";
	} catch {
		return "fault";
	}
}

/** A control reply: Pi's own words, bounded, to the chat it came from, never a secret; `final` ends a hub's ask. */
export async function sendOwnerControlReply(
	warn: (message: string) => void,
	name: string,
	provider: ChannelProvider,
	event: Pick<InboundChannelEvent, "address" | "conversationKey">,
	key: string,
	text: string,
	final = false,
	authorize?: () => boolean,
): Promise<"sent" | "unsent" | "permanent_unsent" | "unknown" | "unauthorized" | "unauthorized_fault"> {
	if (!text || hasMaskableSecretText(text)) return "sent";
	const auth = checkOwnerAuthorized(authorize);
	if (auth === "denied") return "unauthorized";
	if (auth === "fault") return "unauthorized_fault";
	const bounded = text.length > MAX_CONTROL_REPLY_CHARS ? `${text.slice(0, MAX_CONTROL_REPLY_CHARS - 1)}…` : text;
	try {
		await provider.send(
			attachChannelSendAuthorize(
				{
					conversationKey: event.conversationKey,
					address: event.address,
					text: bounded,
					kind: "message",
					eventId: `control:${digest(key).slice(0, 16)}`,
					...(final ? { final: true } : {}),
				},
				authorize,
			),
		);
		return "sent";
	} catch (error) {
		if (error instanceof ChannelAuthorizationError)
			return error.cause !== undefined ? "unauthorized_fault" : "unauthorized";
		const disposition = channelSendDisposition(error);
		const said = isShippedChannelProvider(provider)
			? boundedRedactedDiagnosticText(error instanceof Error ? error.message : String(error))
			: undefined;
		const statusText = disposition === "unsent" ? "was not sent" : "was not confirmed and may have been delivered";
		warn(`Channel ${name}: a reply to an owner control word ${statusText}${said ? ` (${said})` : ""}.`);
		if (isChannelSendPermanentUnsent(error)) return "permanent_unsent";
		return disposition === "unsent" ? "unsent" : "unknown";
	}
}

/** Deliver an immediate task-admission control reply when `taskAdmission` finished synchronously. */
export async function deliverTaskAdmissionReply(options: {
	readonly warn: (message: string) => void;
	readonly name: string;
	readonly provider: ChannelProvider | undefined;
	readonly event: Pick<InboundChannelEvent, "address" | "conversationKey">;
	readonly eventDigest: string;
	readonly pending: boolean;
	readonly reply: string | undefined;
	readonly isOwnerLive: () => boolean;
	readonly canSend: () => boolean;
	readonly scheduleWork: () => void;
}): Promise<void> {
	if (options.pending) {
		options.scheduleWork();
		return;
	}
	if (options.provider && options.reply && options.isOwnerLive())
		await sendOwnerControlReply(
			options.warn,
			options.name,
			options.provider,
			options.event,
			options.eventDigest,
			options.reply,
			true,
			options.canSend,
		);
}

/** Claim a pending control reply under lock, send it once, and retire/backoff/fail/park based on disposition. */
export async function deliverPendingControlReply(options: {
	readonly journal: ChannelJournal;
	readonly sessionId: string;
	readonly expectedHolder?: ExpectedChannelHolder;
	readonly name: string;
	readonly provider: ChannelProvider;
	readonly event: Pick<InboundChannelEvent, "address" | "conversationKey">;
	readonly eventDigest: string;
	readonly warn: (message: string) => void;
	readonly now: number | (() => number);
	readonly isAuthorized?: () => boolean;
	readonly onRetryScheduled?: () => void;
	readonly onRollbackFailed?: (rollback: PendingControlRollback, error: unknown) => void;
}): Promise<"sent" | "unsent" | "permanent_unsent" | "unknown" | "skipped" | "fault" | "rollback_failed"> {
	const auth = checkOwnerAuthorized(options.isAuthorized);
	if (auth === "denied") return "skipped";
	if (auth === "fault") return "fault";
	const {
		journal,
		sessionId,
		expectedHolder,
		name,
		provider,
		event,
		eventDigest,
		warn,
		now,
		onRetryScheduled,
		onRollbackFailed,
	} = options;
	const claim = journal.update(now, (state, lockedNow) => {
		if (!matchesHolder(state.holder, expectedHolder ?? sessionId) || !state.pendingControls?.length) return undefined;
		const entry = state.pendingControls.find(
			(item) => item.eventDigest === eventDigest && lockedNow - item.admittedAt < DAY_MS,
		);
		if (
			!entry ||
			entry.replyState === "sending" ||
			entry.replyState === "failed" ||
			entry.decisionReply === undefined ||
			(entry.replyRetryAt !== undefined && lockedNow < entry.replyRetryAt)
		)
			return undefined;
		entry.replyState = "sending";
		entry.replySendingAt = lockedNow;
		return { text: entry.decisionReply, sendingAt: lockedNow };
	}).result;
	if (!claim) return "skipped";
	const outcome = await sendOwnerControlReply(
		warn,
		name,
		provider,
		event,
		eventDigest,
		claim.text,
		true,
		options.isAuthorized,
	);
	const settledNow = typeof now === "function" ? now() : now;
	if (outcome === "sent") {
		completeDeferredOwnerControl(journal, eventDigest, settledNow);
	} else if (
		outcome === "unauthorized" ||
		outcome === "unauthorized_fault" ||
		outcome === "permanent_unsent" ||
		outcome === "unsent"
	) {
		const rollback: PendingControlRollback = {
			channel: name,
			eventDigest,
			claimSendingAt: claim.sendingAt,
			mode: outcome === "unauthorized_fault" ? "unauthorized" : outcome,
			settledNow,
		};
		try {
			const result = applyPendingControlRollback(journal, now, rollback);
			if (outcome === "unauthorized") return "skipped";
			if (outcome === "unauthorized_fault") return "fault";
			if (result === "retry_scheduled") onRetryScheduled?.();
		} catch (error) {
			onRollbackFailed?.(rollback, error);
			return "rollback_failed";
		}
	}
	return outcome;
}

/** Record `replyText` on a held pending control and immediately attempt durable delivery. */
export async function recordAndDeliverControlReply(options: {
	readonly journal: ChannelJournal;
	readonly sessionId: string;
	readonly expectedHolder?: ExpectedChannelHolder;
	readonly name: string;
	readonly provider: ChannelProvider;
	readonly event: Pick<InboundChannelEvent, "address" | "conversationKey">;
	readonly eventDigest: string;
	readonly warn: (message: string) => void;
	readonly now: () => number;
	readonly replyText: string;
	readonly isAuthorized?: () => boolean;
	readonly onRetryScheduled?: () => void;
	readonly onRollbackFailed?: (rollback: PendingControlRollback, error: unknown) => void;
}): Promise<boolean> {
	const auth = checkOwnerAuthorized(options.isAuthorized);
	if (auth === "fault") return false;
	const holder = options.expectedHolder ?? options.sessionId;
	if (auth === "denied") {
		try {
			return matchesHolder(options.journal.read().result.holder, holder);
		} catch {
			return false;
		}
	}
	const wrote = recordControlDecisionReply(
		options.journal,
		holder,
		options.eventDigest,
		options.replyText,
		options.now(),
	);
	if (wrote === "not_holder") return false;
	if (wrote === "settled") return true;
	const res = await deliverPendingControlReply(options);
	return res !== "rollback_failed" && res !== "fault";
}

/** Build a `ChannelPendingOwnerControl` record, snapshotting live + accepted stop targets for `ownerSessionId`. */
export function buildPendingOwnerControl(options: {
	readonly event: ChannelPendingOwnerControl["event"];
	readonly eventDigest: string;
	readonly senderDigest: string;
	readonly control: OwnerControl;
	readonly now: number;
	readonly ownerSessionId: string;
	readonly sessionId: string;
	readonly channel: string;
	readonly batches: readonly ChannelBatchRecord[];
	readonly ownerRuns: ReadonlyMap<
		string,
		{ readonly name: string; readonly accepted: boolean; readonly stopped: unknown; readonly ownerSessionId?: string }
	>;
}): ChannelPendingOwnerControl {
	const { event, eventDigest, senderDigest, control, now, ownerSessionId, sessionId, channel, batches, ownerRuns } =
		options;
	if (control.kind !== "stop") return { event, eventDigest, senderDigest, control, admittedAt: now, ownerSessionId };
	const liveRefs: string[] = [];
	for (const [ref, run] of ownerRuns) {
		if (run.name === channel && run.accepted && !run.stopped && (run.ownerSessionId ?? sessionId) === ownerSessionId)
			liveRefs.push(ref);
	}
	return {
		event,
		eventDigest,
		senderDigest,
		control,
		admittedAt: now,
		ownerSessionId,
		targetRefs: collectStopTargetRefs(batches, liveRefs, ownerSessionId),
	};
}

/** Whether `batchId` still has a transcript opening or live/in-flight delivery preventing re-approval. */
export function isOwnerBatchActive(
	ownerSession: Pick<SessionManager, "getBranch">,
	ownerRuns: ReadonlyMap<string, unknown>,
	delivery: OwnerChannelDelivery | undefined,
	batchId: string,
): boolean {
	return (
		sessionHoldsTurnRef(ownerSession, batchId) ||
		ownerRuns.has(batchId) ||
		delivery?.holdsForeground(batchId) === true ||
		delivery?.isApprovalDeliveryPending?.(batchId) === true ||
		delivery?.hasInFlightOpeningAppend?.(batchId) === true
	);
}

/** Collect accepted owner batch refs for `ownerSessionId` unioned with active local run refs. */
export function collectStopTargetRefs(
	batches: readonly ChannelBatchRecord[],
	liveRefs: readonly string[],
	ownerSessionId: string,
): string[] {
	return [
		...new Set([
			...liveRefs,
			...batches
				.filter(
					(b) =>
						b.state === "accepted" && b.owner === true && (b.ownerSessionId ?? b.sessionId) === ownerSessionId,
				)
				.map((b) => b.id),
		]),
	];
}

/** Reply sent when an approved draft's turn could not start or commit. */
export function approvalLapseReply(draftId: string): string {
	return `No turn started for draft ${draftId}; the approval lapsed. Send approve ${draftId} to try once more while it is held.`;
}

/** Decide and execute an `approve` or `deny` owner control with durable decision flushing and reply staging. */
export async function runDraftOwnerControl(options: {
	readonly name: string;
	readonly control: Extract<OwnerControl, { readonly kind: "approve" | "deny" }>;
	readonly event: InboundChannelEvent;
	readonly eventDigest: string;
	readonly senderDigest: string;
	readonly policy: ResolvedChannelPolicy;
	readonly journal: ChannelJournal;
	readonly sessionId: string;
	readonly away?: boolean;
	readonly expectedHolder?: ExpectedChannelHolder;
	readonly ownerSession: Pick<SessionManager, "getBranch"> & Partial<Pick<SessionManager, "getSessionId">>;
	readonly ownerRuns: ReadonlyMap<string, unknown>;
	readonly ownerDelivery: OwnerChannelDelivery | undefined;
	readonly handle: OwnerChannelControl | undefined;
	readonly presentedAt: (draftId: string) => number | undefined;
	readonly turnRefusal: () => string | undefined;
	readonly makeAcceptedBatch: (
		ref: string,
		now: number,
		run: { readonly ownerSessionId?: string; readonly metered?: boolean },
	) => ChannelBatchRecord;
	readonly deliverApproval: (
		view: OwnerDraftView,
		by: OwnerDecisionBy,
		onFinish: (outcome: "lapsed" | "committed" | "dropped" | "preempted") => void,
		attemptHolder: ExpectedChannelHolder,
	) => void;
	readonly settleDropped: (ref: string) => void;
	readonly endOwnerRun?: (ref: string) => void;
	readonly isHeldInSession?: () => boolean;
	readonly isStillHeld: () => boolean;
	readonly isShuttingDown: () => boolean;
	readonly recordAndDeliver: (replyText: string) => Promise<unknown>;
	readonly onReplyWriteFailed?: (reply: PendingDecisionReply, error: unknown) => void;
	readonly warn: (message: string) => void;
	readonly now: () => number;
	readonly onReleaseLock: () => void;
}): Promise<{ readonly keepLocked: boolean }> {
	const { name, control, event, eventDigest, senderDigest, journal, sessionId, now } = options;
	const { policy, ownerSession, ownerRuns, ownerDelivery, handle, isStillHeld, warn } = options;
	const ref = digest(`${name}:approval:${control.draftId}:${eventDigest}`).slice(0, 24);
	if (
		control.kind === "approve" &&
		(ownerDelivery?.isBatchRevoked?.(name, ref) === true ||
			ownerSession.getBranch().some((entry) => isOwnerChannelRevocationEntry(entry, name, ref)))
	) {
		options.settleDropped(ref);
		completeDeferredOwnerControl(journal, eventDigest, now());
		return { keepLocked: false };
	}
	const holder = options.expectedHolder ?? sessionId;
	if (control.kind === "approve" && sessionHoldsTurnRef(ownerSession, ref)) {
		const at = now();
		if (!journal.read().result.batches.some((b) => b.id === ref)) {
			if (
				!upsertAcceptedApprovalBatch(
					journal,
					holder,
					options.makeAcceptedBatch(ref, at, { ownerSessionId: ownerSession.getSessionId?.() }),
					at,
				)
			)
				return { keepLocked: false };
		}
		await options.recordAndDeliver(`Approved draft ${control.draftId}; a turn performs it now.`);
		return { keepLocked: false };
	}
	const { presentedAt, turnRefusal, recordAndDeliver } = options;
	const isActive = (batchId: string) => isOwnerBatchActive(ownerSession, ownerRuns, ownerDelivery, batchId);
	const batches = journal.read().result.batches;
	const by: OwnerDecisionBy = { channel: name, senderDigest, ref, eventDigest };
	let approvedView: OwnerDraftView | undefined;
	let approvedReply = "";
	if (handle?.commitDecision) {
		const view = handle.drafts().find((draft) => draft.id === control.draftId);
		const openerOf = (batchRef: string) => ownerBatchesByRef(batches, batchRef).get(batchRef)?.senderDigest;
		if (!view || !draftInScope(view, name, senderDigest, openerOf)) {
			await recordAndDeliver(stateReply(control.draftId, "absent"));
			return { keepLocked: false };
		}
		if (control.kind === "approve") {
			if (view.state !== "pending") {
				await recordAndDeliver(stateReply(control.draftId, view.state));
				return { keepLocked: false };
			}
			if (terminalOnly(view, policy.ownerTerminalOnlyClasses)) {
				await recordAndDeliver(stateReply(control.draftId, "terminal-only"));
				return { keepLocked: false };
			}
			const presented = presentedAt(control.draftId);
			if (presented === undefined || event.receivedAt < Math.floor(presented / 1000) * 1000) {
				await recordAndDeliver(
					`Draft ${control.draftId} was not shown to this chat before your approval; send status to see it.`,
				);
				return { keepLocked: false };
			}
			const approvalRunning = journal
				.read()
				.result.batches.some((b) => b.approval === control.draftId && b.state === "accepted" && isActive(b.id));
			if (approvalRunning) {
				await recordAndDeliver(stateReply(control.draftId, "approved"));
				return { keepLocked: false };
			}
			const refusal = turnRefusal();
			if (refusal) {
				await recordAndDeliver(`Approve refused: ${refusal}. deny, status and stop still work.`);
				return { keepLocked: false };
			}
		} else if (view.state !== "pending" && view.state !== "approved") {
			await recordAndDeliver(stateReply(control.draftId, view.state));
			return { keepLocked: false };
		}
		const committed = await handle.commitDecision(
			control.kind,
			control.draftId,
			by,
			{ terminalOnlyClasses: policy.ownerTerminalOnlyClasses },
			isStillHeld,
		);
		if (committed.aborted) return { keepLocked: false };
		if (!committed.persisted) {
			warn(`Channel ${name}: draft ${control.draftId} ${control.kind} decision could not be saved.`);
			return { keepLocked: false };
		}
		if (!isStillHeld()) {
			if (control.kind === "approve" && committed.decided) handle.releaseApprovalCommit?.(by.ref);
			return { keepLocked: false };
		}
		if (control.kind === "approve" && committed.decided) {
			const currentState = handle.drafts().find((d) => d.id === control.draftId)?.state;
			if (currentState !== "approved") {
				handle.releaseApprovalCommit?.(by.ref);
				await recordAndDeliver(stateReply(control.draftId, currentState ?? "absent"));
				return { keepLocked: false };
			}
			approvedView = view;
			approvedReply = `Approved draft ${control.draftId}; a turn performs it now.`;
		} else {
			const replyText =
				control.kind === "deny" && committed.decided
					? `Denied draft ${control.draftId}; it will not run.`
					: stateReply(control.draftId, committed.result);
			await recordAndDeliver(replyText);
			return { keepLocked: false };
		}
	} else {
		const result = decideOwnerDraft(control, {
			channel: name,
			control: handle,
			by,
			terminalOnlyClasses: policy.ownerTerminalOnlyClasses,
			openerOf: (batchRef) => ownerBatchesByRef(batches, batchRef).get(batchRef)?.senderDigest,
			presentedAt,
			receivedAt: event.receivedAt,
			turnRefusal,
			approvalRunning: (draftId) =>
				journal
					.read()
					.result.batches.some((b) => b.approval === draftId && b.state === "accepted" && isActive(b.id)),
		});
		const decisionState = result.approved ? "approved" : result.decided === "denied" ? "denied" : undefined;
		if (decisionState && (await handle?.flushDecision?.(control.draftId, decisionState)) === false) {
			warn(`Channel ${name}: draft ${control.draftId} ${decisionState} decision could not be saved.`);
			return { keepLocked: false };
		}
		if (!isStillHeld()) return { keepLocked: false };
		if (!result.approved) {
			await recordAndDeliver(result.reply);
			return { keepLocked: false };
		}
		approvedView = result.approved;
		approvedReply = result.reply;
	}
	dropStaleAcceptedApprovalBatch(journal, holder, ref, isActive(ref), now());
	const deliveredView = approvedView;
	const acceptanceId = randomUUID();
	const attemptHolder: ExpectedChannelHolder =
		typeof holder === "string" ? { sessionId: holder, pid: process.pid, acceptanceId } : { ...holder, acceptanceId };
	options.deliverApproval(
		deliveredView,
		by,
		(outcome) => {
			options.onReleaseLock();
			if (outcome === "preempted") return;
			const shuttingDown = options.isShuttingDown();
			const replyMeta: Omit<PendingDecisionReply, "replyText"> = {
				channel: name,
				eventDigest,
				sessionId,
				...(attemptHolder.gen ? { gen: attemptHolder.gen } : {}),
				acceptanceId,
			};
			const saveOrDeliver = (replyText: string) => {
				if (shuttingDown) {
					try {
						if (
							recordControlDecisionReply(journal, attemptHolder, eventDigest, replyText, now()) === "not_holder"
						)
							options.onReplyWriteFailed?.({ ...replyMeta, replyText }, undefined);
					} catch (error) {
						options.onReplyWriteFailed?.({ ...replyMeta, replyText }, error);
					}
					return;
				}
				void Promise.resolve(recordAndDeliver(replyText)).then(
					(ok) => {
						if (ok === false) options.onReplyWriteFailed?.({ ...replyMeta, replyText }, undefined);
					},
					(error) => {
						options.onReplyWriteFailed?.({ ...replyMeta, replyText }, error);
					},
				);
			};
			if (outcome === "committed") return void saveOrDeliver(approvedReply);
			if (outcome === "dropped") {
				options.endOwnerRun?.(by.ref);
				settleDroppedApprovalWithRetry({
					journal,
					ref: by.ref,
					eventDigest,
					attemptHolder,
					clearFence: shuttingDown,
					now,
					isHeldInSession: options.isHeldInSession ?? (() => false),
					settleBatch: (j, batchId, ts, expectedHolderGen, expectedAcceptanceId) =>
						applyBatchSettlement({
							journal: j,
							name,
							batchId,
							state: "unanswered",
							usd: 0,
							draft: undefined,
							from: "accepted",
							now: ts,
							away: options.away ?? false,
							expectedHolderGen,
							expectedAcceptanceId,
						}),
					onError: (error) =>
						warn(
							`Channel ${name}: dropped approval turn could not be settled (${error instanceof Error ? error.message : String(error)}).`,
						),
				});
				if (shuttingDown) return;
			}
			if (shuttingDown) return void clearReplyPendingFence(journal, attemptHolder, eventDigest, now);
			saveOrDeliver(approvalLapseReply(deliveredView.id));
		},
		attemptHolder,
	);
	return { keepLocked: true };
}

/** Dispatch one approved draft turn, recording its accepted batch on acceptance and reporting its final outcome. */
export function deliverOwnerApprovalBatch(options: {
	readonly name: string;
	readonly policy: ResolvedChannelPolicy;
	readonly journal: ChannelJournal;
	readonly sessionId: string;
	readonly expectedHolder?: ExpectedChannelHolder;
	readonly view: OwnerDraftView;
	readonly by: OwnerDecisionBy;
	readonly live: () => boolean;
	readonly holdsJournal: () => boolean;
	readonly isShuttingDown: () => boolean;
	readonly now: () => number;
	readonly makeBatch: (
		now: number,
		run: { readonly ownerSessionId?: string; readonly metered?: boolean },
	) => ChannelBatchRecord;
	readonly deliverTurn: (
		origin: OwnerChannelOrigin,
		text: string,
		live: () => boolean,
		onAccepted: (
			accepted: boolean,
			run: { readonly ownerSessionId?: string; readonly metered?: boolean },
		) => number | false,
		onCommitted: (committed: boolean) => void,
	) => void;
	readonly warn: (message: string) => void;
	readonly onFinish: (outcome: "lapsed" | "committed" | "dropped" | "preempted") => void;
}): void {
	const { name, policy, journal, sessionId, expectedHolder, view, by, live, holdsJournal, isShuttingDown, now } =
		options;
	const origin: OwnerChannelOrigin = {
		channel: by.channel,
		senderDigest: by.senderDigest,
		ref: by.ref,
		...(policy.ownerFullAuthority ? { full: true } : {}),
	};
	let settled = false;
	const finishOnce = (outcome: "lapsed" | "committed" | "dropped" | "preempted") => {
		if (settled) return;
		settled = true;
		options.onFinish(outcome);
	};
	options.deliverTurn(
		origin,
		approvalTurnText(name, view),
		live,
		(accepted, run) => {
			if (!accepted) {
				finishOnce("lapsed");
				return false;
			}
			if (isShuttingDown() || !holdsJournal()) {
				finishOnce("preempted");
				return false;
			}
			const at = now();
			const batch = options.makeBatch(at, run);
			try {
				if (upsertAcceptedApprovalBatch(journal, expectedHolder ?? sessionId, batch, at)) return at;
			} catch (error) {
				options.warn(
					`Channel ${name}: an approval turn was not recorded (${error instanceof Error ? error.message : String(error)}); its answer is not routed.`,
				);
			}
			finishOnce("preempted");
			return false;
		},
		(committed) => finishOnce(committed ? "committed" : "dropped"),
	);
}
