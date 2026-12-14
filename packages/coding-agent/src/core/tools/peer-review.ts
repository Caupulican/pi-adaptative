import { type Static, Type } from "typebox";
import type { PeerReviewController } from "../expert-routing/peer-review.ts";
import {
	PEER_DELIVERY_GUIDANCE,
	PEER_DISPOSITION_GUIDANCE,
	peerReviewId,
	peerReviewRequestSchema,
} from "../expert-routing/peer-review-contract.ts";
import { requiresVerification } from "../expert-routing/peer-review-journal.ts";
import type { ToolDefinition } from "../extensions/types.ts";

const resolutionSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 256 }),
		disposition: Type.Enum(["rejected", "repaired"]),
		evidence: Type.Array(
			Type.Object(
				{
					receiptId: Type.String({ minLength: 1, maxLength: 256 }),
					role: Type.Enum(["reproduction", "repair", "recheck"]),
				},
				{ additionalProperties: false },
			),
			{ minItems: 1, maxItems: 16 },
		),
	},
	{
		additionalProperties: false,
		description:
			"Closes a mandatory finding after you reproduced it: rejected needs reproduction evidence; repaired needs ordered reproduction, repair and recheck receipt ids. The host checks same-lane receipts against the current candidate; prose or an executor return cannot resolve a finding. A peer_review_evidence obligation is a missing-proof gap, not a defect: reject it with one fresh current-candidate reproduction receipt of the missing source/check evidence, or evidence of a justified narrower delivery claim that retains the limitation; no test is needed unless the owner asked. Ordinary defect findings still need the normal refutation or causal-repair proof.",
	},
);

const schema = Type.Object(
	{
		action: Type.Enum([
			"options",
			"review",
			"status",
			"recover_result",
			"dispose_attempt",
			"acknowledge",
			"obligations",
			"resolve",
		]),
		review: Type.Optional(peerReviewRequestSchema),
		resolution: Type.Optional(resolutionSchema),
		attempt: Type.Optional(
			Type.Object(
				{
					reviewId: Type.String({ minLength: 1, maxLength: 256 }),
					reason: Type.String({ minLength: 1, maxLength: 4000 }),
				},
				{ additionalProperties: false },
			),
		),
		acknowledgement: Type.Optional(
			Type.Object(
				{
					reviewId: Type.String({ minLength: 1, maxLength: 256 }),
					evidence: Type.String({ minLength: 1, maxLength: 4000 }),
				},
				{ additionalProperties: false, description: PEER_DISPOSITION_GUIDANCE },
			),
		),
	},
	{ additionalProperties: false },
);

export function createPeerReviewToolDefinition(controller: PeerReviewController): ToolDefinition {
	return {
		name: "peer",
		label: "Peer review",
		readOnly: true,
		neverDefer: true,
		description: `Get an independent review of a materially uncertain plan or a complex delivery in one checkout. Omit peer and thinkingLevel to use the owner's configured selection. Otherwise use options, which lists eligible models and effort. Equal effort is allowed. Stronger selection requires a listed strongerThinkingLevel and System One task-strength judgment. Plans are advisory. With System One enabled, handle each delivery report before another review of this checkout. ${PEER_DELIVERY_GUIDANCE} Use materially different evidence after a refusal. ${PEER_DISPOSITION_GUIDANCE} Keep unresolved limitations explicit. A later clean review cannot clear prior findings. A required delivery review must cover the current candidate. Root only. Workers report to their parent. An identical request reuses the stored result. Check status for pendingReviewIds, reviews and retainedReviews. After fixing storage use recover_result with attempt {reviewId, reason} on the owning branch to save a retained result or retry a failed registration without another model call, even when peer is disabled. Use dispose_attempt with attempt {reviewId, reason} only for an inspected, inactive pending or unavailable attempt without findings. An unavailable, incomplete or disposed review grants no validation.`,
		promptSnippet: "Peer review. Resolve findings",
		promptGuidelines: [
			"Use peer to consult an independent reviewer before committing to hard or materially uncertain plans, or before delivering complex or risky work, especially when the owner configured an advisor.",
			"Without a pinned advisor, start with peer options. Supply verbatim evidence and include newlyModifiedFiles on follow-ups. If reviewLoop.reconsiderApproach is true, reassess the design before retrying.",
		],
		parameters: schema,
		async execute(_toolCallId, input: Static<typeof schema>, signal, _onUpdate, context) {
			if (input.action === "dispose_attempt") {
				const result = input.attempt
					? await controller.disposeAttempt(input.attempt.reviewId, input.attempt.reason, signal)
					: { status: "unavailable", reason: "attempt with reviewId and reason is required" };
				return {
					content: [{ type: "text", text: JSON.stringify(result) }],
					details: result,
					isError: result.status === "unavailable",
				};
			}
			if (input.action === "status" || input.action === "acknowledge") {
				if (input.action === "status") {
					const result = controller.status();
					return {
						content: [{ type: "text", text: JSON.stringify(result) }],
						details: result,
						isError: false,
					};
				}
				const acknowledgement = input.acknowledgement;
				const reviewId = acknowledgement?.reviewId.trim();
				const evidence = acknowledgement?.evidence.trim();
				if (!acknowledgement || !reviewId || !evidence) {
					const unavailable = {
						status: "unavailable" as const,
						reason: "acknowledgement with reviewId and concrete evidence is required",
					};
					return {
						content: [{ type: "text", text: JSON.stringify(unavailable) }],
						details: unavailable,
						isError: true,
					};
				}
				try {
					const result = await controller.acknowledge(reviewId, evidence, signal);
					return {
						content: [{ type: "text", text: JSON.stringify(result) }],
						details: result,
						isError: false,
					};
				} catch (error) {
					const unavailable = {
						status: "unavailable" as const,
						reason: error instanceof Error ? error.message : String(error),
					};
					return {
						content: [{ type: "text", text: JSON.stringify(unavailable) }],
						details: unavailable,
						isError: true,
					};
				}
			}
			if (input.action === "obligations" || input.action === "resolve") {
				const verification = controller.verification;
				const outcome = !verification
					? { status: "unavailable", reason: "System One verification is unavailable" }
					: input.action === "obligations"
						? verification.status()
						: input.resolution
							? await verification.resolve(input.resolution, context?.executionContext?.sessionId, signal)
							: { status: "unresolved", reason: "resolution with finding ID and host receipt IDs is required" };
				const result =
					outcome.status === "obligations" && "obligations" in outcome
						? {
								...outcome,
								obligations: outcome.obligations.map((item) => {
									const reviewId = peerReviewId(item);
									return reviewId ? { reviewId, ...item } : item;
								}),
							}
						: outcome;
				// Failed results pass through the kernel's bounded diagnostic. Put the reason and
				// corrective action first, together, so JSON scaffolding cannot crowd out the repair.
				let text: string;
				if (result.status === "unresolved" && "reason" in result) {
					text = `Unresolved: ${result.reason}`;
					if ("nextAction" in result && result.nextAction) {
						text += `. ${result.nextAction}`;
					} else if ("remediation" in result && result.remediation) {
						text += `. ${result.remediation.nextAction}`;
					}
				} else {
					text = JSON.stringify(result);
				}
				return {
					content: [{ type: "text", text }],
					details: result,
					isError: result.status !== "obligations" && result.status !== "resolved",
				};
			}
			const result =
				input.action === "recover_result"
					? input.attempt
						? await controller.recoverResult(input.attempt.reviewId, input.attempt.reason, signal)
						: { status: "unavailable" as const, reason: "attempt with reviewId and reason is required" }
					: input.action === "options"
						? controller.options()
						: input.review
							? await controller.review(input.review, signal)
							: {
									status: "unavailable" as const,
									reason: "review is required; use peer options to discover eligible peers",
								};
			const { usage, ...payload } = "usage" in result ? result : { ...result, usage: undefined };
			const receipt =
				result.status === "reviewed" && !result.replayed && requiresVerification(result.stage, result.review)
					? {
							reviewId: result.reviewId,
							nextAction: controller.verification
								? `${PEER_DELIVERY_GUIDANCE} ${PEER_DISPOSITION_GUIDANCE}`
								: PEER_DISPOSITION_GUIDANCE,
							...payload,
						}
					: payload;
			return {
				content: [{ type: "text" as const, text: JSON.stringify(receipt) }],
				details: receipt,
				...(usage ? { usage } : {}),
				isError: result.status === "unavailable",
			};
		},
	};
}
