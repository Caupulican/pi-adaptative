/** Pure Layer 0 contracts, types, and inspection helpers for harness notices. Shared across L2A/L2B/L3 observers and L4 session delivery (`core/harness-notice.ts`) without upward layer edges. */

import { englishText, type InterfaceText, interfaceText } from "./interface-text-port.ts";
import type { SessionManager } from "./session/session-manager.ts";
import { sha256Json } from "./utils/sha256.ts";
import { isPlainRecord } from "./utils/value-guards.ts";

export const HARNESS_NOTICE_CUSTOM_TYPE = "harness-notice";

/** The one-line headline one notice keeps for the owner and the model: wide enough for multi-clause host notices without clipping their remedy. */
export const MAX_NOTICE_HEADLINE_CHARS = 1_200;

/** The automatic capabilities whose owner-actionable inactive states the harness reports by itself. A kind is part of the delivery id, so a name never changes once shipped; its reasons are free stable strings chosen by the capability. */
export type HarnessNoticeKind =
	| "knowledge-collection"
	| "proactive-review"
	| "routine-intake"
	| "routine-result-wakes"
	| "routine-paused"
	| "routine-unschedulable"
	| "routine-snag"
	| "routine-origin-lost"
	| "routine-bot-unreachable"
	| "routine-away-service"
	| "host-event-gap"
	| "host-event-source"
	| "outward-action-prepared"
	| "channel-state"
	| "channel-gap"
	| "channel-reply"
	| "channel-sender"
	| "act-ahead"
	| "soul-review"
	| "system-one-engine"
	| "worker-login"
	| "fleet-spend-brake"
	| "review-backlog"
	| "orchestration-capacity"
	| "plan-lost"
	| "session-cleanup-released"
	| "continuous-chat-accounting";

export type HarnessNoticeAudience = "owner" | "internal";

/** One owner-actionable state: `reason` is its stable identity, `text` its one line in English, which the model reads and the owner too unless `ownerText` words it in the interface language (the same sentence's formatter, given the interface catalogue's words). `evidence` is optional worker-written detail the model reads fenced as data; the owner's surface never shows it, and it is not part of `reason`. */
export interface HarnessNotice {
	readonly reason: string;
	readonly text: string;
	readonly ownerText?: string;
	readonly evidence?: string;
	readonly audience?: HarnessNoticeAudience;
}

/** A notice worded in both languages: the model's English line and the owner's line in the interface language. */
export type WordedNotice = HarnessNotice & { readonly ownerText: string };

/** A notice whose line one formatter of the catalogue words (the notices area, with the words it names): in English for the model (`text`), in the interface language for the owner (`ownerText`). The same formatter, given each catalogue, so the two never drift. */
export function wordedNotice(
	reason: string,
	line: (words: InterfaceText) => string,
	evidence?: string,
	audience?: HarnessNoticeAudience,
): WordedNotice {
	return {
		reason,
		text: line(englishText()),
		ownerText: line(interfaceText()),
		...(evidence === undefined ? {} : { evidence }),
		...(audience === undefined ? {} : { audience }),
	};
}

/** What a capability's owner observed at one of its own detection points: a kept state, or proof that the capability works again. A state that is normal flow, transient or the owner's own switch is not observed at all. A kind whose subjects hold their states independently (one per routine) names the subject as `scope`; each scope has its own episodes, so observing one subject never ends or repeats another's. */
export type HarnessNoticeObservation =
	| HarnessNotice
	| "clear"
	| { readonly scope: string; readonly state: HarnessNotice | "clear" };

/** A line a host keeps for the owner of a session that is not theirs to read (a bot's own session: its chat, in every session). It holds the owner's words only, never a notice's evidence, and is never sent to a model. */
export interface OwnerNoticeLine {
	/** The delivery ids of the notices on the line, so a reopened session finds an episode it already told. */
	heldIds(): ReadonlySet<string>;
	/** Puts one notice's owner line on it; `"retry"` on transient lock contention, false when it could not be kept. */
	keep(notice: {
		readonly deliveryId: string;
		readonly kind: HarnessNoticeKind;
		readonly text: string;
	}): boolean | "retry";
}

/** Where a session keeps its notices, decided by its standing (`session-standing.ts` `noticeDestination`): its own transcript, which the owner reads and the model takes with the owner's next turn (a root), or the owner's line its host keeps (a bot). A session with neither keeps none. */
export type HarnessNoticeDestination =
	| { readonly kind: "transcript" }
	| { readonly kind: "owner-line"; readonly line: OwnerNoticeLine };

/** The destination a standing's `noticeDestination` names, given the owner's line its host supplied, if any. */
export function harnessNoticeDestination(
	kind: "transcript" | "owner-line" | undefined,
	line: OwnerNoticeLine | undefined,
): HarnessNoticeDestination | undefined {
	if (kind === "transcript") return { kind };
	return kind === "owner-line" && line ? { kind, line } : undefined;
}

/** The id of one episode's notice: replaying a detection, in this process or after restart, finds the saved input. */
export function harnessNoticeDeliveryId(
	sessionId: string,
	kind: HarnessNoticeKind,
	reason: string,
	generation: number,
): string {
	return `${HARNESS_NOTICE_CUSTOM_TYPE}:${sha256Json([sessionId, kind, reason, generation])}`;
}

/** The details record of a harness notice (unwrapping any delivered parent-input wrapper), or undefined. */
export function harnessNoticeDetails(message: {
	readonly customType: string;
	readonly details?: unknown;
}): Record<string, unknown> | undefined {
	if (message.customType !== HARNESS_NOTICE_CUSTOM_TYPE) return undefined;
	const details =
		isPlainRecord(message.details) && "parentInput" in message.details
			? message.details.originalDetails
			: message.details;
	return isPlainRecord(details) ? details : undefined;
}

/** The declared audience (`"owner"` or `"internal"`) on a harness notice, if any. */
export function harnessNoticeAudience(message: {
	readonly customType: string;
	readonly details?: unknown;
}): HarnessNoticeAudience | undefined {
	const audience = harnessNoticeDetails(message)?.audience;
	return audience === "owner" || audience === "internal" ? audience : undefined;
}

/** The owner's line of a harness notice, read from the details its saved or delivered message keeps (a delivered input keeps them under the ledger's wrapper). Undefined for any other message, and for a notice saved before headlines were kept. */
export function harnessNoticeHeadline(message: {
	readonly customType: string;
	readonly details?: unknown;
}): string | undefined {
	const details = harnessNoticeDetails(message);
	return details && typeof details.headline === "string" ? details.headline : undefined;
}

/** Whether a notice observed now is saved at once: the durable channel is a persisted root transcript with a persisted anchor. Before it, a notice waits in memory for the session's next saved entry and is lost if the runtime ends first. */
export function transcriptKeepsNotices(
	manager: Pick<
		SessionManager,
		"isPersisted" | "isPersistenceStateUncertain" | "getSessionFile" | "getLeafId" | "isEntryPersisted"
	>,
): boolean {
	if (!manager.isPersisted()) return !manager.isPersistenceStateUncertain();
	const leafId = manager.getLeafId();
	return Boolean(manager.getSessionFile() && leafId && manager.isEntryPersisted(leafId));
}

/** Public L0 contract implemented by `core/harness-notice.ts`'s `HarnessNoticeController`. */
export interface HarnessNoticeController {
	observe(kind: HarnessNoticeKind, read: () => HarnessNoticeObservation | undefined, onLost?: () => void): boolean;
	observeOrWarn(kind: HarnessNoticeKind, read: () => HarnessNoticeObservation | undefined): boolean;
	observedStates(): {
		readonly states: readonly {
			readonly kind: HarnessNoticeKind;
			readonly scope?: string;
			readonly observed: string;
		}[];
		readonly unsaved: number;
	};
	close(): void;
}
