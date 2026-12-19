/** A normal bot create retains its intent and one replay identity in the roster. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { botWorkerStart } from "../src/core/bots/bot-worker-start.ts";
import { BotLifecycleController } from "../src/core/delegation/bot-lifecycle-controller.ts";
import { LeaderController } from "../src/core/delegation/leader-controller.ts";
import type { LeaderControllerDeps } from "../src/core/delegation/leader-controller-ports.ts";
import { leaderBotViewOf, leadRequestFrom } from "../src/core/delegation/leader-delegation.ts";
import type { DelegationRecord } from "../src/core/delegation/leader-delegation-ledger.ts";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import type { OwnerEvidenceRecord } from "../src/core/learning/owner-evidence-ledger.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime.ts";
import { botTeamStoreFile } from "../src/core/storage/agent-paths.ts";
import { createBotToolDefinition } from "../src/core/tools/bot.ts";

it("saves a named bot once across replay and restart without renaming, widening access or overwriting", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bot-natural-create-"));
	try {
		let store = new PersistentBotTeamStore(dir);
		let model = { provider: "fixture", id: "foreground" };
		const evidence = { currentTurnSources: () => [], findSource: () => undefined };
		const deps = {
			standing: { managesBots: true },
			getSessionManager: () => ({ getSessionId: () => "session" }),
			getOwnerEvidence: () => evidence,
			getModel: () => model,
		};
		const host = {
			getBotTeamStore: () => store,
			resolveModelSpec: vi.fn(() => ({ provider: "other", modelId: "worker" })),
		};
		const makeTool = () => {
			const lifecycle = new BotLifecycleController(deps as never, {} as never, host as never);
			return createBotToolDefinition({
				teams: { list: () => [], read: vi.fn() as never, create: vi.fn() as never, ask: vi.fn() as never },
				...lifecycle.botToolLifecycle(),
				ask: vi.fn(),
				list: () => [],
				lead: vi.fn() as never,
			});
		};
		const call = (id: string, input: Parameters<ReturnType<typeof makeTool>["execute"]>[1]) =>
			makeTool().execute(id, input, undefined, undefined, {} as never);
		const request = { action: "create" as const, displayName: "Café Guide", description: "Explain coffee clearly." };
		const first = await call("call-1", request);
		expect(first.details).toMatchObject({
			agentId: "cafe-guide",
			displayName: "Café Guide",
			modelRef: "fixture/foreground",
			canWrite: false,
			leader: false,
		});
		expect(store.getBot("cafe-guide")).toMatchObject({
			description: request.description,
			soul: request.description,
			canWrite: false,
			leader: false,
		});
		expect(JSON.parse(readFileSync(botTeamStoreFile(dir), "utf8")).version).toBe(11);
		store = new PersistentBotTeamStore(dir);
		model = { provider: "fixture", id: "changed" };
		expect((await call("call-1", request)).details).toEqual(first.details);
		expect(store.listBots({ includeRetired: true })).toHaveLength(1);
		await expect(call("call-1", { ...request, description: "Different intent" })).rejects.toThrow(
			/different request/,
		);
		await expect(call("call-2", { ...request, agentId: "another-id" })).rejects.toThrow(/already exists/);
		await expect(call("call-3", { action: "create", displayName: "Writer", canWrite: true })).rejects.toThrow(
			/explicit current owner request/,
		);
		await call("call-5", {
			action: "create",
			displayName: "Researcher",
			description: "Research policy.",
			soul: "Cite the evidence.",
		});
		expect(store.getBot("researcher")?.soul).toBe("Research policy.\n\nCite the evidence.");
		await call("call-6", { action: "create", agentId: "review-desk", displayName: "Analyst" });
		await expect(call("call-7", { action: "create", agentId: "analyst" })).rejects.toThrow(/already exists/);
		expect(store.getBot("analyst")).toBeUndefined();
		await expect(
			call("call-8", {
				action: "ask",
				agentId: "researcher",
				message: "Review the draft",
				canWrite: true,
			}),
		).rejects.toThrow(/separate create/);
		store.retireBot("cafe-guide");
		await expect(call("call-1", request)).rejects.toThrow(/retired/);
		await expect(call("call-4", request)).rejects.toThrow(/already exists/);
		expect(store.getBot("cafe-guide")?.retired).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("keeps an owner-authorized standing leader writable and does not retire it after its goal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bot-standing-leader-"));
	try {
		const store = new PersistentBotTeamStore(dir);
		const text = "Create a bot called Analyst with write access and as a leader";
		const source: OwnerEvidenceRecord = {
			sessionId: "session",
			sourceId: "session/one",
			entryId: "one",
			text,
			chars: text.length,
			digest: "source",
			createdAt: "2026-12-15T00:00:00.000Z",
		};
		const deps = {
			standing: { managesBots: true },
			getSessionManager: () => ({ getSessionId: () => "session" }),
			getOwnerEvidence: () => ({ currentTurnSources: () => [source.sourceId], findSource: () => source }),
			getModel: () => ({ provider: "fixture", id: "model" }),
		};
		const lifecycle = new BotLifecycleController(
			deps as never,
			{} as never,
			{
				getBotTeamStore: () => store,
				resolveModelSpec: () => ({ provider: "fixture", modelId: "worker" }),
			} as never,
		);
		const created = lifecycle
			.botToolLifecycle()
			.create({ displayName: "Analyst", canWrite: true, leader: true }, undefined, "create");
		expect(created).toMatchObject({ agentId: "analyst", createdBy: "owner", canWrite: true, leader: true });
		expect(lifecycle.botToolLifecycle().create({ displayName: "Reader" }, undefined, "regular")).toMatchObject({
			createdBy: "root",
			leader: false,
			canWrite: false,
		});
		expect(lifecycle.createGoalLeader({ description: "One-time goal leader" })).toMatchObject({
			createdBy: "root",
			leader: true,
			canWrite: false,
		});
		store.createBotIfAbsent({
			agentId: "read-leader",
			createdBy: "owner",
			leader: true,
			canWrite: false,
			provider: "fixture",
			modelId: "worker",
		});
		expect(() =>
			lifecycle
				.botToolLifecycle()
				.create({ displayName: "Writer Helper", canWrite: true }, "read-leader", "helper-denied"),
		).toThrow(/cannot write/);
		expect(
			lifecycle.botToolLifecycle().create({ displayName: "Reader Helper" }, "read-leader", "helper"),
		).toMatchObject({ createdBy: "read-leader", leader: false, canWrite: false });
		const writer = { displayName: "Editor", canWrite: true };
		expect(() => lifecycle.botToolLifecycle().create(writer, "analyst", "not-granted")).toThrow(
			/explicit current owner/,
		);
		const grant = "Create a bot named Editor with write access for leader analyst.";
		Object.assign(source, { text: grant, chars: grant.length, digest: "grant" });
		expect(lifecycle.botToolLifecycle().create(writer, "analyst", "granted")).toMatchObject({
			createdBy: "analyst",
			canWrite: true,
			leader: false,
		});
		const saved = new PersistentBotTeamStore(dir).getBot("analyst")!;
		expect(saved.createdBy).toBe("owner");
		expect(botWorkerStart({ status: "absent" }, saved).authority?.modelChosenBy).toBeUndefined();
		expect(
			botWorkerStart({ status: "absent" }, { ...saved, creationReceipt: undefined }).authority?.modelChosenBy,
		).toBe("owner");
		const view = leaderBotViewOf(saved);
		const retire = vi.fn(() => ({ retired: true, detail: "retired" }));
		const restart = vi.fn();
		const timers = { now: () => 1_000, setTimeout: () => 0, clearTimeout: () => undefined };
		const controller = new LeaderController({
			now: () => 1_000,
			timers,
			maxDepth: () => 1,
			bots: () => [view],
			reconcileDelegatedMessages: vi.fn(),
			runtimesOf: () => [],
			workers: () => [],
			prepareLeaderRuntime: restart,
			retire,
		} as unknown as LeaderControllerDeps);
		vi.spyOn(controller["ledger"], "newObjectiveId").mockReturnValue("goal");
		vi.spyOn(controller["ledger"], "get").mockReturnValue(undefined);
		vi.spyOn(controller["ledger"], "list").mockReturnValue([]);
		const opened = vi.spyOn(controller["ledger"], "open").mockReturnValue(undefined as never);
		const internal = controller as unknown as { trigger(): void; deliverOutcome(): Promise<boolean> };
		vi.spyOn(internal, "trigger").mockImplementation(() => undefined);
		const goal = controller.delegate(
			leadRequestFrom({ agentId: "analyst", goal: "Update the file", files: ["src/file.ts"] }),
		);
		expect(goal.envelope.leaderMayWrite).toBe(true);
		expect(goal.envelope.writePaths).toEqual(["src/file.ts"]);
		expect(opened.mock.calls[0]![1].appointedBy).toBe("owner");
		vi.spyOn(internal, "deliverOutcome").mockResolvedValue(true);
		const closed = {
			objectiveId: "goal",
			state: "closed",
			objectiveStatus: "completed",
			closeReason: "settled",
			outcome: {},
			charter: { leader: "analyst", appointedBy: "owner" },
		} as unknown as DelegationRecord;
		await controller["settleClosed"](
			closed,
			{} as TaskRuntimeProjection,
			new Map([[view.agentId, view]]),
			() => undefined,
		);
		expect(retire).not.toHaveBeenCalled();
		expect(restart).toHaveBeenCalledWith("analyst");
		controller.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("refuses to promote root-created bots or leader-owned helpers by rewriting their creator", () => {
	const dir = mkdtempSync(join(tmpdir(), "bot-leader-promotion-"));
	try {
		const store = new PersistentBotTeamStore(dir);
		for (const [agentId, createdBy] of [
			["root-bot", "root"],
			["child", "another-leader"],
			["owner-bot", "owner"],
		] as const)
			store.createBotIfAbsent({ agentId, createdBy, provider: "fixture", modelId: "model" });
		const lifecycle = new BotLifecycleController(
			{} as never,
			{} as never,
			{
				getBotTeamStore: () => store,
				assertBotDispatchIdle: vi.fn(),
				hasWorkerState: () => false,
				botSessions: { isActive: () => false, recordChanged: vi.fn() },
			} as never,
		);
		for (const id of ["root-bot", "child"]) {
			expect(() => lifecycle.upsertPersistentBot({ agentId: id, leader: true })).toThrow(/cannot be promoted/);
			expect(store.getBot(id)?.leader).not.toBe(true);
		}
		expect(store.getBot("root-bot")?.createdBy).toBe("root");
		expect(store.getBot("child")?.createdBy).toBe("another-leader");
		expect(lifecycle.upsertPersistentBot({ agentId: "owner-bot", leader: true })).toMatchObject({
			createdBy: "owner",
			leader: true,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("revalidates a fresh create under the roster lock and leaves no bot when that authorization changed", () => {
	const dir = mkdtempSync(join(tmpdir(), "bot-create-authority-"));
	try {
		const store = new PersistentBotTeamStore(dir);
		const receipt = { key: "a".repeat(64), intent: "b".repeat(64) };
		expect(() =>
			store.createBotFromInvocation(receipt, () => ({
				input: { agentId: "writer", provider: "fixture", modelId: "model", canWrite: true },
				revalidate: () => {
					throw new Error("owner request changed");
				},
			})),
		).toThrow(/owner request changed/);
		expect(new PersistentBotTeamStore(dir).getBot("writer")).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("refuses malformed creation receipts without overwriting the roster", () => {
	const dir = mkdtempSync(join(tmpdir(), "bot-create-corrupt-"));
	try {
		const store = new PersistentBotTeamStore(dir);
		store.createBotFromInvocation({ key: "a".repeat(64), intent: "b".repeat(64) }, () => ({
			input: { agentId: "reader", provider: "fixture", modelId: "model" },
		}));
		const path = botTeamStoreFile(dir);
		const data = JSON.parse(readFileSync(path, "utf8"));
		data.bots[0].creationReceipt.intent = "invalid";
		const corrupt = JSON.stringify(data);
		writeFileSync(path, corrupt);
		expect(() => new PersistentBotTeamStore(dir)).toThrow(/creation receipt is invalid/);
		expect(readFileSync(path, "utf8")).toBe(corrupt);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
