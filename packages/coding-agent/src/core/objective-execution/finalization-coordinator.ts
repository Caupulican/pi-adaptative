import { sanitizeDeliveryErrorText } from "../../kernel/delivery-intent.ts";
import type { GoalOwnerCorrection } from "../goals/goal-correction-contract.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { SystemOneDisabledError } from "../system-one/access.ts";
import {
	TerminalCompletionConflictError,
	type TerminalCompletionProof,
	TerminalHookRejectedError,
} from "../system-one/completion-proof.ts";
import type { DeliveryBundle, DeliveryTerminalStatus, SideEffectReceipt } from "./delivery-bundle.ts";
import { deliveryReceiptFailed } from "./delivery-coordinator.ts";
import { formatDeliveryReceiptEndpoint, formatDeliveryReceiptRegistry } from "./delivery-intent.ts";
import { judgeTransition, type TransitionCertificate, type TransitionCertifier } from "./transition-judgment.ts";

function sanitizeReceiptForReview<T extends { readonly endpoint?: string; readonly registry?: string }>(
	receipt: SideEffectReceipt<T> | undefined,
): SideEffectReceipt<T> | undefined {
	if (!receipt) return receipt;
	let detail = receipt.detail;
	if (detail && (detail.endpoint !== undefined || detail.registry !== undefined)) {
		const { registry, ...rest } = detail;
		const cleanReg = registry !== undefined ? formatDeliveryReceiptRegistry(registry) : undefined;
		detail = {
			...rest,
			...(rest.endpoint !== undefined ? { endpoint: formatDeliveryReceiptEndpoint(rest.endpoint) } : {}),
			...(cleanReg ? { registry: cleanReg } : {}),
		} as T;
	}
	if (receipt.state === "failed") {
		return {
			...receipt,
			error: redactKnownSecrets(sanitizeDeliveryErrorText(receipt.error)),
			...(detail !== undefined ? { detail } : {}),
		};
	}
	return detail !== undefined && detail !== receipt.detail ? { ...receipt, detail } : receipt;
}

function sanitizeErrorOnlyReceipt<T>(receipt: SideEffectReceipt<T> | undefined): SideEffectReceipt<T> | undefined {
	if (receipt?.state !== "failed") return receipt;
	return { ...receipt, error: redactKnownSecrets(sanitizeDeliveryErrorText(receipt.error)) };
}

function sanitizeDeliveryBundleForReview(bundle: DeliveryBundle): DeliveryBundle {
	const sideEffects = bundle.side_effects;
	if (!sideEffects) return bundle;
	return {
		...bundle,
		side_effects: {
			...sideEffects,
			...(sideEffects.commit !== undefined ? { commit: sanitizeErrorOnlyReceipt(sideEffects.commit) } : {}),
			...(sideEffects.push !== undefined ? { push: sanitizeReceiptForReview(sideEffects.push) } : {}),
			...(sideEffects.tag !== undefined ? { tag: sanitizeErrorOnlyReceipt(sideEffects.tag) } : {}),
			...(sideEffects.tag_push !== undefined ? { tag_push: sanitizeReceiptForReview(sideEffects.tag_push) } : {}),
			...(sideEffects.publish !== undefined ? { publish: sanitizeReceiptForReview(sideEffects.publish) } : {}),
			...(sideEffects.github_release !== undefined
				? { github_release: sanitizeErrorOnlyReceipt(sideEffects.github_release) }
				: {}),
			...(sideEffects.deploy !== undefined
				? { deploy: sideEffects.deploy.map((entry) => sanitizeErrorOnlyReceipt(entry)!) }
				: {}),
		},
	};
}

/**
 * JEV-027 and the terminal store transition. No repo mutation runs here.
 * The terminal hook is a read-only notification inside commitTerminalCompletion, before complete is stored.
 */
export async function finalizeDelivery(input: {
	readonly bundle: DeliveryBundle;
	readonly pendingVerification?: readonly string[];
	readonly evidenceRevision: number;
	readonly ownerCorrection?: GoalOwnerCorrection;
	readonly holdOnUnsettled?: boolean;
	readonly signal?: AbortSignal;
	readonly steeringPlane?: TransitionCertifier<TransitionCertificate>;
	readonly systemOne?: {
		commitTerminalCompletion(proof: TerminalCompletionProof, options?: { signal?: AbortSignal }): Promise<void>;
	};
}): Promise<{
	readonly status: "complete" | "unrecoverable" | "incomplete" | "semantic_gate_unavailable";
	readonly bundle: DeliveryBundle;
	readonly reasonCodes: readonly string[];
}> {
	let bundle = input.bundle;
	// Delivery has already run. A rejected terminal proof must retain those receipts and report the rejection.
	function finish<S extends DeliveryTerminalStatus>(status: S, reasonCodes: readonly string[]) {
		const delivery: DeliveryBundle = {
			...bundle,
			terminal_status: status,
			...(status === "complete" ? {} : { failed_gates: [...(bundle.failed_gates ?? []), ...reasonCodes] }),
		};
		return { status, reasonCodes, bundle: delivery };
	}

	if (input.pendingVerification) return finish("incomplete", input.pendingVerification);
	if (bundle.side_effects && deliveryReceiptFailed(bundle.side_effects))
		return finish("unrecoverable", ["delivery_side_effect_failed"]);

	if (input.steeringPlane) {
		const reviewBundle = sanitizeDeliveryBundleForReview(bundle);
		const judgment = await judgeTransition(
			input.steeringPlane,
			"JEV-027",
			{
				...reviewBundle,
				candidateSnapshot: reviewBundle.candidate_snapshot,
				...(input.ownerCorrection ? { ownerCorrection: input.ownerCorrection } : {}),
			},
			{
				objectiveId: bundle.objective_id,
				evidenceRevision: input.evidenceRevision,
				signal: input.signal,
				holdOnUnsettled: input.holdOnUnsettled,
				onAdvisory: (advice) => {
					bundle = { ...bundle, limitations: [...bundle.limitations, advice] };
				},
			},
		);
		if (judgment.certificate) {
			bundle = {
				...bundle,
				steering_certificate_refs: [
					...(bundle.steering_certificate_refs ?? []),
					judgment.certificate.certificate_id,
				],
			};
		}
		if (judgment.kind === "held") return finish("semantic_gate_unavailable", judgment.reasonCodes);
		if (judgment.kind === "judged" && judgment.certificate.semantic_outcome !== "pass") {
			return finish("incomplete", [
				"delivery_certificate_rejected",
				...(judgment.certificate.failed_semantic_predicates ?? []),
			]);
		}
	}

	if (!input.systemOne && input.holdOnUnsettled)
		return finish("semantic_gate_unavailable", ["system_one_required_but_unavailable"]);
	if (input.systemOne) {
		try {
			await input.systemOne.commitTerminalCompletion(
				{
					objectiveId: bundle.objective_id,
					candidateDigest: bundle.candidate_snapshot?.digest ?? bundle.diff_digest ?? "unknown",
					ownerCorrectionEntryId: input.ownerCorrection?.ownerEntryId,
					deliveryCertificateId: bundle.steering_certificate_refs?.at(-1),
					finalCommit: bundle.final_commit,
					pushRefs: bundle.push_refs,
				},
				{ signal: input.signal },
			);
		} catch (error) {
			if (error instanceof SystemOneDisabledError)
				return finish("semantic_gate_unavailable", ["system_one_disabled"]);
			if (error instanceof TerminalCompletionConflictError || error instanceof TerminalHookRejectedError) {
				return finish("unrecoverable", [
					"terminal_completion_rejected",
					error instanceof TerminalCompletionConflictError ? error.reason : error.message,
				]);
			}
			throw error;
		}
	}

	return finish("complete", ["completion_passed"]);
}
