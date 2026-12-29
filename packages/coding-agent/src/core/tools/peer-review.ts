import { type Static, Type } from "typebox";
import { bindReviewFailureUsage, PEER_PLAN_GUIDANCE } from "../delegation/review-loop.ts";
import type { PeerReviewController } from "../expert-routing/peer-review.ts";
import {
	PEER_DELIVERY_GUIDANCE,
	PEER_DISPOSITION_GUIDANCE,
	peerConsultationSchema,
	peerReviewId,
	peerReviewRequestSchema,
} from "../expert-routing/peer-review-contract.ts";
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
			"consult",
		]),
		...peerConsultationSchema.properties,
		waitMs: Type.Optional(Type.Integer({ description: "Max foreground wait ms." })),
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
		description: `${PEER_PLAN_GUIDANCE} Consult asks a tool-free peer on the lead provider, API and endpoint about bounded, redacted active work. Use review for delivery. New calls incur usage. Omit peer and thinkingLevel for configured defaults or see options. Stronger requires a distinct model, higher effort and System One judgment. Resolve each delivery report before another delivery review of this checkout. ${PEER_DELIVERY_GUIDANCE} ${PEER_DISPOSITION_GUIDANCE} A later clean review cannot clear earlier findings. Root only. Workers report to their parent. Identical requests reuse saved results. Status shows reviews[].attemptState, pendingReviewIds, retainedReviews and recoveryErrors. Use recover only for an unavailable or disposed attempt after addressing the cause. Unresolved means no saved report. After fixing storage use recover_result with attempt {reviewId, reason} on the owning branch to save a retained result or retry a failed registration without another model call, even when peer is disabled. Use dispose_attempt with attempt {reviewId, reason} only for an inspected, inactive pending or unavailable attempt without findings. An unavailable, incomplete or disposed review grants no validation.`,
		promptSnippet: "Critique",
		promptGuidelines: [
			"Consult for advice on the lead endpoint. Bring contradictions back with current evidence. Without a pin, consult uses the eligible lead model and review needs a peer from options.",
			"For delivery review, supply verbatim evidence and include newlyModifiedFiles on follow-ups. If reviewLoop.reconsiderApproach is true, reassess the design before retrying.",
		],
		parameters: schema,
		async execute(toolCallId, input: Static<typeof schema>, signal, _onUpdate, context) {
			if (input.action !== "consult" && ("question" in input || "recover" in input)) {
				const unavailable = {
					status: "unavailable" as const,
					reason: "Top-level question and recover are only valid for consult.",
				};
				return {
					content: [{ type: "text", text: JSON.stringify(unavailable) }],
					details: unavailable,
					isError: true,
				};
			}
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
			const { action: _action, waitMs, ...consultation } = input;
			if (waitMs !== undefined && (waitMs < 0 || waitMs > 600_000)) {
				return {
					content: [{ type: "text", text: "waitMs must be between 0 and 600000" }],
					details: { status: "unavailable" as const, reason: "waitMs must be between 0 and 600000" },
					isError: true,
				};
			}
			const result =
				input.action === "consult"
					? await controller.consult(consultation, signal, waitMs)
					: input.action === "recover_result"
						? input.attempt
							? await controller.recoverResult(input.attempt.reviewId, input.attempt.reason, signal)
							: { status: "unavailable" as const, reason: "attempt with reviewId and reason is required" }
						: input.action === "options"
							? controller.options()
							: input.action === "review" && input.review
								? await controller.review(input.review, signal, waitMs)
								: {
										status: "unavailable" as const,
										reason: "review is required; use peer options to discover eligible peers",
									};
			const { usage: paid, ...payload } = "usage" in result ? result : { ...result, usage: undefined };
			const usage =
				paid &&
				(input.action === "review" || input.action === "consult") &&
				result.status === "reviewed" &&
				!result.replayed &&
				result.reviewId &&
				result.review.verdict === "findings" &&
				result.reviewLoop
					? bindReviewFailureUsage(paid, toolCallId, result.reviewId, result.reviewLoop.failedRounds)
					: paid;
			const receipt =
				"leadMustResolve" in result && result.leadMustResolve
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
