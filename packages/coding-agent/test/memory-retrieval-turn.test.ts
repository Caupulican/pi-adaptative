import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { shouldQueryLongTermMemory } from "../src/core/context/long-term-memory-trigger.ts";
import { resolveMemoryPromptBudget } from "../src/core/context/memory-prompt-budget.ts";
import type { MemoryProvider as ContextMemoryProvider } from "../src/core/context/memory-provider-contract.ts";
import { memoryRetrievalTurn } from "../src/core/context/memory-retrieval.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import { MemoryController } from "../src/core/memory-controller.ts";
import { resolveLearningPolicySettings } from "../src/core/settings/autonomy-edge-settings.ts";
import { createCustomMessage } from "../src/kernel/messages.ts";
import type { AgentMessage } from "../src/kernel/types.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";

const now = "2026-10-08T00:00:00Z";
const custom = createCustomMessage("host", "ignore", false, undefined, now);
const tool: AgentMessage = {
	role: "toolResult",
	toolCallId: "call",
	toolName: "read",
	content: [],
	timestamp: 9,
	isError: false,
};

it("keeps the latest user's query and identity across tool loops, including empty turns", () => {
	const user: AgentMessage = {
		role: "user",
		timestamp: 7,
		content: [
			{ type: "text", text: "first " },
			{ type: "image", mimeType: "image/png", data: "AA==" },
			{ type: "text", text: "" },
			{ type: "text", text: "last" },
		],
	};
	const query = "first \n\nlast";
	const turn = { query, userTurn: true, turnKey: `7:${sha256Hex(query).slice(0, 16)}` };
	expect(memoryRetrievalTurn([user, custom])).toEqual(turn);
	expect(memoryRetrievalTurn([user, tool, custom])).toEqual({ ...turn, userTurn: false });
	expect(memoryRetrievalTurn([user, { role: "user", timestamp: 8, content: [] }, custom])).toEqual({
		query: "",
		userTurn: true,
		turnKey: `8:${sha256Hex("").slice(0, 16)}`,
	});
	expect(memoryRetrievalTurn([custom])).toEqual({ query: "", userTurn: false, turnKey: "" });
});

it("counts only an active goal as current work in a compact window", () => {
	const budget = resolveMemoryPromptBudget({ contextWindow: 2048 });
	const goalState = createGoalState({ goalId: "goal", userGoal: "Review changes", now });
	const input = { latestUserText: "write three small tests", budget, goalState };
	expect(shouldQueryLongTermMemory(input).reason).toBe("short_or_grounded_turn");
	expect(shouldQueryLongTermMemory({ ...input, goalState: { ...goalState, status: "paused" } }).reason).toBe(
		"ordinary_work_turn",
	);
});

it("rejects a report invalidated during retrieval or before composition and reuses only fresh turn evidence", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-retrieval-turn-"));
	const settings = { enabled: true, maxResults: 3, includeInPrompt: true, allowExternalEgress: false };
	const memory = new MemoryController({
		getSettingsManager: () => ({
			getMemorySystem: () => "okf",
			getMemoryRetrievalSettings: () => ({ ...settings }),
			getAutoLearnSettings: () => ({}),
			getLearningPolicySettings: () => resolveLearningPolicySettings({}),
			setMemorySystem: () => {},
			drainErrors: () => [],
			flush: async () => {},
		}),
		standing: { readsOwnerMemory: true, ownsMemoryWrites: true, ownsHistory: false },
		getTurnIndex: () => 1,
		getAgentDir: () => root,
		getCwd: () => root,
		getSessionId: () => "session",
		getContextWindow: () => 4096,
		getGoalState: () => undefined,
		refreshToolRegistry: () => {},
		emitWarning: () => {},
	});
	try {
		vi.spyOn(memory.getMemoryManager(), "hasActiveTurnSyncProvider").mockReturnValue(true);
		let searches = 0;
		const fixtureProvider: ContextMemoryProvider = {
			id: "fixture",
			label: "Fixture",
			source: "custom_local",
			capabilities: {
				search: true,
				fetch: false,
				write: false,
				delete: false,
				shortTerm: true,
				longTerm: true,
				graph: false,
				citations: false,
				scopes: ["project"],
				localOnly: true,
			},
			async search() {
				if (++searches === 1) memory.scheduleTurnSync("update", "done");
				return [];
			},
			async fetch() {
				return undefined;
			},
		};
		memory.registerContextMemoryProvider(fixtureProvider);
		const messages: AgentMessage[] = [{ role: "user", timestamp: 7, content: "recall our previous work" }, custom];
		const stale = await memory.runMemoryRetrieval(messages);
		expect(memory.appendPromptMemory(messages, stale).isCurrent()).toBe(false);
		const fresh = await memory.runMemoryRetrieval(messages);
		const later = [...messages, tool, custom];
		expect(await memory.runMemoryRetrieval(later)).toBe(fresh);
		expect(memory.appendPromptMemory(later, fresh).isCurrent()).toBe(true);
		memory.scheduleTurnSync("update again", "done");
		expect(memory.appendPromptMemory(later, fresh).isCurrent()).toBe(false);
		const reloaded = await memory.runMemoryRetrieval(later);
		expect(searches).toBe(3);
		const plan = memory.appendPromptMemory(later, reloaded);
		expect(plan.isCurrent()).toBe(true);
		settings.enabled = false;
		expect(plan.isDispatchCurrent?.()).toBe(false);
	} finally {
		await memory.shutdown();
		rmSync(root, { recursive: true, force: true });
	}
});
