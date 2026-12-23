import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@caupulican/pi-ai";
import { createEmptyUsage } from "@caupulican/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { UnrunWakeLedger } from "../src/core/bots/bot-owed-ledgers.ts";
import { HARNESS_NOTICE_CUSTOM_TYPE } from "../src/core/harness-notice.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { projectParentInputs } from "../src/core/parent-input-projection.ts";
import { convertToLlm } from "../src/kernel/messages.ts";
import { type OwnerInputId, stampOwnerInput } from "../src/kernel/owner-input-stamp.ts";
import { resolveParentInputConsumption } from "../src/kernel/session/parent-input-consumption.ts";
import {
	PARENT_INPUT_CONSUMED_CUSTOM_TYPE,
	PARENT_NOTE_REQUEST_CUSTOM_TYPE,
	type ParentInputMode,
	parentInputConsumptionOf,
	parentInputMessage,
} from "../src/kernel/session/parent-input-ledger.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createFixture() {
	const root = mkdtempSync(join(tmpdir(), "pi-parent-note-loop-"));
	tempDirs.push(root);
	const manager = SessionManager.create(root, ownerSessionStorageRoots(root), root);
	const appendSnapshot = (requestId: string, messageEntryIds: string[] = []) => {
		manager.appendRequestSnapshot({
			requestId,
			reason: "initial",
			api: "anthropic-messages",
			provider: "anthropic",
			modelId: "claude-sonnet-4-5",
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds,
		});
	};
	const assistantMsg = (stopReason: AssistantMessage["stopReason"], timestamp: number): AssistantMessage => ({
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		content:
			stopReason === "toolUse"
				? [{ type: "toolCall", id: `tc-${timestamp}`, name: "self_compact", arguments: {} }]
				: [{ type: "text", text: "Done." }],
		usage: createEmptyUsage(),
		stopReason,
		timestamp,
	});
	return { manager, appendSnapshot, assistantMsg };
}

function appendInput(
	session: SessionManager,
	deliveryId: string,
	mode: ParentInputMode,
	customType = "background-note",
	content = deliveryId,
) {
	const leafId = session.appendCustomEntry("anchor", { ok: true });
	session.flushBufferedEntries();
	session.appendParentInput(
		parentInputMessage(
			{
				deliveryId,
				payloadDigest: createHash("sha256").update(deliveryId).digest("hex"),
				origin: { sessionId: session.getSessionId(), leafId },
				mode,
			},
			{ customType, content, display: true, details: {} },
		),
	);
}

it("discards the empty branch's cached input owner when starting another session", () => {
	const { manager } = createFixture();
	expect(manager.getPendingParentInputs()).toEqual([]);
	manager.newSession();
	appendInput(manager, "first", "turn");
	expect(manager.getPendingParentInputs("turn").map((input) => input.metadata.deliveryId)).toEqual(["first"]);
});

it("counts only local turn inputs as owed when a bot reopens a fork", () => {
	const { manager } = createFixture();
	const root = manager.getCwd();
	appendInput(manager, "inherited", "turn");
	const fork = SessionManager.forkFrom(manager.getSessionFile()!, root, manager.getStorageRoots(), root);
	const ledger = new UnrunWakeLedger();
	const read = () => ledger.read("bot", fork.getSessionFile()!, root);
	expect(read()).toBe("");
	appendInput(fork, "held", "next-owner-turn");
	appendInput(fork, "local", "turn");
	expect(read()).toBe("local");
});

describe("next-owner-turn parent_note_request dedupe and toolUse consumption", () => {
	it("consumes a notice on the first toolUse and appends to the same provider prefix without a second binding", async () => {
		const { manager, appendSnapshot, assistantMsg } = createFixture();
		appendInput(manager, "notice-1", "next-owner-turn", HARNESS_NOTICE_CUSTOM_TYPE, "Harness notice: hold active.");
		const ownerMsg = { role: "user" as const, content: "Run check", timestamp: 1 };
		const ownerInputId = "prompt:notice-1" as OwnerInputId;
		stampOwnerInput(ownerMsg, ownerInputId);
		const ownerEntryId = manager.appendMessage(ownerMsg);
		manager.authorizeParentNoteOwner(ownerInputId, 1);

		let epoch = 1;
		const planFn = projectParentInputs(
			async (req) => ({ messages: req.messages }),
			manager,
			() => epoch,
		);
		const opening = manager.buildSessionContext().messages;
		const plan1 = await planFn({ messages: opening, attempt: 0, sentPrefixCount: 0 });
		appendSnapshot("req-1", [ownerEntryId]);
		expect(manager.recordParentNoteRequest("req-1", plan1.messages, convertToLlm(plan1.messages))).toEqual([
			"notice-1",
		]);

		const answer1Id = manager.appendMessage(assistantMsg("toolUse", 2));
		manager.appendProviderRequestTerminal("req-1", "completed", answer1Id);
		manager.appendForegroundToolStart("req-1", answer1Id, "tc-2", "self_compact");
		const resultId = manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-2",
			toolName: "self_compact",
			content: [{ type: "text", text: "No changes." }],
			isError: false,
			timestamp: 3,
		});
		manager.appendForegroundToolTerminal("req-1", answer1Id, "tc-2", "self_compact", "success", {
			resultMessageEntryId: resultId,
		});

		// Harness notice was consumed on the completed toolUse turn: no pending note remains for req-2.
		expect(manager.getPendingParentInputs("next-owner-turn")).toHaveLength(0);
		const messages = manager.buildSessionContext().messages;
		const followup = { messages, attempt: 0, sentPrefixCount: opening.length };
		const plan2 = await planFn(followup);
		expect(convertToLlm(plan2.messages)).toEqual([
			...convertToLlm(plan1.messages),
			...convertToLlm(messages.slice(-2)),
		]);
		expect(plan2.isCurrent?.()).toBe(true);
		appendSnapshot("req-2", [ownerEntryId, answer1Id, resultId]);
		expect(manager.recordParentNoteRequest("req-2", plan2.messages, convertToLlm(plan2.messages))).toEqual([]);

		const noteRequests = manager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === PARENT_NOTE_REQUEST_CUSTOM_TYPE);
		expect(noteRequests).toHaveLength(1);

		const consumedEntries = manager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === PARENT_INPUT_CONSUMED_CUSTOM_TYPE);
		expect(consumedEntries).toHaveLength(1);
		expect(parentInputConsumptionOf(consumedEntries[0]!)?.requestId).toBe("req-1");
		await expect(
			resolveParentInputConsumption(consumedEntries[0]!, manager.getParentInputConsumptionSource()),
		).resolves.toHaveLength(1);

		// A replaced owner cannot inherit the projection, even in the same slot of this submission.
		const replaced = messages.map((message) =>
			message.role === "user" ? { ...message, content: "A different prompt" } : message,
		);
		expect((await planFn({ ...followup, messages: replaced })).messages).toEqual(replaced);
		epoch++;
		expect(plan2.isCurrent?.()).toBe(false);
		expect(plan2.isDispatchCurrent?.()).toBe(false);
		expect((await planFn(followup)).messages).toEqual(messages);
	});

	it("keeps proactive-note pending across toolUse, dedupes parent_note_request across steps, and settles on stop", async () => {
		const { manager, appendSnapshot, assistantMsg } = createFixture();
		appendInput(manager, "proactive-1", "next-owner-turn", "proactive-note", "Actionable proactive reminder.");
		const ownerMsg = { role: "user" as const, content: "Inspect work", timestamp: 1 };
		const ownerInputId = "prompt:proactive-1" as OwnerInputId;
		stampOwnerInput(ownerMsg, ownerInputId);
		const ownerEntryId = manager.appendMessage(ownerMsg);
		manager.authorizeParentNoteOwner(ownerInputId, 1);

		const planFn = projectParentInputs(
			async (req) => ({ messages: req.messages }),
			manager,
			() => 1,
		);
		const plan1 = await planFn({ messages: manager.buildSessionContext().messages, attempt: 0, sentPrefixCount: 0 });
		appendSnapshot("req-p1", [ownerEntryId]);
		expect(manager.recordParentNoteRequest("req-p1", plan1.messages, convertToLlm(plan1.messages))).toEqual([
			"proactive-1",
		]);

		const answer1Id = manager.appendMessage(assistantMsg("toolUse", 2));
		manager.appendProviderRequestTerminal("req-p1", "completed", answer1Id);
		expect(manager.getPendingParentInputs("next-owner-turn")).toHaveLength(1);
		const toolResult1Id = manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-2",
			toolName: "self_compact",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 2.5,
		});

		const plan2 = await planFn({ messages: manager.buildSessionContext().messages, attempt: 0, sentPrefixCount: 0 });
		expect(JSON.stringify(plan2.messages)).toContain("Actionable proactive reminder.");
		appendSnapshot("req-p2", [ownerEntryId, answer1Id, toolResult1Id]);
		expect(manager.recordParentNoteRequest("req-p2", plan2.messages, convertToLlm(plan2.messages))).toEqual([
			"proactive-1",
		]);

		// Dedupe: still only 1 parent_note_request entry persisted for the turn.
		const noteRequests = manager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === PARENT_NOTE_REQUEST_CUSTOM_TYPE);
		expect(noteRequests).toHaveLength(1);

		const answer2Id = manager.appendMessage(assistantMsg("stop", 3));
		manager.appendProviderRequestTerminal("req-p2", "completed", answer2Id);
		expect(manager.getPendingParentInputs("next-owner-turn")).toHaveLength(0);

		const consumedEntries = manager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === PARENT_INPUT_CONSUMED_CUSTOM_TYPE);
		expect(consumedEntries).toHaveLength(1);
		expect(parentInputConsumptionOf(consumedEntries[0]!)?.requestId).toBe("req-p2");
		await expect(
			resolveParentInputConsumption(consumedEntries[0]!, manager.getParentInputConsumptionSource()),
		).resolves.toHaveLength(1);
	});

	it("does not consume proactive-note on a custom_message turn after a toolUse turn aborts", async () => {
		const { manager, appendSnapshot, assistantMsg } = createFixture();
		appendInput(manager, "proactive-abort-1", "next-owner-turn", "proactive-note", "Survives aborted toolUse.");
		const ownerMsg1 = { role: "user" as const, content: "Start work", timestamp: 1 };
		const ownerInputId1 = "prompt:proactive-abort-1" as OwnerInputId;
		stampOwnerInput(ownerMsg1, ownerInputId1);
		const ownerEntry1Id = manager.appendMessage(ownerMsg1);
		manager.authorizeParentNoteOwner(ownerInputId1, 1);

		const planFn = projectParentInputs(
			async (req) => ({ messages: req.messages }),
			manager,
			() => 1,
		);
		const plan1 = await planFn({ messages: manager.buildSessionContext().messages, attempt: 0, sentPrefixCount: 0 });
		appendSnapshot("req-a1", [ownerEntry1Id]);
		expect(manager.recordParentNoteRequest("req-a1", plan1.messages, convertToLlm(plan1.messages))).toEqual([
			"proactive-abort-1",
		]);

		const answer1Id = manager.appendMessage(assistantMsg("toolUse", 2));
		manager.appendProviderRequestTerminal("req-a1", "completed", answer1Id);
		expect(manager.getPendingParentInputs("next-owner-turn")).toHaveLength(1);

		// Tool execution is cancelled/aborted before the followup request runs, then a non-owner custom_message turn runs.
		manager.appendForegroundToolStart("req-a1", answer1Id, "tc-2", "self_compact");
		const toolResultId = manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-2",
			toolName: "self_compact",
			content: [{ type: "text", text: "Aborted" }],
			isError: true,
			timestamp: 3,
		});
		manager.appendForegroundToolTerminal("req-a1", answer1Id, "tc-2", "self_compact", "error", {
			resultMessageEntryId: toolResultId,
			errorKind: "tool_failure",
		});
		manager.appendCustomMessageEntry("internal-work", "Internal status update", true);

		const planInternal = await projectParentInputs(
			async (req) => ({ messages: req.messages }),
			manager,
			() => 2,
		)({ messages: manager.buildSessionContext().messages, attempt: 0, sentPrefixCount: 0 });
		expect(JSON.stringify(planInternal.messages)).not.toContain("Survives aborted toolUse.");
		appendSnapshot("req-internal", [ownerEntry1Id, answer1Id, toolResultId]);
		expect(
			manager.recordParentNoteRequest("req-internal", planInternal.messages, convertToLlm(planInternal.messages)),
		).toEqual([]);
		const internalAnswerId = manager.appendMessage(assistantMsg("stop", 4));
		manager.appendProviderRequestTerminal("req-internal", "completed", internalAnswerId);

		// The proactive note must remain pending and unconsumed across the internal custom_message turn.
		expect(manager.getPendingParentInputs("next-owner-turn")).toHaveLength(1);
		expect(
			manager
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === PARENT_INPUT_CONSUMED_CUSTOM_TYPE),
		).toHaveLength(0);

		// A real subsequent owner turn still picks up and consumes the pending proactive note.
		const ownerMsg2 = { role: "user" as const, content: "Resume work", timestamp: 5 };
		const ownerInputId2 = "prompt:proactive-abort-2" as OwnerInputId;
		stampOwnerInput(ownerMsg2, ownerInputId2);
		const ownerEntry2Id = manager.appendMessage(ownerMsg2);
		manager.authorizeParentNoteOwner(ownerInputId2, 3);
		const plan2 = await projectParentInputs(
			async (req) => ({ messages: req.messages }),
			manager,
			() => 3,
		)({ messages: manager.buildSessionContext().messages, attempt: 0, sentPrefixCount: 0 });
		expect(JSON.stringify(plan2.messages)).toContain("Survives aborted toolUse.");
		appendSnapshot("req-a2", [ownerEntry1Id, answer1Id, toolResultId, internalAnswerId, ownerEntry2Id]);
		expect(manager.recordParentNoteRequest("req-a2", plan2.messages, convertToLlm(plan2.messages))).toEqual([
			"proactive-abort-1",
		]);
		const answer2Id = manager.appendMessage(assistantMsg("stop", 6));
		manager.appendProviderRequestTerminal("req-a2", "completed", answer2Id);
		expect(manager.getPendingParentInputs("next-owner-turn")).toHaveLength(0);
		const consumedEntries = manager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === PARENT_INPUT_CONSUMED_CUSTOM_TYPE);
		expect(consumedEntries).toHaveLength(1);
		expect(parentInputConsumptionOf(consumedEntries[0]!)?.requestId).toBe("req-a2");
		await expect(
			resolveParentInputConsumption(consumedEntries[0]!, manager.getParentInputConsumptionSource()),
		).resolves.toHaveLength(1);
	});

	it("preserves providerHistory.offer for tail non-third-party note batches and disables it for third-party or head owners", async () => {
		const { manager } = createFixture();
		appendInput(manager, "tail-note-1", "next-owner-turn", "background-note", "Tail note.");
		const ownerMsg = { role: "user" as const, content: "Owner prompt", timestamp: 1 };
		const ownerInputId = "prompt:tail-note" as OwnerInputId;
		stampOwnerInput(ownerMsg, ownerInputId);
		manager.appendMessage(ownerMsg);
		manager.authorizeParentNoteOwner(ownerInputId, 1);

		const offered = { count: 0 };
		const makePlan = (nonCompactableHead: number) =>
			projectParentInputs(
				async (req) => ({
					messages: req.messages,
					nonCompactableHead,
					providerHistory: {
						offer: () => {
							offered.count++;
							return undefined;
						},
						accept: () => {},
						observeAssistant: () => {},
					},
				}),
				manager,
				() => 1,
			);

		const messages = manager.buildSessionContext().messages;
		const tailPlan = await makePlan(0)({ messages, attempt: 0, sentPrefixCount: 0 });
		tailPlan.providerHistory?.offer({} as never);
		expect(offered.count).toBe(1);

		const headPlan = await makePlan(messages.length)({ messages, attempt: 0, sentPrefixCount: 0 });
		headPlan.providerHistory?.offer({} as never);
		expect(offered.count).toBe(1);
	});
});
