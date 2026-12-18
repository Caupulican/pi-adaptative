import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createEmptyUsage, getModel, type ToolResultMessage } from "@caupulican/pi-ai";
import { expect, it } from "vitest";
import { WorkerConversation, WorkerConversationStore } from "../src/core/delegation/worker-conversation-store.ts";
import { projectWorkerTranscriptForInspection } from "../src/core/delegation/worker-transcript-projection.ts";
import { ownerOrchestrationHome, ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

it("continues at exact raw boundaries after EOF and detects a replaced transcript under the same worker id", () => {
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	const sessionId = session.getSessionId();
	const conversation = new WorkerConversation(session, {
		provider: "pi",
		sessionId,
		cwd: process.cwd(),
		resourceProfileNames: [],
		contextPointers: [],
	});
	const read = (cursor: number, maxBytes = 4096) =>
		conversation.getRawTranscriptPage({ projection: "inspection", cursor, maxMessages: 1, maxBytes });
	const append = (content: string) => session.appendMessage({ role: "user", content, timestamp: 1 });
	append("first");
	session.appendCustomEntry("metadata");
	append("second");
	const first = read(0);
	expect(first.nextCursor).toBe(2);
	expect(first.resumeCursor).toBe(first.nextCursor);
	expect(first.resumeTag).toBeDefined();
	const end = read(first.resumeCursor);
	expect(end.cursorTag).toBe(first.resumeTag);
	expect(end.nextCursor).toBeUndefined();
	expect(end.resumeCursor).toBe(3);
	expect(end.resumeTag).toBeDefined();
	const byBytes = conversation.getRawTranscriptPage({
		projection: "inspection",
		maxBytes: Math.max(first.serializedBytes, end.serializedBytes),
	});
	expect(byBytes).toEqual(first);
	expect(read(end.resumeCursor)).toMatchObject({ messages: [], cursorTag: end.resumeTag, resumeCursor: 3 });
	session.appendCustomEntry("trailing-metadata");
	append("new");
	const suffix = read(end.resumeCursor);
	expect(suffix.cursorTag).toBe(end.resumeTag);
	expect(suffix.messages).toMatchObject([{ content: "new" }]);
	expect(suffix.resumeCursor).toBe(5);
	expect(read(0)).toEqual(first);
	const omitted = read(end.resumeCursor, 2);
	expect(omitted).toMatchObject({ omittedMessages: 1, messages: [], resumeCursor: 5 });
	expect(omitted.resumeTag).toBeUndefined();
	for (const cursor of [-1, 0.5, Number.NaN, 6]) expect(() => read(cursor)).toThrow(/cursor/);

	session.newSession({ id: sessionId });
	append("replacement");
	append("different");
	append("evidence");
	expect(read(end.resumeCursor).cursorTag).not.toBe(end.resumeTag);
	expect(read(0).messages).toMatchObject([{ content: "replacement" }]);
});

/** Each fixture exceeds the aggregate byte limit, but every projected message fits individually. */
function readInspectionPages(conversation: WorkerConversation, maxMessages: number) {
	const maxBytes = 48 * 1024;
	const read = (cursor: number) =>
		conversation.getRawTranscriptPage({ projection: "inspection", cursor, maxMessages, maxBytes });
	const first = read(0);
	expect(first.nextCursor).toBeDefined();
	expect(first.nextCursor).toBe(first.resumeCursor);
	expect(first.resumeTag).toBeDefined();
	const last = read(first.resumeCursor);
	expect(last.cursorTag).toBe(first.resumeTag);
	expect(last.nextCursor).toBeUndefined();
	expect(last.resumeCursor).toBe(conversation.transcriptEntryCount);
	for (const page of [first, last]) {
		expect(page.omittedMessages).toBe(0);
		expect(page.messages.length).toBeGreaterThan(0);
		expect(page.messages.length).toBeLessThanOrEqual(maxMessages);
		expect(page.serializedBytes).toBe(Buffer.byteLength(JSON.stringify(page.messages)));
		expect(page.serializedBytes).toBeLessThanOrEqual(maxBytes);
	}
	// One comma and the next entry must exceed the first page's budget.
	expect(first.serializedBytes + 1 + Buffer.byteLength(JSON.stringify(last.messages[0]))).toBeGreaterThan(maxBytes);
	const messages = [...first.messages, ...last.messages];
	expect(messages).toEqual(conversation.getRawTranscript().map(projectWorkerTranscriptForInspection));
	return messages;
}

it("compacts inspection transcript projections without altering raw transcript replay", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-worker-inspection-compact-"));
	try {
		const agentDir = join(dir, "agent");
		const parent = SessionManager.create(dir, ownerSessionStorageRoots(agentDir));
		const store = new WorkerConversationStore();
		const conversation = store.ensure({
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: parent.getSessionId(),
			logicalAgentId: "compact-inspection-worker",
			cwd: dir,
			resourceProfileNames: [],
			contextPointers: [],
		});
		const model = getModel("openai", "gpt-4o");
		if (!model) throw new Error("Expected the worker fixture model.");
		const bigThinking = "T".repeat(4_000);
		const bigArg = "A".repeat(4_000);
		const bigOutput = "R".repeat(8_000);
		for (let turn = 0; turn < 32; turn += 1) {
			const assistant: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: turn * 2 + 1,
				usage: createEmptyUsage(),
				stopReason: "toolUse",
				content: [
					{ type: "thinking", thinking: bigThinking, thinkingSignature: "sig" },
					{
						type: "toolCall",
						id: `call-${turn}`,
						name: "write",
						arguments: { path: `file-${turn}.ts`, content: bigArg },
						thoughtSignature: "tsig",
					},
				],
			};
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: `call-${turn}`,
				toolName: "write",
				content: [{ type: "text", text: bigOutput }],
				details: { diff: "D".repeat(4_000) },
				usage: createEmptyUsage(),
				isError: false,
				timestamp: turn * 2 + 2,
			};
			conversation.appendMessage(assistant);
			conversation.appendMessage(result);
		}
		const inspected = readInspectionPages(conversation, 64);
		expect(inspected).toHaveLength(64);
		const inspectedAssistant = inspected[0]!;
		expect("usage" in inspectedAssistant).toBe(false);
		expect(JSON.stringify(inspectedAssistant)).toContain("[truncated ");
		const raw = conversation.getRawTranscript();
		expect(raw).toHaveLength(64);
		expect((raw[0] as AssistantMessage).usage).toBeDefined();
		expect((raw[1] as ToolResultMessage).content[0]).toEqual({ type: "text", text: bigOutput });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("projects oversized >128 KiB messages, multi-toolCall messages, __proto__, non-plain objects, and marker budgets cleanly", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-worker-inspection-budget-"));
	try {
		const agentDir = join(dir, "agent");
		const parent = SessionManager.create(dir, ownerSessionStorageRoots(agentDir));
		const store = new WorkerConversationStore();
		const conversation = store.ensure({
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: parent.getSessionId(),
			logicalAgentId: "budget-inspection-worker",
			cwd: dir,
			resourceProfileNames: [],
			contextPointers: [],
		});
		const model = getModel("openai", "gpt-4o");
		if (!model) throw new Error("Expected the worker fixture model.");

		const buildLargeArgs = (prefix: string) => {
			const args: Record<string, unknown> = {};
			for (let index = 0; index < 45; index += 1) {
				args[`${prefix}_${index}`] = "X".repeat(380);
			}
			return args;
		};
		const multiToolAssistant: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: 1,
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			content: [
				{ type: "toolCall", id: "call-1", name: "bash", arguments: buildLargeArgs("a") },
				{ type: "toolCall", id: "call-2", name: "bash", arguments: buildLargeArgs("b") },
				{ type: "toolCall", id: "call-3", name: "bash", arguments: buildLargeArgs("c") },
			],
		};
		const hugeToolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: Array.from({ length: 2_500 }, (_, idx) => ({
				type: "text" as const,
				text: `line-${idx}-${"Z".repeat(80)}`,
			})),
			isError: false,
			timestamp: 2,
		};
		conversation.appendMessage(multiToolAssistant);
		const cursor = conversation.transcriptEntryCount;
		conversation.appendMessage({
			role: "custom",
			customType: "worker-note",
			display: false,
			content: "durable",
			timestamp: 1,
		});
		conversation.appendMessage(hugeToolResult);
		expect(conversation.getRawTranscript(cursor).map((message) => message.role)).toEqual(["toolResult"]);
		expect(conversation.getRawTranscript(conversation.transcriptEntryCount)).toEqual([]);
		expect(() => conversation.getRawTranscript(conversation.transcriptEntryCount + 1)).toThrow(/cursor/);

		const inspected = readInspectionPages(conversation, 16);
		expect(inspected).toHaveLength(2);
		for (const msg of inspected) {
			expect(Buffer.byteLength(JSON.stringify(msg), "utf8")).toBeLessThanOrEqual(48 * 1024 - 2);
		}

		const protoArgs = JSON.parse('{"__proto__":{"polluted":true},"when":null,"nested":{}}') as Record<
			string,
			unknown
		>;
		protoArgs.when = new Date("2026-12-08T00:00:00.000Z");
		protoArgs.map = new Map([["a", 1]]);
		const projectedSpecial = projectWorkerTranscriptForInspection({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: 3,
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "call-proto", name: "write", arguments: protoArgs }],
		}) as AssistantMessage;
		const toolCall = projectedSpecial.content[0];
		expect(toolCall?.type).toBe("toolCall");
		if (toolCall?.type === "toolCall") {
			expect(Object.getPrototypeOf(toolCall.arguments)).toBe(Object.prototype);
			expect(Object.hasOwn(toolCall.arguments, "__proto__")).toBe(true);
			expect(toolCall.arguments.when).toBe("2026-12-08T00:00:00.000Z");
		}

		const projectedUser = projectWorkerTranscriptForInspection({
			role: "user",
			content: "U".repeat(10_000),
			timestamp: 4,
		});
		expect(typeof projectedUser.content === "string").toBe(true);
		if (typeof projectedUser.content === "string") {
			expect(Buffer.byteLength(projectedUser.content, "utf8")).toBeLessThanOrEqual(4096);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
