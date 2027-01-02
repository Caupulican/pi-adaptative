import "./setup-tool-catalog.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createEmptyUsage } from "@caupulican/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { CODEMODE_EXECUTE_TOOL_NAME } from "../src/core/codemode/receipt.ts";
import { DEFAULT_SELF_COMPACTION_SETTINGS, deriveSelfCompactionState } from "../src/core/compaction/self-compaction.ts";
import {
	SelfCompactionController,
	type SelfCompactionControllerDeps,
} from "../src/core/compaction/self-compaction-controller.ts";
import { CoworkReviewState } from "../src/core/cowork/review-state.ts";
import { FailureCorpusRecorder } from "../src/core/failure-corpus.ts";
import {
	ForegroundRecoveryController,
	type ForegroundRecoveryControllerDeps,
} from "../src/core/foreground-recovery-controller.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import { DecisionLedgerStore } from "../src/core/operator-projection/decision-ledger-store.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { OrdinaryWorkController } from "../src/core/ordinary-work-controller.ts";
import { DeterministicPolicyGate } from "../src/core/policy-engine/deterministic-gate.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { RuntimeGenerationAdmission } from "../src/core/util/runtime-generation-admission.ts";
import { Agent } from "../src/kernel/agent.ts";
import type { OwnerInputId } from "../src/kernel/owner-input-ledger.ts";
import { stampOwnerInput } from "../src/kernel/owner-input-stamp.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { stampTurnOrigin } from "../src/kernel/turn-origin-stamp.ts";
import type { AgentTool } from "../src/kernel/types.ts";
import { calls, ScriptedProvider, text } from "./fixtures/harness/scripted-provider.ts";

function foregroundHarness(
	agent: Agent,
	directory: string,
	options: Partial<
		Pick<
			ForegroundRecoveryControllerDeps,
			| "hasPendingCompactionHandoff"
			| "settleRuntimeUpdate"
			| "checkCompletionPolicy"
			| "ordinaryWork"
			| "settingsManager"
			| "emit"
		>
	>,
) {
	const holdUndeliveredQueue = vi.fn();
	const foreground = new ForegroundRecoveryController({
		agent,
		runtimeAdmission: new RuntimeGenerationAdmission(),
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
		modelRegistry: ModelRegistry.inMemory(AuthStorage.inMemory()),
		failureCorpus: new FailureCorpusRecorder({ filePath: join(directory, "failures.jsonl") }),
		getContextWindow: () => agent.state.model.contextWindow,
		getInheritedOrigin: () => undefined,
		emit: () => {},
		checkCompaction: async () => false,
		onSuccessfulAssistant: () => {},
		applyFailoverModel: () => undefined,
		prepareRun: async () => {},
		afterRun: async () => {},
		holdUndeliveredQueue,
		...options,
	});
	return { foreground, holdUndeliveredQueue };
}

it("returns paused and unchanged reviews to the owner even with no round cap", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-review-stop-"));
	const agent = new Agent({ initialState: { model: new ScriptedProvider().model("cowork") } });
	const state = new CoworkReviewState();
	const gate = new DeterministicPolicyGate({
		coworkGate: { coworkState: state, getCurrentDiffHash: () => "unchanged" },
	});
	const emit = vi.fn();
	const { foreground } = foregroundHarness(agent, directory, {
		emit,
		settingsManager: SettingsManager.inMemory({ autonomy: { maxStallTurns: 0 } }),
		checkCompletionPolicy: (submission) => gate.checkCompletion({ subject: "test", repoRoot: directory }, submission),
	});
	const opening = { role: "user", content: "Finish the review", timestamp: 1 } as const;
	const correction = vi.spyOn(agent, "continueWith").mockImplementation(async () => {
		if (correction.mock.calls.length > 1) throw new Error("Repeated automatic correction.");
		foreground.observeAssistant(handoffAssistantMessage("Still unchanged", 3));
	});
	const prompt = vi
		.spyOn(agent, "prompt")
		.mockImplementation(async () => foreground.observeAssistant(handoffAssistantMessage("Finished", 2)));
	try {
		state.applyVerdict({ verdict: "block", repoRoot: directory, file: "held.ts", diffHash: "unchanged", at: 1 });
		state.applyVerdict({ verdict: "pause", repoRoot: directory, at: 2 });
		await foreground.runAgentPrompt(opening);
		expect(correction).not.toHaveBeenCalled();
		expect(emit).toHaveBeenCalledWith({ type: "warning", message: expect.stringContaining("paused") });
		state.applyVerdict({ verdict: "resume", repoRoot: directory, at: 3 });
		prompt.mockImplementationOnce(async () => foreground.observeAssistant(handoffAssistantMessage("", 3, "aborted")));
		await foreground.runAgentPrompt(opening);
		expect(correction).not.toHaveBeenCalled();
		await foreground.runAgentPrompt(opening);
		expect(correction).toHaveBeenCalledOnce();
		expect(correction.mock.calls[0]?.[0]).toMatchObject({
			role: "custom",
			content: expect.stringContaining("held.ts"),
		});
		expect(emit).toHaveBeenCalledWith({ type: "warning", message: expect.stringContaining("held.ts") });
		state.applyVerdict({ verdict: "accept", repoRoot: directory, file: "held.ts", at: 4 });
		emit.mockClear();
		await foreground.runAgentPrompt(opening);
		expect(correction).toHaveBeenCalledOnce();
		expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "warning" }));
		expect(foreground.isForegroundOccupied).toBe(false);
	} finally {
		foreground.shutdown();
		rmSync(directory, { recursive: true, force: true });
	}
});

it.each(["paused", "during-review", "queued", "cancelled", "switched"] as const)(
	"protects the linked owner request when review is %s",
	async (scenario) => {
		const directory = mkdtempSync(join(tmpdir(), "pi-review-owner-"));
		const ledger = new DecisionLedgerStore({ databasePath: join(directory, "decisions.sqlite") });
		let manager = SessionManager.create(directory, ownerSessionStorageRoots(directory));
		const work = new OrdinaryWorkController({
			getSessionManager: () => manager,
			getStore: () => ledger.ordinaryWork,
			isEnabled: () => true,
		});
		const agent = new Agent({ initialState: { model: new ScriptedProvider().model("cowork-owner") } });
		const enroll = (message: { role: "user"; content: string; timestamp: number }) => {
			const id = `prompt:cowork-${message.timestamp}` as OwnerInputId;
			stampOwnerInput(message, id);
			stampTurnOrigin(message, { v: 1, k: "owner-typed" });
			work.noteOwnerInput({ id, message, entryId: manager.appendMessage(message) });
		};
		let paused = true;
		const cancel = new AbortController();
		const queued = { role: "user", content: "Resume with a new request", timestamp: 4 } as const;
		const judge = vi.fn(async () => {
			await Promise.resolve();
			paused = true;
			if (scenario === "queued") agent.followUp(queued);
			if (scenario === "cancelled") cancel.abort();
			if (scenario === "switched") {
				manager = SessionManager.create(directory, ownerSessionStorageRoots(directory));
				enroll(queued);
			}
			return "fulfilled" as const;
		});
		const { foreground } = foregroundHarness(agent, directory, {
			ordinaryWork: { work, judges: { decideOrdinaryWorkStop: judge }, mayReview: () => true },
			checkCompletionPolicy: () => (paused ? { ruleId: "cowork.paused", reason: "Owner reviewing" } : undefined),
		});
		const answer = handoffAssistantMessage("Ready for review", 3);
		vi.spyOn(agent, "prompt").mockImplementation(async () => foreground.observeAssistant(answer));
		const deliver = vi.spyOn(agent, "continue").mockImplementation(async () => {
			expect(agent.peekQueuedStart()).toBe(queued);
			agent.clearAllQueues();
		});
		const correction = vi.spyOn(agent, "continueWith").mockRejectedValue(new Error("Unexpected automatic prompt."));
		try {
			const opening = { role: "user", content: "Inspect the first change", timestamp: 1 } as const;
			const other = { role: "user", content: "A different request", timestamp: 2 } as const;
			stampTurnOrigin(other, { v: 1, k: "owner-typed" });
			enroll(opening);
			await foreground.runAgentPrompt(other);
			expect(work.current()?.status).toBe("active");
			expect(judge).not.toHaveBeenCalled();
			paused = scenario === "paused";
			manager.appendMessage(answer);
			await foreground.runAgentPrompt(opening, undefined, cancel.signal);
			expect(judge).toHaveBeenCalledTimes(scenario === "paused" ? 0 : 1);
			if (scenario === "paused")
				expect(work.current()).toMatchObject({ status: "owner_needed", reason: "cowork.paused" });
			else if (scenario === "cancelled") expect(work.current()).toBeDefined();
			else if (scenario === "switched")
				expect(work.current()).toMatchObject({ status: "active", sessionId: manager.getSessionId() });
			else expect(work.current()).toMatchObject({ status: "unverified", reason: "review_superseded" });
			expect(deliver).toHaveBeenCalledTimes(scenario === "queued" ? 1 : 0);
			expect(correction).not.toHaveBeenCalled();
		} finally {
			foreground.shutdown();
			work.dispose();
			ledger.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it.each(["handoff", "stalled"] as const)("stops before another provider round on %s delivery", async (scenario) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-queue-delivery-"));
	const agent = new Agent({ initialState: { model: new ScriptedProvider().model("delivery") } });
	let pending = false;
	const { foreground, holdUndeliveredQueue } = foregroundHarness(agent, directory, {
		hasPendingCompactionHandoff: () => pending,
		settleRuntimeUpdate: async () => {
			if (scenario === "handoff") {
				pending = true;
				return "continue";
			}
			return undefined;
		},
	});
	vi.spyOn(agent, "prompt").mockResolvedValue(undefined);
	const resume = vi.spyOn(agent, "continue").mockImplementation(async () => {
		// A rewritten history can change the user count while the queue has made no progress.
		agent.state.messages = [{ role: "user", content: "restored", timestamp: 1 }];
	});
	try {
		agent.followUp({ role: "user", content: "queued", timestamp: 2 });
		await foreground.runAgentPrompt({ role: "user", content: "opening", timestamp: 3 });
		expect(resume).toHaveBeenCalledTimes(scenario === "handoff" ? 0 : 1);
		expect(holdUndeliveredQueue).toHaveBeenCalledTimes(scenario === "handoff" ? 0 : 1);
		expect(agent.queuedInputProgress).toBe(0);
		expect(agent.hasQueuedMessages()).toBe(true);
	} finally {
		foreground.shutdown();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("keeps input queued during self-compaction for the run that receives the saved note", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-compaction-handoff-"));
	const provider = new ScriptedProvider();
	const model = provider.model("compaction");
	const work = { role: "user" as const, content: "Resume the pending review", timestamp: 2 };
	let pending = false;
	const note: AgentTool = {
		name: "self_compact",
		label: "Save handoff",
		description: "Save the current work for a fresh context.",
		parameters: Type.Object({}),
		execute: async () => {
			pending = true;
			agent.steer(work);
			return {
				content: [{ type: "text", text: "Saved." }],
				details: {},
				terminate: true,
				handoff: "resume_after_idle",
			};
		},
	};
	const agent = new Agent({ initialState: { model, tools: [note] }, getApiKey: () => "fixture" });
	const { foreground, holdUndeliveredQueue } = foregroundHarness(agent, directory, {
		hasPendingCompactionHandoff: () => pending,
	});
	const unsubscribe = agent.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "assistant")
			foreground.observeAssistant(event.message);
	});
	provider.register();
	try {
		const lease = foreground.beginHistoryRewrite();
		expect(foreground.isForegroundOccupied).toBe(true);
		lease[Symbol.dispose]();
		lease.release();
		expect(foreground.isForegroundOccupied).toBe(false);

		provider.enqueue(model.id, calls("save note", [{ id: "note", name: note.name, arguments: {} }]));
		await foreground.runAgentPrompt({ role: "user", content: "Prepare to compact.", timestamp: 1 });
		expect(provider.requests).toHaveLength(1);
		expect(agent.hasQueuedMessages()).toBe(true);
		expect(agent.queuedInputProgress).toBe(0);
		expect(holdUndeliveredQueue).not.toHaveBeenCalled();

		pending = false;
		provider.enqueue(model.id, text("resume", "Review complete."));
		await foreground.runAgentPrompt({ role: "user", content: "Saved note", timestamp: 3 });
		expect(provider.requests).toHaveLength(2);
		expect(agent.state.messages.filter((message) => message === work)).toHaveLength(1);
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(agent.queuedInputProgress).toBe(1);
		provider.assertDrained();
		const cancellation = new AbortController();
		const stop = foreground.subscribeActivity(() => cancellation.abort());
		try {
			await expect(foreground.acquireSubmissionOrJoinLiveConsumer(cancellation.signal)).resolves.toBeUndefined();
			expect(foreground.isForegroundOccupied).toBe(false);
			await expect(foreground.acquireSubmission(cancellation.signal)).rejects.toBe(cancellation.signal.reason);
		} finally {
			stop();
		}
		let failCleanup = true;
		foreground.bindInput({
			hasHandableInput: () => {
				if (failCleanup) throw new Error("waiting input cleanup");
				return true;
			},
			handOff: () => {
				throw new Error("handoff fixture");
			},
		});
		await expect(foreground.acquireSubmissionOrJoinLiveConsumer(new AbortController().signal)).rejects.toThrow(
			"waiting input cleanup",
		);
		expect(foreground.isForegroundOccupied).toBe(false);
		failCleanup = false;
		expect(() => foreground.noteInputWaiting()).toThrow("handoff fixture");
		expect(foreground.isForegroundOccupied).toBe(false);
	} finally {
		unsubscribe();
		foreground.shutdown();
		await provider.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
});

function handoffAssistantMessage(
	textContent: string,
	timestamp: number,
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: textContent }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5",
		usage: createEmptyUsage(),
		stopReason,
		timestamp,
	};
}

function createSelfCompactionHarness(manager: SessionManager, overrides: Partial<SelfCompactionControllerDeps> = {}) {
	return new SelfCompactionController({
		getSessionManager: () => manager,
		getSettings: () => DEFAULT_SELF_COMPACTION_SETTINGS,
		isToolActive: () => true,
		getContextUsage: () => ({ tokens: 70_000, contextWindow: 100_000, percent: 70 }),
		getCachedTokens: () => null,
		getTriggerTokens: () => ({ hard: 90_000 }),
		hasCompactableHistory: () => true,
		releasesAtTurnEnd: () => true,
		turnReleaseContext: () => ({ floorTokens: 4_000 }),
		compact: async () => {
			throw new Error("Unexpected compaction during ICM release");
		},
		deliverNote: async (message) => {
			manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
			manager.appendMessage(handoffAssistantMessage("Resumed", 2));
		},
		askForHandoff: async (message) => {
			manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
		},
		continueFromHandoff: async () => undefined,
		isForegroundBusy: () => false,
		waitForForegroundIdle: async () => undefined,
		isDisposed: () => false,
		isAwaitingOwner: () => false,
		onHandoffSettled: () => undefined,
		warn: vi.fn(),
		...overrides,
	});
}

it("uses one usage observation per prompt or tool decision and refreshes custom guidance within a level", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	let tokens = 70_000;
	const getContextUsage = vi.fn(() => ({ tokens, contextWindow: 100_000, percent: tokens / 1000 }));
	const controller = createSelfCompactionHarness(manager, {
		getContextUsage,
		getSettings: () => ({ ...DEFAULT_SELF_COMPACTION_SETTINGS, prompts: { notice: "Used {{used_tokens}}" } }),
	});
	expect(controller.guidance().content).toBe("Used 70,000");
	tokens = 71_000;
	expect(controller.guidance().content).toBe("Used 71,000");
	tokens = 88_000;
	expect(controller.gateToolCall("read", handoffAssistantMessage("", 1, "toolUse"))?.block).toBe(true);
	expect(getContextUsage).toHaveBeenCalledTimes(3);
});

it("keeps missing usage distinct from a second reading when projecting guidance", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	const getContextUsage = vi
		.fn<SelfCompactionControllerDeps["getContextUsage"]>()
		.mockReturnValueOnce(undefined)
		.mockReturnValue({ tokens: 88_000, contextWindow: 100_000, percent: 88 });
	const controller = createSelfCompactionHarness(manager, { getContextUsage });
	expect(controller.guidance()).toMatchObject({ content: undefined, cleared: expect.stringContaining("off") });
	expect(controller.guidance().content).toContain("forced");
	expect(getContextUsage).toHaveBeenCalledTimes(2);
});

it("delivers consecutive self-compaction handoffs without stalling on the 2nd request", async () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	const delivered: string[] = [];
	const onHandoffSettled = vi.fn();
	let controller!: SelfCompactionController;
	controller = createSelfCompactionHarness(manager, {
		onHandoffSettled,
		deliverNote: async (message) => {
			delivered.push(message.content);
			manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
			if (delivered.length === 1) {
				manager.appendMessage({
					...handoffAssistantMessage("", 2, "toolUse"),
					content: [{ type: "toolCall", id: "sc-2", name: "self_compact", arguments: { note_to_self: "Note 2" } }],
				});
				expect(await controller.request("Note 2")).toMatchObject({ accepted: true });
				// Simulates afterRun() at the end of Turn 2 while Turn 1's run() is still active.
				expect(controller.schedule()).toBe(true);
				return;
			}
			if (delivered.length === 2) {
				manager.appendMessage({
					...handoffAssistantMessage("", 3, "toolUse"),
					content: [{ type: "toolCall", id: "sc-3", name: "self_compact", arguments: { note_to_self: "Note 3" } }],
				});
				expect(await controller.request("Note 3")).toMatchObject({ accepted: true });
				expect(controller.schedule()).toBe(true);
				return;
			}
			manager.appendMessage(handoffAssistantMessage("All 3 done", 4));
		},
	});

	expect(await controller.request("Note 1")).toMatchObject({ accepted: true });
	expect(controller.schedule()).toBe(true);
	await controller.whenSettled();

	expect(delivered).toEqual(["Note 1", "Note 2", "Note 3"]);
	expect(deriveSelfCompactionState(manager.getBranch())).toMatchObject({
		status: "answered",
		cycles: 3,
	});
	expect(onHandoffSettled).toHaveBeenCalledTimes(1);
});

it("preserves single-attempt-per-request guard when a delivered handoff fails with error", async () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	const continueFromHandoff = vi.fn(async () => undefined);
	const deliverNote = vi.fn<SelfCompactionControllerDeps["deliverNote"]>(
		async (message: Parameters<SelfCompactionControllerDeps["deliverNote"]>[0]) => {
			manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
			manager.appendMessage(handoffAssistantMessage("Upstream failure", 2, "error"));
		},
	);
	const controller = createSelfCompactionHarness(manager, {
		deliverNote,
		continueFromHandoff,
	});

	expect(await controller.request("Note 1")).toMatchObject({ accepted: true });
	expect(controller.schedule()).toBe(true);
	await controller.whenSettled();

	expect(deliverNote).toHaveBeenCalledTimes(1);
	expect(continueFromHandoff).not.toHaveBeenCalled();
	expect(deriveSelfCompactionState(manager.getBranch()).status).toBe("delivered");
});

it.each(["aborted", "error"] as const)(
	"does not auto-chain a pending request after a hosted turn ends %s",
	async (stopReason: "aborted" | "error") => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const delivered: string[] = [];
		let controller!: SelfCompactionController;
		controller = createSelfCompactionHarness(manager, {
			deliverNote: async (message) => {
				delivered.push(message.content);
				manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
				manager.appendMessage({
					...handoffAssistantMessage("", 2, "toolUse"),
					content: [{ type: "toolCall", id: "sc-2", name: "self_compact", arguments: { note_to_self: "Note 2" } }],
				});
				expect(await controller.request("Note 2")).toMatchObject({ accepted: true });
				manager.appendMessage(handoffAssistantMessage("Interrupted", 3, stopReason));
			},
		});

		expect(await controller.request("Note 1")).toMatchObject({ accepted: true });
		expect(controller.schedule()).toBe(true);
		await controller.whenSettled();

		expect(delivered).toEqual(["Note 1"]);
		expect(deriveSelfCompactionState(manager.getBranch())).toMatchObject({
			status: "pending",
			request: { note: "Note 2" },
		});
	},
);

it("guides Code Mode callers to invoke self_compact directly or as a single literal statement at the forced line", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	const controller = createSelfCompactionHarness(manager, {
		getContextUsage: () => ({ tokens: 88_000, contextWindow: 100_000, percent: 88 }),
	});
	const assistant = handoffAssistantMessage("", 1, "toolUse");

	const blocked = controller.gateToolCall(CODEMODE_EXECUTE_TOOL_NAME, assistant, {
		code: 'await tools.read({ path: "a.ts" }); await tools.self_compact({ note_to_self: "Note" });',
	});
	expect(blocked).toMatchObject({
		block: true,
		failureCode: "self_compaction_pending",
	});
	expect(blocked?.reason).toContain("Invoke self_compact directly as a top-level tool");

	const allowedBinding = controller.gateToolCall(CODEMODE_EXECUTE_TOOL_NAME, assistant, {
		code: 'const note = "Goal: finish task";\nawait tools.self_compact({ note_to_self: note });',
	});
	expect(allowedBinding).toBeUndefined();
});
