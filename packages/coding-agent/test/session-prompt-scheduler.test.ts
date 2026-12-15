import { expect, it, vi } from "vitest";
import type {
	RoutineDefinitionView,
	RoutineOccurrence,
	RoutineOccurrenceClaimInput,
} from "../src/core/routines/routine-contract.ts";
import { RoutineSchedulerController } from "../src/core/routines/routine-scheduler-controller.ts";

const origin = { sessionId: "parent", leafId: "anchor" };
const now = 120_000;
const savedIntent = { receiptOrigin: origin };

function routine(id: string, direct: boolean): RoutineDefinitionView {
	return {
		routineId: id,
		incarnationId: `${id}-incarnation`,
		revision: 1,
		target: { kind: "session", parentSessionId: "parent" },
		prompt: "Review current progress",
		schedule: { kind: "interval", intervalMs: 60_000, anchorAt: 0, ...(direct ? { wakeSession: true } : {}) },
		cursor: { kind: "interval", nextIndex: 1 },
		nextRunAt: 60_000,
		enabled: true,
		createdAt: new Date(0).toISOString(),
		updatedAt: new Date(0).toISOString(),
		...(direct
			? { receiptOrigin: origin }
			: {
					executionSnapshot: {
						parentSessionId: "parent",
						parentBranchAnchor: "anchor",
						savedIntent: savedIntent as never,
					},
				}),
	};
}

function fixture(options: {
	canDispatch: boolean;
	away?: boolean;
	scope?: "session" | "own-watches";
	botProject?: string;
	cwd?: string;
}) {
	const direct = routine("direct", true);
	const worker =
		options.scope === "own-watches"
			? ({
					...routine("worker", false),
					schedule: {
						kind: "event",
						source: "watch",
						condition: { type: "file", path: "notes.txt", on: "changed" },
					},
					cursor: { kind: "watch", truth: null, fires: 0 },
					executionSnapshot: undefined,
					receiptOrigin: origin,
				} satisfies RoutineDefinitionView)
			: routine("worker", false);
	const pending = {
		occurrenceId: "worker-pending",
		routineId: worker.routineId,
		definition: worker,
		target: worker.target,
		parentOrigin: origin,
		routineRevision: worker.revision,
		trigger: { kind: "manual", requestedAt: now - 2, commandId: "run-worker" },
		createdAt: now - 2,
		updatedAt: now - 2,
		phase: "pending",
	} satisfies RoutineOccurrence;
	const claimed = {
		...pending,
		occurrenceId: "worker-claimed",
		phase: "claimed",
		claim: { owner: "owner", token: "token", leaseUntil: now - 1 },
	} satisfies RoutineOccurrence;
	const botPending: RoutineOccurrence | undefined = options.botProject
		? {
				...pending,
				occurrenceId: "bot-pending",
				routineId: "bot",
				target: { kind: "bot", agentId: "analyst" },
				definition: {
					...worker,
					routineId: "bot",
					target: { kind: "bot", agentId: "analyst" },
					executionSnapshot: undefined,
					receiptOrigin: origin,
					botProjectCwd: options.botProject,
				},
			}
		: undefined;
	const claim = vi.fn((_input: RoutineOccurrenceClaimInput) => ({
		claimed: [],
		journalFull: false,
		journalShareFull: [],
		unschedulable: [],
		awayRefused: [],
		awayHeld: [],
	}));
	const timeout = vi.fn(() => ({}));
	const manual = vi.fn((_input: unknown) => ({ occurrenceId: "manual-bot" }));
	const store = {
		reload: vi.fn(),
		subscribe: () => () => {},
		listRoutines: () => (options.scope === "own-watches" ? [worker] : [direct, worker]),
		listRoutineOccurrences: (filter?: { phases?: readonly string[] }) =>
			[pending, ...(!options.canDispatch ? [claimed] : []), ...(botPending ? [botPending] : [])].filter(
				(item) => !filter?.phases || filter.phases.includes(item.phase),
			),
		claimDueRoutineOccurrences: claim,
		getRoutine: (id: string) =>
			id === "bot" ? botPending?.definition : [direct, worker].find((item) => item.routineId === id),
		claimManualRoutineOccurrence: manual,
		recordRoutineAwayRefusals: vi.fn(),
	};
	const startWorker = vi.fn();
	const scheduler = new RoutineSchedulerController({
		store: store as never,
		worker: { start: startWorker } as never,
		timers: { now: () => now, setTimeout: timeout, clearTimeout: vi.fn() } as never,
		parentSessionId: "parent",
		scope: options.scope ?? "session",
		owner: "owner",
		isDisposed: () => false,
		canDispatch: () => options.canDispatch,
		servesProject: (cwd) => cwd === options.cwd,
		getReceiptOrigin: () => origin,
		canUseOrigin: () => true,
		captureOriginGuard: () => () => {},
		subscribeContext: () => () => {},
		subscribeExecution: () => () => {},
		subscribeCapacity: () => () => {},
		hostEvents: { subscribe: () => () => {}, feed: () => ({ events: [], replayGaps: "" }) },
		...(options.away
			? { away: { gate: () => ({ maxUsdPerRun: 1, maxUsdPerDay: 1 }), refusal: () => undefined } }
			: {}),
		dispatchMessage: vi.fn(),
		warn: vi.fn(),
	});
	return { scheduler, claim, manual, startWorker, timeout };
}

it("claims only direct session clocks with delegation disabled, without recovering worker claims", async () => {
	const { scheduler, claim, startWorker } = fixture({ canDispatch: false });
	scheduler.start();
	await scheduler.tick();
	expect(scheduler.getSessionOpenedAt()).toBe(now);
	expect(claim).toHaveBeenCalledWith(
		expect.objectContaining({
			eligibleRoutineIds: ["direct"],
			eligibleOccurrenceIds: [],
			sessionOpenedAt: now,
		}),
	);
	expect(startWorker).not.toHaveBeenCalled();
	await scheduler.close();
});

it("recovers a named bot fallback only in its saved project", async () => {
	for (const [cwd, expected] of [
		["/other", []],
		["/saved", ["bot-pending"]],
	] as const) {
		const { scheduler, claim } = fixture({ canDispatch: true, botProject: "/saved", cwd });
		scheduler.start();
		await scheduler.tick();
		const occurrences = claim.mock.calls[0]![0].eligibleOccurrenceIds as string[];
		expect(occurrences.filter((id) => id === "bot-pending")).toEqual(expected);
		await scheduler.close();
	}
});

it("pins a named bot fallback manual claim to the revision it read", async () => {
	const { scheduler, manual } = fixture({ canDispatch: true, botProject: "/saved", cwd: "/saved" });
	scheduler.start();
	expect(scheduler.run("bot", undefined, "manual")).toBe("manual-bot");
	expect(manual).toHaveBeenCalledWith(expect.objectContaining({ routineId: "bot", expectedRevision: 1 }));
	await scheduler.close();
});

it.each([{ away: true }, { scope: "own-watches" as const }])(
	"keeps direct session clocks out of away and own-watch holders (%o)",
	async (options) => {
		const { scheduler, claim } = fixture({ canDispatch: true, ...options });
		scheduler.start();
		await scheduler.tick();
		expect(claim).toHaveBeenCalledWith(expect.objectContaining({ eligibleRoutineIds: ["worker"] }));
		await scheduler.close();
	},
);

it("does not arm a due worker clock when delegation is disabled", async () => {
	const { scheduler, timeout } = fixture({ canDispatch: false, away: true });
	scheduler.start();
	await scheduler.tick();
	await Promise.resolve();
	expect(timeout).not.toHaveBeenCalled();
	await scheduler.close();
});
