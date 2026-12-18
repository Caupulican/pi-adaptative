import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel, Type } from "@caupulican/pi-ai";
import { expect, it } from "vitest";
import { WorkerConversationStore } from "../src/core/delegation/worker-conversation-store.ts";
import {
	prepareWorkerAttemptPrompt,
	workerAttemptProviderTools,
	workerCacheRetention,
} from "../src/core/delegation/worker-system-prompt.ts";
import {
	projectWorkerAttemptTask,
	reconcileWorkerTaskContext,
} from "../src/core/delegation/worker-transcript-projection.ts";
import { isolatedProviderSession, transportSessionOptions } from "../src/core/provider-session-identity.ts";
import { ownerOrchestrationHome, ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import type { AgentTool } from "../src/kernel/types.ts";

it("weakly indexes worker cores while active views still share and fence the exact core", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-worker-core-cache-"));
	try {
		const agentDir = join(dir, "agent");
		const parent = SessionManager.create(dir, ownerSessionStorageRoots(agentDir));
		const store = new WorkerConversationStore();
		const roots = { agentDir, orchestrationHome: ownerOrchestrationHome(agentDir) };
		const first = store.ensure({
			...roots,
			parentSessionId: parent.getSessionId(),
			logicalAgentId: "cache-retention-worker",
			cwd: dir,
			resourceProfileNames: [],
			contextPointers: [],
		});
		const context = first.getResumeContext();
		const sessionFile = context.sessionFile;
		if (!sessionFile) throw new Error("Expected a persisted worker transcript");

		const cache = (
			store as unknown as {
				cachedCores: { references: Map<string, WeakRef<object>> };
			}
		).cachedCores;
		expect(cache.references.get(sessionFile)).toBeInstanceOf(WeakRef);
		const second = store.open({ ...roots, resumeContext: context, expectedLogicalAgentId: "cache-retention-worker" });
		expect((second as unknown as { core: unknown }).core).toBe((first as unknown as { core: unknown }).core);

		const cursor = first.captureTranscriptCommitCursor();
		expect(() => store.clearCache()).toThrow(/active transcript commit/);
		second.abortTranscriptCommit(cursor);
		store.clearCache();
		expect(cache.references.size).toBe(0);
		const reopened = store.open({
			...roots,
			resumeContext: context,
			expectedLogicalAgentId: "cache-retention-worker",
		});
		expect(reopened.getResumeContext()).toEqual(second.getResumeContext());
		expect(reopened.getResumeContext().sessionFile).toBe(sessionFile);
		expect(() =>
			new WorkerConversationStore().open({
				...roots,
				resumeContext: { ...context, cwd: agentDir },
				expectedLogicalAgentId: "cache-retention-worker",
			}),
		).toThrow(/session header changed identity/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("shares sibling affinity and keeps legacy worker guidance on resume", () => {
	const model = getModel("openai", "gpt-4o");
	if (!model) throw new Error("Expected the worker fixture model.");
	const input = {
		parentSessionId: "parent",
		model,
		toolSurface: { allowedTools: [] },
		workerContextFiles: [],
		laneCapability: undefined,
	};
	const first = prepareWorkerAttemptPrompt(
		{ ...input, personaGuidance: "Read the glossary." },
		"Inspect.",
		[],
		(context) => {
			expect(context).toContain("Read the glossary.");
			return true;
		},
	);
	const second = prepareWorkerAttemptPrompt(
		{ ...input, personaGuidance: "Report concisely." },
		"Inspect.",
		[],
		() => true,
	);
	expect(first.systemPrompt).toBe(second.systemPrompt);
	expect(first.promptCacheKey).toBe(second.promptCacheKey);
	const legacy = { role: "user" as const, content: "Inspect.", timestamp: 1 };
	const resumed = prepareWorkerAttemptPrompt(
		{ ...input, personaGuidance: "Read the glossary." },
		"Inspect.",
		[],
		() => reconcileWorkerTaskContext(undefined, legacy, "attempt", legacy.content, () => legacy.content) === true,
	);
	expect(resumed.systemPrompt).toContain("Read the glossary.");
	expect(resumed.promptCacheKey).not.toBe(first.promptCacheKey);

	const task = projectWorkerAttemptTask("attempt", legacy.content, undefined, "Read the glossary.");
	expect(reconcileWorkerTaskContext(undefined, task, "attempt", legacy.content, () => undefined)).toBe(true);
	expect(task.content).toContain("Read the glossary.");
});

it("requests extended retention only for qualifying reusable or tool-enabled openings", () => {
	const history = [{ role: "user" as const, content: "x".repeat(4 * 4097), timestamp: 1 }];
	expect(workerCacheRetention("", [], history, true)).toBe("long");
	expect(workerCacheRetention("", [], history, false)).toBe("short");
	expect(workerCacheRetention("", [], [], true)).toBe("short");
	expect(workerCacheRetention("", [], [{ ...history[0]!, content: "x".repeat(4 * 4096) }], true)).toBe("short");
});

it("separates Command Code worker identity from the owner, model, prompt and shared cache key", () => {
	const model = getModel("command-code", "claude-sonnet-4-6");
	if (!model) throw new Error("Expected the Command Code fixture model.");
	const owner = "local-owner";
	const options = { systemPrompt: "Inspect.", promptCacheKey: "shared", conversationId: "local-owner/worker:a" };
	const first = isolatedProviderSession(model, owner, options);
	const resumed = isolatedProviderSession({ ...model, id: "replacement" }, owner, {
		...options,
		systemPrompt: "Follow up.",
		promptCacheKey: "different",
	});
	const sibling = isolatedProviderSession(model, owner, { ...options, conversationId: "local-owner/worker:b" });
	const fork = isolatedProviderSession(model, "other-owner", options);
	expect(transportSessionOptions(model, first, { getSessionId: () => owner })?.sessionId).toBe(owner);
	expect(first.sessionId).not.toBe(owner);
	expect(first.transportSessionId).not.toBe(first.sessionId);
	expect(first.transportSessionId).not.toContain(owner);
	expect(first.conversationId).toBe(options.conversationId);
	expect(resumed.sessionId).toBe(first.sessionId);
	expect(resumed.transportSessionId).toBe(first.transportSessionId);
	expect(sibling.promptCacheKey).toBe(first.promptCacheKey);
	expect(sibling.sessionId).toBe(first.sessionId);
	expect(sibling.transportSessionId).not.toBe(first.transportSessionId);
	expect(fork.sessionId).not.toBe(first.sessionId);
	expect(fork.transportSessionId).not.toBe(first.transportSessionId);
	const anonymous = { systemPrompt: "Inspect." };
	const a = isolatedProviderSession(model, owner, anonymous);
	const b = isolatedProviderSession(model, owner, anonymous);
	expect(a.sessionId).toBe(first.sessionId);
	expect(a.transportSessionId).toBe(a.conversationId);
	expect(a.transportSessionId).not.toBe(b.transportSessionId);
});

it("preserves the persisted native owner on the shared transport and refuses stale worker handoffs", () => {
	const model = getModel("command-code", "claude-sonnet-4-6");
	if (!model) throw new Error("Expected the Command Code fixture model.");
	const sessionId = "0192a6ed-fe92-7d73-aa8a-1c092c721c3d";
	const session = { getSessionId: () => sessionId };
	const root = { sessionId };
	expect(transportSessionOptions(model, root, session)).toBe(root);
	const worker = isolatedProviderSession(model, sessionId, { systemPrompt: "Inspect.", conversationId: "child" });
	expect(worker.sessionId).not.toContain(sessionId);
	const handoff = transportSessionOptions(model, worker, session);
	expect(handoff?.sessionId).toBe(sessionId);
	expect(handoff?.transportSessionId).toBe(worker.transportSessionId);
	expect(worker.sessionId).not.toBe(sessionId);
	expect(() => transportSessionOptions(model, worker, { getSessionId: () => "another-session" })).toThrow(
		"Command Code session changed",
	);
});

it("routes compatible Command Code calls by worker while other providers keep their existing affinity", () => {
	const model = getModel("openai", "gpt-4o");
	if (!model) throw new Error("Expected the worker fixture model.");
	const options = { systemPrompt: "Inspect.", promptCacheKey: "shared", conversationId: "worker-a" };
	const compatible = {
		...model,
		api: "openai-responses" as const,
		baseUrl: "https://api.commandcode.ai/inference/v1",
	};
	const first = isolatedProviderSession(compatible, "owner", options);
	const sibling = isolatedProviderSession(compatible, "owner", { ...options, conversationId: "worker-b" });
	expect(first.sessionId).toBe(first.transportSessionId);
	expect(first.sessionId).not.toBe(sibling.sessionId);
	expect(first.promptCacheKey).toBe(sibling.promptCacheKey);
	expect(first.sessionId).not.toContain("worker-a");
	const other = isolatedProviderSession(model, "owner", options);
	expect(other.sessionId).toBe("shared");
	expect(other.transportSessionId).toMatch(/^lane:isolated-conversation:[a-f0-9]{32}$/);
	expect(isolatedProviderSession(model, "owner", { systemPrompt: "Inspect." })).toMatchObject({
		sessionId: expect.stringMatching(/^lane:isolated:[a-f0-9]{32}$/),
		transportSessionId: undefined,
		promptCacheKey: undefined,
	});
});

it("keeps a small harness disclosure eager and rejects oversized scoped context before persistence", () => {
	const model = getModel("openai", "gpt-4o");
	if (!model) throw new Error("Expected the worker fixture model.");
	const tool = (name: string): AgentTool => ({
		name,
		label: name,
		description: "Inspect the requested record. ".repeat(50),
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: undefined }),
	});
	const tools = [tool("tool_search"), ...Array.from({ length: 12 }, (_, index) => tool(`tool_${index}`))];
	expect(workerAttemptProviderTools(model, tools)).toEqual(tools.slice(1));
	expect(() =>
		prepareWorkerAttemptPrompt(
			{
				parentSessionId: "parent",
				model,
				toolSurface: { allowedTools: [] },
				workerContextFiles: [],
				laneCapability: { class: "lean", systemPromptMaxChars: 500 },
				personaGuidance: "x".repeat(501),
			},
			"Inspect.",
			[],
			() => {
				throw new Error("Context was persisted.");
			},
		),
	).toThrow(/worker task context exceeds/);
});
