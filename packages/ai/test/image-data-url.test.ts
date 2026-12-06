import { describe, expect, it } from "vitest";
import { INVALID_IMAGE_PLACEHOLDER, normalizeImageDataUrl } from "../src/image-support.ts";
import { convertResponsesMessages } from "../src/providers/openai-responses-shared.ts";
import type { Message, Model } from "../src/types.ts";

const visionModel: Model<"openai-responses"> = {
	id: "gpt-5.4",
	name: "Vision Fixture",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://unused.invalid",
	input: ["text", "image"],
	reasoning: false,
	contextWindow: 32_000,
	maxTokens: 1_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const providers = new Set(["openai"]);

describe("normalizeImageDataUrl", () => {
	it("normalizes standard base64 payloads", () => {
		expect(normalizeImageDataUrl({ data: "SGVsbG8=", mimeType: "image/png" })).toBe("data:image/png;base64,SGVsbG8=");
	});

	it("strips ASCII whitespace and newlines from wrapped base64", () => {
		expect(normalizeImageDataUrl({ data: "  SGVs\nbG8=\r\n\t ", mimeType: " IMAGE/PNG; charset=utf-8 " })).toBe(
			"data:image/png;base64,SGVsbG8=",
		);
	});

	it("normalizes unpadded base64url payloads to padded canonical base64", () => {
		expect(normalizeImageDataUrl({ data: "-_8", mimeType: "image/webp" })).toBe("data:image/webp;base64,+/8=");
	});

	it("canonicalizes non-zero unused trailing base64 padding bits", () => {
		expect(normalizeImageDataUrl({ data: "Zh==", mimeType: "image/png" })).toBe("data:image/png;base64,Zg==");
	});

	it("accepts already-prefixed data URLs and falls back to inner MIME when outer MIME is empty", () => {
		expect(normalizeImageDataUrl({ data: "data:image/png;base64,SGVsbG8=", mimeType: "image/png" })).toBe(
			"data:image/png;base64,SGVsbG8=",
		);
		expect(normalizeImageDataUrl({ data: "DATA:image/jpeg;charset=utf-8;base64, -_8 ", mimeType: "" })).toBe(
			"data:image/jpeg;base64,+/8=",
		);
	});

	it("rejects empty, malformed, remote URL, non-base64 data URL, and invalid MIME inputs", () => {
		expect(normalizeImageDataUrl({ data: "", mimeType: "image/png" })).toBeUndefined();
		expect(normalizeImageDataUrl({ data: "   \n ", mimeType: "image/png" })).toBeUndefined();
		expect(normalizeImageDataUrl({ data: "%%%", mimeType: "image/png" })).toBeUndefined();
		expect(normalizeImageDataUrl({ data: "https://example.com/a.png", mimeType: "image/png" })).toBeUndefined();
		expect(normalizeImageDataUrl({ data: "http://example.com/a.png", mimeType: "image/png" })).toBeUndefined();
		expect(normalizeImageDataUrl({ data: "data:image/png,raw-text", mimeType: "image/png" })).toBeUndefined();
		expect(normalizeImageDataUrl({ data: "SGVsbG8=", mimeType: "text/plain" })).toBeUndefined();
		expect(normalizeImageDataUrl({ data: "SGVsbG8=", mimeType: "application/octet-stream" })).toBeUndefined();
		expect(normalizeImageDataUrl({ data: "data:text/plain;base64,SGVsbG8=", mimeType: "" })).toBeUndefined();
	});
});

describe("convertResponsesMessages image handling", () => {
	it("replaces invalid user images with placeholder and preserves normalized valid images", () => {
		const messages: Message[] = [
			{
				role: "user",
				timestamp: 1,
				content: [
					{ type: "text", text: "look at these" },
					{ type: "image", data: " -_8\n", mimeType: "image/webp" },
					{ type: "image", data: "", mimeType: "image/png" },
					{ type: "image", data: "%%%", mimeType: "image/png" },
					{ type: "image", data: "https://example.com/a.png", mimeType: "image/png" },
				],
			},
		];

		const converted = convertResponsesMessages(visionModel, { messages }, providers);
		expect(converted).toEqual([
			{
				role: "user",
				content: [
					{ type: "input_text", text: "look at these" },
					{ type: "input_image", detail: "auto", image_url: "data:image/webp;base64,+/8=" },
					{ type: "input_text", text: INVALID_IMAGE_PLACEHOLDER },
					{ type: "input_text", text: INVALID_IMAGE_PLACEHOLDER },
					{ type: "input_text", text: INVALID_IMAGE_PLACEHOLDER },
				],
			},
		]);
	});

	it("replaces invalid toolResult images with placeholder and preserves normalized valid images", () => {
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read_image",
				isError: false,
				timestamp: 2,
				content: [
					{ type: "text", text: "result" },
					{ type: "image", data: "data:image/png;base64,SGVs\nbG8=", mimeType: "image/png" },
					{ type: "image", data: "https://example.com/a.png", mimeType: "image/png" },
					{ type: "image", data: "SGVsbG8=", mimeType: "text/plain" },
				],
			},
		];

		const converted = convertResponsesMessages(visionModel, { messages }, providers);
		expect(converted).toEqual([
			{
				type: "function_call_output",
				call_id: "call_1",
				output: [
					{ type: "input_text", text: "result" },
					{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,SGVsbG8=" },
					{ type: "input_text", text: INVALID_IMAGE_PLACEHOLDER },
					{ type: "input_text", text: INVALID_IMAGE_PLACEHOLDER },
				],
			},
		]);
	});
});
