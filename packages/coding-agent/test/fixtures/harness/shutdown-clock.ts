/** Drives a held session producer through the production closing grace without waiting on wall time. */
import { setImmediate } from "node:timers/promises";
import { expect } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { CLOSING_RUN_SETTLE_MS } from "../../../src/core/session-shutdown.ts";
import type { HarnessWorld } from "./session-fixture.ts";

export async function disposeThroughClosingGrace(world: HarnessWorld, session: AgentSession): Promise<void> {
	const owner = "session-closing";
	let settled = false;
	const disposal = session.disposeAndWait();
	void disposal.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	// Already-settled producers briefly arm a timer too; let their promise continuations clear it first.
	while (!settled) {
		const watching = new AbortController();
		try {
			await Promise.race([
				disposal,
				world.timers.armedDelays(owner).length > 0
					? Promise.resolve()
					: world.timers.nextArmed(owner, watching.signal),
			]);
		} finally {
			watching.abort();
		}
		await setImmediate();
		if (world.timers.armedDelays(owner).length > 0) break;
	}
	expect(settled, "the held producer keeps disposal pending before its closing grace").toBe(false);
	await expireShutdownGrace(world, owner, disposal);
	// Every later producer shares the spent grace; only zero-delay alarms may expire here. Memory owns a separate budget.
	while (world.timers.armedDelays(owner).includes(0)) {
		expect(world.timers.advance(owner, 0)).toBe(1);
		await setImmediate();
	}
	if (world.timers.armedDelays("session-release").length > 0) {
		await expireShutdownGrace(world, "session-release", disposal);
	}
	await disposal;
	expect(world.timers.armedDelays("session-release"), "shutdown clears every independent release alarm").toEqual([]);
	expect(world.timers.armedDelays(owner), "shutdown clears every closing alarm").toEqual([]);
}

/** Expires one unchanged production grace, proving its owner cannot finish one millisecond early. */
export async function expireShutdownGrace(
	world: HarnessWorld,
	owner: "session-closing" | "session-release" | "background-tool-task",
	completion: Promise<unknown>,
): Promise<number> {
	let settled = false;
	void completion.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	expect(
		world.timers.armedSnapshot(owner).map(({ remainingMs }) => remainingMs),
		`${owner} receives its full independent grace`,
	).toEqual([CLOSING_RUN_SETTLE_MS]);
	expect(world.timers.advance(owner, CLOSING_RUN_SETTLE_MS - 1), `${owner} cannot fire early`).toBe(0);
	await setImmediate();
	expect(settled, `${owner} keeps shutdown pending before its deadline`).toBe(false);
	expect(
		world.timers.armedSnapshot(owner).map(({ remainingMs }) => remainingMs),
		`${owner} still owns its last millisecond`,
	).toEqual([1]);
	const fired = world.timers.advance(owner, 1);
	expect(fired, `${owner} expires at its unchanged deadline`).toBe(1);
	await setImmediate();
	return fired;
}
