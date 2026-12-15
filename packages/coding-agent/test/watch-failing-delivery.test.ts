import { expect, it, vi } from "vitest";
import { WatchFailingDelivery } from "../src/core/routines/watch-failing-delivery.ts";

it("retries the exact same notice on bounded alarms until accepted", async () => {
	const callbacks: Array<() => void> = [];
	const timers = {
		now: () => 0,
		setTimeout: vi.fn((cb: () => void) => {
			callbacks.push(cb);
			return callbacks.length;
		}),
		clearTimeout: vi.fn(),
	};
	const notice = { id: "watch", failures: 5 };
	const send = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce(undefined);
	const accepted = vi.fn();
	const warn = vi.fn();
	const delivery = new WatchFailingDelivery(notice, timers, send, accepted, warn);
	delivery.start();
	await vi.waitFor(() => expect(callbacks).toHaveLength(1));
	expect(accepted).not.toHaveBeenCalled();
	expect(timers.setTimeout).toHaveBeenCalledWith(expect.any(Function), 1_000);
	callbacks.shift()!();
	await vi.waitFor(() => expect(accepted).toHaveBeenCalledTimes(1));
	expect(send.mock.calls[0]?.[0]).toBe(notice);
	expect(send.mock.calls[1]?.[0]).toBe(notice);
	expect(warn).toHaveBeenCalledTimes(1);
	delivery.cancel();
});

it("cancels a pending notice and ignores a late acceptance", async () => {
	let resolve!: () => void;
	const pending = new Promise<void>((done) => {
		resolve = done;
	});
	const accepted = vi.fn();
	const send = vi.fn((_value: string, _signal: AbortSignal) => pending);
	const timers = { now: () => 0, setTimeout: vi.fn(() => 1), clearTimeout: vi.fn() };
	const delivery = new WatchFailingDelivery("notice", timers, send, accepted, vi.fn());
	delivery.start();
	await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
	const signal = send.mock.calls[0]![1];
	delivery.cancel();
	expect(signal.aborted).toBe(true);
	resolve();
	await Promise.resolve();
	await Promise.resolve();
	expect(accepted).not.toHaveBeenCalled();
	expect(timers.setTimeout).not.toHaveBeenCalled();
});

it("cancels a scheduled retry when the failure streak ends", async () => {
	let tick!: () => void;
	const timers = {
		now: () => 0,
		setTimeout: vi.fn((callback: () => void) => {
			tick = callback;
			return 7;
		}),
		clearTimeout: vi.fn(),
	};
	const send = vi.fn().mockRejectedValue(new Error("temporarily unavailable"));
	const delivery = new WatchFailingDelivery("notice", timers, send, vi.fn(), vi.fn());
	delivery.start();
	await vi.waitFor(() => expect(timers.setTimeout).toHaveBeenCalledOnce());
	delivery.cancel();
	expect(timers.clearTimeout).toHaveBeenCalledWith(7);
	tick();
	await Promise.resolve();
	expect(send).toHaveBeenCalledOnce();
});
