import { Type } from "typebox";

export const PEER_REVIEW_SOURCE = "peer_review";
export const PEER_REVIEW_EVIDENCE_SOURCE = "peer_review_evidence";

export const peerReportId = (key: string): string => `peer_review:${key}`;

/** A report disposition records the lead's decision separately from receipt-based validation. */
export const PEER_DISPOSITION_GUIDANCE =
	'After investigating every item, the root may use peer {action:"acknowledge", acknowledgement:{reviewKey,evidence}} for the whole report. Use reviews[].key from peer status and concrete evidence. This is root_decision_only and grants no validation.';

/** Formats one peer finding or evidence gap into its canonical verification obligation reason string. */
export function peerFindingReason(finding: { summary: string; requiredCheck: string; evidence: string }): string {
	return `${finding.summary}: ${finding.requiredCheck}. Evidence: ${finding.evidence}`;
}

/** Converts plan/delivery limitations into evidence-gap items for verification registration or obligation matching. */
export function buildPeerEvidenceGaps(limitations: readonly string[], stage: string, identity: string) {
	return limitations.map((limitation) => ({
		summary: `Peer review evidence gap (${stage}, ${identity})`,
		evidence: limitation,
		requiredCheck:
			"Resolve this missing proof with current-candidate source or permitted check evidence in this receiving lane, or establish the stated review scope with its limitation retained. A limitation is not a defect allegation. Optional runtime checks remain limitations when not authorized; this finding does not authorize tests. A successful tool exit or another clean review alone cannot resolve the gap.",
	}));
}

/** Groups findings and evidence gaps into verification registration entries. */
export function peerReportFindingGroups(
	findings: readonly { summary: string; requiredCheck: string; evidence: string }[],
	evidenceGaps: readonly { summary: string; requiredCheck: string; evidence: string }[],
): { source: string; reasons: string[] }[] {
	return [
		{ source: PEER_REVIEW_SOURCE, findings },
		{ source: PEER_REVIEW_EVIDENCE_SOURCE, findings: evidenceGaps },
	]
		.filter((group) => group.findings.length > 0)
		.map((group) => ({
			source: group.source,
			reasons: group.findings.map(peerFindingReason),
		}));
}

/** Builds grouped source/reason entries for one reviewed peer report. */
export function peerReportObligationGroups(
	findings: readonly { summary: string; requiredCheck: string; evidence: string }[],
	limitations: readonly string[],
	stage: string,
	identity: string,
): { source: string; reasons: string[] }[] {
	return peerReportFindingGroups(findings, buildPeerEvidenceGaps(limitations, stage, identity));
}

/** One finding contract for provider responses and durable advisor receipts. */
export const peerFindingsSchema = Type.Array(
	Type.Object(
		{
			summary: Type.String({ minLength: 1, maxLength: 1000 }),
			evidence: Type.String({ minLength: 1, maxLength: 1000 }),
			requiredCheck: Type.String({ minLength: 1, maxLength: 1000 }),
		},
		{ additionalProperties: false },
	),
	{ maxItems: 8 },
);
