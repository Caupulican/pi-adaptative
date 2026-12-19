import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { canonicalPathScopeIdentity } from "../../kernel/path-scope.ts";
import {
	appendCommittedCustomEntry,
	SessionAppendCommittedError,
} from "../../kernel/session/session-append-receipt.ts";
import type { CustomEntry } from "../../kernel/session/session-entries.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { ORCHESTRATION_THINKING_LEVEL_SCHEMA } from "../orchestration/thinking-level-schema.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { type PeerReport, peerFindingsSchema } from "./peer-review-contract.ts";
import { peerSessionBindingSchema, reviewerSessionSchema } from "./peer-session-store.ts";

const CUSTOM_TYPE = "pi_root_peer_reviews";
export const MAX_REVIEWS = 32;
const MAX_DELTA_DEPTH = 63;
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
const journalDeltaSchema = Type.Object({
	version: Type.Literal(2),
	sessionId: Type.String(),
	baseEntryId: Type.String({ minLength: 1 }),
	depth: Type.Integer({ minimum: 1, maximum: MAX_DELTA_DEPTH }),
	review: receiptSchema,
	moveToEnd: Type.Optional(Type.Boolean()),
	evictedKey: Type.Optional(Type.String()),
});
type PeerReviewJournalCheckpoint = Static<typeof journalSchema>;
type PeerReviewJournalDelta = Static<typeof journalDeltaSchema>;

interface CachedPeerReviews {
	manager: SessionManager;
	entry: CustomEntry;
	sessionId: string;
	reviews: readonly PeerReviewReceipt[];
	depth: number;
}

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
	private cached?: CachedPeerReviews;

	constructor(manager: () => SessionManager) {
		this.manager = manager;
	}

	private readLatest(manager: SessionManager): CachedPeerReviews | undefined {
		const entry = manager.getLatestCustomEntryOnBranch(CUSTOM_TYPE);
		if (!entry) {
			this.cached = undefined;
			return undefined;
		}
		const sessionId = manager.getSessionId();
		if (this.cached?.manager === manager && this.cached.entry === entry && this.cached.sessionId === sessionId) {
			return this.cached;
		}
		const malformed = (): never => {
			throw new Error("Root peer review journal is malformed.");
		};
		const deltas: PeerReviewJournalDelta[] = [];
		let current = entry;
		while (isPlainRecord(current.data) && current.data.version === 2) {
			if (!Value.Check(journalDeltaSchema, current.data)) return malformed();
			const delta = current.data;
			if (delta.sessionId !== sessionId) {
				if (deltas.length === 0 && manager.getSessionLineageIds().includes(delta.sessionId)) return undefined;
				if (deltas.length === 0) throw new Error("Root peer review journal belongs to another session.");
				return malformed();
			}
			if (deltas.length >= MAX_DELTA_DEPTH || current.parentId === null) return malformed();
			const previous = manager.getLatestCustomEntryOnBranch(CUSTOM_TYPE, current.parentId);
			if (!previous || previous.id !== delta.baseEntryId) return malformed();
			deltas.push(delta);
			current = previous;
		}
		if (!Value.Check(journalSchema, current.data)) return malformed();
		if (current.data.sessionId !== sessionId) {
			if (deltas.length === 0 && manager.getSessionLineageIds().includes(current.data.sessionId)) return undefined;
			if (deltas.length === 0) throw new Error("Root peer review journal belongs to another session.");
			return malformed();
		}
		const reviews: PeerReviewReceipt[] = deltas.length === 0 ? current.data.reviews : [...current.data.reviews];
		let depth = 0;
		for (const delta of deltas.reverse()) {
			if (delta.depth !== depth + 1) return malformed();
			if (delta.evictedKey !== undefined) {
				if (delta.moveToEnd || delta.evictedKey === delta.review.key) return malformed();
				if (reviews.some((item) => item.key === delta.review.key)) return malformed();
				const evictedIndex = reviews.findIndex((item) => item.key === delta.evictedKey);
				if (evictedIndex < 0) return malformed();
				reviews.splice(evictedIndex, 1);
			}
			const existingIndex = reviews.findIndex((item) => item.key === delta.review.key);
			if (existingIndex >= 0) {
				if (delta.moveToEnd) {
					reviews.splice(existingIndex, 1);
					reviews.push(delta.review);
				} else {
					reviews[existingIndex] = delta.review;
				}
			} else {
				if (delta.moveToEnd || reviews.length >= MAX_REVIEWS) return malformed();
				reviews.push(delta.review);
			}
			if (reviews.length > MAX_REVIEWS) return malformed();
			depth = delta.depth;
		}
		this.cached = { manager, entry, sessionId, reviews, depth };
		return this.cached;
	}

	read(): readonly PeerReviewReceipt[] {
		return this.readLatest(this.manager())?.reviews ?? [];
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
			let paid: PeerReviewReceipt | undefined;
			if (isPlainRecord(entry.data) && entry.data.version === 2) {
				if (!Value.Check(journalDeltaSchema, entry.data) || entry.data.sessionId !== pending.scope.sessionId)
					continue;
				if (entry.data.review.outcome === "reviewed" && matches(entry.data.review)) paid = entry.data.review;
			} else {
				if (!Value.Check(journalSchema, entry.data) || entry.data.sessionId !== pending.scope.sessionId) continue;
				paid = entry.data.reviews.find((review) => review.outcome === "reviewed" && matches(review));
			}
			if (!paid?.verdict || !paid.reviewerSession || !manager.isEntryDurableForSession(entry.id)) continue;
			const { verdict, summary, findings, limitations } = paid;
			const report: PeerReport = { verdict, summary, findings, limitations };
			return { session: paid.reviewerSession, report };
		}
	}

	record(receipt: PeerReviewReceipt, protectedKeys?: ReadonlySet<string>, open?: ReadonlyMap<string, string>): string {
		const manager = this.manager();
		const sessionId = manager.getSessionId();
		if (receipt.scope.sessionId !== sessionId) throw new Error("Peer review session changed.");
		if (!Value.Check(receiptSchema, receipt)) throw new Error("Invalid root peer review receipt.");
		const previous = this.readLatest(manager);
		const existing = previous?.reviews ?? [];
		const previousIndex = existing.findIndex((item) => item.key === receipt.key);
		let reviews: PeerReviewReceipt[];
		let moveToEnd = false;
		let evictedKey: string | undefined;
		if (previousIndex >= 0 && existing[previousIndex]?.outcome === "reviewed" && receipt.outcome === "reviewed") {
			reviews = [...existing];
			reviews[previousIndex] = receipt;
		} else {
			if (previousIndex >= 0) moveToEnd = true;
			reviews = existing.filter((item) => item.key !== receipt.key);
			if (reviews.length >= MAX_REVIEWS) {
				const reusable = reviews.findIndex(
					(item) =>
						!protectedKeys?.has(item.key) &&
						!open?.has(item.key) &&
						!((open || item.scope.semanticEnabled) && pendingVerification(item)) &&
						(item.scope.sessionId !== receipt.scope.sessionId ||
							item.scope.objectiveId !== receipt.scope.objectiveId ||
							(item.stage === "plan" && item.outcome === "reviewed") ||
							item.settled ||
							item.acknowledgement ||
							(open && item.stage === "delivery" && item.verificationRecorded) ||
							(item.outcome === "reviewed" && item.verdict === "no_findings" && item.limitations.length === 0)),
				);
				if (reusable < 0)
					throw new Error(
						"Peer receipt capacity reached; resolve reviewed findings or use peer dispose_attempt for a non-running failed attempt before adding another.",
					);
				evictedKey = reviews[reusable]!.key;
				reviews.splice(reusable, 1);
			}
			reviews.push(receipt);
		}
		let data: PeerReviewJournalCheckpoint | PeerReviewJournalDelta;
		let depth = 0;
		if (previous && previous.sessionId === sessionId && previous.depth < MAX_DELTA_DEPTH) {
			depth = previous.depth + 1;
			data = {
				version: 2,
				sessionId,
				baseEntryId: previous.entry.id,
				depth,
				review: receipt,
				...(moveToEnd ? { moveToEnd: true } : {}),
				...(evictedKey !== undefined ? { evictedKey } : {}),
			};
		} else {
			data = {
				version: 1,
				sessionId,
				reviews,
			};
		}
		const entryId = appendCommittedCustomEntry(manager, CUSTOM_TYPE, data);
		// A buffered first entry cannot anchor a paid dispatch or supersede its recovery copy.
		try {
			manager.flushBufferedEntries();
		} catch (error) {
			if (!(error instanceof SessionAppendCommittedError) || error.receipt.sessionId !== receipt.scope.sessionId)
				throw error;
		}
		if (!manager.isEntryOnDurableBranch(entryId)) throw new Error("Peer receipt is not on the durable branch.");
		const entry = manager.getEntry(entryId);
		this.cached =
			this.manager() === manager && manager.getSessionId() === sessionId && entry?.type === "custom"
				? { manager, entry, sessionId, reviews, depth }
				: undefined;
		return entryId;
	}
}
