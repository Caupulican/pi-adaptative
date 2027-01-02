import "./setup-tool-catalog.ts";
import { join, resolve } from "node:path";
import { type AssistantMessage, AssistantMessageEventStream, createEmptyUsage, type Model } from "@caupulican/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { MAX_CODEMODE_CALLS } from "../src/core/codemode/limits.ts";
import { codeModeFailureReceipt } from "../src/core/codemode/receipt.ts";
import { WorkerMutationEvidence } from "../src/core/delegation/worker-mutation-evidence.ts";
import { collectClaimReceipts } from "../src/core/system-one/claim-delivery.ts";
import {
	type AgentTool,
	compactRetainedDetails,
	convertToLlm,
	runAgentLoop,
	stampToolInvocation,
} from "../src/kernel/index.ts";

function executeReceipt(args: Record<string, unknown>, details: Record<string, unknown> | undefined, isError = false) {
	return collectClaimReceipts([
		{
			role: "assistant",
			api: "openai-completions",
			provider: "fixture",
			model: "fixture",
			usage: createEmptyUsage(),
			timestamp: 1,
			stopReason: "toolUse",
			content: [{ type: "toolCall", name: "execute", id: "call-execute", arguments: args }],
		},
		{
			role: "toolResult",
			toolName: "execute",
			toolCallId: "call-execute",
			timestamp: 2,
			content: [{ type: "text", text: "done" }],
			details,
			isError,
		},
	]);
}

it("collects host-observed paths even if the parent script fails and rejects unbacked claims", () => {
	const validBridge = {
		tools: ["read", "edit", "write"] as const,
		calls: 4,
		byTool: { read: 1, edit: 2, write: 1 },
		outcomes: { ok: 4, refused: 0, error: 0, limit: 0, cancelled: 0 },

		ms: 12,
		trace: [],
		changedPaths: ["a.ts", "b.ts", "a.ts"],
	};
	const args = { code: "await tools.write({path: 'a.ts', content: 'updated'});" };
	expect(executeReceipt(args, { codeMode: validBridge }).filesChanged).toEqual(["a.ts", "b.ts"]);
	const scriptStakes = { status: "unread", reason: "outside read scope" };
	const failure = codeModeFailureReceipt(validBridge, { scriptStakes });
	expect(failure?.scriptStakes).toEqual(scriptStakes);
	for (const execution of ["completed", "unknown"] as const) {
		const reply = {
			details: stampToolInvocation(failure, {
				version: 1,
				requestId: `failed-${execution}`,
				...(execution === "completed" ? { execution, operationStatus: "error" } : { execution }),
				postprocessingFailures: [],
			}),
		};
		compactRetainedDetails(reply, 1);
		const receipts = executeReceipt(args, reply.details, true);
		expect(receipts.filesChanged).toEqual(["a.ts", "b.ts"]);
		expect(receipts.succeededToolCalls).toBe(0);
	}
	expect(
		codeModeFailureReceipt({ ...validBridge, changedPaths: ["x".repeat(1_000), "b.ts"] }, undefined),
	).toMatchObject({
		codeMode: { changedPaths: ["b.ts"], omittedChangedPaths: 1 },
	});
	expect(executeReceipt(args, { codeMode: { ...validBridge, tools: ["read"] } }).filesChanged).toEqual([]);
	expect(executeReceipt(args, { changedPaths: ["claimed.ts"] }).filesChanged).toEqual([]);
	expect(
		executeReceipt(args, { codeMode: { ...validBridge, outcomes: { ...validBridge.outcomes, ok: 1 } } }).filesChanged,
	).toEqual([]);
	expect(
		executeReceipt(args, {
			codeMode: {
				...validBridge,
				outcomes: { ...validBridge.outcomes, ok: MAX_CODEMODE_CALLS + 1 },
				changedPaths: Array.from({ length: MAX_CODEMODE_CALLS + 1 }, (_, i) => `f-${i}.ts`),
			},
		}).filesChanged,
	).toEqual([]);
});

it("keeps a settled child write when an after-tool hook rejects its parent's result", async () => {
	const model: Model<"openai-completions"> = {
		id: "bridge-fixture",
		name: "Bridge fixture",
		api: "openai-completions",
		provider: "fixture",
		baseUrl: "https://unused.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 100_000,
		maxTokens: 1_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const args = { code: "await tools.write({path: 'written.ts', content: 'done'});" };
	const execute: AgentTool = {
		name: "execute",
		label: "Execute",
		description: "Run a script",
		parameters: Type.Object({ code: Type.String() }),
		async execute() {
			const bridge = {
				tools: ["write"] as const,
				calls: 1,
				byTool: { write: 1 },
				outcomes: { ok: 1, refused: 0, error: 0, limit: 0, cancelled: 0 },
				ms: 1,

				trace: [],
				changedPaths: ["written.ts"],
			};
			const failureReceipt = codeModeFailureReceipt(bridge, undefined);
			return { content: [{ type: "text", text: "Finished" }], details: { codeMode: bridge }, failureReceipt };
		},
	};
	let first = true;
	const messages = await runAgentLoop(
		[{ role: "user", content: "Write the fixture file.", timestamp: 1 }],
		{ systemPrompt: "Follow the owner.", messages: [], tools: [execute] },
		{ model, convertToLlm, afterToolCall: async () => ({ isError: true, details: {} }) },
		() => {},
		undefined,
		() => {
			const reason = first ? "toolUse" : "stop";
			const response: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content: first
					? [{ type: "toolCall", id: "bridge-call", name: "execute", arguments: args }]
					: [{ type: "text", text: "The file was written." }],
				stopReason: reason,
				usage: createEmptyUsage(),
				timestamp: 2,
			};
			first = false;
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "start", partial: response });
			stream.push({ type: "done", reason, message: response });
			return stream;
		},
	);
	expect(collectClaimReceipts(messages).filesChanged).toEqual(["written.ts"]);
	expect(messages.find((message) => message.role === "toolResult")).toMatchObject({ isError: true });
});

it("records settled worker bridge writes after a failed parent without attributing process uncertainty to the carrier", () => {
	const repoRoot = resolve("fixture-repo");
	const persisted: string[] = [];
	const owned: string[] = [];
	const evidence = new WorkerMutationEvidence({
		attemptId: "attempt-1",
		cwd: repoRoot,
		shellReadOnly: false,
		store: {
			getMutationProgress: () => ({ changedFiles: [], uncertain: false, matched: true }),
			recordChangedFile: (_attemptId, filePath) => persisted.push(filePath),
			recordNativeWriteProgress: () => undefined,
			recordUncertainMutation: () => undefined,
		},
		onOwnedWrite: (filePath) => owned.push(filePath),
		onPersistenceFailure: (message) => {
			throw new Error(message);
		},
	});
	const args = { code: "await tools.edit({path: 'src/a.ts'});" };
	evidence.start("call-1", "execute", args);
	evidence.end("call-1", {
		isError: true,
		details: {
			codeMode: {
				tools: ["edit", "write"],
				calls: 2,
				byTool: { edit: 1, write: 1 },
				outcomes: { ok: 2, refused: 0, error: 0, limit: 0, cancelled: 0 },

				ms: 5,
				trace: [],
				changedPaths: ["src/a.ts", join(repoRoot, "src", "b.ts")],
			},
		},
	});
	expect([...evidence.changedFiles]).toEqual(["src/a.ts", "src/b.ts"]);
	expect(persisted).toEqual(["src/a.ts", "src/b.ts"]);
	expect(owned).toEqual(["src/a.ts", "src/b.ts"]);
	expect(evidence.finding()).toBeUndefined();
	evidence.start("process", "python", { code: "print(1)" });
	expect(evidence.finding()).toBeDefined();
});

it("preserves read-only legacy python toolBridge changedPaths receipts across session resume", () => {
	const messages = collectClaimReceipts([
		{
			role: "assistant",
			api: "openai-completions",
			provider: "fixture",
			model: "fixture",
			usage: createEmptyUsage(),
			timestamp: 1,
			stopReason: "toolUse",
			content: [
				{
					type: "toolCall",
					name: "python",
					id: "call-py-1",
					arguments: { code: "pi_tools.write(path='legacy.ts', content='ok')", tools: ["write"] },
				},
			],
		},
		{
			role: "toolResult",
			toolName: "python",
			toolCallId: "call-py-1",
			timestamp: 2,
			content: [{ type: "text", text: "failed after write" }],
			details: {
				toolBridge: {
					tools: ["write"],
					outcomes: { ok: 1 },
					changedPaths: ["legacy.ts"],
				},
			},
			isError: true,
		},
	]);
	expect(messages.filesChanged).toEqual(["legacy.ts"]);
});
