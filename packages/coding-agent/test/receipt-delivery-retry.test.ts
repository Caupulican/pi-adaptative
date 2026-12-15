import { afterEach, expect, it, vi } from "vitest";
import { ReceiptDeliveryLoop } from "../src/core/delegation/receipt-delivery-loop.ts";

const drain = () => Promise.resolve();

afterEach(() => vi.useRealTimers());

it("retries an idle failed delivery and stops once it succeeds", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let attempts = 0;
	let loop: ReceiptDeliveryLoop;
	loop = new ReceiptDeliveryLoop({
		subscribe: () => [],
		isDisposed: () => false,
		flush: () => {
			attempts++;
			if (attempts === 1) loop.retryFailure();
		},
		warn: () => {},
		failureMessage: "failed",
	});
	await drain();
	expect(attempts).toBe(1);
	vi.advanceTimersByTime(1_000);
	await drain();
	expect(attempts).toBe(2);
	vi.advanceTimersByTime(10_000);
	await drain();
	expect(attempts).toBe(2);
	loop.dispose();
});

it("bounds permanent failures, coalesces a signal, and cancels retries on disposal", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let attempts = 0;
	let loop: ReceiptDeliveryLoop;
	loop = new ReceiptDeliveryLoop({
		subscribe: () => [],
		isDisposed: () => false,
		flush: () => {
			attempts++;
			loop.retryFailure();
			loop.retryFailure();
		},
		warn: () => {},
		failureMessage: "failed",
	});
	await drain();
	for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
		vi.advanceTimersByTime(delay);
		await drain();
	}
	expect(attempts).toBe(6);
	expect(vi.getTimerCount()).toBe(0);
	loop.signal();
	loop.signal();
	await drain();
	expect(attempts).toBe(7);
	expect(vi.getTimerCount()).toBe(1);
	loop.dispose();
	expect(vi.getTimerCount()).toBe(0);
});

it("does not retry a delivery that is merely waiting for its parent", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const flush = vi.fn();
	const loop = new ReceiptDeliveryLoop({
		subscribe: () => [],
		isDisposed: () => false,
		flush,
		warn: () => {},
		failureMessage: "failed",
	});
	await drain();
	vi.advanceTimersByTime(10_000);
	await drain();
	expect(flush).toHaveBeenCalledOnce();
	loop.dispose();
});
