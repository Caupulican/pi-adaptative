import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, AssistantMessageEventStream, createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { readBatchOutcome } from "../src/core/channels/batch-outcome.ts";
import { DurableCustomMessageTurnController } from "../src/core/durable-custom-message-turn-controller.ts";
import { FailureCorpusRecorder } from "../src/core/failure-corpus.ts";
import { ForegroundRecoveryController } from "../src/core/foreground-recovery-controller.ts";
import { ModelRouterController } from "../src/core/model-router-controller.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import { DecisionLedgerStore } from "../src/core/operator-projection/decision-ledger-store.ts";
import {
	findUnansweredOrdinaryContinuation,
	ORDINARY_REPORTING_RESERVATION,
	ORDINARY_WORK_CONTINUATION_TYPE,
	ordinaryWorkContinuationRef,
} from "../src/core/orchestration/ordinary-work-policy.ts";
import { OrdinaryWorkController } from "../src/core/ordinary-work-controller.ts";
import {
	cancelScheduledOrdinaryWorkResume,
	hasPendingOrdinaryWorkResume,
	resumeRecoveredOrdinaryWork,
	scheduleOrdinaryWorkResume,
} from "../src/core/ordinary-work-resume.ts";
import { OwnerChannelSession } from "../src/core/owner-channel-session.ts";
import { PLAN_UPDATE_CUSTOM_TYPE } from "../src/core/proof/proof-sheet.ts";
import { UsageResetResume } from "../src/core/provider-admission/usage-reset-resume.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import type { SqliteDatabase } from "../src/core/storage/sqlite-database.ts";
import { isForegroundOriginAuthorized, ownerChannelTurnOrigin, RunTurnOrigin } from "../src/core/turn-origin.ts";
import { RuntimeGenerationAdmission } from "../src/core/util/runtime-generation-admission.ts";
import { Agent } from "../src/kernel/agent.ts";
import type { RouteDecision } from "../src/kernel/autonomy-contracts.ts";
import { type OwnerInputId, OwnerInputLedger } from "../src/kernel/owner-input-ledger.ts";
import { stampOwnerInput } from "../src/kernel/owner-input-stamp.ts";
import { ownProcessOwner } from "../src/kernel/reliability/owner-identity.ts";
import { decodeSessionLifecycleEntry, encodeSessionLifecycleEntry } from "../src/kernel/session/lifecycle-ledger.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { stampTurnOrigin, type TurnOriginRecord } from "../src/kernel/turn-origin-stamp.ts";
import { latestUsageWake, USAGE_WAKE_CUSTOM_TYPE } from "../src/kernel/usage-wake-record.ts";
import { ScriptedProvider } from "./fixtures/harness/scripted-provider.ts";

it("keeps rejecting a sibling frontier on repeated reads and can recover the original branch", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-branch-"));
	const ledger = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
	try {
		const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const work = new OrdinaryWorkController({
			getSessionManager: () => manager,
			getStore: () => ledger.ordinaryWork,
			isEnabled: () => true,
		});
		const earlier = manager.appendCustomEntry("earlier-task");
		const message = { role: "user", content: "Finish the interrupted change", timestamp: 1 } as const;
		const id = "prompt:branch" as OwnerInputId;
		stampOwnerInput(message, id);
		const opening = work.noteOwnerInput({ id, message, entryId: manager.appendMessage(message) })!;
		const frontier = manager.appendCustomEntry("original-frontier");
		expect(
			manager.getFullHistoryChainWithPayloads(frontier, opening.openingEntryId).map((entry) => entry.id),
		).toEqual([opening.openingEntryId, frontier]);
		expect(manager.getFullHistoryChainWithPayloads(earlier, opening.openingEntryId)).toEqual([]);
		const held = work.checkpoint(opening, { status: "unverified", reason: "process_interrupted" })!;
		manager.branch(opening.openingEntryId);
		manager.appendCustomEntry("sibling-frontier");
		expect(work.current()).toBeUndefined();
		expect(work.current()).toBeUndefined();
		expect(work.recover()).toBeUndefined();
		expect(work.current()).toBeUndefined();
		expect(work.claim(held)).toBeUndefined();
		manager.branch(frontier);
		expect(work.current()).toEqual(held);
		expect(work.recover()?.record).toEqual(held);
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each([true, false])("recovers a persisted waiting request only for a matching new completion (%s)", (matching) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-waiting-"));
	const databasePath = join(dir, "decisions.sqlite");
	let ledger = new DecisionLedgerStore({ databasePath });
	try {
		const roots = ownerSessionStorageRoots(dir);
		let manager = SessionManager.create(dir, roots);
		const controller = () =>
			new OrdinaryWorkController({
				getSessionManager: () => manager,
				getStore: () => ledger.ordinaryWork,
				isEnabled: () => true,
			});
		const work = controller();
		const message = { role: "user", content: "Finish once the worker reports back", timestamp: 1 } as const;
		const id = "prompt:waiting" as OwnerInputId;
		stampOwnerInput(message, id);
		const opening = work.noteOwnerInput({ id, message, entryId: manager.appendMessage(message) })!;
		const waiting = work.checkpoint(opening, { status: "waiting", reason: "waiting" })!;
		expect(work.recover()).toBeUndefined();
		manager.appendCustomMessageEntry(PLAN_UPDATE_CUSTOM_TYPE, "The plan producer reports completion", false, {
			kind: "settled",
			served: { sessionId: manager.getSessionId(), leafId: matching ? opening.openingEntryId : "unrelated" },
		});
		manager.flushBufferedEntries();
		const sessionFile = manager.getSessionFile()!;
		ledger.close();
		ledger = new DecisionLedgerStore({ databasePath });
		manager = SessionManager.open(sessionFile, roots);
		const restored = controller();
		expect(restored.recoverableRecord()).toEqual(matching ? waiting : undefined);
		expect(restored.current(), "checking recovery never consumes a worker report").toEqual(waiting);
		const recovered = restored.recover();
		if (matching) {
			expect(recovered?.record).toEqual(waiting);
			const reviewing = restored.beginReview(recovered!.record)!;
			expect(reviewing.status).toBe("active");
			expect(reviewing.continuationCount).toBe(waiting.continuationCount);
			restored.checkpoint(reviewing, { status: "waiting", reason: "waiting" });
			expect(restored.recover()).toBeUndefined();
		} else expect(recovered).toBeUndefined();
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("persists process ownership and leaves a foreign executor's lease intact across reopen", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-process-"));
	const file = join(dir, "decisions.sqlite");
	let ledger = new DecisionLedgerStore({ databasePath: file });
	try {
		const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const opening = manager.appendMessage({ role: "user", content: "Restore my work", timestamp: 3 });
		const initial = ledger.ordinaryWork.open(manager.getSessionId(), opening, 3);
		const own = ownProcessOwner();
		const owner = {
			pid: 2147483647,
			hostname: `${own.hostname}-other`,
			machineId: own.machineId === "f".repeat(32) ? "a".repeat(32) : "f".repeat(32),
			startTime: "123",
		};
		const foreign = ledger.ordinaryWork.claim(initial, { id: "other-executor", ...owner }, 4, "acquire")!;
		ledger.close();
		ledger = new DecisionLedgerStore({ databasePath: file });
		const controller = new OrdinaryWorkController({
			getSessionManager: () => manager,
			getStore: () => ledger.ordinaryWork,
			isEnabled: () => true,
		});
		expect(controller.current()?.leaseOwner).toEqual(owner);
		expect(controller.claim(foreign)).toBeUndefined();
		controller.onAbort("rpc abort");
		expect(ledger.ordinaryWork.get(initial.sessionId, opening)).toEqual(foreign);
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each(["cancel", "finish", "release"] as const)("keeps the executing session in control until %s", (outcome) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-abort-"));
	const databasePath = join(dir, "decisions.sqlite");
	const writer = new DecisionLedgerStore({ databasePath });
	const reader = new DecisionLedgerStore({ databasePath });
	try {
		const roots = ownerSessionStorageRoots(dir);
		const session = SessionManager.create(dir, roots);
		const controller = (manager: SessionManager, ledger: DecisionLedgerStore) =>
			new OrdinaryWorkController({
				getSessionManager: () => manager,
				getStore: () => ledger.ordinaryWork,
				isEnabled: () => true,
			});
		const executor = controller(session, writer);
		const message = { role: "user", content: "Finish the work", timestamp: 1 } as const;
		const id = "prompt:abort-owner" as OwnerInputId;
		stampOwnerInput(message, id);
		const active = executor.noteOwnerInput({ id, message, entryId: session.appendMessage(message) })!;
		const observer = controller(SessionManager.open(session.getSessionFile()!, roots), reader);
		const stored = () => reader.ordinaryWork.get(active.sessionId, active.openingEntryId);
		expect(observer.current()).toEqual(active);
		observer.onAbort("rpc abort");
		expect(stored()).toEqual(active);
		if (outcome === "finish") {
			expect(executor.checkpoint(active, { status: "fulfilled", reason: "fulfilled" })).toBeDefined();
			observer.onAbort("rpc abort");
			expect(stored()?.status).toBe("fulfilled");
		} else {
			if (outcome === "release") executor.release();
			(outcome === "release" ? observer : executor).onAbort("rpc abort");
			expect(stored()).toMatchObject({ status: "cancelled", reason: "rpc abort", continuationCount: 0 });
		}
	} finally {
		reader.close();
		writer.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each([100, 10_000])(
	"bounds enrollment, checkpoint and cold lookup by the current task after %s older entries",
	(history) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-branch-cost-"));
		const ledger = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
		try {
			const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
			for (let index = 0; index < history; index++) manager.appendCustomEntry("earlier-history", { index });
			let branchRows = 0;
			const getBranch = manager.getBranch.bind(manager);
			vi.spyOn(manager, "getBranch").mockImplementation((...args) => {
				const branch = getBranch(...args);
				branchRows += branch.length;
				return branch;
			});
			const entryReads = vi.spyOn(manager, "getEntry");
			const payloadReads = vi.spyOn(manager, "getFullHistoryChainWithPayloads");
			const sessionRows = vi.spyOn(ledger.ordinaryWork, "forSession");
			const controller = () =>
				new OrdinaryWorkController({
					getSessionManager: () => manager,
					getStore: () => ledger.ordinaryWork,
					isEnabled: () => true,
				});
			const work = controller();
			const message = { role: "user", content: "Inspect the current source", timestamp: 1 } as const;
			const id = "prompt:bounded-history" as OwnerInputId;
			stampOwnerInput(message, id);
			const opening = work.noteOwnerInput({ id, message, entryId: manager.appendMessage(message) })!;
			expect(opening.status).toBe("active");
			expect(branchRows).toBe(1);
			branchRows = 0;
			manager.appendCustomEntry("current-result");
			const held = work.checkpoint(opening, { status: "unverified", reason: "process_interrupted" })!;
			expect(held.status).toBe("unverified");
			expect(branchRows).toBe(0);
			branchRows = 0;
			entryReads.mockClear();
			expect(controller().current()).toEqual(held);
			expect(branchRows).toBe(0);
			expect(entryReads).toHaveBeenCalledTimes(2);
			expect(sessionRows).not.toHaveBeenCalled();
			expect(payloadReads).not.toHaveBeenCalled();
		} finally {
			ledger.close();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

it("stops cold lookup at the latest terminal opening and rejects checkpoint frontiers outside its request", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-frontier-"));
	const ledger = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
	try {
		const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const earlier = manager.appendMessage({ role: "user", content: "An earlier open task", timestamp: 1 });
		ledger.ordinaryWork.open(manager.getSessionId(), earlier, 1);
		const latest = manager.appendMessage({ role: "user", content: "The current task", timestamp: 2 });
		const record = ledger.ordinaryWork.open(manager.getSessionId(), latest, 2);
		const controller = () =>
			new OrdinaryWorkController({
				getSessionManager: () => manager,
				getStore: () => ledger.ordinaryWork,
				isEnabled: () => true,
			});
		const work = controller();
		expect(work.current()).toEqual(record);
		expect(work.checkpoint(record, { status: "fulfilled", frontierEntryId: earlier })).toBeUndefined();
		const answer = manager.appendCustomEntry("answer");
		manager.branch(latest);
		manager.appendCustomEntry("sibling");
		expect(work.checkpoint(record, { status: "fulfilled", frontierEntryId: answer })).toBeUndefined();
		const terminal = work.checkpoint(record, { status: "fulfilled" })!;
		expect(terminal.status).toBe("fulfilled");
		const restored = controller();
		expect(restored.current()).toBeUndefined();
		expect(restored.readStatus()).toMatchObject({ state: "fulfilled" });
		expect(restored.recover()).toBeUndefined();
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each([
	[100, 1, 1],
	[10_000, 1, 1],
	[10_000, 1_000, 159],
])(
	"bounds SQLite reads across %s unenrolled owner messages and %s sibling openings",
	(history, siblings, readLimit) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-unenrolled-"));
		const ledger = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
		try {
			const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
			const root = manager.appendCustomEntry("root");
			for (let index = 0; index < siblings; index++) {
				const id = manager.appendMessage({ role: "user", content: `Sibling ${index}`, timestamp: index + 1 });
				ledger.ordinaryWork.open(manager.getSessionId(), id, index + 1);
			}
			manager.branch(root);
			for (let index = 0; index < history; index++)
				manager.appendMessage({ role: "user", content: `Older owner message ${index}`, timestamp: index + 1 });
			const database = Reflect.get(ledger, "database") as SqliteDatabase;
			const prepare = database.prepare.bind(database);
			let reads = 0;
			let returnedRows = 0;
			vi.spyOn(database, "prepare").mockImplementation((sql) => {
				const statement = prepare(sql);
				if (!/^SELECT/i.test(sql)) return statement;
				return {
					get: (...params) => {
						const row = statement.get(...params);
						reads++;
						returnedRows += row ? 1 : 0;
						return row;
					},
					all: (...params) => {
						const rows = statement.all(...params);
						reads++;
						returnedRows += rows.length;
						return rows;
					},
					run: (...params) => statement.run(...params),
				};
			});
			const fullSession = vi.spyOn(ledger.ordinaryWork, "forSession");
			const work = new OrdinaryWorkController({
				getSessionManager: () => manager,
				getStore: () => ledger.ordinaryWork,
				isEnabled: () => true,
			});
			expect(work.current()).toBeUndefined();
			expect(reads).toBeLessThanOrEqual(readLimit);
			expect(returnedRows).toBeLessThanOrEqual(65);
			expect(fullSession).not.toHaveBeenCalled();
		} finally {
			ledger.close();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

it("selects the newest opening within a lookup batch and still rejects a frontier before that opening", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-lookup-order-"));
	const ledger = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
	try {
		const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const root = manager.appendCustomEntry("root");
		for (let index = 0; index < 100; index++) {
			const id = manager.appendMessage({ role: "user", content: `Sibling ${index}`, timestamp: 1 });
			ledger.ordinaryWork.open(manager.getSessionId(), id, 1);
		}
		manager.branch(root);
		const earlier = manager.appendMessage({ role: "user", content: "Earlier open task", timestamp: 2 });
		ledger.ordinaryWork.open(manager.getSessionId(), earlier, 2);
		const latest = manager.appendMessage({ role: "user", content: "Newest task", timestamp: 3 });
		let record = ledger.ordinaryWork.open(manager.getSessionId(), latest, 3);
		for (let index = 0; index < 30; index++)
			manager.appendMessage({ role: "user", content: `Unenrolled ${index}`, timestamp: 4 });
		const controller = () =>
			new OrdinaryWorkController({
				getSessionManager: () => manager,
				getStore: () => ledger.ordinaryWork,
				isEnabled: () => true,
			});
		expect(controller().current()).toEqual(record);
		record = ledger.ordinaryWork.checkpoint(record, { status: "unverified", frontierEntryId: earlier }, 5)!;
		expect(controller().current()).toBeUndefined();
		ledger.ordinaryWork.checkpoint(record, { status: "cancelled", frontierEntryId: manager.getLeafId()! }, 6);
		const restored = controller();
		expect(restored.current()).toBeUndefined();
		expect(restored.readStatus()).toMatchObject({ state: "cancelled" });
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each([
	["earlier", "unverified"],
	["sibling", "unverified"],
	["earlier", "fulfilled"],
	["sibling", "fulfilled"],
	["foreign", "unverified"],
	["foreign", "fulfilled"],
] as const)("rejects an externally stored %s frontier on warm %s reads and status", (frontier, status) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-warm-frontier-"));
	const ledger = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
	try {
		const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const earlier = manager.appendCustomEntry("before-opening");
		const opening = manager.appendMessage({ role: "user", content: "Current task", timestamp: 1 });
		const record = ledger.ordinaryWork.open(manager.getSessionId(), opening, 1);
		const original = manager.appendCustomEntry("current-frontier");
		manager.branch(opening);
		const sibling = manager.appendCustomEntry("sibling-frontier");
		const foreign = SessionManager.inMemory(ownerSessionStorageRoots(dir)).appendCustomEntry(
			"foreign-session-frontier",
		);
		manager.branch(original);
		const controller = () =>
			new OrdinaryWorkController({
				getSessionManager: () => manager,
				getStore: () => ledger.ordinaryWork,
				isEnabled: () => true,
			});
		const work = controller();
		expect(work.current()).toEqual(record);
		expect(work.readStatus()).toMatchObject({ state: "active" });
		ledger.ordinaryWork.checkpoint(
			record,
			{ status, frontierEntryId: frontier === "earlier" ? earlier : frontier === "sibling" ? sibling : foreign },
			2,
		);
		expect(work.current()).toBeUndefined();
		expect(work.readStatus()).toEqual({ state: "none" });
		const restored = controller();
		expect(restored.current()).toBeUndefined();
		expect(restored.readStatus()).toEqual({ state: "none" });
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each([100, 10_000])(
	"keeps warm near-leaf work bounded after %s entries since opening",
	(tail) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-tail-"));
		const ledger = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
		try {
			const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
			const work = new OrdinaryWorkController({
				getSessionManager: () => manager,
				getStore: () => ledger.ordinaryWork,
				isEnabled: () => true,
			});
			const message = { role: "user", content: "Inspect the current source", timestamp: 1 } as const;
			const id = "prompt:bounded-tail" as OwnerInputId;
			stampOwnerInput(message, id);
			const opening = work.noteOwnerInput({ id, message, entryId: manager.appendMessage(message) })!;
			for (let index = 0; index < tail; index++) manager.appendCustomEntry("current-task-history", { index });
			const branch = vi.spyOn(manager, "getBranch");
			const points = vi.spyOn(manager, "getEntry");
			const payloads = vi.spyOn(manager, "getFullHistoryChainWithPayloads");
			let record = work.checkpoint(opening, { status: "unverified", reason: "process_interrupted" })!;
			expect(record).toBeDefined();
			expect(points).toHaveBeenCalledTimes(1);
			points.mockClear();
			expect(work.current()).toEqual(record);
			expect(points).toHaveBeenCalledTimes(1);
			const frontier = manager.appendCustomEntry("externally-checkpointed-frontier");
			record = ledger.ordinaryWork.checkpoint(record, { status: "unverified", frontierEntryId: frontier }, 2)!;
			points.mockClear();
			expect(work.current()).toEqual(record);
			expect(points).toHaveBeenCalledTimes(1);
			const nearLeaf = manager.appendCustomEntry("near-leaf-frontier");
			manager.appendCustomEntry("latest-entry");
			points.mockClear();
			record = work.checkpoint(record, { status: "unverified", frontierEntryId: nearLeaf })!;
			expect(record.frontierEntryId).toBe(nearLeaf);
			expect(points.mock.calls.length).toBeLessThanOrEqual(2);
			expect(branch).not.toHaveBeenCalled();
			expect(payloads).not.toHaveBeenCalled();
		} finally {
			ledger.close();
			rmSync(dir, { recursive: true, force: true });
		}
	},
	60_000,
);

it.each(["identity", "third-party"])("rejects a warm opening whose %s changes", (change) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-opening-identity-"));
	const ledger = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
	try {
		const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const work = new OrdinaryWorkController({
			getSessionManager: () => manager,
			getStore: () => ledger.ordinaryWork,
			isEnabled: () => true,
		});
		const message = { role: "user", content: "Keep the original owner identity", timestamp: 1 } as const;
		const id = "prompt:original-identity" as OwnerInputId;
		stampOwnerInput(message, id);
		const record = work.noteOwnerInput({ id, message, entryId: manager.appendMessage(message) })!;
		const opening = manager.getEntry(record.openingEntryId)!;
		if (opening.type !== "message") throw new Error("Missing opening");
		if (change === "identity") opening.ownerInputId = "prompt:replaced-identity";
		else opening.turnOrigin = { v: 1, k: "inbound-channel", channel: "fixture", ref: "fixture", thirdParty: true };
		expect(work.current()).toBeUndefined();
		expect(work.readStatus()).toEqual({ state: "none" });
		expect(work.checkpoint(record, { status: "fulfilled" })).toBeUndefined();
		expect(ledger.ordinaryWork.get(record.sessionId, record.openingEntryId)).toEqual(record);
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each(["unseen", "reopened"])("validates the stored %s frontier after a partial enrollment retry", (branch) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-admission-retry-"));
	const roots = ownerSessionStorageRoots(dir);
	let manager = SessionManager.create(dir, roots);
	const file = join(dir, "decisions.sqlite");
	const ledger = new DecisionLedgerStore({ databasePath: file });
	let secondLedger: DecisionLedgerStore | undefined;
	const work = new OrdinaryWorkController({
		getSessionManager: () => manager,
		getStore: () => ledger.ordinaryWork,
		isEnabled: () => true,
	});
	const inputs = new OwnerInputLedger(() => {});
	let deliveries = 0;
	inputs.onDelivered((delivery) => {
		deliveries++;
		work.noteOwnerInput(delivery);
	});
	const claims = vi.spyOn(ledger.ordinaryWork, "claim").mockImplementationOnce(() => {
		throw new Error("Claim failed after the opening insert");
	});
	const deliver = (content: string) => {
		const message = { role: "user", content, timestamp: 1 } as const;
		const id = inputs.accept("prompt");
		inputs.move(id, "judged");
		inputs.move(id, "own_turn");
		stampOwnerInput(message, id);
		const entry = manager.appendMessage(message);
		inputs.notePersisted(message, entry);
		expect(inputs.stateOf(id)).toBeUndefined();
		return entry;
	};
	try {
		const opening = deliver("Keep the original request identity");
		const initial = ledger.ordinaryWork.get(manager.getSessionId(), opening)!;
		expect(initial.frontierEntryId).toBe(opening);
		expect(initial.leaseId).toBeUndefined();
		const secondManager = SessionManager.open(manager.getSessionFile()!, roots);
		secondLedger = new DecisionLedgerStore({ databasePath: file });
		const secondWork = new OrdinaryWorkController({
			getSessionManager: () => secondManager,
			getStore: () => secondLedger!.ordinaryWork,
			isEnabled: () => true,
		});
		const claimed = secondWork.claim(secondWork.current()!)!;
		const descendant = secondManager.appendCustomEntry("other-writer-result");
		const held = secondWork.checkpoint(claimed, { status: "unverified", reason: "process_interrupted" })!;
		expect(held.frontierEntryId).toBe(descendant);
		expect(deliveries).toBe(1);
		if (branch === "reopened") {
			manager = SessionManager.open(manager.getSessionFile()!, roots);
			expect(work.current()).toEqual(held);
			const retried = work.enrollCurrentOwner()!;
			expect(retried).toMatchObject({ openingEntryId: opening, frontierEntryId: descendant, status: "active" });
			expect(retried.leaseId).toBeDefined();
			expect(work.current()).toEqual(retried);
			expect(deliveries).toBe(1);
		} else {
			expect(manager.getEntry(descendant)).toBeUndefined();
			expect(work.current()).toBeUndefined();
			expect(() => work.enrollCurrentOwner()).toThrow(
				"Ordinary owner work could not acquire its current execution lease.",
			);
			expect(claims).toHaveBeenCalledTimes(1);
			expect(work.current()).toBeUndefined();
			expect(ledger.ordinaryWork.get(initial.sessionId, opening)).toEqual(held);
			expect(deliveries).toBe(1);
			const next = deliver("Handle this new owner request");
			expect(work.current()).toMatchObject({ openingEntryId: next, frontierEntryId: next, status: "active" });
			expect(ledger.ordinaryWork.get(initial.sessionId, opening)).toEqual(held);
			expect(deliveries).toBe(2);
		}
	} finally {
		claims.mockRestore();
		secondLedger?.close();
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("preserves continuation revision across interrupted reporting recovery claims so transcript tail and readBatchOutcome match", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ordinary-recover-rev-"));
	const databasePath = join(dir, "decisions.sqlite");
	let ledger = new DecisionLedgerStore({ databasePath });
	try {
		const roots = ownerSessionStorageRoots(dir);
		let manager = SessionManager.create(dir, roots);
		const openingMessage = {
			role: "user" as const,
			content: "Finish reporting recovery",
			timestamp: 1,
		};
		const id = "prompt:recover-rev" as OwnerInputId;
		stampOwnerInput(openingMessage, id);
		stampTurnOrigin(openingMessage, {
			v: 1,
			k: "owner-channel",
			channel: "telegram",
			verified: true,
			ref: "batch-rec-1",
		});
		const openingEntryId = manager.appendMessage(openingMessage);
		const reporting = {
			requirements: [{ id: "req-1", text: "Include recovery summary" }],
			complete: true,
			isCurrent: () => true,
		};
		const work1 = new OrdinaryWorkController({
			getSessionManager: () => manager,
			getStore: () => ledger.ordinaryWork,
			reportingRequirements: () => reporting,
			isEnabled: () => true,
		});
		const opening = work1.noteOwnerInput({ id, message: openingMessage, entryId: openingEntryId })!;
		const unverified = work1.checkpoint(opening, { status: "unverified", reason: "reporting_unverified" })!;
		const active = work1.claim(unverified)!;
		const reviewing = work1.beginReview(active)!;
		const continued = ledger.ordinaryWork.claim(
			reviewing,
			{ id: reviewing.leaseId!, pid: reviewing.leaseOwner!.pid },
			Date.now(),
			{ reporting },
		)!;
		expect(continued.generation).toBe(1);
		expect(continued.revision).toBe(reviewing.revision + 1);

		manager.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "Please finish with the full report.", false, {
			sessionId: continued.sessionId,
			openingEntryId: continued.openingEntryId,
			generation: continued.generation,
			revision: continued.revision,
			responseMode: "answer_only",
			reportingRevision: true,
		});
		manager.flushBufferedEntries();
		const sessionFile = manager.getSessionFile()!;
		ledger.close();

		// First crashed recovery after claiming the committed continuation (before running the prompt).
		ledger = new DecisionLedgerStore({ databasePath });
		manager = SessionManager.open(sessionFile, roots);
		const deadLease2 = { id: "dead-lease-2", pid: 999_999_999 };
		const recovered1 = ledger.ordinaryWork.claim(continued, deadLease2, Date.now() + 100, {
			recover: ORDINARY_REPORTING_RESERVATION,
		})!;
		expect(recovered1.leaseId).toBe(deadLease2.id);
		expect(recovered1.generation).toBe(continued.generation);
		expect(recovered1.revision).toBe(continued.revision);

		// Second startup after the mid-recovery crash still matches the committed continuation entry and channel reader.
		ledger.close();
		ledger = new DecisionLedgerStore({ databasePath });
		let blockedByPendingResume = false;
		const work3 = new OrdinaryWorkController({
			getSessionManager: () => manager,
			getStore: () => ledger.ordinaryWork,
			reportingRequirements: () => reporting,
			isEnabled: () => true,
			mayReview: () => !(blockedByPendingResume && hasPendingOrdinaryWorkResume(work3)),
		});
		const bootEligible = work3.recoverableRecord();
		expect(bootEligible).toMatchObject({
			sessionId: continued.sessionId,
			openingEntryId: continued.openingEntryId,
			generation: continued.generation,
			revision: continued.revision,
			reason: ORDINARY_REPORTING_RESERVATION,
		});
		const bootRecovered = work3.recover()!;
		expect(bootRecovered.record.revision).toBe(continued.revision);
		expect(bootRecovered.record.generation).toBe(continued.generation);
		const pendingEntry = findUnansweredOrdinaryContinuation(manager.getBranch(), bootRecovered.record);
		expect(pendingEntry?.type).toBe("custom_message");
		const ref =
			pendingEntry?.type === "custom_message" ? ordinaryWorkContinuationRef(pendingEntry.details) : undefined;
		expect(ref).toMatchObject({
			sessionId: continued.sessionId,
			openingEntryId: continued.openingEntryId,
			generation: continued.generation,
			revision: continued.revision,
			responseMode: "answer_only",
			reportingRevision: true,
		});

		const tailMessage = manager.buildSessionContext().messages.at(-1)!;
		let releaseResolve!: () => void;
		const resumeSettled = new Promise<void>((resolve) => {
			releaseResolve = resolve;
		});
		const committedPrompts: unknown[] = [];
		const agentPrompts: unknown[] = [];
		let scheduledEligibleDuringMayReviewFalse: unknown;
		blockedByPendingResume = true;
		scheduleOrdinaryWorkResume(
			work3,
			{
				wakeIdleWaiters: () => {
					scheduledEligibleDuringMayReviewFalse = work3.recoverableRecord();
				},
				acquireSubmission: async () => ({ id: "resume-lease", signal: new AbortController().signal }),
				beginTurnPreparation: () => {},
				getTranscriptTail: () => tailMessage,
				runCommittedPrompt: async (msg: unknown) => {
					committedPrompts.push(msg);
				},
				runAgentPrompt: async (msg: unknown) => {
					agentPrompts.push(msg);
				},
				assertSubmissionCurrent: () => {},
				ownsSubmission: () => true,
				releaseSubmission: () => {
					releaseResolve();
				},
			} as never,
			{ decideOrdinaryWorkStop: vi.fn() } as never,
			{
				expected: bootRecovered.record,
				manager,
				mayDispatch: () => true,
				warn: vi.fn(),
			},
		);
		await resumeSettled;
		expect(scheduledEligibleDuringMayReviewFalse).toMatchObject({
			openingEntryId: continued.openingEntryId,
			generation: continued.generation,
			revision: continued.revision,
		});
		expect(committedPrompts).toHaveLength(1);
		expect(committedPrompts[0]).toBe(tailMessage);
		expect(agentPrompts).toHaveLength(0);
		expect(work3.current()?.revision).toBe(continued.revision);
		expect(work3.current()?.generation).toBe(continued.generation);

		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Recovered report complete" }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now() + 200,
		});
		const outcome = readBatchOutcome(
			{
				getSessionManager: () => manager,
				getOwnerSessionManager: () => manager,
			},
			"telegram",
			{
				id: "batch-rec-1",
				owner: true,
				sessionId: manager.getSessionId(),
				conversationKey: "conv-1",
				address: "addr-1",
				eventDigests: ["ev-1"],
				allowlisted: true,
				state: "accepted",
				acceptedAt: 1,
				away: true,
			},
			Date.now() + 300,
		);
		expect(outcome).toMatchObject({ kind: "answered", text: "Recovered report complete" });

		// A stop_review_in_progress record is never reported recoverable when unscheduled, but remains visible while scheduled until aborted.
		const reviewingStop = work3.beginReview(work3.current()!)!;
		expect(reviewingStop).toMatchObject({ status: "active", reason: "stop_review_in_progress" });
		expect(work3.recoverableRecord()).toBeUndefined();
		expect(work3.current()).toMatchObject({
			status: "active",
			reason: "stop_review_in_progress",
		});

		// Generic restore refuses owner-channel openings when ownerChannel.isOwnerChannelLive is false.
		const reactivated = work3.checkpoint(reviewingStop, {
			status: "active",
			reason: "process_interrupted",
		})!;
		let deniedAcquireCalled = false;
		resumeRecoveredOrdinaryWork(
			work3,
			{
				wakeIdleWaiters: () => {},
				acquireSubmission: async () => {
					deniedAcquireCalled = true;
					return { id: "never", signal: new AbortController().signal };
				},
			} as never,
			{ decideOrdinaryWorkStop: vi.fn() } as never,
			{
				manager,
				ownerChannel: { isOwnerChannelLive: () => false },
				warn: vi.fn(),
			},
		);
		expect(deniedAcquireCalled).toBe(false);

		// While scheduled review advances revision, recoverableRecord keeps custody until aborted with "hold".
		const reviewWork = new OrdinaryWorkController({
			getSessionManager: () => manager,
			getStore: () => ledger.ordinaryWork,
			isEnabled: () => true,
		});
		let settleHoldResume!: () => void;
		const holdSettled = new Promise<void>((resolve) => {
			settleHoldResume = resolve;
		});
		let duringAdvancedReview: unknown;
		let afterAbortHold: unknown;
		let advancedRevision: number | undefined;
		let unrelatedLeaseSignal!: AbortSignal;
		resumeRecoveredOrdinaryWork(
			reviewWork,
			{
				wakeIdleWaiters: () => {},
				acquireSubmission: async () => {
					const leaseAbort = new AbortController();
					unrelatedLeaseSignal = leaseAbort.signal;
					const advanced = reviewWork.beginReview(reactivated)!;
					advancedRevision = advanced.revision;
					duringAdvancedReview = reviewWork.recoverableRecord();
					cancelScheduledOrdinaryWorkResume(reviewWork, "stopped by supervisor");
					reviewWork.onAbort("stopped by supervisor", "hold");
					afterAbortHold = reviewWork.recoverableRecord();
					return { id: "hold-lease", signal: leaseAbort.signal };
				},
				beginTurnPreparation: () => {},
				getTranscriptTail: () => tailMessage,
				assertSubmissionCurrent: () => {},
				ownsSubmission: () => true,
				releaseSubmission: () => settleHoldResume(),
			} as never,
			{ decideOrdinaryWorkStop: vi.fn() } as never,
			{
				manager,
				ownerChannel: { isOwnerChannelLive: () => true },
				warn: vi.fn(),
			},
		);
		await holdSettled;
		expect(advancedRevision).toBe(reactivated.revision + 2);
		expect(unrelatedLeaseSignal.aborted).toBe(false);
		expect(duringAdvancedReview).toMatchObject({
			openingEntryId: continued.openingEntryId,
			reason: "stop_review_in_progress",
		});
		expect(afterAbortHold).toBeUndefined();

		// Cancelling recovery while acquireSubmission is blocked aborts ONLY the acquisition waiter's signal cleanly.
		let acquireSignalSeen: AbortSignal | undefined;
		let blockedCancelledSettled!: () => void;
		const blockedCancelled = new Promise<void>((resolve) => {
			blockedCancelledSettled = resolve;
		});
		const blockedWork = new OrdinaryWorkController({
			getSessionManager: () => manager,
			getStore: () => ledger.ordinaryWork,
			isEnabled: () => true,
		});
		const waitingRecord = blockedWork.checkpoint(reviewWork.current()!, {
			status: "active",
			reason: "process_interrupted",
		})!;
		resumeRecoveredOrdinaryWork(
			blockedWork,
			{
				wakeIdleWaiters: () => {
					if (acquireSignalSeen?.aborted) blockedCancelledSettled();
				},
				acquireSubmission: async (signal?: AbortSignal) => {
					acquireSignalSeen = signal;
					return await new Promise<never>((_resolve, reject) => {
						signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					});
				},
				ownsSubmission: () => false,
			} as never,
			{ decideOrdinaryWorkStop: vi.fn() } as never,
			{
				manager,
				ownerChannel: { isOwnerChannelLive: () => true },
				warn: vi.fn(),
			},
		);
		expect(acquireSignalSeen?.aborted).toBe(false);
		expect(waitingRecord.status).toBe("active");
		expect(cancelScheduledOrdinaryWorkResume(blockedWork, "channel stopped while queued")).toBe(true);
		await blockedCancelled;
		expect(acquireSignalSeen?.aborted).toBe(true);
		expect(hasPendingOrdinaryWorkResume(blockedWork)).toBe(false);
	} finally {
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("distinguishes settled inherited channel origin from live channel deliveries and supervised recovery", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-owner-origin-auth-"));
	try {
		const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const turnOrigin = new RunTurnOrigin();
		let authorized = true;
		const foreground = {
			turnOrigin,
			abortSubmission: vi.fn(),
			abortRetry: vi.fn(),
			assertRunAuthorized: () => {
				if (!authorized) throw new Error("Foreground run authority is no longer active.");
				return undefined;
			},
		};
		const ownerChannel = new OwnerChannelSession(
			{
				prompt: async () => {},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => foreground,
			() => {},
			() => manager,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		const inherited = ownerChannelTurnOrigin({ channel: "tg", ref: "b-settled" });
		// Routine/wake run inheriting settled owner-channel origin without live keep/supervised authority passes.
		turnOrigin.begin([], inherited);
		expect(ownerChannel.assertForegroundRequestAuthorized()).toBeUndefined();

		// Supervised recovery enforces assertRunAuthorized even when opening origin came from history.
		authorized = false;
		expect(() => ownerChannel.assertForegroundRequestAuthorized()).toThrow(
			"Foreground run authority is no longer active.",
		);
		authorized = true;

		// Live owner-channel delivery decided in this run requires live channel custody in `runs`.
		const ownerPrompt = { role: "user" as const, content: "owner msg", timestamp: 2 };
		stampTurnOrigin(ownerPrompt, ownerChannelTurnOrigin({ channel: "tg", ref: "b-live" }));
		turnOrigin.begin([ownerPrompt], undefined);
		expect(() => ownerChannel.assertForegroundRequestAuthorized()).toThrow(
			"Owner channel authority is no longer active.",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("runs beforeContinue once and allows retry rounds after transcript mutation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-retry-before-start-"));
	try {
		const model = new ScriptedProvider().model("test-retry-model");
		const opening = { role: "user" as const, content: "Resume after usage reset", timestamp: 1 };
		const refusal: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Service unavailable",
			timestamp: 2,
		};
		let streamCalls = 0;
		const agent = new Agent({
			initialState: { model, messages: [opening, refusal] },
			getApiKey: () => "synthetic-key",
			streamFn: () => {
				streamCalls++;
				const attempt = streamCalls;
				const stream = new AssistantMessageEventStream();
				const msg: AssistantMessage =
					attempt === 1
						? {
								...refusal,
								errorMessage: "rate limit 429 retry-after 1ms",
								timestamp: 3,
							}
						: {
								...refusal,
								content: [{ type: "text", text: "Recovered after retry" }],
								stopReason: "stop",
								errorMessage: undefined,
								timestamp: 4,
							};
				queueMicrotask(() => {
					if (msg.stopReason === "error") stream.push({ type: "error", reason: "error", error: msg });
					else stream.push({ type: "done", reason: "stop", message: msg });
					stream.end(msg);
				});
				return stream;
			},
		});
		const foreground = new ForegroundRecoveryController({
			agent,
			runtimeAdmission: new RuntimeGenerationAdmission(),
			settingsManager: SettingsManager.inMemory({
				retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
				autonomy: { maxStallTurns: 4 },
			}),
			modelRegistry: ModelRegistry.inMemory(AuthStorage.inMemory()),
			failureCorpus: new FailureCorpusRecorder({ filePath: join(dir, "failures.jsonl") }),
			getContextWindow: () => model.contextWindow,
			emit: () => {},
			getInheritedOrigin: () => undefined,
			checkCompaction: async () => false,
			onSuccessfulAssistant: () => {},
			applyFailoverModel: () => undefined,
			prepareRun: async () => {},
			afterRun: async () => {},
		});
		agent.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant") {
				foreground.observeAssistant(event.message);
			}
		});
		let initialCondition = true;
		const beforeContinue = vi.fn(() => {
			if (!initialCondition) return false;
			initialCondition = false;
			agent.state.messages = [opening];
			return true;
		});
		await foreground.runAgentContinuation(undefined, undefined, beforeContinue);
		expect(beforeContinue).toHaveBeenCalledTimes(1);
		expect(streamCalls).toBe(2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("carries live owner-channel authorization into usage-reset wakes and skips revoked routed escalations", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-usage-reset-channel-auth-"));
	try {
		const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const model = new ScriptedProvider().model("sub-codex");
		const ownerMsg = { role: "user" as const, content: "from phone", timestamp: 10 };
		stampTurnOrigin(ownerMsg, ownerChannelTurnOrigin({ channel: "tg", ref: "b-reset" }));
		const ownerEntryId = manager.appendMessage(ownerMsg);
		manager.appendRequestSnapshot({
			requestId: "req-reset-1",
			reason: "initial",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [ownerEntryId],
		});
		const refusal: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Usage limit reached. Try again in 2 minutes.",
			timestamp: 20,
		};
		const refusalEntryId = manager.appendMessage(refusal);
		manager.appendProviderRequestTerminal("req-reset-1", "error", refusalEntryId);

		const ownerChannel = new OwnerChannelSession(
			{
				prompt: async (_text, promptOptions) => {
					promptOptions?.preflightResult?.(true);
				},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => foregroundRef,
			() => {},
			() => manager,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		let channelALive = true;
		let channelBLive = true;
		let acceptedA = false;
		let acceptedB = false;
		ownerChannel.deliver(
			"[Telegram]\nfrom phone",
			{ channel: "tg", ref: "b-reset", senderDigest: "sd-a" },
			() => channelALive,
			(ok) => {
				acceptedA = ok;
			},
		);
		ownerChannel.deliver(
			"[Slack]\ntake over",
			{ channel: "slack", ref: "b-takeover", senderDigest: "sd-b" },
			() => channelBLive,
			(ok) => {
				acceptedB = ok;
			},
		);
		expect(acceptedA).toBe(true);
		expect(acceptedB).toBe(true);

		let calls = 0;
		const agent = new Agent({
			initialState: { model, messages: [ownerMsg, refusal] },
			getApiKey: () => "k",
			streamFn: () => {
				calls++;
				const s = new AssistantMessageEventStream();
				const msg: AssistantMessage = {
					...refusal,
					content: [{ type: "text", text: "done" }],
					stopReason: "stop",
					errorMessage: undefined,
					timestamp: 30,
				};
				queueMicrotask(() => {
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
				return s;
			},
		});
		let foregroundRef!: ForegroundRecoveryController;
		const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
		foregroundRef = new ForegroundRecoveryController({
			agent,
			runtimeAdmission: new RuntimeGenerationAdmission(),
			settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, autonomy: { maxStallTurns: 4 } }),
			modelRegistry: registry,
			failureCorpus: new FailureCorpusRecorder({ filePath: join(dir, "failures.jsonl") }),
			getContextWindow: () => model.contextWindow,
			emit: () => {},
			getInheritedOrigin: () => undefined,
			isLiveOriginAuthorized: (origin) => ownerChannel.isOwnerChannelLive(origin),
			checkCompaction: async () => false,
			onSuccessfulAssistant: () => {},
			applyFailoverModel: () => undefined,
			prepareRun: async () => {},
			afterRun: async () => {},
		});
		const turns = new DurableCustomMessageTurnController({
			foreground: foregroundRef,
			goals: { beginExecution: () => {} },
			steering: () => agent,
			appendMessage: async () => {},
			claimCorrection: async () => undefined,
			flushOwnerItems: async () => {},
		});

		// Restored branch scans past request_snapshot / provider_request_terminal and arms wake that refuses revoked channel.
		channelALive = false;
		expect(ownerChannel.restoredRefusalAuthorization()?.()).toBe(false);
		let armedWake: (() => void) | undefined;
		let wakeNow = 25;
		let continueHook: (() => void) | undefined;
		const usageRegistry = {
			find: () => model,
			isUsingSubscription: () => true,
			getApiKeyAndHeaders: async () => ({
				ok: true as const,
				model,
				providerAccountKey: `${model.provider}#acct-1`,
				apiKey: "k",
			}),
		};
		const usage = new UsageResetResume({
			enabled: true,
			clock: {
				now: () => wakeNow,
				setTimeout: (cb) => {
					armedWake = cb;
					return 1 as never;
				},
				clearTimeout: () => {},
			},
			modelRegistry: usageRegistry,
			inRunRetryMaxMs: () => 0,
			modelExhaustion: () => undefined,
			transcript: { agent, sessionManager: manager },
			waitForIdle: async () => {},
			isDisposed: () => false,
			goals: () => ({ getState: () => undefined, resumeUsageLimitedGoal: () => false }),
			continueTurn: async (isCurrent, isAuthorized) => {
				try {
					return await turns.continueAfterErrors(isCurrent, undefined, isAuthorized);
				} finally {
					continueHook?.();
				}
			},
			captureRunScope: () => ownerChannel.captureRunScope(),
			restoredRefusalScope: (message) => ownerChannel.restoredRefusalScope(message),
			warn: () => {},
		});
		usage.restoreWait(undefined);
		expect(armedWake).toBeTypeOf("function");
		wakeNow = 200_000;
		let restoredWakeDone!: () => void;
		const restoredWakeSettled = new Promise<void>((resolve) => {
			restoredWakeDone = resolve;
		});
		continueHook = restoredWakeDone;
		armedWake!();
		await restoredWakeSettled;
		for (let i = 0; i < 10 && latestUsageWake(manager)?.stopAt !== refusal.timestamp; i++) await Promise.resolve();
		expect(latestUsageWake(manager)?.outcome).toBe("lapsed");
		expect(calls).toBe(0);

		// Live runStopped -> arm() preserves captureRunScope (switched to channel B when B takes over) across the alarm.
		const refusal2: AssistantMessage = {
			...refusal,
			errorMessage: "Quota exhausted. Try again in 2 minutes.",
			timestamp: 35,
		};
		const slackMsg = { role: "user" as const, content: "take over", timestamp: 32 };
		stampTurnOrigin(slackMsg, ownerChannelTurnOrigin({ channel: "slack", ref: "b-takeover" }));
		agent.state.messages = [ownerMsg, slackMsg, refusal2];
		manager.appendMessage(refusal2);
		armedWake = undefined;
		wakeNow = 35;
		channelALive = false;
		channelBLive = true;
		(foregroundRef as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = () => channelALive;
		foregroundRef.turnOrigin.begin([ownerMsg], undefined);
		foregroundRef.turnOrigin.begin([slackMsg], undefined);
		expect(ownerChannel.assertForegroundRequestAuthorized()).toBeUndefined();
		expect(
			isForegroundOriginAuthorized(
				foregroundRef.turnOrigin.live(),
				() => channelALive,
				(origin) => ownerChannel.isOwnerChannelLive(origin),
			),
		).toBe(true);
		const capturedAuth = ownerChannel.captureRunAuthorization();
		expect(capturedAuth?.()).toBe(true);
		channelBLive = false;
		expect(capturedAuth?.()).toBe(false);
		expect(() => ownerChannel.assertForegroundRequestAuthorized()).toThrow(
			"Owner channel authority is no longer active.",
		);
		expect(
			isForegroundOriginAuthorized(
				foregroundRef.turnOrigin.live(),
				() => true,
				(origin) => ownerChannel.isOwnerChannelLive(origin),
			),
		).toBe(false);
		channelBLive = true;
		usage.runStopped(refusal2, {
			reason: "billing_or_quota",
			retryable: false,
			shouldCompact: false,
			shouldRotateCredential: false,
			shouldFallback: false,
			message: refusal2.errorMessage ?? "",
			retryAfterMs: 120_000,
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(armedWake).toBeTypeOf("function");
		channelBLive = false;
		wakeNow = 200_000;
		let liveWakeDone!: () => void;
		const liveWakeSettled = new Promise<void>((resolve) => {
			liveWakeDone = resolve;
		});
		continueHook = liveWakeDone;
		armedWake!();
		await liveWakeSettled;
		for (let i = 0; i < 10 && latestUsageWake(manager)?.stopAt !== refusal2.timestamp; i++) await Promise.resolve();
		expect(latestUsageWake(manager)?.outcome).toBe("lapsed");
		expect(calls).toBe(0);

		// Owner-typed takeover mid-run clears remote-channel authorization capture and cannot be vetoed by channel A.
		const typedMsg = { role: "user" as const, content: "typed takeover", timestamp: 40 };
		stampOwnerInput(typedMsg, "prompt:takeover" as OwnerInputId);
		channelALive = false;
		(foregroundRef as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = () => channelALive;
		foregroundRef.turnOrigin.begin([ownerMsg], undefined);
		foregroundRef.turnOrigin.begin([typedMsg], undefined);
		expect(ownerChannel.captureRunAuthorization()).toBeUndefined();
		expect(ownerChannel.assertForegroundRequestAuthorized()).toBeUndefined();
		expect(
			isForegroundOriginAuthorized(
				foregroundRef.turnOrigin.live(),
				() => channelALive,
				(origin) => ownerChannel.isOwnerChannelLive(origin),
			),
		).toBe(true);

		// Cold restoredRefusalAuthorization crosses same-request before_agent_start extension context and follow-ons,
		// without crossing assistant boundaries into independent ambient extension/routine wakes.
		channelALive = true;
		const followBranch = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const followOpeningMsg = { role: "user" as const, content: "open follow", timestamp: 1 };
		stampTurnOrigin(followOpeningMsg, ownerChannelTurnOrigin({ channel: "tg", ref: "b-reset" }));
		const followOpeningId = followBranch.appendMessage(followOpeningMsg);
		followBranch.appendCustomMessageEntry("before_agent_start_note", "Same-request extension context", true);
		followBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 2,
		});
		const followChannel = new OwnerChannelSession(
			{
				prompt: async (_text, promptOptions) => {
					promptOptions?.preflightResult?.(true);
				},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => foregroundRef,
			() => {},
			() => followBranch,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		let acceptedFollow = false;
		followChannel.deliver(
			"[Telegram]\nopen follow",
			{ channel: "tg", ref: "b-reset", senderDigest: "sd-a" },
			() => channelALive,
			(ok) => {
				acceptedFollow = ok;
			},
		);
		expect(acceptedFollow).toBe(true);
		expect(followChannel.restoredRefusalAuthorization()?.()).toBe(true);
		followBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "text", text: "Working on it." }],
			usage: createEmptyUsage(),
			stopReason: "stop",
			timestamp: 3,
		});
		followBranch.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "continue", false, {
			sessionId: followBranch.getSessionId(),
			openingEntryId: followOpeningId,
			generation: 1,
			revision: 1,
		});
		followBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 4,
		});
		expect(followChannel.restoredRefusalAuthorization()?.()).toBe(true);
		channelALive = false;
		expect(followChannel.restoredRefusalAuthorization()?.()).toBe(false);
		channelALive = true;
		followBranch.appendCustomMessageEntry("claim_delivery", "Check unbacked claim", true);
		followBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 5,
		});
		expect(followChannel.restoredRefusalAuthorization()?.()).toBe(true);
		// Independent displayed extension wake after an earlier completed turn must NOT inherit owner-channel auth.
		followBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "text", text: "Claim fixed." }],
			usage: createEmptyUsage(),
			stopReason: "stop",
			timestamp: 6,
		});
		followBranch.appendCustomMessageEntry("ext_wake", "Independent extension wake", true);
		followBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 7,
		});
		expect(followChannel.restoredRefusalAuthorization()).toBeUndefined();
		followBranch.appendCustomMessageEntry("claim_delivery", "Claim on independent ext wake", true);
		followBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 8,
		});
		expect(followChannel.restoredRefusalAuthorization()).toBeUndefined();
		followBranch.appendCustomMessageEntry("routine_wake", "Ambient routine", false);
		followBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 9,
		});
		followBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: {} }],
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			timestamp: 9.1,
		});
		followBranch.appendMessage({
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 9.2,
		});
		followBranch.appendCustomMessageEntry("ext_steer", "Mid-run extension steer after tool", true);
		followBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 9.3,
		});
		// Active post-tool extension steer still belongs to the enclosing owner-channel request.
		const postToolBranch = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const ptOpeningMsg = { role: "user" as const, content: "open post-tool", timestamp: 1 };
		stampTurnOrigin(ptOpeningMsg, ownerChannelTurnOrigin({ channel: "tg", ref: "b-reset" }));
		postToolBranch.appendMessage(ptOpeningMsg);
		postToolBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "toolCall", id: "tc-pt", name: "read", arguments: {} }],
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			timestamp: 2,
		});
		postToolBranch.appendMessage({
			role: "toolResult",
			toolCallId: "tc-pt",
			toolName: "read",
			content: [{ type: "text", text: "tool output" }],
			isError: false,
			timestamp: 3,
		});
		postToolBranch.appendCustomMessageEntry("ext_steer", "Steered mid-run context", true);
		postToolBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 4,
		});
		const postToolChannel = new OwnerChannelSession(
			{
				prompt: async (_text, promptOptions) => {
					promptOptions?.preflightResult?.(true);
				},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => foregroundRef,
			() => {},
			() => postToolBranch,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		postToolChannel.deliver(
			"[Telegram]\nopen post-tool",
			{ channel: "tg", ref: "b-reset", senderDigest: "sd-a" },
			() => channelALive,
			() => {},
		);
		channelALive = true;
		expect(postToolChannel.restoredRefusalAuthorization()?.()).toBe(true);
		channelALive = false;
		expect(postToolChannel.restoredRefusalAuthorization()?.()).toBe(false);
		expect(followChannel.restoredRefusalAuthorization()).toBeUndefined();
		// Test activeRequestOwnerChannel, lifecycle round-trip for requestOwnerChannel, and correlated cold restoration.
		const snapBranch = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		snapBranch.appendMessage({ role: "user" as const, content: "earlier question", timestamp: 0.5 });
		snapBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "text", text: "Earlier normal answer" }],
			usage: createEmptyUsage(),
			stopReason: "stop",
			timestamp: 0.6,
		});
		const snapOpen = { role: "user" as const, content: "open snap", timestamp: 1 };
		const expectedSnapOrigin = ownerChannelTurnOrigin({ channel: "tg", ref: "b-reset" });
		stampTurnOrigin(snapOpen, expectedSnapOrigin);
		snapBranch.appendMessage(snapOpen);
		snapBranch.appendCustomMessageEntry("claim_delivery", "Claim before tool", true);
		snapBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "toolCall", id: "tc-c", name: "read", arguments: {} }],
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			timestamp: 2,
		});
		snapBranch.appendMessage({
			role: "toolResult",
			toolCallId: "tc-c",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3,
		});
		snapBranch.appendCustomMessageEntry("ext_steer", "Steered inside claim correction", true);
		const legacySnapId = snapBranch.appendRequestSnapshot({
			requestId: "req-snap-legacy",
			reason: "initial",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
		});
		const legacySnapEntry = snapBranch.getBranch().find((entry) => entry.id === legacySnapId)!;
		expect(legacySnapEntry.type).toBe("request_snapshot");
		if (legacySnapEntry.type === "request_snapshot") {
			expect(decodeSessionLifecycleEntry(JSON.parse(encodeSessionLifecycleEntry(legacySnapEntry)))).toEqual(
				legacySnapEntry,
			);
			expect(() =>
				decodeSessionLifecycleEntry({
					...legacySnapEntry,
					requestOwnerChannel: { channel: "tg", ref: "b-reset", extra: true },
				}),
			).toThrow(/unknown field/);
			expect(() =>
				decodeSessionLifecycleEntry({
					...legacySnapEntry,
					requestOwnerChannel: { channel: "", ref: "b-reset" },
				}),
			).toThrow(/requestOwnerChannel\.channel/);
			const typedGovEncoded = encodeSessionLifecycleEntry({
				...legacySnapEntry,
				requestOwnerChannel: "none",
				requestGoverningOrigin: "owner-typed",
			});
			expect(decodeSessionLifecycleEntry(JSON.parse(typedGovEncoded))).toMatchObject({
				requestOwnerChannel: "none",
				requestGoverningOrigin: "owner-typed",
			});
			const noneGovEncoded = encodeSessionLifecycleEntry({
				...legacySnapEntry,
				requestOwnerChannel: "none",
				requestGoverningOrigin: "none",
			});
			expect(decodeSessionLifecycleEntry(JSON.parse(noneGovEncoded))).toMatchObject({
				requestOwnerChannel: "none",
				requestGoverningOrigin: "none",
			});
			expect(() =>
				decodeSessionLifecycleEntry({
					...legacySnapEntry,
					requestOwnerChannel: "none",
					requestGoverningOrigin: "owner-channel",
				}),
			).toThrow(/requestGoverningOrigin/);
		}
		const ownerSnapId = snapBranch.appendRequestSnapshot({
			requestId: "req-snap-owner",
			reason: "initial",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: { channel: "tg", ref: "b-reset" },
		});
		const ownerSnapEntry = snapBranch.getBranch().find((entry) => entry.id === ownerSnapId)!;
		if (ownerSnapEntry.type === "request_snapshot") {
			expect(decodeSessionLifecycleEntry(JSON.parse(encodeSessionLifecycleEntry(ownerSnapEntry)))).toEqual(
				ownerSnapEntry,
			);
		}
		const snapRefusal: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 4,
		};
		const snapRefusalId = snapBranch.appendMessage(snapRefusal);
		snapBranch.appendProviderRequestTerminal("req-snap-owner", "error", snapRefusalId);
		snapBranch.appendRequestSnapshot({
			requestId: "req-snap-interrupted",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		snapBranch.appendProviderRequestTerminal("req-snap-interrupted", "interrupted");
		snapBranch.appendCustomEntry(USAGE_WAKE_CUSTOM_TYPE, {
			version: 1,
			outcome: "resumed",
			stopAt: 3.5,
			at: 3.9,
			failures: 0,
		});
		const snapChannel = new OwnerChannelSession(
			{
				prompt: async (_text, promptOptions) => {
					promptOptions?.preflightResult?.(true);
				},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => foregroundRef,
			() => {},
			() => snapBranch,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		channelALive = true;
		let snapAccepted = false;
		snapChannel.deliver(
			"[Telegram]\nopen snap",
			{ channel: "tg", ref: "b-reset", senderDigest: "sd-a" },
			() => channelALive,
			(accepted) => {
				snapAccepted = accepted;
			},
		);
		expect(snapAccepted).toBe(true);
		const restoredOwnerScope = snapChannel.restoredRefusalScope(snapRefusal);
		expect(restoredOwnerScope?.origin).toEqual(expectedSnapOrigin);
		expect(restoredOwnerScope?.isAuthorized?.()).toBe(true);
		expect(snapChannel.restoredRefusalAuthorization()?.()).toBe(true);
		channelALive = false;
		expect(restoredOwnerScope?.isAuthorized?.()).toBe(false);
		expect(snapChannel.restoredRefusalAuthorization()?.()).toBe(false);
		snapBranch.appendRequestSnapshot({
			requestId: "req-snap-none",
			reason: "initial",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const noneRefusal: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 5,
		};
		const noneRefusalId = snapBranch.appendMessage(noneRefusal);
		snapBranch.appendProviderRequestTerminal("req-snap-none", "error", noneRefusalId);
		expect(snapChannel.restoredRefusalScope(noneRefusal)).toBeUndefined();
		expect(snapChannel.restoredRefusalAuthorization()).toBeUndefined();
		const leakCheckBranch = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		leakCheckBranch.appendMessage({ role: "user", content: "earlier turn", timestamp: 5.5 });
		leakCheckBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "text", text: "Earlier done" }],
			usage: createEmptyUsage(),
			stopReason: "stop",
			timestamp: 5.8,
		});
		leakCheckBranch.appendCustomMessageEntry("ext_wake", "Unrelated extension wake", true);
		leakCheckBranch.appendRequestSnapshot({
			requestId: "req-prior-int",
			reason: "initial",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: { channel: "tg", ref: "b-reset" },
		});
		leakCheckBranch.appendProviderRequestTerminal("req-prior-int", "interrupted");
		leakCheckBranch.appendCustomEntry("meta_only", { note: "suffix metadata without message boundary" });
		const typedRefusal: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 7,
		};
		leakCheckBranch.appendMessage(typedRefusal);
		const leakChannel = new OwnerChannelSession(
			{
				prompt: async () => {},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => foregroundRef,
			() => {},
			() => leakCheckBranch,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		expect(leakChannel.restoredRefusalScope(typedRefusal)).toBeUndefined();

		// activeRequestOwnerChannel tracks direct channel, B takeover, owner-typed takeover, inherited scope, and ambient runs.
		(foregroundRef as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = () => true;
		foregroundRef.turnOrigin.begin([ownerMsg], undefined);
		expect(ownerChannel.activeRequestOwnerChannel()).toEqual({ channel: "tg", ref: "b-reset" });
		expect(ownerChannel.activeRequestSnapshotScope()).toEqual({
			requestOwnerChannel: { channel: "tg", ref: "b-reset" },
		});
		foregroundRef.turnOrigin.begin([slackMsg], undefined);
		expect(ownerChannel.activeRequestOwnerChannel()).toEqual({ channel: "slack", ref: "b-takeover" });
		foregroundRef.turnOrigin.begin([typedMsg], undefined);
		expect(ownerChannel.activeRequestOwnerChannel()).toBe("none");
		expect(ownerChannel.activeRequestSnapshotScope()).toEqual({
			requestOwnerChannel: "none",
			requestGoverningOrigin: "owner-typed",
		});
		expect(ownerChannel.captureRunScope()).toEqual({ origin: { v: 1, k: "owner-typed" } });
		expect(ownerChannel.captureRunAuthorization()).toBeUndefined();
		(foregroundRef as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = undefined;
		foregroundRef.turnOrigin.begin([], { v: 1, k: "owner-typed" }, true);
		expect(ownerChannel.activeRequestSnapshotScope()).toEqual({
			requestOwnerChannel: "none",
			requestGoverningOrigin: "owner-typed",
		});
		expect(ownerChannel.captureRunScope()).toEqual({ origin: { v: 1, k: "owner-typed" } });
		foregroundRef.turnOrigin.note({
			role: "custom",
			customType: "ui_steer_note",
			content: "Displayed steer",
			display: true,
			timestamp: 30,
		});
		foregroundRef.turnOrigin.note({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "toolCall", id: "tc-inh", name: "read", arguments: {} }],
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			timestamp: 31,
		});
		foregroundRef.turnOrigin.note({
			role: "toolResult",
			toolCallId: "tc-inh",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 32,
		});
		expect(ownerChannel.activeRequestSnapshotScope()).toEqual({
			requestOwnerChannel: "none",
			requestGoverningOrigin: "owner-typed",
		});
		expect(ownerChannel.captureRunScope()).toEqual({ origin: { v: 1, k: "owner-typed" } });
		foregroundRef.turnOrigin.begin([], { v: 1, k: "owner-typed" });
		expect(ownerChannel.activeRequestSnapshotScope()).toEqual({
			requestOwnerChannel: "none",
			requestGoverningOrigin: "none",
		});
		expect(ownerChannel.captureRunScope()).toBeUndefined();
		(foregroundRef as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = () => true;
		foregroundRef.turnOrigin.begin([], ownerChannelTurnOrigin({ channel: "tg", ref: "b-reset" }));
		expect(ownerChannel.activeRequestOwnerChannel()).toEqual({ channel: "tg", ref: "b-reset" });
		(foregroundRef as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = undefined;
		expect(ownerChannel.activeRequestOwnerChannel()).toBe("none");
		expect(ownerChannel.activeRequestSnapshotScope()).toEqual({
			requestOwnerChannel: "none",
			requestGoverningOrigin: "none",
		});
		foregroundRef.turnOrigin.end();

		// resolvePostflightScope binds claim correction to the latest deciding authority in the turn window.
		const pfBranch = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const pfOpenId = pfBranch.appendMessage(snapOpen);
		expect(pfOpenId).toBeTruthy();
		agent.state.messages = [snapOpen];
		pfBranch.appendMessage(slackMsg);
		channelALive = false;
		channelBLive = true;
		const pfChannel = new OwnerChannelSession(
			{
				prompt: async (_text, promptOptions) => {
					promptOptions?.preflightResult?.(true);
				},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => foregroundRef,
			() => {},
			() => pfBranch,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		pfChannel.deliver(
			"[Slack]\ntake over",
			{ channel: "slack", ref: "b-takeover", senderDigest: "sd-b" },
			() => channelBLive,
			() => {},
		);
		const decidingScope = pfChannel.resolvePostflightScope(snapOpen, { isAuthorized: () => channelALive });
		expect(decidingScope?.origin?.k).toBe("owner-channel");
		expect(decidingScope?.isAuthorized?.()).toBe(true);
		channelBLive = false;
		expect(decidingScope?.isAuthorized?.()).toBe(false);
		expect(pfChannel.resolvePostflightScope(snapOpen, { isAuthorized: () => true })?.isAuthorized?.()).toBe(false);
		pfBranch.appendMessage(typedMsg);
		expect(pfChannel.resolvePostflightScope(snapOpen, { isAuthorized: () => true })).toBeUndefined();

		channelALive = true;
		postToolBranch.appendCustomMessageEntry("claim_delivery", "Claim after post-tool ext steer", true);
		postToolBranch.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted",
			timestamp: 5,
		});
		expect(postToolChannel.restoredRefusalAuthorization()?.()).toBe(true);
		expect(followChannel.restoredRefusalAuthorization()).toBeUndefined();

		// ModelRouterController forwards isAuthorized through metered-move refusal fallback, skips revoked escalation,
		// and preserves deciding Channel B authorization across validation escalation handoff even if Channel A lapses.
		let channelLive = true;
		let escalateMode: "manual-revoke" | "takeover-live" | "takeover-revoke" = "manual-revoke";
		const routedModel = new ScriptedProvider().model("routed-metered");
		let router!: ModelRouterController;
		const runAgentContinuation = vi.fn(async (_sig?: AbortSignal, isAuthorized?: () => boolean) => {
			expect(isAuthorized?.()).toBe(true);
		});
		const runAgentPrompt = vi.fn(async (_msgs, _sig, _onDisp, isAuthorized?: () => boolean) => {
			if (escalateMode === "manual-revoke") {
				expect(isAuthorized?.()).toBe(true);
				channelLive = false;
				expect(isAuthorized?.()).toBe(false);
				(router as unknown as { _modelRouterEscalationRequested: boolean })._modelRouterEscalationRequested = true;
				return;
			}
			channelALive = true;
			channelBLive = true;
			(foregroundRef as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = () => channelALive;
			foregroundRef.turnOrigin.begin([ownerMsg], undefined);
			foregroundRef.turnOrigin.begin([slackMsg], undefined);
			channelALive = false;
			if (escalateMode === "takeover-revoke") channelBLive = false;
			// Commit buffered prompt so escalation takes the canonical runAgentContinuation retry path.
			expect(router.captureSessionMessage(ownerMsg)).toBe(true);
			router.commitSessionBuffer("all");
			router.requestValidationFailureEscalation();
			foregroundRef.turnOrigin.end();
			(foregroundRef as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = undefined;
		});
		router = new ModelRouterController({
			getAgent: () => agent,
			getModel: () => model,
			getSettingsManager: () => SettingsManager.inMemory() as never,
			getSessionManager: () => manager,
			getModelRegistry: () => registry,
			isModelExhausted: () => false,
			getFailoverStatus: () => ({ failed: [], unavailable: [] }) as never,
			getAgentDir: () => dir,
			getReflectionSignal: () => new AbortController().signal,
			getBaseSystemPrompt: () => "",
			captureRunAuthorization: () => ownerChannel.captureRunAuthorization(),
			runAgentPrompt,
			runAgentContinuation,
			buildSystemPromptForToolNames: () => "",
			noteRoutedToolOmissions: () => {},
			refreshCurrentModelFromRegistry: () => {},
			runIsolatedCompletion: vi.fn(),
			addSpawnedUsage: () => undefined,
			emit: () => {},
			emitAutonomyTelemetry: () => {},
			resolveLaneModel: () => undefined,
			getToolProbeVerdict: () => undefined,
			getCandidatePool: () => ({ models: [routedModel, model], unavailable: [] }) as never,
			isUsingSubscription: () => false,
			appendSessionMessageBatch: vi.fn((batch: readonly unknown[]) => batch.map((_, idx) => `buf-${idx}`)),
		});
		router.admitMoves(() => false);
		await router.runRoutedTurn(
			[ownerMsg],
			routedModel,
			undefined,
			false,
			false,
			undefined,
			undefined,
			() => channelLive,
		);
		expect(runAgentPrompt).toHaveBeenCalledTimes(1);

		channelLive = true;
		router.admitMoves(() => true);
		const cheapDecision: RouteDecision = {
			tier: "cheap",
			risk: "read-only",
			confidence: 1,
			reasonCode: "cheap_read_only",
			reasons: ["read only"],
			model: `${routedModel.provider}/${routedModel.id}`,
		};
		await router.runRoutedTurn(
			[ownerMsg],
			routedModel,
			cheapDecision,
			false,
			false,
			undefined,
			undefined,
			() => channelLive,
		);
		expect(runAgentPrompt).toHaveBeenCalledTimes(2);
		expect(runAgentContinuation).toHaveBeenCalledTimes(0);

		escalateMode = "takeover-live";
		await router.runRoutedTurn(
			[ownerMsg],
			routedModel,
			cheapDecision,
			false,
			false,
			undefined,
			undefined,
			() => channelALive,
		);
		expect(runAgentPrompt).toHaveBeenCalledTimes(3);
		expect(runAgentContinuation).toHaveBeenCalledTimes(1);

		escalateMode = "takeover-revoke";
		await router.runRoutedTurn(
			[ownerMsg],
			routedModel,
			cheapDecision,
			false,
			false,
			undefined,
			undefined,
			() => channelALive,
		);
		expect(runAgentPrompt).toHaveBeenCalledTimes(4);
		expect(runAgentContinuation).toHaveBeenCalledTimes(1);

		// DurableCustomMessageTurnController.finishTurn guards fresh claim_delivery and persisted replay via resolvePostflightScope.
		const pfTurnMgr = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const pfTurnOpenIds = new WeakMap<object, string>();
		const origGetEntryId = pfTurnMgr.getMessageEntryId.bind(pfTurnMgr);
		pfTurnMgr.getMessageEntryId = ((msg) =>
			pfTurnOpenIds.get(msg) ?? origGetEntryId(msg)) as typeof pfTurnMgr.getMessageEntryId;
		const pfTurnAgent = new Agent({
			initialState: { model, messages: [] },
			getApiKey: () => "k",
		});
		let pfChannelBLive = true;
		const pfChannelBOrigin = ownerChannelTurnOrigin({ channel: "slack", ref: "b-turn-takeover" });
		let pfStage: "fresh-live" | "fresh-revoked" | "replay-revoked" | "replay-live" = "fresh-live";
		const pfPromptCalls: Array<{ isAuthorized?: () => boolean; inheritedOrigin?: unknown }> = [];
		const pfReplayCalls: Array<{ isAuthorized?: () => boolean; inheritedOrigin?: unknown }> = [];
		let pfOpeningId = "";
		let persistedClaimMsg: ReturnType<typeof Object.assign> | undefined;
		const pfChannelObj = new OwnerChannelSession(
			{
				prompt: async (_text, promptOptions) => {
					promptOptions?.preflightResult?.(true);
				},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => foregroundRef,
			() => {},
			() => pfTurnMgr,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		let pfChannelAccepted = false;
		pfChannelObj.deliver(
			"[Slack]\nturn takeover",
			{ channel: "slack", ref: "b-turn-takeover", senderDigest: "sd-pf-b" },
			() => pfChannelBLive,
			(accepted) => {
				pfChannelAccepted = accepted;
			},
		);
		expect(pfChannelAccepted).toBe(true);
		const pfDurableTurns = new DurableCustomMessageTurnController({
			foreground: {
				subscribeActivity: () => () => {},
				getTranscriptTail: () => persistedClaimMsg,
				runCommittedPrompt: async (
					msg: object,
					_lease: unknown,
					_sig: AbortSignal | undefined,
					isAuthorized: (() => boolean) | undefined,
					inheritedOrigin: unknown,
				) => {
					if (pfTurnOpenIds.get(msg) !== pfOpeningId) {
						pfReplayCalls.push({ isAuthorized, inheritedOrigin });
						return;
					}
					const bMsg = { role: "user" as const, content: "B took over turn", timestamp: 20 };
					stampTurnOrigin(bMsg, pfChannelBOrigin);
					pfTurnMgr.appendMessage(bMsg);
					if (pfStage === "replay-revoked" || pfStage === "replay-live") {
						persistedClaimMsg = {
							role: "custom" as const,
							customType: "claim_delivery",
							content: "Persisted claim",
							display: true,
							details: { openingEntryId: pfOpeningId },
							timestamp: 21,
						};
						const replayId = pfTurnMgr.appendCustomMessageEntry("claim_delivery", "Persisted claim", true, {
							openingEntryId: pfOpeningId,
						});
						pfTurnOpenIds.set(persistedClaimMsg, replayId);
						pfChannelBLive = pfStage === "replay-live";
						return;
					}
					pfTurnMgr.appendMessage({
						role: "assistant",
						api: model.api,
						provider: model.provider,
						model: model.id,
						content: [{ type: "text", text: "Claiming done" }],
						usage: createEmptyUsage(),
						stopReason: "stop",
						timestamp: 21,
					});
				},
				runAgentPrompt: async (
					_msg: unknown,
					_lease: unknown,
					_sig: AbortSignal | undefined,
					_onDisp: unknown,
					isAuthorized: (() => boolean) | undefined,
					inheritedOrigin: unknown,
				) => {
					pfPromptCalls.push({ isAuthorized, inheritedOrigin });
				},
			} as never,
			parentInput: {
				getSessionManager: () => pfTurnMgr,
				getAgent: () => pfTurnAgent,
				prepareHistory: () => {},
				warn: () => {},
				holdLateWork: () => {},
			},
			goals: { beginExecution: () => {} },
			steering: () => pfTurnAgent,
			appendMessage: async (msg) => {
				pfOpeningId = pfTurnMgr.appendCustomMessageEntry(msg.customType, msg.content, msg.display, msg.details);
				pfTurnOpenIds.set(msg, pfOpeningId);
			},
			claimCorrection: async () => {
				if (pfStage === "fresh-revoked") pfChannelBLive = false;
				return "Verify unverified claims.";
			},
			flushOwnerItems: async () => {},
			resolvePostflightScope: (opening) => pfChannelObj.resolvePostflightScope(opening),
		});
		const leaseCtrl = new AbortController();
		const lease = { epoch: 1, signal: leaseCtrl.signal } as never;

		pfStage = "fresh-live";
		pfChannelBLive = true;
		await (await pfDurableTurns.start({ customType: "worker_handoff", content: "Finished", display: true }, lease))
			.completion;
		expect(pfPromptCalls).toHaveLength(1);
		expect(pfPromptCalls[0]?.inheritedOrigin).toEqual(pfChannelBOrigin);
		expect(pfPromptCalls[0]?.isAuthorized?.()).toBe(true);

		pfStage = "fresh-revoked";
		pfChannelBLive = true;
		await (await pfDurableTurns.start({ customType: "worker_handoff", content: "Finished 2", display: true }, lease))
			.completion;
		expect(pfPromptCalls).toHaveLength(1);

		pfStage = "replay-revoked";
		await (await pfDurableTurns.start({ customType: "worker_handoff", content: "Replay 1", display: true }, lease))
			.completion;
		expect(pfReplayCalls).toHaveLength(0);

		pfStage = "replay-live";
		await (await pfDurableTurns.start({ customType: "worker_handoff", content: "Replay 2", display: true }, lease))
			.completion;
		expect(pfReplayCalls).toHaveLength(1);
		expect(pfReplayCalls[0]?.inheritedOrigin).toEqual(pfChannelBOrigin);
		expect(pfReplayCalls[0]?.isAuthorized?.()).toBe(true);

		// UsageResetResume preserves Channel A's predicate AND TurnOriginRecord across live runStopped + cold restoreWait past approval B.
		const resetScopeMgr = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const originA = ownerChannelTurnOrigin({ channel: "tg", ref: "a-usage-scope" });
		const originAprB = ownerChannelTurnOrigin({ channel: "slack", ref: "b-apr-scope" });
		const resetAOpening = { role: "user" as const, content: "Recover work A", timestamp: 100 };
		stampOwnerInput(resetAOpening, "channel:tg:a-usage" as OwnerInputId);
		stampTurnOrigin(resetAOpening, originA);
		resetScopeMgr.appendMessage(resetAOpening);
		const resetBApproval = { role: "user" as const, content: "Approval B", timestamp: 101 };
		stampOwnerInput(resetBApproval, "extension:b-apr" as OwnerInputId);
		stampTurnOrigin(resetBApproval, originAprB);
		resetScopeMgr.appendMessage(resetBApproval);
		resetScopeMgr.appendRequestSnapshot({
			requestId: "req-a-sub",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: { channel: "tg", ref: "a-usage-scope" },
		});
		const subRefusal: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason: "error",
			errorMessage: "Quota exhausted. Try again in 2 minutes.",
			timestamp: 102,
		};
		const subRefusalId = resetScopeMgr.appendMessage(subRefusal);
		resetScopeMgr.appendProviderRequestTerminal("req-a-sub", "error", subRefusalId);
		const scopeAgent = new Agent({
			initialState: { model, messages: [resetAOpening, resetBApproval, subRefusal] },
			getApiKey: () => "k",
		});
		let scopeALive = true;
		let scopeBLive = true;
		const scopeFg = new ForegroundRecoveryController({
			agent: scopeAgent,
			runtimeAdmission: new RuntimeGenerationAdmission(),
			settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, autonomy: { maxStallTurns: 4 } }),
			modelRegistry: registry,
			failureCorpus: new FailureCorpusRecorder({ filePath: join(dir, "failures-scope.jsonl") }),
			getContextWindow: () => model.contextWindow,
			emit: () => {},
			getInheritedOrigin: () => originAprB,
			checkCompaction: async () => false,
			onSuccessfulAssistant: () => {},
			applyFailoverModel: () => undefined,
			prepareRun: async () => {},
			afterRun: async () => {},
		});
		const scopeChannel = new OwnerChannelSession(
			{
				prompt: async (_text, promptOptions) => {
					promptOptions?.preflightResult?.(true);
				},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => scopeFg,
			() => {},
			() => resetScopeMgr,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		let scopeAAccepted = false;
		let scopeBAccepted = false;
		scopeChannel.deliver(
			"[Telegram]\na",
			{ channel: "tg", ref: "a-usage-scope", senderDigest: "sd-sa" },
			() => scopeALive,
			(accepted) => {
				scopeAAccepted = accepted;
			},
		);
		scopeChannel.deliver(
			"[Slack]\nb",
			{ channel: "slack", ref: "b-apr-scope", senderDigest: "sd-sb" },
			() => scopeBLive,
			(accepted) => {
				scopeBAccepted = accepted;
			},
		);
		expect(scopeAAccepted).toBe(true);
		expect(scopeBAccepted).toBe(true);
		scopeBLive = false;
		const continuedOrigins: Array<{ isAuthorized?: () => boolean; inheritedOrigin?: TurnOriginRecord }> = [];
		let scopeWakeCb: (() => void) | undefined;
		let scopeClock = 102;
		const liveUsage = new UsageResetResume({
			enabled: true,
			clock: {
				now: () => scopeClock,
				setTimeout: (cb) => {
					scopeWakeCb = cb;
					return 1 as never;
				},
				clearTimeout: () => {},
			},
			modelRegistry: usageRegistry,
			inRunRetryMaxMs: () => 0,
			modelExhaustion: () => undefined,
			transcript: { agent: scopeAgent, sessionManager: resetScopeMgr },
			waitForIdle: async () => {},
			isDisposed: () => false,
			goals: () => ({ getState: () => undefined, resumeUsageLimitedGoal: () => false }),
			continueTurn: async (isCurrent, isAuthorized, inheritedOrigin) => {
				expect(isCurrent()).toBe(true);
				continuedOrigins.push({ isAuthorized, inheritedOrigin });
				return true;
			},
			captureRunScope: () => scopeChannel.captureRunScope(),
			restoredRefusalScope: (r) => scopeChannel.restoredRefusalScope(r),
			warn: () => {},
		});
		(scopeFg as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = () => scopeALive;
		scopeFg.turnOrigin.begin([], originA);
		liveUsage.runStopped(subRefusal, {
			reason: "billing_or_quota",
			retryAfterMs: 120_000,
			retryable: false,
			shouldCompact: false,
			shouldRotateCredential: false,
			shouldFallback: false,
			message: subRefusal.errorMessage ?? "",
		});
		scopeFg.turnOrigin.end();
		(scopeFg as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = undefined;
		for (let i = 0; i < 10 && !scopeWakeCb; i++) await Promise.resolve();
		expect(scopeWakeCb).toBeTypeOf("function");
		scopeClock = 200_000;
		scopeWakeCb!();
		for (let i = 0; i < 10 && continuedOrigins.length < 1; i++) await Promise.resolve();
		expect(continuedOrigins[0]?.inheritedOrigin).toEqual(originA);
		expect(continuedOrigins[0]?.isAuthorized?.()).toBe(true);
		scopeALive = false;
		expect(continuedOrigins[0]?.isAuthorized?.()).toBe(false);
		scopeALive = true;

		resetScopeMgr.appendRequestSnapshot({
			requestId: "req-a-sub-cold",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: { channel: "tg", ref: "a-usage-scope" },
		});
		const correlatedRefusal: AssistantMessage = { ...subRefusal, timestamp: 105 };
		const correlatedRefusalId = resetScopeMgr.appendMessage(correlatedRefusal);
		resetScopeMgr.appendProviderRequestTerminal("req-a-sub-cold", "error", correlatedRefusalId);
		resetScopeMgr.appendRequestSnapshot({
			requestId: "req-a-sub-int",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		resetScopeMgr.appendProviderRequestTerminal("req-a-sub-int", "interrupted");
		resetScopeMgr.appendCustomEntry(USAGE_WAKE_CUSTOM_TYPE, {
			version: 1,
			outcome: "resumed",
			stopAt: 102,
			at: 103,
			failures: 0,
		});
		scopeAgent.state.messages = [resetAOpening, resetBApproval, subRefusal, correlatedRefusal];
		scopeWakeCb = undefined;
		scopeClock = 106;
		const coldUsage = new UsageResetResume({
			enabled: true,
			clock: {
				now: () => scopeClock,
				setTimeout: (cb) => {
					scopeWakeCb = cb;
					return 1 as never;
				},
				clearTimeout: () => {},
			},
			modelRegistry: usageRegistry,
			inRunRetryMaxMs: () => 0,
			modelExhaustion: () => undefined,
			transcript: { agent: scopeAgent, sessionManager: resetScopeMgr },
			waitForIdle: async () => {},
			isDisposed: () => false,
			goals: () => ({ getState: () => undefined, resumeUsageLimitedGoal: () => false }),
			continueTurn: async (isCurrent, isAuthorized, inheritedOrigin) => {
				expect(isCurrent()).toBe(true);
				continuedOrigins.push({ isAuthorized, inheritedOrigin });
				return true;
			},
			captureRunScope: () => scopeChannel.captureRunScope(),
			restoredRefusalScope: (r) => scopeChannel.restoredRefusalScope(r),
			warn: () => {},
		});
		coldUsage.restoreWait(undefined);
		expect(scopeWakeCb).toBeTypeOf("function");
		scopeClock = 300_000;
		scopeWakeCb!();
		for (let i = 0; i < 10 && continuedOrigins.length < 2; i++) await Promise.resolve();
		expect(continuedOrigins[1]?.inheritedOrigin).toEqual(originA);
		expect(continuedOrigins[1]?.isAuthorized?.()).toBe(true);
		scopeALive = false;
		expect(continuedOrigins[1]?.isAuthorized?.()).toBe(false);
		scopeALive = true;

		// Typed governing origin across live usage-reset retains { k: "owner-typed" } and stamps "none" past approval B.
		const subRefusalTyped: AssistantMessage = { ...subRefusal, timestamp: 200 };
		scopeAgent.state.messages = [resetAOpening, resetBApproval, subRefusalTyped];
		scopeWakeCb = undefined;
		scopeClock = 200;
		let typedLive = true;
		(scopeFg as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = () => typedLive;
		scopeFg.turnOrigin.begin([], { v: 1, k: "owner-typed" });
		liveUsage.runStopped(subRefusalTyped, {
			reason: "billing_or_quota",
			retryAfterMs: 120_000,
			retryable: false,
			shouldCompact: false,
			shouldRotateCredential: false,
			shouldFallback: false,
			message: subRefusalTyped.errorMessage ?? "",
		});
		scopeFg.turnOrigin.end();
		(scopeFg as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = undefined;
		for (let i = 0; i < 10 && !scopeWakeCb; i++) await Promise.resolve();
		expect(scopeWakeCb).toBeTypeOf("function");
		scopeClock = 400_000;
		scopeWakeCb!();
		for (let i = 0; i < 10 && continuedOrigins.length < 3; i++) await Promise.resolve();
		expect(continuedOrigins[2]?.inheritedOrigin).toEqual({ v: 1, k: "owner-typed" });
		expect(continuedOrigins[2]?.isAuthorized?.()).toBe(true);
		typedLive = false;
		expect(continuedOrigins[2]?.isAuthorized?.()).toBe(false);
		(scopeFg as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized =
			continuedOrigins[2]?.isAuthorized;
		scopeFg.turnOrigin.begin([], continuedOrigins[2]?.inheritedOrigin);
		expect(scopeChannel.activeRequestOwnerChannel()).toBe("none");
		scopeFg.turnOrigin.end();
		(scopeFg as unknown as { activeRunAuthorized?: () => boolean }).activeRunAuthorized = undefined;

		// End-to-end cold restoreWait + real ForegroundRecoveryController + DurableCustomMessageTurnController for typed work past approval B.
		const typedColdMgr = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const typedColdOpen = { role: "user" as const, content: "Typed ordinary work", timestamp: 210 };
		stampOwnerInput(typedColdOpen, "prompt:typed-cold" as OwnerInputId);
		stampTurnOrigin(typedColdOpen, { v: 1, k: "owner-typed" });
		const typedColdOpenId = typedColdMgr.appendMessage(typedColdOpen);
		const typedColdAprB = { role: "user" as const, content: "Approval B", timestamp: 211 };
		stampOwnerInput(typedColdAprB, "extension:b-apr-cold" as OwnerInputId);
		stampTurnOrigin(typedColdAprB, originAprB);
		typedColdMgr.appendMessage(typedColdAprB);
		typedColdMgr.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "continue typed work", false, {
			sessionId: typedColdMgr.getSessionId(),
			openingEntryId: typedColdOpenId,
			generation: 1,
			revision: 1,
		});
		typedColdMgr.appendRequestSnapshot({
			requestId: "req-typed-cold",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const typedColdRefusal: AssistantMessage = { ...subRefusal, timestamp: 212 };
		const typedColdRefusalId = typedColdMgr.appendMessage(typedColdRefusal);
		typedColdMgr.appendProviderRequestTerminal("req-typed-cold", "error", typedColdRefusalId);

		const observedTypedRuns: Array<{
			origin: TurnOriginRecord | undefined;
			authority: string;
			reqOwner: unknown;
		}> = [];
		let typedAttempt = 0;
		let secondTypedRefusal: AssistantMessage | undefined;
		let typedFg!: ForegroundRecoveryController;
		let typedChannel!: OwnerChannelSession;
		let coldTypedUsage!: UsageResetResume;
		const typedColdAgent = new Agent({
			initialState: { model, messages: [typedColdOpen, typedColdAprB, typedColdRefusal] },
			getApiKey: () => "k",
			streamFn: () => {
				typedAttempt++;
				observedTypedRuns.push({
					origin: typedFg.turnOrigin.origin(),
					authority: typedFg.turnOrigin.authority(),
					reqOwner: typedChannel.activeRequestOwnerChannel(),
				});
				const s = new AssistantMessageEventStream();
				if (typedAttempt === 1) {
					secondTypedRefusal = {
						...typedColdRefusal,
						errorMessage: "Quota exhausted. Try again in 2 minutes.",
						timestamp: 214,
					};
					const refusalMsg = secondTypedRefusal;
					queueMicrotask(() => {
						s.push({ type: "error", reason: "error", error: refusalMsg });
						s.end(refusalMsg);
					});
					return s;
				}
				const doneMsg: AssistantMessage = {
					...typedColdRefusal,
					content: [{ type: "text", text: "typed resumed ok" }],
					stopReason: "stop",
					errorMessage: undefined,
					timestamp: 215,
				};
				queueMicrotask(() => {
					s.push({ type: "done", reason: "stop", message: doneMsg });
					s.end(doneMsg);
				});
				return s;
			},
		});
		typedFg = new ForegroundRecoveryController({
			agent: typedColdAgent,
			runtimeAdmission: new RuntimeGenerationAdmission(),
			settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, autonomy: { maxStallTurns: 4 } }),
			modelRegistry: registry,
			failureCorpus: new FailureCorpusRecorder({ filePath: join(dir, "failures-typed-cold.jsonl") }),
			getContextWindow: () => model.contextWindow,
			emit: () => {},
			getInheritedOrigin: () => originAprB,
			checkCompaction: async () => false,
			onSuccessfulAssistant: () => {},
			applyFailoverModel: () => undefined,
			prepareRun: async () => {},
			afterRun: async () => {
				if (typedAttempt === 1 && secondTypedRefusal) {
					coldTypedUsage.runStopped(secondTypedRefusal, {
						reason: "billing_or_quota",
						retryAfterMs: 120_000,
						retryable: false,
						shouldCompact: false,
						shouldRotateCredential: false,
						shouldFallback: false,
						message: secondTypedRefusal.errorMessage ?? "",
					});
				}
			},
		});
		typedChannel = new OwnerChannelSession(
			{
				prompt: async () => {},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => typedFg,
			() => {},
			() => typedColdMgr,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		expect(typedChannel.restoredRefusalAuthorization(typedColdRefusal)).toBeUndefined();
		expect(typedChannel.restoredRefusalScope(typedColdRefusal)).toEqual({ origin: { v: 1, k: "owner-typed" } });
		const typedColdTurns = new DurableCustomMessageTurnController({
			foreground: typedFg,
			goals: { beginExecution: () => {} },
			steering: () => typedColdAgent,
			appendMessage: async () => {},
			claimCorrection: async () => undefined,
			flushOwnerItems: async () => {},
		});
		let typedWakeCb: (() => void) | undefined;
		let typedWakeClock = 212;
		let typedDoneResolve!: () => void;
		let typedDonePromise = new Promise<void>((resolve) => {
			typedDoneResolve = resolve;
		});
		coldTypedUsage = new UsageResetResume({
			enabled: true,
			clock: {
				now: () => typedWakeClock,
				setTimeout: (cb) => {
					typedWakeCb = cb;
					return 1 as never;
				},
				clearTimeout: () => {},
			},
			modelRegistry: usageRegistry,
			inRunRetryMaxMs: () => 0,
			modelExhaustion: () => undefined,
			transcript: { agent: typedColdAgent, sessionManager: typedColdMgr },
			waitForIdle: async () => {},
			isDisposed: () => false,
			goals: () => ({ getState: () => undefined, resumeUsageLimitedGoal: () => false }),
			continueTurn: async (isCurrent, isAuthorized, inheritedOrigin) => {
				try {
					return await typedColdTurns.continueAfterErrors(isCurrent, undefined, isAuthorized, inheritedOrigin);
				} finally {
					typedDoneResolve();
				}
			},
			captureRunScope: () => typedChannel.captureRunScope(),
			restoredRefusalScope: (r) => typedChannel.restoredRefusalScope(r),
			warn: () => {},
		});
		coldTypedUsage.restoreWait(undefined);
		expect(typedWakeCb).toBeTypeOf("function");
		const wake1 = typedWakeCb!;
		typedWakeCb = undefined;
		typedWakeClock = 500_000;
		wake1();
		await typedDonePromise;
		for (let i = 0; i < 10 && !typedWakeCb; i++) await Promise.resolve();
		expect(typedWakeCb).toBeTypeOf("function");
		typedDonePromise = new Promise<void>((resolve) => {
			typedDoneResolve = resolve;
		});
		typedWakeClock = 800_000;
		typedWakeCb!();
		await typedDonePromise;
		for (let i = 0; i < 10 && latestUsageWake(typedColdMgr)?.stopAt !== secondTypedRefusal?.timestamp; i++) {
			await Promise.resolve();
		}
		expect(observedTypedRuns).toEqual([
			{ origin: { v: 1, k: "owner-typed" }, authority: "owner", reqOwner: "none" },
			{ origin: { v: 1, k: "owner-typed" }, authority: "owner", reqOwner: "none" },
		]);
		expect(latestUsageWake(typedColdMgr)?.outcome).toBe("resumed");

		// Cold restored typed turn that executes a tool call and receives a non-decisive steer still stamps owner-typed
		// on the follow-up request and reconstructs owner-typed past intervening approval B if that follow-up refuses.
		const typedToolMgr = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const typedToolOpenId = typedToolMgr.appendMessage(typedColdOpen);
		typedToolMgr.appendMessage(typedColdAprB);
		typedToolMgr.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "continue typed tool work", false, {
			sessionId: typedToolMgr.getSessionId(),
			openingEntryId: typedToolOpenId,
			generation: 1,
			revision: 1,
		});
		typedToolMgr.appendRequestSnapshot({
			requestId: "req-typed-tool-cold",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const typedToolColdRefusal: AssistantMessage = { ...subRefusal, timestamp: 240 };
		const typedToolColdRefusalId = typedToolMgr.appendMessage(typedToolColdRefusal);
		typedToolMgr.appendProviderRequestTerminal("req-typed-tool-cold", "error", typedToolColdRefusalId);
		const observedTypedToolScopes: Array<ReturnType<OwnerChannelSession["activeRequestSnapshotScope"]>> = [];
		let typedToolAttempt = 0;
		let typedToolFollowRefusal: AssistantMessage | undefined;
		let typedToolFg!: ForegroundRecoveryController;
		let typedToolChannel!: OwnerChannelSession;
		const typedToolAgent = new Agent({
			initialState: { model, messages: [typedColdOpen, typedColdAprB, typedToolColdRefusal] },
			getApiKey: () => "k",
			streamFn: () => {
				typedToolAttempt++;
				const snapId = `req-typed-follow-${typedToolAttempt}`;
				const scope = typedToolChannel.activeRequestSnapshotScope();
				observedTypedToolScopes.push(scope);
				typedToolMgr.appendRequestSnapshot({
					requestId: snapId,
					reason: "resume",
					api: model.api,
					provider: model.provider,
					modelId: model.id,
					effectiveConfigFingerprint: "cfg",
					systemFingerprint: "sys",
					toolsFingerprint: "tools",
					historyFingerprint: "hist",
					messageEntryIds: [],
					...scope,
				});
				const s = new AssistantMessageEventStream();
				if (typedToolAttempt === 1) {
					const toolCallMsg: AssistantMessage = {
						...typedToolColdRefusal,
						content: [{ type: "toolCall", id: "tc-cold-1", name: "read", arguments: {} }],
						stopReason: "toolUse",
						errorMessage: undefined,
						timestamp: 242,
					};
					const toolCallEntryId = typedToolMgr.appendMessage(toolCallMsg);
					typedToolMgr.appendProviderRequestTerminal(snapId, "completed", toolCallEntryId);
					const steerNotice = {
						role: "custom" as const,
						customType: "ui_steer_note",
						content: "Displayed non-decisive steer",
						display: true,
						timestamp: 243,
					};
					typedToolMgr.appendCustomMessageEntry("ui_steer_note", "Displayed non-decisive steer", true);
					typedToolFg.turnOrigin.note(toolCallMsg);
					typedToolFg.turnOrigin.note(steerNotice);
					queueMicrotask(() => {
						s.push({ type: "done", reason: "toolUse", message: toolCallMsg });
						s.end(toolCallMsg);
					});
					return s;
				}
				typedToolFollowRefusal = {
					...typedToolColdRefusal,
					errorMessage: "Quota exhausted. Try again in 2 minutes.",
					timestamp: 245,
				};
				const refusalId = typedToolMgr.appendMessage(typedToolFollowRefusal);
				typedToolMgr.appendProviderRequestTerminal(snapId, "error", refusalId);
				const errMsg = typedToolFollowRefusal;
				queueMicrotask(() => {
					s.push({ type: "error", reason: "error", error: errMsg });
					s.end(errMsg);
				});
				return s;
			},
			transformContext: async (msgs) => {
				// Simulate agent loop appending a tool result before the follow-up provider request.
				if (typedToolAttempt === 1) {
					const toolResultMsg = {
						role: "toolResult" as const,
						toolCallId: "tc-cold-1",
						toolName: "read",
						content: [{ type: "text" as const, text: "tool ok" }],
						isError: false,
						timestamp: 244,
					};
					typedToolMgr.appendMessage(toolResultMsg);
					typedToolFg.turnOrigin.note(toolResultMsg);
					return [...msgs, toolResultMsg];
				}
				return msgs;
			},
		});
		typedToolFg = new ForegroundRecoveryController({
			agent: typedToolAgent,
			runtimeAdmission: new RuntimeGenerationAdmission(),
			settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, autonomy: { maxStallTurns: 4 } }),
			modelRegistry: registry,
			failureCorpus: new FailureCorpusRecorder({ filePath: join(dir, "failures-typed-follow.jsonl") }),
			getContextWindow: () => model.contextWindow,
			emit: () => {},
			getInheritedOrigin: () => originAprB,
			checkCompaction: async () => false,
			onSuccessfulAssistant: () => {},
			applyFailoverModel: () => undefined,
			prepareRun: async () => {},
			afterRun: async () => {},
		});
		typedToolChannel = new OwnerChannelSession(
			{
				prompt: async () => {},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => typedToolFg,
			() => {},
			() => typedToolMgr,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		const typedToolTurns = new DurableCustomMessageTurnController({
			foreground: typedToolFg,
			goals: { beginExecution: () => {} },
			steering: () => typedToolAgent,
			appendMessage: async () => {},
			claimCorrection: async () => undefined,
			flushOwnerItems: async () => {},
		});
		let typedToolWakeCb: (() => void) | undefined;
		let typedToolDoneResolve!: () => void;
		const typedToolDonePromise = new Promise<void>((resolve) => {
			typedToolDoneResolve = resolve;
		});
		const typedToolUsage = new UsageResetResume({
			enabled: true,
			clock: {
				now: () => 500_000,
				setTimeout: (cb) => {
					typedToolWakeCb = cb;
					return 1 as never;
				},
				clearTimeout: () => {},
			},
			modelRegistry: usageRegistry,
			inRunRetryMaxMs: () => 0,
			modelExhaustion: () => undefined,
			transcript: { agent: typedToolAgent, sessionManager: typedToolMgr },
			waitForIdle: async () => {},
			isDisposed: () => false,
			goals: () => ({ getState: () => undefined, resumeUsageLimitedGoal: () => false }),
			continueTurn: async (isCurrent, isAuthorized, inheritedOrigin) => {
				try {
					return await typedToolTurns.continueAfterErrors(isCurrent, undefined, isAuthorized, inheritedOrigin);
				} finally {
					typedToolDoneResolve();
				}
			},
			captureRunScope: () => typedToolChannel.captureRunScope(),
			restoredRefusalScope: (r) => typedToolChannel.restoredRefusalScope(r),
			warn: () => {},
		});
		typedToolUsage.restoreWait(undefined);
		expect(typedToolWakeCb).toBeTypeOf("function");
		typedToolWakeCb!();
		await typedToolDonePromise;
		expect(observedTypedToolScopes).toEqual([
			{ requestOwnerChannel: "none", requestGoverningOrigin: "owner-typed" },
			{ requestOwnerChannel: "none", requestGoverningOrigin: "owner-typed" },
		]);
		expect(typedToolFollowRefusal).toBeDefined();
		expect(typedToolChannel.restoredRefusalScope(typedToolFollowRefusal)).toEqual({
			origin: { v: 1, k: "owner-typed" },
		});

		// Same-submission background-worker-completion (nondecisive worker-result) crosses to ordinary typed continuation,
		// while independent worker-result after an earlier completed turn does not inherit channel authority.
		const workerCrossMgr = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const workerCrossOpenId = workerCrossMgr.appendMessage(typedColdOpen);
		workerCrossMgr.appendMessage(typedColdAprB);
		workerCrossMgr.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "continue past aprB", false, {
			sessionId: workerCrossMgr.getSessionId(),
			openingEntryId: workerCrossOpenId,
			generation: 1,
			revision: 1,
		});
		workerCrossMgr.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "toolCall", id: "tc-wc", name: "read", arguments: {} }],
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			timestamp: 300,
		});
		workerCrossMgr.appendMessage({
			role: "toolResult",
			toolCallId: "tc-wc",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 301,
		});
		workerCrossMgr.appendCustomMessageEntry("background-worker-completion", "Subordinate worker finished", true, {
			v: 1,
		});
		workerCrossMgr.appendRequestSnapshot({
			requestId: "req-wc-typed",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const workerCrossRefusal: AssistantMessage = { ...typedColdRefusal, timestamp: 302 };
		const workerCrossRefusalId = workerCrossMgr.appendMessage(workerCrossRefusal);
		workerCrossMgr.appendProviderRequestTerminal("req-wc-typed", "error", workerCrossRefusalId);
		const workerCrossChannel = new OwnerChannelSession(
			{
				prompt: async () => {},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => typedFg,
			() => {},
			() => workerCrossMgr,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		expect(workerCrossChannel.restoredRefusalAuthorization(workerCrossRefusal)).toBeUndefined();
		expect(workerCrossChannel.restoredRefusalScope(workerCrossRefusal)).toEqual({
			origin: { v: 1, k: "owner-typed" },
		});

		const workerNegMgr = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		workerNegMgr.appendMessage(ownerMsg);
		workerNegMgr.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "text", text: "Completed earlier turn." }],
			usage: createEmptyUsage(),
			stopReason: "stop",
			timestamp: 310,
		});
		workerNegMgr.appendCustomMessageEntry("background-worker-completion", "Independent worker wake", true, { v: 1 });
		workerNegMgr.appendRequestSnapshot({
			requestId: "req-worker-indep",
			reason: "initial",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const workerNegRefusal: AssistantMessage = { ...typedColdRefusal, timestamp: 311 };
		const workerNegRefusalId = workerNegMgr.appendMessage(workerNegRefusal);
		workerNegMgr.appendProviderRequestTerminal("req-worker-indep", "error", workerNegRefusalId);
		const workerNegChannel = new OwnerChannelSession(
			{
				prompt: async () => {},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => typedFg,
			() => {},
			() => workerNegMgr,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		expect(workerNegChannel.restoredRefusalScope(workerNegRefusal)).toBeUndefined();

		// Combined repeated cold refusal + linked retry + same-run background-worker-completion preserves typed origin,
		// while an interrupted retry link blocks crossing back through the earlier failure.
		const chainMgr = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const chainOpenId = chainMgr.appendMessage(typedColdOpen);
		chainMgr.appendMessage(typedColdAprB);
		chainMgr.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "continue chain", false, {
			sessionId: chainMgr.getSessionId(),
			openingEntryId: chainOpenId,
			generation: 1,
			revision: 1,
		});
		chainMgr.appendRequestSnapshot({
			requestId: "req-chain-1",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const chainErr1: AssistantMessage = { ...typedColdRefusal, timestamp: 400 };
		const chainErr1Id = chainMgr.appendMessage(chainErr1);
		chainMgr.appendProviderRequestTerminal("req-chain-1", "error", chainErr1Id);
		chainMgr.appendRequestSnapshot({
			requestId: "req-chain-2",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			retryOfAssistantEntryId: chainErr1Id,
			requestOwnerChannel: "none",
		});
		const chainToolUseId = chainMgr.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "toolCall", id: "tc-chain", name: "read", arguments: {} }],
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			timestamp: 401,
		});
		chainMgr.appendProviderRequestTerminal("req-chain-2", "completed", chainToolUseId);
		chainMgr.appendMessage({
			role: "toolResult",
			toolCallId: "tc-chain",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 402,
		});
		chainMgr.appendCustomMessageEntry("background-worker-completion", "Same-run worker completed", true, { v: 1 });
		chainMgr.appendRequestSnapshot({
			requestId: "req-chain-3",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const chainErr2: AssistantMessage = { ...typedColdRefusal, timestamp: 403 };
		const chainErr2Id = chainMgr.appendMessage(chainErr2);
		chainMgr.appendProviderRequestTerminal("req-chain-3", "error", chainErr2Id);
		chainMgr.appendCustomEntry(USAGE_WAKE_CUSTOM_TYPE, {
			version: 1,
			outcome: "resumed",
			stopAt: chainErr1.timestamp,
			at: 401,
			failures: 0,
		});
		const chainChannel = new OwnerChannelSession(
			{
				prompt: async () => {},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => typedFg,
			() => {},
			() => chainMgr,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		expect(chainChannel.restoredRefusalAuthorization(chainErr2)).toBeUndefined();
		expect(chainChannel.restoredRefusalScope(chainErr2)).toEqual({ origin: { v: 1, k: "owner-typed" } });

		// Strengthened negative control: typed continuation whose own retry link was interrupted before background-worker-completion
		// returns undefined rather than crossing back through the interrupted retry to owner-typed.
		const intChainMgr = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const intChainOpenId = intChainMgr.appendMessage(typedColdOpen);
		intChainMgr.appendMessage(typedColdAprB);
		intChainMgr.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "continue int chain", false, {
			sessionId: intChainMgr.getSessionId(),
			openingEntryId: intChainOpenId,
			generation: 1,
			revision: 1,
		});
		const intChainErr1: AssistantMessage = { ...typedColdRefusal, timestamp: 410 };
		const intChainErr1Id = intChainMgr.appendMessage(intChainErr1);
		intChainMgr.appendRequestSnapshot({
			requestId: "req-int-chain-2",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			retryOfAssistantEntryId: intChainErr1Id,
			requestOwnerChannel: "none",
		});
		intChainMgr.appendProviderRequestTerminal("req-int-chain-2", "interrupted");
		intChainMgr.appendCustomMessageEntry(
			"background-worker-completion",
			"Independent worker after interrupted retry",
			true,
			{
				v: 1,
			},
		);
		intChainMgr.appendRequestSnapshot({
			requestId: "req-int-chain-3",
			reason: "initial",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const intChainErr2: AssistantMessage = { ...typedColdRefusal, timestamp: 411 };
		const intChainErr2Id = intChainMgr.appendMessage(intChainErr2);
		intChainMgr.appendProviderRequestTerminal("req-int-chain-3", "error", intChainErr2Id);
		const intChainChannel = new OwnerChannelSession(
			{
				prompt: async () => {},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => typedFg,
			() => {},
			() => intChainMgr,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		expect(intChainChannel.restoredRefusalScope(intChainErr2)).toBeUndefined();

		// Completed historical linked retry followed by a LATER unretried interrupted request and independent worker opener
		// must NOT lend typed authority to the independent turn.
		const laterIntMgr = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const laterIntOpenId = laterIntMgr.appendMessage(typedColdOpen);
		laterIntMgr.appendMessage(typedColdAprB);
		laterIntMgr.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "continue later int", false, {
			sessionId: laterIntMgr.getSessionId(),
			openingEntryId: laterIntOpenId,
			generation: 1,
			revision: 1,
		});
		laterIntMgr.appendRequestSnapshot({
			requestId: "req-hist-1",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const histErr1: AssistantMessage = { ...typedColdRefusal, timestamp: 420 };
		const histErr1Id = laterIntMgr.appendMessage(histErr1);
		laterIntMgr.appendProviderRequestTerminal("req-hist-1", "error", histErr1Id);
		laterIntMgr.appendRequestSnapshot({
			requestId: "req-hist-2",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			retryOfAssistantEntryId: histErr1Id,
			requestOwnerChannel: "none",
		});
		const histToolUseId = laterIntMgr.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "toolCall", id: "tc-hist", name: "read", arguments: {} }],
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			timestamp: 421,
		});
		laterIntMgr.appendProviderRequestTerminal("req-hist-2", "completed", histToolUseId);
		laterIntMgr.appendMessage({
			role: "toolResult",
			toolCallId: "tc-hist",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 422,
		});
		laterIntMgr.appendRequestSnapshot({
			requestId: "req-later-int",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		laterIntMgr.appendProviderRequestTerminal("req-later-int", "interrupted");
		laterIntMgr.appendCustomMessageEntry(
			"background-worker-completion",
			"Independent worker after unretried crash interruption",
			true,
			{ v: 1 },
		);
		laterIntMgr.appendRequestSnapshot({
			requestId: "req-indep-3",
			reason: "initial",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const laterIntErr2: AssistantMessage = { ...typedColdRefusal, timestamp: 423 };
		const laterIntErr2Id = laterIntMgr.appendMessage(laterIntErr2);
		laterIntMgr.appendProviderRequestTerminal("req-indep-3", "error", laterIntErr2Id);
		const laterIntChannel = new OwnerChannelSession(
			{
				prompt: async () => {},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => typedFg,
			() => {},
			() => laterIntMgr,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		expect(laterIntChannel.restoredRefusalScope(laterIntErr2)).toBeUndefined();

		// Clean process exit between requests (no interrupted terminal) followed by an independent worker wake stamped
		// requestGoverningOrigin="none" must NOT inherit the historical completed retry's typed origin.
		const exitMgr = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const exitOpenId = exitMgr.appendMessage(typedColdOpen);
		exitMgr.appendMessage(typedColdAprB);
		exitMgr.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "continue before exit", false, {
			sessionId: exitMgr.getSessionId(),
			openingEntryId: exitOpenId,
			generation: 1,
			revision: 1,
		});
		const exitErr1: AssistantMessage = { ...typedColdRefusal, timestamp: 430 };
		const exitErr1Id = exitMgr.appendMessage(exitErr1);
		exitMgr.appendRequestSnapshot({
			requestId: "req-exit-2",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			retryOfAssistantEntryId: exitErr1Id,
			requestOwnerChannel: "none",
			requestGoverningOrigin: "owner-typed",
		});
		const exitToolId = exitMgr.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "toolCall", id: "tc-exit", name: "read", arguments: {} }],
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			timestamp: 431,
		});
		exitMgr.appendProviderRequestTerminal("req-exit-2", "completed", exitToolId);
		exitMgr.appendMessage({
			role: "toolResult",
			toolCallId: "tc-exit",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 432,
		});
		exitMgr.appendCustomMessageEntry("background-worker-completion", "Independent worker after clean exit", true, {
			v: 1,
		});
		exitMgr.appendRequestSnapshot({
			requestId: "req-exit-3",
			reason: "initial",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
			requestGoverningOrigin: "none",
		});
		const exitErr2: AssistantMessage = { ...typedColdRefusal, timestamp: 433 };
		const exitErr2Id = exitMgr.appendMessage(exitErr2);
		exitMgr.appendProviderRequestTerminal("req-exit-3", "error", exitErr2Id);
		const exitChannel = new OwnerChannelSession(
			{
				prompt: async () => {},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => typedFg,
			() => {},
			() => exitMgr,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		expect(exitChannel.restoredRefusalScope(exitErr2)).toBeUndefined();

		// Retried middle local interruption preserves its predecessor link in legacy fallback (as well as stamped O(1)).
		const midLocalMgr = SessionManager.create(dir, ownerSessionStorageRoots(dir));
		const midLocalOpenId = midLocalMgr.appendMessage(typedColdOpen);
		midLocalMgr.appendMessage(typedColdAprB);
		midLocalMgr.appendCustomMessageEntry(ORDINARY_WORK_CONTINUATION_TYPE, "continue mid local", false, {
			sessionId: midLocalMgr.getSessionId(),
			openingEntryId: midLocalOpenId,
			generation: 1,
			revision: 1,
		});
		midLocalMgr.appendRequestSnapshot({
			requestId: "req-mid-1",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const midErr1: AssistantMessage = { ...typedColdRefusal, timestamp: 440 };
		const midErr1Id = midLocalMgr.appendMessage(midErr1);
		midLocalMgr.appendProviderRequestTerminal("req-mid-1", "error", midErr1Id);
		midLocalMgr.appendRequestSnapshot({
			requestId: "req-mid-2",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			retryOfAssistantEntryId: midErr1Id,
			requestOwnerChannel: "none",
		});
		const midLocalErr2: AssistantMessage = { ...typedColdRefusal, timestamp: 441 };
		const midLocalErr2Id = midLocalMgr.appendMessage(midLocalErr2);
		midLocalMgr.appendProviderRequestTerminal("req-mid-2", "error", midLocalErr2Id);
		midLocalMgr.appendRequestSnapshot({
			requestId: "req-mid-3",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			retryOfAssistantEntryId: midLocalErr2Id,
			requestOwnerChannel: "none",
		});
		const midToolId = midLocalMgr.appendMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "toolCall", id: "tc-mid", name: "read", arguments: {} }],
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			timestamp: 442,
		});
		midLocalMgr.appendProviderRequestTerminal("req-mid-3", "completed", midToolId);
		midLocalMgr.appendMessage({
			role: "toolResult",
			toolCallId: "tc-mid",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 443,
		});
		midLocalMgr.appendCustomMessageEntry("background-worker-completion", "Same-run worker past mid local int", true, {
			v: 1,
		});
		midLocalMgr.appendRequestSnapshot({
			requestId: "req-mid-4",
			reason: "resume",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
			requestOwnerChannel: "none",
		});
		const midErr3: AssistantMessage = { ...typedColdRefusal, timestamp: 444 };
		const midErr3Id = midLocalMgr.appendMessage(midErr3);
		midLocalMgr.appendProviderRequestTerminal("req-mid-4", "error", midErr3Id);
		const midLocalChannel = new OwnerChannelSession(
			{
				prompt: async () => {},
				ordinaryWork: {
					onAbort: () => {},
					readStatus: () => ({ status: "none", detail: "" }) as never,
					lateAnswer: () => ({ state: "none", spend: [] }) as never,
				},
				agent: { subscribe: () => () => {}, abort: () => {} },
				getSessionWorkState: () => ({ state: "idle", detail: "idle" }) as never,
				emitHostWarning: () => {},
				modelRegistry: { find: () => undefined } as never,
				holdMeteredMoves: () => () => {},
			},
			() => typedFg,
			() => {},
			() => midLocalMgr,
			() => false,
			() => ({ kind: "unmetered" }) as never,
			() => [],
		);
		expect(midLocalChannel.restoredRefusalScope(midErr3)).toEqual({ origin: { v: 1, k: "owner-typed" } });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
