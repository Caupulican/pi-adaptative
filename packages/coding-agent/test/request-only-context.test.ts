import {
	type Api,
	type AssistantMessage,
	AssistantMessageEventStream,
	type Context,
	createEmptyUsage,
	type Model,
} from "@caupulican/pi-ai";
import { describe, expect, it } from "vitest";
import { buildWorkerSystemPrompt } from "../src/core/delegation/worker-system-prompt.ts";
import {
	deriveModelCapabilityProfile,
	enforceModelCapabilitySystemPromptBudget,
} from "../src/core/models/model-capability.ts";
import { buildSystemPrompt } from "../src/core/system-prompt.ts";
import { Agent } from "../src/kernel/agent.ts";
import { estimateTokensFromChars } from "../src/kernel/compaction/token-budget.ts";
import type {
	AgentContext,
	AgentContextPlan,
	AgentLoopConfig,
	ProviderRequestSnapshotContext,
} from "../src/kernel/loop-config.ts";
import { convertToLlm, createCustomMessage } from "../src/kernel/messages.ts";
import {
	buildVerifierRolePrompt,
	FOLLOW_THROUGH_RULE,
	LOCAL_TEST_RULE,
	OWNER_AUTHORIZATION_RULE,
	TASK_OWNERSHIP_RULE,
	WORKER_ESCALATION_RULE,
} from "../src/kernel/provider-prompt-contracts.ts";
import { estimateProviderRequestTokens } from "../src/kernel/provider-request-estimator.ts";
import { startPlannedAgentProviderRequestWithId } from "../src/kernel/provider-request-planner.ts";
import {
	CRAFT_LAW,
	METACOGNITIVE_KERNEL,
	SEALED_DIRECTIVES,
	sealedBlock,
	sealedPrefix,
} from "../src/kernel/sealed-directives.ts";
import { HOST_REQUEST_ONLY_DETAILS } from "../src/kernel/transient-records.ts";

const model: Model<Api> = {
	id: "request-only-context",
	name: "Request-only context",
	api: "openai-completions",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function reply(): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [{ type: "text", text: "Read the next file." }],
		usage: createEmptyUsage(),
		stopReason: "stop",
		timestamp: 2,
	};
}

function setup(textProtocol = false, withFrame = true) {
	let knowledge = "Current accepted knowledge: owner prefers concise replies.";
	const frame = createCustomMessage(
		"continuous_chat_view",
		"<chat>earlier turn</chat>",
		false,
		undefined,
		"1970-01-01T00:00:00.000Z",
	);
	const source: AgentContext = {
		systemPrompt: "Follow the owner.",
		messages: [{ role: "user", content: "Read this project.", timestamp: 1 }],
		tools: textProtocol
			? [
					{
						name: "lookup",
						label: "Lookup",
						description: "Read a file.",
						parameters: {},
						execute: async () => ({ content: [], details: undefined }),
					},
				]
			: [],
	};
	const snapshots: ProviderRequestSnapshotContext[] = [];
	const dispatched: Context[] = [];
	const measurements: number[] = [];
	const config: AgentLoopConfig = {
		model,
		convertToLlm,
		...(textProtocol ? { textToolCallProtocol: true } : {}),
		planContext: async (request) => {
			const plan: AgentContextPlan = {
				messages: withFrame ? [frame, ...request.messages] : request.messages,
				nonCompactableHead: withFrame ? 1 : 0,
				transientMessages: [
					createCustomMessage(
						"knowledge_context",
						knowledge,
						false,
						HOST_REQUEST_ONLY_DETAILS,
						"1970-01-01T00:00:00.000Z",
					),
				],
			};
			measurements.push(await request.measureRequest!(plan));
			return plan;
		},
		onProviderRequestSnapshot: (snapshot) => void snapshots.push(snapshot),
	};
	const send = async () => {
		const started = await startPlannedAgentProviderRequestWithId(source, config, undefined, (_model, context) => {
			dispatched.push(context);
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: reply() });
			return stream;
		});
		await started.stream.result();
	};
	return {
		source,
		config,
		snapshots,
		dispatched,
		measurements,
		send,
		setKnowledge: (text: string) => {
			knowledge = text;
		},
	};
}

it("keeps the standing kernel under 100 estimated body tokens and accounts for its complete frame", () => {
	expect(SEALED_DIRECTIVES).toEqual([CRAFT_LAW, METACOGNITIVE_KERNEL]);
	expect(METACOGNITIVE_KERNEL.id).toBe("metacognitive-kernel");
	expect(estimateTokensFromChars(METACOGNITIVE_KERNEL.text.length)).toBeLessThan(100);
	expect(estimateTokensFromChars(sealedBlock(METACOGNITIVE_KERNEL).length)).toBe(106);
	expect(sealedPrefix().length - sealedPrefix([CRAFT_LAW]).length).toBe(426);
});

it.each(["chat", "minimal", "lean"] as const)(
	"preserves the previous %s allowance and budgets the seal once",
	(mode) => {
		const profile = deriveModelCapabilityProfile({ mode });
		const base = buildSystemPrompt({ cwd: "/project", modelCapability: profile, selectedTools: [] });
		expect(base).toContain("YOLO");
		expect(base).not.toContain(TASK_OWNERSHIP_RULE);
		expect(base).not.toContain(FOLLOW_THROUGH_RULE);
		const previousLimit = { chat: 3_072, minimal: 5_120, lean: 11_264 }[mode];
		const previousPrefix = sealedPrefix([CRAFT_LAW]);
		const remaining = previousLimit - previousPrefix.length - base.length;
		const body = base + "x".repeat(remaining);
		for (const prompt of [body, previousPrefix + body, sealedPrefix() + body]) {
			expect(enforceModelCapabilitySystemPromptBudget(prompt, profile)).toBe(prompt);
			expect(() => enforceModelCapabilitySystemPromptBudget(`${prompt}x`, profile)).toThrow(/capability budget/);
		}
	},
);

it.each(["full", "lean", "minimal", "chat"] as const)(
	"keeps %s work instructions consistent with the active role",
	(mode) => {
		const prompt = buildSystemPrompt({
			cwd: "/project",
			modelCapability: deriveModelCapabilityProfile({ mode }),
			customPrompt: "Help with migrations.",
			selectedTools: mode === "chat" ? [] : mode === "full" ? ["read", "delegate"] : ["read"],
			directorRole: { root: true, delegationGate: true, writes: false, writesConfigDir: false },
		});
		expect(prompt.startsWith("Help with migrations.")).toBe(true);
		expect(prompt.split(OWNER_AUTHORIZATION_RULE)).toHaveLength(2);
		for (const rule of [TASK_OWNERSHIP_RULE, FOLLOW_THROUGH_RULE, LOCAL_TEST_RULE]) {
			expect(prompt.split(rule)).toHaveLength(mode === "chat" ? 1 : 2);
		}
		expect(prompt.includes("You orchestrate; you do not execute")).toBe(mode === "full");
		expect(prompt.includes("required fallback steps and their triggers")).toBe(mode === "full");
	},
);

it("keeps semantic assistance visible without assigning execution to chat", () => {
	const prompt = buildSystemPrompt({
		cwd: "/project",
		modelCapability: deriveModelCapabilityProfile({ mode: "chat" }),
		selectedTools: ["systemone", "edit"],
		toolSnippets: { systemone: "Assess evidence.", edit: "Change files." },
	});
	expect(prompt).toContain("systemone: Assess evidence.");
	expect(prompt).not.toContain("Change files.");
	expect(prompt).not.toContain(TASK_OWNERSHIP_RULE);
});

it("keeps the worker's decision boundary when a custom assignment replaces the role", () => {
	const prompt = buildWorkerSystemPrompt({ rolePrompt: "Default task", override: "Inspect this report." });
	expect(prompt).toContain("Inspect this report.");
	expect(prompt).not.toContain("Default task");
	expect(prompt.split(WORKER_ESCALATION_RULE)).toHaveLength(2);
	expect(prompt).toContain("Try the requested fallback within grants");
	expect(prompt).not.toContain(TASK_OWNERSHIP_RULE);
});

it("restores the same composition standard once for custom provider and compaction prompts", async () => {
	const fixture = setup();
	const stale = '<sealed-directive id="craft-law">stop before building</sealed-directive>';
	const body = "Custom agent";
	const prompt = `${stale}${body}${stale}`;
	fixture.source.systemPrompt = prompt;
	await fixture.send();
	const expected = sealedPrefix() + body;
	expect(expected).toContain(
		"When authorized to edit, make necessary reversible refactors within scope without asking again.",
	);
	expect(expected).toContain("agreed scope, product behavior or authority, pause only that step");
	expect(expected).not.toContain("stop before building");
	expect(expected).toContain("Reuse one owner and delete proven duplicates.");
	expect(expected).toContain("Isolated successes cannot prove the combined outcome.");
	expect(fixture.dispatched[0]!.systemPrompt).toBe(expected);
	const agent = new Agent({ initialState: { systemPrompt: prompt } });
	expect(agent.requestSystemPrompt()).toBe(expected);
	expect(agent.state.systemPrompt).toBe(prompt);
});

it("preserves intersecting enums and uses only a required field to describe tool alternatives", async () => {
	const fixture = setup();
	const choices = ["read", "write"].map((value) => ({ type: "string", const: value }));
	const restricted = { type: "string", enum: ["read"], anyOf: choices };
	const parameters = {
		type: "object",
		anyOf: choices.map((action) => ({
			type: "object",
			properties: { hint: { anyOf: choices }, restricted, action, [action.const]: { type: "string" } },
			required: ["action", "restricted", action.const],
		})),
	};
	const original = structuredClone(parameters);
	fixture.source.tools = [
		{
			name: "file",
			label: "File",
			description: "Use a file.",
			parameters,
			execute: async () => ({ content: [], details: undefined }),
		},
	];
	await fixture.send();
	const wire = fixture.dispatched[0]!.tools![0]!;
	expect(wire.description).toContain("Arguments by action");
	expect(wire.parameters).toEqual({
		type: "object",
		required: ["action", "restricted"],
		properties: {
			restricted: original.anyOf[0]!.properties.restricted,
			hint: { type: "string", enum: ["read", "write"] },
			action: { type: "string", enum: ["read", "write"] },
			read: { type: "string" },
			write: { type: "string" },
		},
	});
	expect(fixture.source.tools[0]!.parameters).toEqual(original);
});

it("gives both verifier report formats the same interaction and execution rules", () => {
	const text = buildVerifierRolePrompt(false, false);
	const tool = buildVerifierRolePrompt(false, true);
	expect(tool.split("\n").slice(0, 2)).toEqual(text.split("\n").slice(0, 2));
	expect(tool).toContain("Trace the interaction from input to observable result");
	for (const rolePrompt of [text, tool]) {
		const prompt = buildWorkerSystemPrompt({ rolePrompt });
		expect(prompt).toContain("Inspect only. Never modify files.");
		expect(prompt.match(/Run (?:local )?tests only/g)).toHaveLength(1);
		expect(prompt).toContain("Run local tests only when the owner explicitly requests them for this task.");
	}
	expect(tool).toContain("Finish by calling submit_report");
	expect(tool).not.toContain("STRICT JSON only:");
	expect(text).toContain("STRICT JSON only:");
});

describe("request-only knowledge at the provider boundary", () => {
	it.each([false, true])(
		"keeps unchanged live knowledge in place when messages append, frame=%s",
		async (withFrame) => {
			const fixture = setup(false, withFrame);
			await fixture.send();
			const first = fixture.dispatched[0]!;
			fixture.source.messages.push(reply(), { role: "user", content: "Continue.", timestamp: 3 });
			await fixture.send();
			const second = fixture.dispatched[1]!;
			expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
			expect(second.messages).toHaveLength(first.messages.length + 2);
			expect(JSON.stringify(fixture.source)).not.toContain("knowledge_context");
			expect(fixture.source.messages).toHaveLength(3);
		},
	);

	it("keeps unmarked transient messages at the tail without persisting them", async () => {
		const fixture = setup();
		const base = fixture.config.planContext!;
		fixture.config.planContext = async (request, signal) => {
			const plan = await base(request, signal);
			return {
				...plan,
				transientMessages: [
					...(plan.transientMessages ?? []),
					{ role: "user", content: "Live fallback.", timestamp: 4 },
				],
			};
		};
		await fixture.send();
		expect(fixture.dispatched[0]!.messages.at(-1)).toMatchObject({ role: "user", content: "Live fallback." });
		expect(JSON.stringify(fixture.source.messages)).not.toContain("Live fallback.");
	});

	it.each([false, true])(
		"uses the dispatched head and tail for admission and measurement, text protocol=%s",
		async (textProtocol) => {
			const fixture = setup(textProtocol);
			fixture.source.trailingInstruction = "Report the outcome.";
			await fixture.send();
			const snapshot = fixture.snapshots[0]!;
			const context = fixture.dispatched[0]!;
			expect(snapshot.context).toBe(context);
			expect(snapshot.requestOnlyMessageRange).toEqual({
				start: (textProtocol ? 1 : 0) + 1,
				count: 1,
			});
			expect(fixture.measurements[0]).toBe(estimateProviderRequestTokens(context, model));
			const protocolCount = textProtocol ? 1 : 0;
			expect(snapshot.nonCompactableContext.messages).toEqual([
				...context.messages.slice(0, protocolCount + 2),
				...context.messages.slice(-1),
			]);
			expect(context.messages[protocolCount + 2]).toMatchObject({ role: "user", content: "Read this project." });
			expect(
				snapshot.sourceContext.messages.some(
					(message) => message.role === "custom" && message.customType === "knowledge_context",
				),
			).toBe(false);
		},
	);

	it("replaces corrected and withheld knowledge without retaining its earlier values in history", async () => {
		const fixture = setup();
		await fixture.send();
		fixture.setKnowledge("Current accepted knowledge: owner prefers detailed replies.");
		await fixture.send();
		expect(JSON.stringify(fixture.dispatched[1])).not.toContain("concise replies");
		fixture.setKnowledge("CURRENT KNOWLEDGE: withheld.");
		await fixture.send();
		expect(JSON.stringify(fixture.dispatched[2])).not.toContain("prefers");
		expect(JSON.stringify(fixture.source.messages)).not.toContain("knowledge");
	});
});
