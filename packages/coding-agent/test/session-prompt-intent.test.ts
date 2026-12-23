import { expect, it, vi } from "vitest";
import type { OwnerEvidenceRecord } from "../src/core/learning/owner-evidence-ledger.ts";
import { scheduledBotId, scheduledTeamId } from "../src/core/routines/routine-bot-recipient.ts";
import { RoutineIntake, type RoutineIntakeDeps } from "../src/core/routines/routine-intake.ts";
import type { SessionClockCommand } from "../src/core/routines/routine-request-admission.ts";

const now = Date.parse("2026-12-01T12:00:00.000Z");
const halfHour = { kind: "interval", intervalMs: 1_800_000, wakeSession: true } as const;
const clock: SessionClockCommand = {
	action: "create",
	routineId: "check",
	prompt: "Check server status",
	schedule: halfHour,
};

function owner(
	text: string,
	sourceId = "one",
	pasted?: readonly { start: number; end: number }[],
): OwnerEvidenceRecord {
	return {
		sessionId: "parent",
		sourceId,
		entryId: sourceId,
		text,
		chars: text.length,
		digest: `digest-${sourceId}`,
		createdAt: new Date(now).toISOString(),
		...(pasted ? { pasted } : {}),
	};
}

function fixture(...records: OwnerEvidenceRecord[]) {
	const sources = new Map(records.map((record) => [record.sourceId, record]));
	let branch = 0;
	let budget: number | undefined;
	let spent = { unresolved: false, totalUsd: 0, operationUsd: 0 };
	let priced = true;
	let requestBudget = true;
	const answer = (probabilityTrue = 0.99, confidence = 0.99) => ({
		kind: "boolean",
		probabilityTrue,
		confidence: { value: confidence },
	});
	const evaluate = vi.fn(async (_program: unknown, _state: unknown, _options: unknown) => ({
		results: { explicit: answer(), faithful: answer() },
	}));
	const isolated = vi.fn();
	const spending = vi.fn(() => spent);
	const usage = { spending, captureOrigin: () => ({ sessionId: "parent", leafId: "owner" }) };
	const deps = {
		parentSessionId: "parent",
		evidence: { findSource: (id: string) => sources.get(id), listOwnerEvidence: () => [...sources.values()] },
		time: { now: () => now },
		captureBranchGuard: () => {
			const captured = branch;
			return () => {
				if (branch !== captured) throw new Error("branch changed");
			};
		},
		model: () => ({ provider: "fixture", id: "model", costDefaulted: !priced }),
		systemOne: () => ({ id: "judge", model: "fixture/judge", capabilities: () => ({ requestBudget }), evaluate }),
		usageOwner: () => usage,
		maxEstimatedUsd: () => budget,
		runIsolatedCompletion: isolated,
	} as unknown as RoutineIntakeDeps;
	return {
		intake: new RoutineIntake(deps),
		sources,
		evaluate,
		isolated,
		spending,
		answer,
		moveBranch: () => {
			branch++;
		},
		setBudget: (value: number) => {
			budget = value;
		},
		setSpending: (value: typeof spent) => {
			spent = value;
		},
		setPriced: (value: boolean) => {
			priced = value;
		},
		setRequestBudget: (value: boolean) => {
			requestBudget = value;
		},
	};
}

it("admits literal owner task and exact interval using one accounted foreground judgment", async () => {
	const f = fixture(owner("Check server status every 30 minutes."));
	await expect(f.intake.admitSessionClock(clock, ["one"])).resolves.toMatchObject({ sourceId: "one" });
	expect(f.evaluate).toHaveBeenCalledTimes(1);
	const [program, state, options] = f.evaluate.mock.calls[0]!;
	expect(program).toMatchObject({ id: "routine.intake" });
	expect(state).toMatchObject({
		ownerMessage: "Check server status every 30 minutes.",
		action: "create",
		routineId: "check",
		proposedRoutine: { instruction: clock.prompt, timing: halfHour },
	});
	expect(options).toMatchObject({
		occupancy: "foreground",
		consequence: "high",
		origin: { operationId: expect.any(String) },
		budget: expect.anything(),
	});
	expect(f.isolated).not.toHaveBeenCalled();
});

it("accepts exact owner words when the cadence interrupts the task", async () => {
	const text = "Check every 30 minutes server status";
	const f = fixture(owner(text));
	await expect(f.intake.admitSessionClock({ ...clock, prompt: text }, ["one"])).resolves.toMatchObject({
		sourceId: "one",
	});
	expect(f.evaluate).toHaveBeenCalledTimes(1);
});

it.each([
	["quoted", owner('My colleague said "Check server status every 30 minutes."')],
	["pasted", owner("Check server status every 30 minutes.", "one", [{ start: 0, end: 37 }])],
	["unrelated", owner("Inspect database logs every 30 minutes.")],
	["different cadence", owner("Check server status every 60 minutes.")],
])("refuses %s before judgment", async (_label, source) => {
	const f = fixture(source);
	await expect(f.intake.admitSessionClock(clock, ["one"])).rejects.toThrow(/exact task words and matching cadence/);
	expect(f.evaluate).not.toHaveBeenCalled();
});

it("selects the newest eligible owner source, rather than an unrelated later message", async () => {
	const f = fixture(
		owner("Check server status every 30 minutes.", "first"),
		owner("Check server status every 30 minutes.", "chosen"),
		owner("Please review the logs.", "later"),
	);
	await expect(f.intake.admitSessionClock(clock, ["first", "chosen", "later"])).resolves.toMatchObject({
		sourceId: "chosen",
	});
	expect(f.evaluate.mock.calls[0]![1]).toMatchObject({
		ownerMessage: "Check server status every 30 minutes.",
		laterOwnerMessages: ["Please review the logs."],
	});
});

it.each([
	["explicit false", 0.01, 0.99, 0.99, 0.99],
	["explicit low confidence", 0.99, 0.89, 0.99, 0.99],
	["faithful false", 0.99, 0.99, 0.01, 0.99],
	["faithful uncertain", 0.99, 0.99, 0.75, 0.99],
	["faithful low confidence", 0.99, 0.99, 0.99, 0.89],
])("rejects %s despite grounded words", async (_label, explicit, explicitConfidence, faithful, faithfulConfidence) => {
	const f = fixture(owner("Check server status every 30 minutes."));
	f.evaluate.mockResolvedValueOnce({
		results: { explicit: f.answer(explicit, explicitConfidence), faithful: f.answer(faithful, faithfulConfidence) },
	});
	await expect(f.intake.admitSessionClock(clock, ["one"])).rejects.toThrow(/did not confirm/);
});

it("judges an owner edit against both the saved routine and the requested window", async () => {
	const f = fixture(owner("Change it to 8am to 6pm only."));
	const command: SessionClockCommand = {
		action: "update",
		routineId: "check",
		prompt: clock.prompt,
		schedule: {
			kind: "calendar",
			timeZone: "UTC",
			dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 },
			wakeSession: true,
		},
		prior: { prompt: clock.prompt, schedule: halfHour, revision: 2, enabled: true },
	};
	await expect(f.intake.admitSessionClock(command, ["one"])).resolves.toMatchObject({ sourceId: "one" });
	expect(f.evaluate.mock.calls[0]![1]).toMatchObject({
		ownerMessage: "Change it to 8am to 6pm only.",
		action: "update",
		savedRoutine: command.prior,
		proposedRoutine: { instruction: clock.prompt, timing: command.schedule },
	});
});

it.each(["branch", "abort", "source", "steer"] as const)(
	"discards a judgment when its %s changes in flight",
	async (change) => {
		const f = fixture(owner("Check server status every 30 minutes."));
		let complete!: (value: Awaited<ReturnType<typeof f.evaluate>>) => void;
		f.evaluate.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					complete = resolve;
				}),
		);
		const abort = new AbortController();
		const pending = f.intake.admitSessionClock(clock, ["one"], abort.signal);
		if (change === "branch") f.moveBranch();
		if (change === "abort") abort.abort(new Error("cancelled"));
		if (change === "steer") f.sources.set("two", owner("Cancel that.", "two"));
		if (change === "source") f.sources.set("one", { ...f.sources.get("one")!, digest: "changed" });
		complete({ results: { explicit: f.answer(), faithful: f.answer() } });
		await expect(pending).rejects.toThrow(
			change === "branch" ? /branch changed/ : change === "abort" ? /cancelled/ : /did not confirm/,
		);
	},
);

it("respects missing budget capability, unsettled accounting, unpriced model and spending limits", async () => {
	const f = fixture(owner("Check server status every 30 minutes."));
	f.setRequestBudget(false);
	await expect(f.intake.admitSessionClock(clock, ["one"])).rejects.toThrow(/no_engine/);
	f.setRequestBudget(true);
	f.setPriced(false);
	await expect(f.intake.admitSessionClock(clock, ["one"])).rejects.toThrow(/model_unpriced/);
	f.setPriced(true);
	f.setSpending({ unresolved: true, totalUsd: 0, operationUsd: 0 });
	await expect(f.intake.admitSessionClock(clock, ["one"])).rejects.toThrow(/accounting_unresolved/);
	f.setSpending({ unresolved: false, totalUsd: 0, operationUsd: 0 });
	f.setBudget(0);
	await expect(f.intake.admitSessionClock(clock, ["one"])).rejects.toThrow(/budget_exhausted/);
	expect(f.evaluate).not.toHaveBeenCalled();
	expect(f.isolated).not.toHaveBeenCalled();
});

it("refuses a five-minute interval and a sparse cron with a five-minute gap", async () => {
	const f = fixture(owner("Check server status every 5 minutes."));
	await expect(
		f.intake.admitSessionClock({ ...clock, schedule: { kind: "interval", intervalMs: 300_000, wakeSession: true } }, [
			"one",
		]),
	).rejects.toThrow(/15 minutes/);
	const cron = fixture(owner("Check server status on cron 0,5 * * * *."));
	await expect(
		cron.intake.admitSessionClock(
			{ ...clock, schedule: { kind: "calendar", cron: "0,5 * * * *", timeZone: "UTC", wakeSession: true } },
			["one"],
		),
	).rejects.toThrow(/15 minutes/);
	expect(f.evaluate).not.toHaveBeenCalled();
	expect(cron.evaluate).not.toHaveBeenCalled();
});

it("allows a directly stated cron at the fifteen-minute limit", async () => {
	const f = fixture(owner("Check server status on cron */15 * * * *."));
	const command: SessionClockCommand = {
		...clock,
		schedule: { kind: "calendar", cron: "*/15 * * * *", timeZone: "UTC", wakeSession: true },
	};
	await expect(f.intake.admitSessionClock(command, ["one"])).resolves.toMatchObject({ sourceId: "one" });
	expect(f.evaluate).toHaveBeenCalledOnce();
});

it("reuses the direct proposal without invoking extraction, even on another admission", async () => {
	const f = fixture(owner("Check server status every 30 minutes."));
	await f.intake.admitSessionClock(clock, ["one"]);
	await f.intake.admitSessionClock(clock, ["one"]);
	expect(f.evaluate).toHaveBeenCalledTimes(2);
	const first = f.evaluate.mock.calls[0]![2] as {
		origin: { operationId: string };
		budget: { remainingUsd(): number };
	};
	const second = f.evaluate.mock.calls[1]![2] as { origin: { operationId: string } };
	expect(first.origin.operationId).toBe(second.origin.operationId);
	expect(first.budget.remainingUsd()).toBeCloseTo(0.03);
	expect(f.isolated).not.toHaveBeenCalled();
});

it("keeps the guard live through the save and sends a later correction for reconsideration", async () => {
	const f = fixture(owner("Check server status every 30 minutes."));
	const admitted = await f.intake.admitSessionClock(clock, ["one"]);
	f.sources.set("two", owner("No, cancel that.", "two"));
	expect(admitted.guard).toThrow(/changed during admission/);
	f.evaluate.mockResolvedValueOnce({ results: { explicit: f.answer(0.01), faithful: f.answer() } });
	await expect(f.intake.admitSessionClock(clock, ["one", "two"])).rejects.toThrow(/did not confirm/);
	expect(f.evaluate.mock.calls[1]![1]).toMatchObject({ laterOwnerMessages: ["No, cancel that."] });
});

it("does not send pasted follow-up text to the session clock judge", async () => {
	const f = fixture(
		owner("Check server status every 30 minutes."),
		owner("Markup from an example", "two", [{ start: 0, end: 22 }]),
	);
	await f.intake.admitSessionClock(clock, ["one", "two"]);
	expect(f.evaluate.mock.calls[0]![1]).toMatchObject({ laterOwnerMessages: ["[pasted text omitted]"] });
});

it("keeps an hours-only edit when a later steer in the same turn is unrelated", async () => {
	const f = fixture(
		owner("An older turn.", "outside"),
		owner("8am to 6pm only."),
		owner("Also review the logs.", "two"),
	);
	const command: SessionClockCommand = {
		...clock,
		action: "update",
		schedule: {
			kind: "calendar",
			timeZone: "UTC",
			dailyWindow: { start: "08:00", end: "18:00", everyMinutes: 30 },
			wakeSession: true,
		},
		prior: { prompt: clock.prompt, schedule: halfHour, revision: 2, enabled: true },
	};
	const admission = await f.intake.admitSessionClock(command, ["one", "two"]);
	expect(f.evaluate).toHaveBeenCalledOnce();
	expect(f.evaluate.mock.calls[0]![1]).toMatchObject({
		earlierOwnerMessages: ["8am to 6pm only."],
		ownerMessage: "Also review the logs.",
	});
	f.sources.set("one", { ...f.sources.get("one")!, digest: "replaced" });
	expect(admission.guard).toThrow(/changed during admission/);
});

it("derives only explicit unquoted bot recipients from owner evidence", () => {
	const text = "Have @analyst check the queue every 30 minutes.";
	const f = fixture(owner(text));
	expect(f.intake.namedRecipientFromSources(["one"])).toEqual({ kind: "bot", name: "@analyst" });
	const g = fixture(owner("Ask bot analyst to check the queue every 30 minutes."));
	expect(g.intake.namedRecipientFromSources(["one"])).toEqual({ kind: "bot", name: "analyst" });
	const quoted = fixture(owner(text, "one", [{ start: 0, end: text.length }]));
	expect(quoted.intake.namedRecipientFromSources(["one"])).toBeUndefined();
	const ambiguous = fixture(owner("Have @analyst and have @reviewer check every 30 minutes."));
	expect(() => ambiguous.intake.namedRecipientFromSources(["one"])).toThrow();
	const embedded = fixture(owner("Every 30 minutes, check the queue and ask bot analyst for help."));
	expect(() => embedded.intake.namedRecipientFromSources(["one"])).toThrow(/embedded/);
});

it.each([
	["Ask team research to check the queue every 30 minutes.", "research"],
	["Ask team @research to check the queue every 30 minutes.", "@research"],
	["Peça à equipe Pesquisa para verificar a fila a cada 30 minutos.", "Pesquisa"],
	['Ask group "Research Team" to check the queue every 30 minutes.', "Research Team"],
])("derives the entire explicit team from %s", (text, expected) => {
	const f = fixture(owner(text));
	expect(f.intake.namedRecipientFromSources(["one"])).toEqual({ kind: "team", name: expected });
});

it("refuses ambiguous, pasted, or competing team recipients", () => {
	const text = "Ask team Research to check the queue every 30 minutes.";
	const start = text.indexOf("Research");
	expect(() =>
		fixture(owner(text, "one", [{ start, end: start + 8 }])).intake.namedRecipientFromSources(["one"]),
	).toThrow();
	expect(() =>
		fixture(
			owner("Ask team research and bot analyst to check the queue every 30 minutes."),
		).intake.namedRecipientFromSources(["one"]),
	).toThrow();
	const teams = [
		{ teamId: "research", name: "Research Team" },
		{ teamId: "other", name: "research" },
	];
	expect(scheduledTeamId("@research", teams)).toBe("research");
	expect(() => scheduledTeamId("research", teams)).toThrow(/ambiguous/);
	expect(() => scheduledTeamId("missing", teams)).toThrow(/missing/);
});

it("leaves ordinary team nouns as session work while refusing embedded or addressed recipients", () => {
	for (const text of ["Check the team inbox every 30 minutes.", "Check our team PRs every 30 minutes."])
		expect(fixture(owner(text)).intake.namedRecipientFromSources(["one"])).toBeUndefined();
	for (const text of [
		"Every 30 minutes, ask team research to check the queue.",
		"Team research, check the queue every 30 minutes.",
	])
		expect(() => fixture(owner(text)).intake.namedRecipientFromSources(["one"])).toThrow(/embedded/);
	expect(() =>
		fixture(owner("Check the team inbox and ask bot analyst every 30 minutes.")).intake.namedRecipientFromSources([
			"one",
		]),
	).toThrow(/embedded/);
});

it.each([
	["Ask bot Mara Vale to check the queue every 30 minutes.", "Mara Vale"],
	['Ask bot "Mara Vale" to check the queue every 30 minutes.', "Mara Vale"],
	["Have the Mara Vale bot check the queue every 30 minutes.", "Mara Vale"],
	["Ask bot José to check the queue every 30 minutes.", "José"],
	["Peça ao bot José da Silva para verificar a fila a cada 30 minutos.", "José da Silva"],
	["Ask bot 李明 to check the queue every 30 minutes.", "李明"],
])("uses the complete named schedule recipient in %s", (text, expectedName) => {
	const f = fixture(owner(text));
	const name = f.intake.namedRecipientFromSources(["one"])?.name;
	expect(name).toBe(expectedName);
	const full = { agentId: "assigned", displayName: expectedName };
	const short = {
		agentId: "prefix",
		displayName: expectedName.includes(" ") ? expectedName.split(" ")[0]! : expectedName.slice(0, -1),
	};
	expect(scheduledBotId(name!, [full])).toBe("assigned");
	expect(scheduledBotId(name!, [short, full])).toBe("assigned");
	expect(() => scheduledBotId(name!, [short])).toThrow(/missing/);
});

it("uses an explicit handle only for that exact ID, even when a display name shadows it", () => {
	const f = fixture(owner("Ask bot @mara-vale to check the queue every 30 minutes."));
	const name = f.intake.namedRecipientFromSources(["one"])!.name;
	expect(name).toBe("@mara-vale");
	const explicit = { agentId: "mara-vale", displayName: "Mara Vale" };
	const other = { agentId: "other", displayName: "mara-vale" };
	expect(scheduledBotId(name, [explicit, other])).toBe("mara-vale");
	expect(() => scheduledBotId(name, [other])).toThrow(/missing/);
});

it("refuses ambiguous, retired, partially pasted or unterminated names without binding a shorter recipient", () => {
	const roster = [
		{ agentId: "mara", displayName: "Mara" },
		{ agentId: "mara-vale", displayName: "Mara Vale", retired: true },
	];
	expect(() => scheduledBotId("Mara Vale", roster)).toThrow(/retired/);
	expect(() => scheduledBotId("Mara", [...roster, { agentId: "other", displayName: "MARA" }])).toThrow(/ambiguous/);
	expect(scheduledBotId("Jose\u0301", [{ agentId: "jose", displayName: "José" }])).toBe("jose");
	const text = "Ask bot Mara Vale to check the queue every 30 minutes.";
	const start = text.indexOf("Vale");
	const pasted = fixture(owner(text, "one", [{ start, end: start + 4 }]));
	expect(() => pasted.intake.namedRecipientFromSources(["one"])).toThrow(/clear bot/);
	const broken = fixture(owner('Ask bot "Mara Vale to check the queue every 30 minutes.'));
	expect(() => broken.intake.namedRecipientFromSources(["one"])).toThrow(/clear bot/);
	const quoted = fixture(owner('She wrote "Ask bot Mara Vale to check every 30 minutes."'));
	expect(quoted.intake.namedRecipientFromSources(["one"])).toBeUndefined();
});

it("suppresses compile-drop notices when intake pre-gate was not hard_pass and skips stale one-shot event proposals", async () => {
	const staleText = "When CI finishes next time, check the logs.";
	const staleSource: OwnerEvidenceRecord = {
		sessionId: "parent",
		sourceId: "stale-ci",
		entryId: "stale-ci",
		text: staleText,
		chars: staleText.length,
		digest: "digest-stale",
		createdAt: new Date(now - 5 * 60_000).toISOString(),
	};
	const records: unknown[] = [];
	let state: { through?: number; batch?: unknown; unannounced?: unknown[] } | undefined;
	const evaluate = vi.fn(async () => ({
		results: {
			requests_automation: { kind: "boolean", probabilityTrue: 0.78, confidence: { value: 0.9 } },
		},
	}));
	const usage = {
		spending: () => ({ unresolved: false, totalUsd: 0, operationUsd: 0 }),
		subscribeSpending: () => () => {},
		captureOrigin: () => ({ sessionId: "parent", leafId: "stale-ci" }),
		recordUsage: vi.fn(),
	};
	const judge = {
		id: "judge",
		model: "fixture/judge",
		capabilities: () => ({ requestBudget: true }),
		evaluate,
	};
	const deps = {
		parentSessionId: "parent",
		store: {
			reload: () => {},
			getRoutine: () => undefined,
			getRoutineIntakeSession: () => state,
			hasRoutineIntakeOrigin: () => false,
			recordRoutineIntake: (
				_sid: string,
				_at: number,
				change: { through?: number; batch?: unknown; announce?: unknown[] },
			) => {
				records.push(change);
				if (change.batch !== undefined) state = { ...state, batch: change.batch ?? undefined };
				if (change.through !== undefined) state = { ...state, through: change.through };
				if (change.announce) state = { ...state, unannounced: [...(state?.unannounced ?? []), ...change.announce] };
			},
		},
		evidence: {
			subscribe: () => () => {},
			readSources: (cursor?: string) => (cursor ? [] : [{ ...staleSource, recordId: "r1", complete: true }]),
			findSource: (id: string) => (id === staleSource.sourceId ? staleSource : undefined),
			listOwnerEvidence: () => [staleSource],
		},
		time: {
			now: () => now,
			setTimeout: (fn: () => void, ms: number) => {
				if (ms <= 2_000) queueMicrotask(fn);
				return 1;
			},
			clearTimeout: () => {},
		},
		hostInactiveReason: () => undefined,
		model: () => ({ provider: "fixture", id: "model", maxTokens: 4096, costDefaulted: false }),
		systemOne: () => judge,
		usageOwner: () => usage,
		maxEstimatedUsd: () => 1,
		isForegroundBusy: () => false,
		subscribeActivity: () => () => {},
		captureOrigin: () => ({ sessionId: "parent", leafId: "stale-ci" }),
		captureBranchGuard: () => () => {},
		deliver: vi.fn(async () => {}),
		isDelivered: () => false,
		warn: vi.fn(),
		runIsolatedCompletion: async ({
			tools,
		}: {
			tools?: { name: string; execute: (id: string, args: unknown) => Promise<unknown> }[];
		}) => {
			const submit = tools?.[0];
			if (submit) {
				await submit.execute("tc1", {
					messages: [
						{
							id: "m1",
							requests: [
								{
									instruction: "check the logs",
									when: "When CI finishes next time",
									timing: { kind: "event" },
									lasts: "next_time_only",
								},
								{
									instruction: "check the logs",
									when: "When CI finishes next time",
									timing: { kind: "interval", every: 10, unit: "minute" },
								},
							],
						},
					],
				});
			}
			return {
				stopReason: "stop",
				text: "",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
		},
	} as unknown as RoutineIntakeDeps;
	const intake = new RoutineIntake(deps);
	// Pre-initialize floor before staleSource so start() reads staleSource as unread.
	state = { through: now - 10 * 60_000 };
	intake.start();
	for (let i = 0; i < 20; i++) await Promise.resolve();
	await intake.settled();
	await intake.stop();
	expect(evaluate).toHaveBeenCalledTimes(1);
	expect(state?.unannounced).toBeUndefined();
});
