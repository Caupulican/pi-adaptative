import { expect, it, vi } from "vitest";
import { RoutineWatchMonitor } from "../src/core/routines/routine-watch-monitor.ts";

it("keeps a failing streak pending until the armer accepts the same notice", async () => {
	let next = 0;
	const alarms = new Map<number, { run: () => void; delay: number }>();
	const timers = {
		now: () => 0,
		setTimeout: (run: () => void, delay: number) => {
			const id = ++next;
			alarms.set(id, { run, delay });
			return id;
		},
		clearTimeout: (id: unknown) => {
			alarms.delete(id as number);
		},
	};
	const sample = vi.fn().mockRejectedValue(new Error("check refused"));
	const onFailing = vi.fn().mockRejectedValueOnce(new Error("branch unavailable")).mockResolvedValueOnce(undefined);
	const monitor = new RoutineWatchMonitor({
		watches: {
			subscribe: () => () => {},
			observedWatches: () => [
				{
					routineId: "watch",
					incarnationId: "one",
					condition: { type: "port", host: "localhost", port: 1234, on: "open", everyMs: 5_000 },
					worker: undefined,
				},
			],
			observeWatch: vi.fn(),
		},
		sampler: { sample },
		sessionId: "session",
		onFailing,
		timers,
		agentDir: () => "/tmp",
		isDisposed: () => false,
		warn: vi.fn(),
	});
	monitor.start();
	for (let count = 1; count < 5; count++) {
		await vi.waitFor(() => expect(sample).toHaveBeenCalledTimes(count));
		await vi.waitFor(() => expect([...alarms.values()].some((alarm) => alarm.delay === 5_000)).toBe(true));
		const [id, alarm] = [...alarms].find(([, entry]) => entry.delay === 5_000)!;
		alarms.delete(id);
		alarm.run();
	}
	await vi.waitFor(() => expect(onFailing).toHaveBeenCalledTimes(1));
	await vi.waitFor(() => expect([...alarms.values()].some((alarm) => alarm.delay === 1_000)).toBe(true));
	const [retryId, retry] = [...alarms].find(([, alarm]) => alarm.delay === 1_000)!;
	alarms.delete(retryId);
	retry.run();
	await vi.waitFor(() => expect(onFailing).toHaveBeenCalledTimes(2));
	expect(onFailing.mock.calls[1]?.[0]).toBe(onFailing.mock.calls[0]?.[0]);
	await monitor.dispose();
});
