import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { reconcileSessionAccounting } from "../src/core/cost/accounting-history.ts";
import { projectHistoricalAccounting } from "../src/core/cost/accounting-projection.ts";
import {
	accumulateCurrentSessionCostsFromEntries,
	aggregateCurrentSessionCostsFromEntries,
	createCurrentSessionCostAccumulator,
	projectPendingSemanticCost,
} from "../src/core/cost/cost-summary.ts";
import {
	aggregateDailyUsageAsync,
	aggregateDailyUsageFromEntries,
	buildSessionUsageDeltas,
	formatDailyUsageBreakdown,
	hasPendingUsageJournal,
} from "../src/core/cost/daily-usage.ts";
import { journalSlotOf } from "../src/core/cost/semantic-usage-journal.ts";
import { aggregateCumulativeUsageFromSessionEntries } from "../src/core/cost/session-usage.ts";
import { computeSessionTaskAndModelMetrics } from "../src/core/cost/task-cost-metrics.ts";
import { USAGE_RECEIPT_CUSTOM_TYPE } from "../src/core/cost/usage-receipt.ts";
import {
	BOT_SESSION_USAGE_LABEL,
	resolveEffectiveEntryCost,
	SEMANTIC_USAGE_CUSTOM_TYPE,
	type SemanticUsageReport,
	SPAWNED_USAGE_CUSTOM_TYPE,
} from "../src/core/cost/usage-records.ts";
import {
	openSqliteStore,
	readSqliteUserVersion,
	SESSION_USAGE_LEDGER_SCHEMA_VERSION,
	SessionUsageLedger,
} from "../src/core/storage/index.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";
import { createEmptyUsage } from "../src/kernel/usage.ts";

const window = { startMs: Date.parse("2026-11-20T00:00:00.000Z"), endMs: Date.parse("2026-11-21T00:00:00.000Z") };

it("preserves pending pricing uncertainty through canonical transfer without inventing spend", () => {
	const entry = semantic("pending-unpriced", 0) as Extract<SessionEntry, { type: "custom" }>;
	const report = entry.data as SemanticUsageReport;
	const pending = projectPendingSemanticCost(createCurrentSessionCostAccumulator(), [report]);
	expect(pending).toMatchObject({ currentCost: 0, apiEquivalentPartial: true });
	const canonical = accumulateCurrentSessionCostsFromEntries(createCurrentSessionCostAccumulator(), [entry]);
	expect(projectPendingSemanticCost(canonical, [report])).toMatchObject({
		currentCost: 0,
		apiEquivalentPartial: true,
	});
	const free = { ...report, priceKnown: true as const };
	expect(projectPendingSemanticCost(createCurrentSessionCostAccumulator(), [free]).apiEquivalentPartial).not.toBe(
		true,
	);
	const paid = { ...report, usage: { ...report.usage, cost: { ...report.usage.cost, total: 1 } } };
	const paidEntry = { ...entry, data: paid };
	const charged = accumulateCurrentSessionCostsFromEntries(createCurrentSessionCostAccumulator(), [paidEntry]);
	expect(projectPendingSemanticCost(charged, [paid]).currentCost).toBe(1);
});

function semantic(id: string, cost: number, priced = false): SessionEntry {
	const usage = createEmptyUsage();
	usage.input = usage.totalTokens = 10;
	usage.cost.input = usage.cost.total = cost;
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-11-20T00:00:00.000Z",
		customType: SEMANTIC_USAGE_CUSTOM_TYPE,
		data: {
			reportId: id,
			usage,
			provider: "fixture-provider",
			model: "same-model",
			attempt: 1,
			...(priced ? { costStatus: "catalog_priced" } : {}),
		},
	};
}

async function expectDailyParity(entries: SessionEntry[], pending: SemanticUsageReport[]) {
	const directory = await mkdtemp(join(tmpdir(), "daily-usage-"));
	try {
		const live = { filePath: join(directory, "live.jsonl"), entries };
		const expected = aggregateDailyUsageFromEntries(entries, window, pending);
		const scan = () => aggregateDailyUsageAsync(directory, false, window, live, pending);
		expect(await scan()).toEqual(expected);
		await writeFile(live.filePath, "");
		const recorded = new Date(window.startMs);
		await utimes(live.filePath, recorded, recorded);
		expect(await scan()).toEqual(expected);
		return expected;
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

it("counts a live pending receipt once before and after its file and canonical record appear", async () => {
	const entry = semantic("pending", 2) as Extract<SessionEntry, { type: "custom" }>;
	const start = { ...(entry.data as SemanticUsageReport), responseTimestamp: entry.timestamp };
	const end = { ...start, reportId: "next-day", responseTimestamp: new Date(window.endMs).toISOString() };
	for (const entries of [[], [entry]]) {
		expect(await expectDailyParity(entries, [start, start, end])).toMatchObject({
			sessions: 1,
			ownCost: 2,
			totalTokens: 10,
		});
	}
	expect(await expectDailyParity([semantic("earlier", 3)], [start])).toMatchObject({ sessions: 1, ownCost: 5 });
});

async function writeUsageArchive(
	directory: string,
	entries: SessionEntry[],
	id = "archived",
	recorded = new Date(window.startMs),
): Promise<string> {
	const file = join(directory, `${id}.jsonl`);
	const header = { type: "session", id, timestamp: recorded.toISOString(), cwd: directory };
	await writeFile(file, `${[header, ...entries].map((row) => JSON.stringify(row)).join("\n")}\n`);
	await utimes(file, recorded, recorded);
	return file;
}

it.each([false, true])(
	"revokes a cached certification until the pending usage journal clears (projection %s)",
	async (projected) => {
		const directory = await mkdtemp(join(tmpdir(), "daily-usage-pending-"));
		const store = openSqliteStore({ databasePath: ":memory:" });
		try {
			const ledger = new SessionUsageLedger(store.database);
			const archived = await writeUsageArchive(directory, [semantic("recorded", 3)]);
			if (projected) await reconcileSessionAccounting(ownerSessionStorageRoots(directory), archived);
			const scan = () => aggregateDailyUsageAsync(directory, false, window, undefined, [], ledger);
			const previous = await scan();
			expect(previous.ownCost).toBe(3);
			expect(ledger.getSessionSource(archived)?.complete).toBe(true);

			const journal = `${archived}.usage-pending.archived.json`;
			const payload = JSON.stringify({ unresolved: [{ requestId: "unknown" }] });
			await writeFile(journal, payload);
			expect(await scan()).toEqual({ ...previous, pending: true });
			expect(ledger.getSessionSource(archived)).toMatchObject({ complete: false, updatedAt: 0 });
			expect(await readFile(journal, "utf8")).toBe(payload);

			await rm(journal);
			expect(await scan()).toEqual(previous);
			expect(ledger.getSessionSource(archived)?.complete).toBe(true);
		} finally {
			store.close();
			await rm(directory, { recursive: true, force: true });
		}
	},
);

it.each([
	{ suffix: "", sessionId: "archived" },
	{ suffix: ".corrupt.1", sessionId: "archived" },
	{ suffix: ".corrupt.4", sessionId: "a".repeat(98) },
])("tracks a fresh journal $suffix over midnight while backfilling cached siblings", async ({ suffix, sessionId }) => {
	const directory = await mkdtemp(join(tmpdir(), "daily-usage-midnight-"));
	const store = openSqliteStore({ databasePath: ":memory:" });
	try {
		const ledger = new SessionUsageLedger(store.database);
		const earlier = new Date(window.startMs - 60_000);
		const prior = { ...semantic("prior", 7), timestamp: earlier.toISOString() };
		const sessionFile = await writeUsageArchive(directory, [prior], sessionId, earlier);
		const sibling = await writeUsageArchive(directory, [semantic("sibling", 3)], "sibling");
		const scan = (startMs = window.startMs) =>
			aggregateDailyUsageAsync(directory, false, { ...window, startMs }, undefined, [], ledger);
		expect((await scan(earlier.getTime())).ownCost).toBe(10);
		expect(ledger.getSessionSource(sessionFile)?.complete).toBe(true);
		ledger.invalidateSessionSource(sibling);
		const headerTimestamp = earlier.toISOString();
		const slot = journalSlotOf({ sessionFile, persisted: true, sessionId, headerTimestamp })!;
		const journal = slot.path + suffix;
		await writeFile(journal, "unreadable evidence");
		const midnight = new Date(window.startMs);
		await utimes(journal, midnight, midnight);
		expect(hasPendingUsageJournal(sessionFile)).toBe(true);
		expect(await scan()).toMatchObject({ ownCost: 3, sessions: 1, pending: true });
		expect(ledger.getSessionSource(sessionFile)).toMatchObject({ complete: false, updatedAt: 0 });
		expect(ledger.getSessionSource(sibling)?.complete).toBe(true);
		const live = { filePath: sessionFile, entries: [prior] };
		expect(await aggregateDailyUsageAsync(directory, false, window, live, [], ledger)).toMatchObject({
			ownCost: 3,
			pending: true,
		});
		await utimes(journal, earlier, earlier);
		expect((await scan()).pending).not.toBe(true);
		expect((await scan(earlier.getTime())).pending).toBe(true);
		await rm(journal);
		await writeFile(`${slot.path}.retired.1`, "retired");
		await writeFile(`${slot.path}.lock`, "lock");
		expect(hasPendingUsageJournal(sessionFile)).toBe(false);
		expect((await scan(earlier.getTime())).pending).not.toBe(true);
		expect(ledger.getSessionSource(sessionFile)?.complete).toBe(true);
	} finally {
		store.close();
		await rm(directory, { recursive: true, force: true });
	}
});

it("deduplicates live and pending receipts only against the indexed sessions and time window actually counted", async () => {
	const directory = await mkdtemp(join(tmpdir(), "daily-usage-ledger-"));
	const store = openSqliteStore({ databasePath: ":memory:" });
	try {
		const ledger = new SessionUsageLedger(store.database);
		const shared = semantic("shared", 1) as Extract<SessionEntry, { type: "custom" }>;
		shared.data = { reportId: shared.id, usage: (shared.data as SemanticUsageReport).usage, route: "proactivity" };
		const priorDay = { ...semantic("prior", 2), timestamp: new Date(window.startMs - 1).toISOString() };
		const archived = await writeUsageArchive(directory, [shared, priorDay]);
		const worker = { ...semantic("current", 4), id: "worker", customType: SPAWNED_USAGE_CUSTOM_TYPE };
		const live = {
			filePath: join(directory, "live.jsonl"),
			entries: [shared, semantic("prior", 2), worker, semantic("current", 8)],
		};
		const held = semantic("held", 16) as Extract<SessionEntry, { type: "custom" }>;
		const pending = [{ ...(held.data as SemanticUsageReport), responseTimestamp: held.timestamp }];
		const scan = () => aggregateDailyUsageAsync(directory, false, window, live, pending, ledger);
		const expected = await scan();
		expect(expected).toMatchObject({
			ownCost: 27,
			spawnedCost: 4,
			reports: 1,
			sessions: 2,
			proactivityCost: 1,
			modelUnknownTokens: 10,
			modelUnknownOperations: 1,
			apiEquivalentPartial: true,
		});
		expect(ledger.getSessionSource(archived)?.complete).toBe(true);
		ledger.appendDeltas(buildSessionUsageDeltas("live", live.entries).deltas);
		ledger.appendDeltas(buildSessionUsageDeltas("outside-scope", [held]).deltas);
		const ids = ["semantic:shared", "semantic:prior", "semantic:current", "spawned:current", "semantic:held"];
		expect(ledger.readWindowTotals(window, () => ["archived"], ids)?.includedEventIds).toEqual(
			new Set(["semantic:shared"]),
		);
		expect(await scan()).toEqual(expected);
		store.close();
		// Losing access to the index must leave the authoritative file scan usable.
		expect(await scan()).toEqual(expected);
	} finally {
		store.close();
		await rm(directory, { recursive: true, force: true });
	}
});

it("reads source certifications, charged IDs and totals from one snapshot after collecting live usage", async () => {
	const directory = await mkdtemp(join(tmpdir(), "daily-usage-snapshot-"));
	const databasePath = join(directory, "ledger.sqlite");
	const reader = openSqliteStore({ databasePath });
	const writer = openSqliteStore({ databasePath });
	try {
		const ledger = new SessionUsageLedger(reader.database);
		const concurrent = new SessionUsageLedger(writer.database);
		const archived = await writeUsageArchive(directory, [semantic("archived", 1)]);
		await aggregateDailyUsageAsync(directory, false, window, undefined, [], ledger);
		const order: string[] = [];
		const entries = [semantic("live", 2)];
		const live = {
			filePath: join(directory, "live.jsonl"),
			get entries() {
				order.push("live");
				return entries;
			},
		};
		const original = ledger.getSessionSource.bind(ledger);
		vi.spyOn(ledger, "getSessionSource").mockImplementationOnce((file) => {
			const source = original(file)!;
			order.push(reader.database.isTransaction ? "snapshot" : "unprotected");
			concurrent.appendDeltas(buildSessionUsageDeltas("archived", [semantic("live", 8)]).deltas);
			return source;
		});
		const read = vi.spyOn(ledger, "readWindowTotals");
		const result = await aggregateDailyUsageAsync(directory, false, window, live, [], ledger);
		expect(order[0]).toBe("live");
		expect(order.at(-1)).toBe("snapshot");
		expect(concurrent.getSessionSource(archived)).toMatchObject({ complete: false, updatedAt: 0 });
		expect(read).toHaveReturnedWith(expect.objectContaining({ ownCost: 1, includedEventIds: new Set() }));
		expect(result).toMatchObject({ ownCost: 3, sessions: 2 });
	} finally {
		writer.close();
		reader.close();
		await rm(directory, { recursive: true, force: true });
	}
});

it("retains receipts but isolates v2 certifications from an already-open v1 writer", async () => {
	const directory = await mkdtemp(join(tmpdir(), "daily-usage-upgrade-"));
	const databasePath = join(directory, "ledger.sqlite");
	const legacy = openSqliteStore({ databasePath });
	const store = openSqliteStore({ databasePath });
	try {
		const entry = semantic("keep", 3);
		const archived = await writeUsageArchive(directory, [entry]);
		const scan = (ledger: SessionUsageLedger) =>
			aggregateDailyUsageAsync(directory, false, window, undefined, [], ledger);
		const original = new SessionUsageLedger(legacy.database);
		const expected = await scan(original);
		const source = original.getSessionSource(archived)!;
		expect(source.complete).toBe(true);
		// Restore v1's layout and keep its prepared statements alive across the other handle's upgrade.
		legacy.database.exec(`
			DROP TRIGGER session_usage_ledger_invalidate_v2;
			DROP INDEX session_usage_ledger_certified_v2;
			ALTER TABLE session_usage_ledger_sources_v2 RENAME TO session_usage_ledger_sessions;
			CREATE INDEX session_usage_ledger_sessions_id ON session_usage_ledger_sessions (session_id);
			PRAGMA user_version = 1;
		`);
		const certify = legacy.database.prepare(`
			INSERT INTO session_usage_ledger_sessions VALUES (?, 'archived', ?, ?, 1, 0, ?)
			ON CONFLICT(source_file) DO UPDATE SET complete = 1, updated_at = excluded.updated_at
		`);
		const append = legacy.database.prepare(`
			INSERT OR IGNORE INTO session_usage_ledger (event_id, session_id, day_utc, occurred_at, model_key, kind, own_cost)
			VALUES (?, 'archived', '2026-11-20', ?, '', 'semantic', 9)
		`);
		const upgraded = new SessionUsageLedger(store.database);
		expect(readSqliteUserVersion(store.database)).toBe(SESSION_USAGE_LEDGER_SCHEMA_VERSION);
		expect(upgraded.getSessionSource(archived)).toBeUndefined();
		expect(upgraded.appendDeltas(buildSessionUsageDeltas("archived", [entry]).deltas)).toBe(0);
		expect(await scan(upgraded)).toEqual(expected);
		append.run("semantic:keep", window.startMs);
		expect(new SessionUsageLedger(store.database).getSessionSource(archived)?.complete).toBe(true);
		expect(() => openSqliteStore({ databasePath, schemaVersion: 1 })).toThrow(/Unsupported SQLite schema version/);
		append.run("semantic:unexpected", window.startMs);
		certify.run(archived, source.sourceSize, source.sourceMtimeMs, Date.now());
		expect(upgraded.getSessionSource(archived)).toMatchObject({ complete: false, updatedAt: 0 });
		expect(await scan(upgraded)).toEqual(expected);
		expect(upgraded.getSessionSource(archived)?.complete).toBe(false);
		const future = SESSION_USAGE_LEDGER_SCHEMA_VERSION + 1;
		store.database.exec(`PRAGMA user_version = ${future}`);
		expect(() => new SessionUsageLedger(store.database)).toThrow(/Unsupported SQLite schema version/);
		expect(readSqliteUserVersion(store.database)).toBe(future);
		expect(upgraded.getSessionSource(archived)?.complete).toBe(false);
	} finally {
		legacy.close();
		store.close();
		await rm(directory, { recursive: true, force: true });
	}
});

it("keeps a reconciled worker breakdown from counting alongside the original parent charge", () => {
	const store = openSqliteStore({ databasePath: ":memory:" });
	try {
		const ledger = new SessionUsageLedger(store.database);
		const source = {
			sourceFile: "parent.jsonl",
			sessionId: "parent",
			sourceSize: 512,
			sourceMtimeMs: 1,
			complete: true,
			hasFragment: false,
		};
		const raw = semantic("receipt", 5) as Extract<SessionEntry, { type: "custom" }>;
		const entry = { ...raw, customType: SPAWNED_USAGE_CUSTOM_TYPE };
		const { usage, reportId } = entry.data as SemanticUsageReport;
		const projected = projectHistoricalAccounting([entry], {
			version: 1,
			sessionId: source.sessionId,
			source: { path: source.sourceFile, size: source.sourceSize, sha256: "0".repeat(64) },
			createdAt: entry.timestamp,
			groups: [
				{
					reportIds: [reportId],
					evidence: [],
					components: [{ usage, sourceId: "reply", timestamp: entry.timestamp }],
				},
			],
		});
		const index = (entries: readonly SessionEntry[]) =>
			ledger.appendDeltas(buildSessionUsageDeltas(source.sessionId, entries).deltas, source);
		index([entry]);
		index([entry]);
		expect(ledger.getSessionSource(source.sourceFile)?.complete).toBe(true);
		index(projected);
		expect(ledger.getSessionSource(source.sourceFile)?.complete).toBe(false);
		expect(aggregateDailyUsageFromEntries(projected, window).spawnedCost).toBe(5);
	} finally {
		store.close();
	}
});

it("counts bot overlap and replay once across cost readers while keeping history in its own id namespace", async () => {
	const entry = semantic("job", 2) as Extract<SessionEntry, { type: "custom" }>;
	const report = { ...(entry.data as SemanticUsageReport), route: "history_summary" as const };
	const receipt = {
		...entry,
		id: "receipt",
		customType: USAGE_RECEIPT_CUSTOM_TYPE,
		data: { reportId: "job", label: "remote", costUsd: 1 },
	};
	const worker = { ...entry, id: "worker", customType: SPAWNED_USAGE_CUSTOM_TYPE };
	const cumulative = (n: number) => {
		const usage = createEmptyUsage();
		usage.input = usage.totalTokens = usage.cost.input = usage.cost.total = n;
		return usage;
	};
	const range = (from: number, through: number) => ({
		...worker,
		id: `range-${from}`,
		data: {
			reportId: "job",
			label: BOT_SESSION_USAGE_LABEL,
			sourceSessionId: "bot",
			usage: cumulative(through - from),
			from: cumulative(from),
			through: cumulative(through),
		},
	});
	const entries = [receipt, worker, range(0, 3), range(1, 5), { ...entry, data: report }, { ...entry, id: "retry" }];
	const totals = accumulateCurrentSessionCostsFromEntries(createCurrentSessionCostAccumulator(), entries.slice(0, 3));
	accumulateCurrentSessionCostsFromEntries(totals, entries.slice(3));
	expect(projectPendingSemanticCost(totals, [report])).toMatchObject({
		currentCost: 8,
		subagentCost: 8,
		subagentReports: 4,
		historySummaryCost: 2,
		historySummaryReports: 1,
	});
	expect(aggregateCumulativeUsageFromSessionEntries(entries).cost.total).toBe(8);
	const metrics = computeSessionTaskAndModelMetrics({ entries });
	expect(metrics.unassignedCostUsd).toBe(8);
	expect(metrics.models.find((row) => row.role === "icm")).toMatchObject({ calls: 1, costUsd: 2 });
	expect(metrics.systemOneReports).toBe(0);

	// The earlier day owns the first three units, even when read after today's overlapping range.
	const yesterday = { ...range(0, 3), timestamp: new Date(window.startMs - 1).toISOString() };
	expect(buildSessionUsageDeltas("parent", [yesterday, { ...entry, data: report }])).toMatchObject({
		hasRanged: true,
		deltas: [{ ownCost: 0, spawnedCost: 2, historySummaryCost: 2, reports: 1 }],
	});
	expect(
		await expectDailyParity([range(1, 5), yesterday], [{ ...report, responseTimestamp: entry.timestamp }]),
	).toMatchObject({
		sessions: 1,
		spawnedCost: 4,
		historySummaryCost: 2,
		reports: 2,
		totalTokens: 12,
		modelUnknownTokens: 2,
		modelUnknownOperations: 1,
	});
});

it("extends direct token totals on append and counts a replayed maintenance charge only once", () => {
	const usage = { ...createEmptyUsage(), input: 4, output: 3, totalTokens: 7 };
	const response: SessionEntry = {
		type: "message",
		id: "response",
		parentId: null,
		timestamp: "2026-11-20T00:00:00.000Z",
		message: {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "fixture",
			content: [],
			timestamp: 1,
			stopReason: "stop",
			usage,
		},
	};
	const receipt = semantic("receipt", 1) as Extract<SessionEntry, { type: "custom" }>;
	receipt.data = { ...(receipt.data as SemanticUsageReport), route: "compaction" };
	const totals = createCurrentSessionCostAccumulator();
	accumulateCurrentSessionCostsFromEntries(totals, [response]);
	expect(totals.directTokens).toEqual({ input: 4, output: 3 });
	accumulateCurrentSessionCostsFromEntries(totals, [receipt, { ...receipt, id: "replay" }, semantic("background", 1)]);
	expect(totals.directTokens).toEqual({ input: 14, output: 3 });
	accumulateCurrentSessionCostsFromEntries(totals, []);
	expect(totals.directTokens).toEqual({ input: 14, output: 3 });
});

it("keeps an unpriced call visible when another call on the same model has a recorded charge", () => {
	const entries = [semantic("priced", 1), semantic("unpriced", 0)];
	const metrics = computeSessionTaskAndModelMetrics({ entries });
	expect(metrics.models).toHaveLength(1);
	expect(metrics.models[0]).toMatchObject({ calls: 2, costUsd: 1, unpricedCalls: 1 });
	expect(metrics.apiEquivalentPartial).toBe(true);
	expect(aggregateDailyUsageFromEntries(entries, window).apiEquivalentPartial).toBe(true);
	expect(formatDailyUsageBreakdown(aggregateDailyUsageFromEntries(entries, window))).toContain(
		"pricing or model attribution",
	);
	expect(aggregateCurrentSessionCostsFromEntries(entries)).toMatchObject({
		currentCost: 1,
		apiEquivalentPartial: true,
	});
});

it("preserves affirmative zero pricing instead of treating every zero-dollar response as missing", () => {
	const entries = [semantic("free", 0, true)];
	const metrics = computeSessionTaskAndModelMetrics({ entries });
	expect(metrics.models[0]).toMatchObject({ costUsd: 0, unpricedCalls: 0 });
	expect(metrics.apiEquivalentPartial).toBe(false);
	expect(aggregateDailyUsageFromEntries(entries, window).apiEquivalentPartial).not.toBe(true);
	expect(aggregateCurrentSessionCostsFromEntries(entries).apiEquivalentPartial).not.toBe(true);
});

it.each([undefined, 0])("distinguishes an absent receipt price from an explicit zero (%s)", (costUsd) => {
	const entry: SessionEntry = {
		type: "custom",
		id: "remote",
		parentId: null,
		timestamp: "2026-11-20T00:00:00.000Z",
		customType: USAGE_RECEIPT_CUSTOM_TYPE,
		data: { reportId: "remote", label: "remote job", totalTokens: 10, ...(costUsd !== undefined ? { costUsd } : {}) },
	};
	expect(computeSessionTaskAndModelMetrics({ entries: [entry] }).apiEquivalentPartial).toBe(costUsd === undefined);
	expect(aggregateDailyUsageFromEntries([entry], window).apiEquivalentPartial === true).toBe(costUsd === undefined);
	expect(buildSessionUsageDeltas("parent", [entry]).deltas[0]).toMatchObject({
		apiEquivalentPartial: costUsd === undefined,
		modelUnknownOperations: 0,
		reports: 1,
	});
	expect(aggregateCurrentSessionCostsFromEntries([entry]).apiEquivalentPartial === true).toBe(costUsd === undefined);
});

it("reconstructs the API estimate of an uncharged Antigravity response at positive catalog rates", () => {
	const usage = createEmptyUsage();
	usage.input = usage.totalTokens = 100;
	const cost = resolveEffectiveEntryCost(usage, {
		provider: "google-antigravity",
		model: "gemini-2.5-flash",
		kind: "semantic",
		costStatus: "catalog_priced",
	});
	expect(cost?.total).toBeGreaterThan(0);
	expect(cost).toMatchObject({ reportedTotal: 0, estimated: true, pricingComplete: true });
	expect(
		resolveEffectiveEntryCost(usage, { provider: "google-antigravity", model: "gemini-2.5-flash", kind: "spawned" }),
	).toMatchObject({ total: 0, pricingComplete: false });
});
