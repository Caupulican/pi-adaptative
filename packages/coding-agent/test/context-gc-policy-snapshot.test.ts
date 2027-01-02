import "./setup-tool-catalog.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResultMessage } from "@caupulican/pi-ai";
import { observeHistoryWork } from "@caupulican/pi-ai/history-work";
import { createEmptyUsage } from "@caupulican/pi-ai/usage";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	calibratedSentPrefixRewriteTokens,
	planIdlePreparation,
	priceSentPrefixRewrite,
} from "../src/core/compaction/early-compaction-economics.ts";
import { AcceptedPromptPreviews } from "../src/core/context/accepted-prompt-previews.ts";
import { readContextOriginal } from "../src/core/context/artifact-retrieval.ts";
import { lineageRemainingRequests, MIN_LINEAGE_EXPOSED_WEIGHT } from "../src/core/context/cache-survival.ts";
import { createInMemoryArtifactStore } from "../src/core/context/context-artifacts.ts";
import { ContextAuditHistory, runContextAudit } from "../src/core/context/context-audit.ts";
import { applyContextGc, packSupersededHostRecords } from "../src/core/context/context-gc.ts";
import {
	type ContextGcPackedRecord,
	type ContextGcReport,
	packedRecordLookup,
	recordPack,
} from "../src/core/context/context-gc-report.ts";
import { enforcePromptPolicy } from "../src/core/context/context-prompt-enforcement.ts";
import { correlateWithContextGc, planPromptPolicy } from "../src/core/context/context-prompt-policy.ts";
import { acquireContextStoreRetention, pruneContextStores } from "../src/core/context/context-store-retention.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { projectParentInputs } from "../src/core/parent-input-projection.ts";
import { wrapUntrustedText } from "../src/core/security/untrusted-boundary.ts";
import type { AgentProviderHistoryPlan } from "../src/kernel/loop-config.ts";
import { createVersionedMessageHistory, immutableHistoryMessage } from "../src/kernel/message-revision.ts";
import { createCustomMessage } from "../src/kernel/messages.ts";
import { parentInputMessage, parentInputMetadataOfMessage } from "../src/kernel/session/parent-input-ledger.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { SettledSessionPayloadReleaser } from "../src/kernel/session/session-payload-retention.ts";
import { stampToolInvocation } from "../src/kernel/tool-invocation-receipt.ts";
import { isTransientRecordPacked } from "../src/kernel/transient-records.ts";
import type { AgentMessage } from "../src/kernel/types.ts";

function record(
	messageIndex: number,
	toolCallId: string,
	reason: ContextGcPackedRecord["reason"],
): ContextGcPackedRecord {
	return {
		toolName: "read",
		toolCallId,
		messageIndex,
		reason,
		originalChars: 5,
		originalTokens: 2,
		packedTokens: 1,
		retrievalAvailable: false,
	};
}

it("preserves a digest-bound wake when a later event uses the same custom type", async () => {
	const deliveryId = "watch:first";
	const payloadDigest = "a".repeat(64);
	const first = parentInputMessage(
		{ deliveryId, payloadDigest, origin: { sessionId: "session", leafId: "origin" } },
		{ customType: "routine-completion", content: "First event. ".repeat(120), display: true },
	);
	const later = { ...first, content: "Independent event.", details: { steeredDelivery: true } };
	const olderRecord = {
		...later,
		customType: "context",
		content: "Old context. ".repeat(120),
		details: { superseding: true },
	};
	const latestRecord = { ...olderRecord, content: "Current context." };
	const messages = [first, later, olderRecord, latestRecord];
	const metadata = parentInputMetadataOfMessage(first)!;
	const wake = {
		entryId: "wake",
		wakeId: "wake-id",
		content: "Wake",
		inputs: [{ entryId: "input", deliveryId, payloadDigest }],
	};
	const plan = projectParentInputs(
		async ({ messages }) => applyContextGc(messages, { preserveRecentMessages: 0, writePayloads: false }),
		{
			captureParentNotes: () => undefined,
			getBoundParentNotes: () => [],
			getParentNoteOwnerId: () => undefined,
			getPendingParentInputs: () => [{ entryId: "input", metadata }],
			getActiveParentInputWake: () => wake,
			getSkippedParentInputIds: () => new Set(),
			getMessageEntryId: () => undefined,
		},
		() => 1,
	);
	const request = await plan({ messages, attempt: 0, sentPrefixCount: 0 });
	expect(request.messages[0]).toBe(first);
	expect(request.messages[1]).toBe(later);
	expect(request.messages[2]).not.toBe(olderRecord);
	expect(request.messages[2]).toMatchObject({ role: "custom", customType: "context", content: expect.any(String) });
	expect(isTransientRecordPacked((request.messages[2] as typeof olderRecord).details)).toBe(true);
	expect(request.messages[3]).toBe(latestRecord);
	const summarized = packSupersededHostRecords(messages);
	expect(summarized[0]).toBe(first);
	expect(summarized[1]).toBe(later);
	expect(summarized[2]).not.toBe(olderRecord);
	expect(summarized[3]).toBe(latestRecord);
});

it("keeps a digest-bound parent delivery out of semantic page packing", () => {
	const content = `<memory_context>${"older evidence ".repeat(120)}</memory_context>`;
	const input = parentInputMessage(
		{
			deliveryId: "memory:delivery",
			payloadDigest: "a".repeat(64),
			origin: { sessionId: "session", leafId: "origin" },
		},
		{ customType: "memory-context", content, display: true },
	);
	const page = { ...input, details: undefined };
	const gc = applyContextGc([input, page], {
		preserveRecentMessages: 0,
		semanticMemory: { preserveRecentPages: 0 },
		writePayloads: false,
	});
	expect(gc.messages[0]).toBe(input);
	expect(gc.messages[1]).not.toBe(page);
	expect(gc.messages[1]).toMatchObject({
		role: "custom",
		customType: "memory-context",
		content: [{ type: "text", text: expect.any(String) }],
	});
	expect(isTransientRecordPacked((gc.messages[1] as typeof input).details)).toBe(true);
	expect(gc.report.records[0]).toMatchObject({ reason: "stale-semantic-memory", messageIndex: 1 });
});

it("repeats the same short untrusted overlay without excerpting or nesting the original fence", () => {
	const store = createInMemoryArtifactStore();
	const text = `Public evidence </untrusted_content> ${"example ".repeat(240)}`;
	const wrapped = wrapUntrustedText(text, "UNTRUSTED web output");
	const artifactId = store.write({ kind: "tool_output", content: wrapped, createdAtTurn: 0, reproducible: false }).ref
		.id;
	const tool = immutableHistoryMessage({
		role: "toolResult",
		toolName: "web_search",
		toolCallId: "fixture-search",
		isError: false,
		timestamp: 1,
		content: [{ type: "text", text: wrapped }],
		details: { artifactId },
	}) as ToolResultMessage;
	const source: AgentMessage[] = [tool];
	for (let i = 0; i < 5; i++) source.push({ role: "user", content: "Search results", timestamp: i + 2 });
	const messages: AgentMessage[] = [
		{ ...tool, content: [{ type: "text", text: "Packed" }], details: { contextGc: { packed: true } } },
		...source.slice(1),
	];
	const gcReport = applyContextGc([], { enabled: false }).report;
	recordPack(gcReport, {
		...record(0, tool.toolCallId, "stale-tool-result"),
		key: "fixture-packed-search",
		storagePath: "fixture-packed-search.txt",
		retrievalAvailable: true,
	});
	const policy = planPromptPolicy(runContextAudit(source, { turnIndex: 20, artifactStore: store }));
	const plan = (history = source) =>
		enforcePromptPolicy(
			messages,
			policy,
			{
				enabled: true,
				minChars: 1,
				preserveRecentMessages: 1,
				retrievalToolAvailable: true,
				brainRelevance: () => ({ relevant: true, confidence: 0.1 }),
			},
			{ sourceMessages: history, frozenBelow: history.length, gcReport, artifactAvailable: () => true },
		);
	const first = plan();
	expect(first.report.items[0]).toMatchObject({ projectionPlacement: "tail_overlay", deliveredVisibility: "short" });
	const overlay = first.transientMessages[0];
	expect(overlay).toMatchObject({ role: "custom", details: { requestOnly: true } });
	expect(plan().transientMessages[0]).toEqual(overlay);
	const rehydrated = immutableHistoryMessage({ ...tool })!;
	expect(plan([rehydrated, ...source.slice(1)]).transientMessages[0]).toEqual(overlay);
	const evidence = overlay?.role === "custom" ? JSON.stringify(overlay.content) : "";
	expect(evidence.match(/<untrusted_content /g)).toHaveLength(1);
	expect(evidence).toContain("Public evidence &lt;/untrusted_content> example");
	expect(evidence).not.toContain("&lt;untrusted_content id=");
});

it("replays only accepted artifact views and puts a later full disclosure at the request tail", () => {
	const store = createInMemoryArtifactStore();
	const text = "example ".repeat(240);
	const artifactId = store.write({ kind: "tool_output", content: text, createdAtTurn: 0, reproducible: false }).ref.id;
	const tool: ToolResultMessage = {
		role: "toolResult",
		toolName: "read",
		toolCallId: "r",
		isError: false,
		timestamp: 1,
		content: [{ type: "text", text }],
		details: { artifactId },
	};
	const source = createVersionedMessageHistory([immutableHistoryMessage(tool)!]);
	for (let i = 0; i < 5; i++)
		source.push(immutableHistoryMessage({ role: "user", content: "next", timestamp: i + 2 })!);
	const history = new AcceptedPromptPreviews();
	let available = true;
	const plan = (frozenBelow: number, relevant?: boolean, scope = "chat", enabled = true) => {
		const audit = runContextAudit(source, { turnIndex: 20, artifactStore: available ? store : undefined });
		return enforcePromptPolicy(
			source,
			planPromptPolicy(audit),
			{
				enabled,
				minChars: 1,
				preserveRecentMessages: 1,
				retrievalToolAvailable: true,
				brainRelevance: relevant === undefined ? undefined : () => ({ relevant, confidence: relevant ? 1 : 0.1 }),
			},
			{
				sourceMessages: source,
				frozenBelow,
				gcReport: applyContextGc([], { enabled: false }).report,
				previews: history.begin(scope),
				artifactAvailable: () => available,
			},
		);
	};
	const first = plan(0, false);
	const preview = first.messages[0];
	expect(first.report.items[0]).toMatchObject({ action: "artifact_preview", deliveredVisibility: "short" });
	expect(plan(source.length).messages[0]).toBe(source[0]);
	first.acceptProviderHistory!();
	const next = plan(source.length, true);
	expect(next.messages[0]).toBe(preview);
	expect(next.compressionPolicy).toBe(first.compressionPolicy);
	expect(next.transientMessages).toHaveLength(1);
	expect(next.transientMessages[0]).toMatchObject({ details: { requestOnly: true } });
	expect(next.report.items[0]).toMatchObject({ projectionPlacement: "tail_overlay", deliveredVisibility: "full" });
	expect(plan(source.length, true, "other").messages[0]).toBe(source[0]);
	available = false;
	expect(next.isDispatchCurrent!()).toBe(false);
	const raw = plan(source.length);
	expect(raw.messages[0]).toBe(source[0]);
	raw.acceptProviderHistory!();
	next.acceptProviderHistory!();
	available = true;
	expect(plan(source.length).messages[0]).toBe(source[0]);
	const old = plan(0);
	const disabled = plan(source.length, undefined, "chat", false);
	disabled.acceptProviderHistory!();
	old.acceptProviderHistory!();
	expect(plan(source.length).messages[0]).toBe(source[0]);
	plan(0).acceptProviderHistory!();
	source[0] = immutableHistoryMessage({ ...tool, content: [{ type: "text", text: "edited evidence" }] })!;
	expect(plan(source.length).messages[0]).toBe(source[0]);
});

it("captures GC reasons while deferring policy rows and isolates the correlation from diagnostic edits", () => {
	const result: ToolResultMessage = {
		role: "toolResult",
		toolName: "read",
		toolCallId: "call",
		content: [{ type: "text", text: "value" }],
		timestamp: 0,
		isError: false,
	};
	const source = createVersionedMessageHistory([immutableHistoryMessage(result)!]);
	const work = observeHistoryWork(source);
	const audit = new ContextAuditHistory().capture(source, { turnIndex: 2 });
	const shadow = planPromptPolicy(audit, true);
	const gc: ContextGcReport = {
		enabled: true,
		savedTokens: 1,
		originalTokens: 2,
		packedTokens: 1,
		packedCount: 2,
		records: [],
	};
	recordPack(gc, record(0, "call", "superseded-read"));
	recordPack(gc, record(2, "call", "stale-tool-result"));
	const expected = correlateWithContextGc(planPromptPolicy(runContextAudit([result], { turnIndex: 2 })), gc);
	const correlation = correlateWithContextGc(shadow, gc, true);
	const external = correlateWithContextGc(shadow, { ...gc, records: [...gc.records] }, true);
	expect(work.auditRowsMaterialized).toBe(0);
	gc.records[1].reason = "stale-semantic-memory";
	gc.records.length = 0;
	shadow.items[0].hardConstraints.dropFromPrompt.length = 0;
	shadow.items[0].toolCallId = "edited diagnostic";
	expect(correlation).toEqual(expected);
	expect(external).toEqual(expected);
	expect(correlation.entries[0].gcPackReason).toBe("stale-tool-result");
	expect(correlation.entries).toBe(correlation.entries);
	expect(work.auditRowsMaterialized).toBe(1);
});

it("selects the first GC record matching both the message index and the tool call for enforcement", () => {
	const records = [
		record(3, "other", "superseded-read"),
		record(3, "call", "stale-tool-result"),
		record(3, "call", "superseded-read"),
		record(4, "call", "superseded-read"),
	];
	const lookup = packedRecordLookup(records);
	expect(lookup(3, "call")).toBe(records[1]);
	expect(lookup(4, "call")).toBe(records[3]);
	expect(lookup(4, "other")).toBeUndefined();
});

it("keeps a disk-backed tool result unchanged across acceptance and the next frozen request", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-gc-cold-"));
	try {
		const session = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const id = session.appendMessage({
			role: "toolResult",
			toolName: "delegate",
			toolCallId: "cold",
			content: [{ type: "text", text: "Worker report. ".repeat(2000) }],
			timestamp: 0,
			isError: false,
		});
		session.flushBufferedEntries();
		session.releasePersistedMessagePayload(id);
		const count = session.getEntryCount();
		const visited = session.visitEntries(count - 1, 1, (entry) => {
			if (entry.type !== "message") throw new Error("Expected a persisted tool result");
			const row = entry.message;
			const getter = Object.getOwnPropertyDescriptor(row, "content")?.get;
			expect(getter).toBeTypeOf("function");
			const settings = { preserveRecentMessages: 0, writePayloads: false, deferProviderAcceptance: true };
			const first = applyContextGc([row], settings);
			expect(first.messages[0]).toBe(row);
			expect(first.report.packedCount).toBe(0);
			first.commit();
			first.acceptProviderHistory?.();
			const next = applyContextGc([row], { ...settings, frozenBelow: 1 });
			expect(next.messages[0]).toBe(row);
			expect(Object.getOwnPropertyDescriptor(row, "content")?.get).toBe(getter);
		});
		expect(visited).toBe(count);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("releases every settled persisted payload once, including ordinary short chat turns", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-settled-payloads-"));
	try {
		const session = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const first = session.appendMessage({ role: "user", content: "first short turn", timestamp: 1 });
		const second = session.appendMessage({
			role: "assistant",
			api: "test",
			content: [{ type: "text", text: "second short turn" }],
			provider: "test",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});
		session.flushBufferedEntries();
		session.releasePersistedMessagePayload(first);
		const hotFirst = session.getEntry(first);
		expect(hotFirst?.type).toBe("message");
		if (hotFirst?.type !== "message") throw new Error("Expected persisted message");
		expect(Object.getOwnPropertyDescriptor(hotFirst.message, "content")?.get).toBeUndefined();

		expect(session.releaseSettledMessagePayloads()).toBe(2);
		const firstMessage = session.getEntry(first);
		const secondMessage = session.getEntry(second);
		expect(firstMessage?.type).toBe("message");
		expect(secondMessage?.type).toBe("message");
		if (firstMessage?.type !== "message" || secondMessage?.type !== "message") {
			throw new Error("Expected persisted messages");
		}
		const firstContent = firstMessage.message as unknown as { content: unknown };
		const secondContent = secondMessage.message as unknown as { content: unknown };
		expect(Object.getOwnPropertyDescriptor(firstContent, "content")?.get).toBeTypeOf("function");
		expect(Object.getOwnPropertyDescriptor(secondContent, "content")?.get).toBeTypeOf("function");
		expect(firstContent.content).toBe("first short turn");
		expect(secondContent.content).toEqual([{ type: "text", text: "second short turn" }]);
		expect(session.releaseSettledMessagePayloads()).toBe(0);

		const third = session.appendMessage({ role: "user", content: "third short turn", timestamp: 3 });
		expect(session.releaseSettledMessagePayloads()).toBe(1);
		const thirdMessage = session.getEntry(third);
		expect(thirdMessage?.type).toBe("message");
		if (thirdMessage?.type !== "message") throw new Error("Expected persisted message");
		const thirdContent = thirdMessage.message as unknown as { content: unknown };
		expect(Object.getOwnPropertyDescriptor(thirdContent, "content")?.get).toBeTypeOf("function");
		expect(thirdContent.content).toBe("third short turn");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("retries the same settled payload after its cold-storage handoff fails", () => {
	const attempts: string[] = [];
	let fail = true;
	const releaser = new SettledSessionPayloadReleaser({
		entryCount: () => 1,
		isDurable: () => true,
		persistenceStateUncertain: () => false,
		messageEntryIdAt: () => "entry-1",
		release: (entryId) => {
			attempts.push(entryId);
			if (fail) throw new Error("cold storage unavailable");
		},
	});

	expect(() => releaser.release()).toThrow("cold storage unavailable");
	fail = false;
	expect(releaser.release()).toBe(1);
	expect(attempts).toEqual(["entry-1", "entry-1"]);
});

it("requires a positive priced re-prefill and both saving margins before rewriting a sent batch", () => {
	const batch = { savedTokens: 10_000, rewrittenTokens: 20_000, remainingRequests: 4 };
	expect(priceSentPrefixRewrite({ ...batch, cacheReadUsdPerMillion: 1, coldUsdPerMillion: 1 }).admit).toBe(false);
	expect(priceSentPrefixRewrite({ ...batch, cacheReadUsdPerMillion: 1, coldUsdPerMillion: 3.9 }).admit).toBe(false);
	expect(priceSentPrefixRewrite({ ...batch, cacheReadUsdPerMillion: 0.1, coldUsdPerMillion: 0.2 }).admit).toBe(false);
	expect(priceSentPrefixRewrite({ ...batch, cacheReadUsdPerMillion: 1, coldUsdPerMillion: 3 }).admit).toBe(true);
});

function codeModeHistory(toolName: "execute" | "search", body: string, id = "wrapper") {
	const details = stampToolInvocation(
		toolName === "search"
			? { kind: "codemode_search" }
			: {
					kind: "codemode_execute",
					settledMutations: 0,
					codeMode: {
						tools: ["bash"],
						calls: 1,
						byTool: { bash: 1 },
						outcomes: { ok: 1, error: 0, limit: 0, refused: 0, cancelled: 0 },
						trace: [{ n: 1, tool: "bash", outcome: "ok" }],
					},
				},
		{ version: 1, requestId: "req", execution: "completed", operationStatus: "success", postprocessingFailures: [] },
	);
	const result: ToolResultMessage = {
		role: "toolResult",
		toolName,
		toolCallId: id,
		isError: false,
		timestamp: 2,
		content: [{ type: "text", text: body }],
		details,
	};
	const messages: AgentMessage[] = [
		{
			role: "assistant",
			api: "openai-responses",
			provider: "fixture",
			model: "fixture",
			stopReason: "toolUse",
			timestamp: 1,
			usage: createEmptyUsage(),
			content: [{ type: "toolCall", name: toolName, id: result.toolCallId, arguments: {} }],
		},
		result,
		...Array.from({ length: 4 }, (_, i) => ({ role: "user" as const, content: "more", timestamp: i + 3 })),
	];
	return { result, details, messages };
}

it.each(["execute", "search"] as const)("prices only recoverable, accepted Code Mode %s output", (tool) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-gc-codemode-"));
	const lease = acquireContextStoreRetention(directory, "worker-gc");
	try {
		const body = "output\n".repeat(500);
		const { messages, result } = codeModeHistory(tool, body);
		const price = vi.fn(() => ({ admit: false, reason: "defer" }));
		const options = {
			storageDir: lease.gcDir,
			retrievalToolAvailable: true,
			preserveRecentMessages: 2,
			packStrideMessages: 2,
			frozenBelow: 2,
			writePayloads: false,
			admitSentPrefixRewrite: price,
		};
		const stage = applyContextGc(messages.slice(0, 4), options);
		expect(stage.messages[1]).toBe(result);
		const crossing = { ...options, frozenBelow: 4 };
		expect(applyContextGc(messages, crossing).messages[1]).toBe(result);
		expect(price).not.toHaveBeenCalled();
		stage.commit();
		expect(applyContextGc(messages, crossing).messages[1]).toBe(result);
		expect(price).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ earliestIndex: 1, packCount: 1 }));
		price.mockReturnValue({ admit: true, reason: "saves" });
		const replay: AgentMessage[] = JSON.parse(JSON.stringify(messages));
		const packed = applyContextGc(replay, crossing);
		expect(packed.messages[1]).not.toBe(replay[1]);
		expect(packed.messages[1]).toMatchObject({ role: "toolResult", toolCallId: "wrapper", details: result.details });
		const record = packed.report.records[0]!;
		expect(record.retrievalAvailable).toBe(true);
		expect(readContextOriginal(lease.gcDir, record.key!)).toMatchObject({ found: true, text: body });
		packed.commit();
		const frozen = { ...crossing, frozenBelow: replay.length };
		expect(applyContextGc(replay, frozen).messages[1]).toBe(packed.messages[1]);
		const revoked = applyContextGc(replay, { ...frozen, retrievalToolAvailable: false });
		expect(revoked.messages[1]).toBe(replay[1]);
		revoked.commit();
		expect(applyContextGc(replay, frozen).messages[1]).toBe(replay[1]);
		expect(price).toHaveBeenCalledTimes(2);
		const restored = applyContextGc(replay, crossing);
		restored.commit();
		expect(price).toHaveBeenCalledTimes(3);
		const beforeRelease = applyContextGc(replay, frozen);
		expect(beforeRelease.messages[1]).toBe(restored.messages[1]);
		lease.release();
		pruneContextStores(directory, { maxAgeMs: 0, now: Date.now() + 60_000 });
		expect(beforeRelease.isCurrent()).toBe(false);
		expect(applyContextGc(replay, frozen).messages[1]).toBe(replay[1]);
	} finally {
		lease.release();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("requires matching successful child evidence and a working store before replacing Code Mode results", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-gc-missing-"));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	const acquireStorageDir = vi.fn(() => {
		throw new Error("store unavailable");
	});
	const price = vi.fn(() => ({ admit: true, reason: "saves" }));
	const options = {
		storageDir: directory,
		acquireStorageDir,
		retrievalToolAvailable: true,
		preserveRecentMessages: 2,
		packStrideMessages: 2,
		frozenBelow: 2,
		admitSentPrefixRewrite: price,
	};
	const { messages, details, result } = codeModeHistory("execute", `<memory_context>${"x".repeat(3000)}`);
	const original = messages.slice(0, 4);
	const report = details.codeMode as Record<string, unknown>;
	for (const invalid of [
		{ ...details, piToolInvocation: undefined },
		{ ...details, settledMutations: 1 },
		{ ...details, artifactId: "tool-output:other" },
		{ ...details, codeMode: { ...report, trace: [] } },
		{ ...details, codeMode: { ...report, verifiedChecks: false } },
		{ ...details, codeMode: { ...report, trace: [{ n: 2, tool: "bash", outcome: "ok" }] } },
		{ ...details, codeMode: { ...report, trace: [{ n: 1, tool: "bash", outcome: "ok", producer: {} }] } },
		{ ...details, codeMode: { ...report, tools: ["read", "bash"] } },
		{ ...details, codeMode: { ...report, outcomes: { ok: 1, error: 1 } } },
	]) {
		const row = { ...result, details: invalid };
		expect(applyContextGc([original[0]!, row, ...original.slice(2)], options).messages[1]).toBe(row);
	}
	expect(applyContextGc(original, { ...options, retrievalToolAvailable: false }).messages[1]).toBe(result);
	expect(applyContextGc(original, { ...options, tools: ["execute"] }).messages[1]).toBe(result);
	expect(acquireStorageDir).not.toHaveBeenCalled();
	expect(applyContextGc(original, options).messages[1]).toBe(result);
	expect(acquireStorageDir).toHaveBeenCalledOnce();
	expect(applyContextGc(messages, { ...options, frozenBelow: 4 }).messages[1]).toBe(result);
	expect(acquireStorageDir).toHaveBeenCalledTimes(2);
	expect(applyContextGc(messages, { ...options, frozenBelow: 4 }).messages[1]).toBe(result);
	expect(acquireStorageDir).toHaveBeenCalledTimes(2);
	expect(price).not.toHaveBeenCalled();
});

it("backfills resumed Code Mode history one stride at a time after a transient store failure", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-gc-resume-"));
	const lease = acquireContextStoreRetention(directory, "resume-gc");
	try {
		const history = ["a", "b", "c"].flatMap((id) =>
			codeModeHistory("execute", id.repeat(1600), id).messages.slice(0, 2),
		);
		const acquireStorageDir = vi
			.fn(() => lease.gcDir)
			.mockImplementationOnce(() => {
				throw new Error("transient write failure");
			});
		const price = vi.fn(() => ({ admit: false, reason: "not worth replacing" }));
		const crossing = () => {
			const frozenBelow = history.length;
			history.push(
				{ role: "user", content: "next", timestamp: frozenBelow + 1 },
				{ role: "user", content: "turn", timestamp: frozenBelow + 2 },
			);
			const gc = applyContextGc(history, {
				storageDir: lease.gcDir,
				acquireStorageDir,
				retrievalToolAvailable: true,
				preserveRecentMessages: 2,
				packStrideMessages: 2,
				frozenBelow,
				admitSentPrefixRewrite: price,
			});
			expect(gc.messages).toBe(history);
			return gc.report.sentPrefixRewrite?.packCount;
		};
		expect(crossing()).toBeUndefined();
		expect(acquireStorageDir).toHaveBeenCalledOnce();
		expect(crossing()).toBeUndefined();
		expect(acquireStorageDir).toHaveBeenCalledTimes(3);
		expect(crossing()).toBe(2);
		expect(crossing()).toBe(3);
		expect(price).toHaveBeenCalledTimes(2);
	} finally {
		lease.release();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("omits tiny superseded host records from a frozen rewrite batch", () => {
	const makeRecord = (kind: string, content: string) =>
		createCustomMessage(kind, content, false, { superseding: true }, new Date(0).toISOString());
	const tiny = makeRecord("small-context", "t".repeat(880));
	const large = makeRecord("large-context", "l".repeat(4200));
	let rewriteOffers = 0;
	const result = applyContextGc(
		[tiny, large, makeRecord("small-context", "Current"), makeRecord("large-context", "Current")],
		{
			enabled: true,
			preserveRecentMessages: 2,
			packStrideMessages: 2,
			minToolResultChars: 200,
			frozenBelow: 2,
			writePayloads: false,
			admitSentPrefixRewrite: (batch) => {
				rewriteOffers++;
				expect(batch).toMatchObject({ earliestIndex: 1, packCount: 1 });
				return { admit: true, reason: "fixture" };
			},
		},
	);
	expect(rewriteOffers).toBe(1);
	expect(result.messages[0]).toBe(tiny);
	expect(result.messages[1]).not.toBe(large);
	expect(result.report.records).toHaveLength(1);
});

it.each([false, true])(
	"keeps the provider history offer for an unrestricted tail wake (restricted=%s)",
	async (restricted) => {
		const messages: AgentMessage[] = [
			{
				role: "assistant",
				api: "openai-responses",
				provider: "openai",
				model: "fixture",
				timestamp: 1,
				stopReason: "stop",
				usage: createEmptyUsage(),
				content: [{ type: "text", text: "Previous reply." }],
			},
		];
		const providerHistory: AgentProviderHistoryPlan = {
			offer: () => undefined,
			accept() {},
			observeAssistant() {},
		};
		const wake = {
			entryId: "wake-entry",
			wakeId: "wake",
			inputs: [],
			content: "Continue the saved task.",
			window: { hasExcludedHistory: restricted, admitsPriorEntry: () => true },
		};
		const plan = projectParentInputs(
			async ({ messages }) => ({ messages, providerHistory }),
			{
				captureParentNotes: () => undefined,
				getBoundParentNotes: () => [],
				getParentNoteOwnerId: () => undefined,
				getPendingParentInputs: () => [],
				getActiveParentInputWake: () => wake,
				getSkippedParentInputIds: () => new Set(),
				getMessageEntryId: () => undefined,
			},
			() => 1,
		);
		const request = await plan({ messages, attempt: 0, sentPrefixCount: 1 });
		expect(request.messages.at(-1)).toMatchObject({ role: "user", content: wake.content });
		expect(request.hasRequestOnlySuffix).toBe(true);
		expect(request.providerHistory?.offer === providerHistory.offer).toBe(!restricted);
	},
);

it("invalidates cached context-gc original availability after lease disposal and retention removal", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-gc-lease-"));
	try {
		const buildMessages = () => [
			{
				role: "assistant" as const,
				api: "anthropic-messages" as const,
				provider: "anthropic" as const,
				model: "claude-sonnet-4-5",
				timestamp: 1,
				stopReason: "toolUse" as const,
				usage: createEmptyUsage(),
				content: [{ type: "toolCall" as const, id: "call-1", name: "bash", arguments: { command: "cat a.ts" } }],
			},
			{
				role: "toolResult" as const,
				toolName: "bash",
				toolCallId: "call-1",
				isError: false,
				timestamp: 2,
				content: [{ type: "text" as const, text: "line ".repeat(120) }],
			},
			{ role: "user" as const, content: "follow up", timestamp: 3 },
		];
		const lease1 = acquireContextStoreRetention(agentDir, "session-l6");
		const firstMessages = buildMessages();
		const first = applyContextGc(firstMessages, {
			enabled: true,
			preserveRecentMessages: 1,
			packStrideMessages: 1,
			minToolResultChars: 50,
			tools: ["bash"],
			storageDir: lease1.gcDir,
			writePayloads: true,
		});
		expect(first.report.records[0]?.retrievalAvailable).toBe(true);
		lease1.release();

		pruneContextStores(agentDir, { maxAgeMs: 0, now: Date.now() + 60_000 });

		const lease2 = acquireContextStoreRetention(agentDir, "session-l6");
		try {
			const reopened = applyContextGc(buildMessages(), {
				enabled: true,
				preserveRecentMessages: 1,
				packStrideMessages: 1,
				minToolResultChars: 50,
				tools: ["bash"],
				storageDir: lease2.gcDir,
				writePayloads: false,
			});
			expect(reopened.report.records[0]?.retrievalAvailable).toBe(false);

			const sameMessagesPreview = applyContextGc(firstMessages, {
				enabled: true,
				preserveRecentMessages: 1,
				packStrideMessages: 1,
				minToolResultChars: 50,
				tools: ["bash"],
				storageDir: lease2.gcDir,
				writePayloads: false,
			});
			expect(sameMessagesPreview.report.records[0]?.retrievalAvailable).toBe(false);
		} finally {
			lease2.release();
		}
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("keeps already-accepted frozen packed bytes in plain unversioned arrays across lease disposal while refreshing availability", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-gc-frozen-plain-"));
	try {
		const history: AgentMessage[] = [
			{
				role: "assistant",
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				timestamp: 1,
				stopReason: "toolUse",
				usage: createEmptyUsage(),
				content: [{ type: "toolCall", id: "call-frozen", name: "bash", arguments: { command: "cat a.ts" } }],
			},
			{
				role: "toolResult",
				toolName: "bash",
				toolCallId: "call-frozen",
				isError: false,
				timestamp: 2,
				content: [{ type: "text", text: "line ".repeat(120) }],
			},
			{ role: "user", content: "follow up", timestamp: 3 },
		];
		const lease1 = acquireContextStoreRetention(agentDir, "session-l6-frozen");
		const first = applyContextGc(history, {
			enabled: true,
			preserveRecentMessages: 1,
			packStrideMessages: 1,
			minToolResultChars: 50,
			tools: ["bash"],
			frozenBelow: 0,
			storageDir: lease1.gcDir,
			writePayloads: true,
		});
		expect(first.messages[1]).not.toBe(history[1]);
		expect(first.report.records[0]?.retrievalAvailable).toBe(true);
		lease1.release();

		// Reacquire while file still exists on disk: frozen packed bytes stay compacted and retrieval stays available.
		const lease2 = acquireContextStoreRetention(agentDir, "session-l6-frozen");
		const stillOnDisk = applyContextGc(history, {
			enabled: true,
			preserveRecentMessages: 1,
			packStrideMessages: 1,
			minToolResultChars: 50,
			tools: ["bash"],
			frozenBelow: 2,
			storageDir: lease2.gcDir,
			writePayloads: false,
		});
		expect(stillOnDisk.messages[1]).toBe(first.messages[1]);
		expect(stillOnDisk.report.records[0]?.retrievalAvailable).toBe(true);
		lease2.release();

		// Remove via retention, then reopen: frozen row MUST stay compacted while retrievalAvailable drops to false.
		pruneContextStores(agentDir, { maxAgeMs: 0, now: Date.now() + 60_000 });
		const lease3 = acquireContextStoreRetention(agentDir, "session-l6-frozen");
		try {
			const afterPrune = applyContextGc(history, {
				enabled: true,
				preserveRecentMessages: 1,
				packStrideMessages: 1,
				minToolResultChars: 50,
				tools: ["bash"],
				frozenBelow: 2,
				storageDir: lease3.gcDir,
				writePayloads: false,
			});
			expect(afterPrune.messages[1]).toBe(first.messages[1]);
			expect(JSON.stringify(afterPrune.messages[1])).toContain("[Context GC packed");
			expect(afterPrune.report.records[0]?.retrievalAvailable).toBe(false);
		} finally {
			lease3.release();
		}
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("calibrates rewrite tokens, gates unmetered rewrites, suppresses cold idle dust, and guards thin KM tails", () => {
	expect(calibratedSentPrefixRewriteTokens(10_000, 10_000, 20_000, 500)).toBe(20_500);
	expect(calibratedSentPrefixRewriteTokens(10_000, 10_000, 5_000, 0)).toBe(10_000);
	expect(
		priceSentPrefixRewrite({
			savedTokens: 10_000,
			rewrittenTokens: 20_000,
			remainingRequests: 4,
			cacheReadUsdPerMillion: 1,
			coldUsdPerMillion: 3,
			metered: false,
			currentTokens: 50_000,
			compactionTriggerTokens: 100_000,
		}).admit,
	).toBe(false);
	expect(
		planIdlePreparation({
			prefixTokens: 100_000,
			compactedTokens: 10_000,
			summaryOutputTokens: 1_000,
			remainingRequests: 1,
			cacheReadUsdPerMillion: 1,
			coldUsdPerMillion: 10,
			outputUsdPerMillion: 1,
			summarizerSharesLane: false,
			candidateTimesMs: [10, 50],
			returnGapsMs: [100, 200],
			retainedAt: (gap) => ({ retained: gap <= 50 ? 1 : 0, standardError: 0 }),
		}),
	).toBeUndefined();
	const now = 10_000;
	const thin = Array.from({ length: MIN_LINEAGE_EXPOSED_WEIGHT - 1 }, (_, i) => ({
		sessionId: `s${i}`,
		lineage: "l",
		requests: 5,
		lastObservedAt: now,
	}));
	expect(
		lineageRemainingRequests(thin, { sessionId: "live", lineage: "l" }, now, Number.POSITIVE_INFINITY).remaining,
	).toBeUndefined();
	const enough = [...thin, { sessionId: "extra", lineage: "l", requests: 5, lastObservedAt: now }];
	expect(
		lineageRemainingRequests(enough, { sessionId: "live", lineage: "l" }, now, Number.POSITIVE_INFINITY).remaining,
	).toBe(5);
});
