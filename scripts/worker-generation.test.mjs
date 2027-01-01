// Offline fixtures for the bounded worker transcript projection. No provider access.
import assert from "node:assert/strict";
import { test } from "node:test";
import { measureWorkerGeneration } from "./coding-eval/worker-generation.mjs";

const attempt = (attemptId, agentId = attemptId, start = 1, end = 100) => ({
	attemptId,
	agentId,
	dispatch: {},
	status: "completed",
	firstStartedAt: new Date(start).toISOString(),
	updatedAt: new Date(end).toISOString(),
});
const response = (firstTokenAt, streamEndAt, stopReason = "stop") => ({
	role: "assistant", firstTokenAt, streamEndAt, stopReason, content: "private",
});
const page = (agentId, cursor, messages, more = false) => {
	const resumeCursor = cursor + messages.length + 1;
	return {
		agentId, cursor, cursorTag: String(cursor), messages, omittedMessages: 0, resumeCursor,
		resumeTag: String(resumeCursor), nextCursor: more ? resumeCursor : undefined,
	};
};
function measure(attempts, calls, readWorkerAgentTranscript) {
	return measureWorkerGeneration({ readWorkerAgentTranscript }, { attempts }, [
		{ role: "root", calls: 5 },
		...(calls ? [{ role: "subagent", calls }] : []),
	]);
}
function incomplete(result) {
	assert.equal(result.workerGenerationComplete, false);
	assert.equal(result.workerGenerationCalls, null);
	assert.equal(result.peakGeneratingWorkers, null);
	assert.equal(result.workerGenerationOverlapMs, null);
}

test("generation overlap counts the union of simultaneous streams from distinct workers across pages", () => {
	const attempts = { a: attempt("a", "x", 1, 20), b: attempt("b", "x", 21), y: attempt("y"), z: attempt("z") };
	const reads = [];
	const result = measure(attempts, 4, (id, { cursor }) => {
		reads.push([id, cursor]);
		if (id === "x" && !cursor) return page(id, cursor, [{ role: "user" }, response(4, 12, "toolUse")], true);
		if (id === "x") return page(id, cursor, [{ role: "toolResult" }, response(22, 30)]);
		return page(id, cursor, [id === "y" ? response(8, 25) : response(10, 16)]);
	});
	assert.deepEqual(reads, [["x", 0], ["x", 3], ["y", 0], ["z", 0]]);
	assert.deepEqual(result, {
		workerGenerationComplete: true, workerGenerationCalls: 4, peakGeneratingWorkers: 3,
		workerGenerationOverlapMs: 11, // [8, 16) and [22, 25)
	});
});

test("a fresh direct trial, touching calls and instantaneous responses earn zero overlap", () => {
	assert.deepEqual(measure({}, 0), {
		workerGenerationComplete: true, workerGenerationCalls: 0, peakGeneratingWorkers: 0, workerGenerationOverlapMs: 0,
	});
	const result = measure({ a: attempt("a"), b: attempt("b") }, 3, (id) =>
		page(id, 0, id === "a" ? [response(2, 8), response(10, 10)] : [response(8, 18)]));
	assert.equal(result.workerGenerationComplete, true);
	assert.equal(result.workerGenerationCalls, 3);
	assert.equal(result.peakGeneratingWorkers, 1);
	assert.equal(result.workerGenerationOverlapMs, 0);
});

test("a complete provider transcript remains measurable when host review blocks an edit", () => {
	const attempts = { a: { ...attempt("a"), status: "partial" }, b: { ...attempt("b"), status: "blocked" } };
	const result = measure(attempts, 2, (id) => page(id, 0, [response(7, 12, "toolUse")]));
	assert.equal(result.workerGenerationComplete, true);
	assert.equal(result.workerGenerationOverlapMs, 5);
	incomplete(measure(attempts, 3, (id) => page(id, 0, [response(7, 12)])));
});

test("uncertain clocks, stale responses, failed attempts and accounting gaps withhold generation evidence", () => {
	const attempts = { a: attempt("a", "a", 5, 20) };
	for (const messages of [
		[response(4, 9)], [response(8, 21)], [response(9, 8)], [response(undefined, 9)], [response(8, null)],
		[response(8, 9, "error")], [response(8, 9, "aborted")], [response(7, 10), response(9, 12)],
		[response(8, 12), response(6, 7)],
	]) incomplete(measure(attempts, messages.length, () => page("a", 0, messages)));
	const validPage = () => page("a", 0, [response(8, 9)]);
	for (const override of [{ status: "failed" }, { status: "running" }, { firstStartedAt: undefined },
		{ dispatch: { executionKind: "managed-process" } }])
		incomplete(measure({ a: { ...attempts.a, ...override } }, 1, validPage));
	for (const calls of [0, 2, 1.5]) incomplete(measure(attempts, calls, validPage));
	incomplete(measure({}, 1, validPage));
	incomplete(measureWorkerGeneration({}, undefined, []));
	incomplete(measureWorkerGeneration({}, { attempts: {}, retentionArchiveIds: ["pruned"] }, []));
});

test("omissions, replaced pages, malformed cursors and unbounded metadata cannot establish overlap", () => {
	const attempts = { a: attempt("a") };
	for (const override of [
		{ omittedMessages: 1 }, { agentId: "b" }, { cursor: 0 }, { cursorTag: "replaced" },
		{ nextCursor: 2, resumeCursor: 2 }, { resumeTag: undefined },
	]) incomplete(measure(attempts, 1, (id, { cursor }) =>
		cursor ? { ...page(id, cursor, [response(8, 9)]), ...override } : page(id, cursor, [], true)));
	incomplete(measure(attempts, 1, () => { throw new Error("private transcript"); }));
	let reads = 0;
	incomplete(measure(attempts, 1, (id, { cursor }) => {
		reads++;
		if (reads > 100) throw new Error("inspection exceeded its bound");
		return page(id, cursor, [], true);
	}));
	assert.equal(reads, 64);
});

test("partial scan failures, pending usage receipts and non-positive attempt timestamps withhold generation evidence", () => {
	const attempts = { a: attempt("a", "a", 1, 20), b: attempt("b", "b", 1, 20) };
	incomplete(measure(attempts, 2, (id) => {
		if (id === "a") return page("a", 0, [response(4, 10)]);
		throw new Error("missing second transcript");
	}));
	incomplete(measure(
		{ a: { ...attempt("a", "a", 1, 20), usageReceipts: { r1: { receiptId: "r1" } } } },
		1,
		() => page("a", 0, [response(4, 10)]),
	));
	incomplete(measure(
		{ a: attempt("a", "a", 0, 20) },
		1,
		() => page("a", 0, [response(4, 10)]),
	));
});
