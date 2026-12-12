/** Bound every goal judgment, including engines that resolve after receiving cancellation. */
import type { OperationEffectEngine } from "../system-one/operation-classifier.ts";

export async function evaluateGoalJudgment(
	engine: OperationEffectEngine,
	program: Parameters<OperationEffectEngine["evaluate"]>[0],
	state: Record<string, unknown>,
	options: { consequence: "low" | "medium" | "high"; signal?: AbortSignal; occupancy?: "background" },
) {
	const deadline = AbortSignal.timeout(10_000);
	const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
	signal.throwIfAborted();
	const result = await engine.evaluate(program, state, { ...options, signal });
	signal.throwIfAborted();
	return result;
}
