import "./setup-tool-catalog.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createEmptyUsage, type UserMessage } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { captureWorkerReceiptOrigin } from "../src/core/delegation/worker-receipt-origin.ts";
import { ContinuousChatHost, type ContinuousChatHostOptions } from "../src/core/memory/continuous-chat-host.ts";
import { CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE } from "../src/core/memory/continuous-chat-ingest.ts";
import {
	createContinuousChatLegacyImportMarker,
	createContinuousChatSessionLedger,
	listContinuousChatLegacySessions,
} from "../src/core/memory/continuous-chat-migration.ts";
import {
	continuousChatNodeFirstMessage,
	continuousChatNodeMessageCount,
} from "../src/core/memory/continuous-chat-tree.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { BACKGROUND_WORKER_COMPLETION_CUSTOM_TYPE } from "../src/core/proof/proof-sheet.ts";
import { recordLiveWorkerHandoff, recordLiveWorkerReport } from "../src/core/util/worker-handoff-provenance.ts";
import { BACKGROUND_TOOL_COMPLETION_TYPE } from "../src/kernel/background-tool-handoff-text.ts";
import { convertToLlm, createCustomMessage } from "../src/kernel/messages.ts";
import { NO_ADDITIONAL_ANGLE_MARKER } from "../src/kernel/session/parent-input-custom-types.ts";
import { PROACTIVE_ANGLE_CUSTOM_TYPE, parentInputMessage } from "../src/kernel/session/parent-input-ledger.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import type { AgentMessage } from "../src/kernel/types.ts";

function readLiveEntry(manager: SessionManager, message: AgentMessage) {
	const id = manager.getMessageEntryId(message);
	return id && manager.isEntryOnDurableBranch(id) ? manager.getEntry(id) : undefined;
}

function openChat(
	directory: string,
	manager: SessionManager,
	closing: AbortSignal,
	sessions: ContinuousChatHostOptions["legacy"]["sessions"],
) {
	return ContinuousChatHost.open({
		agentDir: directory,
		projectKey: "ab".repeat(8),
		sessionId: manager.getSessionId(),
		prefixHead: () => ({ systemPrompt: "", tools: [] }),
		resetCompactionPrefix: () => {},
		resolveWorker: () => undefined,
		compaction: {
			validate() {},
			open() {
				throw new Error("Unexpected model compaction");
			},
		},
		closing,
		legacy: { sessions, isForgotten: async () => false },
		readEntry: (id) => manager.getEntry(id),
		entryIds: () => manager.getEntries().map((e) => e.id),
		isEntryPersisted: (id) => manager.isEntryPersisted(id),
		subscribeEntriesPersisted: (listener) => manager.onEntriesPersisted(listener),
		getParentInputConsumptionSource: () => manager.getParentInputConsumptionSource(),
		readLiveBranchMessageEntry: (message) => readLiveEntry(manager, message),
		isLiveBranchEntry: (id) => manager.isEntryOnDurableBranch(id),
		warn: () => {},
	});
}

it.each(["live", "replayed", "other delivery"] as const)(
	"counts a settled nudge once and requires its exact live turn to retain the prefix (%s)",
	async (scenario) => {
		const directory = mkdtempSync(join(tmpdir(), "pi-nudge-history-"));
		const manager = SessionManager.create(
			directory,
			ownerSessionStorageRoots(directory),
			join(directory, "sessions"),
		);
		const closing = new AbortController();
		let host: ContinuousChatHost | undefined;
		try {
			host = await openChat(directory, manager, closing.signal, async () => ({
				sessions: [],
				invalid: [],
				blocked: [],
			}));
			if (scenario !== "replayed") await host.start();
			const origin = captureWorkerReceiptOrigin(manager);
			manager.appendParentInput(
				parentInputMessage(
					{ deliveryId: "angle", payloadDigest: "a".repeat(64), origin },
					{
						customType: scenario === "other delivery" ? "worker-result" : PROACTIVE_ANGLE_CUSTOM_TYPE,
						content: "Consider another angle.",
						display: false,
					},
				),
			);
			const wake = manager.beginParentInputWake()!;
			const deactivate = manager.activateParentInputWake(wake.wakeId);
			manager.appendRequestSnapshot({
				requestId: "nudge",
				reason: "initial",
				api: "openai-responses",
				provider: "fixture",
				modelId: "fixture",
				effectiveConfigFingerprint: "config",
				systemFingerprint: "system",
				toolsFingerprint: "tools",
				historyFingerprint: "history",
				messageEntryIds: [],
			});
			manager.recordParentInputWakeRequest("nudge", convertToLlm(manager.buildSessionContext().messages));
			const answer = manager.appendMessage({
				role: "assistant",
				api: "openai-responses",
				provider: "fixture",
				model: "fixture",
				content: [{ type: "text", text: NO_ADDITIONAL_ANGLE_MARKER }],
				usage: createEmptyUsage(),
				stopReason: "stop",
				timestamp: Date.now(),
			});
			manager.appendProviderRequestTerminal("nudge", "completed", answer);
			deactivate();
			manager.settleParentInputWake(wake.wakeId);
			if (scenario === "replayed") await host.start();
			const { ingestor, runtime } = host;
			await ingestor.flush();
			const history = manager.buildSessionContext().messages;
			const read = (message: AgentMessage) => readLiveEntry(manager, message);
			const prove = (messages = history, end = 2) =>
				ingestor.proveLiveArrivals(manager.getSessionId(), 0, end, messages, undefined, read);
			expect(await runtime.store.totalMessages()).toBe(2);
			const rows = await Promise.all([0, 1].map((id) => runtime.store.readMessageById(id)));
			expect(rows.filter((row) => row?.kind === "work")).toMatchObject([
				{ source: { sessionId: manager.getSessionId(), entryId: wake.inputs[0]!.entryId } },
			]);
			const proof = prove();
			if (scenario !== "live") {
				expect(proof).toBeUndefined();
				return;
			}
			expect(proof?.isCurrent()).toBe(true);
			expect(proof?.reports).toHaveLength(0);
			expect(prove(history, 1)).toBeUndefined();
			expect(prove(history.slice(1))).toBeUndefined();
			expect(prove([history[0]!, history[2]!])).toBeUndefined();
			expect(prove([{ ...history[0]! }, ...history.slice(1)])).toBeUndefined();
			expect(prove([...history.slice(0, 2), ...history])).toBeUndefined();
			const unrelated = createCustomMessage(
				"worker-result",
				"Different delivery.",
				false,
				{},
				new Date(1).toISOString(),
			);
			expect(prove([...history.slice(0, 2), unrelated, history[2]!])).toBeUndefined();
			expect(
				prove([...history.slice(0, 2), { role: "user", content: "Changed task.", timestamp: 1 }, history[2]!]),
			).toBeUndefined();
			const report = { version: 1, name: "Builder", claimId: "attempt", text: "Finished.", timestamp: Date.now() };
			recordLiveWorkerReport(report);
			manager.appendCustomEntry(CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE, report);
			await ingestor.flush();
			expect(prove(history, 3)).toBeUndefined();
			const authority = {
				attemptIds: [report.claimId],
				isReportOnBranch: (id: string) => manager.isEntryOnDurableBranch(id),
			};
			const handoff = ingestor.proveLiveArrivals(manager.getSessionId(), 0, 3, history, authority, read);
			expect(handoff?.reports).toEqual([{ id: 2, attemptId: report.claimId, name: report.name }]);
			// The prompt, manifest and answer remain on this branch. The settlement does not.
			manager.branch(answer);
			expect(proof?.isCurrent()).toBe(false);
			expect(handoff?.isCurrent()).toBe(false);
			expect(prove()).toBeUndefined();
		} finally {
			closing.abort();
			try {
				await host?.dispose();
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		}
	},
);

it.each(["none", "before notes", "before marker", "after marker"] as const)(
	"recovers sessions created during and after migration exactly once across restart (interruption %s)",
	async (interruption) => {
		const directory = mkdtempSync(join(tmpdir(), "pi-chat-migration-"));
		const roots = ownerSessionStorageRoots(directory);
		const manager = SessionManager.create(directory, roots);
		const closing = new AbortController();
		let host: ContinuousChatHost | undefined;
		const publish = (content: string) => {
			const session = SessionManager.create(directory, roots);
			session.appendMessage({ role: "user", content, timestamp: Date.now() });
			session.flushBufferedEntries();
			return session.getSessionId();
		};
		const start = Date.now();
		vi.useFakeTimers({ toFake: ["Date"], now: start });
		try {
			// The imported session and the first listing share a timestamp.
			const earlier = publish("Before migration");
			let during: string | undefined;
			let later: string | undefined;
			const sessions = async (signal?: AbortSignal) => {
				if (!later && host && (await createContinuousChatLegacyImportMarker(host.runtime.store).read(signal))) {
					later = publish("After migration");
				}
				const listing = await listContinuousChatLegacySessions({ agentDir: directory, cwd: directory }, signal);
				if (!during) {
					if (interruption !== "before notes") vi.setSystemTime(start + 1);
					during = publish("During migration");
					vi.setSystemTime(start + 2);
				}
				return listing;
			};
			host = await openChat(directory, manager, closing.signal, sessions);
			if (interruption !== "none") {
				const store = host.runtime.store;
				const mutate = store.mutateMetadata.bind(store);
				store.mutateMetadata = async (write, signal) => {
					const result = await mutate(write, signal);
					const persisted = await createContinuousChatLegacyImportMarker(store).read(signal);
					const { settled, pendingImport } = await createContinuousChatSessionLedger(store).read(signal);
					if (interruption === "before notes" && pendingImport) throw new Error(interruption);
					if (settled.includes(earlier) && !!persisted === (interruption === "after marker")) {
						throw new Error(interruption);
					}
					return result;
				};
				await expect(host.start()).rejects.toThrow(interruption);
				expect((await createContinuousChatSessionLedger(store).read()).settled).toEqual(
					interruption === "before notes" ? [] : [earlier],
				);
			} else {
				await host.start();
				expect(await host.runtime.store.totalMessages()).toBe(3);
			}
			await host.dispose();
			host = await openChat(directory, manager, closing.signal, sessions);
			await host.start();
			const store = host.runtime.store;
			expect((await createContinuousChatSessionLedger(store).read()).pendingImport).toBeUndefined();
			expect(during).toBeDefined();
			expect(later).toBeDefined();
			expect(await store.totalMessages()).toBe(3);
			expect(await store.readMessageById(0)).toMatchObject({
				kind: "note",
				text: "user: Before migration",
				source: { sessionId: earlier },
			});
			expect(await store.readMessageById(1)).toMatchObject({
				kind: "user",
				text: "During migration",
				source: { sessionId: during },
			});
			expect(await store.readMessageById(2)).toMatchObject({
				kind: "user",
				text: "After migration",
				source: { sessionId: later },
			});
			expect(await createContinuousChatLegacyImportMarker(store).read()).toMatchObject({
				completedAt: new Date(start).toISOString(),
				importedSessions: 1,
				skipped: [],
			});
		} finally {
			closing.abort();
			try {
				await host?.dispose();
			} finally {
				vi.useRealTimers();
				rmSync(directory, { recursive: true, force: true });
			}
		}
	},
);

it("proves two ordered work reports against the pinned chat view and revokes the handoff on a branch change", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-handoff-history-"));
	const manager = SessionManager.create(directory, ownerSessionStorageRoots(directory), join(directory, "sessions"));
	const closing = new AbortController();
	let host: ContinuousChatHost | undefined;
	try {
		host = await openChat(directory, manager, closing.signal, async () => ({
			sessions: [],
			invalid: [],
			blocked: [],
		}));
		await host.start();
		let owner = true;
		const source = host.projectionSource(
			() => manager.getSessionId(),
			() => owner,
			undefined,
		);
		const before = await host.turns.begin();
		const user: UserMessage = { role: "user", content: "Start two workers.", timestamp: 1 };
		before.markStart(user);
		manager.appendMessage(user);
		const answer: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Both started." }],
			provider: "xai",
			model: "fixture",
			api: "openai-responses",
			usage: createEmptyUsage(),
			stopReason: "stop",
			timestamp: 2,
		};
		const parent = manager.appendMessage(answer);
		host.turns.end(before);
		const records = [{ attemptId: "first" }, { attemptId: "second" }];
		for (const { attemptId } of records) {
			const report = {
				version: 1,
				name: "Builder",
				claimId: attemptId,
				text: `Evidence from ${attemptId}`,
				timestamp: 3,
			};
			recordLiveWorkerReport(report);
			manager.appendCustomEntry(CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE, report);
		}
		const details = { records };
		const handoff = createCustomMessage(
			BACKGROUND_WORKER_COMPLETION_CUSTOM_TYPE,
			"Both workers finished.",
			true,
			details,
			new Date(4).toISOString(),
		);
		recordLiveWorkerHandoff(details, "Both workers finished.", records, records.length);
		manager.appendCustomMessageEntry(handoff.customType, handoff.content, true, details, handoff);
		manager.flushBufferedEntries();
		const after = await host.turns.begin();
		after.markStart(handoff, true);
		expect(source.readLiveHandoffAttempts?.(handoff)).toEqual(["first", "second"]);
		const prove = () => source.proveContinuation?.(before, after, [user, answer], handoff);
		const proof = prove();
		expect(proof?.work?.text).toContain("chat ID 2");
		expect(proof?.work?.text).toContain("chat ID 3");
		expect(proof!.work!.text.indexOf("chat ID 2")).toBeLessThan(proof!.work!.text.indexOf("chat ID 3"));
		const pinnedRows = after.boundary.view.split("\n").slice(1, -1);
		for (const [index, coordinate] of after.boundary.viewCache.lines.entries()) {
			const first = continuousChatNodeFirstMessage(coordinate);
			const end = first + continuousChatNodeMessageCount(coordinate.level);
			if (first < 4 && end > 2)
				expect(proof!.work!.text.split("\n").filter((line) => line === pinnedRows[index])).toHaveLength(1);
		}
		expect(prove()?.work?.text).toEqual(proof?.work?.text);
		expect(proof?.work?.isCurrent()).toBe(true);
		owner = false;
		expect(prove()).toBeUndefined();
		owner = true;
		manager.branch(parent);
		expect(proof?.work?.isCurrent()).toBe(false);
		expect(source.readLiveHandoffAttempts?.(handoff)).toBeUndefined();
		expect(prove()).toBeUndefined();

		const terminalNotice = (records: readonly { toolCallId: string; status: string }[]) => {
			const content = "A background tool finished.";
			const details = { records };
			const message = createCustomMessage(
				BACKGROUND_TOOL_COMPLETION_TYPE,
				content,
				true,
				details,
				new Date().toISOString(),
			);
			manager.appendCustomMessageEntry(message.customType, content, true, details, message);
			manager.flushBufferedEntries();
			return message;
		};
		const complete = { toolCallId: "test-call", status: "completed" };
		const terminal = terminalNotice([complete]);
		expect(source.readLiveTerminalReceipt?.(terminal)).toEqual(["test-call"]);
		expect(source.readLiveTerminalReceipt?.({ ...terminal, content: "Edited result." })).toBeUndefined();
		expect(source.readLiveTerminalReceipt?.(terminalNotice([complete, complete]))).toBeUndefined();
		expect(
			source.readLiveTerminalReceipt?.(
				terminalNotice([complete, { toolCallId: "still-running", status: "running" }]),
			),
		).toBeUndefined();
		manager.branch(parent);
		expect(source.readLiveTerminalReceipt?.(terminal)).toBeUndefined();
	} finally {
		closing.abort();
		try {
			await host?.dispose();
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}
});
