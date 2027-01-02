import "./setup-tool-catalog.ts";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Model, ProviderResponseTicket, Usage } from "@caupulican/pi-ai";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../src/core/agent-session-contracts.ts";
import type { SessionSemanticUsageDelivery } from "../src/core/cost/semantic-usage-delivery.ts";
import {
	ContinuousChatAccountingHold,
	ContinuousChatCompactionCoordinator,
} from "../src/core/memory/continuous-chat-compaction.ts";
import { ContinuousChatCompactionAdapter } from "../src/core/memory/continuous-chat-compaction-adapter.ts";
import { ContinuousChatIngestor } from "../src/core/memory/continuous-chat-ingest.ts";
import { ContinuousChatRuntime } from "../src/core/memory/continuous-chat-runtime.ts";
import { validateContinuousChatSummaryModel } from "../src/core/memory/continuous-chat-settings.ts";
import { ContinuousChatSpendMeter } from "../src/core/memory/continuous-chat-spend.ts";
import { ContinuousChatStore } from "../src/core/memory/continuous-chat-store.ts";
import { ContinuousChatSummaryDemand } from "../src/core/memory/continuous-chat-summary-demand.ts";
import type { TimerPort } from "../src/core/util/timer-port.ts";
import { harnessLog } from "../src/kernel/harness-log.ts";
import { type FaultableFs, nodeFs } from "../src/kernel/storage/faultable-fs.ts";
import { waitForCondition } from "./fixtures/wait-for-condition.ts";

const model = {
	provider: "anthropic",
	id: "test-model",
	api: "anthropic-messages",
	baseUrl: "https://example.invalid",
} as Model<Api>;
const measured: Usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const missing: Usage = { ...measured, input: 0, output: 0, totalTokens: 0 };
const prefix = {
	systemPrompt: "",
	tools: [],
	view: "<chat>\n</chat>",
	viewCache: { authority: "test", stablePrefixLineCount: 0, lines: [] },
};
const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function setup(fs?: FaultableFs) {
	let now = 0;
	let timerId = 0;
	const scheduled = new Map<number, () => void>();
	let current: Model<Api> | undefined = model;
	let session = "session-a";
	let refuseLease = false;
	let refuseIdentity = false;
	let refuseRequest = false;
	let returnAdmissionError = false;
	let returnBeforeBegin = false;
	let onRecord: (() => void) | undefined;
	let pauseNext = false;
	let refuseAck = false;
	let releasePaused: (() => void) | undefined;
	const cancelled: string[] = [];
	const tickets: ProviderResponseTicket[] = [];
	const signals: (AbortSignal | undefined)[] = [];
	const finish: Array<(result: IsolatedCompletionResult) => void> = [];
	const reject: Array<(error: Error) => void> = [];
	const unresolved: string[] = [];
	const retained: unknown[] = [];
	const receipts = new Map<string, { costUsd: number; observedAtMs: number; pending: boolean }>();
	const identity = () => ({
		sessionId: session,
		sessionFile: join("/tmp", `${session}.jsonl`),
		headerTimestamp: "1970-01-01T00:00:00.000Z",
		persisted: true as const,
	});
	const journal = {
		requestRecovery: () => {},
		cancelUndispatched: (_identity: unknown, token: string) => {
			if (receipts.has(token)) throw new Error("known receipt cannot be cancelled");
		},
		read: (_identity: unknown, token: string) => {
			const receipt = receipts.get(token);
			return receipt
				? {
						kind: "known" as const,
						costUsd: receipt.costUsd,
						observedAtMs: receipt.observedAtMs,
						summarySpendPending: receipt.pending,
					}
				: { kind: "missing" as const };
		},
		acknowledge: (_identity: unknown, token: string) => {
			if (refuseAck) throw new Error("acknowledgement unavailable");
			const receipt = receipts.get(token);
			if (receipt) receipt.pending = false;
		},
	};
	const owner = {
		captureOrigin: () => ({ sessionId: session }),
		summarySpendIdentity: () => {
			if (refuseIdentity) throw new Error("identity unavailable");
			return identity();
		},
		reportUnresolvedRequest: (id: string) => {
			unresolved.push(id);
		},
		beginMaintenance: () => {
			if (refuseLease) throw new Error("journal unavailable");
			return {
				beginRequest: () => {
					if (refuseRequest) throw new Error("request journal unavailable");
				},
				assertCurrent: () => {},
				cancelUndispatchedRequest: (id: string) => {
					cancelled.push(id);
				},
				record: (receipt: unknown) => {
					retained.push(receipt);
					const record = receipt as {
						receiptId: string;
						usage: { cost: { total: number } };
						summaryAccounting: { observedAtMs: number };
					};
					receipts.set(record.receiptId, {
						costUsd: record.usage.cost.total,
						observedAtMs: record.summaryAccounting.observedAtMs,
						pending: true,
					});
					onRecord?.();
					return { kind: "physically_recorded" };
				},
				release: () => {},
			};
		},
	} as unknown as SessionSemanticUsageDelivery;
	const timers: TimerPort = {
		now: () => now,
		setTimeout: (callback) => {
			const id = ++timerId;
			scheduled.set(id, callback);
			return id;
		},
		clearTimeout: (id) => {
			scheduled.delete(id as number);
		},
	};
	const directory = mkdtempSync(join(tmpdir(), "pi-summary-circuit-"));
	directories.push(directory);
	const spend = new ContinuousChatSpendMeter(join(directory, "spend.json"), () => 10, timers, undefined, fs, journal);
	const adapter = new ContinuousChatCompactionAdapter({
		spend,
		usage: () => owner,
		summary: () =>
			current
				? { ok: true, model: current, reference: "test", thinkingLevel: "minimal" }
				: { ok: false, reason: "Summary model is unset." },
		prefixHead: () => ({ systemPrompt: "", tools: [], model: undefined }),
		complete: (options: IsolatedCompletionOptions) => {
			const invoke = (): Promise<IsolatedCompletionResult> => {
				if (returnBeforeBegin) return Promise.resolve({ text: "", usage: missing, stopReason: "error" });
				let ticket: ProviderResponseTicket;
				try {
					options.requestGuard?.(options.model!, options.signal);
					ticket = options.providerResponseObserver!.begin(options.model!, options.signal);
				} catch (error) {
					if (!returnAdmissionError) throw error;
					return Promise.resolve({ text: "", usage: missing, stopReason: "error" });
				}
				tickets.push(ticket);
				signals.push(options.signal);
				return new Promise<IsolatedCompletionResult>((resolve, fail) => {
					finish.push(resolve);
					reject.push(fail);
				});
			};
			if (!pauseNext) return invoke();
			pauseNext = false;
			return new Promise<void>((resolve) => {
				releasePaused = resolve;
			}).then(invoke);
		},
	});
	const start = () => adapter.open(prefix, { level: 0, ordinal: 0 }).send({ task: "summarize" });
	const settlePhysical = (index: number, usage: Usage, responseModel = model.id, errorMessage?: string) => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "summary" }],
			api: model.api,
			provider: model.provider,
			model: responseModel,
			usage,
			stopReason: errorMessage === undefined ? "stop" : "error",
			...(errorMessage !== undefined ? { errorMessage } : {}),
			timestamp: 1,
		};
		tickets[index]!.complete(message);
		return message;
	};
	const settle = (index: number, usage: Usage, responseModel = model.id) => {
		const message = settlePhysical(index, usage, responseModel);
		finish[index]!({ text: "summary", usage, stopReason: "stop", messages: [message] });
	};
	return {
		adapter,
		directory,
		journal,
		refuseIdentity: (value: boolean) => {
			refuseIdentity = value;
		},
		identity,
		receipts,
		start,
		settle,
		settlePhysical,
		endLogical: (index: number) => finish[index]!({ text: "", usage: missing, stopReason: "error" }),
		abandon: (index: number) => reject[index]!(new Error("logical caller stopped")),
		failPhysical: (index: number) => tickets[index]!.failed(new Error("transport failed")),
		unresolved,
		retained,
		cancelled,
		signals,
		ticketCount: () => tickets.length,
		pauseNext: () => {
			pauseNext = true;
		},
		refuseAck: () => {
			refuseAck = true;
		},
		releasePaused: () => {
			if (!releasePaused) throw new Error("No paused request");
			releasePaused();
		},
		timers,
		spendFile: join(directory, "spend.json"),
		runNextTimer: () => {
			const next = scheduled.entries().next().value;
			if (!next) throw new Error("No accounting retry was scheduled.");
			scheduled.delete(next[0]);
			next[1]();
		},
		pendingTimers: () => scheduled.size,
		refuseLease: (value: boolean) => {
			refuseLease = value;
		},
		refuseRequest: (value: boolean) => {
			refuseRequest = value;
		},
		returnAdmissionError: (value: boolean) => {
			returnAdmissionError = value;
		},
		returnBeforeBegin: (value: boolean) => {
			returnBeforeBegin = value;
		},
		onRecord: (callback: () => void) => {
			onRecord = callback;
		},
		advance: (ms: number) => {
			now += ms;
		},
		switchModel: (next: Model<Api> | undefined) => {
			current = next;
		},
		switchSession: (next: string) => {
			session = next;
		},
	};
}

function openRuntime(h: ReturnType<typeof setup>, warn = vi.fn(), closing?: AbortSignal) {
	return ContinuousChatRuntime.open({
		store: new ContinuousChatStore({ agentDir: h.directory, projectKey: "0123456789abcdef" }),
		port: h.adapter,
		timers: h.timers,
		closing,
		prefixHead: () => prefix,
		warn,
	});
}

async function replaySession(runtime: ContinuousChatRuntime, contents: string[], sourceKind: "current" | "prior") {
	const entries = contents.map((content, index) => ({
		type: "message" as const,
		id: String(index),
		parentId: index ? String(index - 1) : null,
		timestamp: "2026-11-19T15:37:50.000Z",
		message: { role: "user" as const, content, timestamp: index },
	}));
	const source = {
		sessionId: "session-a",
		readEntries: async () => new Map(),
		findAncestors: async () => [],
		isAncestor: async () => false,
		entries: (async function* () {
			yield* entries;
		})(),
		close: async () => {},
	};
	const ingestor = new ContinuousChatIngestor({
		appender: runtime,
		readEntry: (id) => entries[Number(id)],
		getParentInputConsumptionSource: () => source,
		warn: vi.fn(),
	});
	if (sourceKind === "current") {
		ingestor.ingestEntries(
			source.sessionId,
			entries.map((entry) => entry.id),
		);
		await ingestor.flush();
	} else await ingestor.recoverSession(source.sessionId, source, "canonical");
}

describe("continuous chat response accounting circuit", () => {
	it.each(["cap", "unknown", "pending acknowledgement", "healthy"] as const)(
		"rechecks %s accounting after a reserved request waits",
		async (outcome) => {
			const h = setup();
			h.pauseNext();
			const first = h.start();
			const reserved = Object.values(JSON.parse(readFileSync(h.spendFile, "utf8")).circuits) as Array<{
				status: string;
				token: string;
			}>;
			expect(reserved).toHaveLength(1);
			expect(reserved[0]!.status).toBe("reserved");
			expect(h.adapter.dispatchHold()?.reasons).toEqual(["in-flight"]);
			h.switchSession("session-b");
			const second = h.start();
			if (outcome === "pending acknowledgement") h.refuseAck();
			if (outcome === "unknown") {
				h.settle(0, missing);
				await expect(second).rejects.toThrow("without reporting measured usage");
			} else {
				h.settle(0, { ...measured, cost: { ...measured.cost, total: outcome === "cap" ? 10 : 0.25 } });
				await expect(second).resolves.toBe("summary");
			}
			if (outcome === "cap") {
				h.switchSession("session-a");
				expect(h.adapter.dispatchHold()).toMatchObject({
					reasons: ["spend", "in-flight"],
					message: expect.stringContaining("daily limit"),
				});
				h.switchSession("session-b");
			}
			h.releasePaused();
			if (outcome === "healthy") {
				await waitForCondition("resumed request admitted by the spend ledger", () => h.ticketCount() === 2);
				h.settle(1, measured);
				await expect(first).resolves.toBe("summary");
			} else {
				await expect(first).rejects.toBeInstanceOf(ContinuousChatAccountingHold);
				expect(h.ticketCount()).toBe(1);
				expect(h.cancelled).toContain(reserved[0]!.token);
				const state = JSON.parse(readFileSync(h.spendFile, "utf8"));
				expect(Object.values(state.circuits)).toContainEqual(
					expect.objectContaining({ token: reserved[0]!.token, status: "held" }),
				);
			}
		},
	);
	it("refuses missing model prices and accepts explicit zero prices", () => {
		const settings = {
			summaryModel: "anthropic/test-model",
			thinkingLevel: "minimal" as const,
			allowExternalSummaryEgress: true,
		};
		const zeroPrice = { ...model, reasoning: true, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
		const unpriced = validateContinuousChatSummaryModel(settings, {
			resolveModel: () => ({ ...zeroPrice, costDefaulted: true }),
		});
		expect(unpriced.ok).toBe(false);
		if (!unpriced.ok) expect(unpriced.reason).toContain("no declared price");
		expect(validateContinuousChatSummaryModel(settings, { resolveModel: () => zeroPrice }).ok).toBe(true);
		const local = { ...zeroPrice, baseUrl: "http://127.0.0.1:1234", costDefaulted: true };
		expect(
			validateContinuousChatSummaryModel(
				{ ...settings, allowExternalSummaryEgress: false },
				{ resolveModel: () => local },
			).ok,
		).toBe(false);
	});

	it("holds dispatch before claiming model work while the summary model is unset", () => {
		const h = setup();
		h.switchModel(undefined);
		expect(h.adapter.dispatchHold()).toMatchObject({
			reasons: ["configuration"],
			message: "Summary model is unset.",
		});
		h.switchModel(model);
		expect(h.adapter.dispatchHold()).toBeUndefined();
		expect(h.ticketCount()).toBe(0);
	});

	it("settles explicitly declared zero pricing with positive measured tokens", async () => {
		const h = setup();
		h.switchModel({ ...model, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
		const run = h.start();
		h.settle(0, measured);
		await expect(run).resolves.toBe("summary");
		expect(h.retained[0]).toMatchObject({ priceKnown: true, usage: { totalTokens: 2, cost: { total: 0 } } });
		expect(h.adapter.dispatchHold()).toBeUndefined();
	});

	it("refuses a default-priced model at physical admission even when configuration validation is bypassed", async () => {
		const h = setup();
		h.switchModel({ ...model, costDefaulted: true });
		await expect(h.start()).rejects.toBeInstanceOf(ContinuousChatAccountingHold);
		expect(h.retained).toHaveLength(0);
		expect(h.unresolved).toHaveLength(0);
	});

	it.each(["turn", "conversation replay", "new historical record", "explicit retry"] as const)(
		"runs local work on an empty open and defers the previous owner's model backlog until demand from %s",
		async (demand) => {
			const h = setup();
			const history = ["A".repeat(4096), "short"];
			const previous = await openRuntime(h);
			try {
				await replaySession(previous, history, "current");
			} finally {
				await previous.stop();
			}
			if (demand !== "conversation replay") h.switchSession("session-b");
			const runtime = await openRuntime(h);
			let settled = 0;
			try {
				const events = vi.fn();
				runtime.subscribe(events);
				// An interrupted previous owner can leave an active ledger entry even when every message was saved.
				if (demand !== "conversation replay") await replaySession(runtime, history, "prior");
				await runtime.appendMany([]);
				await expect(runtime.reserveTurnBoundary(AbortSignal.abort())).rejects.toThrow();
				runtime.start();
				await waitForCondition("historical runtime idle after disk claims", () =>
					events.mock.calls.some(([event]) => event.type === "idle"),
				);
				expect(events).toHaveBeenCalledWith({ type: "idle" });
				expect(h.ticketCount()).toBe(0);
				expect(await runtime.store.readNode({ level: 0, ordinal: 1 })).toMatchObject({ text: "user: short" });
				expect(await runtime.store.readNode({ level: 0, ordinal: 0 })).toBeUndefined();
				expect(await runtime.store.readQueue()).toMatchObject({ running: [], builtLeafPrefix: 0 });

				if (demand === "turn") (await runtime.reserveTurnBoundary()).release();
				else if (demand === "conversation replay") await replaySession(runtime, history, "current");
				else if (demand === "new historical record") await replaySession(runtime, [...history, "new"], "prior");
				else await runtime.retryFailedWork();

				expect(await runtime.store.totalMessages()).toBe(demand === "new historical record" ? 3 : 2);
				await waitForCondition("historical summary physical admission", () => h.ticketCount() === 1);
				h.settle(settled++, measured);
				await waitForCondition("historical parent summary committed", () =>
					events.mock.calls.some(([event]) => event.type === "node" && event.level === 1 && event.ordinal === 0),
				);
				expect(events).toHaveBeenCalledWith({ type: "node", level: 1, ordinal: 0 });
				expect(await runtime.store.readNode({ level: 0, ordinal: 0 })).toMatchObject({ text: "summary" });
				expect(h.ticketCount()).toBe(1);
				expect(h.retained).toHaveLength(1);
			} finally {
				const stopped = runtime.stop();
				while (settled < h.ticketCount()) h.settle(settled++, measured);
				await stopped;
			}
		},
	);

	it("spends at most one old request in a wave and keeps new evidence ahead of the deferred backlog", async () => {
		const h = setup();
		const runtime = await openRuntime(h);
		const events = vi.fn();
		const built = new Set<number>();
		runtime.subscribe((event) => {
			if (event.type === "node" && event.level === 0) built.add(event.ordinal);
			events(event);
		});
		const history = Array.from({ length: 12 }, (_, index) => ({
			kind: "user" as const,
			text: String(index).repeat(700),
			sourceKey: `prior-${index}`,
			date: "2026-11-19T15:37:50.000Z",
		}));
		const recent = history.map((entry) => ({ ...entry, sourceKey: `live-${entry.sourceKey}` }));
		const idle = async () => {
			await waitForCondition("summary wave idle after disk claims", () =>
				events.mock.calls.some(([event]) => event.type === "idle"),
			);
			expect(events).toHaveBeenCalledWith({ type: "idle" });
		};
		let settled = 0;
		const answer = async () => {
			await waitForCondition("next summary physical admission", () => h.ticketCount() === settled + 1);
			events.mockClear();
			h.settle(settled++, measured);
		};
		try {
			await runtime.appendMany(history, "history");
			(await runtime.reserveTurnBoundary()).release();
			await runtime.appendMany(recent);
			runtime.start();
			for (let i = 0; i < 8; i++) await answer();
			await idle();
			expect(h.retained).toHaveLength(8);
			// Claims use endpoint order. Concurrent reads need not reach physical admission in that order.
			expect(history.filter((_, id) => built.has(id))).toHaveLength(1);
			expect(recent.filter((_, id) => built.has(history.length + id))).toHaveLength(7);
			const pending = recent.findIndex((_, id) => !built.has(history.length + id));
			const id = history.length + pending;
			expect(await runtime.store.readNode({ level: 0, ordinal: id })).toBeUndefined();
			expect(await runtime.navigationSource().readMessageById(id)).toMatchObject({ text: recent[pending]!.text });

			events.mockClear();
			await runtime.appendMany(recent);
			await runtime.appendMany([{ ...history[0]!, sourceKey: "new-import" }], "history");
			await runtime.append({ ...recent[0]!, sourceKey: "chunk", text: "short" });
			await waitForCondition("new local leaf committed", () =>
				events.mock.calls.some(([event]) => event.type === "node" && event.level === 0 && event.ordinal === 25),
			);
			expect(events).toHaveBeenCalledWith({ type: "node", level: 0, ordinal: 25 });
			await idle();
			expect(h.ticketCount()).toBe(8);
			(await runtime.reserveTurnBoundary()).release();
			await answer();
			await idle();
			expect(h.ticketCount()).toBe(9);
			expect(history.filter((_, id) => built.has(id))).toHaveLength(2);
		} finally {
			const stopped = runtime.stop();
			while (settled < h.ticketCount()) h.settle(settled++, measured);
			await stopped;
		}
	});

	it("never banks replay demand or lets stale or pre-wire reservations consume a later turn", async () => {
		const h = setup();
		const demand = new ContinuousChatSummaryDemand();
		const target = { level: 0, ordinal: 0 };
		const admission = () => demand.admission(target, () => false);
		expect(demand.scope()).toBe("local");
		demand.observe();
		const prior = admission();
		h.pauseNext();
		const pending = h.adapter.open(prefix, target, undefined, prior).send({ task: "old" });
		demand.beginTurn(1);
		h.releasePaused();
		await expect(pending).rejects.toBeInstanceOf(ContinuousChatAccountingHold);
		expect(h.ticketCount()).toBe(0);
		expect(prior.reserve()).toBeUndefined();
		const obsolete = admission();
		demand.invalidateProjection();
		expect(obsolete.reserve()).toBeUndefined();
		const release = admission().reserve()!;
		expect(demand.scope()).toBe("local");
		release();
		release();
		expect(admission().reserve()).toBeDefined();
		demand.observe();
		demand.invalidateProjection();
		demand.beginTurn(1);
		expect(admission().reserve()).toBeUndefined();
		demand.retry();
		expect(admission().reserve()).toBeDefined();
	});

	it("publishes the shortest clipped answer when the last request cannot fund another correction", async () => {
		const demand = new ContinuousChatSummaryDemand();
		demand.observe();
		const admission = demand.admission({ level: 0, ordinal: 0 }, () => false);
		const send = vi.fn(async () => "explanation ".repeat(100));
		const coordinator = new ContinuousChatCompactionCoordinator(
			{ open: () => ({ send }) },
			{ readNode: async () => undefined, appendNode: async () => true },
		);
		const text = "A".repeat(700);
		const result = await coordinator.run({
			prefix,
			admission,
			target: {
				kind: "leaf",
				record: {
					id: 0,
					kind: "user",
					schemaVersion: 1,
					text,
					textBytes: text.length,
					sourceKey: "original",
					date: "2026-11-19T15:37:50.000Z",
				},
			},
		});
		expect(send).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({ status: "published", replies: 1, node: { text: expect.stringMatching(/…$/u) } });
	});

	it("rechecks queued work on completion without warning or advancing the live request's alarm", async () => {
		const h = setup();
		const warn = vi.fn();
		const runtime = await openRuntime(h, warn);
		const input = { kind: "user", date: "2026-11-19T15:37:50.000Z", text: "A".repeat(4096) } as const;
		let settled = 0;
		try {
			await runtime.append({ ...input, sourceKey: "first" });
			runtime.start();
			await waitForCondition("first queued summary physical admission", () => h.ticketCount() === 1);
			await runtime.append({ ...input, sourceKey: "second" });
			await waitForCondition("queued summary hold alarm", () => h.pendingTimers() === 1);
			expect(h.adapter.dispatchHold()?.reasons).toEqual(["in-flight"]);
			expect(h.ticketCount()).toBe(1);
			expect(warn).not.toHaveBeenCalled();
			h.settle(settled++, measured);
			await waitForCondition("next queued summary physical admission", () => h.ticketCount() === 2);
			expect(warn).not.toHaveBeenCalled();
			h.settle(settled++, missing);
			await waitForCondition("accounting warning after summary settlement", () => warn.mock.calls.length > 0);
			expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ reasons: ["accounting"] }));
		} finally {
			const stopped = runtime.stop();
			while (settled < h.ticketCount()) h.settle(settled++, measured);
			await stopped;
		}
	});

	it.each(["settle", "deadline", "reload"] as const)(
		"closes summary admission and preserves physical accounting on %s",
		async (mode) => {
			const h = setup();
			const closing = new AbortController();
			const runtime = await openRuntime(h, vi.fn(), closing.signal);
			const events = vi.fn();
			runtime.subscribe(events);
			let stopped: Promise<void> | undefined;
			let settled = 0;
			try {
				await replaySession(runtime, ["A".repeat(4096), "B".repeat(4096)], "current");
				runtime.start();
				await waitForCondition("summary admission before shutdown", () => h.ticketCount() === 1);
				if (mode !== "reload") closing.abort();
				stopped = runtime.stop();
				expect(h.signals[0]?.aborted).toBe(mode === "reload");
				if (mode === "deadline") {
					h.runNextTimer();
					await vi.waitFor(() => expect(h.signals[0]?.aborted).toBe(true));
				}
				h.settle(settled++, measured);
				await stopped;
				expect(h.ticketCount()).toBe(1);
				expect(h.retained).toHaveLength(1);
				expect(h.unresolved).toEqual([]);
				expect(h.pendingTimers()).toBe(0);
				const node = { type: "node", level: 0, ordinal: 0 };
				if (mode === "settle") expect(events).toHaveBeenCalledWith(node);
				else expect(events).not.toHaveBeenCalledWith(node);
			} finally {
				stopped ??= runtime.stop();
				while (settled < h.ticketCount()) h.settle(settled++, measured);
				await stopped;
			}
		},
	);

	it("refuses a summary that is still waiting for physical admission when the session closes", async () => {
		const h = setup();
		const closing = new AbortController();
		h.pauseNext();
		const first = h.adapter.open(prefix, { level: 0, ordinal: 0 }, closing.signal).send({ task: "summarize" });
		closing.abort();
		h.releasePaused();
		await expect(first).rejects.toThrow();
		expect(h.ticketCount()).toBe(0);
		expect(h.unresolved).toEqual([]);
		expect(h.retained).toEqual([]);
	});

	it("logs only the provider failure category when an errored summary lacks measured usage", async () => {
		const h = setup();
		const log = vi.spyOn(harnessLog, "warn").mockImplementation(() => {});
		onTestFinished(() => log.mockRestore());
		const run = h.start();
		h.settlePhysical(0, missing, model.id, "HTTP 429: private provider detail");
		h.endLogical(0);
		await expect(run).rejects.toThrow("without reporting measured usage");
		expect(h.unresolved).toHaveLength(1);
		expect(h.retained).toEqual([]);
		expect(h.cancelled).toEqual([]);
		expect(h.ticketCount()).toBe(1);
		expect(log).toHaveBeenCalledExactlyOnceWith("cost", "history summary usage is unknown", {
			requestId: h.unresolved[0],
			node: "node-0-0",
			terminal: "error",
			failure: "rate_limit",
			closing: false,
			cancelled: false,
		});
	});

	it("holds a backlog, admits one half-open request, and only releases it after measured retention", async () => {
		const h = setup();
		const log = vi.spyOn(harnessLog, "warn").mockImplementation(() => {});
		onTestFinished(() => log.mockRestore());
		const first = h.start();
		await expect(h.start()).rejects.toBeInstanceOf(ContinuousChatAccountingHold);
		h.settle(0, missing);
		await expect(first).rejects.toThrow("without reporting measured usage");
		expect(h.unresolved).toHaveLength(1);
		expect(log).toHaveBeenCalledWith("cost", "history summary usage is unknown", {
			requestId: h.unresolved[0],
			node: "node-0-0",
			terminal: "stop",
			closing: false,
			cancelled: false,
		});
		expect(h.adapter.dispatchHold()).toBeDefined();
		await expect(h.start()).rejects.toBeInstanceOf(ContinuousChatAccountingHold);
		h.advance(120_000);
		await expect(h.start()).rejects.toBeInstanceOf(ContinuousChatAccountingHold);
		h.receipts.set(h.unresolved[0]!, { costUsd: 0.25, observedAtMs: h.timers.now(), pending: true });
		expect(h.adapter.dispatchHold()).toBeDefined();
		h.advance(120_000);
		const recovery = h.start();
		await expect(h.start()).rejects.toBeInstanceOf(ContinuousChatAccountingHold);
		h.settle(1, measured);
		await expect(recovery).resolves.toBe("summary");
		expect(h.adapter.dispatchHold()).toBeUndefined();
	});

	it("keeps the failed identity held across model and session switches", async () => {
		const h = setup();
		const first = h.start();
		h.settle(0, missing);
		await expect(first).rejects.toThrow();
		h.switchModel({ ...model, id: "other-model" });
		expect(h.adapter.dispatchHold()).toBeDefined();
		h.switchModel(model);
		expect(h.adapter.dispatchHold()).toBeDefined();
		h.switchSession("session-b");
		expect(h.adapter.dispatchHold()).toBeDefined();
		h.switchSession("session-a");
		expect(h.adapter.dispatchHold()).toBeDefined();
	});

	it("reopens after a failed recovery and observes physical failure after logical completion", async () => {
		const h = setup();
		const first = h.start();
		h.abandon(0);
		await expect(first).rejects.toThrow("logical caller stopped");
		h.failPhysical(0);
		expect(h.adapter.dispatchHold()).toBeDefined();
		h.advance(120_000);
		await expect(h.start()).rejects.toBeInstanceOf(ContinuousChatAccountingHold);
		expect(h.adapter.dispatchHold()).toBeDefined();
	});

	it("releases a node when the logical timeout precedes physical usage and charges its late receipt once", async () => {
		const h = setup();
		const appendNode = vi.fn(async () => true);
		const coordinator = new ContinuousChatCompactionCoordinator(h.adapter, {
			readNode: async () => undefined,
			appendNode,
		});
		const text = "A".repeat(4096);
		const run = () =>
			coordinator.run({
				prefix,
				target: {
					kind: "leaf",
					record: {
						schemaVersion: 1,
						kind: "user",
						id: 0,
						date: "2026-11-19T15:37:50.000Z",
						sourceKey: "user",
						text,
						textBytes: text.length,
					},
				},
			});
		const first = run();
		await waitForCondition("initial leaf request admitted by the spend ledger", () => h.ticketCount() === 1);
		h.endLogical(0);
		await expect(first).resolves.toEqual({ status: "cancelled", replies: 0 });
		await expect(run()).resolves.toEqual({ status: "cancelled", replies: 0 });
		expect(h.ticketCount()).toBe(1);
		expect(appendNode).not.toHaveBeenCalled();
		expect(h.unresolved).toHaveLength(1);
		const late = { ...measured, cost: { ...measured.cost, total: 0.25 } };
		h.settlePhysical(0, late);
		h.settlePhysical(0, late);
		expect(h.retained).toHaveLength(1);
		expect(JSON.parse(readFileSync(h.spendFile, "utf8")).usd).toBe(0.25);
		const replay = run();
		await waitForCondition("replayed leaf request admitted by the spend ledger", () => h.ticketCount() === 2);
		h.settle(1, measured);
		await expect(replay).resolves.toMatchObject({ status: "published" });
		expect(appendNode).toHaveBeenCalledTimes(1);
	});

	it("retains measured cost before holding a mismatched or tokenless response", async () => {
		const h = setup();
		const mismatch = h.start();
		h.settle(0, measured, "different-model");
		await expect(mismatch).rejects.toThrow("does not match");
		expect(h.retained).toHaveLength(1);
		expect(h.adapter.dispatchHold()).toBeDefined();
		h.advance(120_000);
		const tokenless = h.start();
		h.settle(1, { ...missing, cost: { ...missing.cost, total: 0.1 } });
		await expect(tokenless).rejects.toThrow("without reporting measured usage");
		expect(h.retained).toHaveLength(2);
		expect(h.adapter.dispatchHold()).toBeDefined();
		expect(JSON.parse(readFileSync(h.spendFile, "utf8")).usd).toBe(0.1);
	});

	it("classifies unavailable accounting identity as a controlled hold before dispatch", () => {
		const h = setup();
		h.refuseIdentity(true);
		expect(() => h.adapter.open(prefix, { level: 0, ordinal: 0 })).toThrow(ContinuousChatAccountingHold);
	});

	it("holds on custody refusal before dispatch and reparks a refused half-open admission", async () => {
		const h = setup();
		h.refuseLease(true);
		await expect(h.start()).rejects.toBeInstanceOf(ContinuousChatAccountingHold);
		expect(h.adapter.dispatchHold()).toBeDefined();
		h.refuseLease(false);
		h.advance(118_000);
		expect(h.adapter.dispatchHold()).toMatchObject({ reasons: ["accounting"], retryInMs: 2_000 });
		h.advance(2_000);
		h.refuseRequest(true);
		await expect(h.start()).rejects.toBeInstanceOf(ContinuousChatAccountingHold);
		expect(h.adapter.dispatchHold()).toBeDefined();
		await expect(h.start()).rejects.toBeInstanceOf(ContinuousChatAccountingHold);
		h.refuseRequest(false);
		h.advance(120_000);
		const recovery = h.start();
		h.settle(0, measured);
		await expect(recovery).resolves.toBe("summary");
		expect(h.adapter.dispatchHold()).toBeUndefined();
	});

	it("preserves the custody failure when the transport returns an error result", async () => {
		const h = setup();
		h.refuseRequest(true);
		h.returnAdmissionError(true);
		const error = await h.start().catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(ContinuousChatAccountingHold);
		expect((error as Error).cause).toBeInstanceOf(Error);
		expect(((error as Error).cause as Error).cause).toMatchObject({ message: "request journal unavailable" });
		expect(h.adapter.dispatchHold()).toBeDefined();
	});

	it("does not clear a recovery hold when no physical request was dispatched", async () => {
		const h = setup();
		const first = h.start();
		h.settle(0, missing);
		await expect(first).rejects.toThrow();
		h.advance(120_000);
		h.returnBeforeBegin(true);
		await expect(h.start()).rejects.toThrow();
		expect(h.adapter.dispatchHold()).toBeDefined();
	});

	it("retries a late physical settlement after the logical caller has retired", async () => {
		let refuseReplacement = false;
		const fs: FaultableFs = {
			...nodeFs,
			renameSync: (from, to) => {
				if (refuseReplacement) throw new Error("temporary accounting write failure");
				nodeFs.renameSync(from, to);
			},
		};
		const h = setup(fs);
		const first = h.start();
		h.abandon(0);
		await expect(first).rejects.toThrow("logical caller stopped");
		refuseReplacement = true;
		const paid = { ...measured, cost: { ...measured.cost, total: 0.25 } };
		h.settlePhysical(0, paid);
		expect(h.retained).toHaveLength(1);
		expect(h.pendingTimers()).toBe(1);
		const waiting = JSON.parse(readFileSync(h.spendFile, "utf8"));
		expect(Object.values(waiting.circuits)).toEqual([expect.objectContaining({ status: "flight" })]);
		expect(waiting.usd).toBe(0);
		refuseReplacement = false;
		// No new dispatch or logical-session callback: the retained retry alarm alone settles the physical receipt.
		h.runNextTimer();
		const settled = JSON.parse(readFileSync(h.spendFile, "utf8"));
		expect(Object.values(settled.circuits)).toEqual([expect.objectContaining({ status: "settled" })]);
		expect(settled.usd).toBe(0.25);
		expect(h.pendingTimers()).toBe(0);
		h.settlePhysical(0, paid);
		expect(JSON.parse(readFileSync(h.spendFile, "utf8")).usd).toBe(0.25);
	});

	it("settles a retired caller's late response without replacing a newer session's claim", async () => {
		const h = setup();
		const old = h.start();
		h.abandon(0);
		await expect(old).rejects.toThrow("logical caller stopped");
		h.switchSession("session-b");
		const current = h.start();
		const oldPaid = { ...measured, cost: { ...measured.cost, total: 0.1 } };
		h.settlePhysical(0, oldPaid);
		let state = JSON.parse(readFileSync(h.spendFile, "utf8"));
		expect(Object.values(state.circuits)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ status: "settled" }),
				expect.objectContaining({ status: "flight" }),
			]),
		);
		const currentPaid = { ...measured, cost: { ...measured.cost, total: 0.2 } };
		h.settle(1, currentPaid);
		await expect(current).resolves.toBe("summary");
		state = JSON.parse(readFileSync(h.spendFile, "utf8"));
		expect(state.usd).toBeCloseTo(0.3);
		expect(Object.values(state.circuits)).toEqual([
			expect.objectContaining({ status: "settled" }),
			expect.objectContaining({ status: "settled" }),
		]);
	});

	it("keeps multiple pre-midnight observed costs out of a newer day's cap after failed writes", async () => {
		let refuseReplacement = false;
		const fs: FaultableFs = {
			...nodeFs,
			renameSync: (from, to) => {
				if (refuseReplacement) throw new Error("temporary accounting write failure");
				nodeFs.renameSync(from, to);
			},
		};
		const h = setup(fs);
		h.advance(86_399_000);
		const first = h.start();
		h.abandon(0);
		await expect(first).rejects.toThrow("logical caller stopped");
		h.switchSession("session-b");
		const second = h.start();
		h.abandon(1);
		await expect(second).rejects.toThrow("logical caller stopped");
		refuseReplacement = true;
		h.settlePhysical(0, { ...measured, cost: { ...measured.cost, total: 0.1 } });
		h.settlePhysical(1, { ...measured, cost: { ...measured.cost, total: 0.2 } });
		expect(h.pendingTimers()).toBe(1);
		h.advance(2_000);
		refuseReplacement = false;
		const other = new ContinuousChatSpendMeter(h.spendFile, () => 10, h.timers, undefined, undefined, h.journal);
		const newDayKey = "a".repeat(64);
		const newDayToken = other.claim(newDayKey, h.identity());
		other.attempt(newDayKey, newDayToken);
		h.receipts.set(newDayToken, { costUsd: 0.4, observedAtMs: h.timers.now(), pending: true });
		other.settle(newDayKey, newDayToken, true, 0.4, h.timers.now());
		h.runNextTimer();
		const state = JSON.parse(readFileSync(h.spendFile, "utf8"));
		expect(state.day).toBe("1970-01-02");
		expect(state.usd).toBeCloseTo(0.4);
		expect(state.archivedMeasuredUsd).toBeCloseTo(0.3);
		expect(h.pendingTimers()).toBe(0);
		h.settlePhysical(0, { ...measured, cost: { ...measured.cost, total: 0.1 } });
		expect(JSON.parse(readFileSync(h.spendFile, "utf8")).archivedMeasuredUsd).toBeCloseTo(0.3);
	});

	it("freezes the observation day before synchronous usage-journal work crosses midnight", async () => {
		const h = setup();
		h.advance(86_399_000);
		const run = h.start();
		h.onRecord(() => h.advance(2_000));
		h.settle(0, { ...measured, cost: { ...measured.cost, total: 0.25 } });
		await expect(run).resolves.toBe("summary");
		const state = JSON.parse(readFileSync(h.spendFile, "utf8"));
		expect(state.day).toBe("1970-01-02");
		expect(state.usd).toBe(0);
		expect(state.archivedMeasuredUsd).toBe(0.25);
	});

	it("does not duplicate an observed old-day cost when replacement committed before reporting an error", async () => {
		let failAfterRename = false;
		const fs: FaultableFs = {
			...nodeFs,
			renameSync: (from, to) => {
				nodeFs.renameSync(from, to);
				if (failAfterRename) {
					failAfterRename = false;
					throw new Error("ambiguous accounting replacement");
				}
			},
		};
		const h = setup(fs);
		h.advance(86_399_000);
		const old = h.start();
		h.abandon(0);
		await expect(old).rejects.toThrow("logical caller stopped");
		failAfterRename = true;
		h.settlePhysical(0, { ...measured, cost: { ...measured.cost, total: 0.1 } });
		expect(h.pendingTimers()).toBe(1);
		h.advance(2_000);
		const other = new ContinuousChatSpendMeter(h.spendFile, () => 10, h.timers, undefined, undefined, h.journal);
		const key = "a".repeat(64);
		const token = other.claim(key, h.identity());
		other.attempt(key, token);
		h.receipts.set(token, { costUsd: 0.4, observedAtMs: h.timers.now(), pending: true });
		other.settle(key, token, true, 0.4, h.timers.now());
		h.runNextTimer();
		const state = JSON.parse(readFileSync(h.spendFile, "utf8"));
		expect(state.usd).toBe(0.4);
		expect(state.archivedMeasuredUsd).toBe(0.1);
		expect(h.pendingTimers()).toBe(0);
	});

	it("inspects unresolved holds safely and clears acknowledged dead/unknown holds while sparing live owners", async () => {
		const h = setup();
		const run = h.start();
		h.settle(0, missing);
		await expect(run).rejects.toThrow("without reporting measured usage");

		const inspector = new ContinuousChatSpendMeter(h.spendFile, () => 10, h.timers, undefined, undefined, h.journal);
		const inspected = inspector.inspectUnresolved();
		expect(inspected).toHaveLength(1);
		expect(inspected[0]).toMatchObject({
			status: "unknown",
			reason: "unknown_usage",
			sessionId: "session-a",
			sessionDay: "1970-01-01",
			ownerActionable: true,
		});
		expect("sessionFile" in inspected[0]!).toBe(false);

		const repaired = inspector.acknowledgeUnresolved();
		expect(repaired.cleared).toBe(1);
		expect(repaired.remaining).toBe(0);
		expect(repaired.tokens).toHaveLength(1);
		expect(inspector.inspectUnresolved()).toEqual([]);
		expect(inspector.hold(true)).toBeUndefined();

		// Live active owner remains fenced even when acknowledgeUnresolved is invoked.
		const aliveMeter = new ContinuousChatSpendMeter(
			h.spendFile,
			() => 10,
			h.timers,
			{
				own: () => ({ pid: 4242, startTime: "100", hostname: "host-a", machineId: "a".repeat(32) }),
				judge: () => "alive",
			},
			undefined,
			h.journal,
		);
		aliveMeter.claim("b".repeat(64), h.identity());
		expect(aliveMeter.inspectUnresolved()).toEqual([]);
		const liveRepair = aliveMeter.acknowledgeUnresolved();
		expect(liveRepair.cleared).toBe(0);
		expect(liveRepair.remaining).toBe(0);
		expect(JSON.parse(readFileSync(h.spendFile, "utf8")).circuits["b".repeat(64)]?.status).toBe("reserved");
	});

	it("retires a reserved circuit whose owner dies between the initial read and receipt scan (and when already dead)", () => {
		for (const dieDuringPendingCancel of [true, false]) {
			const dir = mkdtempSync(join(tmpdir(), "pi-summary-l2-"));
			directories.push(dir);
			const spendFile = join(dir, "spend.json");
			const timers: TimerPort = { now: () => 5_000, setTimeout: () => 0, clearTimeout: () => {} };
			const keyA = "a".repeat(64);
			const keyB = "b".repeat(64);
			const keyC = "c".repeat(64);
			const tokenA = "11111111-1111-4111-8111-111111111111";
			const tokenB = "22222222-2222-4222-8222-222222222222";
			const identityOf = (sessionId: string) => ({
				sessionId,
				sessionFile: join(dir, `${sessionId}.jsonl`),
				headerTimestamp: "1970-01-01T00:00:00.000Z",
				persisted: true as const,
			});
			const idA = identityOf("sess-a");
			const idB = identityOf("sess-b");
			const idC = identityOf("sess-c");
			writeFileSync(
				spendFile,
				JSON.stringify({
					schemaVersion: 3,
					day: "1970-01-01",
					usd: 0,
					archivedMeasuredUsd: 0,
					circuits: {
						[keyA]: { status: "held", token: tokenA, until: 125_000, pendingCancel: idA },
						[keyB]: { status: "reserved", token: tokenB, owner: { pid: 202, hostname: "test" }, identity: idB },
					},
				}),
			);
			let ownerBAlive = dieDuringPendingCancel;
			const cancelled: string[] = [];
			const meter = new ContinuousChatSpendMeter(
				spendFile,
				() => 10,
				timers,
				{
					own: () => ({ pid: 303, hostname: "test" }),
					judge: (owner) => (owner.pid === 202 ? (ownerBAlive ? "alive" : "dead") : "alive"),
				},
				undefined,
				{
					read: () => ({ kind: "missing" }),
					acknowledge: () => {},
					cancelUndispatched: (_identity, token) => {
						cancelled.push(token);
						if (token === tokenA) ownerBAlive = false;
					},
					requestRecovery: () => ({ kind: "missing" }),
				},
			);
			expect(meter.hold(true)).toBeUndefined();
			const tokenC = meter.claim(keyC, idC, true);
			expect(tokenC).toBeTypeOf("string");
			expect(cancelled).toEqual([tokenA, tokenB]);
			const state = JSON.parse(readFileSync(spendFile, "utf8")) as {
				circuits: Record<string, { status: string; token: string; pendingCancel?: unknown }>;
			};
			expect(state.circuits[keyB]).toMatchObject({ status: "held", token: tokenB });
			expect(state.circuits[keyB]?.pendingCancel).toBeUndefined();
			expect(state.circuits[keyC]).toMatchObject({ status: "reserved", token: tokenC });
		}
	});

	it("emits onAccountingHoldObserved at most once per episode despite transient inspection errors and skips futile prior-day transcript recovery", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-accounting-prior-day-"));
		directories.push(dir);
		const spendFile = join(dir, "spend.json");
		const priorSessionFile = join(dir, "01a236a3.jsonl");
		writeFileSync(
			priorSessionFile,
			`${JSON.stringify({ type: "session", id: "01a236a3-0000-4000-8000-000000000001", timestamp: "2026-12-07T10:00:00.000Z" })}\n`,
		);
		const priorTime = new Date("2026-12-07T12:00:00.000Z");
		utimesSync(priorSessionFile, priorTime, priorTime);

		const key = "a".repeat(64);
		const token = "11111111-1111-4111-8111-111111111111";
		const priorIdentity = {
			sessionId: "01a236a3-0000-4000-8000-000000000001",
			sessionFile: priorSessionFile,
			headerTimestamp: "2026-12-07T10:00:00.000Z",
			persisted: true as const,
		};
		writeFileSync(
			spendFile,
			JSON.stringify({
				schemaVersion: 3,
				day: "2026-12-08",
				usd: 0,
				archivedMeasuredUsd: 0,
				circuits: {
					[key]: {
						status: "flight",
						token,
						owner: { pid: 999, hostname: "test" },
						identity: priorIdentity,
					},
				},
			}),
		);

		let throwInspect = false;
		const recoveryCalls: string[] = [];
		const noticed: Array<string | undefined> = [];
		const timers: TimerPort = {
			now: () => Date.UTC(2026, 11, 8, 12, 0, 0),
			setTimeout: () => 1,
			clearTimeout: () => {},
		};
		const meter = new ContinuousChatSpendMeter(
			spendFile,
			() => 10,
			timers,
			{ own: () => ({ pid: 1000, hostname: "test" }), judge: () => "dead" },
			undefined,
			{
				read: () => ({ kind: "unresolved", reason: "canonical_missing" }),
				acknowledge: () => {},
				cancelUndispatched: () => {},
				requestRecovery: (_id, receiptId) => {
					recoveryCalls.push(receiptId);
				},
			},
		);
		const realInspect = meter.inspectUnresolved.bind(meter);
		meter.inspectUnresolved = () => {
			if (throwInspect) throw new Error("transient lock error");
			return realInspect();
		};
		const adapter = new ContinuousChatCompactionAdapter({
			spend: meter,
			usage: () =>
				({
					captureOrigin: () => ({ sessionId: "current-session" }),
					summarySpendIdentity: () => ({
						sessionId: "current-session",
						sessionFile: join(dir, "current.jsonl"),
						headerTimestamp: "2026-12-08T12:00:00.000Z",
						persisted: true,
					}),
				}) as unknown as SessionSemanticUsageDelivery,
			summary: () => ({ ok: true, model, reference: "test", thinkingLevel: "minimal" }),
			prefixHead: () => ({ systemPrompt: "", tools: [], model: undefined }),
			complete: async () => {
				throw new Error("unused");
			},
			onAccountingHoldObserved: (diag) => noticed.push(diag?.reasonKey),
		});

		const hold1 = adapter.dispatchHold();
		expect(hold1?.reasons).toEqual(["accounting"]);
		expect(hold1?.retryInMs).toBeGreaterThan(120_000);
		expect(recoveryCalls).toEqual([]);
		expect(noticed).toHaveLength(1);

		// Transient inspection failures must not emit "clear" and re-emit a duplicate hold notice.
		throwInspect = true;
		expect(adapter.checkAccountingHealth()).toBeUndefined();
		throwInspect = false;
		const hold2 = adapter.dispatchHold();
		expect(hold2?.reasons).toEqual(["accounting"]);
		expect(noticed).toHaveLength(1);

		// Explicit operator repair clears the hold and resets health observation once.
		const repaired = adapter.acknowledgeAccountingHold();
		expect(repaired.cleared).toBe(1);
		expect(noticed).toEqual([expect.any(String), undefined]);
	});
});
