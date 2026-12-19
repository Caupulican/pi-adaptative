/** Worker failure settlement uses canonical usage and terminal evidence without another progress checkpoint. */

import type { WorkerClaim, WorkerHostFinding } from "../../kernel/autonomy-contracts.ts";
import { causeHeadline } from "../../kernel/utils/error-text.ts";
import { providerUsageFromAttemptUsage } from "../orchestration/attempt-usage.ts";
import { WorkerCheckpointCapacityError } from "../orchestration/checkpoint-retention.ts";
import type { AttemptUsageSnapshot } from "../orchestration/contracts.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import type { WorkerLifecycle } from "./worker-lifecycle.ts";
import { interruptedWorkerMutationFields } from "./worker-mutation-evidence.ts";
import { type FinalizeWorkerClaimInput, finalizeWorkerClaim } from "./worker-terminal-finalizer.ts";

/** A failure can reach a receipt, the terminal and the owner warning through different paths. */
export function workerFailureDetail(error: unknown): string {
	return boundedRedactedDiagnosticText(causeHeadline(error)) ?? "Worker execution failed.";
}

/** An opened request or tool execution is work already started, including interrupted provider requests. */
export function workerFailureReason(
	error: unknown,
	getUsage: () => AttemptUsageSnapshot,
	acceptedRequest = false,
): string {
	if (error instanceof WorkerCheckpointCapacityError) return error.code;
	let usage: AttemptUsageSnapshot;
	try {
		usage = getUsage();
	} catch {
		return "worker_delegation_error";
	}
	return acceptedRequest ||
		usage.toolCalls > 0 ||
		(usage.providerRequestsOpened ?? 0) > 0 ||
		usage.totalTokens > 0 ||
		usage.costUsd > 0
		? "worker_delegation_error"
		: "worker_preflight_error";
}

type FailureInput = Pick<FinalizeWorkerClaimInput, "reviewOf" | "handle" | "claim" | "cwd" | "reasonCode">;
interface FailureExecutor {
	flushUsage(): void;
	ledger: { getUsage(): AttemptUsageSnapshot };
}

/** Accounting retains a failed flush for retry. Its failure must not suppress the fenced terminal mutation evidence. */
export function settleFailedWorkerClaim(
	lifecycle: WorkerLifecycle,
	executor: FailureExecutor,
	input: FailureInput & { warn: (message: string) => void },
): WorkerClaim {
	try {
		executor.flushUsage();
	} catch (error) {
		input.warn(`Worker usage remains pending while recording failure: ${workerFailureDetail(error)}`);
	}
	let usage: AttemptUsageSnapshot;
	try {
		usage = executor.ledger.getUsage();
	} catch (error) {
		input.warn(`Worker usage is unavailable while recording failure: ${workerFailureDetail(error)}`);
		const cancelled = lifecycle.cancelFailedExecution(
			input.handle,
			input.reasonCode ?? "worker_delegation_error",
			workerFailureDetail(error),
		);
		if (!cancelled) throw new Error("Worker failure could not be cancelled under its original lease.");
		return {
			...input.claim,
			status: "cancelled",
			blockers: [
				...(input.claim.blockers ?? []),
				"worker_usage_unavailable: final counters could not be read; accounting remains unresolved.",
			],
		};
	}
	const { warn: _warn, ...terminal } = input;
	finalizeWorkerClaim(lifecycle, {
		...terminal,
		accepted: false,
		costUsd: usage.costUsd,
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		totalTokens: providerUsageFromAttemptUsage(usage).totalTokens,
		wallClockMs: usage.activeWallClockMs,
		toolCalls: usage.toolCalls,
	});
	return input.claim;
}

/** A host failure keeps every observed write and unresolved mutation in the terminal claim. */
export function failedWorkerClaim(
	requestId: string,
	attemptId: string,
	error: unknown,
	changedFiles: Iterable<string>,
	findings: readonly WorkerHostFinding[],
): WorkerClaim {
	return {
		requestId,
		terminalAttemptId: attemptId,
		status: "failed",
		summary: `Worker delegation failed: ${workerFailureDetail(error)}`,
		...interruptedWorkerMutationFields(changedFiles, findings),
		createdAt: new Date().toISOString(),
	};
}
