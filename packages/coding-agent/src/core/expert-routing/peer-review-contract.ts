import { type Static, type TSchema, Type } from "typebox";
import { ORCHESTRATION_THINKING_LEVEL_SCHEMA } from "../orchestration/thinking-level-schema.ts";
import { MAX_ROUTE_CHOICE_REQUEST_CHARACTERS } from "./system-one-choice.ts";

export const PEER_REVIEW_SOURCE = "peer_review";
export const PEER_REVIEW_EVIDENCE_SOURCE = "peer_review_evidence";

export const PEER_REPORT_PREFIX = "peer_review:";
export const peerReportId = (reviewId: string): string => `${PEER_REPORT_PREFIX}${reviewId}`;

export function peerReviewId(item: { source: string; reportId?: string }): string | undefined {
	if (item.source !== PEER_REVIEW_SOURCE && item.source !== PEER_REVIEW_EVIDENCE_SOURCE) return;
	return item.reportId?.startsWith(PEER_REPORT_PREFIX) ? item.reportId.slice(PEER_REPORT_PREFIX.length) : undefined;
}

export const PEER_DELIVERY_GUIDANCE =
	"Inspect peer status. Investigate every item, repair confirmed defects and recheck. With System One enabled, inspect peer obligations and use peer resolve with same-lane receipts for each repair or refutation. Keep unproven limitations explicit.";

/** A report disposition records the lead's decision separately from receipt-based validation. */
export const PEER_DISPOSITION_GUIDANCE =
	'After investigating every item, the root may use peer {action:"acknowledge", acknowledgement:{reviewId,evidence}} for the whole report. Use reviews[].reviewId from peer status and concrete evidence. This is root_decision_only and grants no validation.';

/** Formats one peer finding or evidence gap into its canonical verification obligation reason string. */
export function peerFindingReason(finding: { summary: string; requiredCheck: string; evidence: string }): string {
	return `${finding.summary}: ${finding.requiredCheck}. Evidence: ${finding.evidence}`;
}

/** Converts plan/delivery limitations into evidence-gap items for verification registration or obligation matching. */
function buildPeerEvidenceGaps(limitations: readonly string[], stage: string, identity: string) {
	return limitations.map((limitation) => ({
		summary: `Peer review evidence gap (${stage}, ${identity})`,
		evidence: limitation,
		requiredCheck:
			"Resolve this missing proof with current-candidate source or permitted check evidence in this receiving lane, or establish the stated review scope with its limitation retained. A limitation is not a defect allegation. Optional runtime checks remain limitations when not authorized; this finding does not authorize tests. A successful tool exit or another clean review alone cannot resolve the gap.",
	}));
}

/** Groups findings and evidence gaps into verification registration entries. */
function peerReportFindingGroups(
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

export const peerReviewRequestSchema = Type.Object(
	{
		peer: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 256,
				description: "Exact provider/model reference from peer options. Omit when the owner selected a peer.",
			}),
		),
		thinkingLevel: Type.Optional(ORCHESTRATION_THINKING_LEVEL_SCHEMA),
		selection: Type.Optional(Type.Enum(["independent", "stronger"])),
		recover: Type.Optional(
			Type.Boolean({
				description:
					"Explicitly retry a previously unavailable review after its cause was addressed; never reroll a completed review.",
			}),
		),
		stage: Type.Union([Type.Literal("plan"), Type.Literal("delivery")]),
		objective: Type.String({ minLength: 1, maxLength: MAX_ROUTE_CHOICE_REQUEST_CHARACTERS / 2 }),
		artifact: Type.String({
			minLength: 1,
			maxLength: 24_000,
			description: "Complete relevant plan or change snapshot to review.",
		}),
		evidence: Type.String({
			minLength: 1,
			maxLength: 48_000,
			description:
				"The text the reviewer must be able to quote verbatim: paste the relevant source, diff, check output, adverse findings and limitations. The reviewer has no file access, so a file:line reference alone is not evidence and its findings cannot be grounded.",
		}),
		newlyModifiedFiles: Type.Optional(
			Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
				maxItems: 64,
				description:
					"Use absolute paths or paths relative to the session or explicit review cwd. Use absolute paths if ambiguous. One checkout per review.",
			}),
		),
		cwd: Type.Optional(
			Type.String({ minLength: 1, maxLength: 1000, description: "Working directory of the reviewed checkout." }),
		),
		scope: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
	},
	{ additionalProperties: false },
);
export type PeerReviewRequest = Static<typeof peerReviewRequestSchema>;

/** A consultation asks for advice on this request. Only an explicit review can claim delivery coverage. */
export const peerConsultationSchema = Type.Object(
	{
		question: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: MAX_ROUTE_CHOICE_REQUEST_CHARACTERS / 2,
				description: "Optional focus for a critique of the active work. Omit for a general challenge.",
			}),
		),
		recover: peerReviewRequestSchema.properties.recover,
	},
	{ additionalProperties: false },
);
export type PeerConsultation = Static<typeof peerConsultationSchema>;

function findingsSchema<T extends TSchema>(evidence: T) {
	return Type.Array(
		Type.Object(
			{
				summary: Type.String({ minLength: 1, maxLength: 1000 }),
				evidence,
				requiredCheck: Type.String({ minLength: 1, maxLength: 1000 }),
			},
			{ additionalProperties: false },
		),
		{ maxItems: 8 },
	);
}

const quotation = Type.String({ minLength: 1, maxLength: 1000 });
export const peerFindingsSchema = findingsSchema(quotation);

// Eight short excerpts plus their separators fit the journal's existing 1,000-character field.
const reviewerEvidence = Type.Union(
	[quotation, Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { minItems: 1, maxItems: 8 })],
	{
		description:
			"Copy one verbatim passage from the current artifact or evidence. For separate passages use an array of exact strings. Put explanations and source labels in summary. Do not add prose, markup or ellipses to quotations.",
	},
);

export const reportSchema = Type.Object(
	{
		verdict: Type.Union([
			Type.Literal("no_findings"),
			Type.Literal("findings"),
			Type.Literal("insufficient_evidence"),
		]),
		summary: Type.String({ minLength: 1, maxLength: 2000 }),
		findings: findingsSchema(reviewerEvidence),
		limitations: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 8 }),
	},
	{ additionalProperties: false },
);
export type PeerResponse = Static<typeof reportSchema>;
export type PeerReport = Omit<PeerResponse, "findings"> & { findings: Static<typeof peerFindingsSchema> };
