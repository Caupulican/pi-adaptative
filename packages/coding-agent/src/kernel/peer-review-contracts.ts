/** Pure Layer 0 constants and structural contracts replacing L2B -> L3 `core/expert-routing/*` and `core/model-router/*` type/constant edges. */

export const PEER_REVIEW_SOURCE = "peer_review";
export const PEER_REVIEW_EVIDENCE_SOURCE = "peer_review_evidence";
export const PEER_REPORT_PREFIX = "peer_review:";
export const PEER_DISPOSITION_GUIDANCE =
	'After investigating every item, the root may use peer {action:"acknowledge", acknowledgement:{reviewId,evidence}} for the whole report. Use reviews[].reviewId from peer status and concrete evidence. This is root_decision_only and grants no validation.';

export function peerReviewId(item: { source: string; reportId?: string }): string | undefined {
	if (item.source !== PEER_REVIEW_SOURCE && item.source !== PEER_REVIEW_EVIDENCE_SOURCE) return;
	return item.reportId?.startsWith(PEER_REPORT_PREFIX) ? item.reportId.slice(PEER_REPORT_PREFIX.length) : undefined;
}

export interface WorkerTaskFitInput {
	readonly instructions: string;
	readonly objective: string;
	readonly model: string;
	readonly thinkingLevel: string;
	readonly role: string;
}

export const supersededQuestionId = (index: number): string => `superseded_${index}`;
export const lightweightQuestionId = (index: number): string => `lightweight_${index}`;
export const ROUTE_CHOICE_QUESTION_ID = "route_choice";
export const MAX_ROUTE_CHOICE_REQUEST_CHARACTERS = 4_000;
export const MODEL_POOLS = ["subscription", "metered", "local"] as const;
export type ModelPool = (typeof MODEL_POOLS)[number];
export type ModelPoolChange = Partial<Record<ModelPool, boolean>>;
