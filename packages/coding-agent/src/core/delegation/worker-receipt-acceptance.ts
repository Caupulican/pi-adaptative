import type { WorkerReceiptFacts, WorkerResultReceipts } from "../orchestration/worker-result-receipts.ts";
import type { WorkerRunOutcome } from "./worker-runner.ts";

/** Called after host findings, before independent verification replaces the public outcome. */
export function recordWorkerReceiptAcceptance(
	facts: WorkerReceiptFacts,
	outcome: WorkerRunOutcome,
	verificationRequired: boolean,
	readOnlySurvey = false,
): WorkerResultReceipts {
	if (facts.status === "unavailable") return { version: 1, ...facts };
	const { claim, acceptance } = outcome;
	const hasBoundInconclusive = (claim.report?.inconclusiveRequirements?.length ?? 0) > 0;
	const hasInconclusive = (claim.inconclusive?.length ?? 0) > 0 || hasBoundInconclusive;
	const allowFreeInconclusive =
		readOnlySurvey && !verificationRequired && claim.changedFiles.length === 0 && !hasBoundInconclusive;
	const noBlockersOrAdverseVerdict =
		claim.status === "completed" &&
		(claim.blockers?.length ?? 0) === 0 &&
		(claim.hostFindings?.length ?? 0) === 0 &&
		!claim.ownerFollowUp &&
		(!claim.hostVerdict || claim.hostVerdict.verdict === "accepted");
	const clean = noBlockersOrAdverseVerdict && (!hasInconclusive || allowFreeInconclusive);
	// The gate has already validated scope in this branch. Acknowledgement can settle only
	// completed claims without blockers, host findings, owner follow-ups, or adverse host verdicts.
	const reviewOnly =
		noBlockersOrAdverseVerdict &&
		!hasInconclusive &&
		acceptance.outcome === "ask-user" &&
		acceptance.reasonCode === "parent_review_required";
	const disposition = clean && outcome.accepted ? "accepted" : reviewOnly ? "parent_review" : "rejected";
	return {
		version: 1,
		...facts,
		acceptance: {
			disposition,
			verificationRequired,
			reasonCode:
				disposition === "accepted"
					? "worker_receipts_accepted"
					: disposition === "parent_review"
						? acceptance.reasonCode
						: !clean
							? "worker_receipts_unsettled"
							: acceptance.reasonCode,
		},
	};
}
