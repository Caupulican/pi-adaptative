import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

/** Bound real I/O independently of the host's simulated clock. Let predicate errors surface immediately. */
export async function waitForCondition(label: string, ready: () => boolean): Promise<void> {
	const deadline = performance.now() + 5_000;
	while (!ready()) {
		if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
		await delay(10);
	}
}
