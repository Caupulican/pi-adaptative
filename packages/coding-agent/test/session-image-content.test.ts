import { expect, it } from "vitest";
import { restoreHumanInputImages } from "../src/core/orchestration/human-input.ts";

it("replays only the exact byte range of an attachment matching the recorded MIME type", () => {
	const question = { id: "choice", header: "Image", question: "Which image?", options: [] };
	const bytes = new Uint8Array([255, 1, 2, 3, 255]).subarray(1, 4);
	const images = restoreHumanInputImages(
		{
			request: {
				source: "tool",
				requestId: "one",
				questions: [question],
				acceptsImages: true,
				createdAt: "2026-01-01T00:00:00.000Z",
			},
			status: "answered",
			updatedAt: "2026-01-01T00:00:01.000Z",
			answers: [
				{
					...question,
					selected: [],
					skipped: false,
					images: [
						{ label: "[Image #1]", mimeType: "image/jpeg" },
						{ label: "[Image #2]", mimeType: "image/png" },
					],
				},
			],
		},
		{ read: (sequence) => ({ bytes, sequence, path: "clip.png", mimeType: "image/png" }) },
	);
	expect(images).toEqual([{ type: "image", mimeType: "image/png", data: "AQID" }]);
});
