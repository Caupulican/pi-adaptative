/** Owns peer work between a branch reservation and its durable report, including interrupted publication. */
import type { PeerReviewResult } from "./peer-review.ts";
import type { PeerRuntime } from "./peer-review-context.ts";
import type { PeerReport } from "./peer-review-contract.ts";
import {
	MAX_REVIEWS,
	type PeerReviewReceipt,
	pendingVerification,
	requiresVerification,
	samePeerAttempt,
} from "./peer-review-journal.ts";
import { recoveredAssessment } from "./peer-review-session.ts";
import type { ReviewerSession } from "./peer-session-store.ts";

interface Reservation {
	readonly pendingEntryId: string;
	readonly receipt: PeerReviewReceipt;
}

export type PeerReviewRun = Reservation & { readonly promise: Promise<PeerReviewResult> } & (
		| { phase: "reserved" | "running" }
		| { phase: "recovering"; retained: RetainedPeerReview }
	);

export interface RetainedPeerReview extends Reservation {
	readonly phase: "retained";
	readonly source: "memory";
	readonly result: Extract<PeerReviewResult, { status: "reviewed" }>;
	readonly staleReason?: string;
}

type PeerAttempt =
	| PeerReviewRun
	| RetainedPeerReview
	| { phase: "retained"; source: "storage"; session: ReviewerSession; report: PeerReport }
	| { phase: "unreadable"; error: Error }
	| { phase: "unresolved" | "unavailable" | "disposed" | "report_saved" | "registration_pending" | "registered" };

export function retainedPeerReport(attempt: PeerAttempt): PeerReport | undefined {
	if (attempt.phase === "recovering") return attempt.retained.result.review;
	if (attempt.phase !== "retained") return;
	return attempt.source === "memory" ? attempt.result.review : attempt.report;
}

/** Work is keyed by the pending branch entry. Replays require the original binding and the published entry. */
export class PeerReviewAttempts {
	private readonly work = new Map<string, PeerReviewRun | RetainedPeerReview>();
	private readonly results = new Map<
		string,
		Pick<PeerReviewReceipt, "key" | "sessionBinding"> & { result: PeerReviewResult }
	>();

	get full(): boolean {
		return this.work.size >= MAX_REVIEWS;
	}

	get capacity() {
		let active = 0;
		for (const slot of this.work.values()) if (slot.phase !== "retained") active++;
		return { active, retained: this.work.size - active, maximum: MAX_REVIEWS };
	}

	local(runtime: PeerRuntime, receipt: PeerReviewReceipt) {
		if (receipt.outcome !== "pending" || receipt.attemptDisposition) return;
		for (const slot of this.work.values()) {
			if (samePeerAttempt(slot.receipt, receipt) && runtime.hasBranchEntry(slot.pendingEntryId)) return slot;
		}
	}

	/** A pending journal row outlives the process. Absence of a live writer is not proof of failure. */
	resolve(runtime: PeerRuntime, receipt: PeerReviewReceipt): PeerAttempt {
		if (receipt.outcome === "reviewed") {
			if (pendingVerification(receipt) && runtime.isSystemOneEnabled()) return { phase: "registration_pending" };
			return {
				phase:
					receipt.verificationRecorded && requiresVerification(receipt.stage, receipt)
						? "registered"
						: "report_saved",
			};
		}
		if (receipt.attemptDisposition) return { phase: "disposed" };
		if (receipt.outcome === "unavailable") return { phase: "unavailable" };
		const local = this.local(runtime, receipt);
		if (local) return local;
		if (receipt.sessionBinding) {
			try {
				const saved = runtime.sessions.recover(receipt.sessionBinding, receipt.key);
				const result = saved
					? { session: saved.session, report: recoveredAssessment(saved).report }
					: runtime.journal.publishedAttempt(receipt);
				if (result) return { phase: "retained", source: "storage", ...result };
			} catch {
				return {
					phase: "unreadable",
					error: new Error(
						"Cannot read the saved peer result. Repair its storage before recovery, disposal or retry.",
					),
				};
			}
		}
		return { phase: "unresolved" };
	}

	protectedIds(runtime: PeerRuntime, reviews: readonly PeerReviewReceipt[] = []): Set<string> {
		const keys = new Set<string>();
		for (const slot of this.work.values()) {
			if (runtime.hasBranchEntry(slot.pendingEntryId)) keys.add(slot.receipt.key);
		}
		// Only a new admission can evict someone else's saved recovery copy.
		for (const review of reviews) {
			if (review.outcome !== "pending" || keys.has(review.key)) continue;
			const { phase } = this.resolve(runtime, review);
			if (phase === "retained" || phase === "unreadable") keys.add(review.key);
		}
		return keys;
	}

	cached(runtime: PeerRuntime, receipt: PeerReviewReceipt) {
		for (const [id, cached] of this.results) {
			if (samePeerAttempt(cached, receipt) && runtime.hasBranchEntry(id)) return cached.result;
		}
	}

	/** Install the joinable promise before calling out without awaiting it, so bounded waits can detach cleanly. */
	start(
		input: Reservation | RetainedPeerReview,
		execute: (run: PeerReviewRun) => Promise<PeerReviewResult>,
	): PeerReviewRun {
		const { pendingEntryId, receipt } = input;
		const retained = "phase" in input ? input : undefined;
		if (this.work.get(pendingEntryId) !== retained) throw new Error("Peer attempt already changed.");
		const reservation = Promise.withResolvers<PeerReviewResult>();
		const run: PeerReviewRun = {
			pendingEntryId,
			receipt,
			...(retained ? { phase: "recovering" as const, retained } : { phase: "reserved" as const }),
			promise: reservation.promise,
		};
		this.work.set(pendingEntryId, run);
		const done = execute(run).finally(() => {
			if (this.work.get(pendingEntryId) === run) {
				if (retained) this.work.set(pendingEntryId, retained);
				else this.work.delete(pendingEntryId);
			}
		});
		reservation.resolve(done);
		return run;
	}

	/** Install the joinable promise before calling out. A failed recovery returns the exact retained result. */
	async run(
		input: Reservation | RetainedPeerReview,
		execute: (run: PeerReviewRun) => Promise<PeerReviewResult>,
	): Promise<PeerReviewResult> {
		return this.start(input, execute).promise;
	}

	assertCurrent(runtime: PeerRuntime, run: PeerReviewRun): void {
		const message = "The peer attempt or its owning branch changed.";
		if (this.work.get(run.pendingEntryId) !== run || !runtime.hasBranchEntry(run.pendingEntryId))
			throw new Error(message);
		runtime.journal.unchangedReviews(run.receipt, message);
	}

	dispatch(runtime: PeerRuntime, run: PeerReviewRun): void {
		this.assertCurrent(runtime, run);
		if (run.phase !== "reserved") throw new Error("The peer attempt cannot be dispatched twice.");
		run.phase = "running";
	}

	retain(run: PeerReviewRun, result: RetainedPeerReview["result"], staleReason?: string): void {
		if (this.work.get(run.pendingEntryId) !== run) return;
		this.work.set(run.pendingEntryId, {
			phase: "retained",
			source: "memory",
			pendingEntryId: run.pendingEntryId,
			receipt: run.receipt,
			result: { ...result, usage: undefined },
			staleReason,
		});
	}

	published(run: PeerReviewRun, entryId: string, result: PeerReviewResult): void {
		if (this.work.get(run.pendingEntryId) !== run) return;
		this.work.delete(run.pendingEntryId);
		const { key, sessionBinding } = run.receipt;
		const stored = result.status === "pending" ? result : { ...result, usage: undefined };
		this.results.set(entryId, { key, sessionBinding, result: stored });
		while (this.results.size > MAX_REVIEWS) this.results.delete(this.results.keys().next().value!);
	}
}
