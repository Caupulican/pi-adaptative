/** One bounded model reading owns its submission, response accounting and physical request guards. */
import type { Api, Message, Model } from "@caupulican/pi-ai";
import { resolveModelThinkingLevel } from "@caupulican/pi-ai/models";
import type { Static, TSchema } from "typebox";
import type { AccountingOrigin, RequestSpendBudget } from "../../kernel/cost-contracts.ts";
import type { MaintenanceUsageRoute } from "../../kernel/decision/receipt-contract.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../../kernel/isolated-completion.ts";
import { isolatedCompletionError } from "../../kernel/provider-admission-refusal.ts";
import type { AgentTool } from "../../kernel/types.ts";
import {
	getUsageDeliveryRuntimePort,
	type SessionSemanticUsageDeliveryContract as SessionSemanticUsageDelivery,
} from "../../kernel/usage-delivery-contracts.ts";

/** What one caller's submission tool hands back: the kept submission, the model's answer text and the host's record. */
export interface SubmissionAnswer<Submission> {
	readonly submission: Submission;
	/** Shown to the model, and the only part of the answer it ever sees. */
	readonly text: string;
	/** Kept by the host; the model never sees it. */
	readonly details?: unknown;
}

/** One caller's terminating tool: its schema, and the validation of what a submission carries. */
export interface SubmissionToolSpec<Parameters extends TSchema, Submission> {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	readonly parameters: Parameters;
	/** Required when the submission must be the only tool call in its message. */
	readonly onlyCallReason?: string;
	repeatError?(): Error;
	/** A failed durable write must never be retried as a model correction. */
	retain?(submission: Submission): void;
	/** Keeps one validated submission; throws to refuse it at the tool, so the model can correct it. */
	accept(params: Static<Parameters>): SubmissionAnswer<Submission>;
}

export interface BoundedSubmissionCompletionInput<Parameters extends TSchema, Submission> {
	readonly systemPrompt: string;
	/** New child-owned prompt messages for this call; foreground history is never inherited. */
	readonly messages: Message[];
	readonly model: Model<Api>;
	/** The model's output limit for this reading. */
	readonly maxTokens: number;
	readonly budget: RequestSpendBudget;
	readonly usageOwner: SessionSemanticUsageDelivery;
	readonly origin: AccountingOrigin;
	readonly maxTurns: number;
	/** The reading's one lane: its accounting route and its cache affinity. */
	readonly lane: MaintenanceUsageRoute;
	readonly signal?: AbortSignal;
	/** Whether another request may start: source, policy and memory freshness, and the caller's cooperative stop. */
	assertCurrent?(): void;
	runIsolatedCompletion(options: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
	/** Extra read tools share the submission lifetime. */
	tools?(assertOpen: () => void): readonly AgentTool[];
	readonly submission: SubmissionToolSpec<Parameters, Submission>;
	/** A paid reading can be retained after an overrun. Automation requests require healthy settlement. */
	readonly settlement: "received" | "healthy";
	/** How this reading names itself in the error of a completion that stopped with error or aborted. */
	readonly stoppedLabel: string;
}

/** The submission the reading kept, or the fact that it ended without one, which is an answer and not an error. */
export type BoundedSubmissionOutcome<Submission> =
	| { readonly status: "submitted"; readonly submission: Submission }
	| { readonly status: "no_submission" };

/**
 * Every physical request starts only while the caller's context is current and the allowance is healthy; a response
 * already received is processed and retained unless the reading was aborted.
 */
export async function runBoundedSubmissionCompletion<Parameters extends TSchema, Submission>(
	input: BoundedSubmissionCompletionInput<Parameters, Submission>,
): Promise<BoundedSubmissionOutcome<Submission>> {
	const { signal } = input;
	signal?.throwIfAborted();
	input.assertCurrent?.();
	if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1 || input.maxTokens > input.model.maxTokens)
		throw new RangeError(`${input.stoppedLabel} requires a valid model output limit.`);
	const usage = getUsageDeliveryRuntimePort().createBoundedCompletionUsage(
		input.usageOwner,
		input.lane,
		input.budget,
		input.maxTurns,
		input.origin,
	);
	const capture: { answer?: SubmissionAnswer<Submission>; retentionError?: unknown } = {};
	let closed = false;
	const assertOpen = (): void => {
		// The tool loop can catch a host write failure and return a normal stop. Preserve that first cause.
		if ("retentionError" in capture) throw capture.retentionError;
		signal?.throwIfAborted();
		if (closed) throw new Error(`${input.stoppedLabel} already ended.`);
	};
	const assertAccepting = (): void => {
		assertOpen();
		if (capture.answer !== undefined)
			throw input.submission.repeatError?.() ?? new Error(`${input.stoppedLabel} already received its submission.`);
	};
	const assertMayRequest = (): void => {
		assertAccepting();
		input.assertCurrent?.();
	};
	const submit: AgentTool<Parameters> = {
		name: input.submission.name,
		label: input.submission.label,
		description: input.submission.description,
		parameters: input.submission.parameters,
		executionMode: "sequential",
		execute: async (_id, params) => {
			assertAccepting();
			const answer = input.submission.accept(params);
			try {
				input.submission.retain?.(answer.submission);
			} catch (error) {
				capture.retentionError = error;
				throw error;
			}
			capture.answer = answer;
			return { content: [{ type: "text", text: answer.text }], details: answer.details ?? {}, terminate: true };
		},
	};
	try {
		const result = await input.runIsolatedCompletion({
			systemPrompt: input.systemPrompt,
			messages: input.messages,
			model: input.model,
			thinkingLevel: resolveModelThinkingLevel(input.model, "low"),
			maxTokens: input.maxTokens,
			maxTurns: input.maxTurns,
			maxRetries: 0,
			signal,
			cacheRetention: "short",
			laneKind: input.lane,
			tools: [...(input.tools?.(assertAccepting) ?? []), submit],
			...usage.requestHooks(assertMayRequest),
			beforeToolCall: async (context) => {
				assertAccepting();
				const reason = input.submission.onlyCallReason;
				if (
					reason &&
					context.toolCall.name === submit.name &&
					context.assistantMessage.content.filter((part) => part.type === "toolCall").length !== 1
				)
					return { block: true, reason };
				return undefined;
			},
		});
		assertOpen();
		const answer = capture.answer;
		if (!answer || input.settlement === "healthy") {
			usage.assertHealthy();
			if (result.stopReason === "error" || result.stopReason === "aborted")
				throw isolatedCompletionError(result, `${input.stoppedLabel} ${result.stopReason}.`);
		}
		return answer ? { status: "submitted", submission: answer.submission } : { status: "no_submission" };
	} finally {
		closed = true;
		usage.release();
	}
}
