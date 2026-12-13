import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	buildBotPlanWorkerRequest,
	resolveBotPlanTarget,
	revalidateBotPlanTarget,
} from "../src/core/delegation/bot-plan-target.ts";
import type { PersistentBotRecord, PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import type { WorkerDelegationRequest } from "../src/core/delegation/worker-delegation-request.ts";
import { fleetWorkerReplayKey } from "../src/core/fleet/fleet-types.ts";
import { DelegationOrchestrationLedger } from "../src/core/orchestration/delegation-ledger.ts";
import { createWorkerExecutionContract } from "../src/core/orchestration/worker-execution-contract.ts";
import type { WorkerModelPinPolicy } from "../src/core/orchestration/worker-model-pins.ts";
import { ownerOrchestrationHome } from "../src/kernel/session/session-bundle-paths.ts";
import { readerProfile } from "./fixtures/orchestration-profile.ts";

function bot(overrides: Partial<PersistentBotRecord> = {}): PersistentBotRecord {
	return {
		agentId: "reviewer",
		provider: "openai",
		modelId: "gpt-test",
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: "2026-12-01T00:00:00.000Z",
		createdBy: "owner",
		canWrite: false,
		soul: "Read carefully.",
		...overrides,
	} as PersistentBotRecord;
}

function store(record: PersistentBotRecord) {
	return {
		getBot: vi.fn((alias: string) => (alias === record.agentId ? record : undefined)),
		composeBotUnifiedMemoryContext: vi.fn(() => ({
			promptBlock: "### UNIFIED MEMORY & TEAM BLACKBOARD\nRemember the project conventions.",
			memoryDir: "/memory",
			memoryFiles: [],
		})),
	} as unknown as Pick<PersistentBotTeamStore, "getBot" | "composeBotUnifiedMemoryContext">;
}

function request(overrides: Partial<WorkerDelegationRequest> = {}): WorkerDelegationRequest {
	return {
		instructions: "Inspect the parser.",
		messageReplayKey: fleetWorkerReplayKey("plan:p1:inspect:v1"),
		planStep: { idempotencyKey: placement.idempotencyKey, plan: placement.plan },
		authority: { readOnly: true },
		...overrides,
	};
}

const placement = {
	idempotencyKey: "plan:p1:inspect:v1",
	plan: { planId: "p1", nodeId: "inspect", version: 1 },
	botId: "reviewer",
} as const;

const modelPolicy = { status: "absent" } as WorkerModelPinPolicy;

it("resolves only active bot records and distinguishes linked aliases for the host", () => {
	const local = store(bot());
	expect(resolveBotPlanTarget(local, "reviewer")).toMatchObject({ kind: "local", bot: { agentId: "reviewer" } });
	expect(resolveBotPlanTarget(store(bot({ remote: true })), "reviewer")).toMatchObject({ kind: "remote" });
	expect(resolveBotPlanTarget(store(bot({ retired: true })), "reviewer")).toMatchObject({
		kind: "unavailable",
		reason: "bot_target_unavailable",
	});
	expect(resolveBotPlanTarget(local, "missing")).toMatchObject({ kind: "unavailable" });
});

it("revalidates the security-relevant bot profile across a placement wait", () => {
	const original = bot();
	const target = resolveBotPlanTarget(store(original), "reviewer");
	if (target.kind !== "local") throw new Error("fixture did not resolve locally");

	expect(revalidateBotPlanTarget(store(bot()), target)).toMatchObject({ kind: "local" });
	expect(revalidateBotPlanTarget(store(bot({ canWrite: true })), target)).toMatchObject({
		kind: "unavailable",
		reason: "bot_target_profile_changed",
	});
	expect(revalidateBotPlanTarget(store(bot({ retired: true })), target)).toMatchObject({
		kind: "unavailable",
		reason: "bot_target_unavailable",
	});
});

it("decorates the exact plan request with bot profile, soul and memory without changing scope or replay identity", () => {
	const botRecord = bot({ canWrite: true });
	const botStore = store(botRecord);
	const target = resolveBotPlanTarget(botStore, botRecord.agentId);
	if (target.kind !== "local") throw new Error("fixture did not resolve locally");
	const original = request({ authority: { writePaths: ["/repo/src"], path: "/repo" }, isolation: "worktree" });

	const result = buildBotPlanWorkerRequest({
		request: original,
		target,
		store: botStore,
		workerModelPinPolicy: modelPolicy,
	});

	expect(result.messageReplayKey).toBe(original.messageReplayKey);
	expect(result.planStep).toEqual(placement);
	expect(result.authority).toMatchObject({
		model: { provider: "openai", modelId: "gpt-test" },
		modelChosenBy: "owner",
		writePaths: ["/repo/src"],
		path: "/repo",
	});
	expect(result.profileId).toBeUndefined();
	expect(result).toMatchObject({ botSoul: "Read carefully.", isolation: "worktree" });
	expect(result.instructions).toContain("Inspect the parser.");
	expect(result.instructions).toContain("Remember the project conventions.");
	expect(result.preferredAgentId).toBeUndefined();
	expect(botStore.composeBotUnifiedMemoryContext).toHaveBeenCalledWith("reviewer");
});

it("refuses profile memory for tainted work and prevents read-only bots from receiving write paths", () => {
	const botRecord = bot();
	const botStore = store(botRecord);
	const target = resolveBotPlanTarget(botStore, botRecord.agentId);
	if (target.kind !== "local") throw new Error("fixture did not resolve locally");

	expect(() =>
		buildBotPlanWorkerRequest({
			request: request({ turnOrigin: { v: 1, k: "inbound-channel", thirdParty: true } }),
			target,
			store: botStore,
			workerModelPinPolicy: modelPolicy,
		}),
	).toThrow(/third-party origin/);
	expect(() =>
		buildBotPlanWorkerRequest({
			request: request({ authority: { model: { provider: "another", modelId: "override" } } }),
			target,
			store: botStore,
			workerModelPinPolicy: modelPolicy,
		}),
	).toThrow(/model selection/);
	expect(() =>
		buildBotPlanWorkerRequest({
			request: request({ authority: { writePaths: ["/repo/src"] } }),
			target,
			store: botStore,
			workerModelPinPolicy: modelPolicy,
		}),
	).toThrow(/read-only bot/);
	expect(botStore.composeBotUnifiedMemoryContext).not.toHaveBeenCalled();
});

it("persists and restores the named bot plan placement on the native attempt dispatch", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-bot-plan-placement-"));
	try {
		const options = {
			orchestrationHome: ownerOrchestrationHome(directory),
			sessionId: "bot-plan-placement-session",
		};
		const ledger = new DelegationOrchestrationLedger(options);
		const contract = createWorkerExecutionContract({
			worker: {
				profile: readerProfile("bot-plan-reader", "gpt-test"),
				modelBinding: { provider: "harness-script", modelId: "gpt-test", thinkingLevel: "off" },
				authority: {
					cwd: directory,
					capabilities: ["filesystem.read"],
					toolNames: ["read"],
					readPaths: [directory],
					writePaths: [],
					deniedPaths: [],
					budget: { maxTokens: 100_000 },
				},
				resourcePointers: [],
			},
		});
		const attempt = ledger.prepare({
			laneId: "plan-p1-inspect-task",
			instructions: "Inspect the parser.",
			controlMessageId: "control-plan-p1-inspect-v1",
			executionContract: contract,
			requiredCapabilities: [],
			planPlacement: placement,
		});

		const restored = new DelegationOrchestrationLedger(options).runtime.getSnapshot();
		expect(restored.attempts[attempt.attemptId]?.dispatch.placement).toEqual(placement);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
