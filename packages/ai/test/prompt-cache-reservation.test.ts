import { expect, it, vi } from "vitest";
import { acquirePromptCacheWrite, SHARED_PREFIX_WAIT_MS } from "../src/prompt-cache-reservation.ts";

it("hands a failed warm-up to the next caller and bounds followers of a stalled owner", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const first = await acquirePromptCacheWrite("already-held");
		const next = acquirePromptCacheWrite("already-held");
		first.release(false);
		const successor = await next;
		const stalled = acquirePromptCacheWrite("already-held");
		const resolved = vi.fn();
		void stalled.then(resolved);
		await vi.advanceTimersByTimeAsync(SHARED_PREFIX_WAIT_MS - 1);
		expect(resolved).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(resolved).toHaveBeenCalledOnce();
		successor.release();
		await expect(acquirePromptCacheWrite("already-held")).resolves.toBeDefined();
	} finally {
		vi.useRealTimers();
	}
});

it("lets the first caller warm each exact prefix without waiting for a planned sibling", async () => {
	const first = await acquirePromptCacheWrite("arrived-first");
	const otherModel = await acquirePromptCacheWrite("different-prefix");
	const ready = vi.fn();
	const follower = acquirePromptCacheWrite("arrived-first").then(ready);
	otherModel.release();
	expect(ready).not.toHaveBeenCalled();
	first.release();
	await follower;
	expect(ready).toHaveBeenCalledOnce();
});
