import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	accumulateCurrentSessionCostsFromEntries,
	aggregateCurrentSessionCostsFromEntries,
	createCurrentSessionCostAccumulator,
	projectPendingSemanticCost,
} from "../src/core/cost/cost-summary.ts";
import {
	aggregateDailyUsageAsync,
	aggregateDailyUsageFromEntries,
	formatDailyUsageBreakdown,
} from "../src/core/cost/daily-usage.ts";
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
	expect(
		await expectDailyParity([range(1, 5), yesterday], [{ ...report, responseTimestamp: entry.timestamp }]),
	).toMatchObject({
		sessions: 1,
		spawnedCost: 4,
		historySummaryCost: 2,
		reports: 2,
		totalTokens: 12,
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
