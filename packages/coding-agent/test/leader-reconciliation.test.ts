/** The leader scheduler coalesces changes, bounds retries and closes its pending lifetime. */
import { expect, it, vi } from "vitest";
import { BotUnreachableError } from "../src/core/delegation/bot-unreachable.ts";
import { LeaderReconciliation } from "../src/core/delegation/leader-reconciliation.ts";
import { RetryBackoff } from "../src/core/retry-backoff.ts";

const drain = () => new Promise<void>((resolve) => queueMicrotask(resolve));

function clock() {
	let now = 0;
	let id = 0;
	const pending = new Map<number, { at: number; callback: () => void }>();
	return {
		pending,
		now: () => now,
		timers: {
			now: () => now,
			setTimeout(callback: () => void, delay: number) {
				pending.set(++id, { at: now + delay, callback });
				return id;
			},
			clearTimeout(handle: unknown) {
				pending.delete(handle as number);
			},
		},
		advance(milliseconds: number) {
			now += milliseconds;
			for (const [key, timer] of pending) {
				if (timer.at > now) continue;
				pending.delete(key);
				timer.callback();
			}
		},
	};
}

it("coalesces concurrent changes into one subsequent pass and cancels the lifetime while a pass waits", async () => {
	const c = clock();
	const first = Promise.withResolvers<void>();
	const second = Promise.withResolvers<void>();
	const reconcile = vi
		.fn()
		.mockImplementationOnce(() => first.promise)
		.mockImplementationOnce(() => second.promise);
	const scheduler = new LeaderReconciliation(c, reconcile, () => undefined);
	scheduler.trigger();
	scheduler.trigger();
	scheduler.trigger();
	expect(reconcile).toHaveBeenCalledTimes(1);
	first.resolve();
	await drain();
	expect(reconcile).toHaveBeenCalledTimes(2);
	scheduler.dispose();
	scheduler.trigger();
	second.resolve();
	await drain();
	expect(scheduler.disposed).toBe(true);
	expect(reconcile).toHaveBeenCalledTimes(2);
	expect(c.pending.size).toBe(0);
});

it("paces failing passes and resets their backoff after recovery without reading a failed store", async () => {
	const c = clock();
	const reconcile = vi
		.fn()
		.mockRejectedValueOnce(Error("unreadable"))
		.mockRejectedValueOnce(Error("busy"))
		.mockResolvedValue(undefined);
	const deadline = vi.fn(() => undefined);
	const scheduler = new LeaderReconciliation(c, reconcile, deadline);
	scheduler.trigger();
	await drain();
	expect(deadline).not.toHaveBeenCalled();
	expect([...c.pending.values()].map((timer) => timer.at)).toEqual([1000]);
	scheduler.trigger();
	expect(reconcile).toHaveBeenCalledTimes(1);
	c.advance(1000);
	await drain();
	expect([...c.pending.values()].map((timer) => timer.at)).toEqual([3000]);
	c.advance(2000);
	await drain();
	expect(reconcile).toHaveBeenCalledTimes(3);
	expect(deadline).toHaveBeenCalledTimes(1);
	expect(c.pending.size).toBe(0);
	scheduler.dispose();
});

it("shares one alarm for held effects and deadlines and drops effects absent from the next pass", async () => {
	const c = clock();
	const effect = vi.fn(async () => false);
	let applies = true;
	let scheduler: LeaderReconciliation;
	scheduler = new LeaderReconciliation(
		c,
		async () => {
			if (applies) await scheduler.retryEffect("notice", effect);
		},
		() => 5000,
	);
	scheduler.trigger();
	await drain();
	await drain();
	expect([...c.pending.values()].map((timer) => timer.at)).toEqual([1000]);
	scheduler.trigger();
	await drain();
	await drain();
	expect(effect).toHaveBeenCalledTimes(1);
	applies = false;
	scheduler.trigger();
	await drain();
	expect([...c.pending.values()].map((timer) => timer.at)).toEqual([5000]);
	scheduler.dispose();
	expect(c.pending.size).toBe(0);
});

it("does not retry an unreachable bot and does not install a retry after disposal", async () => {
	const c = clock();
	const held = Promise.withResolvers<boolean>();
	const scheduler = new LeaderReconciliation(
		c,
		async () => undefined,
		() => undefined,
	);
	expect(
		await scheduler.retryEffect("retired", async () => {
			throw new BotUnreachableError("reader", "retired");
		}),
	).toBe(false);
	const late = scheduler.retryEffect("late", () => held.promise);
	scheduler.dispose();
	held.resolve(false);
	expect(await late).toBe(false);
	expect(c.pending.size).toBe(0);
});

it("converts orchestration deadlines to the timer clock and leaves an idle scheduler asleep", async () => {
	const c = clock();
	let deadline: number | undefined;
	const scheduler = new LeaderReconciliation(
		{ now: () => 10_000 + c.now(), timers: c.timers },
		async () => undefined,
		() => deadline,
	);
	scheduler.trigger();
	await drain();
	expect(c.pending.size).toBe(0);
	deadline = 10_250;
	scheduler.trigger();
	await drain();
	expect([...c.pending.values()].map((timer) => timer.at)).toEqual([250]);
	scheduler.dispose();
});

it("advances a round once while armed, caps doubling, and clears the failed round after recovery", () => {
	const c = clock();
	const retry = new RetryBackoff(c.now);
	retry.failRound();
	retry.failRound();
	expect(retry.failures).toBe(1);
	expect(retry.at).toBe(1000);
	retry.disarm();
	retry.failRound();
	expect(retry.at).toBe(2000);
	for (let i = 0; i < 10; i++) retry.fail();
	expect(retry.at).toBe(60_000);
	retry.reset();
	expect(retry.at).toBeUndefined();
	expect(retry.failures).toBe(0);
});
