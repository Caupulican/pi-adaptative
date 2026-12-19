import { getEventListeners } from "node:events";
import { expect, it, vi } from "vitest";
import { awaitPreflight, awaitWithSignal } from "../src/kernel/preflight.ts";

it("refuses to start cancelled preflight work but still observes an already started rejection", async () => {
	const reason = new Error("cancelled");
	const signal = AbortSignal.abort(reason);
	const start = vi.fn(async () => 42);
	expect(() => awaitPreflight(start, signal)).toThrow(reason);
	expect(start).not.toHaveBeenCalled();

	const pending = Promise.withResolvers<void>();
	await expect(awaitWithSignal(pending.promise, signal)).rejects.toBe(reason);
	expect(getEventListeners(signal, "abort")).toHaveLength(0);
	pending.reject(new Error("late failure"));
});

it("isolates cancellation during preflight dispatch from other callers of the same work", async () => {
	const cancelled = new AbortController();
	const remaining = new AbortController();
	const pending = Promise.withResolvers<number>();
	const first = awaitPreflight(() => {
		cancelled.abort();
		return pending.promise;
	}, cancelled.signal);
	const second = awaitWithSignal(pending.promise, remaining.signal);
	await expect(first).rejects.toBe(cancelled.signal.reason);
	pending.resolve(42);
	await expect(second).resolves.toBe(42);
	expect(getEventListeners(remaining.signal, "abort")).toHaveLength(0);
});
