/**
 * Review gauge: how many results arrived for review since the owner last wrote.
 *
 * A proof sheet counts until the next owner message, except an empty worker refusal. Owner read state is unknown.
 * The threshold raises one notice without holding work.
 */

import {
	type HarnessNoticeKind,
	type HarnessNoticeObservation,
	wordedNotice,
} from "../../kernel/harness-notice-contracts.ts";
import { interfaceText } from "../../kernel/interface-text-port.ts";
import type { SessionEntry } from "../../kernel/node.ts";
import { ownerOriginKind, stampedHistoryStart } from "../../kernel/turn-origin.ts";
import { type ProofSheetRecord, readProofSheetRecords } from "./proof-sheet.ts";

/** The proof sheets an entry carries, in delivery order: a host custom message's, or a host goal tool result's. */
export function entryProofSheets(entry: SessionEntry, scope: "all" | "review" = "all"): ProofSheetRecord[] {
	const message = entry.type === "message" ? entry.message : undefined;
	const custom = entry.type === "custom_message" ? entry : message?.role === "custom" ? message : undefined;
	if (custom) {
		return readProofSheetRecords(custom.details, { kind: "custom-message", customType: custom.customType }, scope);
	}
	if (message?.role === "toolResult") {
		return readProofSheetRecords(message.details, { kind: "tool-result", toolName: message.toolName });
	}
	return [];
}

/** Proof sheets delivered after the owner's last own message, newest first. */
export function proofSheetsAwaitingReview(entries: readonly SessionEntry[]): ProofSheetRecord[] {
	const stampedStart = stampedHistoryStart(entries);
	const waiting: ProofSheetRecord[] = [];
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index] as SessionEntry;
		// The owner's own message ends the wait: typed at the terminal or sent from a verified owner channel (see `ownerOriginKind`).
		if (ownerOriginKind(entry, index, stampedStart) !== undefined) break;
		waiting.push(...entryProofSheets(entry, "review").reverse());
	}
	return waiting;
}

/** The newest proof sheet on the branch, whatever the owner wrote since; the quiz reads it. */
export function latestProofSheet(entries: readonly SessionEntry[]): ProofSheetRecord | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const sheet = entryProofSheets(entries[index] as SessionEntry).at(-1);
		if (sheet) return sheet;
	}
	return undefined;
}

/** The status line, or undefined when nothing waits. */
export function reviewGaugeStatusLine(waiting: number): string | undefined {
	if (waiting <= 0) return undefined;
	return interfaceText().notices.reviewBacklog(waiting);
}

/** The notice observation for a count: one notice past the threshold, cleared once the count drops back under it. */
export function reviewGaugeNotice(waiting: number, noticeAt: number): HarnessNoticeObservation {
	if (noticeAt <= 0 || waiting < noticeAt) return "clear";
	return wordedNotice("review-backlog", (words) => words.notices.reviewBacklog(waiting));
}

export interface ReviewGaugeObservationDeps {
	readonly observeHarnessNotice?: (
		kind: HarnessNoticeKind,
		read: () => HarnessNoticeObservation | undefined,
	) => unknown;
	readonly getBranch: () => readonly SessionEntry[];
	readonly getNoticeAt: () => number;
}

/** Observes the review gauge once (after a turn): one notice past the owner's threshold, cleared below it. */
export function observeReviewGauge(deps: ReviewGaugeObservationDeps): void {
	deps.observeHarnessNotice?.("review-backlog", () =>
		reviewGaugeNotice(proofSheetsAwaitingReview(deps.getBranch()).length, deps.getNoticeAt()),
	);
}
