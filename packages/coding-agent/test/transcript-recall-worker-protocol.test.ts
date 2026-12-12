import { expect, it } from "vitest";
import {
	isTranscriptRecallWorkerRequest,
	isTranscriptRecallWorkerResponse,
} from "../src/core/memory/providers/transcript-recall-worker-protocol.ts";

it("requires read control and request identity on every recall read", () => {
	const control = { deadlineAt: 1, cancelled: new Int32Array(new SharedArrayBuffer(4)) };
	const source = { sessionId: "s", entryId: "e", part: 0, digest: "d" };
	for (const read of [
		{ type: "source", ...source, cursor: 0, maxBytes: 4 },
		{ type: "sessions" },
		{ type: "query", query: "", maxResults: 1, includeAlternateBranches: false, includeCurrentSession: false },
		{ type: "lineage", sessionId: "s", fromIndex: 0, maxSpans: 1 },
		{ type: "verify", checks: [{ sessionId: "s", fromIndex: 0, count: 1, digest: "0".repeat(32) }] },
	]) {
		const message = { ...read, generation: 1, requestId: 0, control };
		expect(isTranscriptRecallWorkerRequest(message)).toBe(true);
		expect(isTranscriptRecallWorkerRequest({ ...message, control: undefined })).toBe(false);
		expect(isTranscriptRecallWorkerRequest({ ...message, requestId: -1 })).toBe(false);
	}
	expect(isTranscriptRecallWorkerRequest({ type: "shutdown", generation: 1 })).toBe(true);
});

it("keeps failures typed and success evidence specific to the response", () => {
	const result = { status: "unavailable", reason: "pending" };
	for (const type of ["sessions", "lineage", "verify", "source"]) {
		const response = { type, generation: 1, requestId: 0, result };
		expect(isTranscriptRecallWorkerResponse(response)).toBe(true);
		expect(isTranscriptRecallWorkerResponse({ ...response, requestId: undefined })).toBe(false);
		expect(isTranscriptRecallWorkerResponse({ ...response, result: { status: "ok" } })).toBe(false);
	}
	const observation = { generation: 1, ingestSeq: 0, sessions: [] };
	const verified = { status: "ok", verdicts: ["live"], observation };
	const message = { type: "verify", generation: 1, requestId: 1, result: verified };
	expect(isTranscriptRecallWorkerResponse(message)).toBe(true);
	expect(isTranscriptRecallWorkerResponse({ ...message, type: "lineage" })).toBe(false);
	expect(isTranscriptRecallWorkerResponse({ ...message, result: { ...verified, observation: undefined } })).toBe(
		false,
	);
});
