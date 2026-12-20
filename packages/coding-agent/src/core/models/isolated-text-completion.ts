import type {
	IsolatedCompletionRunner,
	IsolatedTextCompletionOptions,
	IsolatedTextCompletionResult,
} from "../orchestration/session-contracts.ts";

export type { IsolatedCompletionRunner, IsolatedTextCompletionOptions, IsolatedTextCompletionResult };

/** Run one child-owned text prompt and project the shared route/curation result shape. */
export async function runIsolatedTextCompletion(
	runner: IsolatedCompletionRunner,
	options: IsolatedTextCompletionOptions,
): Promise<IsolatedTextCompletionResult> {
	const { userPrompt, ...completionOptions } = options;
	const completion = await runner.runIsolatedCompletion({
		...completionOptions,
		messages: [{ role: "user", content: [{ type: "text", text: userPrompt }], timestamp: Date.now() }],
	});
	return {
		text: completion.text,
		costUsd: completion.usage.cost.total,
		stopReason: String(completion.stopReason),
		usage: completion.usage,
	};
}
