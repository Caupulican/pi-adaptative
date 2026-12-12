import { expect, it } from "vitest";
import { truncateHead, truncateKnownHeadTail, truncateMiddle, truncateTail } from "../src/kernel/utils/truncate.ts";

it("keeps whole head lines and only a complete UTF-8 suffix at the tail", () => {
	const options = { maxBytes: 3, maxLines: 1 };
	expect(truncateHead("😀\nend", options)).toMatchObject({ content: "", firstLineExceedsLimit: true });
	expect(truncateTail("start\n😀é\n", options)).toMatchObject({
		content: "é",
		outputBytes: 2,
		lastLinePartial: true,
		truncatedBy: "bytes",
	});
	expect(truncateTail("start\n😀", options)).toMatchObject({ content: "", lastLinePartial: true });
});

it("keeps non-overlapping windows and the correct omission count for each source", () => {
	const options = { maxLines: 3 };
	const text = "a\nb\nc\nd\n";
	const full = truncateMiddle(text, options);
	expect(full.content).toBe("a\n...[middle omitted: 2 lines, 3B]\nd");
	const totals = { totalLines: 4, totalBytes: Buffer.byteLength(text) };
	expect(truncateKnownHeadTail(["a"], ["d"], totals, options).content).toBe("a\n...[middle omitted: 2 lines, 6B]\nd");
	expect(truncateKnownHeadTail(["a", "b", "c"], ["c", "d"], totals, options).content).toBe(full.content);
	expect(truncateTail("a\n\nb\n", { maxLines: 2 }).content).toBe("\nb");
});
