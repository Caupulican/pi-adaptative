import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { captureWorkerReceiptOrigin } from "../src/core/delegation/worker-receipt-origin.ts";
import { ForegroundLifecycleAdapter } from "../src/core/foreground-lifecycle-adapter.ts";
import type { ForegroundRecoveryController } from "../src/core/foreground-recovery-controller.ts";
import { ParentInputDeliveryController, type ParentInputDeliveryDeps } from "../src/core/parent-input-delivery.ts";
import type { RoutineScheduleInput } from "../src/core/routines/routine-contract.ts";
import {
	deliverWhilePending,
	obsoleteSessionPrompt,
	ROUTINE_SESSION_PROMPT_TYPE,
	routineParentInput,
} from "../src/core/routines/routine-parent-input.ts";
import { entryTurnOrigin, isHostReservedCustomType } from "../src/core/turn-origin.ts";
import { Agent } from "../src/kernel/agent.ts";
import { convertToLlm } from "../src/kernel/messages.ts";
import { PROACTIVE_ANGLE_CUSTOM_TYPE } from "../src/kernel/session/parent-input-custom-types.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

const due = Date.parse("2026-12-15T17:30:00Z");
const halfHour = 30 * 60_000;
const window: RoutineScheduleInput = {
	kind: "calendar",
	dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 },
	timeZone: "UTC",
	wakeSession: true,
};

function bindScheduledRequest(manager: SessionManager, requestId: string) {
	manager.appendRequestSnapshot({
		requestId,
		reason: "initial",
		api: "openai-completions",
		provider: "fixture",
		modelId: "model",
		effectiveConfigFingerprint: "config",
		systemFingerprint: "system",
		toolsFingerprint: "tools",
		historyFingerprint: "history",
		messageEntryIds: [],
	});
	manager.recordParentInputWakeRequest(requestId, convertToLlm(manager.buildSessionContext().messages));
}

function fixture(schedule: RoutineScheduleInput = window) {
	const dir = mkdtempSync(join(tmpdir(), "pi-scheduled-delivery-"));
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(dir), dir);
	const store = new PersistentBotTeamStore(dir);
	const receiptOrigin = captureWorkerReceiptOrigin(manager);
	const parentSessionId = manager.getSessionId();
	const request = {
		routineId: "updates",
		target: { kind: "session" as const, parentSessionId },
		receiptOrigin,
		prompt: "Check <queue> & report changes\nDo this once.",
		schedule,
		nowMs: due - halfHour,
	};
	const saved = store.upsertRoutine(request);
	let now = due;
	const clock = { now: () => now, openedAt: request.nowMs };
	store.claimDueRoutineOccurrences({
		parentSessionId,
		owner: "host",
		nowMs: now,
		sessionOpenedAt: clock.openedAt,
		leaseMs: 10_000,
		limit: 2,
	});
	const [delivery] = store.listPendingRoutineDeliveries(parentSessionId, 1);
	if (!delivery) throw new Error("Expected the saved clock's 17:30 session prompt");
	const input = routineParentInput(delivery);
	const runCommittedHistory = vi.fn();
	const prepareHistory = vi.fn<ParentInputDeliveryDeps["prepareHistory"]>();
	const shouldSkipPendingTurnInput = vi.fn<NonNullable<ParentInputDeliveryDeps["shouldSkipPendingTurnInput"]>>(
		(pending) => obsoleteSessionPrompt(store, manager.getEntry(pending.entryId), clock),
	);
	const warn = vi.fn();
	const alarms = new Map<() => void, number>();
	const timers = {
		now: clock.now,
		setTimeout: (callback: () => void, delayMs: number) => {
			alarms.set(callback, delayMs);
			return callback;
		},
		clearTimeout: (token: unknown) => alarms.delete(token as () => void),
	};
	const foreground = {
		subscribeActivity: () => () => {},
		getCurrentSubmissionEpoch: () => 1,
		acquireSubmission: async (_signal: AbortSignal, options?: { beforeOwnership?: () => void }) => {
			options?.beforeOwnership?.();
			return { signal: new AbortController().signal, epoch: 1 };
		},
		assertSubmissionCurrent: () => {},
		ownsSubmission: () => true,
		releaseSubmission: () => {},
		runCommittedHistory,
	} as unknown as ForegroundRecoveryController;
	const agent = { state: { messages: [] }, resetSanitizerPrefixHorizon: () => {} };
	const controller = new ParentInputDeliveryController(
		{
			getSessionManager: () => manager,
			getAgent: () => agent as unknown as ReturnType<ParentInputDeliveryDeps["getAgent"]>,
			prepareHistory,
			warn,
			holdLateWork: () => {},
			shouldSkipPendingTurnInput,
			withScheduledPromptBinding: (bind) => store.withRoutineReadLock(bind),
			scheduledPromptTimers: () => timers,
		},
		foreground,
		{ beginExecution: () => {} },
	);
	onTestFinished(() => {
		controller.shutdown();
		store.dispose();
		rmSync(dir, { recursive: true, force: true });
	});
	const send = () =>
		deliverWhilePending(store, delivery, input, controller.deliver.bind(controller), () => false, clock);
	return {
		store,
		manager,
		saved,
		request,
		delivery,
		input,
		clock,
		send,
		controller,
		warn,
		shouldSkipPendingTurnInput,
		prepareHistory,
		runCommittedHistory,
		alarms,
		fireAlarm: async (delay: number) => {
			expect([...alarms.values()]).toEqual([delay]);
			const [alarm] = [...alarms.keys()];
			alarms.delete(alarm!);
			alarm!();
			await controller.settled();
		},
		setNow: (at: number) => {
			now = at;
		},
	};
}

it("delivers the saved instruction as a routine turn even when the worker-result budget is spent", async () => {
	const f = fixture();
	expect(routineParentInput(f.delivery, true)).toEqual(f.input);
	expect(f.input.mode).toBe("turn");
	expect(f.input.message.customType).toBe(ROUTINE_SESSION_PROMPT_TYPE);
	expect(isHostReservedCustomType(ROUTINE_SESSION_PROMPT_TYPE)).toBe(true);
	expect(f.input.message.content).toContain("Check \\u003cqueue\\u003e \\u0026 report changes\\nDo this once.");
	expect(f.input.message.details).not.toHaveProperty("outcome");
	const receipt = await f.send();
	if (receipt === "settled") throw new Error("The due prompt must be physically saved.");
	const entry = f.manager.getEntry(receipt.entryId)!;
	expect(entryTurnOrigin(entry)).toEqual({ v: 1, k: "routine" });
	expect(obsoleteSessionPrompt(f.store, entry, f.clock)).toBe(false);
	f.setNow(due + halfHour);
	expect(obsoleteSessionPrompt(f.store, entry, f.clock)).toBe(true);
	// A replay gets the original receipt even if the clock advanced while the journal was being acknowledged.
	expect(await f.send()).toEqual(receipt);
	expect(f.manager.getPendingParentInputs("turn")).toHaveLength(1);
});

it.each(["closed", "paused", "edited", "deleted", "reopened"] as const)(
	"settles an unappended %s slot without starting a later model turn",
	async (change) => {
		const f = fixture();
		if (change === "closed") f.setNow(due + halfHour);
		if (change === "reopened") {
			f.clock.openedAt = due + 1;
			f.setNow(due + 2);
		}
		if (change === "deleted") f.store.deleteRoutine(f.saved.routineId, f.saved.revision, due);
		if (change === "edited" || change === "paused") {
			f.store.upsertRoutine({
				...f.request,
				nowMs: due,
				expectedRevision: f.saved.revision,
				enabled: change !== "paused",
				prompt: change === "edited" ? "Different task" : f.request.prompt,
			});
		}
		expect(await f.send()).toBe("settled");
		expect(f.manager.getParentInput(f.input.deliveryId)).toBeUndefined();
		expect(f.store.listPendingRoutineDeliveries(f.manager.getSessionId(), 1)).toEqual([]);
		expect(f.store.listRoutineOccurrences({ routineId: f.saved.routineId })[0]?.result?.deliveryMarker).toBe(
			"skipped:obsolete_session_prompt",
		);
	},
);

it("retires the singleton when preparation crosses closing time before any provider call", async () => {
	const f = fixture();
	await f.send();
	f.prepareHistory.mockImplementationOnce(() => f.setNow(due + halfHour));
	f.controller.start();
	await f.controller.settled();
	expect(f.prepareHistory).toHaveBeenCalledOnce();
	expect(f.runCommittedHistory).not.toHaveBeenCalled();
	expect(f.warn).not.toHaveBeenCalled();
	expect(f.manager.getParentInputWake()).toBeUndefined();
	expect(f.manager.getSkippedParentInputIds().has(f.input.deliveryId)).toBe(true);
});

it.each(["recovery", "preparation", "first binding"] as const)(
	"retires a proactive reminder that loses its work during %s without a paid retry",
	async (stage) => {
		const f = fixture();
		await f.controller.deliver({
			deliveryId: "nudge",
			payloadDigest: "1".repeat(64),
			origin: captureWorkerReceiptOrigin(f.manager),
			message: { customType: PROACTIVE_ANGLE_CUSTOM_TYPE, content: "Inspect the caller.", display: false },
		});
		f.shouldSkipPendingTurnInput.mockReturnValue(false);
		const expire = () => {
			f.shouldSkipPendingTurnInput.mockReturnValue(true);
		};
		if (stage === "recovery") {
			f.manager.beginParentInputWake();
			expire();
		} else if (stage === "preparation") {
			f.prepareHistory.mockImplementationOnce(expire);
		} else {
			f.runCommittedHistory.mockImplementationOnce(async () => {
				expire();
				expect(() => f.manager.getActiveParentInputWake()).toThrow(/obsolete/);
				// Even if work reappears, a nested retry cannot revive this refused opening.
				f.shouldSkipPendingTurnInput.mockReturnValue(false);
				expect(() => f.manager.getActiveParentInputWake()).toThrow(/obsolete/);
			});
		}
		f.controller.start();
		await f.controller.settled();
		expect(f.runCommittedHistory).toHaveBeenCalledTimes(stage === "first binding" ? 1 : 0);
		expect(f.manager.getParentInputWake()).toBeUndefined();
		expect(f.manager.getSkippedParentInputIds().has("nudge")).toBe(true);
		expect(f.manager.getEntries().some((entry) => entry.type === "request_snapshot")).toBe(false);
		expect(f.warn).not.toHaveBeenCalled();
		expect(f.alarms.size).toBe(0);
	},
);

it.each(["propagated", "absorbed"] as const)(
	"retires a wake when its first-binding freshness refusal is %s by the nested run",
	async (handling) => {
		const f = fixture();
		await f.send();
		f.runCommittedHistory.mockImplementationOnce(async () => {
			f.setNow(due + halfHour);
			if (handling === "absorbed") {
				try {
					f.manager.getActiveParentInputWake();
				} catch {
					/* the nested loop converted the refusal */
				}
			} else f.manager.getActiveParentInputWake();
		});
		f.controller.start();
		await f.controller.settled();
		expect(f.runCommittedHistory).toHaveBeenCalledOnce();
		expect(f.manager.getParentInputWake()).toBeUndefined();
		expect(f.manager.getSkippedParentInputIds().has(f.input.deliveryId)).toBe(true);
		expect(f.warn).not.toHaveBeenCalled();
	},
);

it("does not hide an unrelated run failure after a freshness check refused", async () => {
	const f = fixture();
	await f.send();
	f.runCommittedHistory.mockImplementationOnce(async () => {
		f.setNow(due + halfHour);
		try {
			f.manager.getActiveParentInputWake();
		} catch {
			/* the run observes its refusal */
		}
		throw new Error("unrelated failure");
	});
	f.controller.start();
	await f.controller.settled();
	expect(f.warn).toHaveBeenCalledWith(expect.stringContaining("unrelated failure"));
	expect(f.manager.getSkippedParentInputIds().has(f.input.deliveryId)).toBe(false);
});

it("checks the active wake before snapshot metadata or buffered prompt commit", async () => {
	const f = fixture();
	await f.send();
	const wake = f.manager.beginParentInputWake()!;
	const deactivate = f.manager.activateParentInputWake(wake.wakeId, () => {
		throw new Error("stale before binding");
	});
	const agent = new Agent();
	const commitSessionBuffer = vi.fn(() => new Map());
	new ForegroundLifecycleAdapter(agent, f.manager, { commitSessionBuffer }).install();
	await expect(agent.onProviderRequestSnapshot!({} as never)).rejects.toThrow("stale before binding");
	expect(commitSessionBuffer).not.toHaveBeenCalled();
	expect(f.manager.getEntries().some((entry) => entry.type === "request_snapshot")).toBe(false);
	deactivate();
});

it("rechecks the scheduled prompt under the roster lock through its first binding", async () => {
	const f = fixture();
	await f.send();
	const wake = f.manager.beginParentInputWake()!;
	const entryId = wake.inputs[0]!.entryId;
	const stale = new Error("stale at binding");
	const assertCurrent = () => {
		if (obsoleteSessionPrompt(f.store, f.manager.getEntry(entryId), f.clock)) throw stale;
	};
	const deactivate = f.manager.activateParentInputWake(wake.wakeId, assertCurrent, (bind) => {
		f.store.upsertRoutine({ ...f.request, nowMs: due, expectedRevision: f.saved.revision, enabled: false });
		f.store.withRoutineReadLock(bind);
	});
	expect(() => bindScheduledRequest(f.manager, "stale")).toThrow(stale);
	deactivate();
	expect(
		f.manager
			.getEntries()
			.some((entry) => entry.type === "custom" && entry.customType === "parent_input_wake_request"),
	).toBe(false);
});

it("holds the roster lock until the first binding is durable", async () => {
	const f = fixture();
	await f.send();
	const wake = f.manager.beginParentInputWake()!;
	const entryId = wake.inputs[0]!.entryId;
	const deactivate = f.manager.activateParentInputWake(
		wake.wakeId,
		() => {
			if (obsoleteSessionPrompt(f.store, f.manager.getEntry(entryId), f.clock)) throw new Error("stale");
		},
		(bind) =>
			f.store.withRoutineReadLock(() => {
				expect(() =>
					f.store.upsertRoutine({ ...f.request, nowMs: due, expectedRevision: f.saved.revision, enabled: false }),
				).toThrow();
				bind();
			}),
	);
	bindScheduledRequest(f.manager, "fresh");
	deactivate();
	expect(
		f.manager
			.getEntries()
			.some((entry) => entry.type === "custom" && entry.customType === "parent_input_wake_request"),
	).toBe(true);
	expect(f.store.getRoutine(f.saved.routineId)?.enabled).toBe(true);
});

it("expires a queued interval at the next slot and excludes a manual check outside the requested window", async () => {
	const f = fixture({ kind: "interval", intervalMs: halfHour, wakeSession: true });
	f.setNow(due + halfHour);
	expect(await f.send()).toBe("settled");
	const daily = fixture();
	expect(() =>
		daily.store.claimManualRoutineOccurrence({
			parentSessionId: daily.manager.getSessionId(),
			routineId: daily.saved.routineId,
			expectedRevision: daily.saved.revision,
			commandId: "manual",
			nowMs: due + halfHour,
			owner: "host",
			leaseMs: 10_000,
		}),
	).toThrow(/outside its saved hours/);
});

it("never repeats the binding body when the transcript write fails inside the roster lock", () => {
	const f = fixture();
	let calls = 0;
	const persist = () => {
		calls++;
		throw Object.assign(new Error("transcript commit uncertain"), { code: "ELOCKED" });
	};
	expect(() => f.store.withRoutineReadLock(persist)).toThrow("transcript commit uncertain");
	expect(calls).toBe(1);
});

it.each(["propagated", "absorbed"] as const)(
	"rechecks the clock after %s contention without another owner message",
	async (handling) => {
		const f = fixture();
		await f.send();
		f.runCommittedHistory.mockImplementationOnce(async () => {
			const competing = () => f.store.withRoutineReadLock(() => bindScheduledRequest(f.manager, "busy"));
			if (handling === "propagated") competing();
			else expect(competing).toThrow();
		});
		f.controller.start();
		await f.controller.settled();
		expect(f.warn).not.toHaveBeenCalled();
		expect(f.manager.getParentInputWake()).toBeDefined();
		f.setNow(due + halfHour);
		await f.fireAlarm(1_000);
		expect(f.manager.getSkippedParentInputIds().has(f.input.deliveryId)).toBe(true);
		expect(f.runCommittedHistory).toHaveBeenCalledOnce();
		expect(f.alarms.size).toBe(0);
	},
);

it("bounds retries of the unbound check, and releases the pending alarm at shutdown", async () => {
	const f = fixture();
	await f.send();
	let attempts = 0;
	f.runCommittedHistory.mockImplementation(async () => {
		f.store.withRoutineReadLock(() => bindScheduledRequest(f.manager, `busy-${++attempts}`));
	});
	f.controller.start();
	await f.controller.settled();
	for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) await f.fireAlarm(delay);
	expect(attempts).toBe(6);
	expect(f.alarms.size).toBe(0);
	expect(f.warn).toHaveBeenCalledOnce();
	expect(f.manager.getPendingParentInputs("turn")).toHaveLength(1);
	f.controller.recover();
	await f.controller.settled();
	expect(f.alarms.size).toBe(1);
	f.controller.shutdown();
	expect(f.alarms.size).toBe(0);
});
