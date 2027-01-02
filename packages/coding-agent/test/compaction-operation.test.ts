/** Compaction admission, cancellation and commit boundaries across retries and shutdown. */
import "./setup-tool-catalog.ts";
import { tmpdir } from "node:os";
import { createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { CompactionOperation } from "../src/core/compaction/compaction-operation.ts";
import { CompactionController, type CompactionControllerDeps } from "../src/core/compaction-controller.ts";
import { type CompactionPreparation, DEFAULT_COMPACTION_SETTINGS } from "../src/kernel/compaction/compaction.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { ScriptedProvider } from "./fixtures/harness/scripted-provider.ts";

const result = { firstKeptEntryId: "kept", tokensBefore: 80, summary: "checkpoint" };

function transaction() {
	const start = vi.fn<SessionManager["appendCompactionStart"]>((_id, _kept, _tokens, _input, commit) => {
		commit?.();
		return "start";
	});
	const end = vi.fn<SessionManager["appendCompactionEnd"]>(() => "end");
	const operation = new CompactionOperation(
		"threshold",
		{
			captureBranchContext: () => () => {},
			appendCompactionStart: start,
			appendCompactionEnd: end,
		},
		() => {},
	);
	return { operation, start, end };
}

it("preserves the latest durable fallback when a retry aborts, independent of the turn decision", () => {
	const { operation, start, end } = transaction();
	expect(() => operation.beginApply(result)).toThrow("no current result");
	operation.prepare();
	operation.generate(result);
	const first = operation.beginApply(result);
	first("initial");
	operation.generate(result);
	const second = operation.beginApply({ ...result, deterministic: { cause: "capacity" } });
	first("stale");
	second("replacement");
	operation.generate(result);
	operation.abort();
	operation.finish("cancelled");
	second("replayed");
	operation.finish("failure");
	expect(() => operation.beginApply(result)).toThrow("cancelled");
	expect(start).toHaveBeenCalledOnce();
	expect(end).toHaveBeenCalledExactlyOnceWith(start.mock.calls[0]![0], "fallback", {
		compactionEntryId: "replacement",
		error: "capacity",
	});
	expect(operation.decision()).toMatchObject({ checkpointId: "replacement", continueTurn: false });
});

it("never retries a refused terminal, including reentrant shutdown and a replayed start receipt", () => {
	const { operation, start, end } = transaction();
	operation.prepare();
	operation.generate(result);
	end.mockImplementationOnce(() => {
		operation.finish("cancelled");
		throw new Error("terminal refused");
	});
	expect(() => operation.finish("failure", "summary failed")).toThrow("terminal refused");
	start.mock.calls[0]![4]!();
	operation.finish("cancelled");
	expect(end).toHaveBeenCalledOnce();
});

it("rejects a stale preparation after leaving and revisiting the same branch", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	const original = manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
	const operation = new CompactionOperation("manual", manager, () => {});
	operation.prepare();
	manager.resetLeaf();
	manager.branch(original);
	expect(() => operation.generate({ ...result, firstKeptEntryId: original })).toThrow("branch changed");
	expect(manager.getBranch().map((entry) => entry.type)).toEqual(["message"]);
});

it("joins automatic recovery and keeps queued work runnable even without a checkpoint", async () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	let joined: Promise<boolean> | undefined;
	const events: string[] = [];
	const controller = new CompactionController({
		sessionManager: manager,
		agent: { hasQueuedMessages: () => true },
		getModel: () => undefined,
		getAdaptedSettings: () => DEFAULT_COMPACTION_SETTINGS,
		emit(event: Parameters<CompactionControllerDeps["emit"]>[0]) {
			events.push(event.type);
			if (event.type === "compaction_start") joined = controller.runAuto("threshold", false);
		},
	} as unknown as CompactionControllerDeps);
	const recovery = controller.runAuto("threshold", false);
	expect(controller.isCompacting).toBe(true);
	await expect(recovery).resolves.toBe(true);
	expect(await joined).toBe(true);
	expect(events).toEqual(["compaction_start", "compaction_end"]);
	expect(manager.getBranch()).toHaveLength(0);
	expect(controller.isCompacting).toBe(false);
});

it.each(["abort in extension", "abort in decoration", "scope change", "post-commit error", "success"] as const)(
	"respects manual compaction ownership across %s",
	async (action) => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
		const model = new ScriptedProvider().model("compaction");
		manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "answer" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: createEmptyUsage(),
			stopReason: "stop",
			timestamp: 2,
		});
		let blocked = false;
		const reconnectAgent = vi.fn();
		const ended: Extract<Parameters<CompactionControllerDeps["emit"]>[0], { type: "compaction_end" }>[] = [];
		vi.spyOn(manager, "getSessionFile").mockReturnValue("/private/transcript.jsonl");
		const controller = new CompactionController({
			sessionManager: manager,
			agent: { state: { messages: [], tools: [] } },
			getModel: () => model,
			resolveModel: () => model,
			getSelectionReason: () => "session",
			getAdaptedSettings: () => ({ ...DEFAULT_COMPACTION_SETTINGS, strategy: "session-replacement" }),
			getContinuousChatWire: () => (blocked ? { kind: "blocked", reason: "turn changed" } : undefined),
			assertCanStartManualCompaction: () => {},
			disconnectAgent: () => {},
			abortForeground: async () => {},
			reconnectAgent,
			refreshAfterCompaction: () => {},
			estimateCurrentContextTokens: () => 1,
			getMemoryPreCompressInsight: async () => "",
			getExtensionRunner: () => ({
				hasHandlers: () => true,
				emit: async (event: { type: string; preparation: CompactionPreparation }) => {
					if (event.type === "session_compact") {
						if (action === "post-commit error") throw new Error("post-commit error");
						return;
					}
					if (action === "abort in extension") controller.abort();
					if (action === "scope change") blocked = true;
					const { firstKeptEntryId, tokensBefore } = event.preparation;
					return { compaction: { firstKeptEntryId, tokensBefore, summary: "saved", details: { public: true } } };
				},
			}),
			decorateCompactionDetails: () => {
				if (action === "abort in decoration") controller.abort();
				return { hostOnly: true };
			},
			emit(event: Parameters<CompactionControllerDeps["emit"]>[0]) {
				if (event.type === "compaction_end") ended.push(event);
			},
		} as unknown as CompactionControllerDeps);
		const run = controller.compact();
		expect(controller.isCompacting).toBe(true);
		const aborted = action.startsWith("abort");
		const committed = action === "post-commit error" || action === "success";
		if (action === "success")
			await expect(run).resolves.toMatchObject({ summary: "saved", details: { public: true } });
		else
			await expect(run).rejects.toThrow(aborted ? "Compaction cancelled" : committed ? action : "chat turn changed");
		await controller.settled();
		expect(controller.isCompacting).toBe(false);
		expect(reconnectAgent).toHaveBeenCalledOnce();
		expect(ended.map((event) => event.aborted)).toEqual([aborted]);
		const entries = manager.getBranch();
		const checkpoints = entries.filter((entry) => entry.type === "compaction");
		expect(checkpoints).toHaveLength(committed ? 1 : 0);
		if (committed) {
			expect(ended[0]?.result).toMatchObject({ summary: "saved", details: { public: true } });
			expect(checkpoints[0]).toMatchObject({
				summary: "saved\n\nFull pre-compaction transcript: /private/transcript.jsonl",
				details: { hostOnly: true },
			});
		}
		expect(entries.filter((entry) => entry.type === "compaction_end")).toMatchObject([
			committed
				? { outcome: "success", compactionEntryId: checkpoints[0]!.id }
				: { outcome: aborted ? "cancelled" : "failure" },
		]);
	},
);
