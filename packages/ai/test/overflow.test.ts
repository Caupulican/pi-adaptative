import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "../src/types.ts";
import { createEmptyUsage } from "../src/usage.ts";
import { isContextOverflow } from "../src/utils/overflow.ts";

function makeErrorMessage(errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		api: "openai-completions",
		provider: "llama-cpp",
		model: "qwen4-35b-a3b",
		content: [],
		usage: createEmptyUsage(),
		stopReason: "error",
		errorMessage,
		timestamp: 1,
	};
}

describe("isContextOverflow", () => {
	it.each([
		"400 exceed_context_size_error: prompt exceeds ctx",
		"the request exceeds the available context size, try increasing it",
		"prompt too long; exceeded max context length by 128 tokens",
	])("detects local server overflow message: %s", (errorMessage) => {
		expect(isContextOverflow(makeErrorMessage(errorMessage))).toBe(true);
	});

	it.each([
		"Throttling error: Too many tokens, please wait before trying again.",
		"rate limit exceeded: too many tokens per minute",
	])("excludes throttling/rate-limit messages: %s", (errorMessage) => {
		expect(isContextOverflow(makeErrorMessage(errorMessage))).toBe(false);
	});
});
