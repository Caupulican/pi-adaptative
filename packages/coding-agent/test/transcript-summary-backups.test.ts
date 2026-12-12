import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { ForgetProgress } from "../src/core/memory/transcript-forget-progress.ts";
import { renderFrontier, selectFrontier, type TranscriptFrontierNode } from "../src/core/memory/transcript-frontier.ts";
import { TRANSCRIPT_SUMMARY_SCHEMA_VERSION } from "../src/core/memory/transcript-memory-contracts.ts";
import { summaryDependentNodeIds, summaryParentIds } from "../src/core/memory/transcript-summary-node.ts";
import {
	parseProofRecord,
	TRANSCRIPT_SUMMARY_MAX_RELEASED_RECEIPTS,
	TranscriptSummaryScheduler,
} from "../src/core/memory/transcript-summary-scheduler.ts";
import {
	TRANSCRIPT_SUMMARY_MAX_CORRUPT_BACKUPS,
	type TranscriptSummaryManifest,
	TranscriptSummaryStore,
} from "../src/core/memory/transcript-summary-store.ts";
import {
	isEpochMillis,
	isNonNegativeFinite,
	isNonNegativeSafeInteger,
	isPositiveSafeInteger,
	isSha256Hex,
} from "../src/kernel/utils/value-guards.ts";

it("keeps each pending forget's ready-job count until its own publication", () => {
	const progress = new ForgetProgress();
	progress.addEarlyDropped("pending", 2);
	progress.addEarlyDropped("later", 1);
	expect(progress.addEarlyDropped("pending", 0)).toBe(2);
	progress.revocationPublished("later");
	expect(progress.addEarlyDropped("later", 0)).toBe(0);
	expect(progress.addEarlyDropped("pending", 1)).toBe(3);
	progress.reset();
	expect(progress.addEarlyDropped("pending", 0)).toBe(0);
});

it("charges restored frontier bytes at the saved revision with the current tail and internal gaps", () => {
	const sessionId = "session";
	const nodes = [2, 5].map(
		(fromIndex, ordinal): TranscriptFrontierNode => ({
			id: String(ordinal).repeat(64),
			level: 0,
			ordinal,
			sessionId,
			spanRange: { fromIndex, toIndexExclusive: fromIndex + 1 },
			sourceRefs: [],
			quality: "exact_copy",
			text: "café\n界",
		}),
	);
	const input = { sessionId, nodes, allowanceBytes: 4096 };
	const previous = { ...selectFrontier(input).selection, revision: 9 };
	const tail = { toIndexExclusive: 8, reason: "pending" };
	const restored = selectFrontier({ ...input, previous, tail });
	expect(restored.changed).toBe(false);
	expect(restored.selection).toBe(previous);
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const rendered = renderFrontier(previous, byId, { sessionId, gap: restored.gap });
	expect(rendered.text).toContain("no summary for spans [3,5)");
	expect(rendered.text).toContain("no summary yet for spans [6,8)");
	expect(restored.bytes).toBe(Buffer.byteLength(rendered.text));
	const atLimit = { sessionId, nodes, previous, tail, allowanceBytes: restored.bytes };
	const exact = selectFrontier(atLimit);
	expect(exact.changed).toBe(false);
	expect(exact.selection).toBe(previous);
	expect(exact.bytes).toBe(restored.bytes);
	const last = {
		...nodes[0],
		id: "2".repeat(64),
		ordinal: 2,
		spanRange: { fromIndex: 6, toIndexExclusive: 8 },
		text: "x",
	};
	const appended = selectFrontier({ ...atLimit, nodes: [...nodes, last] });
	expect(appended.selection.revision).toBe(10);
	expect(appended.selection.nodeIds).toEqual([...previous.nodeIds, last.id]);
	expect(appended.gap).toBeUndefined();
	expect(appended.bytes).toBeLessThan(restored.bytes);
	const over = selectFrontier({ ...atLimit, allowanceBytes: restored.bytes - 1 });
	expect(over.changed).toBe(true);
	expect(over.selection.revision).toBe(10);
	expect(over.selection.nodeIds.length).toBeLessThan(nodes.length);
});

it("deduplicates owed receipts by owner and report before dropping the oldest overflow", () => {
	const scheduler = new TranscriptSummaryScheduler();
	const limit = TRANSCRIPT_SUMMARY_MAX_RELEASED_RECEIPTS;
	const owed = Array.from({ length: limit }, (_, index) => {
		const reportId = String(index);
		return {
			ownerSessionId: "first",
			receipt: {
				status: "unrecorded" as const,
				reportId,
				attempt: 1,
				payload: {
					receiptId: reportId,
					provider: "fixture",
					model: "review",
					attempt: 1,
					usage: createEmptyUsage(),
					costStatus: "unpriced" as const,
				},
			},
		};
	});
	const other = { ...owed[0]!, ownerSessionId: "second" };
	scheduler.returnReleasedReceipts(owed);
	scheduler.returnReleasedReceipts([other, other, owed[0]!]);
	expect(scheduler.workCounts()).toMatchObject({ receiptsLost: 1, receiptsPending: limit });
	expect(scheduler.takeReleasedReceipts()).toEqual([...owed.slice(1), other]);
});

it("refuses expired manifest and forget reads before accessing storage", async () => {
	const store = new TranscriptSummaryStore({ agentDir: tmpdir(), projectId: "expired" });
	const read = vi.spyOn(store, "readManifestFile").mockRejectedValue(new Error("unexpected manifest read"));
	expect(await store.readManifest({ deadlineAt: 0 })).toMatchObject({
		status: "unavailable",
		reason: expect.stringContaining("reading the summary manifest"),
	});
	expect(await store.readForgottenSessions({ deadlineAt: 0 })).toMatchObject({
		status: "unavailable",
		reason: expect.stringContaining("reading the forgotten-session state"),
	});
	expect(read).not.toHaveBeenCalled();
});

it("keeps the newest distinct backups when the clock retreats past a large stamp", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "pi-backups-"));
	try {
		let now = 2 ** 53;
		const store = new TranscriptSummaryStore({ agentDir, projectId: "cleanup", now: () => now-- });
		const base = join(store.root, "manifest.json");
		await store.locked(async () => {
			const paths: string[] = [];
			for (let i = 0; i <= TRANSCRIPT_SUMMARY_MAX_CORRUPT_BACKUPS; i++) {
				paths.push((await store.writeCorruptBackup(base, String(i))).path);
			}
			expect(await Promise.all(paths.slice(1).map((path) => readFile(path, "utf8")))).toEqual(
				paths.slice(1).map((_, i) => String(i + 1)),
			);
			expect((await readdir(store.root)).filter((name) => name.startsWith("manifest.json.corrupt."))).toHaveLength(
				TRANSCRIPT_SUMMARY_MAX_CORRUPT_BACKUPS,
			);
		});
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

it("requires a canonical digest string at transcript boundaries", () => {
	const id = "af".repeat(32);
	expect(isSha256Hex(id)).toBe(true);
	for (const bad of [id.toUpperCase(), id.slice(1), [id], `${id}\n`, `${id}0`, undefined])
		expect(isSha256Hex(bad)).toBe(false);
});

it("keeps the counter range wider than the scheduling clock range", () => {
	const largest = Number.MAX_SAFE_INTEGER;
	expect(isEpochMillis(8_640_000_000_000_000)).toBe(true);
	expect(isEpochMillis(largest)).toBe(false);
	expect(isNonNegativeSafeInteger(largest)).toBe(true);
	expect(isPositiveSafeInteger(largest)).toBe(true);
	for (const amount of [0, 0.5, largest + 1]) {
		expect(isNonNegativeFinite(amount)).toBe(true);
		expect(isPositiveSafeInteger(amount)).toBe(false);
	}
	for (const invalid of [Number.POSITIVE_INFINITY, Number.NaN, "1", -1]) {
		expect(isNonNegativeFinite(invalid)).toBe(false);
		expect(isPositiveSafeInteger(invalid)).toBe(false);
	}
	const reserved = { kind: "reserved", sessionId: "s", at: 0 };
	expect(parseProofRecord(reserved)).toEqual(reserved);
	expect(parseProofRecord({ ...reserved, attemptsFloor: largest })).toEqual({ ...reserved, attemptsFloor: largest });
	for (const attempts of [-1, 0.5, largest + 1, "1", Number.NaN]) {
		expect(parseProofRecord({ ...reserved, attemptsFloor: attempts })).toBeUndefined();
		expect(parseProofRecord({ ...reserved, kind: "carried", attempts })).toBeUndefined();
	}
});

it("includes every summary ancestor once across missing children and cycles, with a bounded-read check", () => {
	const nodes = new Map([
		["parent", { children: ["missing", "cycle"] as [string, string] }],
		["cycle", { children: ["parent", "sibling"] as [string, string] }],
		["unrelated", {}],
	]);
	const parents = summaryParentIds(nodes);
	const seeds = new Set(["missing"]);
	expect(summaryDependentNodeIds(parents, seeds)).toEqual(new Set(["missing", "parent", "cycle"]));
	expect(seeds).toEqual(new Set(["missing"]));
	expect(summaryDependentNodeIds(parents, []).size).toBe(0);
	const expired = new Error("read deadline reached");
	expect(() =>
		summaryParentIds(nodes, () => {
			throw expired;
		}),
	).toThrow(expired);
	expect(() =>
		summaryDependentNodeIds(parents, seeds, () => {
			throw expired;
		}),
	).toThrow(expired);
});

it("detaches manifest arrays from immutable metadata pages while retaining revocation and retention state", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "pi-manifest-pages-"));
	try {
		const store = new TranscriptSummaryStore({ agentDir, projectId: "detachment" });
		const acquired = await store.acquireWriter();
		if (acquired.status !== "acquired") throw new Error(`Writer unavailable: ${acquired.status}`);
		const leaf = "a".repeat(64),
			parent = "b".repeat(64),
			other = "c".repeat(64);
		const context = "tx:context";
		const entry = { level: 0, ordinal: 0, sessionId: "s", fromIndex: 0, toIndexExclusive: 1, contextRefs: [context] };
		const manifest: TranscriptSummaryManifest = {
			schemaVersion: TRANSCRIPT_SUMMARY_SCHEMA_VERSION,
			writerFence: acquired.writer.fence,
			revision: 1,
			sessions: { s: { lineageDigest: "lineage", coveredSpanCount: 2, nextOrdinal: 2 } },
			acceptedNodes: {
				[leaf]: entry,
				[parent]: { ...entry, level: 1, children: [leaf, other] },
				[other]: { ...entry, ordinal: 1, fromIndex: 1, toIndexExclusive: 2 },
			},
			frontiers: {
				s: {
					nodeIds: [parent],
					omittedBeforeIndex: 0,
					originIndex: 0,
					coveredThroughIndex: 2,
					revision: 1,
					allowanceBytes: 1000,
					recipeVersion: 1,
				},
			},
			tombstones: {},
			dormant: {},
		};
		await store.locked(() => store.writeManifest(manifest));
		const reader = new TranscriptSummaryStore({ agentDir, projectId: "detachment" });
		const before = await reader.readManifest();
		if (before.status !== "ok") throw new Error(`Manifest unavailable: ${before.status}`);
		before.manifest.acceptedNodes[leaf]!.contextRefs.push("not-persisted");
		before.manifest.acceptedNodes[parent]!.children![0] = other;
		before.manifest.frontiers.s!.nodeIds.push(leaf);
		await store.locked(() => store.patchManifest(manifest, { revision: 2 }));
		const after = await reader.readManifest();
		if (after.status !== "ok") throw new Error(`Manifest unavailable: ${after.status}`);
		expect(after.manifest.acceptedNodes[leaf]!.contextRefs).toEqual([context]);
		expect(after.manifest.acceptedNodes[parent]!.children).toEqual([leaf, other]);
		expect(after.manifest.frontiers.s!.nodeIds).toEqual([parent]);
		const revoked = await acquired.writer.revokeNodes((id) => id === leaf, "retention");
		if (revoked.status !== "published") throw new Error(`Revocation unavailable: ${revoked.status}`);
		expect(new Set(revoked.revoked)).toEqual(new Set([leaf, parent]));
		const retained = await store.readManifest();
		if (retained.status !== "ok") throw new Error(`Manifest unavailable: ${retained.status}`);
		expect(Object.keys(retained.manifest.acceptedNodes)).toEqual([other]);
		expect(Object.keys(retained.manifest.tombstones).sort()).toEqual([leaf, parent].sort());
		expect(retained.manifest.frontiers.s).toBeUndefined();
		expect(retained.manifest.sessions.s).toMatchObject({ coveredSpanCount: 0, nextOrdinal: 0 });
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});
