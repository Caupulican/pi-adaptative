import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResultMessage } from "@caupulican/pi-ai";
import { observeHistoryWork } from "@caupulican/pi-ai/history-work";
import { expect, it } from "vitest";
import { createInMemoryArtifactStore } from "../src/core/context/context-artifacts.ts";
import { ContextAuditHistory, runContextAudit } from "../src/core/context/context-audit.ts";
import { planPromptPolicy } from "../src/core/context/context-prompt-policy.ts";
import { createSqlitePathAliasStore, openPathAliasStoreReadOnly } from "../src/core/context/sqlite-runtime-index.ts";
import { openSqliteDatabase } from "../src/core/storage/sqlite-database.ts";
import { estimateStringTokens, estimateTokens } from "../src/kernel/compaction/compaction.ts";
import {
	charsWithinEstimatedTokens,
	estimateTokensFromChars,
	TokenBudget,
} from "../src/kernel/compaction/token-budget.ts";
import { createVersionedMessageHistory, immutableHistoryMessage } from "../src/kernel/message-revision.ts";

function tool(id: string, text: string, artifactId?: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text }],
		timestamp: 0,
		isError: false,
		details: { artifactId },
	};
}

it("uses one uncalibrated estimate across context, compaction and the first request", () => {
	const budget = new TokenBudget();
	for (const [length, tokens] of [
		[0, 0],
		[1, 1],
		[4, 1],
		[5, 2],
		[4097, 1025],
	]) {
		const text = "x".repeat(length);
		expect(estimateStringTokens(text)).toBe(tokens);
		expect(estimateTokens({ role: "user", content: text, timestamp: 0 })).toBe(tokens);
		expect(estimateTokens(tool("input", text))).toBe(tokens);
		expect(budget.estimateDelta(length)).toBe(tokens);
		expect(charsWithinEstimatedTokens(tokens)).toBe(tokens * 4);
	}
	const image = tool("image", "hello");
	image.content.push({ type: "image", mimeType: "image/png", data: "AA==" });
	expect(estimateTokens(image)).toBe(1202);
	budget.anchor(10, 30);
	expect(budget.estimateDelta(30)).toBe(10);
	expect(estimateTokensFromChars(30)).toBe(8);
	expect(estimateTokensFromChars(-4)).toBe(0);
});

it("anchors only a valid provider reading and never learns twice from a replay", () => {
	const budget = new TokenBudget();
	const first = { checkpointId: "first", timestamp: 10 };
	const next = { checkpointId: "second", timestamp: 11 };
	budget.anchor(Number.POSITIVE_INFINITY, 40, first);
	expect(budget.covers("first", 10, Number.POSITIVE_INFINITY)).toBe(false);
	budget.anchor(10, 30, first);
	expect(budget.covers("first", 10, 10)).toBe(true);
	budget.anchor(10, 50, next);
	expect(budget.ratio).toBe(4);
	const total = budget.current(100, 100);
	budget.anchor(10, 50, next);
	expect(budget.ratio).toBe(4);
	expect(budget.current(100, 100)).toBe(total);
	expect(budget.covers("second", 11, 10)).toBe(true);
	expect(budget.covers("first", 11, 10)).toBe(false);
	expect(budget.covers("second", 12, 10)).toBe(false);
	expect(budget.covers("second", 11, 20)).toBe(false);
});

it("measures exactly the newline-joined tool text across Unicode, empty and non-text blocks", () => {
	const source = tool("joined", "λ");
	source.content.push(
		{ type: "text", text: "" },
		{ type: "image", mimeType: "image/png", data: "AA==" },
		{ type: "text", text: "🙂\ud83d" },
		{ type: "text", text: "\ude00" },
	);
	const expected = "λ\n\n🙂\ud83d\n\ude00";
	const report = new ContextAuditHistory().capture([source], { turnIndex: 1 });
	source.content.length = 0;
	expect(report.items[0].item).toMatchObject({
		byteEstimate: Buffer.byteLength(expected),
		tokenEstimate: 2,
	});
});

it("keeps delayed reports equal to their full recompute across append, rewrite, truncate and reset", () => {
	const audit = new ContextAuditHistory();
	const messages = createVersionedMessageHistory([immutableHistoryMessage(tool("one", "α"))!]);
	const capture = (turnIndex: number) => {
		const options = { turnIndex };
		return { report: audit.capture(messages, options), expected: runContextAudit(messages, options).items };
	};
	const first = capture(1);
	messages.push(immutableHistoryMessage(tool("two", "second"))!);
	const second = capture(2);
	messages[0] = immutableHistoryMessage(tool("one", "replacement"))!;
	const edited = capture(3);
	messages.length = 1;
	const truncated = capture(4);
	audit.clear();
	for (const { report, expected } of [first, second, edited, truncated]) {
		expect(report.items).toEqual(expected);
	}
});

it("distinguishes storage from retrieval for raw, partial and fully saved tool output", () => {
	const artifactStore = createInMemoryArtifactStore();
	const { ref } = artifactStore.write({
		kind: "tool_output",
		content: "archived",
		createdAtTurn: 1,
		reproducible: true,
	});
	const partial = tool("partial", "two outputs", ref.id);
	partial.details = { artifactIds: [ref.id, "absent"] };
	const inputs = [tool("raw", "transcript only"), partial, tool("saved", "one output", ref.id)];
	for (const store of [undefined, artifactStore]) {
		const audit = runContextAudit(inputs, {
			turnIndex: 2,
			artifactStore: store,
			sessionEntryIdForToolCallId: (id) => id,
		});
		const policy = planPromptPolicy(audit);
		expect(policy.items).toHaveLength(inputs.length);
		for (const item of policy.items) {
			const retrievable = store !== undefined && item.toolCallId === "saved";
			expect(item.hasAvailableRetrievalPath).toBe(retrievable);
			expect(item.hardConstraints).toEqual({
				keepRaw: [],
				summarize: [],
				packToArtifact: store ? [] : ["missing_retrieval_path"],
				dropFromPrompt: retrievable ? [] : ["missing_retrieval_path"],
			});
		}
	}
});

it("captures artifact availability, store availability and creation turn before reports are read", () => {
	const audit = new ContextAuditHistory();
	const artifactStore = createInMemoryArtifactStore();
	const write = { kind: "tool_output", content: "archived", createdAtTurn: 2, reproducible: true } as const;
	const { ref } = artifactStore.write(write);
	const messages = createVersionedMessageHistory(
		["one", "two"].map((id) => immutableHistoryMessage(tool(id, "λ", ref.id))!),
	);
	const work = observeHistoryWork(messages);
	const initial = audit.capture(messages, { turnIndex: 3, artifactStore });
	const absentStore = audit.capture(messages, { turnIndex: 4 });
	const expectedInitial = runContextAudit([...messages], { turnIndex: 3, artifactStore }).items;
	artifactStore.cleanup();
	const missing = audit.capture(messages, { turnIndex: 5, artifactStore });
	const expectedMissing = runContextAudit([...messages], { turnIndex: 5, artifactStore }).items;
	artifactStore.write(write);
	const restored = audit.capture(messages, { turnIndex: 6, artifactStore });
	expect(work.auditSourceRowsVisited).toBe(2);
	expect(work.auditArtifactRefsChecked).toBe(3);
	expect(work.auditRowsMaterialized).toBe(0);
	expect(initial.items).toEqual(expectedInitial);
	expect(initial.items[0].item.createdAtTurn).toBe(2);
	expect(missing.items).toEqual(expectedMissing);
	expect(missing.items[0].item.createdAtTurn).toBe(5);
	expect(absentStore.items[0].packToArtifactHardConstraints).not.toEqual(
		missing.items[0].packToArtifactHardConstraints,
	);
	expect(restored.items).toEqual(expectedInitial);
	expect(work.auditRowsMaterialized).toBe(8);
});

it("isolates policy from edits to public audit rows and snapshots unversioned mutable source rows", () => {
	const source = [tool("first", "captured")];
	const audit = new ContextAuditHistory();
	const captured = audit.capture(source, { turnIndex: 1 });
	const expected = planPromptPolicy(runContextAudit(source, { turnIndex: 1 }));
	const shadow = planPromptPolicy(captured, true);
	source[0].toolCallId = "changed";
	captured.items[0].toolCallId = "edited diagnostic";
	captured.items[0].retention.allowedActions.length = 0;
	expect(shadow).toEqual(expected);
	expect(audit.capture(source, { turnIndex: 2 }).items[0].toolCallId).toBe("changed");
});

it("audits a changing extension suffix without indexing it as durable history", () => {
	const audit = new ContextAuditHistory();
	const messages = createVersionedMessageHistory([immutableHistoryMessage(tool("persisted", "first"))!]);
	const first = audit.capture(messages, { turnIndex: 1 }, undefined, [tool("temporary", "brief")]);
	messages.push(immutableHistoryMessage(tool("another", "next"))!);
	const work = observeHistoryWork(messages);
	const replacement = tool("changed", "new brief");
	const next = audit.capture(messages, { turnIndex: 2 }, undefined, [replacement]);
	expect(work.auditSourceRowsVisited).toBe(2);
	expect(work.auditRowsMaterialized).toBe(0);
	expect(first.items.map(({ toolCallId, messageIndex }) => [toolCallId, messageIndex])).toEqual([
		["persisted", 0],
		["temporary", 1],
	]);
	expect(next.items).toEqual(runContextAudit([...messages, replacement], { turnIndex: 2 }).items);
});

it("captures one metadata batch for retained and transient tool results and isolates delayed reports", () => {
	const store = createInMemoryArtifactStore();
	const write = { kind: "tool_output", createdAtTurn: 1, reproducible: true } as const;
	const first = store.write({ ...write, content: "first" }).ref;
	const second = store.write({ ...write, content: "second" }).ref;
	const returned = new Map([
		[first.id, first],
		[second.id, second],
	]);
	const batches: string[][] = [];
	let replay: (() => void) | undefined;
	const artifactStore = {
		...store,
		visitRefs(ids: ReadonlySet<string>, visit: (id: string, ref: typeof first | undefined) => void) {
			batches.push([...ids]);
			replay = () => visit(first.id, first);
			for (const id of ids) {
				const ref = returned.get(id);
				if (ref) visit(id, ref);
			}
		},
		readRef(): never {
			throw new Error("Audit requested individual metadata despite batch support");
		},
	};
	const messages = createVersionedMessageHistory([immutableHistoryMessage(tool("persisted", "first", first.id))!]);
	const work = observeHistoryWork(messages);
	const audit = new ContextAuditHistory();
	const report = audit.capture(messages, { turnIndex: 3, artifactStore }, undefined, [
		tool("again", "first", first.id),
		tool("additional", "second", second.id),
	]);
	first.createdAtTurn = 9;
	replay?.();
	returned.clear();
	const missing = audit.capture(messages, { turnIndex: 4, artifactStore });
	replay?.();
	expect(batches).toEqual([[first.id, second.id], [first.id]]);
	expect(work.auditArtifactRefsChecked).toBe(3);
	expect(work.auditRowsMaterialized).toBe(0);
	expect(report.items.map(({ item }) => item.createdAtTurn)).toEqual([1, 1, 1]);
	expect(missing.items[0].item.primaryRef).toBeUndefined();
});

it("keeps older index rows when aliases are reopened and never creates a missing export database", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-alias-"));
	try {
		const options = { databasePath: join(dir, "runtime.sqlite") };
		expect(openPathAliasStoreReadOnly(options)).toBeUndefined();
		expect(existsSync(options.databasePath)).toBe(false);
		const legacy = openSqliteDatabase(options);
		try {
			legacy.exec(
				"CREATE TABLE policy_score_cache(cache_key TEXT PRIMARY KEY); INSERT INTO policy_score_cache VALUES ('prior'); PRAGMA user_version = 2",
			);
		} finally {
			legacy[Symbol.dispose]();
		}
		const row = { fullPath: "/workspace/a", aliasId: "a", createdAtTurn: 42 };
		const writer = createSqlitePathAliasStore(options);
		try {
			writer.upsertMany([row, row]);
			writer.setMeta("fixture", "preserved");
		} finally {
			writer.close();
		}
		const reader = openPathAliasStoreReadOnly(options);
		try {
			expect(reader?.list()).toEqual([row]);
			expect(reader?.getMeta("fixture")).toBe("preserved");
		} finally {
			reader?.close();
		}
		const db = openSqliteDatabase({ ...options, readOnly: true });
		try {
			expect(db.prepare("SELECT cache_key FROM policy_score_cache").get()?.cache_key).toBe("prior");
		} finally {
			db[Symbol.dispose]();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
