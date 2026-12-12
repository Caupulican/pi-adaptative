import { expect, it } from "vitest";
import { prepareInlineImage } from "../src/utils/image-resize.ts";

it("preserves raw attachment bytes and MIME without inventing a scale note", async () => {
	expect(await prepareInlineImage(Buffer.from([0, 255, 128]), "image/webp", false)).toEqual({
		image: { type: "image", data: "AP+A", mimeType: "image/webp" },
		dimensionNote: undefined,
	});
});
