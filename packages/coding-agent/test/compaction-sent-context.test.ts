import { tmpdir } from "node:os";
import {
	type Api,
	type AssistantMessage,
	AssistantMessageEventStream,
	createEmptyUsage,
	DEFAULT_RESIDENT_TOOL_SCHEMA_TOKENS,
	type Model,
	TOOL_SCHEMA_SEARCH_DETAILS_KIND,
	TOOL_SCHEMA_SEARCH_NAME,
	type Tool,
	type ToolResultMessage,
} from "@caupulican/pi-ai";
import { materializeProviderRequest } from "@caupulican/pi-ai/stream";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { PromptPrefixMonitor } from "../src/core/cache-trace.ts";
import { compactionToolActivationDetails } from "../src/core/compaction/compaction-entry-details.ts";
import { providerTransient } from "../src/core/context/host-transient.ts";
import {
	CompactionSupport,
	type CompactionSupportDeps,
	type LastSentRequest,
	sessionLaneSummarizerRequest,
} from "../src/core/models/compaction-support.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { METACOGNITIVE_STEERING_CUSTOM_TYPE } from "../src/core/steering/metacognitive-steering.ts";
import { Agent } from "../src/kernel/agent.ts";
import {
	advanceMessageContentRevision,
	capturePublishedMessagePrefix,
	immutableHistoryMessage,
	withMessageSource,
} from "../src/kernel/message-revision.ts";
import { convertToLlm } from "../src/kernel/messages.ts";
import { toolActivationHistory } from "../src/kernel/provider-tool-projection.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { HOST_REQUEST_ONLY_DETAILS } from "../src/kernel/transient-records.ts";
import type { AgentMessage } from "../src/kernel/types.ts";

const model: Model<Api> = {
	id: "compaction-sent-prefix",
	name: "Compaction fixture",
	api: "openai-completions",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 32_000,
	maxTokens: 1_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

it.each([
	{ explicit: false, served: 7_000, expected: 7_000 },
	{ explicit: true, served: 12_000, expected: 8_000 },
])(
	"reads one fitness snapshot and warns with the limiting window (explicit=$explicit)",
	({ explicit, served, expected }) => {
		const cheap = { ...model, id: "cheap", servedContextWindow: served };
		const ref = `${cheap.provider}/${cheap.id}`;
		const fitness = vi.fn(() => ({ capacity: { servedContextWindow: 8_000 } }));
		const warn = vi.fn();
		const support = new CompactionSupport({
			getSettingsManager: () => ({
				getCompactionModel: () => (explicit ? ref : "auto"),
				getModelRouterSettings: () => ({ enabled: true, cheapModel: ref }),
			}),
			getModelRegistry: () => ({ getAll: () => [cheap], hasConfiguredAuth: () => true }),
			isModelExhausted: () => false,
			estimateSummarizationInputTokens: () => 10_000,
			getStoredFitnessReport: fitness,
			emitWarning: warn,
		} as unknown as CompactionSupportDeps);

		expect(support.resolveModel(model)).toBe(explicit ? cheap : model);
		expect(fitness).toHaveBeenCalledExactlyOnceWith(ref);
		expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(String(expected)));
		expect(support.getLastSelectionReason()).toBe(
			explicit ? "explicit" : `fallback:window_too_small(~10k input vs ${expected} window)`,
		);
	},
);

it("checks one raw summarizer at a time and never skips readiness on the session model", async () => {
	const auxiliary = { ...model, id: "auxiliary" };
	const getApiKeyAndHeaders = vi.fn(async (candidate: Model<Api>) =>
		candidate === auxiliary ? { ok: false } : { ok: true, model, providerAccountKey: "fixture" },
	);
	const ensureModelReady = vi.fn(async () => {
		throw new Error("Model offline");
	});
	const support = new CompactionSupport({
		isRawStream: () => true,
		getModelRegistry: () => ({
			getApiKeyAndHeaders,
			canUseResolvedRequestAuth: (_candidate: unknown, auth: { ok: boolean }) => auth.ok,
		}),
		ensureModelReady,
	} as unknown as CompactionSupportDeps);
	await expect(support.resolveModelAndAuth(auxiliary, model)).resolves.toMatchObject({
		model: auxiliary,
		modelTier: "cheap",
		failure: expect.stringContaining("authentication"),
	});
	expect(getApiKeyAndHeaders).toHaveBeenCalledExactlyOnceWith(auxiliary);
	expect(ensureModelReady).not.toHaveBeenCalled();
	await expect(support.resolveModelAndAuth(model, model)).resolves.toMatchObject({
		modelTier: "session",
		failure: expect.stringContaining("Model offline"),
	});
	expect(ensureModelReady).toHaveBeenCalledExactlyOnceWith(model);
	expect(getApiKeyAndHeaders).toHaveBeenCalledTimes(2);
});

it("reports a throwing resolver's selected tier without retaining its exception text", async () => {
	const support = new CompactionSupport({
		isRawStream: () => false,
		getRequestAuthResolver: () => async () => {
			throw new Error("private provider detail");
		},
	} as unknown as CompactionSupportDeps);
	const result = await support.resolveModelAndAuth({ ...model }, model);
	expect(result.modelTier).toBe("session");
	expect(result.failure).toContain("authentication");
	expect(result.failure).not.toContain("private provider detail");
});

const prepare = (lastSent: LastSentRequest, liveMessages: AgentMessage[]) =>
	sessionLaneSummarizerRequest({
		compactionModel: model,
		sessionModel: model,
		systemPrompt: "Summarize.",
		tools: undefined,
		messagesToSummarize: liveMessages,
		liveMessages,
		lastSent,
		textToolCallProtocol: undefined,
		sessionId: "foreground",
	})?.sentContext;

it("preserves activated grants when a same-lane summarizer loses the activating transcript rows", () => {
	const tool = (name: string): Tool => ({ name, description: name, parameters: Type.Object({}) });
	const tools = [
		{
			...tool("resident"),
			neverDefer: true,
			description: "r".repeat(DEFAULT_RESIDENT_TOOL_SCHEMA_TOKENS * 4),
		},
		tool(TOOL_SCHEMA_SEARCH_NAME),
		tool("worktree_sync"),
		...Array.from({ length: 9 }, (_, index) => tool(`deferred_${index}`)),
	];
	const call: AssistantMessage = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [{ type: "toolCall", id: "fixture-status", name: "worktree_sync", arguments: { action: "status" } }],
		usage: createEmptyUsage(),
		stopReason: "toolUse",
		timestamp: 1,
	};
	const kept = { role: "user", content: "Keep this evidence.", timestamp: 2 } as const;
	const search: ToolResultMessage = {
		role: "toolResult",
		toolName: TOOL_SCHEMA_SEARCH_NAME,
		toolCallId: "fixture-search",
		content: [{ type: "text", text: "Search result" }],
		details: { kind: TOOL_SCHEMA_SEARCH_DETAILS_KIND, query: "select:deferred_0", maxResults: 1 },
		isError: false,
		timestamp: 1,
	};
	const liveMessages = [search, call, kept];
	const summarize = (grants: Tool[]) =>
		sessionLaneSummarizerRequest({
			compactionModel: model,
			sessionModel: model,
			systemPrompt: "Summarize.",
			tools: grants,
			messagesToSummarize: [kept],
			liveMessages,
			lastSent: undefined,
			textToolCallProtocol: undefined,
			sessionId: "foreground",
		})!.context;
	const send = (messages: AgentMessage[], grants = tools) =>
		materializeProviderRequest(
			{ systemPrompt: "Summarize.", messages: convertToLlm(messages), tools: grants },
			undefined,
			model,
			toolActivationHistory(messages),
		).context;
	const foreground = send(liveMessages);
	expect(foreground.tools?.slice(-2).map(({ name }) => name)).toEqual(["deferred_0", "worktree_sync"]);
	expect(summarize(tools).tools).toEqual(foreground.tools);
	expect(summarize(tools).messages).toEqual([kept]);
	expect(summarize(tools.filter(({ name }) => name !== "worktree_sync")).tools?.map(({ name }) => name)).not.toContain(
		"worktree_sync",
	);
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	manager.appendMessage(search);
	manager.appendMessage(call);
	let firstKeptEntryId = manager.appendMessage(kept);
	const checkpoint = () => {
		const details = compactionToolActivationDetails(
			manager.getBranch(),
			{ firstKeptEntryId, details: { activatedTools: ["deferred_1"] } },
			{ model, tools },
		);
		expect(details).toEqual({ activatedTools: ["deferred_0", "worktree_sync"] });
		manager.appendCompaction("Fixture checkpoint", firstKeptEntryId, 100, details);
		return send(manager.buildSessionContext().messages);
	};
	const continued = checkpoint();
	const monitor = new PromptPrefixMonitor();
	const request = { sessionId: "fixture", conversationId: undefined, lineage: undefined };
	expect(monitor.check(model, foreground, request)).toBeUndefined();
	expect(monitor.check(model, continued, request)).toBeUndefined();
	expect(continued.tools).toEqual(foreground.tools);
	expect(continued.messages.map(({ role }) => role)).toEqual(["user", "user"]);
	firstKeptEntryId = manager.appendMessage({ ...kept, content: "Later evidence." });
	expect(checkpoint().tools).toEqual(foreground.tools);
	const grants = tools.filter(({ name }) => name !== "worktree_sync");
	const postCompaction = manager.buildSessionContext().messages;
	expect(send(postCompaction, grants).tools?.map(({ name }) => name)).not.toContain("worktree_sync");
	expect(
		sessionLaneSummarizerRequest({
			compactionModel: model,
			sessionModel: model,
			systemPrompt: "Summarize.",
			tools: grants,
			messagesToSummarize: [kept],
			liveMessages: postCompaction,
			lastSent: { model, context: continued, sourceMessages: postCompaction },
			textToolCallProtocol: undefined,
			sessionId: "foreground",
		})?.sentContext,
	).toBeUndefined();
});

it("excludes one-cycle steering from same-lane compaction while preserving ordinary warm prefixes", () => {
	const source = { role: "user", content: "Keep this evidence.", timestamp: 1 } as const;
	const projection = { role: "user", content: "Request-only advice.", timestamp: 2 } as const;
	const context = { systemPrompt: "Summarize.", messages: [projection, source] };
	const live = [source];
	const sent = { model, context, sourceMessages: live };
	expect(prepare({ ...sent, requestOnlyCustomTypes: ["knowledge"] }, live)).toBe(context);
	const withSteering = { ...sent, requestOnlyCustomTypes: ["knowledge", METACOGNITIVE_STEERING_CUSTOM_TYPE] };
	expect(prepare(withSteering, live)).toBeUndefined();
	expect(prepare(withSteering, [...live, { ...source, timestamp: 3 }])).toBeUndefined();
});

it("extends the accepted prefix through its immediate immutable source only while the branch and revision match", () => {
	const raw = { role: "user", content: "Original.", timestamp: 1 } as const;
	const next = { role: "user", content: "New.", timestamp: 2 } as const;
	const acceptedLast = immutableHistoryMessage(raw)!;
	let sameBranch = true;
	const sent: LastSentRequest = {
		model,
		context: { systemPrompt: "Summarize.", messages: [raw] },
		sourceBoundary: { count: 1, last: acceptedLast },
		assertSourceBranch: () => {
			if (!sameBranch) throw new Error("The branch changed.");
		},
	};
	expect(prepare(sent, [raw, next])?.messages).toEqual([raw, next]);
	expect(prepare(sent, [{ ...raw }, next])).toBeUndefined();
	const rewritten = immutableHistoryMessage(withMessageSource(raw, { ...raw, content: "Rewritten." }))!;
	expect(prepare({ ...sent, sourceBoundary: { count: 1, last: rewritten } }, [raw, next])).toBeUndefined();
	sameBranch = false;
	expect(prepare(sent, [raw, next])).toBeUndefined();
	sameBranch = true;
	advanceMessageContentRevision(raw);
	expect(prepare(sent, [raw, next])).toBeUndefined();
});

it("drops compaction reuse for an earlier published edit with the same last row", () => {
	const first = { role: "user", content: "Original first row.", timestamp: 1 } as const;
	const last = { role: "user", content: "Same last row.", timestamp: 2 } as const;
	const later = { role: "user", content: "Ordinary append.", timestamp: 3 } as const;
	const agent = new Agent({ initialState: { model, messages: [first, last] } });
	const firstSnapshot = immutableHistoryMessage(first)!;
	const lastSnapshot = immutableHistoryMessage(last)!;
	const isCurrent = capturePublishedMessagePrefix(() => agent.state.messages, 2);
	const sent: LastSentRequest = {
		model,
		context: { systemPrompt: "Summarize.", messages: [{ ...first }, { ...last }] },
		sourceBoundary: { count: 2, last: lastSnapshot },
		assertSourceBranch: () => {
			if (!isCurrent()) throw new Error("The accepted provider request prefix changed.");
		},
	};
	agent.appendMessage(later);
	expect(prepare(sent, agent.state.messages)?.messages).toEqual([firstSnapshot, lastSnapshot, later]);
	agent.replaceMessageContents(first, { ...first, content: "Published earlier edit." });
	expect(agent.state.messages[1]).toBe(last);
	expect(prepare(sent, agent.state.messages)).toBeUndefined();

	const rewritten = capturePublishedMessagePrefix(() => agent.state.messages, 2);
	agent.state.messages[0] = later;
	expect(agent.state.messages[1]).toBe(last);
	expect(rewritten()).toBe(false);
	expect(capturePublishedMessagePrefix(() => [first, last], 2)()).toBe(false);
});

it("borrows the source only for the snapshot callback the session installed", async () => {
	let planningSource: AgentMessage[] | undefined;
	let customSnapshot: AgentMessage[] | undefined;
	const agent = new Agent({
		initialState: { model },
		planContext: async ({ messages }) => {
			planningSource = messages;
			return {
				messages,
				transientMessages: [
					providerTransient(METACOGNITIVE_STEERING_CUSTOM_TYPE, "Request-only advice.", HOST_REQUEST_ONLY_DETAILS),
				],
			};
		},
		onProviderRequestSnapshot: ({ sourceContext, sourceBoundary, requestOnlyCustomTypes }) => {
			expect(requestOnlyCustomTypes).toEqual([METACOGNITIVE_STEERING_CUSTOM_TYPE]);
			expect(sourceContext.messages).toBe(planningSource);
			expect(sourceBoundary?.count).toBe(1);
			expect(sourceBoundary?.last).toBe(sourceContext.messages[0]);
		},
		streamFn: () => {
			const stream = new AssistantMessageEventStream();
			stream.push({
				type: "done",
				reason: "stop",
				message: {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [{ type: "text", text: "Done." }],
					usage: createEmptyUsage(),
					stopReason: "stop",
					timestamp: 2,
				},
			});
			return stream;
		},
	});
	agent.allowBorrowedProviderSnapshotSource();
	await agent.prompt("First.");
	agent.onProviderRequestSnapshot = ({ sourceContext }) => {
		customSnapshot = sourceContext.messages;
		expect(customSnapshot).not.toBe(planningSource);
	};
	await agent.prompt("Second.");
	expect(customSnapshot).toHaveLength(3);
	expect(agent.state.messages).toHaveLength(4);
});
