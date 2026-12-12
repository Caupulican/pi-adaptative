import { createEmptyUsage, getModel } from "@caupulican/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { streamProxy } from "../src/kernel/proxy.ts";

afterEach(() => vi.unstubAllGlobals());

const cases = ["complete", "malformed", "interleaved", "text_delta", "thinking_end"];

it.each(cases)("releases a %s proxy stream and cancels only unfinished input", async (kind) => {
	const cancel = vi.fn();
	const complete = kind === "complete" || kind === "interleaved";
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const terminal = { type: "done", reason: "stop", usage: createEmptyUsage() };
			const starts = [
				{ type: "text_start", contentIndex: 0 },
				{ type: "thinking_start", contentIndex: 1 },
			];
			const frames =
				kind === "complete"
					? [terminal]
					: kind === "interleaved"
						? [
								...starts,
								{ type: "text_delta", contentIndex: 0, delta: "é" },
								{ type: "thinking_delta", contentIndex: 1, delta: "思" },
								{ type: "text_delta", contentIndex: 0, delta: "!" },
								{ type: "thinking_end", contentIndex: 1, contentSignature: "thought" },
								{ type: "text_end", contentIndex: 0, contentSignature: "answer" },
								terminal,
							]
						: [...starts, { type: kind, contentIndex: kind === "text_delta" ? 1 : 0, delta: "wrong" }];
			const wire =
				kind === "malformed"
					? "data: {\n"
					: frames.map((frame) => `data: ${JSON.stringify(frame)}`).join("\n") + (complete ? "" : "\n");
			controller.enqueue(new TextEncoder().encode(wire));
			if (complete) controller.close();
		},
		cancel,
	});
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
	const model = getModel("openai", "gpt-4o");
	if (!model) throw new Error("Expected the bundled model fixture");
	const result = await streamProxy(
		model,
		{ messages: [] },
		{
			proxyUrl: "https://proxy.invalid",
			authToken: "fixture",
		},
	).result();
	expect(result.stopReason).toBe(complete ? "stop" : "error");
	if (kind === "interleaved") {
		expect(result.content).toEqual([
			{ type: "text", text: "é!", textSignature: "answer" },
			{ type: "thinking", thinking: "思", thinkingSignature: "thought" },
		]);
	}
	if (kind === "text_delta") expect(result.errorMessage).toBe("Received text_delta for non-text content");
	if (kind === "thinking_end") expect(result.errorMessage).toBe("Received thinking_end for non-thinking content");
	expect(body.locked).toBe(false);
	expect(cancel).toHaveBeenCalledTimes(complete ? 0 : 1);
});
