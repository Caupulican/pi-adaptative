import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import {
	appendCommittedCustomEntry,
	SessionAppendCommittedError,
} from "../../kernel/session/session-append-receipt.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { canonicalPathScopeIdentity } from "../autonomy/path-scope.ts";
import { ORCHESTRATION_THINKING_LEVEL_SCHEMA } from "../orchestration/thinking-level-schema.ts";
import { type PeerReport, peerFindingsSchema } from "./peer-review-contract.ts";
import { peerSessionBindingSchema, reviewerSessionSchema } from "./peer-session-store.ts";

const CUSTOM_TYPE = "pi_root_peer_reviews";
export const MAX_REVIEWS = 32;
const scopeSchema = Type.Object({
	sessionId: Type.String(),
	objectiveId: Type.Optional(Type.String()),
	contractDigest: Type.String(),
	semanticEnabled: Type.Boolean(),
	candidateId: Type.String(),
	candidateKind: Type.Union([Type.Literal("repository"), Type.Literal("snapshot")]),
	sourceRevision: Type.Optional(Type.String()),
});
export type PeerReviewScope = Static<typeof scopeSchema>;

const receiptSchema = Type.Object({
	key: Type.String(),
	/** Private lookup for a paid consultation that completed before the branch receipt could be published. */
	sessionBinding: Type.Optional(peerSessionBindingSchema),
	reviewerSession: Type.Optional(reviewerSessionSchema),
	/** Owning ordinary request, kept out of the paid review identity. Earlier journals have no such claim. */
	openingEntryId: Type.Optional(Type.String({ minLength: 1 })),
	scope: scopeSchema,
	stage: Type.Union([Type.Literal("plan"), Type.Literal("delivery")]),
	outcome: Type.Union([Type.Literal("pending"), Type.Literal("reviewed"), Type.Literal("unavailable")]),
	verdict: Type.Optional(
		Type.Union([Type.Literal("no_findings"), Type.Literal("findings"), Type.Literal("insufficient_evidence")]),
	),
	peer: Type.String(),
	thinkingLevel: Type.Optional(ORCHESTRATION_THINKING_LEVEL_SCHEMA),
	operationCwd: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
	staleReason: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
	recoveryNote: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
	summary: Type.String({ maxLength: 2000 }),
	limitations: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 16 }),
	findings: peerFindingsSchema,
	acknowledgement: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
	acknowledgedCandidateId: Type.Optional(Type.String()),
	verificationRecorded: Type.Optional(Type.Boolean()),
	settled: Type.Optional(Type.Boolean()),
	attemptDisposition: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
	disposedCandidateId: Type.Optional(Type.String()),
});
export type PeerReviewReceipt = Static<typeof receiptSchema>;

/** An explicit retry can reuse the review key, but never the paid attempt's binding. */
export function samePeerAttempt(
	left: Pick<PeerReviewReceipt, "key" | "sessionBinding">,
	right: Pick<PeerReviewReceipt, "key" | "sessionBinding">,
): boolean {
	return (
		left.key === right.key &&
		left.sessionBinding !== undefined &&
		left.sessionBinding.attempt === right.sessionBinding?.attempt &&
		left.sessionBinding.partition === right.sessionBinding.partition
	);
}
const journalSchema = Type.Object({
	version: Type.Literal(1),
	sessionId: Type.String(),
	reviews: Type.Array(receiptSchema, { maxItems: MAX_REVIEWS }),
});

export function pendingVerification(review: Omit<PeerReviewReceipt, "key">): boolean {
	return (
		review.outcome === "reviewed" &&
		requiresVerification(review.stage, review) &&
		!review.verificationRecorded &&
		!review.acknowledgement &&
		!review.settled
	);
}

/** Plans are advisory. Each delivery limitation contributes one evidence gap. */
export function requiresVerification(
	stage: PeerReviewReceipt["stage"],
	report: Pick<PeerReviewReceipt, "findings" | "limitations">,
): boolean {
	return stage !== "plan" && (report.findings.length > 0 || report.limitations.length > 0);
}

export function sameObjective(left: PeerReviewScope, right: PeerReviewScope): boolean {
	return left.sessionId === right.sessionId && left.objectiveId === right.objectiveId;
}

export function sameReviewCheckout(left?: string, right?: string): boolean {
	return (left && canonicalPathScopeIdentity(left)) === (right && canonicalPathScopeIdentity(right));
}

/** Restoring a paid delivery can only add work. A later goal cannot acknowledge or dispose it. */
export function mayRecoverReview(
	receipt: PeerReviewReceipt,
	context: { scope: PeerReviewScope; operationCwd?: string },
): boolean {
	return (
		sameObjective(receipt.scope, context.scope) ||
		(receipt.stage === "delivery" &&
			receipt.scope.sessionId === context.scope.sessionId &&
			!!receipt.operationCwd &&
			sameReviewCheckout(receipt.operationCwd, context.operationCwd))
	);
}

/** Older receipts used the candidate content alone. Reuse those receipts only on their owning checkout. */
export function scopedReviewId(
	reviews: readonly PeerReviewReceipt[],
	contentId: string,
	cwd: string | undefined,
	sessionCheckout: boolean,
) {
	if (!cwd) return contentId;
	const previous = reviews.find((review) => review.key === contentId);
	if (previous && (previous.operationCwd ? sameReviewCheckout(previous.operationCwd, cwd) : sessionCheckout))
		return contentId;
	return sha256Json([contentId, canonicalPathScopeIdentity(cwd)]);
}

/** Branch-owned, bounded receipts. A pending record survives a crash without pretending review completed. */
export class PeerReviewJournal {
	private readonly manager: () => SessionManager;

	constructor(manager: () => SessionManager) {
		this.manager = manager;
	}

	read(): readonly PeerReviewReceipt[] {
		const manager = this.manager();
		const entry = manager.getLatestCustomEntryOnBranch(CUSTOM_TYPE);
		if (!entry) return [];
		if (!Value.Check(journalSchema, entry.data)) throw new Error("Root peer review journal is malformed.");
		if (entry.data.sessionId !== manager.getSessionId()) {
			if (manager.getSessionLineageIds().includes(entry.data.sessionId)) return [];
			throw new Error("Root peer review journal belongs to another session.");
		}
		return entry.data.reviews;
	}

	/** Verify the exact branch receipt after any asynchronous handoff. */
	unchangedReviews(record: PeerReviewReceipt, message: string) {
		const reviews = this.read();
		const current = reviews.find((item) => item.key === record.key);
		if (!current || sha256Json(current) !== sha256Json(record)) throw new Error(message);
		return reviews;
	}

	/**
	 * A branch can descend from the pending entry before another branch publishes the paid result.
	 * Only that exact attempt can read the immutable report back from the append-only session.
	 * Never inherit a sibling's disposition, verification, or completion credit.
	 */
	publishedAttempt(pending: PeerReviewReceipt) {
		if (pending.outcome !== "pending" || !pending.sessionBinding || pending.attemptDisposition) return;
		const manager = this.manager();
		const matches = (review: PeerReviewReceipt) => samePeerAttempt(review, pending);
		if (
			pending.scope.sessionId !== manager.getSessionId() ||
			!this.read().some((review) => review.outcome === "pending" && !review.attemptDisposition && matches(review))
		)
			return;
		// Cold recovery only. The active writer and its unpublished copy are checked first.
		const entries = manager.getEntries();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i]!;
			if (entry.type !== "custom" || entry.customType !== CUSTOM_TYPE) continue;
			if (!Value.Check(journalSchema, entry.data) || entry.data.sessionId !== pending.scope.sessionId) continue;
			const paid = entry.data.reviews.find((review) => review.outcome === "reviewed" && matches(review));
			if (!paid?.verdict || !paid.reviewerSession || !manager.isEntryDurableForSession(entry.id)) continue;
			const { verdict, summary, findings, limitations } = paid;
			const report: PeerReport = { verdict, summary, findings, limitations };
			return { session: paid.reviewerSession, report };
		}
	}

	record(receipt: PeerReviewReceipt, protectedKeys?: ReadonlySet<string>, open?: ReadonlyMap<string, string>): string {
		const manager = this.manager();
		if (receipt.scope.sessionId !== manager.getSessionId()) throw new Error("Peer review session changed.");
		if (!Value.Check(receiptSchema, receipt)) throw new Error("Invalid root peer review receipt.");
		const existing = this.read();
		const previousIndex = existing.findIndex((previous) => previous.key === receipt.key);
		let reviews: PeerReviewReceipt[];
		if (previousIndex >= 0 && existing[previousIndex]?.outcome === "reviewed" && receipt.outcome === "reviewed") {
			reviews = [...existing];
			reviews[previousIndex] = receipt;
		} else {
			reviews = existing.filter((previous) => previous.key !== receipt.key);
			if (reviews.length >= MAX_REVIEWS) {
				const reusable = reviews.findIndex(
					(previous) =>
						!protectedKeys?.has(previous.key) &&
						!open?.has(previous.key) &&
						!((open || previous.scope.semanticEnabled) && pendingVerification(previous)) &&
						(previous.scope.sessionId !== receipt.scope.sessionId ||
							previous.scope.objectiveId !== receipt.scope.objectiveId ||
							(previous.stage === "plan" && previous.outcome === "reviewed") ||
							previous.settled ||
							previous.acknowledgement ||
							(open && previous.stage === "delivery" && previous.verificationRecorded) ||
							(previous.outcome === "reviewed" &&
								previous.verdict === "no_findings" &&
								previous.limitations.length === 0)),
				);
				if (reusable < 0)
					throw new Error(
						"Peer receipt capacity reached; resolve reviewed findings or use peer dispose_attempt for a non-running failed attempt before adding another.",
					);
				reviews.splice(reusable, 1);
			}
			reviews.push(receipt);
		}
		const entryId = appendCommittedCustomEntry(manager, CUSTOM_TYPE, {
			version: 1,
			sessionId: manager.getSessionId(),
			reviews,
		});
		// A buffered first entry cannot anchor a paid dispatch or supersede its recovery copy.
		try {
			manager.flushBufferedEntries();
		} catch (error) {
			if (!(error instanceof SessionAppendCommittedError) || error.receipt.sessionId !== receipt.scope.sessionId)
				throw error;
		}
		if (!manager.isEntryOnDurableBranch(entryId)) throw new Error("Peer receipt is not on the durable branch.");
		return entryId;
	}
}
