import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountingProjectionPath } from "../src/core/cost/accounting-evidence.ts";
import type { HistoricalAccountingProjection } from "../src/core/cost/accounting-projection.ts";
import { SEMANTIC_USAGE_CUSTOM_TYPE, SPAWNED_USAGE_CUSTOM_TYPE } from "../src/core/cost/usage-records.ts";
import { SessionAnalytics } from "../src/core/session-analytics.ts";
import { stateFile } from "../src/core/storage/agent-paths.ts";
import { openSqliteStore, SessionUsageLedger } from "../src/core/storage/sqlite-store.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";
import type { SessionManager } from "../src/kernel/session/session-manager.ts";
import type { SessionEntriesPersistedEvent } from "../src/kernel/session/session-manager-types.ts";
import { FileSnapshotChangedError } from "../src/kernel/storage/bounded-file.ts";
import { createEmptyUsage } from "../src/kernel/usage.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";

const accountingMocks = vi.hoisted(() => ({
	readProjection: undefined as
		| ((
				sessionFile: string,
				options?: { exactSource?: boolean; orchestrationHome?: unknown },
		  ) => Promise<HistoricalAccountingProjection | undefined>)
		| undefined,
	reconcile: undefined as
		| ((roots: unknown, sessionFile: string) => Promise<HistoricalAccountingProjection>)
		| undefined,
}));

vi.mock("../src/core/cost/accounting-history.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/core/cost/accounting-history.ts")>();
	return {
		...actual,
		readAccountingProjection: (
			sessionFile: string,
			options?: Parameters<typeof actual.readAccountingProjection>[1],
		) =>
			accountingMocks.readProjection
				? accountingMocks.readProjection(sessionFile, options)
				: actual.readAccountingProjection(sessionFile, options),
		reconcileSessionAccounting: (
			roots: Parameters<typeof actual.reconcileSessionAccounting>[0],
			sessionFile: string,
		) =>
			accountingMocks.reconcile
				? accountingMocks.reconcile(roots, sessionFile)
				: actual.reconcileSessionAccounting(roots, sessionFile),
	};
});

import { readAccountingProjection, reconcileSessionAccounting } from "../src/core/cost/accounting-history.ts";
import { SessionAccountingHistory } from "../src/core/cost/session-accounting-history.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	accountingMocks.readProjection = undefined;
	accountingMocks.reconcile = undefined;
	vi.useRealTimers();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempSession() {
	const dir = await mkdtemp(join(tmpdir(), "session-accounting-history-"));
	tempDirs.push(dir);
	const agentDir = join(dir, "agent");
	const sessionDir = join(dir, "sessions");
	const sessionId = "sess-test-1";
	const sessionFile = join(sessionDir, `${sessionId}.jsonl`);
	const roots = ownerSessionStorageRoots(agentDir);
	const entries: SessionEntry[] = [];
	const listeners = new Set<(event: SessionEntriesPersistedEvent) => void>();

	const emit = (entryIds: string[], rewritten = false) => {
		const event: SessionEntriesPersistedEvent = { sessionId, sessionFile, entryIds, rewritten };
		for (const listener of listeners) listener(event);
	};

	const pushEntry = (entry: SessionEntry, persist = true) => {
		entries.push(entry);
		if (persist) emit([entry.id]);
	};

	const session = {
		getSessionId: () => sessionId,
		getSessionFile: () => sessionFile,
		getSessionDir: () => sessionDir,
		usesDefaultSessionDir: () => false,
		hasDurableSessionFile: () => true,
		getStorageRoots: () => roots,
		getEntries: () => entries.slice(),
		getEntryCount: () => entries.length,
		getEntriesSince: (startIndex: number) => entries.slice(startIndex),
		getEntry: (id: string) => entries.find((entry) => entry.id === id),
		onEntriesPersisted: (listener: (event: SessionEntriesPersistedEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	} as unknown as SessionManager;

	return { dir, agentDir, sessionDir, sessionId, sessionFile, roots, entries, session, pushEntry, emit };
}

async function writeSessionHeader(fixture: Awaited<ReturnType<typeof makeTempSession>>): Promise<string> {
	await mkdir(fixture.sessionDir, { recursive: true });
	const header = {
		type: "session",
		version: 3,
		id: fixture.sessionId,
		timestamp: "2026-12-19T12:00:00.000Z",
		cwd: fixture.dir,
	};
	const content = `${JSON.stringify(header)}\n`;
	await writeFile(fixture.sessionFile, content);
	return content;
}

function makeUsage(cost: number, tokens = 10) {
	const usage = createEmptyUsage();
	usage.input = tokens;
	usage.totalTokens = tokens;
	usage.cost.input = cost;
	usage.cost.total = cost;
	return usage;
}

function makeSemanticEntry(
	id: string,
	options: { route?: string; toolCallId?: string; cost?: number } = {},
): SessionEntry {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-12-19T12:00:00.000Z",
		customType: SEMANTIC_USAGE_CUSTOM_TYPE,
		data: {
			reportId: `rep-${id}`,
			usage: makeUsage(options.cost ?? 0.25),
			provider: "fixture",
			model: "fixture-model",
			attempt: 1,
			...(options.route ? { route: options.route } : {}),
			...(options.toolCallId ? { origin: { sessionId: "sess-test-1", toolCallId: options.toolCallId } } : {}),
		},
	};
}

function makeSpawnedEntry(id: string, reportId: string, cost = 0.5): SessionEntry {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-12-19T12:00:00.000Z",
		customType: SPAWNED_USAGE_CUSTOM_TYPE,
		data: {
			reportId,
			usage: makeUsage(cost),
			provider: "fixture",
			model: "worker-model",
		},
	};
}

function makeUserEntry(id: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-12-19T12:00:00.000Z",
		message: {
			role: "user",
			content: [{ type: "text", text: "hello" }],
			timestamp: Date.parse("2026-12-19T12:00:00.000Z"),
		},
	} as SessionEntry;
}

function makeProjection(
	sessionId: string,
	sessionFile: string,
	reportIds: string[] = [],
): HistoricalAccountingProjection {
	return {
		version: 1,
		sessionId,
		createdAt: "2026-12-19T12:00:00.000Z",
		source: { path: sessionFile, size: 0, sha256: sha256Hex("") },
		groups: reportIds.length
			? [
					{
						reportIds,
						origin: { sessionId, taskId: "task-1", operationId: "op-1" },
						evidence: [],
					},
				]
			: [],
	};
}

async function flushMicrotasks(turns = 5): Promise<void> {
	for (let i = 0; i < turns; i++) await Promise.resolve();
}

function makeAnalytics(fixture: Awaited<ReturnType<typeof makeTempSession>>, isDisposed = () => false) {
	const onDailyUsageUpdated = vi.fn();
	const analytics = new SessionAnalytics({
		getState: () => ({ messages: [] }) as never,
		getMessages: () => [],
		getModel: () => undefined,
		getSessionManager: () => fixture.session,
		getPendingSemanticUsage: () => ({ reports: [], revision: 0, unresolved: 0 }),
		getSettingsManager: () => ({ getTheme: () => undefined }),
		getToolDefinition: () => undefined,
		getToolArgumentValidationStats: () => ({}) as never,
		getAgentDir: () => fixture.agentDir,
		isDisposed,
		onDailyUsageUpdated,
	});
	return { analytics, onDailyUsageUpdated };
}

describe("SessionAccountingHistory", () => {
	it("settles brand-new zero-evidence sessions without calling reconcileSessionAccounting", async () => {
		const fixture = await makeTempSession();
		const readSpy = vi.fn(async () => undefined);
		const reconcileSpy = vi.fn(async () => makeProjection(fixture.sessionId, fixture.sessionFile));
		accountingMocks.readProjection = readSpy;
		accountingMocks.reconcile = reconcileSpy;
		const onUpdated = vi.fn();

		const history = new SessionAccountingHistory({
			getSession: () => fixture.session,
			isDisposed: () => false,
			onUpdated,
			onError: vi.fn(),
		});

		history.entries();
		await flushMicrotasks();

		expect(readSpy).toHaveBeenCalledTimes(1);
		expect(reconcileSpy).not.toHaveBeenCalled();
		expect(history.settled()).toBe(true);
		expect(history.status()).toBeUndefined();
		expect(onUpdated).toHaveBeenCalledTimes(1);
		await history.close();
	});

	it("skips non-system_one_tool and already-linked semantic_usage entries, debouncing unlinked ones", async () => {
		vi.useFakeTimers();
		const fixture = await makeTempSession();
		const reconcileSpy = vi.fn(async () => makeProjection(fixture.sessionId, fixture.sessionFile));
		accountingMocks.readProjection = async () => makeProjection(fixture.sessionId, fixture.sessionFile);
		accountingMocks.reconcile = reconcileSpy;

		const history = new SessionAccountingHistory({
			getSession: () => fixture.session,
			isDisposed: () => false,
			onUpdated: vi.fn(),
			onError: vi.fn(),
		});

		history.entries();
		await flushMicrotasks();
		expect(history.settled()).toBe(true);

		fixture.pushEntry(makeSemanticEntry("sem-proactive", { route: "proactivity" }));
		fixture.pushEntry(makeSemanticEntry("sem-review"));
		fixture.pushEntry(makeSemanticEntry("sem-linked", { route: "system_one_tool", toolCallId: "tc-1" }));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(reconcileSpy).not.toHaveBeenCalled();
		expect(history.settled()).toBe(true);

		fixture.pushEntry(makeSemanticEntry("sem-unlinked", { route: "system_one_tool" }));
		expect(history.settled()).toBe(false);
		expect(history.status()).toBe("pending");

		await vi.advanceTimersByTimeAsync(2_499);
		expect(reconcileSpy).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		await flushMicrotasks();
		expect(reconcileSpy).toHaveBeenCalledTimes(1);
		expect(history.settled()).toBe(true);
		await history.close();
	});

	it("uses exponential backoff on FileSnapshotChangedError without wiping caches on repeat retries", async () => {
		vi.useFakeTimers();
		const fixture = await makeTempSession();
		const reconcileSpy = vi.fn(async () => {
			throw new FileSnapshotChangedError("busy");
		});
		accountingMocks.readProjection = async () => makeProjection(fixture.sessionId, fixture.sessionFile);
		accountingMocks.reconcile = reconcileSpy;
		const onUpdated = vi.fn();
		const onError = vi.fn();

		const history = new SessionAccountingHistory({
			getSession: () => fixture.session,
			isDisposed: () => false,
			onUpdated,
			onError,
		});

		history.entries();
		await flushMicrotasks();
		onUpdated.mockClear();

		fixture.pushEntry(makeSpawnedEntry("sp-1", "worker:sess-test-1:task-1"));
		await vi.advanceTimersByTimeAsync(2_500);
		await flushMicrotasks();
		expect(reconcileSpy).toHaveBeenCalledTimes(1);
		expect(history.settled()).toBe(false);
		expect(history.status()).toBe("pending");
		expect(onUpdated).toHaveBeenCalledTimes(1);
		expect(onError).not.toHaveBeenCalled();

		// Retry #1 waits 2000ms (no microtask retry storm).
		await flushMicrotasks();
		expect(reconcileSpy).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(1_999);
		expect(reconcileSpy).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		await flushMicrotasks();
		expect(reconcileSpy).toHaveBeenCalledTimes(2);
		// Already deferred: must not trigger another cache wipe / redraw.
		expect(onUpdated).toHaveBeenCalledTimes(1);

		// Non-accounting write while deferred resets quiet timer without microtask reschedule.
		fixture.pushEntry(makeUserEntry("u-1"));
		await vi.advanceTimersByTimeAsync(2_000);
		expect(reconcileSpy).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(500);
		await flushMicrotasks();
		expect(reconcileSpy).toHaveBeenCalledTimes(3);
		expect(onUpdated).toHaveBeenCalledTimes(1);

		await history.close();
	});

	it("clears retryTimer and runs one final best-effort reconcile on close()", async () => {
		vi.useFakeTimers();
		const fixture = await makeTempSession();
		const reconcileSpy = vi.fn(async () => makeProjection(fixture.sessionId, fixture.sessionFile));
		accountingMocks.readProjection = async () => makeProjection(fixture.sessionId, fixture.sessionFile);
		accountingMocks.reconcile = reconcileSpy;

		const history = new SessionAccountingHistory({
			getSession: () => fixture.session,
			isDisposed: () => false,
			onUpdated: vi.fn(),
			onError: vi.fn(),
		});

		history.entries();
		await flushMicrotasks();
		fixture.pushEntry(makeSpawnedEntry("sp-close", "worker:sess-test-1:task-close"));
		expect(reconcileSpy).toHaveBeenCalledTimes(0);

		await history.close();
		expect(reconcileSpy).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(reconcileSpy).toHaveBeenCalledTimes(1);
	});

	it("updates SessionAnalytics cost totals incrementally when hasProjection() is true", async () => {
		const fixture = await makeTempSession();
		fixture.pushEntry(makeSpawnedEntry("sp-1", "worker:sess-test-1:task-1", 1.25), false);
		const projection = makeProjection(fixture.sessionId, fixture.sessionFile, ["worker:sess-test-1:task-1"]);
		accountingMocks.readProjection = async () => projection;
		accountingMocks.reconcile = async () => projection;

		const getEntriesSinceSpy = vi.spyOn(fixture.session, "getEntriesSince");
		const { analytics } = makeAnalytics(fixture);

		expect(analytics.getSpawnedUsage().cost).toBeCloseTo(1.25, 8);
		await flushMicrotasks();
		getEntriesSinceSpy.mockClear();

		fixture.pushEntry(makeSpawnedEntry("sp-2", "other-report-1", 0.75));
		expect(analytics.getSpawnedUsage().cost).toBeCloseTo(2.0, 8);
		expect(getEntriesSinceSpy).toHaveBeenCalled();

		await analytics.dispose();
	});

	it.each(["before hydration", "during shutdown"])(
		"certifies only the projected receipt added %s when hydration finishes on shutdown",
		async (timing) => {
			const fixture = await makeTempSession();
			const entry = makeSpawnedEntry("worker", "receipt");
			const append = `${JSON.stringify(entry)}\n`;
			const header = await writeSessionHeader(fixture);
			const content = header + append;
			const addReceipt = async () => {
				await appendFile(fixture.sessionFile, append);
				fixture.pushEntry(entry);
			};
			if (timing === "before hydration") await addReceipt();
			const loading = Promise.withResolvers<HistoricalAccountingProjection>();
			accountingMocks.readProjection = () => loading.promise;
			let disposed = false;
			const { analytics, onDailyUsageUpdated } = makeAnalytics(fixture, () => disposed);
			analytics.getSpawnedUsage();
			await flushMicrotasks();
			disposed = true;
			const projection = {
				...makeProjection(fixture.sessionId, fixture.sessionFile),
				source: { path: fixture.sessionFile, size: Buffer.byteLength(content), sha256: sha256Hex(content) },
				groups: [
					{
						reportIds: ["receipt"],
						evidence: [],
						components: [{ sourceId: "reply", timestamp: entry.timestamp, usage: makeUsage(0.5) }],
					},
				],
			};
			const reconcile = vi.fn(async () => projection);
			accountingMocks.reconcile = reconcile;
			if (timing === "during shutdown") {
				await addReceipt();
				loading.resolve({
					...makeProjection(fixture.sessionId, fixture.sessionFile),
					source: { path: fixture.sessionFile, size: Buffer.byteLength(header), sha256: sha256Hex(header) },
				});
			} else loading.resolve(projection);
			await flushMicrotasks();
			await analytics.dispose();
			expect(reconcile).toHaveBeenCalledTimes(timing === "during shutdown" ? 1 : 0);
			expect(onDailyUsageUpdated).not.toHaveBeenCalled();
			const store = openSqliteStore({ databasePath: stateFile(fixture.agentDir, "session-usage-ledger.sqlite") });
			try {
				const ledger = new SessionUsageLedger(store.database);
				expect(ledger.getSessionSource(fixture.sessionFile)?.complete).toBe(true);
				expect(store.database.prepare("SELECT event_id FROM session_usage_ledger").all()).toEqual([
					{ event_id: "spawned:accounting:reply" },
				]);
			} finally {
				store.close();
			}
		},
	);

	it("reconciles a final shutdown write after an initially empty history without waking the disposed host", async () => {
		const fixture = await makeTempSession();
		const content = await writeSessionHeader(fixture);
		accountingMocks.readProjection = async () => undefined;
		let disposed = false;
		const { analytics, onDailyUsageUpdated } = makeAnalytics(fixture, () => disposed);
		analytics.getSpawnedUsage();
		await flushMicrotasks();
		expect(onDailyUsageUpdated).toHaveBeenCalledOnce();
		disposed = true;
		const entry = makeSpawnedEntry("late", "late-receipt");
		const append = `${JSON.stringify(entry)}\n`;
		await appendFile(fixture.sessionFile, append);
		fixture.pushEntry(entry);
		await analytics.dispose();
		accountingMocks.readProjection = undefined;
		const refreshed = await readAccountingProjection(fixture.sessionFile, { exactSource: true });
		expect(refreshed?.source.sha256).toBe(sha256Hex(content + append));
		expect(onDailyUsageUpdated).toHaveBeenCalledOnce();
	});

	it("reconciles in a single pass against previous raw projection and rejects mismatched source", async () => {
		const fixture = await makeTempSession();
		const content = await writeSessionHeader(fixture);

		const readProjectionSpy = vi.fn(async () => {
			throw new Error("reconcileSessionAccounting must not call readAccountingProjection");
		});
		accountingMocks.readProjection = readProjectionSpy;

		const first = await reconcileSessionAccounting(fixture.roots, fixture.sessionFile);
		expect(first.sessionId).toBe(fixture.sessionId);
		expect(first.source.sha256).toBe(sha256Hex(content));
		expect(readProjectionSpy).not.toHaveBeenCalled();

		const second = await reconcileSessionAccounting(fixture.roots, fixture.sessionFile);
		expect(second.source.sha256).toBe(sha256Hex(content));
		expect(readProjectionSpy).not.toHaveBeenCalled();

		const mismatched = JSON.stringify({
			...second,
			source: { ...second.source, sha256: "0".repeat(64) },
		});
		await writeFile(accountingProjectionPath(fixture.sessionFile), mismatched, "utf8");
		await expect(reconcileSessionAccounting(fixture.roots, fixture.sessionFile)).rejects.toBeInstanceOf(
			FileSnapshotChangedError,
		);
	});

	it("refreshes a projection when the transcript grows while close is joining its first load", async () => {
		const fixture = await makeTempSession();
		const content = await writeSessionHeader(fixture);
		const original = await reconcileSessionAccounting(fixture.roots, fixture.sessionFile);
		const loading = Promise.withResolvers<HistoricalAccountingProjection>();
		const read = vi.fn(() => loading.promise);
		accountingMocks.readProjection = read;
		const history = new SessionAccountingHistory({
			getSession: () => fixture.session,
			isDisposed: () => false,
			onUpdated: vi.fn(),
			onError: vi.fn(),
		});
		history.entries();
		await flushMicrotasks();
		expect(read).toHaveBeenCalledOnce();

		const entry = makeSemanticEntry("last", { route: "proactivity" });
		const append = `${JSON.stringify(entry)}\n`;
		await appendFile(fixture.sessionFile, append);
		fixture.pushEntry(entry);
		const closing = history.close();
		loading.resolve(original);
		await closing;
		accountingMocks.readProjection = undefined;
		const refreshed = await readAccountingProjection(fixture.sessionFile, { exactSource: true });
		expect(refreshed?.source.sha256).toBe(sha256Hex(content + append));
	});

	it("flushes reconcileSessionAccounting on close when an existing projection is behind session file growth", async () => {
		const fixture = await makeTempSession();
		await mkdir(fixture.sessionDir, { recursive: true });
		await writeFile(fixture.sessionFile, '{"type":"session"}\n', "utf8");
		const projection = makeProjection(fixture.sessionId, fixture.sessionFile, ["r1"]);
		accountingMocks.readProjection = async () => projection;
		const reconcileSpy = vi.fn(async () => projection);
		accountingMocks.reconcile = reconcileSpy;

		const history = new SessionAccountingHistory({
			getSession: () => fixture.session,
			isDisposed: () => false,
			onUpdated: vi.fn(),
			onError: vi.fn(),
		});
		history.entries();
		await flushMicrotasks();
		expect(reconcileSpy).not.toHaveBeenCalled();

		// Session file grew past projection.source.size (0) -> close() must refresh projection.
		await history.close();
		expect(reconcileSpy).toHaveBeenCalledTimes(1);
	});
});
