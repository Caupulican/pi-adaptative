import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	INTERRUPTED_TOOL_RESULT_TEXT,
	MessageTransformCursor,
	transformMessages,
} from "../src/providers/transform-messages.ts";
import type { Api, AssistantMessage, Message, Model, StopReason, ToolCall } from "../src/types.ts";
import { createEmptyUsage } from "../src/usage.ts";

const NUM_RUNS = 100;

const MODEL_ENDPOINTS = [
	{ api: "openai-responses" as const, provider: "openai", id: "gpt-5" },
	{ api: "openai-codex-responses" as const, provider: "openai-codex", id: "gpt-5-codex" },
	{ api: "anthropic-messages" as const, provider: "anthropic", id: "claude-sonnet-4-5" },
	{ api: "google-generative-ai" as const, provider: "google", id: "gemini-2.5-pro" },
	{ api: "bedrock-converse-stream" as const, provider: "amazon-bedrock", id: "anthropic.claude" },
];

function makeModel(spec: (typeof MODEL_ENDPOINTS)[number]): Model<Api> {
	return {
		api: spec.api,
		provider: spec.provider,
		name: spec.id,
		id: spec.id,
		baseUrl: "https://unused.invalid",
		input: ["text"],
		reasoning: true,
		contextWindow: 32_000,
		maxTokens: 1024,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

const modelSpecArb = fc.constantFrom(...MODEL_ENDPOINTS);

type GeneratedStep =
	| { kind: "user"; text: string }
	| {
			kind: "assistant";
			sourceIdx: number;
			stopReason: StopReason;
			toolCount: number;
			hasThinking: boolean;
			redactedThinking: boolean;
			thoughtSig: boolean;
			answerMask: boolean[];
			includeOrphanResult: boolean;
	  };

const stepArb: fc.Arbitrary<GeneratedStep> = fc.oneof(
	fc.record({
		kind: fc.constant("user" as const),
		text: fc.string({ maxLength: 24 }),
	}),
	fc.record({
		kind: fc.constant("assistant" as const),
		sourceIdx: fc.integer({ min: 0, max: MODEL_ENDPOINTS.length - 1 }),
		stopReason: fc.constantFrom<StopReason>("stop", "length", "toolUse", "error", "aborted"),
		toolCount: fc.integer({ min: 0, max: 3 }),
		hasThinking: fc.boolean(),
		redactedThinking: fc.boolean(),
		thoughtSig: fc.boolean(),
		answerMask: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
		includeOrphanResult: fc.boolean(),
	}),
);

function buildConversation(steps: readonly GeneratedStep[]): Message[] {
	const messages: Message[] = [];
	let callSeq = 0;
	let timestamp = 1;

	for (const step of steps) {
		if (step.kind === "user") {
			messages.push({ role: "user", content: step.text, timestamp: timestamp++ });
			continue;
		}

		const source = MODEL_ENDPOINTS[step.sourceIdx]!;
		const content: AssistantMessage["content"] = [];
		if (step.hasThinking) {
			content.push({
				type: "thinking",
				thinking: step.redactedThinking ? "" : "thought trace",
				...(step.redactedThinking ? { redacted: true } : {}),
				thinkingSignature: "sig_1",
			});
		}

		const calls: ToolCall[] = [];
		for (let i = 0; i < step.toolCount; i++) {
			callSeq += 1;
			const call: ToolCall = {
				type: "toolCall",
				id: `call:${callSeq}/raw|id`,
				name: "read",
				arguments: { path: `file_${callSeq}.txt` },
				...(step.thoughtSig ? { thoughtSignature: "thought_sig" } : {}),
			};
			calls.push(call);
			content.push(call);
		}
		if (calls.length === 0) {
			content.push({ type: "text", text: "assistant text" });
		}

		messages.push({
			role: "assistant",
			api: source.api,
			provider: source.provider,
			model: source.id,
			stopReason: step.stopReason,
			content,
			usage: createEmptyUsage(),
			timestamp: timestamp++,
		});

		for (let i = 0; i < calls.length; i++) {
			if (!step.answerMask[i]) continue;
			messages.push({
				role: "toolResult",
				toolCallId: calls[i]!.id,
				toolName: calls[i]!.name,
				content: [{ type: "text", text: `result_${i}` }],
				isError: false,
				timestamp: timestamp++,
			});
		}

		if (step.includeOrphanResult) {
			callSeq += 1;
			messages.push({
				role: "toolResult",
				toolCallId: `orphan:${callSeq}`,
				toolName: "read",
				content: [{ type: "text", text: "orphan output" }],
				isError: false,
				timestamp: timestamp++,
			});
		}
	}

	return messages;
}

function createUniqueNormalizer() {
	return {
		create() {
			const assigned = new Map<string, string>();
			const used = new Set<string>();
			return (id: string) => {
				const existing = assigned.get(id);
				if (existing) return existing;
				let candidate = id.replace(/[^a-zA-Z0-9_-]/g, "_");
				while (used.has(candidate)) {
					candidate = `${candidate}_${used.size + 1}`;
				}
				assigned.set(id, candidate);
				used.add(candidate);
				return candidate;
			};
		},
	};
}

function normalizeSyntheticTimestamps(messages: readonly Message[]): Message[] {
	return messages.map((msg) => {
		if (
			msg.role === "toolResult" &&
			msg.content.some((block) => block.type === "text" && block.text === INTERRUPTED_TOOL_RESULT_TEXT)
		) {
			return { ...msg, timestamp: 0 };
		}
		return msg;
	});
}

describe("transformMessages and MessageTransformCursor properties", () => {
	it("eliminates errored/aborted assistants, orphan toolResults, and unanswered toolCalls", () => {
		fc.assert(
			fc.property(fc.array(stepArb, { minLength: 1, maxLength: 14 }), modelSpecArb, (steps, targetSpec) => {
				const input = buildConversation(steps);
				const targetModel = makeModel(targetSpec);
				const output = transformMessages(input, targetModel, createUniqueNormalizer());

				const seenToolCallIds = new Set<string>();
				let pendingCalls = new Set<string>();

				for (const msg of output) {
					if (msg.role === "assistant") {
						expect(msg.stopReason).not.toBe("error");
						expect(msg.stopReason).not.toBe("aborted");
						expect(pendingCalls.size).toBe(0);

						const isSameModel =
							msg.provider === targetModel.provider &&
							msg.api === targetModel.api &&
							msg.model === targetModel.id;

						for (const block of msg.content) {
							if (!isSameModel && block.type === "thinking") {
								expect(block.redacted).not.toBe(true);
							}
							if (block.type === "toolCall") {
								if (!isSameModel) {
									expect(block.thoughtSignature).toBeUndefined();
								}
								expect(seenToolCallIds.has(block.id)).toBe(false);
								seenToolCallIds.add(block.id);
								pendingCalls.add(block.id);
							}
						}
					} else if (msg.role === "toolResult") {
						expect(seenToolCallIds.has(msg.toolCallId)).toBe(true);
						pendingCalls.delete(msg.toolCallId);
					} else if (msg.role === "user") {
						const isHistoricalToolEvidence =
							Array.isArray(msg.content) &&
							msg.content.some(
								(block) => block.type === "text" && block.text.startsWith("[harness] Historical tool output"),
							);
						if (!isHistoricalToolEvidence) {
							expect(pendingCalls.size).toBe(0);
							pendingCalls = new Set();
						}
					}
				}

				expect(pendingCalls.size).toBe(0);
			}),
			{ numRuns: NUM_RUNS },
		);
	});

	it("matches cold transformMessages across MessageTransformCursor checkpoint and rewind", () => {
		fc.assert(
			fc.property(
				fc.array(stepArb, { minLength: 1, maxLength: 8 }),
				fc.array(stepArb, { minLength: 1, maxLength: 6 }),
				modelSpecArb,
				(prefixSteps, suffixSteps, targetSpec) => {
					const combined = buildConversation([...prefixSteps, ...suffixSteps]);
					const prefixLen = buildConversation(prefixSteps).length;
					const prefix = combined.slice(0, prefixLen);
					const suffix = combined.slice(prefixLen);
					const targetModel = makeModel(targetSpec);

					const normalizer = createUniqueNormalizer();
					const normalizeFn = normalizer.create();
					const cursor = new MessageTransformCursor(true);
					const stable: Message[] = [];

					for (const msg of prefix) {
						cursor.append(msg, targetModel, stable, normalizeFn);
					}
					const checkpoint = cursor.checkpoint;
					const stableLength = stable.length;

					for (const msg of suffix) {
						cursor.append(msg, targetModel, stable, normalizeFn);
					}
					cursor.rewind(checkpoint);
					stable.length = stableLength;

					const rewoundResult = stable.slice();
					cursor.finish(rewoundResult);

					const coldResult = transformMessages(prefix, targetModel, createUniqueNormalizer());
					expect(normalizeSyntheticTimestamps(rewoundResult)).toEqual(normalizeSyntheticTimestamps(coldResult));
				},
			),
			{ numRuns: NUM_RUNS },
		);
	});
});
