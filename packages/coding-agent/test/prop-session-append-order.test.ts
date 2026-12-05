import { Stats } from "node:fs";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
	type SessionAppendOperation,
	SessionAppendOrder,
	type SessionAppendStepRunner,
	SessionMutationBusyError,
	setSessionAppendRunner,
} from "../src/kernel/session/session-append-order.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";

const KEY_A = { tag: "A" };
const KEY_B = { tag: "B" };

function fakeStats(size: number): Stats {
	return Object.assign(Object.create(Stats.prototype) as Stats, { size });
}

function immediateSyncOp<T>(fn: () => T): SessionAppendOperation<T> {
	return {
		next: () => ({ done: true as const, value: fn() }),
		return: (value: T) => ({ done: true as const, value }),
		throw: (error: unknown) => {
			throw error;
		},
		[Symbol.iterator]() {
			return this;
		},
		[Symbol.dispose]() {},
	};
}

function makeStepOperation(
	id: number,
	shouldFail: boolean,
	onCommit: (committedId: number) => void,
): SessionAppendOperation<{ id: number; ok: boolean }> {
	const roots = ownerSessionStorageRoots("/tmp/prop-append-order");
	return (function* () {
		const result = yield {
			request: {
				roots,
				file: "/tmp/prop-append-order/session.jsonl",
				sessionId: "prop-session",
				kind: "append",
				payload: `${JSON.stringify({ id, fail: shouldFail })}\n`,
				confirmWrite: false,
			},
			assertCurrent: () => {},
		};
		onCommit(id);
		if ("failed" in result && result.failed) {
			return { id, ok: false };
		}
		return { id, ok: true };
	})();
}

describe("prop: SessionAppendOrder serialization, supersession, and admission", () => {
	let restoreRunner: (() => void) | undefined;

	afterEach(() => {
		restoreRunner?.();
		restoreRunner = undefined;
	});

	it("preserves FIFO commit order, adjacent-key supersession, and sync busy fences", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						op: fc.constantFrom(
							"sync",
							"run_ok",
							"run_fail",
							"mutate_plain",
							"mutate_keyA",
							"mutate_keyB",
							"flush_one",
						),
						deferRunner: fc.boolean(),
					}),
					{ minLength: 1, maxLength: 25 },
				),
				async (steps) => {
					const order = new SessionAppendOrder();
					const committed: number[] = [];
					const superseded: number[] = [];
					const inFlightCallbacks: Array<() => void> = [];
					let nextId = 1;
					const expectedOrder: number[] = [];
					let pendingTail: { id: number; key?: object } | undefined;

					const runner: SessionAppendStepRunner = (step, finish) => {
						const fail = step.request.payload.includes('"fail":true');
						inFlightCallbacks.push(() => {
							finish(
								fail
									? { failed: true, started: true, error: new Error("simulated disk fail") }
									: { revision: fakeStats(step.request.payload.length) },
							);
						});
					};
					restoreRunner = setSessionAppendRunner(runner);

					const promises: Array<Promise<unknown>> = [];

					for (const step of steps) {
						if (step.op === "flush_one") {
							const cb = inFlightCallbacks.shift();
							if (cb) {
								cb();
								if (inFlightCallbacks.length === 0) pendingTail = undefined;
							}
							continue;
						}

						const id = nextId++;
						if (step.op === "sync") {
							const wasBusy = order.isBusy();
							expect(wasBusy).toBe(inFlightCallbacks.length > 0);
							if (wasBusy) {
								expect(() => order.sync(immediateSyncOp(() => id))).toThrow(SessionMutationBusyError);
							} else {
								const out = order.sync(
									immediateSyncOp(() => {
										committed.push(id);
										return id;
									}),
								);
								expect(out).toBe(id);
								expectedOrder.push(id);
							}
							continue;
						}

						if (step.op === "run_ok" || step.op === "run_fail") {
							const wasIdle = !order.isBusy();
							const p = order.run(
								makeStepOperation(id, step.op === "run_fail", (cid) => {
									committed.push(cid);
								}),
							);
							promises.push(p);
							expectedOrder.push(id);
							pendingTail = undefined;
							if (wasIdle && !step.deferRunner && inFlightCallbacks.length > 0) {
								inFlightCallbacks.shift()?.();
								if (inFlightCallbacks.length === 0) pendingTail = undefined;
							}
							continue;
						}

						const key = step.op === "mutate_keyA" ? KEY_A : step.op === "mutate_keyB" ? KEY_B : undefined;
						const canSupersede = key !== undefined && pendingTail?.key === key && order.isBusy();
						if (canSupersede && pendingTail) {
							const prevIdx = expectedOrder.lastIndexOf(pendingTail.id);
							if (prevIdx >= 0) expectedOrder.splice(prevIdx, 1);
						}
						const replacement = key ? { key, superseded: -id } : undefined;
						const p = order
							.mutate(() => {
								committed.push(id);
								return id;
							}, replacement)
							.then((val) => {
								if (val < 0) superseded.push(-val);
							});
						promises.push(p);
						expectedOrder.push(id);
						if (order.isBusy()) {
							pendingTail = { id, key };
						} else {
							pendingTail = undefined;
						}
					}

					while (inFlightCallbacks.length > 0) {
						inFlightCallbacks.shift()?.();
					}
					await order.whenIdle();
					await Promise.all(promises);

					expect(order.isBusy()).toBe(false);
					expect(committed).toEqual(expectedOrder);

					restoreRunner();
					restoreRunner = undefined;
				},
			),
			{ numRuns: 60 },
		);
	});
});
