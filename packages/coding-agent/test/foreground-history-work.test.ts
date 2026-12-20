import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	type Api,
	AssistantMessageEventStream,
	type Context,
	createEmptyUsage,
	type Message,
	type Model,
} from "@caupulican/pi-ai";
import { observeHistoryWork, providerMessagePrefix } from "@caupulican/pi-ai/history-work";
import { expect, it, vi } from "vitest";
import { ContextEngine, laneFingerprintForModel } from "../src/core/context-engine/index.ts";
import { ContextPipeline } from "../src/core/context-pipeline.ts";
import { nativeTaskControl, projectWorkerAttemptTask } from "../src/core/delegation/worker-transcript-projection.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { ProviderRequestContextController } from "../src/core/provider-request-context-controller.ts";
import { ProviderRequestRuntimeController } from "../src/core/provider-request-runtime-controller.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { Agent } from "../src/kernel/agent.ts";
import {
	estimateCharacterTokens,
	estimateContextTokens,
	MessageTokenTotals,
} from "../src/kernel/compaction/message-tokens.ts";
import type { AgentContext, AgentLoopConfig } from "../src/kernel/loop-config.ts";
import {
	advanceMessageContentRevision,
	createVersionedMessageHistory,
	immutableHistoryMessage,
} from "../src/kernel/message-revision.ts";
import { convertToLlm } from "../src/kernel/messages.ts";
import { startPlannedAgentProviderRequestWithId } from "../src/kernel/provider-request-planner.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { createToolFailureContextMemory } from "../src/kernel/tool-failure-memory.ts";

const model: Model<Api> = {
	id: "foreground",
	name: "Foreground fixture",
	api: "openai-responses",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 1_000_000,
	maxTokens: 1_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function fixturePipeline(
	directory: string,
	sessionManager: SessionManager,
	settings: SettingsManager,
	getTurnIndex: () => number,
	getModel = () => model,
) {
	const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
	return new ContextPipeline({
		getTurnIndex,
		getSessionManager: () => sessionManager,
		getSettingsManager: () => settings,
		getModelRegistry: () => registry,
		getModel,
		getAgentDir: () => directory,
		getCwd: () => directory,
		getActiveToolNames: () => [],
		isDisposed: () => false,
		getMemoryManager: () => ({ getContextMarkers: () => [] }),
		addSpawnedUsage: () => undefined,
		runIsolatedCompletion: async () => {
			throw new Error("The foreground fixture does not run a curation model.");
		},
	});
}

it("extends a raw token count only for appended messages and invalidates it on rewrite", () => {
	const totals = new MessageTokenTotals();
	const reads = vi.spyOn(totals, "tokensFor");
	const start = { role: "user" as const, content: "open", timestamp: 1 };
	const messages = createVersionedMessageHistory([immutableHistoryMessage(start)!]);
	expect(totals.measure(messages)).toEqual({ tokens: estimateCharacterTokens(messages), requests: 0 });
	reads.mockClear();
	totals.measure(messages);
	expect(reads).not.toHaveBeenCalled();
	messages.push(
		immutableHistoryMessage({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "text", text: "ok" }],
			stopReason: "stop",
			timestamp: 2,
			usage: { ...createEmptyUsage(), input: 1000, totalTokens: 1000 },
		})!,
	);
	expect(totals.measure(messages)).toEqual({ tokens: estimateCharacterTokens(messages), requests: 1 });
	expect(reads).toHaveBeenCalledExactlyOnceWith(messages[1]);
	expect(totals.estimateContext(messages).tokens).toBe(1000);
	const tail = { ...start, content: "an extended follow-up", timestamp: 3 };
	messages.push(immutableHistoryMessage(tail)!);
	expect(totals.estimateContext(messages)).toEqual(estimateContextTokens(messages));
	const alternate = [messages[0]!, tail];
	for (const history of [messages, alternate, messages, messages.slice(0, 1)]) {
		expect(totals.measure(history).tokens).toBe(estimateCharacterTokens(history));
		expect(totals.estimateContext(history)).toEqual(estimateContextTokens(history));
	}
	messages[1] = immutableHistoryMessage({ ...start, timestamp: 4 })!;
	expect(totals.measure(messages)).toEqual({ tokens: estimateCharacterTokens(messages), requests: 0 });
	expect(totals.estimateContext(messages).lastUsageIndex).toBeNull();
	const mutable = [start];
	const before = totals.measure(mutable).tokens;
	advanceMessageContentRevision(start);
	start.content = "the same message with different contents";
	expect(totals.measure(mutable).tokens).toBeGreaterThan(before);
	expect(totals.measure(mutable).tokens).toBe(estimateCharacterTokens(mutable));
});

it("keeps storage previews unleased and resolves inherited readers from one lineage snapshot", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-context-storage-"));
	const session = SessionManager.inMemory(ownerSessionStorageRoots(directory), directory);
	const pipeline = fixturePipeline(directory, session, SettingsManager.inMemory({}), () => 1);
	try {
		const previous = pipeline.contextGcStorageDir();
		session.newSession();
		const current = pipeline.contextGcStorageDir();
		expect(current).not.toBe(previous);
		const lineage = vi
			.spyOn(session, "getSessionLineageIds")
			.mockReturnValue([session.getSessionId(), "missing-parent"]);
		const store = pipeline.getToolArtifactStore();
		expect(store.has("ab")).toBe(false);
		expect(store.has("cd")).toBe(false);
		expect(lineage).toHaveBeenCalledTimes(1);
		expect(existsSync(dirname(current))).toBe(false);
		const { ref } = store.write({ kind: "tool_output", content: "local", createdAtTurn: 1, reproducible: false });
		expect(pipeline.contextGcStorageDir()).toBe(current);
		expect(existsSync(join(dirname(current), "artifacts", `${ref.id}.payload`))).toBe(true);
		expect(existsSync(dirname(previous))).toBe(false);
	} finally {
		pipeline.releaseContextStorageOnDispose();
		rmSync(directory, { recursive: true, force: true });
	}
	expect(() => pipeline.contextGcStorageDir()).toThrow("storage has been released");
});

it("clears a missing curator refusal when the owner disables curation before compaction", () => {
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const settings = SettingsManager.inMemory({ contextPolicy: { curation: { enabled: true } } });
	const pipeline = fixturePipeline(process.cwd(), session, settings, () => 1);
	expect(pipeline.resolveCurationModelIfFit()).toBeUndefined();
	expect(pipeline.getContextCurationStatus().lastSkipReason).toBe("curation_model_unset");
	settings.setContextCurationSettings({ enabled: false });
	expect(pipeline.buildCompactionPreDigest(() => {})).toBeUndefined();
	expect(pipeline.getContextCurationStatus().lastSkipReason).toBeUndefined();
});

it("skips inactive policy inputs while accepting the raw view over an earlier preview", () => {
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const settings = SettingsManager.inMemory();
	const pipeline = fixturePipeline(process.cwd(), session, settings, () => 7);
	const curation = vi.spyOn(settings, "getContextCurationSettings");
	const enforcement = vi.spyOn(settings, "getContextPromptEnforcementSettings");
	const canRetrieve = vi.fn(() => true);
	const messages = [{ role: "user" as const, content: "Hi", timestamp: 1 }];
	const request = () =>
		pipeline.runPromptEnforcement(messages, { turnIndex: 7, items: [] }, undefined, {
			sourceMessages: messages,
			frozenBelow: 0,
			gcReport: pipeline.getContextGcReport(),
			canRetrieve,
		});
	expect(request().messages).toBe(messages);
	expect(curation).not.toHaveBeenCalled();
	expect(canRetrieve).not.toHaveBeenCalled();
	enforcement.mockReturnValueOnce({ enabled: true, preserveRecentMessages: 1, minChars: 1 });
	const preview = request();
	const disabled = request();
	expect(curation).toHaveBeenCalledTimes(1);
	expect(canRetrieve).toHaveBeenCalledTimes(1);
	expect(disabled.report).toEqual({ turnIndex: 7, items: [] });
	expect(pipeline.getPromptEnforcementReport()).toBe(disabled.report);
	expect(preview.isCurrent()).toBe(true);
	disabled.acceptProviderHistory!();
	expect(preview.isCurrent()).toBe(false);
});

it("passes the worker frame and model to GC and keeps failures out of foreground reports", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-worker-frame-"));
	const session = SessionManager.inMemory(ownerSessionStorageRoots(directory), directory);
	const settings = SettingsManager.inMemory({
		contextGc: { enabled: true },
		contextPolicy: { enforcement: { enabled: true } },
	});
	const foregroundModel = vi.fn(() => model);
	const pipeline = fixturePipeline(directory, session, settings, () => 1, foregroundModel);
	try {
		const foreground = pipeline.applyContextGc([], true, 0).report;
		const worker = { ...model, id: "worker" };
		const wire = { messages: [{ role: "user", content: "Carried frame", timestamp: 1 }], frameReused: true } as const;
		const gc = vi.spyOn(pipeline, "applyContextGc");
		vi.spyOn(settings, "getContextGcSettings").mockImplementationOnce(() => {
			throw new Error("worker GC unavailable");
		});
		const plan = await pipeline.planWorkerRequest(
			{
				agentId: "a",
				model: worker,
				compactionTriggerTokens: 1000,
				messages: [],
				sentPrefixCount: 0,
				toolNames: [],
				wire,
			},
			() => [],
		);
		plan.commit?.();
		expect(gc).toHaveBeenCalledWith([], false, 0, expect.objectContaining({ model: worker }), wire);
		expect(foregroundModel).not.toHaveBeenCalled();
		expect(pipeline.getContextGcReport()).toBe(foreground);
	} finally {
		pipeline.releaseContextStorageOnDispose();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("projects worker guidance before path aliasing and restores it when retention drops the full task", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-worker-guidance-"));
	const session = SessionManager.inMemory(ownerSessionStorageRoots(directory), directory);
	const pipeline = fixturePipeline(directory, session, SettingsManager.inMemory(), () => 1);
	try {
		const guidance = "Use the supplied references and cite the matching lines.";
		const task = (id: string) => {
			const body = { from: 0, to: id.length };
			const control = nativeTaskControl(
				{ parentSessionId: session.getSessionId(), dispatch: { instructions: id } },
				{ userPrompt: id, userPromptBody: body },
			);
			return projectWorkerAttemptTask(id, id, body, guidance, control);
		};
		const tasks = [task("open"), task("resume")];
		const aliases = vi.spyOn(pipeline, "applyPathAliases");
		const plan = (messages: typeof tasks) =>
			pipeline.planWorkerRequest(
				{
					agentId: "worker",
					model,
					compactionTriggerTokens: undefined,
					messages,
					sentPrefixCount: 0,
					toolNames: [],
				},
				() => [],
			);
		const initial = await plan(tasks);
		expect(aliases.mock.calls[0]![0][1]).not.toMatchObject({ content: expect.stringContaining(guidance) });
		expect(initial.messages[0]).toMatchObject({ content: expect.stringContaining(guidance) });
		expect(initial.messages[1]).toMatchObject({ content: expect.stringContaining("resume") });
		expect(initial.messages[1]).not.toMatchObject({ content: expect.stringContaining(guidance) });
		initial.discard?.();
		const retained = await plan(tasks.slice(1));
		expect(retained.messages[0]).toMatchObject({ content: expect.stringContaining(guidance) });
		retained.discard?.();
	} finally {
		pipeline.releaseContextStorageOnDispose();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("keeps overlapping worker plans scoped and publishes a preview only after a successful response", async () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-worker-preview-"));
	const session = SessionManager.inMemory(ownerSessionStorageRoots(directory), directory);
	const settings = SettingsManager.inMemory({
		contextGc: { enabled: false },
		contextPolicy: { enforcement: { enabled: true, preserveRecentMessages: 1, minChars: 1 } },
	});
	const pipeline = fixturePipeline(directory, session, settings, () => 10);
	try {
		const text = "example content ".repeat(512);
		const artifactId = pipeline
			.getToolArtifactStore()
			.write({ kind: "tool_output", content: text, createdAtTurn: 1, reproducible: false }).ref.id;
		const messages = createVersionedMessageHistory();
		const append = (row: Message) => messages.push(immutableHistoryMessage(row)!);
		append({ role: "user", content: "Inspect the sample.", timestamp: 1 });
		append({
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [{ type: "toolCall", name: "read", id: "r", arguments: { path: "sample" } }],
			stopReason: "toolUse",
			usage: createEmptyUsage(),
			timestamp: 2,
		});
		append({
			role: "toolResult",
			toolName: "read",
			toolCallId: "r",
			content: [{ type: "text", text }],
			isError: false,
			details: { artifactId },
			timestamp: 3,
		});
		for (let i = 0; i < 5; i++) append({ role: "user", content: "Continue.", timestamp: i + 4 });
		const plan = (input: typeof messages, sentPrefixCount: number, toolNames: string[], requestModel = model) =>
			pipeline.planWorkerRequest(
				{
					agentId: "worker",
					model: requestModel,
					compactionTriggerTokens: undefined,
					messages: input,
					sentPrefixCount,
					toolNames,
				},
				() => [],
			);
		const tools = ["artifact_retrieve"];
		const other = { ...model, id: "other" };
		const [withTool, withoutTool] = await Promise.all([plan(messages, 0, tools), plan(messages, 0, [], other)]);
		expect(withTool.messages[2]).not.toBe(messages[2]);
		expect(withoutTool.messages[2]).toBe(messages[2]);
		for (const stopReason of ["error", "aborted", "stop"] as const) {
			const config: AgentLoopConfig = {
				model,
				convertToLlm,
				planContext: (request) => plan(request.messages, 0, tools),
			};
			const result = await startPlannedAgentProviderRequestWithId(
				{ systemPrompt: "", messages, tools: [] },
				config,
				undefined,
				() => {
					const stream = new AssistantMessageEventStream();
					const reply = {
						role: "assistant" as const,
						api: model.api,
						provider: model.provider,
						model: model.id,
						content: [],
						stopReason,
						usage: createEmptyUsage(),
						timestamp: 10,
					};
					if (stopReason === "stop") stream.push({ type: "done", reason: stopReason, message: reply });
					else stream.push({ type: "error", reason: stopReason, error: reply });
					return stream;
				},
			);
			await result.stream.result();
			const next = await plan(messages, messages.length, tools);
			if (stopReason === "stop")
				expect(next.messages[2]).toMatchObject({
					content: [{ text: expect.stringContaining("content replaced by prompt-policy") }],
				});
			else expect(next.messages[2]).toBe(messages[2]);
		}
		expect((await plan(messages, messages.length, tools, other)).messages[2]).toBe(messages[2]);
	} finally {
		pipeline.cleanupToolArtifactStoreOnDispose();
		pipeline.releaseContextStorageOnDispose();
		rmSync(directory, { recursive: true, force: true });
	}
});

function installPlan(
	agent: Agent,
	parentInputs: SessionManager,
	contextEngine: ContextEngine,
	context: Pick<ProviderRequestContextController, "plan">,
) {
	const runtime = new ProviderRequestRuntimeController({
		agent,
		context,
		contextEngine,
		compaction: { admitProviderRequest: async () => ({ action: "send" }), measureLiveContextTokens: () => 0 },
		parentInputs,
		getSubmissionEpoch: () => undefined,
		admitGoalRequest: () => undefined,
		maxOutputTokens: () => model.maxTokens,
		shouldStopGoalExecutionAfterTurn: () => false,
	});
	runtime.install();
	return runtime;
}

it("settles only the committed attempt on the current endpoint and branch", async () => {
	const engine = new ContextEngine({
		laneFingerprint: laneFingerprintForModel(model),
		sentPrefixCount: 1,
		warm: true,
	});
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const agent = new Agent();
	const base = vi.fn();
	const projection = vi.fn();
	agent.planContext = async ({ messages }) => ({ messages, acceptProviderHistory: base });
	const runtime = installPlan(agent, session, engine, {
		plan: async (messages) => ({
			messages,
			sentPrefixRewrite: {
				earliestIndex: 0,
				packCount: 1,
				savedTokens: 2,
				rewrittenTokens: 3,
				admit: true,
				reason: "priced",
			},
			acceptProviderHistory: projection,
		}),
	});
	const messages: Message[] = [{ role: "user", content: "Continue", timestamp: 0 }];
	const plan = (signal?: AbortSignal) =>
		agent.planContext!({ messages, model, attempt: 0, sentPrefixCount: 1 }, signal);
	const abort = new AbortController();
	const first = await plan(abort.signal);
	first.commit!();
	const preview = await plan();
	preview.discard!();
	expect(first.isDispatchCurrent!()).toBe(true);
	const current = await plan();
	current.commit!();
	expect(first.isDispatchCurrent!()).toBe(false);
	abort.abort();
	first.discard!();
	first.rejectProviderHistory!();
	first.acceptProviderHistory!(9);
	expect(current.isDispatchCurrent!()).toBe(true);
	expect(base).not.toHaveBeenCalled();
	expect(engine.epoch.epoch).toBe(0);
	current.acceptProviderHistory!(2);
	current.acceptProviderHistory!(10);
	expect(base).toHaveBeenCalledExactlyOnceWith(2);
	expect(projection).toHaveBeenCalledExactlyOnceWith(2);
	expect(engine.currentPrefix).toMatchObject({ epoch: { epoch: 1 }, sentPrefixCount: 2, warm: true });

	for (const invalidate of [
		() => engine.resetHistory(),
		() => engine.selectLane({ ...model, baseUrl: "https://other.invalid" }),
		() => runtime.dispose(),
	]) {
		const stale = await plan();
		stale.commit!();
		invalidate();
		expect(stale.isDispatchCurrent!()).toBe(false);
		stale.acceptProviderHistory!(42);
		expect(engine.currentPrefix).toMatchObject({ sentPrefixCount: 0, warm: false });
		expect(base).toHaveBeenCalledTimes(1);
	}
	expect(engine.epoch.laneFingerprint).not.toContain("https://");
});

it("releases each composed owner once and preserves the original dispatch failure", async () => {
	const agent = new Agent();
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const engine = new ContextEngine({ laneFingerprint: laneFingerprintForModel(model) });
	const base = vi.fn();
	const fail = vi.fn(() => {
		throw new Error("release failed");
	});
	agent.planContext = async ({ messages }) => ({ messages, rejectProviderHistory: base, discard: base });
	installPlan(agent, session, engine, {
		plan: async (messages) => ({ messages, rejectProviderHistory: fail, discard: fail }),
	});
	const messages: Message[] = [{ role: "user", content: "Begin", timestamp: 1 }];
	const preview = await agent.planContext!({ model, messages, attempt: 0, sentPrefixCount: 0 });
	preview.discard!();
	preview.discard!();
	expect(fail).toHaveBeenCalledTimes(1);
	expect(base).toHaveBeenCalledTimes(1);
	const dispatchError = new Error("snapshot failed");
	await expect(
		startPlannedAgentProviderRequestWithId(
			{ systemPrompt: "Session", messages, tools: [] },
			{
				model,
				providerAccountKey: "foreground-fixture",
				convertToLlm,
				planContext: agent.planContext,
				onProviderRequestSnapshot: () => {
					throw dispatchError;
				},
			},
			undefined,
			() => {
				throw new Error("The provider must not start.");
			},
		),
	).rejects.toBe(dispatchError);
	expect(fail).toHaveBeenCalledTimes(2);
	expect(base).toHaveBeenCalledTimes(2);
	expect(engine.currentPrefix.warm).toBe(false);
});

it.each(["error", "aborted", "stop"] as const)(
	"freezes the dispatched source extent on a %s response",
	async (stopReason) => {
		const agent = new Agent();
		const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const engine = new ContextEngine({ laneFingerprint: laneFingerprintForModel(model) });
		const accepted = vi.fn();
		const rejected = vi.fn(() => {
			throw new Error("release failed");
		});
		installPlan(agent, session, engine, {
			plan: async (messages) => ({ messages, acceptProviderHistory: accepted, rejectProviderHistory: rejected }),
		});
		const source: AgentContext = {
			systemPrompt: "Session",
			messages: [{ role: "user", content: "Begin", timestamp: 1 }],
			tools: [],
		};
		const stream = new AssistantMessageEventStream();
		const request = await startPlannedAgentProviderRequestWithId(
			source,
			{
				model,
				providerAccountKey: "foreground-fixture",
				convertToLlm,
				planContext: agent.planContext,
			},
			undefined,
			() => stream,
		);
		const reply = {
			role: "assistant" as const,
			api: model.api,
			provider: model.provider,
			model: model.id,
			content: [],
			usage: createEmptyUsage(),
			stopReason,
			timestamp: 2,
		};
		source.messages.push(reply);
		if (stopReason === "stop") stream.push({ type: "done", reason: stopReason, message: reply });
		else stream.push({ type: "error", reason: stopReason, error: reply });
		await request.stream.result();
		if (stopReason === "stop") {
			expect(accepted).toHaveBeenCalledExactlyOnceWith(1);
			expect(rejected).not.toHaveBeenCalled();
			expect(engine.currentPrefix).toMatchObject({ sentPrefixCount: 1, warm: true });
		} else {
			expect(accepted).not.toHaveBeenCalled();
			expect(rejected).toHaveBeenCalledTimes(1);
			expect(engine.currentPrefix).toMatchObject({ sentPrefixCount: 0, warm: false });
		}
	},
);

it.each([100, 1_000, 10_000])(
	"keeps the foreground plan on the accepted prefix across %i tool results",
	async (results) => {
		const directory = mkdtempSync(join(tmpdir(), "pi-foreground-history-"));
		let pipeline: ContextPipeline | undefined;
		try {
			const sessionManager = SessionManager.inMemory(ownerSessionStorageRoots(directory), directory);
			const settings = SettingsManager.inMemory({
				contextGc: { enabled: true },
				contextPolicy: { enforcement: { enabled: true }, curation: { enabled: true } },
			});
			let turnIndex = 1;
			const contextPipeline = fixturePipeline(directory, sessionManager, settings, () => turnIndex);
			pipeline = contextPipeline;
			const controller = new ProviderRequestContextController({
				runContextAudit: (history, transients) => contextPipeline.runContextAudit(history, transients),
				runPromptPolicyPlanning: (report) => contextPipeline.runPromptPolicyPlanning(report),
				previewContextProjection: (history) => contextPipeline.previewContextProjection(history),
				commitContextProjection: (projection) => contextPipeline.commitContextProjection(projection),
				applyContextGc: (history, write, frozen) => contextPipeline.applyContextGc(history, write, frozen),
				correlatePromptPolicyWithContextGc: (report, shadow) =>
					contextPipeline.correlatePromptPolicyWithContextGc(report, shadow),
				enqueueRelevanceCuration: (history, report) => contextPipeline.enqueueRelevanceCuration(history, report),
				runPromptEnforcement: (history, report, context) =>
					contextPipeline.runPromptEnforcement(history, report, undefined, context),
				applyPathAliases: (history) => contextPipeline.applyPathAliases(history),
				getEdgeGrants: () => [],
			});
			const messages = createVersionedMessageHistory();
			const append = (message: Message) => {
				sessionManager.appendMessage(message);
				messages.push(immutableHistoryMessage(message)!);
			};
			append({ role: "user", content: "Read the source.", timestamp: 0 });
			const appendToolExchange = (index: number) => {
				const toolName = index === 0 ? "delegate" : "read";
				const toolCallId = `${toolName}-source-${index}`;
				// Distinct reads keep the unrelated replay deduplicator from collapsing the fixture.
				append({
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [
						{ type: "toolCall", id: toolCallId, name: toolName, arguments: { path: `source-${index}.ts` } },
					],
					usage: createEmptyUsage(),
					stopReason: "toolUse",
					timestamp: 2 * index + 1,
				});
				append({
					role: "toolResult",
					toolCallId,
					toolName,
					content: [
						{
							type: "text",
							text:
								index === 0
									? "Worker report. ".repeat(150)
									: `A small retained tool result for source-${index}.ts.`,
						},
					],
					isError: false,
					timestamp: 2 * index + 2,
				});
			};
			for (let index = 0; index < results; index++) appendToolExchange(index);
			const agent = new Agent();
			const engine = new ContextEngine({ laneFingerprint: laneFingerprintForModel(model) });
			installPlan(agent, sessionManager, engine, controller);
			const source: AgentContext = { systemPrompt: "Follow the owner.", messages, tools: [] };
			const config: AgentLoopConfig = {
				model,
				providerAccountKey: "foreground-fixture",
				providerMessageProjectionOwner: contextPipeline,
				providerRequestPrefixState: {
					sentPrefixCount: 0,
					sanitizerSentPrefixCount: 0,
					sanitizerMemory: createToolFailureContextMemory(),
				},
				convertToLlm,
				planContext: agent.planContext,
			};
			const send = async () => {
				turnIndex++;
				let dispatched: Context | undefined;
				const request = await startPlannedAgentProviderRequestWithId(source, config, undefined, (_, context) => {
					dispatched = context;
					const stream = new AssistantMessageEventStream();
					stream.push({
						type: "done",
						reason: "stop",
						message: {
							role: "assistant",
							api: model.api,
							provider: model.provider,
							model: model.id,
							content: [],
							usage: createEmptyUsage(),
							stopReason: "stop",
							timestamp: messages.length,
						},
					});
					return stream;
				});
				await request.stream.result();
				expect(dispatched).toBeDefined();
				return dispatched!;
			};

			const initial = await send();
			expect(initial.messages[2]).toMatchObject({
				role: "toolResult",
				content: [{ text: expect.stringContaining("[Context GC packed") }],
			});
			const acceptedRows = messages.length;
			expect(engine.currentPrefix).toMatchObject({ warm: true, sentPrefixCount: acceptedRows });
			expect(initial.messages).toHaveLength(acceptedRows);
			appendToolExchange(results);
			const appendedRows = messages.length - acceptedRows;
			const work = observeHistoryWork(messages);
			const accepted = await send();
			expect(engine.currentPrefix.sentPrefixCount).toBe(acceptedRows + appendedRows);
			expect(accepted.messages[2]).toEqual(initial.messages[2]);
			expect(accepted.messages).toHaveLength(acceptedRows + appendedRows);
			expect(providerMessagePrefix(accepted.messages)).toEqual({ previous: initial.messages, count: acceptedRows });
			expect(work.auditSourceRowsVisited).toBe(appendedRows);
			expect(work.auditRowsMaterialized).toBe(0);
			expect(work.auditArtifactRefsChecked).toBe(0);
			expect(work.oldRowsRead).toBeLessThanOrEqual(1);
			expect(work.oldBytesRecompressed).toBe(0);
			expect(work.coldPayloadLoads).toBe(0);
			expect(work.projectedRows).toBe(appendedRows);
			expect(work.providerRowsConverted).toBe(appendedRows);
			expect(work.copiedRows).toBeLessThanOrEqual(acceptedRows);
			expect(work.fallbacks.size).toBe(0);

			// Keep growing both the persisted branch and conversation across subsequent GC grid boundaries.
			for (let next = 1; next <= 3; next++) {
				appendToolExchange(results + next);
				const continued = observeHistoryWork(messages);
				await send();
				expect(continued.auditSourceRowsVisited).toBe(2);
				expect(continued.auditRowsMaterialized).toBe(0);
				expect(continued.auditArtifactRefsChecked).toBe(0);
			}
		} finally {
			try {
				pipeline?.cleanupToolArtifactStoreOnDispose();
				pipeline?.releaseContextStorageOnDispose();
			} finally {
				rmSync(directory, { force: true, recursive: true });
			}
		}
	},
);
