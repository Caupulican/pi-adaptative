/** Links durable peer deliveries to their receiving verification lane and controls admission of follow-up reviews. */
import type { VerificationCoordinator } from "../system-one/verification-coordinator.ts";
import {
	PEER_DELIVERY_GUIDANCE,
	PEER_DISPOSITION_GUIDANCE,
	PEER_REPORT_PREFIX,
	peerReportId,
	peerReportObligationGroups,
} from "./peer-review-contract.ts";
import {
	type PeerReviewReceipt,
	type PeerReviewScope,
	pendingVerification,
	requiresVerification,
	sameObjective,
	sameReviewCheckout,
} from "./peer-review-journal.ts";

export type PeerVerification = Pick<
	VerificationCoordinator,
	| "status"
	| "resolve"
	| "acknowledgePeerFindings"
	| "openPeerReports"
	| "requireReport"
	| "releaseReport"
	| "reconcileReports"
	| "adoptLegacyPeerReportIds"
>;

/** If the lane is unavailable a registered finding stays outstanding until the lane can be inspected. */
export function deliveryNeedsAttention(review: PeerReviewReceipt, open?: ReadonlyMap<string, string>): boolean {
	if (review.outcome !== "reviewed" || !requiresVerification(review.stage, review)) return false;
	return open?.has(review.key) || pendingVerification(review) || (!open && !review.settled && !review.acknowledgement);
}

/**
 * @deprecated Use `requireReport` to persist the report ID with each new peer obligation.
 * Remove this backfill once supported journals no longer contain peer obligations without a report ID.
 */
export function adoptLegacyVerification(verification: PeerVerification, reviews: readonly PeerReviewReceipt[]): void {
	// Establish ownership across the whole branch before narrowing to the objective allowed to acknowledge it.
	verification.adoptLegacyPeerReportIds(
		reviews
			.filter(
				(review) =>
					review.outcome === "reviewed" &&
					review.stage !== "plan" &&
					!review.attemptDisposition &&
					!review.acknowledgement &&
					!review.settled,
			)
			.map((review) => ({
				reportId: peerReportId(review.key),
				operationCwd: review.operationCwd,
				entries: peerReportObligationGroups(review.findings, review.limitations, review.stage, review.key).flatMap(
					(group) => group.reasons.map((reason) => ({ source: group.source, reason })),
				),
			})),
	);
}

export function reconcilePeerReports(verification: PeerVerification, reviews: readonly PeerReviewReceipt[]): void {
	adoptLegacyVerification(verification, reviews);
	verification.reconcileReports(
		PEER_REPORT_PREFIX,
		reviews.filter(pendingVerification).map((review) => peerReportId(review.key)),
		reviews.filter((review) => review.outcome !== "reviewed").map((review) => peerReportId(review.key)),
	);
}

/** Refuse a fresh paid delivery on this checkout. Identical replay and retained-result recovery run first. */
export function deliveryBlocker(
	reviews: readonly PeerReviewReceipt[],
	scope: PeerReviewScope,
	cwd: string | undefined,
	key: string,
	protectedIds: ReadonlySet<string>,
	open?: ReadonlyMap<string, string>,
) {
	for (const review of reviews) {
		if (review.stage !== "delivery" || review.key === key) continue;
		if (!sameReviewCheckout(open?.get(review.key) ?? review.operationCwd, cwd)) continue;
		if (
			review.outcome === "pending" &&
			!review.attemptDisposition &&
			(sameObjective(review.scope, scope) || protectedIds.has(review.key))
		)
			return {
				reviewId: review.key,
				reason:
					"A delivery review is pending for this checkout. Inspect peer status and wait, recover its retained result or dispose an inactive attempt first.",
			};
		if (open && pendingVerification(review))
			return {
				reviewId: review.key,
				reason:
					"This delivery is saved but its verification registration is incomplete. Fix storage and use peer recover_result with this reviewId before another review.",
			};
		if (sameObjective(review.scope, scope) && deliveryNeedsAttention(review, open))
			return {
				reviewId: review.key,
				reason: `Resolve the open delivery report ${review.key} before another review of this checkout. ${PEER_DELIVERY_GUIDANCE} ${PEER_DISPOSITION_GUIDANCE}`,
			};
	}
	// Forks and later objectives can inherit mandatory findings without authority over the original report.
	if (open)
		for (const [reviewId, path] of open) {
			if (sameReviewCheckout(path, cwd))
				return {
					reviewId,
					reason:
						"This checkout still has findings from another objective or branch. Inspect peer obligations and use peer resolve with fresh same-lane receipts before another delivery review.",
				};
		}
}
