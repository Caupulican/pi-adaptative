/** Schedules bounded arrays of VM callbacks with the run's cancellation and allocation limits. */
import { setMaxListeners } from "node:events";
import { createConcurrencyLimiter } from "../../kernel/tool-contracts/search-contracts.ts";
import { callCallableSync, makeHostFn, promiseValue } from "./builtins-methods.ts";
import type { ExecContext } from "./evaluator-env.ts";
import { CodeModeLimitError, CodeModeRuntimeError } from "./limits.ts";

export function mapLimitBuiltin(ctx: ExecContext) {
	return makeHostFn("mapLimit", (_self, [items, concurrency, callback]) => {
		if (
			!Array.isArray(items) ||
			typeof concurrency !== "number" ||
			!Number.isSafeInteger(concurrency) ||
			concurrency < 1 ||
			concurrency > 16
		) {
			throw new CodeModeRuntimeError("mapLimit needs an array and an integer concurrency from 1 to 16");
		}
		if (items.length > 512) throw new CodeModeLimitError("mapLimit accepts at most 512 items");
		ctx.trackAlloc(items.length * 3 + 1);
		ctx.trackWork(items.length + 1);
		const stop = new AbortController();
		const signal = AbortSignal.any([ctx.signal, stop.signal]);
		setMaxListeners(items.length + 1, signal);
		const run = createConcurrencyLimiter(concurrency);
		return Promise.all(
			Array.from(items, (item, index) =>
				run(async () => {
					ctx.trackWork(1);
					try {
						return await promiseValue(callCallableSync(callback, undefined, [item, index]));
					} catch (error) {
						stop.abort(error);
						throw error;
					}
				}, signal),
			),
		);
	});
}
