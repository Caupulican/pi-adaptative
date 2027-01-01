import { expect, it, vi } from "vitest";
import { registerProviderMessagePrefix } from "../src/history-work.ts";
import {
	acquirePromptCacheWrite,
	hasSharedWorkerPrefix,
	inheritSharedWorkerPrefix,
	markSharedWorkerPrefix,
	type PromptCacheWriteReservation,
	SHARED_PREFIX_TTL_MS,
	SHARED_PREFIX_WAIT_MS,
} from "../src/prompt-cache-reservation.ts";
import type { TimerPort } from "../src/timer-port.ts";
import type { Message } from "../src/types.ts";

interface FakeScheduledTimer {
	id: number;
	at: number;
	callback: () => void;
	cancelled: boolean;
}

function createFakeTimerPort(initialNow = 1_000_000) {
	let nowMs = initialNow;
	let nextId = 1;
	const timers: FakeScheduledTimer[] = [];
	const port: TimerPort = {
		now: () => nowMs,
		setTimeout: (callback, delayMs) => {
			const entry: FakeScheduledTimer = {
				id: nextId++,
				at: nowMs + delayMs,
				callback,
				cancelled: false,
			};
			timers.push(entry);
			return entry;
		},
		clearTimeout: (handle) => {
			const entry = handle as FakeScheduledTimer | undefined;
			if (entry) entry.cancelled = true;
		},
	};
	const advance = (ms: number): void => {
		const target = nowMs + ms;
		while (true) {
			const due = timers.filter((t) => !t.cancelled && t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
			if (!due) break;
			nowMs = due.at;
			due.cancelled = true;
			due.callback();
		}
		nowMs = target;
	};
	const activeCount = () => timers.filter((t) => !t.cancelled).length;
	return { port, advance, activeCount };
}

it("hands a failed warm-up to the next caller and bounds followers of a stalled owner", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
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
		const replacement = await acquirePromptCacheWrite("already-held");
		expect(vi.getTimerCount()).toBe(1);
		replacement.release(false);
		expect(vi.getTimerCount()).toBe(0);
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

it("detaches a cancelled follower and transfers custody only to a live waiter", async () => {
	const first = await acquirePromptCacheWrite("held-abort");
	const controller = new AbortController();
	const cancelled = acquirePromptCacheWrite("held-abort", controller.signal);
	const live = acquirePromptCacheWrite("held-abort");
	controller.abort(new Error("cancelled follower"));
	await expect(cancelled).rejects.toThrow("cancelled follower");
	first.release(false);
	const next = await live;
	const ready = vi.fn();
	const last = acquirePromptCacheWrite("held-abort").then(ready);
	await Promise.resolve();
	expect(ready).not.toHaveBeenCalled();
	next.release();
	await last;
	expect(ready).toHaveBeenCalledOnce();
});

it("rejects a released waiter when its signal aborts before resumption", async () => {
	const key = "abort-after-wake-released";
	const first = await acquirePromptCacheWrite(key);
	const controller = new AbortController();
	const waiter = acquirePromptCacheWrite(key, controller.signal);
	first.release(true);
	controller.abort(new Error("aborted after released wake"));
	await expect(waiter).rejects.toThrow("aborted after released wake");
});

it("rejects a handed-off waiter aborted before resumption and promotes the next live waiter", async () => {
	const key = "abort-after-wake-handoff";
	const first = await acquirePromptCacheWrite(key);
	const secondController = new AbortController();
	const second = acquirePromptCacheWrite(key, secondController.signal);
	const third = acquirePromptCacheWrite(key);
	first.release(false);
	secondController.abort(new Error("aborted after handoff wake"));
	await expect(second).rejects.toThrow("aborted after handoff wake");
	const thirdHolder = await third;
	const fourthReady = vi.fn();
	const fourth = acquirePromptCacheWrite(key).then(fourthReady);
	await Promise.resolve();
	expect(fourthReady).not.toHaveBeenCalled();
	thirdHolder.release(true);
	await fourth;
	expect(fourthReady).toHaveBeenCalledOnce();
});

it("skips a waiter sharing the aborted holder signal and promotes the next live waiter", async () => {
	const key = "shared-signal-handoff";
	const shared = new AbortController();
	const first = await acquirePromptCacheWrite(key, shared.signal);
	const waiter1 = acquirePromptCacheWrite(key, shared.signal);
	const waiter2 = acquirePromptCacheWrite(key);
	shared.abort(new Error("shared abort"));
	await expect(waiter1).rejects.toThrow("shared abort");
	const promoted = await waiter2;
	first.release(true);
	const followerReady = vi.fn();
	const follower = acquirePromptCacheWrite(key).then(followerReady);
	await Promise.resolve();
	expect(followerReady).not.toHaveBeenCalled();
	promoted.release(false);
	await follower;
	expect(followerReady).toHaveBeenCalledOnce();
});

it("never records warm TTL when release(true) runs after the holder signal already aborted", async () => {
	const key = "abort-no-warm-ttl";
	const clock = createFakeTimerPort(10_000);
	let held: PromptCacheWriteReservation | undefined;
	const controller = new AbortController();
	controller.signal.addEventListener("abort", () => held?.release(true), { once: true });
	held = await acquirePromptCacheWrite(key, controller.signal, clock.port);
	controller.abort(new Error("aborted before confirmation"));
	const next = await acquirePromptCacheWrite(key, undefined, clock.port);
	const ready = vi.fn();
	const follower = acquirePromptCacheWrite(key, undefined, clock.port).then(ready);
	await Promise.resolve();
	expect(ready).not.toHaveBeenCalled();
	next.release(false);
	await follower;
	expect(ready).toHaveBeenCalledOnce();
});

it("retires a stalled holder across all waiters without cascading delays or unverified warmth", async () => {
	const key = "stalled-cascade";
	const clock = createFakeTimerPort(50_000);
	const stalled = await acquirePromptCacheWrite(key, undefined, clock.port);
	const w1Ready = vi.fn();
	const w1 = acquirePromptCacheWrite(key, undefined, clock.port).then(w1Ready);
	clock.advance(2_000);
	const w2Ready = vi.fn();
	const w2 = acquirePromptCacheWrite(key, undefined, clock.port).then(w2Ready);
	clock.advance(SHARED_PREFIX_WAIT_MS - 2_000 - 1);
	await Promise.resolve();
	expect(w1Ready).not.toHaveBeenCalled();
	expect(w2Ready).not.toHaveBeenCalled();
	clock.advance(1);
	await Promise.all([w1, w2]);
	expect(w1Ready).toHaveBeenCalledOnce();
	expect(w2Ready).toHaveBeenCalledOnce();
	expect(clock.activeCount()).toBe(0);
	stalled.release(true);
	const retry = await acquirePromptCacheWrite(key, undefined, clock.port);
	const retryFollowerReady = vi.fn();
	const retryFollower = acquirePromptCacheWrite(key, undefined, clock.port).then(retryFollowerReady);
	await Promise.resolve();
	expect(retryFollowerReady).not.toHaveBeenCalled();
	retry.release(false);
	await retryFollower;
	expect(retryFollowerReady).toHaveBeenCalledOnce();

	const zeroWaiterKey = "stalled-no-waiters";
	const zeroClock = createFakeTimerPort(60_000);
	const abandoned = await acquirePromptCacheWrite(zeroWaiterKey, undefined, zeroClock.port);
	expect(zeroClock.activeCount()).toBe(1);
	zeroClock.advance(SHARED_PREFIX_WAIT_MS);
	expect(zeroClock.activeCount()).toBe(0);
	const replacement = await acquirePromptCacheWrite(zeroWaiterKey, undefined, zeroClock.port);
	expect(zeroClock.activeCount()).toBe(1);
	abandoned.release(true);
	const followerReady = vi.fn();
	const follower = acquirePromptCacheWrite(zeroWaiterKey, undefined, zeroClock.port).then(followerReady);
	await Promise.resolve();
	expect(followerReady).not.toHaveBeenCalled();
	replacement.release(false);
	await follower;
	expect(followerReady).toHaveBeenCalledOnce();
});

it("does not evict a healthy handed-off holder when an earlier waiter hits its personal timeout", async () => {
	const key = "healthy-handoff-not-evicted";
	const clock = createFakeTimerPort(70_000);
	const first = await acquirePromptCacheWrite(key, undefined, clock.port);
	const waiter1 = acquirePromptCacheWrite(key, undefined, clock.port);
	const waiter2Ready = vi.fn();
	const waiter2 = acquirePromptCacheWrite(key, undefined, clock.port).then(waiter2Ready);
	clock.advance(SHARED_PREFIX_WAIT_MS - 1_000);
	first.release(false);
	const second = await waiter1;
	clock.advance(1_000);
	await waiter2;
	expect(waiter2Ready).toHaveBeenCalledOnce();
	const waiter3Ready = vi.fn();
	const waiter3 = acquirePromptCacheWrite(key, undefined, clock.port).then(waiter3Ready);
	await Promise.resolve();
	expect(waiter3Ready).not.toHaveBeenCalled();
	second.release(false);
	await waiter3;
	expect(waiter3Ready).toHaveBeenCalledOnce();
});

it("enforces warm TTL using the injected TimerPort clock and fails closed across mismatched clocks", async () => {
	const key = "warm-ttl-injected-clock";
	const clock = createFakeTimerPort(1_000_000);
	const first = await acquirePromptCacheWrite(key, undefined, clock.port);
	first.release(true);
	clock.advance(SHARED_PREFIX_TTL_MS - 1);
	let warmDone = false;
	const warm1 = await acquirePromptCacheWrite(key, undefined, clock.port);
	const warm2 = acquirePromptCacheWrite(key, undefined, clock.port).then(() => {
		warmDone = true;
	});
	await Promise.resolve();
	await Promise.resolve();
	expect(warmDone).toBe(true);
	await warm2;
	expect(warm1).toBeDefined();

	clock.advance(1);
	const second = await acquirePromptCacheWrite(key, undefined, clock.port);
	const secondFollowerReady = vi.fn();
	const secondFollower = acquirePromptCacheWrite(key, undefined, clock.port).then(secondFollowerReady);
	await Promise.resolve();
	expect(secondFollowerReady).not.toHaveBeenCalled();
	second.release(true);
	await secondFollower;
	expect(secondFollowerReady).toHaveBeenCalledOnce();

	const otherClock = createFakeTimerPort(9_000_000);
	const third = await acquirePromptCacheWrite(key, undefined, otherClock.port);
	const thirdFollowerReady = vi.fn();
	const thirdFollower = acquirePromptCacheWrite(key, undefined, otherClock.port).then(thirdFollowerReady);
	await Promise.resolve();
	expect(thirdFollowerReady).not.toHaveBeenCalled();
	third.release(false);
	await thirdFollower;
	expect(thirdFollowerReady).toHaveBeenCalledOnce();
});

it("inherits the worker marker only at explicit context copies, even with certified message arrays", () => {
	const certified: Message[] = [{ role: "user", content: "shared", timestamp: 1 }];
	registerProviderMessagePrefix(certified, undefined, 0);
	const source = { systemPrompt: "sys", messages: certified };
	markSharedWorkerPrefix(source);
	const sibling = { ...source };
	expect(hasSharedWorkerPrefix(sibling)).toBe(false);
	const redacted = { ...source, messages: [...certified] };
	inheritSharedWorkerPrefix(source, redacted);
	expect(hasSharedWorkerPrefix(redacted)).toBe(true);
	expect(hasSharedWorkerPrefix({ ...redacted })).toBe(false);

	const raw = { systemPrompt: "sys", messages: [] as Message[] };
	markSharedWorkerPrefix(raw);
	const cloned = { ...raw, tools: [] };
	expect(hasSharedWorkerPrefix(cloned)).toBe(false);
	inheritSharedWorkerPrefix(raw, cloned);
	expect(hasSharedWorkerPrefix(cloned)).toBe(true);

	const uncertifiedEmpty: Message[] = [];
	const workerCtx = { systemPrompt: "worker", messages: uncertifiedEmpty };
	const unrelatedCtx = { systemPrompt: "other", messages: uncertifiedEmpty };
	markSharedWorkerPrefix(workerCtx);
	expect(hasSharedWorkerPrefix(workerCtx)).toBe(true);
	expect(hasSharedWorkerPrefix(unrelatedCtx)).toBe(false);
});
