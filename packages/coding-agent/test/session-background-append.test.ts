import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { saveSessionGoal } from "../src/core/goals/goal-snapshot-admission.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import { getLatestGoalStateSnapshot } from "../src/core/goals/session-goal-state.ts";
import { GoalExecutionCustody } from "../src/core/objective-execution/current-objective-execution.ts";
import { appendQueuedInputRecord, readQueuedInputRecord } from "../src/core/orchestration/queued-input-record.ts";
import { currentWorkUnit, WORK_UNIT_CUSTOM_TYPE, workUnitWindow } from "../src/core/orchestration/work-units.ts";
import {
	captureActiveSessionBranch,
	captureSessionBinding,
	isSessionAppendAnchorCurrent,
	isSessionBindingCurrent,
	persistedSessionFile,
} from "../src/core/storage/session-snapshot.ts";
import { type OwnerInputId, stampOwnerInput } from "../src/kernel/owner-input-stamp.ts";
import { SessionMutationBusyError } from "../src/kernel/session/session-append-order.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { sessionDirectorySearch } from "../src/kernel/session/session-listing.ts";
import { getDefaultSessionDirCandidates, SessionManager } from "../src/kernel/session/session-manager.ts";
import { LatestCompactionEntryScan } from "../src/kernel/session-entry-index.ts";
import { awaitSessionMutation, runOrQueueCustomEntry } from "../src/kernel/session-mutation-queue.ts";
import { stampTurnOrigin } from "../src/kernel/turn-origin-stamp.ts";
import { createEmptyUsage } from "../src/kernel/usage.ts";
import { stampWorkerControl } from "../src/kernel/worker-control-stamp.ts";

it("shares current, legacy and explicit session search rules between listing and continuation", () => {
	const cwd = join(process.cwd(), "project");
	const agent = join(process.cwd(), "state");
	const defaults = getDefaultSessionDirCandidates(cwd, agent);
	expect(defaults).toHaveLength(2);
	expect(sessionDirectorySearch(cwd, agent).dirs).toEqual(defaults);
	for (const dir of defaults) {
		expect(sessionDirectorySearch(cwd, agent, dir)).toEqual({ dirs: [dir], filterCwd: undefined });
	}
	const custom = join(agent, "shared");
	expect(sessionDirectorySearch(cwd, agent, custom)).toEqual({ dirs: [custom], filterCwd: cwd });
});

it("reuses indexed compaction ancestry only for the same persisted rows", () => {
	const scan = new LatestCompactionEntryScan();
	const checkpoint = {
		type: "compaction" as const,
		id: "c",
		parentId: null,
		summary: "first",
		firstKeptEntryId: "start",
		tokensBefore: 1,
		timestamp: new Date(0).toISOString(),
	};
	const leaf = {
		type: "session_info" as const,
		id: "same",
		parentId: "c",
		name: "old",
		timestamp: checkpoint.timestamp,
	};
	const getBranch = vi.fn(() => [checkpoint, leaf]);
	expect(scan.find({ getBranch }).checkpoint).toBe(checkpoint);
	const getEntry = vi.fn((id: string) => (id === "c" ? checkpoint : leaf));
	const indexed = { getBranch, getEntry, getLeafId: () => "same" };
	expect(scan.find(indexed).checkpoint).toBe(checkpoint);
	getEntry.mockClear();
	expect(scan.find(indexed).checkpoint).toBe(checkpoint);
	expect(getEntry).toHaveBeenCalledOnce();
	expect(scan.find({ ...indexed, getEntry: () => ({ ...leaf, parentId: null }) }).checkpoint).toBeNull();
	expect(scan.find({ ...indexed, getLeafId: () => null }).checkpoint).toBeNull();
	expect(getBranch).toHaveBeenCalledOnce();
	const cycle = { ...leaf, parentId: leaf.id };
	expect(scan.find({ ...indexed, getEntry: () => cycle }).checkpoint).toBeNull();
});

it("resets usage at a checkpoint, ignores interrupted replies and respects a newer zero reading", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const scan = new LatestCompactionEntryScan();
	const first = manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
	const compact = manager.appendCompaction("summary", first, 1);
	const reply = (input: number, stopReason: "stop" | "aborted" | "error") =>
		manager.appendMessage({
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			model: "fixture",
			provider: "anthropic",
			timestamp: 2,
			stopReason,
			usage: { ...createEmptyUsage(), input },
		});
	expect(scan.find(manager).usage).toBeUndefined();
	const measured = reply(42, "stop");
	expect(scan.find(manager).usage?.input).toBe(42);
	reply(15, "aborted");
	reply(20, "error");
	expect(scan.find(manager).usage?.input).toBe(42);
	reply(0, "stop");
	expect(scan.find(manager).usage?.input).toBe(0);
	expect(scan.find({ getBranch: () => manager.getBranch() }).usage?.input).toBe(0);
	manager.branch(measured);
	expect(scan.find(manager).usage?.input).toBe(42);
	manager.branch(compact);
	expect(scan.find(manager).usage).toBeUndefined();
});

it("keeps single and batch message ancestry, stamps and persisted field order aligned", () => {
	const create = () => SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const single = create();
	const batch = create();
	const owner = { role: "user", content: "start", timestamp: 1 } as const;
	const worker = { role: "user", content: "hello", timestamp: 2 } as const;
	const extension = { role: "user", content: "notice", timestamp: 3 } as const;
	const custom = {
		role: "custom",
		customType: "fixture",
		content: "note",
		display: false,
		details: { n: 1 },
		timestamp: 4,
	} as const;
	stampOwnerInput(owner, "input" as OwnerInputId);
	stampWorkerControl(worker, { v: 1, k: "follow_up", id: "mail", body: { from: 0, to: 5 } });
	stampTurnOrigin(extension, { v: 1, k: "extension-message" });
	const messages = [owner, worker, extension];
	const direct = messages.map((message) => single.appendMessage(message, "local"));
	direct.push(single.appendCustomMessageEntry(custom.customType, custom.content, custom.display, custom.details));
	const grouped = batch.appendMessageBatch([
		...messages.map((message) => ({ kind: "message", message, origin: "local" }) as const),
		{ kind: "custom", message: custom },
	]);
	expect(grouped).toHaveLength(direct.length);
	for (const [index, id] of direct.entries()) {
		const entry = single.getEntry(id)!;
		const other = batch.getEntry(grouped[index]!)!;
		expect(entry.parentId).toBe(direct[index - 1] ?? null);
		expect(other.parentId).toBe(grouped[index - 1] ?? null);
		expect(Object.keys(other)).toEqual(Object.keys(entry));
		expect(other).toEqual({ ...entry, id: other.id, parentId: other.parentId, timestamp: other.timestamp });
	}
	expect(single.getEntry(direct[0]!)).toMatchObject({ ownerInputId: "input" });
	const control = single.getEntry(direct[1]!)!;
	expect(control).toMatchObject({ workerControl: { id: "mail" } });
	expect(Object.keys(control).indexOf("workerControl")).toBeLessThan(Object.keys(control).indexOf("message"));
	expect(single.getEntry(direct[2]!)).toMatchObject({ turnOrigin: { k: "extension-message" } });
});

it("rejects missing parents before departure and invalidates admitted work on root navigation", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const id = manager.appendSessionInfo("before");
	const stillCurrent = manager.captureBranchContext();
	expect(() => manager.branch("missing")).toThrow("not found");
	expect(stillCurrent).not.toThrow();
	manager.branch(null);
	expect(stillCurrent).toThrow("branch changed");
	const next = manager.appendModelChange("local", "fixture");
	expect(manager.getEntry(next)?.parentId).toBeNull();
	manager.branch(id);
	expect(manager.getLeafId()).toBe(id);
	manager.resetLeaf();
	expect(manager.getLeafId()).toBeNull();
});

it("checks usage before branch departure and detaches receipts for both summary types", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const leaf = manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const usage = createEmptyUsage();
	const response = { sourceId: "r", provider: "local", model: "fixture", timestamp: new Date(0).toISOString(), usage };
	const atLeaf = manager.captureBranchReturn();
	expect(() =>
		manager.branchWithSummary(null, "bad", undefined, false, usage, undefined, [response, response]),
	).toThrow("repeated");
	expect(atLeaf()).toBe(true);
	expect(manager.getLeafId()).toBe(leaf);
	const branch = manager.branchWithSummary(null, "handoff", undefined, false, usage, undefined, [response]);
	const compact = manager.appendCompaction(
		"summary",
		branch,
		0,
		undefined,
		false,
		usage,
		undefined,
		undefined,
		undefined,
		undefined,
		[response],
	);
	response.sourceId = "changed";
	expect(manager.getEntry(branch)).toMatchObject({ parentId: null, usageComponents: [{ sourceId: "r" }] });
	expect(manager.getEntry(compact)).toMatchObject({ parentId: branch, usageComponents: [{ sourceId: "r" }] });
});

it("checks a receipt at its original entry even after navigation and rejects cyclic ancestry", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const sessionId = manager.getSessionId();
	const origin = { sessionId, leafId: manager.appendCustomEntry("origin", {}) };
	expect(manager.getCustomEntriesOnBranch(["origin"])).toHaveLength(1);
	expect(manager.getLatestCustomEntryOnBranch("origin")?.id).toBe(origin.leafId);
	const receipt = manager.appendCustomEntry("receipt", {});
	expect(manager.getCustomEntriesOnBranch(["origin"])).toHaveLength(1);
	expect(manager.getLatestCustomEntryOnBranch("origin")?.id).toBe(origin.leafId);
	manager.branch(null);
	manager.appendCustomEntry("sibling", {});
	expect(manager.getCustomEntriesOnBranch(["origin"])).toEqual([]);
	expect(manager.getLatestCustomEntryOnBranch("origin")).toBeUndefined();
	expect(isSessionAppendAnchorCurrent(manager, origin)).toBe(false);
	expect(isSessionAppendAnchorCurrent(manager, origin, receipt)).toBe(true);
	const entry = manager.getEntry(receipt)!;
	const cycle = {
		getSessionId: () => sessionId,
		getLeafId: () => receipt,
		getEntryCount: () => 1,
		getEntry: () => ({ ...entry, parentId: receipt }),
	};
	expect(isSessionAppendAnchorCurrent(cycle, origin)).toBe(false);
});

it("expires live branch work in disposal, manager and branch order", () => {
	const session = () => SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	let manager = session();
	let disposed = false;
	const host = { isDisposed: () => disposed, getSessionManager: () => manager };
	const assertCurrent = captureActiveSessionBranch(host, manager, "replaced", "disposed");
	manager.appendSessionInfo("same branch");
	expect(assertCurrent).not.toThrow();
	manager.branch(null);
	expect(assertCurrent).toThrow("branch changed");
	manager = session();
	expect(assertCurrent).toThrow("replaced");
	disposed = true;
	expect(assertCurrent).toThrow("disposed");
});

it("invalidates session bindings on manager, ID or file replacement", () => {
	let id = "one";
	let file: string | undefined;
	const manager = { getSessionId: () => id, getSessionFile: () => file } as SessionManager;
	const binding = captureSessionBinding(manager);
	expect(isSessionBindingCurrent(manager, binding)).toBe(true);
	expect(isSessionBindingCurrent({ ...manager } as SessionManager, binding)).toBe(false);
	file = "first.jsonl";
	expect(isSessionBindingCurrent(manager, binding)).toBe(false);
	expect(persistedSessionFile({ isPersisted: () => false, getSessionFile: () => file })).toBeUndefined();
	const persisted = captureSessionBinding(manager);
	id = "two";
	expect(isSessionBindingCurrent(manager, persisted)).toBe(false);
});

it("persists the first queued input before any user or assistant message exists", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-queued-input-first-write-"));
	try {
		const roots = ownerSessionStorageRoots(directory);
		const manager = SessionManager.create(directory, roots);
		expect(manager.hasDurableSessionFile()).toBe(false);
		expect(persistedSessionFile(manager)).toBe(manager.getSessionFile());
		const input = { id: "accepted-input", kind: "followUp", text: "held on a fresh session" } as const;
		appendQueuedInputRecord(manager, undefined, [input], undefined, "borrowed");
		const reopened = SessionManager.openReadOnly(manager.getSessionFile()!, roots);
		expect(readQueuedInputRecord(reopened, undefined)?.inputs).toMatchObject([input]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("recovers the first saved goal before any bootstrap turn or assistant reply", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-goal-first-write-"));
	try {
		const roots = ownerSessionStorageRoots(directory);
		const manager = SessionManager.create(directory, roots);
		expect(manager.hasDurableSessionFile()).toBe(false);
		const goal = createGoalState({ goalId: "fresh", userGoal: "Observe readiness", now: "2026-11-26T10:00:00Z" });
		const entry = saveSessionGoal(manager, goal, undefined, new GoalExecutionCustody(), { runtimeFacts: () => ({}) });
		expect(manager.isEntryDurableForSession(entry)).toBe(true);
		const reopened = SessionManager.openReadOnly(manager.getSessionFile()!, roots);
		expect(getLatestGoalStateSnapshot(reopened)).toEqual(goal);
		expect(currentWorkUnit(reopened, goal.goalId)?.record.goalId).toBe(goal.goalId);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it.skipIf(process.platform !== "linux")(
	"publishes background receipts before queued mutations and refuses an overlapping synchronous write",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-background-append-"));
		try {
			const roots = ownerSessionStorageRoots(directory);
			const manager = SessionManager.create(directory, roots);
			manager.flushBufferedEntries();
			manager.enableBackgroundAppends();
			const publish = (content: string) => {
				let ids: string[] = [];
				return manager.appendMessageBatchAwaitable(
					[
						[{ kind: "message", message: { role: "user", content, timestamp: 1 } }],
						(receipt) => {
							ids = receipt.entries.map((entry) => entry.id);
						},
					],
					(failure) => {
						if (failure) throw failure.error;
						return ids;
					},
				);
			};

			let nested: Promise<string[]> | undefined;
			manager.onEntriesPersisted(() => {
				nested ??= publish("from publication");
			});
			const first = publish("first");
			const second = publish("queued before the synchronous mutation");
			expect(() => manager.appendCustomEntry("must-not-overtake")).toThrow(SessionMutationBusyError);
			const replacement = { key: {}, superseded: undefined };
			const superseded = manager.queueMutation(() => manager.appendCustomEntry("superseded"), replacement);
			const beforeBarrier = manager.queueMutation(() => manager.appendCustomEntry("before-barrier"), replacement);
			const queued = manager.queueMutation(() => manager.appendCustomEntry("after-worker"));
			const afterBarrier = manager.queueMutation(() => manager.appendCustomEntry("after-barrier"), replacement);
			const [[firstId], [secondId], skipped, beforeId, queuedId, afterId] = await Promise.all([
				first,
				second,
				superseded,
				beforeBarrier,
				queued,
				afterBarrier,
			]);
			const [nestedId] = await nested!;
			expect(manager.getEntry(secondId!)?.parentId).toBe(firstId);
			expect(skipped).toBeUndefined();
			expect(manager.getEntry(beforeId!)?.parentId).toBe(secondId);
			expect(manager.getEntry(queuedId)?.parentId).toBe(beforeId);
			expect(manager.getEntry(afterId!)?.parentId).toBe(queuedId);
			expect(manager.getEntry(nestedId!)?.parentId).toBe(afterId);

			const tail = publish("during shutdown");
			const queuedBestEffort = runOrQueueCustomEntry(manager, "queued-best-effort", { ok: true });
			expect(queuedBestEffort).toBeUndefined();
			const awaitedBusyId = await awaitSessionMutation(manager, () =>
				manager.appendCustomEntry("awaited-after-busy", { ok: true }),
			);
			await manager.settleBackgroundAppends();
			const [tailId] = await tail;
			expect(manager.getEntry(tailId!)?.parentId).toBe(nestedId);
			expect(manager.getEntry(awaitedBusyId)).toBeDefined();
			const reopened = SessionManager.openReadOnly(manager.getSessionFile()!, roots);
			expect(
				reopened
					.getBranch()
					.map((entry) => entry.id)
					.slice(0, 7),
			).toEqual([firstId, secondId, beforeId, queuedId, afterId, nestedId, tailId]);
			expect(reopened.getBranch().some((entry) => entry.id === awaitedBusyId)).toBe(true);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it("ignores an orphan legacy declaration and recognizes one followed by its goal checkpoint", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const goal = createGoalState({ goalId: "legacy", userGoal: "Recover service", now: "2026-11-26T10:00:00Z" });
	const id = manager.appendCustomEntry(WORK_UNIT_CUSTOM_TYPE, {
		kind: "declared",
		goalId: goal.goalId,
		reason: goal.userGoal,
		openedAt: 1,
		startEntryId: null,
	});
	expect(currentWorkUnit(manager)).toBeUndefined();
	expect(workUnitWindow(manager, "worker_receipts")).toBeUndefined();
	manager.appendCustomEntry("goal_state", { version: 1, state: goal });
	expect(currentWorkUnit(manager, goal.goalId)?.entryId).toBe(id);
	expect(workUnitWindow(manager, "worker_receipts")?.workUnit?.goalId).toBe(goal.goalId);
});
